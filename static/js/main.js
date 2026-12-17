import * as THREE from 'three';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {DRACOLoader} from 'three/addons/loaders/DRACOLoader.js';
import {Rhino3dmLoader} from 'three/addons/loaders/3DMLoader.js';

import {CONFIG} from './steps.js';
import {StepFlow} from './step-engine.js';

// ----------------------------------------------------------------------------
// Tunables
// ----------------------------------------------------------------------------

// Global size multiplier for the whole model. 1 = as authored.
// Meshes and hotspots both live under modelRoot, so they scale together.
const MODEL_SCALE = 0.01;

// Green of the safety objects. Paste the exact hex from steps.js (tint) or the 3dm material.
const SAFETY_GREEN = "#b5f3af";   // placeholder, replace with your safety-object green
const GROUND_COLOR =  '#9a9a9a';  // Grundfläche: warm light grey, different from the white building
const BG_COLOR =  '#d3e6f5';
// Where the debug panel persists its camera/light values across reloads.
const DEBUG_STORAGE_KEY = 'debug.cameraLights.v2';

// Shadow map types exposed in the debug panel.
const SHADOW_TYPES = {
    'Basic (hard)': THREE.BasicShadowMap,
    'PCF':          THREE.PCFShadowMap,
    'PCF Soft':     THREE.PCFSoftShadowMap,
    'VSM':          THREE.VSMShadowMap,
};

// Debug light-direction arrows
const lightViz = new THREE.Group();          // added to the scene on first use
let lightVizItems = [];                      // { light, arrow, dot }

function shadowTypeName(type) {
    for (const [name, t] of Object.entries(SHADOW_TYPES)) {
        if (t === type) return name;
    }
    return 'PCF Soft';
}

function applyShadowType(name) {
    const type = SHADOW_TYPES[name];
    if (type === undefined || type === renderer.shadowMap.type) return;

    renderer.shadowMap.type = type;
    renderer.shadowMap.needsUpdate = true;

    // Materials need recompiling when the shadow sampling changes.
    scene.traverse((obj) => {
        if (!obj.material) return;
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        mats.forEach((m) => { if (m) m.needsUpdate = true; });
    });
}

function applyShadowIntensity(light, v) {
    // LightShadow.intensity requires three.js r165+
    if (!('intensity' in light.shadow)) {
        console.warn('[shadows] shadow.intensity not supported by this three.js version');
        return;
    }
    light.shadow.intensity = v;
    light.shadow.needsUpdate = true;
}

// Debug fly-keys (only active while the debug panel is open):
//   U forward · J back · H left · K right · I up · Z down
const MOVE_KEYS = new Set(['KeyU', 'KeyH', 'KeyJ', 'KeyK', 'KeyZ', 'KeyI']);

// ----------------------------------------------------------------------------
// State
// ----------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);

const stageEl = $('stage');
const actionsEl = $('step-actions');
const hotspotLayerEl = $('hotspot-layer');
const prevBtn = $('btn-prev');
const nextBtn = $('btn-next');
const freeBtn = $('btn-free');
const overlayEl = $('hotspot-overlay');
let activeHotspots = new Set();

// Screensaver, info box, view shift
let screensaverEl = null;                    // full-screen overlay image (step 0)
let infoBoxEl = null;                        // left info box (3 headlines + 3 images)
let infoBoxOpen = false;
let viewShift = 0, lastShift = -1, lastViewW = 0, lastViewH = 0;   // px the 3D view is moved right
let lastEncoderDeg = null;                   // baseline to detect "model was moved"
const tintCache = new WeakMap();             // Material -> Map<hex, tinted clone>
let websiteOverlayEl = null;
let websiteFrameEl = null;
let websiteBtnEl = null;
let clickDummyBtnEl = null;
let clickDummyUrl = null;                    // set per step: Absturz -> /clickdummy, Gefahren -> /clickdummy2


let renderer, scene, camera, controls;
let keyLight, fillLight, sun2Light;          // exposed for the debug panel
const modelRoot = new THREE.Group();         // everything rotates with the table
const nodeGroups = new Map();                // Object3D -> Set<partName>
const partNodes = new Map();                 // partName -> Set<mesh> (for transparency)
const materialBaseline = new WeakMap();      // Material -> {transparent, opacity, depthWrite}
const origMaterials = new WeakMap();         // mesh  -> Material[] (authored, possibly shared)
const hotspotItems = new Map();              // id -> { def, el, local: Vector3 }
const pointer = new THREE.Vector2();        // mouse NDC used for ray-picking
const raycaster = new THREE.Raycaster();    // click → model surface
let clickMarker = null;                     // 3D marker pinned to the model
let clickLocal = new THREE.Vector3();       // marker position in model space
let clickLabel = null;                      // HTML label showing the coords
let downX = 0, downY = 0;                 // pointer-down position (to ignore drags)

// Rhino layers (3dm) — shown/toggled in the debug panel
const modelLayers = new Map();               // modelId -> Rhino layer table (for point objects)
const layerInfo = new Map();               // key -> { label, color, rhinoVisible, meshes:Set<Mesh> }
const hiddenLayers = new Set();              // layer keys switched off in the debug panel
let currentStep = null;                      // so layer toggles can re-apply step visibility
let layerSectionEl = null;

let flow;
let freeMode = false;
// World-space Y of the model's lowest point — used to keep the 360° camera above the floor.
let floorY = 0;
// World-space height of the visible walkable floor above the model's bounding-box
// minimum. The 360° camera is clamped to this height so it can't sink into the
// ground. Units are world space (i.e. AFTER MODEL_SCALE), so small numbers here.
const FLOOR_OFFSET = 2;   // ← tune to your ground/terrace mesh

let targetYaw = 0;
let lastAcceptedDeg = null;
const ENCODER_DEADBAND_DEG = 0.3;           // ignore encoder changes smaller than this                           // radians, from the encoder
const rotationLerpSpeed = CONFIG.rotationLerpSpeed ?? 4.5;
let lastFrameTime = performance.now();       // THREE.Clock is deprecated

// Debug panel state — declared here so it exists before bootstrap() runs.
let debugPanel = null;
let debugOpen = false;
let infoVisible = false;         // model position/rotation overlay (shown in D mode)
const debugRows = [];                        // { input, val, getValue }
const debugColors = [];                     // { input, val, getHex } — light color pickers
const debugCam = {azimuth: 0, elevation: 0, distance: 10};
const debugMove = {speed: 5};                // fly speed (scene units / second)
const moveKeys = new Set();                  // currently held fly-keys
const _mFwd = new THREE.Vector3();
const _mRight = new THREE.Vector3();
const _mMove = new THREE.Vector3();
const _UP = new THREE.Vector3(0, 1, 0);
let DEFAULTS = null;                         // captured once at init
let saveTimer = null;

// Gefahrstoffe colours: overrides set in the debug panel (partName -> '#rrggbb')
const gfColors = {};
const GF_DEFAULTS = (() => {
    const out = {};
    CONFIG.steps.forEach((s) =>
        Object.entries(s.tint ?? {}).forEach(([k, hex]) => {
            if (k.startsWith('gf_') && !(k in out)) out[k] = hex;
        }));
    return out;
})();


// Page shown in the website overlay (btn-web). Relative, so it works on localhost and 127.0.0.1 alike.
const WEBSITE_URL = '/mirror/bim-safety-check/';

function reapplyTint() {
    if (!currentStep) return;
    applyTransparency(currentStep);   // restores authored materials first
    applyTint(currentStep);
}

function logGfColors() {
    const lines = Object.keys(GF_DEFAULTS)
        .map((k) => `    ${k.replace('gf_', '')}: '${gfColors[k] ?? GF_DEFAULTS[k]}',`);
    const text = 'const GF = {\n' + lines.join('\n') + '\n};';
    console.log(text);
    navigator.clipboard?.writeText(text).catch(() => {});
}

const SHIELD_SVG =
    '<svg viewBox="0 0 24 24"><path d="M12 3l8 3v6c0 4.5-3.2 7.9-8 9-4.8-1.1-8-4.5-8-9V6z"/><path d="M8.5 12l2.5 2.5 4.5-5"/></svg>';

// Danger hotspot: triangle with "!" (colour comes from the hotspot definition).
function dangerSvg(color) {
    return '<svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg">' +
        `<path d="M20 4 L37.5 34.5 H2.5 Z" fill="${color}" stroke="#ffffff" stroke-width="3" stroke-linejoin="round"/>` +
        '<rect x="18.3" y="14" width="3.4" height="11" rx="1.7" fill="#ffffff"/>' +
        '<circle cx="20" cy="29.2" r="2" fill="#ffffff"/>' +
        '</svg>';
}

// Info hotspot: round white marker with an "i".
const INFO_SVG =
    '<svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg">' +
    '<circle cx="20" cy="20" r="18" fill="#ffffff" stroke="#9aa3ad" stroke-width="3"/>' +
    '<circle cx="20" cy="12.5" r="2.6" fill="#33404d"/>' +
    '<rect x="18" y="17" width="4" height="12.5" rx="2" fill="#33404d"/>' +
    '</svg>';

// Default hotspot marker: cyan circle with a white smiley face.
const SMILEY_SVG =
    '<svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg">' +
    '<circle cx="20" cy="20" r="18" fill="#00d8f0" stroke="#0aa9c4" stroke-width="3"/>' +
    '<circle cx="20" cy="14.5" r="3.2" fill="#ffffff"/>' +
    '<path d="M12 22 q8 7 16 0" stroke="#ffffff" stroke-width="3.4" fill="none" stroke-linecap="round"/>' +
    '</svg>';

// ----------------------------------------------------------------------------
// Bootstrap
// ----------------------------------------------------------------------------
(async function bootstrap() {
    initRenderer();
    initUI();
    initDebugState();          // seed defaults, then apply saved (if any)
    buildDebugPanel();         // reads whatever state we ended up with

    await loadModels();
    computeModelCenter();      // pivot for the table rotation (and the 360° camera target)
    assignNetMaterials();
    renderLayerPanel();        // fill the "Layers" section of the debug panel
    fitShadowCameras();
//addGroundPlane();

    indexParts();
    buildHotspots();
    snapHazardMarkers();

    flow = new StepFlow(CONFIG.steps, {startId: CONFIG.startStep, onChange: onStepChange});
    flow.validate({parts: CONFIG.parts, hotspots: CONFIG.hotspots})
        .forEach((p) => console.warn(`[steps] ${p}`));

    $('loading-overlay').style.display = 'none';

flow.start();
initIdleTimer();
    renderer.setAnimationLoop(animate);
    initServerSentEvents();
})();

    function tuneShadow(light, normalBias, bias = -0.001) {
    light.shadow.bias = bias;
    light.shadow.normalBias = normalBias;
}

function initRenderer() {
    scene = new THREE.Scene();
                    // soft sky blue
    scene.background = new THREE.Color(BG_COLOR);
    scene.fog = new THREE.Fog(BG_COLOR, 60, 400);    // fades the far ground into the sky
    modelRoot.scale.setScalar(MODEL_SCALE);
    scene.add(modelRoot);

    camera = new THREE.PerspectiveCamera(30, 1, 0.1, 2000);
    camera.position.set(-6, 4, 7);
    scene.add(camera);                               // required for the camera light

    // Camera light from the old version: soft spot that travels with the camera (no shadows, too costly)
    const cameraLight = new THREE.SpotLight(0xffffff, 8, 0, Math.PI / 4, 0.4, 1.5);
    cameraLight.position.set(0, 0, 0.2);
    cameraLight.castShadow = false;
    const cameraLightTarget = new THREE.Object3D();
    cameraLightTarget.position.set(0, 0, -1);
    camera.add(cameraLight, cameraLightTarget);
    cameraLight.target = cameraLightTarget;

    renderer = new THREE.WebGLRenderer({antialias: true});
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;   // smoother edges, hides remaining acne
    renderer.toneMapping = THREE.ACESFilmicToneMapping;   // as in the old version: filmic contrast curve
    renderer.toneMappingExposure = 0.9;
    stageEl.prepend(renderer.domElement);

    controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.minDistance = 0.1 * MODEL_SCALE;
    controls.maxDistance = 1000;                     // large enough for the extended debug distance slider
    setControlsEnabled(false);

    // ---- Lights: two suns + a fill, all casting shadows, plus a soft sky bounce ----
    scene.add(new THREE.AmbientLight(0xffffff, 1.325));   // as in the old version

    // Sun 1 (key): lower (~33° instead of ~45°) so the openings get real shadows.
    // Position = direction only; fitShadowCameras() sets distance + target.
    keyLight = new THREE.DirectionalLight(0xffffff, 4);
    keyLight.position.set(5.5, 6.5, -3);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(4096, 4096);
    keyLight.shadow.bias = -0.0003;
    keyLight.shadow.normalBias = 0.015;              // was 0.06: lets shadows reach into narrow openings
    keyLight.shadow.radius = 2;
    scene.add(keyLight, keyLight.target);

    // Fill: casts a (softer) shadow too, from the shaded side
    fillLight = new THREE.DirectionalLight(0x3a5a8f, 0.3);
    fillLight.position.set(-6, 3, 5);
    fillLight.castShadow = true;
    fillLight.shadow.mapSize.set(2048, 2048);        // half the key resolution: cheaper, fill shadows are soft anyway
    fillLight.shadow.bias = -0.0003;
    fillLight.shadow.normalBias = 0.015;
    fillLight.shadow.radius = 3;
    scene.add(fillLight, fillLight.target);          // target must be in the scene to take effect

    // Sun 2: from the other side and lower, so its shadows cross the first sun's.
    sun2Light = new THREE.DirectionalLight(0xd6d6d6, 6.5);
    sun2Light.position.set(4.8, 3, 7.7);
    sun2Light.castShadow = true;
    sun2Light.shadow.mapSize.set(4096, 4096);
    sun2Light.shadow.bias = -0.0003;
    sun2Light.shadow.normalBias = 0.015;
    sun2Light.shadow.radius = 2;
    scene.add(sun2Light, sun2Light.target);


tuneShadow(keyLight, 0.05, -0.0008);     // less acne: more bias along the normal
tuneShadow(sun2Light, 0.05, -0.0008);
tuneShadow(fillLight, 0.1, -0.001);       // 2048 map + low angle

    // Keep the canvas matched to the grey stage (not the whole window).
    new ResizeObserver(resize).observe(stageEl);
    resize();
}


// Centre of the whole model in modelRoot's local space (measured unrotated).
// The table rotation pivots around it instead of around the scene origin.
const modelCenter = new THREE.Vector3();

