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

// Where the debug panel persists its camera/light values across reloads.
const DEBUG_STORAGE_KEY = 'debug.cameraLights.v1';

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


let renderer, scene, camera, controls;
let keyLight, fillLight;                     // exposed for the debug panel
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
const layerInfo = new Map();                 // key -> { label, color, rhinoVisible, meshes:Set<Mesh> }
const hiddenLayers = new Set();              // layer keys switched off in the debug panel
let currentStep = null;                      // so layer toggles can re-apply step visibility
let layerSectionEl = null;

let flow;
let freeMode = false;

let targetYaw = 0;                           // radians, from the encoder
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
    renderLayerPanel();        // fill the "Layers" section of the debug panel
    fitShadowCameras();
addGroundPlane();

    indexParts();
    buildHotspots();

    flow = new StepFlow(CONFIG.steps, {startId: CONFIG.startStep, onChange: onStepChange});
    flow.validate({parts: CONFIG.parts, hotspots: CONFIG.hotspots})
        .forEach((p) => console.warn(`[steps] ${p}`));

    $('loading-overlay').style.display = 'none';
    flow.start();

    renderer.setAnimationLoop(animate);
    initServerSentEvents();
})();

function initRenderer() {
    scene = new THREE.Scene();
const BG_COLOR = 0xe4eaec;                       // match the lit colour of the floor
scene.background = new THREE.Color(BG_COLOR);
scene.fog = new THREE.Fog(BG_COLOR, 30, 300);    // fades the plane's far edge into the background
    modelRoot.scale.setScalar(MODEL_SCALE);
    scene.add(modelRoot);

    camera = new THREE.PerspectiveCamera(45, 1, 0.1, 2000);
    camera.position.set(-6, 4, 7);
    scene.add(camera);                               // required for the camera light

    renderer = new THREE.WebGLRenderer({antialias: true});
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.9;
    stageEl.prepend(renderer.domElement);

    controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.minDistance = 0.1 * MODEL_SCALE;
    controls.maxDistance = 1000;                     // large enough for the extended debug distance slider
    setControlsEnabled(false);

    // ---- Lights (restored from the old version) ----------------------------
    scene.add(new THREE.AmbientLight(0xffffff, 1.325));

    const shadowSize = 4 * MODEL_SCALE;              // tight fit; raise to 8 if shadows clip
    const shadowCam = {
        left: -shadowSize, right: shadowSize,
        top: shadowSize, bottom: -shadowSize,
        near: 0.5, far: 40 * MODEL_SCALE,
    };

    // Key light
    keyLight = new THREE.DirectionalLight(0xffffff, 4);
    keyLight.position.set(5.5, 6.5, -3).multiplyScalar(MODEL_SCALE);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(4096, 4096);
    Object.assign(keyLight.shadow.camera, shadowCam);
    keyLight.shadow.bias = -0.0005;
    keyLight.shadow.normalBias = 0.02 * MODEL_SCALE;
    scene.add(keyLight);

    // Fill light (strong, +x side, casts shadows)
    fillLight = new THREE.DirectionalLight(0xd6d6d6, 6.5);
    fillLight.position.set(4.8, 3, 7.7).multiplyScalar(MODEL_SCALE);
    fillLight.castShadow = true;
    fillLight.shadow.mapSize.set(4096, 4096);
    Object.assign(fillLight.shadow.camera, shadowCam);
    fillLight.shadow.bias = -0.0005;
    fillLight.shadow.normalBias = 0.02 * MODEL_SCALE;
    scene.add(fillLight);

    // Dim cool rim light from the opposite side
    const coolFill = new THREE.DirectionalLight(0x3a5a8f, 0.3);
    coolFill.position.set(-6, 3, 5).multiplyScalar(MODEL_SCALE);
    scene.add(coolFill);

    // Camera light (follows the view; no shadows)
    const cameraLight = new THREE.SpotLight(0xffffff, 8, 0, Math.PI / 4, 0.4, 1.5);
    cameraLight.position.set(0, 0, 0.2);
    cameraLight.castShadow = false;
    const cameraLightTarget = new THREE.Object3D();
    cameraLightTarget.position.set(0, 0, -1);
    camera.add(cameraLight, cameraLightTarget);
    cameraLight.target = cameraLightTarget;

    // Keep the canvas matched to the grey stage (not the whole window).
    new ResizeObserver(resize).observe(stageEl);
    resize();
}

