import threading
import time
import json
import math
import os
import re
import hashlib
import socket
import platform
import subprocess
import webbrowser
import argparse
import logging
from urllib.parse import urljoin, urlparse, urldefrag

import requests
from bs4 import BeautifulSoup

import serial
import serial.tools.list_ports

import flask.cli
from flask import Flask, render_template, Response, jsonify, request, abort
from flask import send_from_directory
from flask_cors import CORS

ALLOWED_IMAGE_EXTENSIONS = {'.jpg', '.jpeg', '.png', '.webp'}

# ---- Command-line arguments ----
_arg_parser = argparse.ArgumentParser(description='DO C-CSOV Kiosk Application')
_arg_parser.add_argument(
    '--final',
    action='store_true',
    help='Final/kiosk mode: all models enabled, mouse zoom off, keyboard movement off'
)
_args = _arg_parser.parse_args()
FINAL_MODE = _args.final
print(f"FINAL_MODE = {FINAL_MODE}")

# Suppress Flask banner and Werkzeug request logging
flask.cli.show_server_banner = lambda *args: None
logging.getLogger('werkzeug').disabled = True

app = Flask(__name__, static_folder='static', template_folder='templates')
CORS(app)

# ---- Serial configuration ----
SERIAL_BAUD = 115200
SERIAL_PORT_FILTER = ""      # e.g. "arduino" / "usb serial" to pick a specific port by description
SENSOR_STALE_AFTER = 1.0       # seconds without a valid reading before the sensor counts as lost

# ---- Angle configuration ----
# Final angle = (ROTATION_DIRECTION * raw_angle * ROTATION_MULTIPLIER + ANGLE_OFFSET) % 360
#
# ROTATION_DIRECTION: set to -1 if the sensor counts in the opposite direction
#                     from what the 3D model expects.
# ANGLE_OFFSET:       degrees added after direction/multiplier so that the physical
#                     "front" of the object reads as 0°. Live-tunable via /api/settings,
#                     or use {"calibrate_zero": true} to set it from the current position.
# ANGLE_FILTER_ALPHA: 1.0 = no smoothing; lower (e.g. 0.3) = smoother but laggier.
# ACTIVITY_THRESHOLD_DEG: angle change that counts as "someone touched/spun the object"
#                         (suppresses the screensaver on the frontend).
ROTATION_DIRECTION = -1
ANGLE_OFFSET = 0.0
ROTATION_MULTIPLIER = 1.0
ANGLE_FILTER_ALPHA = 1.0
ACTIVITY_THRESHOLD_DEG = 0.2


def angular_delta(from_deg, to_deg):
    """Shortest signed distance (degrees) from from_deg to to_deg, in (-180, 180]."""
    return (to_deg - from_deg + 180.0) % 360.0 - 180.0


# ---- Shared state ----
settings_lock = threading.Lock()

yaw_lock = threading.Lock()
current_yaw = 0.0
raw_angle_latest = None   # last raw sensor angle (before direction/offset), used for calibration

encoder_activity_lock = threading.Lock()
last_encoder_activity_time = 0.0

debug_lock = threading.Lock()
debug_state = {
    "serial_connected": False,
    "serial_port": None,
    "last_serial_line": None,
    "last_serial_time": None,
    "sensor_ok": False,
    "raw_angle": None,
    "magnitude": None,
    "current_yaw": 0.0,
    "angle_offset": ANGLE_OFFSET,
    "rotation_direction": ROTATION_DIRECTION,
    "rotation_multiplier": ROTATION_MULTIPLIER,
    "angle_filter_alpha": ANGLE_FILTER_ALPHA,
    "tracking_mode": "as5047p",
}


def update_debug(**kwargs):
    with debug_lock:
        debug_state.update(kwargs)


# ---- Serial handling ----
def find_serial_port():
    ports = list(serial.tools.list_ports.comports())
    if not ports:
        return None

    if SERIAL_PORT_FILTER:
        filtered = [p for p in ports if SERIAL_PORT_FILTER.lower() in (p.description or '').lower()]
        return filtered[0].device if filtered else None

    return ports[0].device


def parse_sensor_line(line):
    """Parse a line like {"angle":123.456,"mag":2048}. Returns (angle, magnitude) or None."""
    line = line.strip()
    if not line.startswith('{'):
        return None  # boot messages, noise, etc.
    try:
        data = json.loads(line)
        angle = float(data['angle'])
        magnitude = data.get('mag')
        magnitude = int(magnitude) if magnitude is not None else None
    except (ValueError, KeyError, TypeError):
        return None

    if not math.isfinite(angle):
        return None
    return angle % 360.0, magnitude