function computeModelCenter() {
    const savedRot = modelRoot.rotation.y;
    const savedPos = modelRoot.position.clone();
    modelRoot.rotation.y = 0;
    modelRoot.position.set(0, 0, 0);
    modelRoot.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(modelRoot);
    box.getCenter(modelCenter);
    floorY = box.min.y;                  // ← new: floor of the whole model
    modelRoot.rotation.y = savedRot;
    modelRoot.position.copy(savedPos);
    applyRotationPivot();
}

// Yaw about the vertical axis through modelCenter: R·(p − c) + c = R·p + (c − R·c).
// Local positions (hotspots etc.) stay valid because only modelRoot's transform changes.
function applyRotationPivot() {
    const th = modelRoot.rotation.y;
    const cos = Math.cos(th), sin = Math.sin(th);
    modelRoot.position.set(
        modelCenter.x - (cos * modelCenter.x + sin * modelCenter.z),
        0,
        modelCenter.z - (-sin * modelCenter.x + cos * modelCenter.z),
    );
}

function fitShadowCameras() {
    modelRoot.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(modelRoot);
    const c = box.getCenter(new THREE.Vector3());
    const R = box.getSize(new THREE.Vector3()).length() / 2;   // sphere around the model: covers every table rotation

    // All lights: placed at distance 2R from the model centre, aiming at it,
    // with a shadow frustum that covers the whole model sphere.
    [keyLight, fillLight, sun2Light].forEach((light) => {
        const dir = light.position.clone().normalize();
        light.position.copy(c).addScaledVector(dir, R * 2);
        light.target.position.copy(c);
        light.target.updateMatrixWorld();

        const d = light.position.distanceTo(c);
        Object.assign(light.shadow.camera, {
            left: -R, right: R, top: R, bottom: -R,
            near: Math.max(d - R, 0.1), far: d + R,
        });
        light.shadow.camera.updateProjectionMatrix();
    });

    // "Reset to defaults" in the debug panel must restore these fitted positions
    if (DEFAULTS) {
        DEFAULTS.key.position = keyLight.position.toArray();
        DEFAULTS.fill.position = fillLight.position.toArray();
        DEFAULTS.sun2.position = sun2Light.position.toArray();
    }
    refreshDebugRows();
}


function resize() {
    const w = Math.max(1, stageEl.clientWidth);
    const h = Math.max(1, stageEl.clientHeight);
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
}

function setControlsEnabled(on) {
    controls.enableRotate = on;
    controls.enablePan = on;
    controls.enableZoom = on;
}


// ----------------------------------------------------------------------------
// Models and parts
// ----------------------------------------------------------------------------
async function loadModels() {
    const draco = new DRACOLoader();
    draco.setDecoderPath(
        'static/js/vendor/three/examples/jsm/libs/draco/gltf/'
    );
    draco.setDecoderConfig({type: 'js'});

    const gltfLoader = new GLTFLoader()
        .setCrossOrigin('anonymous')
        .setDRACOLoader(draco);

    const rhinoLoader = new Rhino3dmLoader();
    rhinoLoader.setLibraryPath(
        'static/js/vendor/three/examples/jsm/libs/rhino3dm/'
    );

    const progress = CONFIG.models.map(() => 0);

    const report = () => {
        const pct = Math.round((progress.reduce((a, b) => a + b, 0) / progress.length) * 100);
        $('loading-bar-fill').style.width = `${pct}%`;
        $('loading-progress-text').textContent = `${pct}%`;
    };

    await Promise.all(CONFIG.models.map(async (cfg, i) => {
        try {
            const is3dm = cfg.path.toLowerCase().endsWith('.3dm');
            const loader = is3dm ? rhinoLoader : gltfLoader;

            const loaded = await loader.loadAsync(cfg.path, (xhr) => {
                progress[i] = xhr.total > 0 ? xhr.loaded / xhr.total : 0;
                report();
            });

            const root = loaded.scene ?? loaded;

            root.userData.modelId = cfg.id;
            if (is3dm) registerLayers(root, cfg.id);   // collect Rhino layers for the debug panel

            root.scale.setScalar(cfg.scale ?? 1);
            if (cfg.position) root.position.set(...cfg.position);

            // Rotate -90° about X around the model's own centre.
            // Measured after scale and position are set, before rotating.
            const box = new THREE.Box3().setFromObject(root);
            const c = box.getCenter(new THREE.Vector3());
            const a = THREE.MathUtils.degToRad(-90);
            root.rotation.x = a;
            root.position.add(c.clone().sub(c.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), a)));

            root.traverse((node) => {
                node.userData.modelId = cfg.id;
                if (!node.isMesh) return;

                node.castShadow = true;
                node.receiveShadow = true;

                const mats = Array.isArray(node.material) ? node.material : [node.material];
                mats.forEach((m) => {
                    if (!m) return;
                    m.side = THREE.DoubleSide;
                                        if (!materialBaseline.has(m)) {
                        materialBaseline.set(m, {
                            transparent: !!m.transparent,
                            opacity: m.opacity ?? 1,
                            depthWrite: m.depthWrite,
                        });
                    }
                });
            });

            modelRoot.add(root);
        } catch (err) {
            console.error(`Failed to load model "${cfg.id}" (${cfg.path}):`, err);
        } finally {
            progress[i] = 1;
            report();
        }
    }));
}

// ----------------------------------------------------------------------------
// Rhino layers (3dm)
// Layers come from root.userData.layers; each object's attributes carry a
// layerIndex. Brep objects load as groups, so the attributes may sit on an
// ancestor of the mesh — we walk up to find them.
// ----------------------------------------------------------------------------
function registerLayers(root, modelId) {
    const layers = root.userData.layers ?? [];
    modelLayers.set(modelId, layers);

    console.log(
        `[layers] ${modelId}:`,
        layers,
        'sample attrs:',
        root.children[0]?.userData?.attributes
    );

    // Objects on the "Punkte ..." layers only mark positions for the hotspots:
    // they stay invisible (the hotspot markers themselves are HTML overlays).
    const isPunkteLayer = (name) => /^punkte/i.test(name ?? '');

    root.traverse((node) => {

        // Rhino points load as THREE.Points (not meshes) – hide them here.
        if (!node.isMesh) {
            const li = node.userData?.attributes?.layerIndex;
            if (li !== undefined && isPunkteLayer(layers[li]?.name)) node.visible = false;
            return;
        }

        let n = node;
        let idx;

        while (n && idx === undefined) {
            idx = n.userData?.attributes?.layerIndex;
            n = n.parent;
        }

        if (idx === undefined) return;

        const key = `${modelId}:${idx}`;

        if (!layerInfo.has(key)) {
            const l = layers[idx];

            layerInfo.set(key, {
                label: l?.name ?? `Layer ${idx}`,
                color: l?.color,
                rhinoVisible: l?.visible !== false,
                meshes: new Set(),
            });
        }

        node.userData.layerKey = key;

        const info = layerInfo.get(key);

        // "Punkte" layers: hidden by default (toggle in the debug panel's Layers list).
        if (isPunkteLayer(info.label)) {
            hiddenLayers.add(key);
            node.visible = false;
        }

        info.meshes.add(node);

        // ----------------------------------------------------
        // Safety net layer -> always use net texture
        // ----------------------------------------------------
        if (
            info.label &&
            info.label
                .toLowerCase()
                .includes('netze')
        ) {

            node.userData.isSafetyNet = true;

            node.material = getSafetyNetMaterial();

            console.log(
                '[SafetyNet]',
                node.name,
                info.label
            );
        }

        // ----------------------------------------------------
        // Ground layer -> grey
        // ----------------------------------------------------
        if (info.label && /grundfl.{1,3}che/i.test(info.label)) {
            node.material = Array.isArray(node.material)
                ? node.material.map((m) => { const c = m.clone(); c.color.set(GROUND_COLOR); return c; })
                : (() => { const c = node.material.clone(); c.color.set(GROUND_COLOR); return c; })();
        }

        // ----------------------------------------------------
        // Wall opening edges -> always blue
        // ----------------------------------------------------
        if (
            info.label &&
            info.label
                .toLowerCase()
                .includes('absturzkante an wandöffnung')
        ) {

            node.userData.isWallHazard = true;

            if (Array.isArray(node.material)) {

                node.material = node.material.map((m) => {
                    const clone = m.clone();
                    clone.color.set('#1e88e5');   // was '#e53935'
                    return clone;
                });

            } else if (node.material) {

                node.material = node.material.clone();
                node.material.color.set('#1e88e5');   // was '#e53935'
            }

            console.log(
                '[WallHazard]',
                node.name,
                info.label
            );
        }
    });
}

// Layer visibility sits on top of the step visibility.
function applyLayerFilter() {
    layerInfo.forEach(({meshes}, key) => {
        const hidden = hiddenLayers.has(key);
        meshes.forEach((m) => {
            if (hidden) m.visible = false;
            else if (!nodeGroups.has(m)) m.visible = true;   // step logic owns grouped nodes
        });
    });
}

function setLayerHidden(key, hidden) {
    if (hidden) hiddenLayers.add(key); else hiddenLayers.delete(key);
    if (currentStep) applyVisibility(currentStep);           // restore step state first
    applyLayerFilter();
    occludersDirty = true;
}

function renderLayerPanel() {
    if (!layerSectionEl) return;
    layerSectionEl.replaceChildren();
    layerSectionEl.appendChild(section(`Layers (${layerInfo.size})`));

    if (layerInfo.size === 0) {
        const none = document.createElement('div');
        none.textContent = 'no 3dm layers found – see console';
        none.style.color = '#888';
        layerSectionEl.appendChild(none);
        return;
    }

    const boxes = [];
    const setAll = (on) => {
        layerInfo.forEach((_, key) => {
            if (on) hiddenLayers.delete(key); else hiddenLayers.add(key);
        });
        boxes.forEach(({cb, key}) => { cb.checked = !hiddenLayers.has(key); });
        if (currentStep) applyVisibility(currentStep);
        applyLayerFilter();
        occludersDirty = true;
    };

    layerSectionEl.appendChild(buttonRow([
        {label: 'All', onClick: () => setAll(true)},
        {label: 'None', onClick: () => setAll(false)},
    ]));

    layerInfo.forEach((info, key) => {
        const row = document.createElement('label');
        row.style.cssText = 'display:flex; align-items:center; gap:6px; margin:3px 0; cursor:pointer;';

        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !hiddenLayers.has(key);
        cb.addEventListener('change', () => setLayerHidden(key, !cb.checked));
        boxes.push({cb, key});

        const sw = document.createElement('span');
        const c = info.color;
        sw.style.cssText = 'flex:0 0 10px; height:10px; border-radius:2px; border:1px solid #555;' +
            `background:${c ? `rgb(${c.r},${c.g},${c.b})` : '#777'};`;

        const name = document.createElement('span');
        name.textContent = info.label + (info.rhinoVisible ? '' : '  (off in Rhino)');
        name.style.cssText = 'flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;';

        const count = document.createElement('span');
        count.textContent = info.meshes.size;
        count.style.color = '#888';

        row.append(cb, sw, name, count);
        layerSectionEl.appendChild(row);
    });
}


// Nearest non-empty name at or above a node (what the debug label shows as "node:")
function ownName(node) {
    for (let n = node; n && n !== modelRoot; n = n.parent) {
        const nm = n.name || n.userData?.attributes?.name;
        if (nm) return nm;
    }
    return '';
}


// A parts pattern can be a string or an object:
//   'model:<id>'     → the whole model file (matches by userData.modelId)
//   {contains:'...'} → any node whose name contains this substring (case-insensitive)
//   {re:'...'}       → a regular expression against the node name (case-insensitive)
//   {layer:'...'}    → a regular expression against the Rhino layer name (meshes only)
//   any other string → treated as a regular expression (as before)
function compilePattern(p) {
    if (p && typeof p === 'object') {
                if (typeof p.mesh === 'string') return {mesh: new RegExp(p.mesh, 'i')};
        if (typeof p.layer === 'string') return {layer: new RegExp(p.layer, 'i')};
        if (typeof p.re === 'string') return {re: new RegExp(p.re, 'i')};
        if (typeof p.contains === 'string') return {contains: p.contains.toLowerCase()};
        if (p.model) return {model: p.model};
    }
    if (typeof p === 'string' && p.startsWith('model:')) return {model: p.slice(6)};
    return {re: new RegExp(p, 'i')};
}

function patternHit(p, node) {
    const nodeName =
        node.name ||
        node.userData?.attributes?.name ||
        '';

        if (p.mesh) {                        // meshes only, matched on their own name
        if (!node.isMesh) return false;
        return p.mesh.test(ownName(node));
    }

    if (p.layer) {                       // Rhino layer name – meshes only (avoids parent/child nesting)
        if (!node.isMesh) return false;
        return p.layer.test(layerInfo.get(node.userData.layerKey)?.label ?? '');
    }
    if (p.model) return node.userData.modelId === p.model;
    if (p.contains) return nodeName.toLowerCase().includes(p.contains);
    return p.re.test(nodeName);
}

function collectMeshLeaves(node, out) {
    if (node.isMesh) out.add(node);
    for (const c of node.children) collectMeshLeaves(c, out);
}

// Maps every node (and its descendant meshes) to the part names it belongs to.
function indexParts() {
    const compiled = Object.entries(CONFIG.parts).map(([name, patterns]) => [
        name,
        patterns.map(compilePattern),
    ]);

    const counts = Object.fromEntries(compiled.map(([name]) => [name, 0]));

    modelRoot.traverse((node) => {
        if (node === modelRoot) return;
        compiled.forEach(([name, patterns]) => {
            const hit = patterns.some((p) => patternHit(p, node));
            if (!hit) return;
            if (!nodeGroups.has(node)) nodeGroups.set(node, new Set());
            nodeGroups.get(node).add(name);
            counts[name]++;
            // Remember the actual mesh nodes so transparency can be applied
            // even when a part pattern matched a parent (non-mesh) node.
            if (!partNodes.has(name)) partNodes.set(name, new Set());
            collectMeshLeaves(node, partNodes.get(name));
        });
    });

    Object.entries(counts).forEach(([name, n]) => {
        if (n === 0) console.warn(`[parts] "${name}" matched no nodes — press L for node names, or check the "[layers]" console line / debug panel for layer names`);
    });
}


let safetyNetMaterial = null;
// Texture repeats per net orientation. Lower number = coarser net.
const NET_REPEAT = {horizontal: 8, vertical: 2};
const safetyNetMaterials = {};

function getSafetyNetMaterial(kind = 'horizontal') {
    if (safetyNetMaterials[kind]) return safetyNetMaterials[kind];

    const tex = new THREE.TextureLoader().load(
        'static/BGBAU/images/textures/construction_net.png'
    );

    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(NET_REPEAT[kind], NET_REPEAT[kind]);
    tex.anisotropy = renderer.capabilities.getMaxAnisotropy();

    const mat = new THREE.MeshStandardMaterial({
        map: tex,
        alphaMap: tex,            // green channel → alpha: black = 0, net lines = high
        alphaTest: 0.05,          // pixels below this are discarded (cut-out, no sorting issues)
        transparent: false,       // keep false: avoids transparency sorting artifacts
        side: THREE.DoubleSide,
        color: new THREE.Color(SAFETY_GREEN),
        roughness: 0.9,
        metalness: 0.0,
    });

    safetyNetMaterials[kind] = mat;
    return mat;
}