function fitShadowCameras() {
    modelRoot.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(modelRoot);
    // radius around the origin, so it still covers the model while it rotates
    const R = new THREE.Vector3(
        Math.max(Math.abs(box.min.x), Math.abs(box.max.x)),
        Math.max(Math.abs(box.min.y), Math.abs(box.max.y)),
        Math.max(Math.abs(box.min.z), Math.abs(box.max.z)),
    ).length();

    [keyLight, fillLight].forEach((l) => {
        l.position.setLength(Math.max(l.position.length(), R * 1.5)); // keep light outside the model
        const d = l.position.length();
        Object.assign(l.shadow.camera, {
            left: -R, right: R, top: R, bottom: -R,
            near: Math.max(d - R, R * 0.01),
            far: d + R,
        });
        l.shadow.camera.updateProjectionMatrix();
    });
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

    console.log(
        `[layers] ${modelId}:`,
        layers,
        'sample attrs:',
        root.children[0]?.userData?.attributes
    );

    root.traverse((node) => {

        if (!node.isMesh) return;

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
        // Wall opening edges -> always red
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
                    clone.color.set('#e53935');
                    return clone;
                });

            } else if (node.material) {

                node.material = node.material.clone();
                node.material.color.set('#e53935');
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



// A parts pattern can be a string or an object:
//   'model:<id>'     → the whole model file (matches by userData.modelId)
//   {contains:'...'} → any node whose name contains this substring (case-insensitive)
//   {re:'...'}       → a regular expression against the node name (case-insensitive)
//   {layer:'...'}    → a regular expression against the Rhino layer name (meshes only)
//   any other string → treated as a regular expression (as before)
function compilePattern(p) {
    if (p && typeof p === 'object') {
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

function getSafetyNetMaterial() {

    if (safetyNetMaterial) return safetyNetMaterial;

    const tex = new THREE.TextureLoader().load(
        'static/img/construction_net.png'
    );

    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = renderer.capabilities.getMaxAnisotropy();

    safetyNetMaterial = new THREE.MeshStandardMaterial({
        map: tex,
        transparent: true,
        alphaTest: 0.5,
        side: THREE.DoubleSide,
        roughness: 0.9,
    });

    return safetyNetMaterial;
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

// Tint ------------------------------------------------------------------------
// step.tint: { partName: '#rrggbb' }. Runs AFTER applyTransparency(), which has
// already restored every part mesh to its authored material, so nothing needs
// to be undone here. Shared materials are cloned once per colour (cached).
function applyTint(step) {
    const spec = step.tint;
    if (!spec) return;

    Object.entries(spec).forEach(([key, hex]) => {
        const meshes = partNodes.get(key);
        if (!meshes || meshes.size === 0) {
            console.warn(`[tint] unknown part "${key}" (no meshes matched)`);
            return;
        }
        meshes.forEach((n) => setMeshTint(n, hex));
    });
}

function setMeshTint(node, hex) {

    if (!node.isMesh) return;

    if (node.userData.isSafetyNet) {
        return;
    }

    if (node.userData.isWallHazard) {
        return;
    }

    const wasArray = Array.isArray(node.material);
    const mats = wasArray ? node.material : [node.material];
    const origs = origMaterials.get(node) ?? mats;

    const next = mats.map((m) => {
        if (!m || !m.color) return m;
        if (!origs.includes(m)) {                       // already a private clone → tint in place
            m.color.set(hex);
            m.needsUpdate = true;
            return m;
        }
        let byHex = tintCache.get(m);
        if (!byHex) tintCache.set(m, (byHex = new Map()));
        if (!byHex.has(hex)) {
            const c = m.clone();
            c.color.set(hex);
            byHex.set(hex, c);
        }
        return byHex.get(hex);
    });
    node.material = wasArray ? next : next[0];
}


function setMeshTransparency(node, opacity) {
    if (!node.isMesh) return;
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
    if (freeMode) setFreeMode(false);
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
    updateNav();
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
        btn.className = 'step-btn' + (isSub ? ' step-btn-sub' : '');

        // `active` comes from the step, so the selection is exclusive by construction.
        const active = !!step.active && b.id === step.active;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));

        if (!isSub) {
            const icon = document.createElement('span');
            icon.className = 'step-btn-icon';
            if (b.icon) {
                const img = document.createElement('img');
                img.src = b.icon;
                img.alt = '';
                icon.appendChild(img);
            } else {
                icon.innerHTML = SHIELD_SVG;   // constant string, not user data
            }
            btn.appendChild(icon);
        }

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
function setFreeMode(on) {
    if (freeMode === on) return;
    freeMode = on;
    setControlsEnabled(on);
    freeBtn.classList.toggle('active', on);
    freeBtn.setAttribute('aria-pressed', String(on));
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

        if (def.icon) {
            const img = document.createElement('img');
            img.src = def.icon;
            img.alt = '';
            img.draggable = false;
            el.appendChild(img);
        } else {
            el.innerHTML = hotspotSvg(def);   // constant/colour strings from steps.js
        }

        el.addEventListener('click', () => onHotspotClick(id, def));
        hotspotLayerEl.appendChild(el);
        hotspotItems.set(id, {def, el, local: new THREE.Vector3(...def.position)});
    });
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
    const inner = radius * 0.998;         // tiny overlap so no gap is visible at the seam
    const geo = new THREE.RingGeometry(inner, 4000 / MODEL_SCALE, 256, 1);

    groundPlane = new THREE.Mesh(geo, mat);
    groundPlane.rotation.x = -Math.PI / 2;
    groundPlane.position.copy(c);         // local to modelRoot, follows the table rotation
    groundPlane.receiveShadow = true;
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
    if (activeHotspots.size === 0) return;
    const w = stageEl.clientWidth;
    const h = stageEl.clientHeight;

    // Occlusion is tested at a lower rate (or right away after a step change).
    const now = performance.now();
    const testOcclusion = HOTSPOT_OCCLUSION &&
        (occludersDirty || now - lastOcclusionTime >= OCCLUSION_INTERVAL_MS);
    if (testOcclusion) {
        if (occludersDirty) rebuildOccluders();
        camera.getWorldPosition(_occOrigin);
        lastOcclusionTime = now;
    }

    activeHotspots.forEach((id) => {
        const item = hotspotItems.get(id);
        if (!item) return;

        _hw.copy(item.local).applyMatrix4(modelRoot.matrixWorld);
        _p.copy(_hw).project(camera);

        if (_p.z > 1) {                       // behind the camera
            item.el.style.display = 'none';
            return;
        }
        item.el.style.display = '';
        item.el.style.left = `${(_p.x * 0.5 + 0.5) * w}px`;
        item.el.style.top = `${(-_p.y * 0.5 + 0.5) * h}px`;

        if (testOcclusion) {
            item.occluded = isOccluded(_hw);
            item.el.classList.toggle('occluded', item.occluded);
        }
    });
}

// Overlay -------------------------------------------------------------------

function hotspotSvg(def) {
    if (def.kind === 'danger') return dangerSvg(def.color ?? '#e53935');
    if (def.kind === 'info') return INFO_SVG;
    return SMILEY_SVG;
}

// danger  → goto another step (or nothing); info → left info box; legacy → popup
function onHotspotClick(id, def) {
    if (def.kind === 'info') { openInfoBox(def); return; }
    if (def.goto) { flow.hotspotAction(id, CONFIG.hotspots); return; }
    if (def.kind === 'danger') return;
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

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'info-box-close';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Schließen');
    close.addEventListener('click', closeInfoBox);
    infoBoxEl.appendChild(close);

    (def.sections ?? []).slice(0, 3).forEach((sec) => {
        const wrap = document.createElement('section');
        const h = document.createElement('h3');
        h.textContent = sec.title ?? '';
        const img = document.createElement('img');
        img.src = sec.image ?? '';
        img.alt = sec.title ?? '';
        img.decoding = 'async';
        img.draggable = false;
        wrap.append(h, img);
        infoBoxEl.appendChild(wrap);
    });

    infoBoxEl.scrollTop = 0;
    infoBoxEl.classList.add('open');
    infoBoxOpen = true;
}

function closeInfoBox() {
    if (!infoBoxEl) return;
    infoBoxEl.classList.remove('open');
    infoBoxOpen = false;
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
                src="https://example.com"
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
}

function openWebsiteOverlay(url = 'https://www.bgbau.de/themen/sicherheit-und-gesundheit/arbeitsschutz-organisieren/bim-safety-check') {

    closeInfoBox();

    if (websiteFrameEl.src !== url) {
        websiteFrameEl.src = url;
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
    const target = infoBoxOpen && infoBoxEl
        ? Math.min(infoBoxEl.offsetWidth, w * 0.6) / 2
        : 0;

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

        #info-box { position: absolute; left: 0; top: 0; bottom: 0; z-index: 30; box-sizing: border-box;
            padding: 16px 16px 20px; overflow-y: auto; color: #fff; background: rgba(28, 32, 38, .95);
            box-shadow: 4px 0 18px rgba(0, 0, 0, .35);
            transform: translateX(-104%); transition: transform .35s ease; }
        #info-box.open { transform: none; }
        #info-box section { margin: 0 0 18px; }
        #info-box h3 { margin: 0 0 8px; font-size: 1rem; font-weight: 600; letter-spacing: .03em; color: #00d8f0; }
        #info-box img { display: block; width: 100%; border-radius: 4px; background: #222; }
        .info-box-close { position: sticky; top: 0; float: right; z-index: 1; width: 32px; height: 32px;
            border: 0; border-radius: 50%; background: rgba(255, 255, 255, .15); color: #fff;
            font-size: 22px; line-height: 1; cursor: pointer; }

        #step-actions.has-sub { display: flex; flex-direction: column; align-items: stretch; gap: 6px; }
        .step-btn-sub { font-size: .8em; padding-block: .45em; margin-left: 1.5em; opacity: .85; }
        .step-btn.active { opacity: 1; outline: 3px solid #fff; outline-offset: 2px; }

        .hotspot-btn.occluded { opacity: 0 !important; pointer-events: none !important; }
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
function initUI() {
    renderer.domElement.addEventListener('click', onCanvasClick);          // click-to-measure
    renderer.domElement.addEventListener('contextmenu', onCanvasRightClick); // right-click → copy position
    renderer.domElement.addEventListener('pointerdown', (e) => {           // remember press point
        downX = e.clientX; downY = e.clientY;
    });
    $('logo-placeholder').addEventListener('click', () => flow.reset(CONFIG.logoStep));   // back to step 0 (or logoStep)
    prevBtn.addEventListener('click', () => flow.back());
    nextBtn.addEventListener('click', () => flow.next());
    freeBtn.addEventListener('click', () => setFreeMode(!freeMode));

    websiteBtnEl = document.createElement('button');
    websiteBtnEl.type = 'button';
    websiteBtnEl.id = 'btn-web';
    websiteBtnEl.className = freeBtn.className;
    websiteBtnEl.textContent = 'Website';
    freeBtn.parentNode.insertBefore(websiteBtnEl, freeBtn.nextSibling);
    websiteBtnEl.addEventListener('click', () => {
        openWebsiteOverlay('https://example.com');
    });

    $('hotspot-overlay-close').addEventListener('click', closeHotspotOverlay);
    overlayEl.addEventListener('click', (e) => { if (e.target === overlayEl) closeHotspotOverlay(); });

    // Brand text at the right end of the bar
    const brandEl = $('brand');
    if (CONFIG.brandText) {
        brandEl.innerHTML = SHIELD_SVG;
        const span = document.createElement('span');
        span.textContent = CONFIG.brandText;
        brandEl.appendChild(span);
    }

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

// ---- Panel construction --------------------------------------------------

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
    debugPanel.appendChild(slider('Height', -500, 500, 0.1,
        () => camera.position.y,
        (v) => {
            const el = THREE.MathUtils.degToRad(debugCam.elevation);
            controls.target.y = v - debugCam.distance * Math.sin(el);
            applyCameraFromSpherical();
        }));
    debugPanel.appendChild(slider('Angle °', -89, 89, 1,
        () => debugCam.elevation,
        (v) => { debugCam.elevation = v; applyCameraFromSpherical(); refreshDebugRows(); }));
    debugPanel.appendChild(slider('Distance', 0.1, 1000, 0.1,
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
    debugRows.forEach(({input, val, getValue}) => {
        const v = getValue();
        input.value = v;
        val.textContent = Number(v).toFixed(1);
    });
    debugColors.forEach(({input, val, getHex}) => {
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

    updateDebugMovement(dt);
    controls.update();
    applyViewShift(dt);
    modelRoot.updateMatrixWorld();
    updateHotspots();
    updateInfoOverlay();
    updateClickOverlay();

    renderer.render(scene, camera);
}