def apply_angle(raw_angle):
    """Convert a raw sensor angle into the final yaw (direction, multiplier, offset, filter)."""
    global current_yaw, raw_angle_latest, last_encoder_activity_time

    with settings_lock:
        direction = ROTATION_DIRECTION
        multiplier = ROTATION_MULTIPLIER
        offset = ANGLE_OFFSET
        alpha = ANGLE_FILTER_ALPHA

    target = (direction * raw_angle * multiplier + offset) % 360.0

    with yaw_lock:
        raw_angle_latest = raw_angle
        previous = current_yaw

        if alpha >= 1.0:
            new_yaw = target
        else:
            # Circular exponential smoothing (handles the 359° -> 0° wrap correctly)
            new_yaw = (previous + alpha * angular_delta(previous, target)) % 360.0

        current_yaw = new_yaw

    if abs(angular_delta(previous, new_yaw)) >= ACTIVITY_THRESHOLD_DEG:
        with encoder_activity_lock:
            last_encoder_activity_time = time.time()

    return new_yaw


def serial_thread():
    while True:
        port = find_serial_port()

        if port is None:
            update_debug(serial_connected=False, serial_port=None, sensor_ok=False)
            print("No serial ports found, retrying in 2s...")
            time.sleep(2)
            continue

        try:
            ser = serial.Serial(port, SERIAL_BAUD, timeout=1)
            print(f"Serial connected on {port} @ {SERIAL_BAUD} baud")
            update_debug(serial_connected=True, serial_port=port)

            last_valid = 0.0

            while True:
                raw_line = ser.readline().decode('utf-8', errors='ignore')

                now = time.time()
                if not raw_line:
                    if now - last_valid > SENSOR_STALE_AFTER:
                        update_debug(sensor_ok=False)
                    continue

                update_debug(last_serial_line=raw_line.strip(), last_serial_time=now)

                parsed = parse_sensor_line(raw_line)
                if parsed is None:
                    continue

                raw_angle, magnitude = parsed
                last_valid = now

                yaw = apply_angle(raw_angle)
                update_debug(
                    sensor_ok=True,
                    raw_angle=raw_angle,
                    magnitude=magnitude,
                    current_yaw=yaw,
                )

        except serial.SerialException:
            print(f"Serial error on {port} (check cable connection), rescanning in 2s...")
            update_debug(serial_connected=False, sensor_ok=False)
            time.sleep(2)
        except Exception as e:
            print(f"Unexpected serial thread error: {e}")
            update_debug(serial_connected=False, sensor_ok=False)
            time.sleep(2)


# ---- Routes ----
@app.route('/')
def index():
    return render_template('index.html')


@app.route('/debug')
def debug_page():
    return render_template('debug.html')


@app.route('/api/state')
def api_state():
    with debug_lock:
        state_copy = dict(debug_state)
    return jsonify(state_copy)


@app.route('/api/settings', methods=['POST'])
def api_settings():
    """
    Accepts JSON, any combination of:
      - "angle_offset": number (degrees)
      - "calibrate_zero": true  -> sets angle_offset so the current position reads 0°
      - "rotation_direction": 1 or -1
      - "rotation_multiplier": number
      - "angle_filter_alpha": number in (0, 1]
    """
    global ROTATION_DIRECTION, ANGLE_OFFSET, ROTATION_MULTIPLIER, ANGLE_FILTER_ALPHA

    data = request.get_json(silent=True) or {}

    if "rotation_direction" in data:
        try:
            value = int(data["rotation_direction"])
        except (TypeError, ValueError):
            return jsonify({"error": "rotation_direction must be 1 or -1"}), 400
        if value not in (1, -1):
            return jsonify({"error": "rotation_direction must be 1 or -1"}), 400
        with settings_lock:
            ROTATION_DIRECTION = value
        update_debug(rotation_direction=value)

    if "rotation_multiplier" in data:
        try:
            value = float(data["rotation_multiplier"])
        except (TypeError, ValueError):
            return jsonify({"error": "rotation_multiplier must be a number"}), 400
        with settings_lock:
            ROTATION_MULTIPLIER = value
        update_debug(rotation_multiplier=value)

    if "angle_filter_alpha" in data:
        try:
            value = float(data["angle_filter_alpha"])
        except (TypeError, ValueError):
            return jsonify({"error": "angle_filter_alpha must be a number"}), 400
        if not (0 < value <= 1):
            return jsonify({"error": "angle_filter_alpha must be between 0 and 1"}), 400
        with settings_lock:
            ANGLE_FILTER_ALPHA = value
        update_debug(angle_filter_alpha=value)

    if "angle_offset" in data:
        try:
            value = float(data["angle_offset"]) % 360.0
        except (TypeError, ValueError):
            return jsonify({"error": "angle_offset must be a number"}), 400
        with settings_lock:
            ANGLE_OFFSET = value
        update_debug(angle_offset=value)

    if data.get("calibrate_zero"):
        with yaw_lock:
            raw = raw_angle_latest
        if raw is None:
            return jsonify({"error": "no sensor reading available yet"}), 409
        with settings_lock:
            # Choose the offset so that the current raw reading maps to exactly 0°.
            ANGLE_OFFSET = (-ROTATION_DIRECTION * raw * ROTATION_MULTIPLIER) % 360.0
            new_offset = ANGLE_OFFSET
        update_debug(angle_offset=new_offset)

    with debug_lock:
        state_copy = dict(debug_state)

    return jsonify(state_copy)