// Vertical nets get the coarser material. Runs after loading, when the model is in its
// final orientation (Y = up). A net is "vertical" if it is not flat in height.
function assignNetMaterials() {
    modelRoot.updateMatrixWorld(true);
    const box = new THREE.Box3();
    const size = new THREE.Vector3();

    modelRoot.traverse((node) => {
        if (!node.isMesh || !node.userData.isSafetyNet) return;
        box.setFromObject(node, true).getSize(size);
        const vertical = size.y > 0.25 * Math.max(size.x, size.z);
        const kind = vertical ? 'vertical' : 'horizontal';

        const mat = getSafetyNetMaterial(kind);
        node.material = mat;
        node.userData.netKind = kind;
        if (!materialBaseline.has(mat)) {
            materialBaseline.set(mat, {transparent: false, opacity: 1, depthWrite: true});
        }
    });
}


function applyVisibility(step) {
    const showAll = step.visible === undefined || step.visible === 'all';
    const shown = new Set(showAll ? [] : step.visible);
    const hidden = new Set(step.hidden ?? []);

    nodeGroups.forEach((groups, node) => {
        const names = [...groups];
        let visible = showAll || names.some((g) => shown.has(g));
        if (names.some((g) => hidden.has(g))) visible = false;
        node.visible = visible;
    });
}

// Transparent parts ---------------------------------------------------------
// step.transparent: { partName: opacity, 'model:<id>': opacity }  (opacity 0..1)
// Omitted / empty → every material is restored to its authored transparency.

function applyTransparency(step) {
    // First restore every previously-matched mesh to its authored material.
    partNodes.forEach((meshes) => meshes.forEach((n) => setMeshTransparency(n, null)));

    const spec = step.transparent;
    if (!spec) return;

    Object.entries(spec).forEach(([key, raw]) => {
        const opacity = THREE.MathUtils.clamp(Number(raw ?? 1), 0, 1);

        if (key.startsWith('model:')) {
            const id = key.slice(6);
            modelRoot.traverse((n) => {
                if (n.isMesh && n.userData.modelId === id) setMeshTransparency(n, opacity);
            });
            return;
        }

        const meshes = partNodes.get(key);
        if (!meshes || meshes.size === 0) {
            console.warn(`[transparent] unknown part "${key}" (no meshes matched)`);
            return;
        }
        meshes.forEach((n) => setMeshTransparency(n, opacity));
    });
}

// Parts a mesh "has" = the set the debug label shows: the nearest node at or above
// it that is assigned to any part (same lookup as partNamesForNode).
function descriptorParts(node) {
    for (let n = node; n; n = n.parent) {
        const groups = nodeGroups.get(n);
        if (groups && groups.size) return groups;
    }
    return null;
}

function applyTint(step) {
    const spec = step.tint;
    if (!spec) return;

    Object.entries(spec).forEach(([key, hex]) => {
        const meshes = partNodes.get(key);
        if (!meshes || meshes.size === 0) {
            console.warn(`[tint] unknown part "${key}" (no meshes matched)`);
            return;
        }
        const isGf = key.startsWith('gf_');
        meshes.forEach((n) => {
            // Gefahrstoffe colours: only if the part is in the mesh's own descriptor,
            // so a match on a parent group cannot override it
            if (isGf && !descriptorParts(n)?.has(key)) return;
            setMeshTint(n, gfColors[key] ?? hex);
        });
    });
}


const tintClones = new WeakSet();            // materials created by tinting (shared via tintCache)

function setMeshTint(node, hex) {
    if (!node.isMesh) return;
    if (node.userData.isSafetyNet) return;
    if (node.userData.isWallHazard) return;

    const wasArray = Array.isArray(node.material);
    const mats = wasArray ? node.material : [node.material];
    if (!origMaterials.has(node)) origMaterials.set(node, mats.slice());
    const origs = origMaterials.get(node);

    const next = mats.map((m, i) => {
        if (!m || !m.color) return m;
        const orig = origs[i] ?? m;

        // Private clone from the transparency code (belongs to this mesh only): safe to edit
        if (m !== orig && !tintClones.has(m)) {
            m.color.set(hex);
            m.needsUpdate = true;
            return m;
        }

        // Otherwise: shared tint clone, derived from the ORIGINAL material, never edited afterwards
        let byHex = tintCache.get(orig);
        if (!byHex) tintCache.set(orig, (byHex = new Map()));
        if (!byHex.has(hex)) {
            const c = orig.clone();
            c.color.set(hex);
            tintClones.add(c);
            byHex.set(hex, c);
        }
        return byHex.get(hex);
    });
    node.material = wasArray ? next : next[0];
}



function setMeshTransparency(node, opacity) {
    if (!node.isMesh) return;
    node.castShadow = true;                   // everything casts a shadow, also see-through parts
    const mats = Array.isArray(node.material) ? node.material : [node.material];

    // Remember the node's authored materials so we can restore / re-clone later.
    if (!origMaterials.has(node)) origMaterials.set(node, mats.slice());
    const origs = origMaterials.get(node);

    mats.forEach((m, i) => {
        const orig = origs[i] ?? m;
        const base = materialBaseline.get(orig) ?? {transparent: false, opacity: 1, depthWrite: true};

        // Point this node's material slot at `mat`, keeping single vs. array.
        const setSlot = (mat) => {
            if (origs.length === 1) {
                node.material = mat;
            } else {
                const cur = Array.isArray(node.material) ? node.material.slice() : [node.material];
                cur[i] = mat;
                node.material = cur;
            }
        };

        if (opacity == null) {
            // Restore the node's own authored material so other parts stay untouched.
            setSlot(orig);
            orig.transparent = base.transparent;
            orig.opacity = base.opacity;
            orig.depthWrite = base.depthWrite;
            orig.needsUpdate = true;
        } else if (opacity < 1) {
            let mat = m;
            // If this node still points at a shared/original material, detach it
            // with a private clone so this part's transparency can't leak to others.
            if (origs.includes(m)) {
                mat = m.clone();
                setSlot(mat);
            }
            mat.transparent = true;
            mat.opacity = opacity;
            mat.depthWrite = false;      // avoid sorting artifacts on see-through parts
            mat.needsUpdate = true;
        } else {
            // Fully opaque requested → drop the transparency.
            if (origs.includes(m)) {
                setSlot(orig);
                orig.transparent = base.transparent;
                orig.opacity = base.opacity;
                orig.depthWrite = base.depthWrite;
                orig.needsUpdate = true;
            } else {
                // Already detached; reuse this node's private copy, made opaque again.
                m.transparent = base.transparent;
                m.opacity = base.opacity;
                m.depthWrite = base.depthWrite;
                m.needsUpdate = true;
            }
        }
    });
}

// ----------------------------------------------------------------------------
// Steps
// ----------------------------------------------------------------------------
function onStepChange(step) {
    // Step changes keep 360 mode active (no setFreeMode(false) here).
    closeHotspotOverlay();
    closeInfoBox();

    currentStep = step;
    applyVisibility(step);
    applyLayerFilter();          // debug layer toggles stay on top of the step logic
    applyTransparency(step);
    applyTint(step);
    occludersDirty = true;       // visibility / transparency changed → rebuild occluder list
    updateScreensaver(step);
    renderActions(step);
    setActiveHotspots(step.hotspots ?? []);
    applyMarkerIcon(step);
    updateClickDummyButton(step);
    updateNav();
}

// The click-dummy button is only visible in the Absturz and Gefahren sections.
// Absturz: every step whose active main button is 'absturz' or that shows the category
// menu (subButtons) -> /clickdummy.  Gefahren: active main button 'gefahr' -> /clickdummy2.
function updateClickDummyButton(step) {
    if (!clickDummyBtnEl) return;
    let url = null;
    if (step.active === 'gefahr') url = '/clickdummy2';
    else if (step.active === 'absturz' || (step.subButtons ?? []).length) url = '/clickdummy';
    clickDummyUrl = url;
    clickDummyBtnEl.style.display = url ? '' : 'none';
}

function renderActions(step) {
    actionsEl.replaceChildren();

    // Order: first main button, the six sub buttons, second main button.
    const mains = (step.buttons ?? []).slice(0, 2);
    const subs = step.subButtons ?? [];
    const list = subs.length
        ? [
            ...mains.slice(0, 1).map((b) => [b, false]),
            ...subs.map((b) => [b, true]),
            ...mains.slice(1).map((b) => [b, false]),
        ]
        : mains.map((b) => [b, false]);

    actionsEl.classList.toggle('has-sub', subs.length > 0);

    list.forEach(([b, isSub]) => {
        const btn = document.createElement('button');
        btn.type = 'button';

        // first main button = head, second = foot, subs = list in between
        const role = isSub ? ' step-btn-sub' : (b === mains[0] ? ' step-btn-head' : ' step-btn-foot');
        btn.className = 'step-btn' + role;

        // `active` comes from the step, so the selection is exclusive by construction.
        // The first main button also counts as active while the category menu is open,
        // because the six sub buttons belong to it.
        let active = !!step.active && b.id === step.active;
        if (!isSub && b === mains[0] && subs.length > 0) active = true;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));

        const label = document.createElement('span');
        label.textContent = b.label;
        btn.appendChild(label);

        btn.addEventListener('click', () => {
            if (b.next === flow.currentId) return;       // already there – no duplicate history entry
            flow.goTo(b.next);
        });
        actionsEl.appendChild(btn);
    });
}


function updateNav() {
    prevBtn.disabled = !flow.canBack();
    nextBtn.disabled = !flow.canForward();
}

// ----------------------------------------------------------------------------
// Free camera
// ----------------------------------------------------------------------------
let normalView = null;               // {pos, target} of the normal mode, saved on entering 360°
let camTween = null;                 // smooth return from 360° to the normal view
const _freeDir = new THREE.Vector3();
const _freeTmp = new THREE.Vector3();

function setFreeMode(on) {
    if (freeMode === on) return;
    freeMode = on;
    setControlsEnabled(on);

    if (on) {
        // Save the normal-mode view. If a return tween is still running, its
        // destination is the real normal view (the camera is only mid-flight).
        if (camTween) {
            normalView = {pos: camTween.toPos.clone(), target: camTween.toTarget.clone()};
            camTween = null;
            controls.enableDamping = true;
        } else {
            normalView = {pos: camera.position.clone(), target: controls.target.clone()};
        }

        // Orbit pivot: point on the current view ray as deep as the model centre,
        // so the view does not jump.
        camera.getWorldDirection(_freeDir);
        let d = _freeTmp.copy(modelCenter).sub(camera.position).dot(_freeDir);
        if (!(d > 0.01)) d = camera.position.distanceTo(controls.target);
        controls.target.copy(camera.position).addScaledVector(_freeDir, d);
        controls.enablePan = false;
        // Reset: animate() will install the real floor constraint on the next frame,
        // so the initial view is preserved as the user entered it.
        controls.maxPolarAngle = Math.PI;
        controls.update();
    } else if (normalView) {
        // Kill leftover damping inertia so it can't drag the camera during the return.
        controls.enableDamping = false;
        controls.update();

        camTween = {
            start: performance.now(),
            ms: 600,
            fromPos: camera.position.clone(),
            fromTarget: controls.target.clone(),
            toPos: normalView.pos,
            toTarget: normalView.target,
        };
        normalView = null;
    }

    freeBtn.classList.toggle('active', on);
    freeBtn.setAttribute('aria-pressed', String(on));
    const fi = freeBtn.querySelector('img');
    const ui = CONFIG.ui ?? {};
    if (fi && ui.free) fi.src = on ? ui.free : (ui.freeOff ?? ui.free);
}

// OrbitControls keeps the camera on a sphere around controls.target.  The camera's
// world Y is target.y + r·cos(φ).  Solve target.y + r·cos(φ) ≥ floorY for φ:
//
//     maxPolarAngle = acos( (floorY − target.y) / r )
//
// Because r changes with zoom, this has to be recomputed every frame — a constant
// maxPolarAngle = π/2 would either forbid low-angle views (when the target is
// above the floor) or still allow the camera to dip under (when it's at the floor).
const _floorOffset = new THREE.Vector3();

function keepCameraAboveFloor() {
    _floorOffset.copy(camera.position).sub(controls.target);
    const r = _floorOffset.length();
    if (r < 1e-4) return;

    const floorWorldY = floorY + FLOOR_OFFSET;          // ← the real floor
    const c = (floorWorldY - controls.target.y) / r;
    controls.maxPolarAngle = Math.acos(Math.max(-1, Math.min(1, c)));
}


function lerpAngle(current, target, t) {
    let d = (target - current) % (Math.PI * 2);
    if (d > Math.PI) d -= Math.PI * 2;
    if (d < -Math.PI) d += Math.PI * 2;
    return current + d * t;
}

// ----------------------------------------------------------------------------
// Hotspots
// ----------------------------------------------------------------------------
function buildHotspots() {
    Object.entries(CONFIG.hotspots).forEach(([id, def]) => {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'hotspot-btn' + (def.kind ? ` hotspot-${def.kind}` : '');
        el.dataset.id = id;
        el.setAttribute('aria-label', def.title ?? id);

        const iconSrc = def.icon
            ?? (def.kind === 'danger' ? CONFIG.ui?.alarm : null)
            ?? (def.kind === 'info' ? CONFIG.ui?.infoDot : null);
        if (def.marker === 'dot') {
            el.classList.add('hotspot-dot');          // plain CSS circle, no icon
        } else if (iconSrc) {
            const img = document.createElement('img');
            img.src = iconSrc;
            img.alt = '';
            img.draggable = false;
            // Alarm_Icon is red; other danger colours (blue layers) are hue-shifted.
            if (!def.icon && def.kind === 'danger' && !isRedColor(def.color)) {
                img.style.filter = 'hue-rotate(210deg)';
            }
            el.appendChild(img);
        } else {
            el.innerHTML = hotspotSvg(def);   // constant/colour strings from steps.js
        }

        el.addEventListener('click', () => onHotspotClick(id, def));
        hotspotLayerEl.appendChild(el);
        hotspotItems.set(id, {def, el, local: new THREE.Vector3(...def.position)});
    });
}