@app.route('/api/list-models')
def list_models():
    models_dir = os.path.join(app.root_path, 'static', 'models')

    if not os.path.isdir(models_dir):
        return jsonify([])

    folders = sorted(
        name for name in os.listdir(models_dir)
        if os.path.isdir(os.path.join(models_dir, name))
    )
    return jsonify(folders)


@app.route('/api/list-images')
def list_images():
    rel_dir = request.args.get('dir', '')

    # Security: make sure the resolved path is still inside the static folder
    # (blocks path traversal like "../../etc").
    base_dir = os.path.abspath(os.path.join(app.root_path, 'static'))
    target_dir = os.path.abspath(os.path.join(app.root_path, rel_dir))

    if not target_dir.startswith(base_dir) or not os.path.isdir(target_dir):
        abort(404)

    files = sorted(
        f for f in os.listdir(target_dir)
        if os.path.splitext(f)[1].lower() in ALLOWED_IMAGE_EXTENSIONS
    )

    return jsonify([f'{rel_dir.rstrip("/")}/{f}' for f in files])


@app.route('/api/final')
def api_final():
    return jsonify({"final": FINAL_MODE})

@app.route('/clickdummy2')
def clickdummy2():
    return send_from_directory(
        os.path.join(app.static_folder, 'BGBAU', 'clickdummy'),
        'clickdummy2.html')


@app.route('/bgbau')
def bgbau_site():
    return send_from_directory(
        os.path.join(app.static_folder, 'BGBAU-Website', 'BGBAU'),
        'index.html'
    )

@app.route('/bgbau/<path:path>')
def bgbau_assets(path):
    return send_from_directory(
        os.path.join(app.static_folder, 'BGBAU-Website', 'BGBAU'),
        path
    )
@app.route('/www.bgbau.de/<path:path>')
def bgbau_mirror(path):
    root = os.path.join(app.static_folder, 'BGBAU-Website')

    full_path = os.path.join(root, 'www.bgbau.de', path)

    if os.path.isfile(full_path):
        directory = os.path.dirname(full_path)
        filename = os.path.basename(full_path)
        return send_from_directory(directory, filename)

    abort(404)


# ---- Website mirroring ----
# Downloads a page plus its CSS/images/fonts to static/BGBAU/mirrors/<name>/ and rewrites
# all references to local copies, so it can be shown in an <iframe> from our own
# origin (no X-Frame-Options / CSP frame-ancestors problems, works offline).
MIRROR_DIR = os.path.join(app.root_path, 'static', 'BGBAU', 'mirrors')
MIRROR_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36'
}
MIRROR_NAME_RE = re.compile(r'^[A-Za-z0-9_-]{1,40}$')   # also blocks path traversal
CSS_URL_RE = re.compile(r'url\(\s*[\'"]?(?!data:)([^\'")]+)[\'"]?\s*\)')
IMPORT_RE = re.compile(r'@import\s+([\'"])([^\'"]+)\1')   # @import "file.css" (url(...) form is covered above)

# Tiny replacement for Bootstrap's collapse JS, injected into mirrored pages whose
# scripts were stripped: makes accordions / FAQ sections and collapsible menus work.
ACCORDION_JS = """
(function () {
  function setState(panel, open) {
    panel.classList.toggle('show', open);
    document.querySelectorAll('[data-bs-target="#' + panel.id + '"]').forEach(function (b) {
      b.classList.toggle('collapsed', !open);
      b.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
  }
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-bs-toggle="collapse"]');
    if (!btn) {
      var a = e.target.closest('a[href="#"]');
      if (a) e.preventDefault();
      return;
    }
    e.preventDefault();
    var sel = btn.getAttribute('data-bs-target') || btn.getAttribute('href');
    var panel = sel ? document.querySelector(sel) : null;
    if (!panel) return;
    var open = !panel.classList.contains('show');
    var parentSel = panel.getAttribute('data-bs-parent');
    if (open && parentSel) {
      var parent = document.querySelector(parentSel);
      if (parent) parent.querySelectorAll('.collapse.show').forEach(function (el) {
        if (el !== panel) setState(el, false);
      });
    }
    setState(panel, open);
  });
})();
"""

# Sites to mirror automatically at startup. Each is shown at /mirror/<name>/
# MIRROR_REFRESH = False: only download if not mirrored yet (safe offline at the event)
# MIRROR_REFRESH = True:  re-download on every start (needs internet)
MIRROR_REFRESH = False
MIRROR_SITES = [
    {
        "name": "bim-safety-check",
        "url": "https://www.bgbau.de/themen/sicherheit-und-gesundheit/arbeitsschutz-organisieren/bim-safety-check",
        "keep_scripts": False,   # set True if the page needs its JavaScript
    },
    {
        "name": "bim-fall-check",
        "url": "https://cute-chaja-7c32c0.netlify.app/",
        "keep_scripts": True,   # the page is a self-unpacking JS bundle ("Unpacking...") - needs its script to render
    },
]