// step.markerIcon: 'info' → the danger markers of this step show Infopunkt_Icon
// (blue circle with "i") instead of the alarm triangle; a click opens the
// info box of step.infoHotspot.
function applyMarkerIcon(step) {
    const ui = CONFIG.ui ?? {};
    hotspotItems.forEach(({def, el}) => {
        if (def.kind !== 'danger' || def.icon) return;
        const img = el.querySelector('img');
        if (!img) return;
        const asInfo = step.markerIcon === 'info' && ui.infoDot;
        img.src = asInfo ? ui.infoDot : (ui.alarm ?? img.src);
        img.style.filter = (!asInfo && !isRedColor(def.color)) ? 'hue-rotate(210deg)' : '';
    });
}

function isRedColor(c) {
    return !c || String(c).toLowerCase() === '#e53935';
}

function setActiveHotspots(ids) {
    activeHotspots = new Set(ids);
    hotspotItems.forEach(({el}, id) => el.classList.toggle('visible', activeHotspots.has(id)));
    occludersDirty = true;               // test the new set right away
}

const _p = new THREE.Vector3();
const _hw = new THREE.Vector3();          // hotspot world position

// ---- Hotspot occlusion -------------------------------------------------------
const HOTSPOT_OCCLUSION = true;
const OCCLUSION_EPS = 3 * MODEL_SCALE;    // ignore hits this close to the marker (model units × scale)
const OCCLUSION_INTERVAL_MS = 100;        // test rate; position is still updated every frame
const OCCLUDER_SKIP_PARTS = new Set(['dach', 'wand', 'boden', 'konstr', 'sicher']);

const occRaycaster = new THREE.Raycaster();
const _occOrigin = new THREE.Vector3();
const _occDir = new THREE.Vector3();
let occluders = [];
let occludersDirty = true;                // set on step / layer changes
let lastOcclusionTime = 0;

function isVisibleInHierarchy(node) {
    for (let n = node; n; n = n.parent) if (!n.visible) return false;
    return true;
}

function inSkippedPart(node) {
    for (let n = node; n; n = n.parent) {
        const groups = nodeGroups.get(n);
        if (groups) for (const g of groups) if (OCCLUDER_SKIP_PARTS.has(g)) return true;
    }
    return false;
}

let groundPlane = null;

function addGroundPlane() {
    modelRoot.updateMatrixWorld(true);

    // The disc = the widest, flattest mesh in the model.
    const box = new THREE.Box3();
    const size = new THREE.Vector3();
    let disc = null, discBox = null, bestArea = 0;

    modelRoot.traverse((n) => {
        if (!n.isMesh || n === clickMarker || n.userData.isSafetyNet) return;
        box.setFromObject(n);
        box.getSize(size);
        const flat = size.y < Math.max(size.x, size.z) * 0.1;
        const area = size.x * size.z;
        if (flat && area > bestArea) { disc = n; bestArea = area; discBox = box.clone(); }
    });

    if (!disc) { console.warn('[ground] no flat base mesh found'); return; }
    console.log('[ground] using', disc.name || disc.uuid);

    // Disc centre / radius / top height in modelRoot's local space
    const cWorld = discBox.getCenter(new THREE.Vector3());
    cWorld.y = discBox.max.y;
    const c = modelRoot.worldToLocal(cWorld.clone());
    discBox.getSize(size);
    const radius = Math.max(size.x, size.z) / 2 / MODEL_SCALE;

    const src = Array.isArray(disc.material) ? disc.material[0] : disc.material;
    const mat = src.clone();
    mat.map = null;
    mat.side = THREE.DoubleSide;
    mat.polygonOffset = true;             // sits behind the disc → no z-fighting in the overlap
    mat.polygonOffsetFactor = 2;
    mat.polygonOffsetUnits = 2;

    // Ring: hole = disc outline, outer edge = far away
    const inner = radius * 0.97;          // slides ~3 % under the disc, so the seam is covered by the disc
    const geo = new THREE.RingGeometry(inner, 4000 / MODEL_SCALE, 256, 1);

    groundPlane = new THREE.Mesh(geo, mat);
    groundPlane.rotation.x = -Math.PI / 2;
    groundPlane.position.copy(c);         // local to modelRoot, follows the table rotation
    // Flush with the ground model: top face exactly at the disc's top, minus a hair so
    // the overlap under the disc never z-fights (the polygon offset above does the rest).
    groundPlane.position.y -= radius * 0.0015;
    // No shadow reception: the shadow map only covers the model, so on the huge outer
    // plane it produced blocky / dotted patches. The disc itself still gets shadows.
    groundPlane.receiveShadow = false;
    groundPlane.name = 'ground-plane';
    modelRoot.add(groundPlane);
}


// Solid, visible meshes that can hide a marker.
function rebuildOccluders() {
    occluders = [];
    modelRoot.traverse((n) => {
        if (!n.isMesh || n === clickMarker) return;
        if (!isVisibleInHierarchy(n)) return;
        if (n.userData.isSafetyNet) return;
        if (inSkippedPart(n)) return;

        occluders.push(n);
    });
    occludersDirty = false;
}

function isOccluded(worldPos) {
    _occDir.copy(worldPos).sub(_occOrigin);
    const dist = _occDir.length();
    if (dist <= OCCLUSION_EPS) return false;
    _occDir.divideScalar(dist);

    occRaycaster.set(_occOrigin, _occDir);
    occRaycaster.near = 0;
    occRaycaster.far = dist - OCCLUSION_EPS;
    return occRaycaster.intersectObjects(occluders, false).length > 0;
}

function updateHotspots() {
    console.log('camera start ', camera.position);
    if (activeHotspots.size === 0) return;
    const w = stageEl.clientWidth;
    const h = stageEl.clientHeight;

    // Occlusion is tested at a lower rate (or right away after a step change).
    const now = performance.now();
    const testOcclusion = HOTSPOT_OCCLUSION &&
        (occludersDirty || now - lastOcclusionTime >= OCCLUSION_INTERVAL_MS);
    const immediateOcc = occludersDirty;
    if (testOcclusion) {
        if (occludersDirty) rebuildOccluders();
        camera.getWorldPosition(_occOrigin);
        lastOcclusionTime = now;
    }

    // controls/view-offset moved the camera this frame: refresh its matrices, otherwise
    // the markers project with last frame's camera and trail behind the model.
    camera.updateMatrixWorld();
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();

    // step.nearestOnly: the engine decides which markers to hide, we only supply distances.
    const distances = new Map();
    if (currentStep?.nearestOnly) {
        activeHotspots.forEach((id) => {
            const it = hotspotItems.get(id);
            if (!it) return;
            _hw.copy(it.local).applyMatrix4(modelRoot.matrixWorld);
            distances.set(id, _hw.distanceTo(camera.position));
        });
    }
    const hiddenByNearest = flow.nearestFilter(distances);


    activeHotspots.forEach((id) => {
        const item = hotspotItems.get(id);
        if (!item) return;

        _hw.copy(item.local).applyMatrix4(modelRoot.matrixWorld);
        _p.copy(_hw).project(camera);

        if (_p.z > 1 || hiddenByNearest.has(id)) {   // behind the camera, or not the closest of its group
            item.el.style.display = 'none';
            return;
        }
        item.el.style.display = '';
        const sx = (_p.x * 0.5 + 0.5) * w;
        const sy = (-_p.y * 0.5 + 0.5) * h;
        // Position via the individual `translate` property, NOT `transform`: style.css
        // uses `transform` for the enlarged .selected marker, which would otherwise
        // replace this translation and send the marker flying to the corner.
        item.el.style.translate = `calc(${sx.toFixed(2)}px - 50%) calc(${sy.toFixed(2)}px - 50%)`;

        if (testOcclusion) {
            // hysteresis: a change must show up twice in a row (edge cases flicker otherwise)
            const o = isOccluded(_hw);
            if (item.occluded === undefined || immediateOcc) {
                item.occluded = o; item.occStreak = 0;
            } else if (o === item.occluded) {
                item.occStreak = 0;
            } else if (++item.occStreak >= 2) {
                item.occluded = o; item.occStreak = 0;
            }
            item.el.classList.toggle('occluded', item.occluded);
        }
    });
    console.log('camera end', camera.position);
}

// Overlay -------------------------------------------------------------------

function hotspotSvg(def) {
    if (def.kind === 'danger') return dangerSvg(def.color ?? '#e53935');
    if (def.kind === 'info') return INFO_SVG;
    return SMILEY_SVG;
}

// danger  → goto another step (or nothing); info → left info box; legacy → popup
// The marker whose info box is open is shown enlarged (.selected in style.css).
function setSelectedMarker(id) {
    hotspotItems.forEach((item, key) => item.el.classList.toggle('selected', key === id));
}

function onHotspotClick(id, def) {
    if (def.kind === 'info') { openInfoBox(def); setSelectedMarker(id); return; }
    if (def.goto) { flow.hotspotAction(id, CONFIG.hotspots); return; }
    if (def.kind === 'danger') {
        const info = CONFIG.hotspots[def.infoId ?? currentStep?.infoHotspot];
        if (currentStep?.markerIcon === 'info' && info) { openInfoBox(info); setSelectedMarker(id); }
        return;
    }
    openHotspotOverlay(def);
}

// Info box (left) -------------------------------------------------------------
// 3 × { title, image }. While it is open the 3D view is shifted right by half of
// the box width (see applyViewShift) so the building is not covered.
function initInfoBox() {
    if (getComputedStyle(stageEl).position === 'static') stageEl.style.position = 'relative';
    infoBoxEl = document.createElement('aside');
    infoBoxEl.id = 'info-box';
    infoBoxEl.style.width = `${CONFIG.infoBox?.width ?? 360}px`;
    stageEl.appendChild(infoBoxEl);
}

function openInfoBox(def) {
    infoBoxEl.replaceChildren();
    const gf = Array.isArray(def.items);
    infoBoxEl.classList.toggle('gf', gf);

    const head = document.createElement('div');
    head.className = 'info-box-head';
    if (CONFIG.ui?.infoBar) head.style.backgroundImage = `url("${CONFIG.ui.infoBar}")`;

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'info-box-close';
    close.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 4L20 20M20 4L4 20"/></svg>';
    close.setAttribute('aria-label', 'Schließen');
    close.addEventListener('click', closeInfoBox);

    const headTitle = document.createElement('span');
    headTitle.className = 'info-box-title';
    headTitle.textContent = gf ? (def.title ?? '') : 'Empfohlene Schutzmaßnahmen';
    head.append(headTitle, close);
    infoBoxEl.appendChild(head);

    if (gf) {
        const base = gfColors[def.part] ?? GF_DEFAULTS[def.part] ?? '#4fb3f5';

        // Top headline: darker shade of the material colour, Source Sans 3 ExtraBold
        const headBg = base;                         // all three fields share one colour
        const FONT = '"Source Sans 3", "Segoe UI", Arial, sans-serif';
        const onBase = textOn(base);
        const FIELD_H = '44px';                      // all three fields the same height
        head.style.height = FIELD_H;
        head.style.backgroundImage = 'none';
        head.style.backgroundColor = headBg;
        headTitle.style.color = textOn(headBg);
        headTitle.style.fontFamily = FONT;
        headTitle.style.fontWeight = '900';          // Black
        headTitle.style.fontSize = '1.15rem';        // same size as the sub headline
        close.querySelector('svg').style.stroke = textOn(headBg);

        // Subtitle "A > B": A = sub headline, B = sub-sub headline
        const parts = (def.subtitle ?? '').split('>').map((s) => s.trim()).filter(Boolean);
        const subText = parts[0] ?? '';
        const subSubText = parts.slice(1).join(' > ');

        // Sub headline: the material colour itself, Source Sans 3 Light Italic
        const sub = document.createElement('div');
        sub.className = 'gf-sub';
        sub.textContent = subText;
        sub.style.backgroundImage = 'none';
        sub.style.backgroundColor = base;
        sub.style.color = textOn(base);
        sub.style.fontSize = '1.15rem';              // same size as the top headline
        sub.style.fontFamily = FONT;
        sub.style.fontWeight = '600';                // SemiBold
        sub.style.fontStyle = 'normal';
        sub.style.height = FIELD_H;
        sub.style.minHeight = FIELD_H;
        sub.style.padding = '0 12px';
        sub.style.display = 'flex';
        sub.style.alignItems = 'center';
        sub.style.borderTop = `2px solid ${onBase === '#ffffff' ? 'rgba(255,255,255,.55)' : 'rgba(11,42,85,.35)'}`;
        infoBoxEl.appendChild(sub);

        // Sub-sub headline: below the sub headline, lighter shade, SemiBold (upright)
        if (subSubText) {
            sub.style.marginBottom = '0';
            const subsub = document.createElement('div');
            subsub.className = 'gf-sub gf-subsub';
            subsub.textContent = subSubText;
            subsub.style.backgroundImage = 'none';
            subsub.style.backgroundColor = base;
            subsub.style.color = onBase;
            subsub.style.fontSize = '1.15rem';
            subsub.style.fontFamily = FONT;
            subsub.style.fontWeight = '300';         // Light Italic
            subsub.style.fontStyle = 'italic';
            subsub.style.borderTop = sub.style.borderTop;
            subsub.style.height = FIELD_H;
            subsub.style.minHeight = FIELD_H;
            subsub.style.padding = '0 12px';
            subsub.style.display = 'flex';
            subsub.style.alignItems = 'center';
            infoBoxEl.appendChild(subsub);
        }

        def.items.forEach((text, i) => {
            const row = document.createElement('div');
            row.className = 'gf-row' + (i % 2 ? ' alt' : '');
            const swatch = document.createElement('span');
            swatch.className = 'gf-swatch';
            swatch.style.background = lightenHex(base, i % 2 ? 0.55 : 0.35);
            const label = document.createElement('span');
            label.textContent = text;
            row.append(swatch, label);
            infoBoxEl.appendChild(row);
        });
    } else {
        (def.sections ?? []).slice(0, 3).forEach((sec) => {
            const wrap = document.createElement('section');
            const h = document.createElement('h3');
            h.textContent = sec.title ?? '';
           // if (CONFIG.ui?.infoSec) h.style.backgroundImage = `url("${CONFIG.ui.infoSec}")`;
            const img = document.createElement('img');
            img.src = sec.image ?? '';
            img.alt = sec.title ?? '';
            img.decoding = 'async';
            img.draggable = false;
            wrap.append(h, img);
            infoBoxEl.appendChild(wrap);
        });
    }

    infoBoxEl.scrollTop = 0;
    infoBoxEl.classList.add('open');
    infoBoxOpen = true;
}

function closeInfoBox() {
    if (!infoBoxEl) return;
    infoBoxEl.classList.remove('open');
    infoBoxOpen = false;
    setSelectedMarker(null);
}