def mirror_site(url, name, keep_scripts=False):
    """Download a page plus its assets to static/mirrors/<name>/ and rewrite links to local copies."""
    site_dir = os.path.join(MIRROR_DIR, name)
    assets_dir = os.path.join(site_dir, 'assets')
    os.makedirs(assets_dir, exist_ok=True)

    session = requests.Session()
    session.headers.update(MIRROR_HEADERS)
    cache = {}

    skipped = []

    def localize_css(css, base_url):
        """Rewrite url(...) and @import "..." in CSS text so they point to local copies."""
        def url_repl(m):
            return f"url('{save_asset(urljoin(base_url, m.group(1).strip()))}')"

        def import_repl(m):
            return f'@import "{save_asset(urljoin(base_url, m.group(2).strip()))}"'

        css = IMPORT_RE.sub(import_repl, css)
        return CSS_URL_RE.sub(url_repl, css)

    def save_asset(asset_url):
        """Download one asset, return its local URL (or the original on failure).
        Keeps #fragments, which SVG sprites need (e.g. sprite.svg#icon-arrow)."""
        asset_url, fragment = urldefrag(asset_url)
        suffix = f'#{fragment}' if fragment else ''

        if not asset_url.startswith(('http://', 'https://')):
            return asset_url + suffix
        if asset_url in cache:
            return cache[asset_url] + suffix

        ext = os.path.splitext(urlparse(asset_url).path)[1].lower()[:6]
        fname = hashlib.sha1(asset_url.encode()).hexdigest()[:16] + ext
        local = f'/mirror/{name}/assets/{fname}'
        cache[asset_url] = local        # register first, so CSS files importing each other can't loop

        try:
            r = session.get(asset_url, timeout=15)
            r.raise_for_status()
        except requests.RequestException as e:
            print(f"  skip {asset_url}: {e}")
            skipped.append(asset_url)
            cache[asset_url] = asset_url
            return asset_url + suffix

        content = r.content

        # CSS: rewrite url(...) references (fonts, background images, icons, ...).
        # Decode as UTF-8 ourselves: requests assumes ISO-8859-1 for text/css without a
        # charset, which garbles icon-font characters in `content: "..."`.
        if ext == '.css' or 'text/css' in r.headers.get('Content-Type', ''):
            css = r.content.decode('utf-8', errors='replace')
            content = localize_css(css, asset_url).encode('utf-8')

        with open(os.path.join(assets_dir, fname), 'wb') as f:
            f.write(content)

        return local + suffix

    resp = session.get(url, timeout=15)
    resp.raise_for_status()
    soup = BeautifulSoup(resp.content, 'html.parser')   # bytes: lets bs4 read the page's own charset

    for base in soup.find_all('base'):
        base.decompose()

    if not keep_scripts:
        for s in soup.find_all('script'):
            s.decompose()
    else:
        for s in soup.find_all('script', src=True):
            s['src'] = save_asset(urljoin(url, s['src']))
            s.attrs.pop('integrity', None)

    for tag in soup.find_all('link', href=True):
        rel = ' '.join(tag.get('rel', []))
        if any(k in rel for k in ('stylesheet', 'icon', 'preload')):
            tag['href'] = save_asset(urljoin(url, tag['href']))
            tag.attrs.pop('integrity', None)

    for tag in soup.find_all(['img', 'source', 'video', 'audio'], src=True):
        if not tag['src'].startswith('data:'):
            tag['src'] = save_asset(urljoin(url, tag['src']))

    # lazy-loaded images (never iframes: those are YouTube etc. and need internet anyway)
    for tag in soup.find_all('img', attrs={'data-src': True}):
        if not tag['data-src'].startswith('data:'):
            tag['src'] = save_asset(urljoin(url, tag['data-src']))

    def localize_srcset(value):
        parts = []
        for candidate in value.split(','):
            bits = candidate.strip().split()
            if not bits or bits[0].startswith('data:'):
                continue
            bits[0] = save_asset(urljoin(url, bits[0]))
            parts.append(' '.join(bits))
        return ', '.join(parts)

    for tag in soup.find_all(srcset=True):          # <img srcset> and <picture><source srcset>
        tag['srcset'] = localize_srcset(tag['srcset'])

    # SVG <use href="sprite.svg#icon"> / <image href="...">
    for tag in soup.find_all(['use', 'image']):
        for attr in ('href', 'xlink:href'):
            val = tag.get(attr)
            if val and not val.startswith(('#', 'data:')):
                tag[attr] = save_asset(urljoin(url, val))

    for tag in soup.find_all(style=True):           # inline style="background:url(...)"
        tag['style'] = localize_css(tag['style'], url)

    for tag in soup.find_all('style'):              # <style> blocks
        if tag.string:
            tag.string = localize_css(tag.string, url)

    # Remove cookie banners / consent overlays. The CookieFirst banner itself is created by
    # a script (already stripped); what stays in the HTML are the consent texts and
    # "Cookies akzeptieren" buttons on top of the YouTube embeds. The video thumbnail stays.
    for tag in soup.select('.cookie-overlay-image__container, [id^="cookiefirst"], '
                           '[class*="cookiefirst-root"], [class*="cookie-banner"], '
                           '[class*="cookie-notice"], #CybotCookiebotDialog'):
        tag.decompose()
    for tag in soup.find_all('iframe', attrs={'data-cookiefirst-category': True}):
        tag.decompose()      # empty consent-gated iframes (need internet anyway)

    # Make remaining links/forms inert so the kiosk can't navigate away
    for a in soup.find_all('a', href=True):
        if not a['href'].startswith('#'):
            a['href'] = '#'
    for form in soup.find_all('form'):
        form['action'] = '#'

    # Scripts are stripped -> add a small accordion/collapse handler so the FAQ works
    if not keep_scripts and soup.body:
        js = soup.new_tag('script')
        js.string = ACCORDION_JS
        soup.body.append(js)

    with open(os.path.join(site_dir, 'index.html'), 'w', encoding='utf-8') as f:
        f.write(str(soup))

    return {"name": name, "source": url, "assets": len(cache), "skipped": skipped}


def ensure_mirrors():
    """Mirror every site in MIRROR_SITES that isn't downloaded yet (or all, if MIRROR_REFRESH)."""
    for site in MIRROR_SITES:
        name = site["name"]
        index_file = os.path.join(MIRROR_DIR, name, 'index.html')

        if os.path.isfile(index_file) and not MIRROR_REFRESH:
            print(f"Mirror '{name}' already present, skipping download.")
            continue

        print(f"Mirroring {site['url']} -> /mirror/{name}/ ...")
        try:
            result = mirror_site(site["url"], name, keep_scripts=site.get("keep_scripts", False))
            print(f"Mirror '{name}' done ({result['assets']} assets, {len(result['skipped'])} skipped).")
        except Exception as e:
            # Don't crash the kiosk if we're offline or the site is down
            print(f"Mirror '{name}' failed: {e}")