function initWebsiteOverlay() {

    websiteOverlayEl = document.createElement('div');
    websiteOverlayEl.id = 'website-overlay';

    websiteOverlayEl.innerHTML = `
        <div class="website-overlay-content">
            <button
                id="website-overlay-close"
                class="website-overlay-close"
                type="button"
                aria-label="Schließen">
                ×
            </button>

            <iframe
                id="website-frame"
                loading="lazy">
            </iframe>
        </div>
    `;

    document.body.appendChild(websiteOverlayEl);

    websiteFrameEl = document.getElementById('website-frame');

    document
        .getElementById('website-overlay-close')
        .addEventListener('click', closeWebsiteOverlay);

    websiteOverlayEl.addEventListener('click', (e) => {
        if (e.target === websiteOverlayEl) {
            closeWebsiteOverlay();
        }
    });

    // Input inside the iframe doesn't bubble to this page: forward it to the idle timer.
    websiteFrameEl.addEventListener('load', () => {
        try {
            ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'].forEach((ev) =>
                websiteFrameEl.contentWindow.addEventListener(ev, markActivity, {passive: true}));
        } catch (e) { /* cross-origin page: not possible, the timer runs as normal */ }
    });
}

function openWebsiteOverlay(url = WEBSITE_URL) {

    closeInfoBox();

    // compare the attribute, not .src (which is always the resolved absolute URL)
    if (websiteFrameEl.getAttribute('src') !== url) {
        websiteFrameEl.setAttribute('src', url);
    }

    websiteOverlayEl.style.display = 'flex';
}


function closeWebsiteOverlay() {
    if (!websiteOverlayEl) return;
    websiteOverlayEl.style.display = 'none';
}


// Moves the rendered scene to the right by half the box width, smoothly.
function applyViewShift(dt) {
    const w = stageEl.clientWidth, h = stageEl.clientHeight;
    const target = 0
    viewShift += (target - viewShift) * (1 - Math.exp(-8 * dt));
    if (Math.abs(target - viewShift) < 0.3) viewShift = target;

    if (viewShift === lastShift && w === lastViewW && h === lastViewH) return;
    lastShift = viewShift; lastViewW = w; lastViewH = h;

    if (viewShift === 0) camera.clearViewOffset();
    else camera.setViewOffset(w, h, -viewShift, 0, w, h);
}

// Screensaver (step 0) --------------------------------------------------------
function initScreensaver() {
    screensaverEl = document.createElement('div');
    screensaverEl.id = 'screensaver';
    const src = CONFIG.screensaver?.image;
    if (src) {
        const img = new Image();
        img.src = src;
        img.alt = '';
        img.draggable = false;
        screensaverEl.appendChild(img);
    }
    screensaverEl.addEventListener('click', () => flow?.trigger('click'));
    document.body.appendChild(screensaverEl);
}

function updateScreensaver(step) {
    screensaverEl?.classList.toggle('visible', step.overlay === 'screensaver');
    lastEncoderDeg = null;               // new baseline for the next "model moved" check
}

// "Model was moved": the encoder angle changed by more than the threshold.
function checkRotateTrigger(deg) {
    if (!flow?.current?.on?.rotate) { lastEncoderDeg = null; return; }
    if (lastEncoderDeg === null) { lastEncoderDeg = deg; return; }
    let d = Math.abs(deg - lastEncoderDeg) % 360;
    if (d > 180) d = 360 - d;
    if (d >= (CONFIG.screensaver?.rotateThresholdDeg ?? 2)) {
        lastEncoderDeg = null;
        flow.trigger('rotate');
    }
}

function injectStyles() {
    const st = document.createElement('style');
    st.id = 'steps-extra-style';
    st.textContent = `
        #screensaver { position: fixed; inset: 0; z-index: 9500; background: #000; cursor: pointer;
            opacity: 0; pointer-events: none; transition: opacity .5s ease; }
        #screensaver.visible { opacity: 1; pointer-events: auto; }
        #screensaver img { width: 100%; height: 100%; object-fit: cover; display: block; user-select: none; }

        .hotspot-btn.occluded { opacity: 0 !important; pointer-events: none !important; }

        .hotspot-btn.selected { transform: none !important; scale: 1.4; }

        /* click-dummy button: 44px like the other image buttons; the white circle is
           75.6 % of that (same as the circle inside the INFO / 360° PNGs) */
        #btn-clickdummy { position: relative; }
        #btn-clickdummy::before { content: ''; position: absolute; inset: 12.2%;
            border-radius: 50%; background: #fff; }
        #btn-clickdummy img { position: relative; width: 46%; height: 46%; object-fit: contain; }
    `;
    document.head.appendChild(st);
}

function openHotspotOverlay(def) {
    $('hotspot-overlay-title').textContent = def.title ?? '';

    const textEl = $('hotspot-overlay-text');
    textEl.replaceChildren();
    (def.text ?? '').split('\n').filter((l) => l.trim()).forEach((line) => {
        const p = document.createElement('p');
        p.textContent = line.trim();
        textEl.appendChild(p);
    });

    const mediaEl = $('hotspot-overlay-media');
    mediaEl.replaceChildren();
    if (def.video) {
        const v = document.createElement('video');
        v.src = def.video;
        v.controls = true;
        v.playsInline = true;
        mediaEl.appendChild(v);
        v.play().catch(() => {});
    } else {
        (def.images ?? []).forEach((src) => {
            const img = document.createElement('img');
            img.src = src;
            img.decoding = 'async';
            mediaEl.appendChild(img);
        });
    }

    overlayEl.style.display = 'flex';
}

function closeHotspotOverlay() {
    overlayEl.style.display = 'none';
    overlayEl.querySelector('video')?.pause();
}

// ----------------------------------------------------------------------------
// UI wiring
// ----------------------------------------------------------------------------
// Replace the placeholder logo and the footer buttons with the BG BAU images.
function setBtnImage(btn, src, extraClass) {
    if (!btn || !src) return;
    const img = new Image();
    img.src = src;
    img.alt = '';
    img.draggable = false;
    btn.replaceChildren(img);
    btn.classList.add(extraClass);
}

function applyUiImages() {
    const ui = CONFIG.ui ?? {};
    setBtnImage($('logo-placeholder'), ui.logo, 'has-logo');
    setBtnImage(prevBtn, ui.prev, 'has-img');
    setBtnImage(nextBtn, ui.next, 'has-img');
    setBtnImage(freeBtn, ui.freeOff ?? ui.free, 'has-img');
}

function initUI() {
    renderer.domElement.addEventListener('click', onCanvasClick);          // click-to-measure
    renderer.domElement.addEventListener('contextmenu', onCanvasRightClick); // right-click → copy position
    renderer.domElement.addEventListener('pointerdown', (e) => {           // remember press point
        downX = e.clientX; downY = e.clientY;
    });
    applyUiImages();
    $('logo-placeholder').addEventListener('click', () => flow.reset(CONFIG.logoStep));   // back to step 0 (or logoStep)
    prevBtn.addEventListener('click', () => flow.back());
    nextBtn.addEventListener('click', () => flow.next());
    freeBtn.addEventListener('click', () => setFreeMode(!freeMode));

    websiteBtnEl = document.createElement('button');
    websiteBtnEl.type = 'button';
    websiteBtnEl.id = 'btn-web';
    websiteBtnEl.className = 'bar-btn';
    setBtnImage(websiteBtnEl, CONFIG.ui?.info ?? CONFIG.ui?.bsc, 'has-img');   // INFO_Icon instead of the text
    websiteBtnEl.setAttribute('aria-label', 'Website');
    freeBtn.parentNode.insertBefore(websiteBtnEl, freeBtn.nextSibling);
    websiteBtnEl.addEventListener('click', () => {
        openWebsiteOverlay(WEBSITE_URL);
    });

    const clickDummyBtn = document.createElement('button');
    clickDummyBtn.type = 'button';
    clickDummyBtn.id = 'btn-clickdummy';
    clickDummyBtn.className = 'bar-btn';

    setBtnImage(
        clickDummyBtn,
        'static/BGBAU/images/ui/BG-BAU_BIM-SafetyCheck_Wappen_schwarz_RGB.svg',
        'has-img'
    );

    clickDummyBtn.setAttribute(
        'aria-label',
        'Click Dummy'
    );

    websiteBtnEl.parentNode.insertBefore(
        clickDummyBtn,
        websiteBtnEl.nextSibling
    );

    clickDummyBtn.style.display = 'none';      // only shown in the Absturz / Gefahren steps
    clickDummyBtnEl = clickDummyBtn;
    clickDummyBtn.addEventListener('click', () => {
        if (clickDummyUrl) openWebsiteOverlay(clickDummyUrl);
    });

    $('hotspot-overlay-close').addEventListener('click', closeHotspotOverlay);
    overlayEl.addEventListener('click', (e) => { if (e.target === overlayEl) closeHotspotOverlay(); });

    // Brand at the right end of the bar: one SVG (shield + "BIM Safety Check") instead of icon + text
    const brandEl = $('brand');
    const brandImg = new Image();
    brandImg.src = 'static/BGBAU/images/ui/BG-BAU_BIM-SafetyCheck_mit_Wappen.svg';
    brandImg.alt = 'BIM Safety Check';
    brandImg.draggable = false;
    brandImg.style.cssText = 'display:block; height:25px; width:auto; max-width:none;';
    brandEl.replaceChildren(brandImg);

    injectStyles();
    initScreensaver();
    initInfoBox();
    initWebsiteOverlay();

    window.addEventListener('keydown', (e) => {
        if (!flow) return;

        // Debug fly-keys: U/J forward/back, H/K left/right, I/Z up/down.
        if (debugOpen && MOVE_KEYS.has(e.code) && !e.ctrlKey && !e.metaKey && !e.altKey) {
            moveKeys.add(e.code);
            e.preventDefault();
            return;
        }

        switch (e.code) {
            case 'ArrowLeft':  flow.back(); break;
            case 'ArrowRight': flow.next(); break;
            case 'Escape':
                closeHotspotOverlay();
                closeInfoBox();
                closeWebsiteOverlay();
                break;
            case 'KeyF':       setFreeMode(!freeMode); break;
            case 'KeyC':       logCameraPose(); break;
            case 'KeyL':       logNodeNames(); break;
            case 'KeyD':       toggleDebugPanel(); break;
        }
    });

    window.addEventListener('keyup', (e) => { moveKeys.delete(e.code); });
    window.addEventListener('blur', () => moveKeys.clear());   // don't get stuck moving

}

// Authoring helpers ---------------------------------------------------------
function logCameraPose() {
    const f = (v) => `[${v.x.toFixed(2)}, ${v.y.toFixed(2)}, ${v.z.toFixed(2)}]`;
    console.log(`camera: {position: ${f(camera.position)}, target: ${f(controls.target)}},`);
}

function logNodeNames() {
    const names = [];
    modelRoot.traverse((n) => { if (n.name) names.push(n.name); });
    console.log(`${names.length} named nodes:\n` + names.join('\n'));
}

// ----------------------------------------------------------------------------
// Debug panel  (toggle with "D"; values persist via localStorage)
// ----------------------------------------------------------------------------
function initDebugState() {
    // Seed debugCam from whatever the scene was set up with, then capture that
    // as the reset target. Finally, if we have a saved state, overlay it.
    readCameraFromView();
    DEFAULTS = getState();
    const saved = loadSavedState();
    if (saved) applyState(saved);
}

// ---- Persistence ---------------------------------------------------------

function getState() {
    return {
        camera: {
            azimuth: debugCam.azimuth,
            elevation: debugCam.elevation,
            distance: debugCam.distance,
            target: controls.target.toArray(),
        },
        move: {
            speed: debugMove.speed,
        },
        key: {
            intensity: keyLight.intensity,
            position: keyLight.position.toArray(),
            color: '#' + keyLight.color.getHexString(),
        },
        fill: {
            intensity: fillLight.intensity,
            position: fillLight.position.toArray(),
            color: '#' + fillLight.color.getHexString(),
        },
        sun2: {
            intensity: sun2Light.intensity,
            position: sun2Light.position.toArray(),
            color: '#' + sun2Light.color.getHexString(),
        },
        shadows: {
            type: shadowTypeName(renderer.shadowMap.type),
            keyIntensity:  keyLight.shadow.intensity  ?? 1,
            fillIntensity: fillLight.shadow.intensity ?? 1,
            keyRadius:     keyLight.shadow.radius,
            fillRadius:    fillLight.shadow.radius,
        },
        gf: {...gfColors},
    };
}

function applyState(state) {
    if (!state) return;

    if (state.camera) {
        debugCam.azimuth = state.camera.azimuth ?? debugCam.azimuth;
        debugCam.elevation = state.camera.elevation ?? debugCam.elevation;
        debugCam.distance = state.camera.distance ?? debugCam.distance;
        if (Array.isArray(state.camera.target)) controls.target.fromArray(state.camera.target);
        applyCameraFromSpherical();
    }
    if (state.move && typeof state.move.speed === 'number') {
        debugMove.speed = state.move.speed;
    }
    if (state.key) {
        if (typeof state.key.intensity === 'number') keyLight.intensity = state.key.intensity;
        if (Array.isArray(state.key.position)) keyLight.position.fromArray(state.key.position);
        if (state.key.color) keyLight.color.set(state.key.color);
    }
    if (state.fill) {
        if (typeof state.fill.intensity === 'number') fillLight.intensity = state.fill.intensity;
        if (Array.isArray(state.fill.position)) fillLight.position.fromArray(state.fill.position);
        if (state.fill.color) fillLight.color.set(state.fill.color);
    }
    if (state.sun2) {
        if (typeof state.sun2.intensity === 'number') sun2Light.intensity = state.sun2.intensity;
        if (Array.isArray(state.sun2.position)) sun2Light.position.fromArray(state.sun2.position);
        if (state.sun2.color) sun2Light.color.set(state.sun2.color);
    }
    if (state.shadows) {
        if (state.shadows.type)                              applyShadowType(state.shadows.type);
        if (typeof state.shadows.keyIntensity  === 'number') applyShadowIntensity(keyLight,  state.shadows.keyIntensity);
        if (typeof state.shadows.fillIntensity === 'number') applyShadowIntensity(fillLight, state.shadows.fillIntensity);
        if (typeof state.shadows.keyRadius     === 'number') keyLight.shadow.radius  = state.shadows.keyRadius;
        if (typeof state.shadows.fillRadius    === 'number') fillLight.shadow.radius = state.shadows.fillRadius;
    }
    if (state.gf) {
        Object.keys(gfColors).forEach((k) => delete gfColors[k]);
        Object.assign(gfColors, state.gf);
        reapplyTint();
    }
    refreshDebugRows();
}

function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveState, 400);
}

function saveState() {
    try {
        localStorage.setItem(DEBUG_STORAGE_KEY, JSON.stringify(getState()));
    } catch (e) {
        console.warn('[debug] could not save state:', e);
    }
}

function loadSavedState() {
    try {
        const raw = localStorage.getItem(DEBUG_STORAGE_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        console.warn('[debug] could not load state:', e);
        return null;
    }
}

function clearSavedState() {
    try { localStorage.removeItem(DEBUG_STORAGE_KEY); } catch (e) { /* ignore */ }
}

// ---- Debug: light direction arrows ----------------------------------------
// Arrow runs from the light's position to its target; the sphere marks the light.
// Colour follows the light's current colour.
function ensureLightViz() {
    if (lightVizItems.length) return;

    [keyLight, fillLight, sun2Light].forEach((light) => {
        const arrow = new THREE.ArrowHelper(
            new THREE.Vector3(0, -1, 0), new THREE.Vector3(), 1, light.color.getHex());
        [arrow.line.material, arrow.cone.material].forEach((m) => {
            m.depthTest = false;             // visible even behind the model
            m.transparent = true;
        });
        arrow.renderOrder = 1000;
        arrow.line.renderOrder = 1000;
        arrow.cone.renderOrder = 1000;

        const dot = new THREE.Mesh(
            new THREE.SphereGeometry(1, 16, 12),
            new THREE.MeshBasicMaterial({color: light.color.getHex(), depthTest: false, transparent: true}),
        );
        dot.renderOrder = 1000;

        [arrow, dot].forEach((o) => { o.raycast = () => {}; });
        lightViz.add(arrow, dot);
        lightVizItems.push({light, arrow, dot});
    });

    scene.add(lightViz);
}

const _lvDir = new THREE.Vector3();

function updateLightViz() {
    if (!lightVizItems.length) return;
    lightViz.visible = debugOpen;
    if (!debugOpen) return;

    lightVizItems.forEach(({light, arrow, dot}) => {
        _lvDir.copy(light.target.position).sub(light.position);
        const len = _lvDir.length();
        if (len < 1e-4) return;
        _lvDir.divideScalar(len);

        arrow.position.copy(light.position);
        arrow.setDirection(_lvDir);
        arrow.setLength(len, len * 0.04, len * 0.01);   // thin head
        arrow.setColor(light.color);                    // follows the colour picker

        dot.material.color.copy(light.color);
        dot.position.copy(light.position);
        dot.scale.setScalar(len * 0.012);               // smaller marker
    });
}

// ---- Panel construction --------------------------------------------------

function checkboxRow(label, getValue, onChange) {
    const row = document.createElement('label');
    row.style.cssText = 'display:flex; align-items:center; gap:6px; margin:4px 0; cursor:pointer;';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = getValue();
    cb.addEventListener('change', () => onChange(cb.checked));
    const t = document.createElement('span');
    t.textContent = label;
    t.style.color = '#aaa';
    row.append(cb, t);
    return row;
}


function buildDebugPanel() {
    debugPanel = document.createElement('div');
    debugPanel.id = 'debug-panel';
    debugPanel.style.cssText = `
        position: fixed; top: 12px; left: 12px;
        background: rgba(20, 20, 20, 0.92);
        color: #eee; padding: 10px 12px;
        border-radius: 6px;
        font: 11px/1.35 ui-monospace, SFMono-Regular, Menlo, monospace;
        z-index: 10000; width: 300px;
        max-height: calc(100vh - 24px); overflow-y: auto;
        display: none;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45);
        user-select: none;
    `;

    const title = document.createElement('div');
    title.textContent = 'Debug  (press D to hide)';
    title.style.cssText = 'font-weight: bold; margin-bottom: 6px; color: #fff;';
    debugPanel.appendChild(title);

    // ---- Camera ----
    debugPanel.appendChild(section('Camera'));
    // 'Height' moves the camera (and its look-at target) up/down without
    // changing angle or distance. Azimuth stays fixed at its saved value.
    debugPanel.appendChild(slider('Height', 3, 25, 0.1,
        () => camera.position.y,
        (v) => {
            const el = THREE.MathUtils.degToRad(debugCam.elevation);
            controls.target.y = v - debugCam.distance * Math.sin(el);
            applyCameraFromSpherical();
        }));
    debugPanel.appendChild(slider('Angle °', -89, 89, 1,
        () => debugCam.elevation,
        (v) => { debugCam.elevation = v; applyCameraFromSpherical(); refreshDebugRows(); }));
    debugPanel.appendChild(slider('Distance', 3, 25, 0.1,
        () => debugCam.distance,
        (v) => { debugCam.distance = v; applyCameraFromSpherical(); refreshDebugRows(); }));
    debugPanel.appendChild(slider('Move speed', 0.05, 100, 0.05,
        () => debugMove.speed,
        (v) => { debugMove.speed = v; }));
    debugPanel.appendChild(hint('Fly: U fwd · J back · H left · K right · I up · Z down'));
    debugPanel.appendChild(syncButton());
    debugPanel.appendChild(buttonRow([
        {label: 'Set camera from view', onClick: setCameraFromView},
    ]));

    // ---- Key light ----
    debugPanel.appendChild(section('Key light'));
    debugPanel.appendChild(slider('Intensity', 0, 10, 0.05,
        () => keyLight.intensity, (v) => { keyLight.intensity = v; }));
    debugPanel.appendChild(slider('X', -20, 20, 0.1,
        () => keyLight.position.x, (v) => { keyLight.position.x = v; }));
    debugPanel.appendChild(slider('Y', -20, 20, 0.1,
        () => keyLight.position.y, (v) => { keyLight.position.y = v; }));
    debugPanel.appendChild(slider('Z', -20, 20, 0.1,
        () => keyLight.position.z, (v) => { keyLight.position.z = v; }));
    debugPanel.appendChild(colorRow('Color',
        () => '#' + keyLight.color.getHexString(),
        (hex) => { keyLight.color.set(hex); }));

    // ---- Fill light ----
    debugPanel.appendChild(section('Fill light'));
    debugPanel.appendChild(slider('Intensity', 0, 10, 0.05,
        () => fillLight.intensity, (v) => { fillLight.intensity = v; }));
    debugPanel.appendChild(slider('X', -20, 20, 0.1,
        () => fillLight.position.x, (v) => { fillLight.position.x = v; }));
    debugPanel.appendChild(slider('Y', -20, 20, 0.1,
        () => fillLight.position.y, (v) => { fillLight.position.y = v; }));
    debugPanel.appendChild(slider('Z', -20, 20, 0.1,
        () => fillLight.position.z, (v) => { fillLight.position.z = v; }));
    debugPanel.appendChild(colorRow('Color',
        () => '#' + fillLight.color.getHexString(),
        (hex) => { fillLight.color.set(hex); }));

    // ---- Sun 2 ----
    debugPanel.appendChild(section('Sun 2'));
    debugPanel.appendChild(slider('Intensity', 0, 10, 0.05,
        () => sun2Light.intensity, (v) => { sun2Light.intensity = v; }));
    debugPanel.appendChild(slider('X', -20, 20, 0.1,
        () => sun2Light.position.x, (v) => { sun2Light.position.x = v; }));
    debugPanel.appendChild(slider('Y', -20, 20, 0.1,
        () => sun2Light.position.y, (v) => { sun2Light.position.y = v; }));
    debugPanel.appendChild(slider('Z', -20, 20, 0.1,
        () => sun2Light.position.z, (v) => { sun2Light.position.z = v; }));
    debugPanel.appendChild(colorRow('Color',
        () => '#' + sun2Light.color.getHexString(),
        (hex) => { sun2Light.color.set(hex); }));

    // ---- Shadows ----
    debugPanel.appendChild(section('Shadows'));
    debugPanel.appendChild(selectRow(
        'Type',
        Object.keys(SHADOW_TYPES),
        () => shadowTypeName(renderer.shadowMap.type),
        (name) => applyShadowType(name),
    ));
    debugPanel.appendChild(slider('Key shadow', 0, 1, 0.01,
        () => keyLight.shadow.intensity ?? 1,
        (v) => applyShadowIntensity(keyLight, v)));
    debugPanel.appendChild(slider('Fill shadow', 0, 1, 0.01,
        () => fillLight.shadow.intensity ?? 1,
        (v) => applyShadowIntensity(fillLight, v)));
    debugPanel.appendChild(slider('Sun2 shadow', 0, 1, 0.01,
        () => sun2Light.shadow.intensity ?? 1,
        (v) => applyShadowIntensity(sun2Light, v)));
    debugPanel.appendChild(slider('Key blur', 0, 32, 1,
        () => keyLight.shadow.radius,
        (v) => { keyLight.shadow.radius = v; keyLight.shadow.needsUpdate = true; }));
    debugPanel.appendChild(slider('Fill blur', 0, 32, 1,
        () => fillLight.shadow.radius,
        (v) => { fillLight.shadow.radius = v; fillLight.shadow.needsUpdate = true; }));
    debugPanel.appendChild(slider('Sun2 blur', 0, 32, 1,
        () => sun2Light.shadow.radius,
        (v) => { sun2Light.shadow.radius = v; sun2Light.shadow.needsUpdate = true; }));

    // ---- Gefahrstoffe colours ----
    debugPanel.appendChild(section('Gefahrstoffe colours'));
    Object.keys(GF_DEFAULTS).forEach((key) => {
        debugPanel.appendChild(colorRow(
            key.replace('gf_', ''),
            () => gfColors[key] ?? GF_DEFAULTS[key],
            (hex) => { gfColors[key] = hex; reapplyTint(); }));
    });
    debugPanel.appendChild(buttonRow([
        {label: 'Log GF colours', onClick: logGfColors},
    ]));

    // ---- Rhino layers (filled by renderLayerPanel() after the models load) ----
    layerSectionEl = document.createElement('div');
    debugPanel.appendChild(layerSectionEl);

    // ---- Actions ----
    debugPanel.appendChild(buttonRow([
        {label: 'Log values', onClick: logDebugValues},
        {label: 'Reset to defaults', onClick: resetDebugState},
    ]));
    debugPanel.appendChild(buttonRow([
        {label: 'Print all bodies to console', onClick: logAllBodies},
        {label: 'Layer middles', onClick: logLayerPositions},
    ]));
    debugPanel.appendChild(buttonRow([
        {label: 'Print "Punkte" layers', onClick: logPointLayerPositions},
    ]));

    document.body.appendChild(debugPanel);
}

function section(label) {
    const el = document.createElement('div');
    el.textContent = label;
    el.style.cssText = 'margin: 10px 0 4px; color: #8cf; border-bottom: 1px solid #333; padding-bottom: 2px;';
    return el;
}

function hint(text) {
    const el = document.createElement('div');
    el.textContent = text;
    el.style.cssText = 'margin: 4px 0; color: #888; font-size: 10px;';
    return el;
}

function slider(label, min, max, step, getValue, onChange) {
    const row = document.createElement('div');
    row.style.cssText = 'display: flex; align-items: center; gap: 6px; margin: 3px 0;';

    const lbl = document.createElement('span');
    lbl.textContent = label;
    lbl.style.cssText = 'flex: 0 0 72px; color: #aaa;';
    row.appendChild(lbl);

    const input = document.createElement('input');
    input.type = 'range';
    input.min = min;
    input.max = max;
    input.step = step;
    input.value = getValue();
    input.style.cssText = 'flex: 1; min-width: 0;';
    row.appendChild(input);

    const val = document.createElement('span');
    val.textContent = Number(getValue()).toFixed(1);
    val.style.cssText = 'flex: 0 0 40px; text-align: right; color: #fff;';
    row.appendChild(val);

    input.addEventListener('input', () => {
        const v = parseFloat(input.value);
        val.textContent = v.toFixed(1);
        onChange(v);
        scheduleSave();
    });

    debugRows.push({input, val, getValue});
    return row;
}

function selectRow(label, options, getValue, onChange) {
    const row = document.createElement('div');
    row.style.cssText = 'display: flex; align-items: center; gap: 6px; margin: 3px 0;';

    const lbl = document.createElement('span');
    lbl.textContent = label;
    lbl.style.cssText = 'flex: 0 0 72px; color: #aaa;';
    row.appendChild(lbl);

    const sel = document.createElement('select');
    sel.style.cssText =
        'flex: 1; min-width: 0; background: #222; color: #eee; ' +
        'border: 1px solid #555; border-radius: 3px; padding: 2px; font: inherit;';
    options.forEach((opt) => {
        const o = document.createElement('option');
        o.value = opt;
        o.textContent = opt;
        sel.appendChild(o);
    });
    sel.value = getValue();
    sel.addEventListener('change', () => { onChange(sel.value); scheduleSave(); });
    row.appendChild(sel);

    debugRows.push({ input: sel, val: null, getValue, isSelect: true });
    return row;
}

function colorRow(label, getHex, onChange) {
    const row = document.createElement('div');
    row.style.cssText = 'display: flex; align-items: center; gap: 6px; margin: 4px 0;';

    const lbl = document.createElement('span');
    lbl.textContent = label;
    lbl.style.cssText = 'flex: 0 0 72px; color: #aaa;';
    row.appendChild(lbl);

    const input = document.createElement('input');
    input.type = 'color';
    input.value = getHex();
    input.style.cssText = 'flex: 0 0 34px; height: 22px; padding: 0; border: none; background: none; cursor: pointer;';
    row.appendChild(input);

    const val = document.createElement('span');
    val.textContent = getHex();
    val.style.cssText = 'flex: 1 1 auto; text-align: right; color: #fff; font-size: 10px;';
    row.appendChild(val);

    input.addEventListener('input', () => {
        onChange(input.value);
        val.textContent = input.value;
        scheduleSave();
    });

    debugColors.push({input, val, getHex});
    return row;
}

function syncButton() {
    const row = document.createElement('div');
    row.style.cssText = 'text-align: right; margin-top: 2px;';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '↻ sync from view';
    btn.style.cssText = 'padding: 2px 6px; background: #333; color: #8cf; border: 1px solid #555; border-radius: 3px; cursor: pointer; font: inherit; font-size: 10px;';
    btn.addEventListener('click', () => {
        readCameraFromView();
        refreshDebugRows();
        scheduleSave();
    });

    row.appendChild(btn);
    return row;
}

function buttonRow(buttons) {
    const row = document.createElement('div');
    row.style.cssText = 'display: flex; gap: 6px; margin-top: 10px;';

    buttons.forEach(({label, onClick}) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = label;
        btn.style.cssText = 'flex: 1; padding: 6px 4px; background: #333; color: #fff; border: 1px solid #555; border-radius: 3px; cursor: pointer; font: inherit;';
        btn.addEventListener('click', onClick);
        row.appendChild(btn);
    });

    return row;
}

function toggleDebugPanel(force) {
    const open = force ?? !debugOpen;
    debugOpen = open;
    debugPanel.style.display = open ? 'block' : 'none';

    // The model position/rotation overlay + click-to-measure live under D mode.
    infoVisible = open;
    if (open) ensureLightViz();
    lightViz.visible = open;
    ensureInfoOverlay().style.display = open ? 'block' : 'none';
    if (!open) {
        hideClickMarker();
        moveKeys.clear();
    }

    if (open) {
        // If the user orbited in free mode, adopt the current view as the
        // panel's truth so the sliders match what's on screen.
        readCameraFromView();
        refreshDebugRows();
    }
}