@app.route('/api/mirror', methods=['POST'])
def api_mirror():
    """POST {"url": "https://...", "name": "bgbau", "keep_scripts": false}"""
    data = request.get_json(silent=True) or {}
    url = data.get('url', '')
    name = data.get('name', '')

    if not url.startswith(('http://', 'https://')):
        return jsonify({"error": "url must start with http:// or https://"}), 400
    if not MIRROR_NAME_RE.match(name):
        return jsonify({"error": "name must be 1-40 chars: letters, digits, _ or -"}), 400

    try:
        result = mirror_site(url, name, keep_scripts=bool(data.get('keep_scripts')))
    except requests.RequestException as e:
        return jsonify({"error": f"download failed: {e}"}), 502

    result["iframe_src"] = f"/mirror/{name}/"
    return jsonify(result)


@app.route('/mirror/<name>/')
def mirror_index(name):
    if not MIRROR_NAME_RE.match(name):
        abort(404)
    return send_from_directory(os.path.join(MIRROR_DIR, name), 'index.html')


@app.route('/mirror/<name>/<path:path>')
def mirror_assets(name, path):
    if not MIRROR_NAME_RE.match(name):
        abort(404)
    return send_from_directory(os.path.join(MIRROR_DIR, name), path)


@app.route('/stream')
def stream():
    def event_stream():
        last_sent = None
        last_encoder_sent_time = 0.0

        while True:
            with yaw_lock:
                yaw_to_send = current_yaw

            if yaw_to_send != last_sent:
                yield f"data: [{yaw_to_send:.2f}]\n\n"
                last_sent = yaw_to_send

            with encoder_activity_lock:
                activity_time = last_encoder_activity_time

            if activity_time > last_encoder_sent_time:
                last_encoder_sent_time = activity_time
                yield "event: encoder\ndata: active\n\n"

            threading.Event().wait(0.02)

    return Response(event_stream(), mimetype="text/event-stream")


def run_flask():
    app.run(port=5000, debug=False, use_reloader=False)


# ---- Helpers for automatic browser opening ----
def is_server_running(host='localhost', port=5000, timeout=1):
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def open_browser_kiosk(url):
    """Launch Chrome/Edge in kiosk mode with a persistent profile."""
    if platform.system() != 'Windows':
        webbrowser.open(url)
        return

    profile_dir = os.path.join(
        os.path.dirname(os.path.abspath(__file__)),
        'chrome-kiosk-profile'
    )
    os.makedirs(profile_dir, exist_ok=True)

    extra_flags = [
        '--kiosk',
        '--new-window',
        f'--user-data-dir={profile_dir}',
        '--disable-infobars',
        '--disable-session-crashed-bubble',
        '--disable-pinch',
        '--overscroll-history-navigation=0',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-notifications',
        '--disable-save-password-bubble',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-popup-blocking',
        '--hide-crash-restore-bubble',
    ]

    browser_paths = [
        r'C:\Program Files\Google\Chrome\Application\chrome.exe',
        r'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
        os.path.expandvars(r'%LOCALAPPDATA%\Programs\Google\Chrome\Application\chrome.exe'),
        r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
        r'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
        os.path.expandvars(r'%LOCALAPPDATA%\Programs\Microsoft\Edge\Application\msedge.exe'),
    ]

    for path in browser_paths:
        if os.path.exists(path):
            print(f"Launching kiosk with persistent profile: {path}")
            print(f"Profile: {profile_dir}")
            subprocess.Popen([path] + extra_flags + [url])
            return

    print("No Chrome/Edge found. Opening default browser (no kiosk).")
    webbrowser.open(url)


def main():
    ensure_mirrors()

    flask_thread = threading.Thread(target=run_flask, daemon=True)
    flask_thread.start()

    ser_thread = threading.Thread(target=serial_thread, daemon=True)
    ser_thread.start()

    print("Waiting for Flask server to start...")
    for _ in range(10):
        if is_server_running():
            break
        time.sleep(1)
    else:
        print("Flask server not ready, opening browser anyway...")

    print("The Browser will open soon. Visit 127.0.0.1:5000 for the interface. /debug shows additional values.")
    if FINAL_MODE:
        open_browser_kiosk('http://localhost:5000/')

    # Keep the main thread alive (threads are daemon)
    ser_thread.join()
    flask_thread.join()


if __name__ == "__main__":
    main()