function refreshDebugRows() {
    debugRows.forEach(({ input, val, getValue, isSelect }) => {
        const v = getValue();
        input.value = v;
        if (isSelect) return;                 // selects have no val span
        val.textContent = Number(v).toFixed(1);
    });
    debugColors.forEach(({ input, val, getHex }) => {
        const h = getHex();
        input.value = h;
        val.textContent = h;
    });
}

function resetDebugState() {
    clearSavedState();
    if (DEFAULTS) applyState(DEFAULTS);
}

// ---- Spherical <-> cartesian around controls.target ---------------------

function readCameraFromView() {
    const offset = camera.position.clone().sub(controls.target);
    const r = offset.length();
    if (r < 1e-4) return;                    // avoid NaN when camera == target

    debugCam.distance = r;
    debugCam.elevation = THREE.MathUtils.radToDeg(
        Math.asin(THREE.MathUtils.clamp(offset.y / r, -1, 1)));
    debugCam.azimuth = THREE.MathUtils.radToDeg(Math.atan2(offset.x, offset.z));
}

function applyCameraFromSpherical() {
    const t = controls.target;
    const az = THREE.MathUtils.degToRad(debugCam.azimuth);
    const el = THREE.MathUtils.degToRad(debugCam.elevation);
    const r = debugCam.distance;

    camera.position.set(
        t.x + r * Math.cos(el) * Math.sin(az),
        t.y + r * Math.sin(el),
        t.z + r * Math.cos(el) * Math.cos(az),
    );
    camera.lookAt(t);
}

// Adopt the current (flown / orbited) camera as the panel's camera, persist it
// right away and copy a steps.js-ready snippet to the clipboard + console.
function setCameraFromView() {
    readCameraFromView();
    refreshDebugRows();
    clearTimeout(saveTimer);
    saveState();

    const f = (v) => `[${v.x.toFixed(3)}, ${v.y.toFixed(3)}, ${v.z.toFixed(3)}]`;
    const snippet = `camera: {position: ${f(camera.position)}, target: ${f(controls.target)}},`;
    console.log('[debug] camera set from view & saved:\n' + snippet);

    if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(snippet).catch(() => {});
    }
}

// Fly the camera (and its look-at target) with U/H/J/K/Z/I while debug is open.
function updateDebugMovement(dt) {
    if (!debugOpen || moveKeys.size === 0) return;

    const fwdIn = (moveKeys.has('KeyU') ? 1 : 0) - (moveKeys.has('KeyJ') ? 1 : 0);
    const rightIn = (moveKeys.has('KeyK') ? 1 : 0) - (moveKeys.has('KeyH') ? 1 : 0);
    const upIn = (moveKeys.has('KeyI') ? 1 : 0) - (moveKeys.has('KeyZ') ? 1 : 0);
    if (!fwdIn && !rightIn && !upIn) return;

    // Horizontal heading of the camera
    camera.getWorldDirection(_mFwd);
    _mFwd.y = 0;
    if (_mFwd.lengthSq() < 1e-8) _mFwd.set(0, 0, -1); else _mFwd.normalize();
    _mRight.crossVectors(_mFwd, _UP).normalize();

    _mMove.set(0, 0, 0)
        .addScaledVector(_mFwd, fwdIn)
        .addScaledVector(_mRight, rightIn);
    _mMove.y += upIn;
    if (_mMove.lengthSq() === 0) return;
    _mMove.normalize().multiplyScalar(debugMove.speed * dt);

    camera.position.add(_mMove);
    controls.target.add(_mMove);

    readCameraFromView();       // keep sliders (height/angle/distance) in sync
    refreshDebugRows();
    scheduleSave();
}

function logDebugValues() {
    const f = (n) => Number(n).toFixed(3);
    const v = (v3) => `[${f(v3.x)}, ${f(v3.y)}, ${f(v3.z)}]`;

    console.log('--- debug values ---');
    console.log(`// spherical: height=${f(debugCam.elevation)}°  angle=${f(debugCam.azimuth)}°  distance=${f(debugCam.distance)}`);
    console.log(`camera.position.set(${f(camera.position.x)}, ${f(camera.position.y)}, ${f(camera.position.z)});`);
    console.log(`controls.target.set(${f(controls.target.x)}, ${f(controls.target.y)}, ${f(controls.target.z)});`);
    console.log(`// move speed: ${f(debugMove.speed)}`);
    console.log(`// key light  (intensity=${f(keyLight.intensity)}, position=${v(keyLight.position)})`);
    console.log(`// fill light (intensity=${f(fillLight.intensity)}, position=${v(fillLight.position)})`);
    console.log(`// sun 2      (intensity=${f(sun2Light.intensity)}, position=${v(sun2Light.position)})`);
    console.log('// localStorage:', DEBUG_STORAGE_KEY);
}

// ----------------------------------------------------------------------------
// Print all bodies (meshes) with all associated infos to the console.
// Output: a summary table, one collapsed group per body, and the complete
// data as one JSON string (also copied to the clipboard).
// ----------------------------------------------------------------------------
const _r3 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 1000) / 1000 : n);
const _v3 = (v) => [_r3(v.x), _r3(v.y), _r3(v.z)];

// Rhino attributes may sit on the mesh or on one of its ancestors.
function findRhinoAttributes(node) {
    let n = node;
    while (n) {
        if (n.userData?.attributes) return n.userData.attributes;
        n = n.parent;
    }
    return null;
}

function nodePath(node) {
    const names = [];
    let n = node;
    while (n && n !== modelRoot.parent) {
        names.push(n.name || n.userData?.attributes?.name || `<${n.type}>`);
        if (n === modelRoot) break;
        n = n.parent;
    }
    return names.reverse().join(' / ');
}

function describeMaterial(m) {
    if (!m) return null;
    const tex = m.map;
    return {
        type: m.type,
        name: m.name || '',
        color: m.color ? '#' + m.color.getHexString() : null,
        emissive: m.emissive ? '#' + m.emissive.getHexString() : null,
        opacity: _r3(m.opacity),
        transparent: !!m.transparent,
        depthWrite: m.depthWrite,
        side: m.side === THREE.DoubleSide ? 'double' : m.side === THREE.BackSide ? 'back' : 'front',
        roughness: _r3(m.roughness),
        metalness: _r3(m.metalness),
        map: tex
            ? (tex.source?.data?.currentSrc ?? tex.image?.currentSrc ?? tex.image?.src ?? tex.name ?? '(texture)')
            : null,
    };
}

function collectBodyInfo() {
    modelRoot.updateMatrixWorld(true);
    const invRoot = modelRoot.matrixWorld.clone().invert();
    const bodies = [];

    modelRoot.traverse((node) => {
        if (!node.isMesh) return;

        const geom = node.geometry;
        if (geom && !geom.boundingBox) geom.computeBoundingBox();

        let bbox = null;
        if (geom?.boundingBox) {
            const b = geom.boundingBox.clone()
                .applyMatrix4(invRoot.clone().multiply(node.matrixWorld));   // → model space
            const size = b.getSize(new THREE.Vector3());
            const center = b.getCenter(new THREE.Vector3());
            bbox = {min: _v3(b.min), max: _v3(b.max), size: _v3(size), center: _v3(center)};
        }

        const posAttr = geom?.attributes?.position;
        const triCount = geom
            ? Math.round((geom.index ? geom.index.count : (posAttr?.count ?? 0)) / 3)
            : 0;

        const mats = (Array.isArray(node.material) ? node.material : [node.material]).map(describeMaterial);
        const attrs = findRhinoAttributes(node);
        const layer = layerInfo.get(node.userData.layerKey);

        const worldPos = new THREE.Vector3();
        node.getWorldPosition(worldPos);

        // userData without the heavy / circular bits we already report separately
        const {attributes: _a, ...userDataRest} = node.userData ?? {};
        let userDataSafe;
        try { userDataSafe = JSON.parse(JSON.stringify(userDataRest)); } catch (e) { userDataSafe = '(not serialisable)'; }

        bodies.push({
            index: bodies.length,
            name: node.name || attrs?.name || '(unnamed)',
            path: nodePath(node),
            uuid: node.uuid,
            modelId: node.userData.modelId ?? null,
            parts: partNamesForNode(node),
            layer: layer?.label ?? null,
            layerKey: node.userData.layerKey ?? null,
            layerColor: layer?.color ? `rgb(${layer.color.r},${layer.color.g},${layer.color.b})` : null,
            visible: node.visible,
            visibleInHierarchy: (() => { let n = node; while (n) { if (!n.visible) return false; n = n.parent; } return true; })(),
            castShadow: node.castShadow,
            receiveShadow: node.receiveShadow,
            isSafetyNet: !!node.userData.isSafetyNet,
            isWallHazard: !!node.userData.isWallHazard,
            position: _v3(node.position),
            worldPosition: _v3(worldPos),
            rotationDeg: [node.rotation.x, node.rotation.y, node.rotation.z].map((r) => _r3(THREE.MathUtils.radToDeg(r))),
            scale: _v3(node.scale),
            vertices: posAttr?.count ?? 0,
            triangles: triCount,
            boundingBoxModelSpace: bbox,
            materials: mats,
            rhinoAttributes: attrs ? JSON.parse(JSON.stringify(attrs, (k, v) => (typeof v === 'bigint' ? String(v) : v))) : null,
            userData: userDataSafe,
        });
    });

    return bodies;
}

function logAllBodies() {
    const bodies = collectBodyInfo();

    console.group(`[bodies] ${bodies.length} meshes`);

    console.table(bodies.map((b) => ({
        '#': b.index,
        name: b.name,
        model: b.modelId,
        parts: b.parts,
        layer: b.layer,
        visible: b.visibleInHierarchy,
        tris: b.triangles,
        size: b.boundingBoxModelSpace ? b.boundingBoxModelSpace.size.join(' × ') : '',
        center: b.boundingBoxModelSpace ? b.boundingBoxModelSpace.center.join(', ') : '',
        material: b.materials.map((m) => `${m?.type}${m?.color ? ' ' + m.color : ''}`).join(' | '),
    })));

    bodies.forEach((b) => {
        console.groupCollapsed(`#${b.index} ${b.name}  [${b.parts}]  (${b.layer ?? 'no layer'})`);
        console.log(b);
        console.groupEnd();
    });

    const json = JSON.stringify(bodies, null, 2);
    console.log(`[bodies] full JSON (${json.length} chars):\n` + json);
    console.groupEnd();

    if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(json).catch(() => {});
    }
}

// ----------------------------------------------------------------------------
// Click-to-show-position marker
// Left-click on the model surface → a green dot appears there with its coords.
// ----------------------------------------------------------------------------
function onCanvasClick(event) {

    // Click-to-measure only works while the debug panel is open.
    if (!debugOpen) return;

    // Ignore orbit drags.
    if (Math.hypot(event.clientX - downX, event.clientY - downY) > 5) return;

    const rect = renderer.domElement.getBoundingClientRect();

    pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    raycaster.setFromCamera(pointer, camera);

    const hits = raycaster
        .intersectObject(modelRoot, true)
        .filter((h) => h.object !== clickMarker);

    if (hits.length === 0) {
        hideClickMarker();
        return;
    }

    const hitObj = hits[0].object;
    const world = hits[0].point;
    const local = modelRoot.worldToLocal(world.clone());

    const nodeName =
        hitObj.name ||
        hitObj.parent?.name ||
        '?';

    const parts = partNamesForNode(hitObj);

    const layer =
        layerInfo.get(hitObj.userData.layerKey)?.label ??
        '(none)';

    const mat = Array.isArray(hitObj.material)
        ? hitObj.material[0]
        : hitObj.material;

    const materialInfo = mat
        ? `${mat.type}
name=${mat.name || '(unnamed)'}
color=#${mat.color?.getHexString?.() ?? 'n/a'}
map=${!!mat.map}
transparent=${mat.transparent}
opacity=${mat.opacity}`
        : '(none)';

    const textureInfo =
        mat?.map?.source?.data?.currentSrc ??
        mat?.map?.image?.currentSrc ??
        mat?.map?.image?.src ??
        '(none)';

    const labelText =
        `x ${local.x.toFixed(3)}\n` +
        `y ${local.y.toFixed(3)}\n` +
        `z ${local.z.toFixed(3)}\n\n` +
        `part: ${parts}\n` +
        `layer: ${layer}\n` +
        `node: ${nodeName}\n\n` +
        `material:\n${materialInfo}\n\n` +
        `texture:\n${textureInfo}`;

    placeClickMarker(local, labelText);
}

// Right-click (D mode): copy the clicked surface point as a steps.js position.
function onCanvasRightClick(event) {
    event.preventDefault();
    if (!debugOpen) return;

    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster
        .intersectObject(modelRoot, true)
        .filter((h) => h.object !== clickMarker);
    if (hits.length === 0) return;

    const local = modelRoot.worldToLocal(hits[0].point.clone());
    const f = (v) => (v === 0 ? 0 : v).toFixed(4);   // avoid a stray "-0.0000"
    const snippet = `position: [${f(local.x)}, ${f(local.y)}, ${f(local.z)}],`;

    if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(snippet).catch(() => {});
    }

    placeClickMarker(local, `copied to clipboard:\n${snippet}`);
}

// Walk up from a clicked mesh to find the part name(s) it belongs to.
function partNamesForNode(node) {
    let n = node;
    while (n) {
        const groups = nodeGroups.get(n);
        if (groups && groups.size) return [...groups].join(', ');
        n = n.parent;
    }
    return '(unassigned)';
}

// ----------------------------------------------------------------------------
// Center of every body in the 4 hazard layers, in model space
// (same coordinates as hotspot positions in steps.js).
// ----------------------------------------------------------------------------
const HAZARD_LAYERS = [
    'Absturzkante an Wandöffnung',
    'Absturzkante an Bodenöffnung',
    'Absturzkante an Dach',
    'Absturz in Konstruktion',
];

// Centres of the objects on the "Punkte ..." layers, in modelRoot space.
// Points → each vertex. Meshes (spheres) → centre of the bounding box of ALL
// vertices of the body, so a sphere split into several meshes still gives one centre.
function collectPunkteCenters() {
    modelRoot.updateMatrixWorld(true);
    const invRoot = modelRoot.matrixWorld.clone().invert();
    const out = new Map();                 // layer name -> [{name, c}]
    const bodies = new Map();              // attribute node -> {layer, box}
    const v = new THREE.Vector3();

    const attrNodeOf = (node) => {
        for (let n = node; n; n = n.parent) {
            if (n.userData?.attributes?.layerIndex !== undefined) return n;
        }
        return null;
    };
    const push = (layer, name, c) => {
        if (!out.has(layer)) out.set(layer, []);
        out.get(layer).push({name, c});
    };

    modelRoot.traverse((node) => {
        const pos = node.geometry?.attributes?.position;
        if (!pos) return;
        const an = attrNodeOf(node);
        if (!an) return;
        const layer = (modelLayers.get(node.userData.modelId) ?? [])[an.userData.attributes.layerIndex]?.name;
        if (!layer || !/^punkte/i.test(layer)) return;

        const m = invRoot.clone().multiply(node.matrixWorld);
        const name = an.name || an.userData.attributes.name || an.uuid.slice(0, 8);

        if (node.isPoints) {
            for (let i = 0; i < pos.count; i++) {
                v.fromBufferAttribute(pos, i).applyMatrix4(m);
                push(layer, pos.count > 1 ? `${name}[${i}]` : name, v.clone());
            }
        } else {
            if (!bodies.has(an)) bodies.set(an, {layer, name, box: new THREE.Box3()});
            const b = bodies.get(an).box;
            for (let i = 0; i < pos.count; i++) {
                v.fromBufferAttribute(pos, i).applyMatrix4(m);
                b.expandByPoint(v);
            }
        }
    });

    bodies.forEach(({layer, name, box}) => push(layer, name, box.getCenter(new THREE.Vector3())));
    out.forEach((rows) => rows.sort((a, b) => a.name.localeCompare(b.name, undefined, {numeric: true})));
    return out;
}

// Moves the hazard markers (dach-g1…, dach-r1…, wand-g1… etc.) onto the Punkte objects.
// Only done per category when the counts match; otherwise the steps.js positions stay.
function snapHazardMarkers() {
    const centers = collectPunkteCenters();
    const KEYS = {dach: /dach/i, wand: /wand/i, boden: /boden/i, konstr: /konstruktion/i};

    Object.entries(KEYS).forEach(([key, re]) => {
        const rows = [];
        centers.forEach((r, layer) => { if (re.test(layer)) rows.push(...r); });

        const idRe = new RegExp(`^${key}-[gr](\\d+)$`);
        const items = [...hotspotItems].filter(([id]) => idRe.test(id));
        const count = items.filter(([id]) => id.startsWith(`${key}-g`)).length;

        if (rows.length !== count) {
            console.warn(`[snap] ${key}: ${rows.length} Punkte objects vs ${count} markers – positions from steps.js kept`);
            return;
        }
        items.forEach(([id, item]) => {
            const idx = parseInt(idRe.exec(id)[1], 10) - 1;
            item.local.copy(rows[idx].c);
        });
    });
}

function logLayerPositions() {
    modelRoot.updateMatrixWorld(true);
    const invRoot = modelRoot.matrixWorld.clone().invert();
    const f = (n) => (n === 0 ? 0 : n).toFixed(4);

    // Body = nearest ancestor-or-self carrying Rhino attributes,
    // never the loaded root (the node whose parent is modelRoot).
    const bodyOf = (mesh) => {
        let n = mesh;
        while (n && n.parent !== modelRoot) {
            if (n.userData?.attributes) return n;
            n = n.parent;
        }
        return mesh;                                    // fallback: the mesh itself
    };

    const meshBox = (mesh) => {
        if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
        return mesh.geometry.boundingBox.clone()
            .applyMatrix4(invRoot.clone().multiply(mesh.matrixWorld));   // → model space
    };

    const lines = [];

    layerInfo.forEach((info) => {
        const label = (info.label ?? '').toLowerCase();
        if (!HAZARD_LAYERS.some((l) => label === l.toLowerCase())) return;

        const meshes = [...info.meshes].filter((m) => m.geometry);

        // 1) group meshes by body
        let groups = new Map();                         // node -> Box3
        meshes.forEach((mesh) => {
            const body = bodyOf(mesh);
            if (!groups.has(body)) groups.set(body, new THREE.Box3());
            groups.get(body).union(meshBox(mesh));
        });

        // 2) everything collapsed into one body -> use each mesh separately
        let mode = 'bodies';
        if (groups.size === 1 && meshes.length > 1) {
            mode = 'meshes (no per-body info found)';
            groups = new Map(meshes.map((m) => [m, meshBox(m)]));
        }

        console.log(`[${info.label}] ${meshes.length} meshes -> ${groups.size} ${mode}`);

        const rows = [...groups].map(([node, box]) => {
            const c = box.getCenter(new THREE.Vector3());
            const name = node.name || node.userData?.attributes?.name || node.uuid.slice(0, 8);
            return {
                name,
                c,
                line: `position: [${f(c.x)}, ${f(c.y)}, ${f(c.z)}],  // ${name}`,
            };
        }).sort((a, b) => a.name.localeCompare(b.name));

        console.groupCollapsed(`${info.label} (${rows.length})`);
        console.table(rows.map((r) => ({name: r.name, x: +f(r.c.x), y: +f(r.c.y), z: +f(r.c.z)})));
        console.groupEnd();

        lines.push(`// ${info.label} (${rows.length})`, ...rows.map((r) => r.line), '');
    });

    if (!lines.length) {
        console.warn('[hazard centers] no matching layers – check HAZARD_LAYERS against the Layers panel');
        return;
    }

    const text = lines.join('\n');
    console.log(text);
    navigator.clipboard?.writeText(text).catch(() => {});
}

// ----------------------------------------------------------------------------
// Positions of the objects on the "Punkte ..." layers, in model space
// (same coordinates as hotspot positions in steps.js).
// Rhino points load as THREE.Points (not meshes), so they are not in layerInfo;
// we walk the whole scene graph and read each object's layerIndex instead.
// ----------------------------------------------------------------------------
const POINT_LAYERS = [
    'Punkte Absturzkante Dach',
    'Punkte Absturzkante an Wandöffnung',
    'Punkte Absturz in Konstruktion',
    'Punkte Absturzkante an Bodenöffnung',
];

function logPointLayerPositions() {
    const centers = collectPunkteCenters();
    if (centers.size === 0) {
        console.warn('[point layers] nothing found – check the "[layers]" console line');
        return;
    }
    const f = (n) => (n === 0 ? 0 : n).toFixed(4);
    const lines = [];
    centers.forEach((rows, layer) => {
        console.groupCollapsed(`${layer} (${rows.length})`);
        console.table(rows.map((r) => ({name: r.name, x: +f(r.c.x), y: +f(r.c.y), z: +f(r.c.z)})));
        console.groupEnd();
        lines.push(`// ${layer} (${rows.length})`,
            ...rows.map((r) => `position: [${f(r.c.x)}, ${f(r.c.y)}, ${f(r.c.z)}],  // ${r.name}`), '');
    });
    const text = lines.join('\n');
    console.log(text);
    navigator.clipboard?.writeText(text).catch(() => {});
}


function ensureClickMarker() {
    if (clickMarker) return clickMarker;
    clickMarker = new THREE.Mesh(
        new THREE.SphereGeometry(0.06 * MODEL_SCALE, 12, 12),
        new THREE.MeshBasicMaterial({color: 0x00ff00, depthTest: false}),
    );
    clickMarker.name = 'click-marker';
    clickMarker.visible = false;
    modelRoot.add(clickMarker);
    return clickMarker;
}

function ensureClickLabel() {
    if (clickLabel) return clickLabel;
    clickLabel = document.createElement('div');
    clickLabel.id = 'click-label';
    clickLabel.style.cssText = `
        position: absolute; pointer-events: none; color:#0f0;
        background: rgba(0,0,0,0.75); padding:3px 7px; border-radius:4px;
        font: 11px/1.3 ui-monospace, Menlo, monospace; z-index: 9000;
        display:none; white-space: pre;
    `;
    stageEl.appendChild(clickLabel);
    return clickLabel;
}

function placeClickMarker(local, labelText) {
    ensureClickMarker();
    clickMarker.position.copy(local);
    clickMarker.visible = true;
    clickLocal.copy(local);

    ensureClickLabel();
    clickLabel.textContent = labelText;
    clickLabel.style.display = '';
    clickLabel.style.left = '0px';
    clickLabel.style.top = '0px';
}

function hideClickMarker() {
    if (clickMarker) clickMarker.visible = false;
    if (clickLabel) clickLabel.style.display = 'none';
}

function updateClickOverlay() {
    if (!clickMarker || !clickMarker.visible || !clickLabel) return;
    clickMarker.getWorldPosition(_p);          // follows the model as it rotates
    _p.project(camera);
    if (_p.z > 1) { clickLabel.style.display = 'none'; return; }
    const w = stageEl.clientWidth, h = stageEl.clientHeight;
    clickLabel.style.display = '';
    clickLabel.style.left = `${(_p.x * 0.5 + 0.5) * w}px`;
    clickLabel.style.top = `${(-_p.y * 0.5 + 0.5) * h}px`;
}

// ----------------------------------------------------------------------------
// Model info overlay  (active while the debug (D) panel is open)
// Shows the model's position and its current rotation, updated every frame.
// ----------------------------------------------------------------------------
let _infoVec = new THREE.Vector3();

function ensureInfoOverlay() {
    let el = $('model-info-overlay');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'model-info-overlay';
    el.style.cssText = `
        position: fixed; top: 12px; right: 12px;
        background: rgba(20,20,20,0.85); color: #0f0;
        padding: 10px 12px; border-radius: 6px;
        font: 11px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
        z-index: 10001; display: none; min-width: 190px;
        box-shadow: 0 4px 16px rgba(0,0,0,0.45); user-select: none;
        white-space: pre; pointer-events: none;
    `;
    document.body.appendChild(el);
    return el;
}

function updateInfoOverlay() {
    if (!infoVisible) return;
    const el = $('model-info-overlay');
    if (!el) return;

    modelRoot.updateMatrixWorld();
    _infoVec.setFromMatrixPosition(modelRoot.matrixWorld);
    const norm = THREE.MathUtils.radToDeg(modelRoot.rotation.y) % 360;
    const rotDeg = ((norm + 540) % 360) - 180;              // wrap to -180..180

    el.textContent =
        `model:  ${CONFIG.models.map((m) => m.id).join(', ')}\n` +
        `position: ${_infoVec.x.toFixed(3)}, ${_infoVec.y.toFixed(3)}, ${_infoVec.z.toFixed(3)}\n` +
        `rotation Y: ${rotDeg.toFixed(2)}°   target: ${THREE.MathUtils.radToDeg(targetYaw).toFixed(2)}°\n` +
        `camera: ${camera.position.x.toFixed(2)}, ${camera.position.y.toFixed(2)}, ${camera.position.z.toFixed(2)}`;
}

// ----------------------------------------------------------------------------
// Table rotation (encoder) — unchanged behaviour: /stream sends the angle in °
// ----------------------------------------------------------------------------
function initServerSentEvents() {
    if (!CONFIG.rotationFromEncoder) return;

    const es = new EventSource('/stream');
    es.onmessage = (event) => {
        if (freeMode) return;                              // free camera owns the view
        if (!event.data || event.data === '[]') return;
        const deg = parseFloat(event.data.replace('[', '').replace(']', ''));
        if (!Number.isNaN(deg)) {
            // deadband: sensor noise below ENCODER_DEADBAND_DEG must not wiggle the model
            let dd = Math.abs(deg - lastAcceptedDeg) % 360;

            if (dd > 180) dd = 360 - dd;
            if (lastAcceptedDeg !== null && dd < ENCODER_DEADBAND_DEG) return;
            lastAcceptedDeg = deg;

            markActivity();
            targetYaw = THREE.MathUtils.degToRad(deg);
            checkRotateTrigger(deg);        // screensaver: model moved → leave step 0
        }
    };
}

// ----------------------------------------------------------------------------
// Render loop
// ----------------------------------------------------------------------------
function animate() {
    const now = performance.now();
    const dt = Math.min((now - lastFrameTime) / 1000, 0.1);
    lastFrameTime = now;

    const t = 1 - Math.exp(-rotationLerpSpeed * dt);
    modelRoot.rotation.y = lerpAngle(modelRoot.rotation.y, targetYaw, t);
    applyRotationPivot();

    if (camTween) {
        const k = Math.min(1, (now - camTween.start) / camTween.ms);
        const e = k * k * (3 - 2 * k);                       // smoothstep
        camera.position.lerpVectors(camTween.fromPos, camTween.toPos, e);
        controls.target.lerpVectors(camTween.fromTarget, camTween.toTarget, e);
        if (k >= 1) {
            camera.position.copy(camTween.toPos);            // land exactly on the saved view
            controls.target.copy(camTween.toTarget);
            controls.enableDamping = true;
            camTween = null;
            readCameraFromView();                            // keep debug sliders in sync
        }
    }

    updateDebugMovement(dt);
    if (freeMode) keepCameraAboveFloor();
    controls.update();
    applyViewShift(dt);
    modelRoot.updateMatrixWorld();
    updateHotspots();
    updateInfoOverlay();
    updateLightViz();
    updateClickOverlay();

    renderer.render(scene, camera);
}

// ----------------------------------------------------------------------------
// Idle timer: back to the screensaver after CONFIG.idleTimeoutMs without input
// ----------------------------------------------------------------------------
let lastActivity = performance.now();

function markActivity() {
    lastActivity = performance.now();
}

function initIdleTimer() {
    const limit = CONFIG.idleTimeoutMs ?? 0;
    if (!(limit > 0)) return;

    ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart']
        .forEach((ev) => window.addEventListener(ev, markActivity, {passive: true}));

    setInterval(() => {
        if (!flow || flow.current?.overlay === 'screensaver') return;   // already there
        if (debugOpen) return;                                           // never while debugging
        if (performance.now() - lastActivity < limit) return;

        closeWebsiteOverlay();
        closeHotspotOverlay();
        closeInfoBox();
        if (freeMode) setFreeMode(false);
        flow.reset(CONFIG.startStep);        // screensaver, history cleared
    }, 1000);
}

// ----------------------------------------------------------------------------
// Colour helpers (Gefahrstoffe popups)
// ----------------------------------------------------------------------------

// mix a hex colour with white: amount 0 = unchanged, 1 = white
function lightenHex(hex, amount) {
    const c = new THREE.Color(hex);
    c.lerp(new THREE.Color('#ffffff'), amount);
    return '#' + c.getHexString();
}

// mix a hex colour with black: amount 0 = unchanged, 1 = black
function darkenHex(hex, amount) {
    const c = new THREE.Color(hex);
    c.lerp(new THREE.Color('#000000'), amount);
    return '#' + c.getHexString();
}

// dark or white text, whichever reads better on the colour
function textOn(hex) {
    const c = new THREE.Color(hex);
    const lum = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    return lum > 0.55 ? '#0b2a55' : '#ffffff';
}