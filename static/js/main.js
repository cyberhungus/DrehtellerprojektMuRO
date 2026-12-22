import * as THREE from 'three';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {DRACOLoader} from 'three/addons/loaders/DRACOLoader.js';
import {Rhino3dmLoader} from 'three/addons/loaders/3DMLoader.js';

import {CONFIG} from './steps.js';
import {StepFlow} from './step-engine.js';

// BG BAU "BIM SafetyCheck" kiosk: 3D building viewer driven by a step menu (steps.js) and a turntable
// angle that the Python component streams through /stream. The model never rotates; the camera orbits it.
//
// Layout of this file, top to bottom:
//   Tunables, State ........... constants and module-wide state (all declared before any code runs)
//   Scene setup ............... renderer, camera, lights, GPU warm-up, orbit pivot; Lights and shadows
//   Models and parts .......... loading, Rhino layers, part matching, materials, transparency, tint
//   Steps, Free camera ........ step-engine callbacks and the 360° mode
//   Hotspots .................. markers, line-of-sight test, popups, info box, website overlay, screensaver
//   UI wiring ................. buttons and keyboard shortcuts
//   Debug panel ............... D panel, saved debug state, authoring helpers that print to the console
//   Turntable and camera orbit  /stream angle and C / V (manual orbit)
//   Render loop, Idle timer, Colour helpers, Bootstrap (last)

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
// Rhino layer name of the ground ("Grundfläche", written with ä / ae / a in different exports).
const GROUND_LABEL_RE = /grundfl.{1,3}che/i;
// Page shown by the website button (btn-web). Relative, so it works on localhost and 127.0.0.1 alike.
const WEBSITE_URL = '/mirror/bim-safety-check/';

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
let lastEncoderDeg = null;                   // baseline to detect "model was moved"
const tintCache = new WeakMap();             // Material -> Map<hex, tinted clone>
let websiteOverlayEl = null;
let websiteFrameEl = null;                    // the iframe currently shown
const websiteFrames = new Map();             // url -> iframe (all kept loaded, see preloadWebsites)
let websiteBtnEl = null;
let clickDummyBtnEl = null;
let clickDummyUrl = null;                    // set per step: Absturz -> /mirror/bim-fall-check/, Gefahren -> /clickdummy2

// Serial-connection warning badge (top right of the stage), polled from /api/state (see Python's
// debug_state["serial_connected"]). SERIAL_POLL_MS: how often we check; a missed/failed poll is
// treated as "disconnected" rather than left showing a stale "connected" state.
let serialWarningEl = null;
const SERIAL_POLL_MS = 2000;


let renderer, scene, camera, controls;
let keyLight, fillLight, sun2Light;          // exposed for the debug panel
const modelRoot = new THREE.Group();         // the whole model (scaled by MODEL_SCALE); never rotated, the camera orbits it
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

let lastAcceptedDeg = null;
const ENCODER_DEADBAND_DEG = 0.3;           // ignore encoder changes smaller than this
const rotationLerpSpeed = CONFIG.rotationLerpSpeed ?? 4.5;
let lastFrameTime = performance.now();       // THREE.Clock is deprecated

// Debug panel state
let debugPanel = null;
let debugOpen = false;
let infoVisible = false;         // model position / camera overlay (shown in D mode)
const debugRows = [];                        // { input, val, getValue }
const debugColors = [];                     // { input, val, getHex } — light color pickers
const debugChecks = [];                     // { cb, getValue } — checkbox rows, refreshed with the panel
const lightLocks = {key: false, fill: false, sun2: false};   // lights excluded from randomising
let lightsBeforeRandomise = null;            // snapshot for "Undo"

// Environment colours (debug panel): sky = background + fog, ground = the Grundfläche meshes.
const envColors = {sky: BG_COLOR, ground: GROUND_COLOR};
const groundMeshes = new Set();

// Colour group assignment (debug): bodyKey -> 'gf_…' group. Saved in the debug state.
// A body is identified by its Rhino object id (fallback: child-index path in the model file).
const colorAssign = {};
const bodyMeshes = new Map();                // bodyKey -> Set<Mesh>   (built after loading)
const assignedMeshes = new Map();            // Mesh -> group          (derived from colorAssign)
const assignTinted = new Set();              // meshes tinted by an assignment (restored on re-tint)
let pickedBodyKey = null;                    // body picked by the last debug click
let pickedMesh = null;                       // the mesh that was actually clicked
let pickedInfoEl = null;                     // info text in the debug panel
const debugHidden = new Set();               // meshes hidden through the debug panel (temporary, not saved)
let hiddenInfoEl = null;                     // "hidden meshes: n" text in the debug panel
let hazardBodies = null;                     // [{box, meshes}] blue Absturz bodies (lazy, see getHazardBodies)
let occluders = [];                          // solid visible meshes that can hide a marker (see rebuildOccluders)
let occludersDirty = true;                   // set on step / layer changes
let encoderOffsetDeg = 0;                    // added to every encoder angle (Python value) – debug slider, saved
let camOrbitDeg = 0;                         // manual camera orbit currently applied (keys C / V, debug slider); part of the saved pose
let camOrbitTargetDeg = 0;                   // where it is easing to (updateButtonOrbit)
let camOrbitStep = 5;                        // degrees per C / V key press
const _orbV = new THREE.Vector3();
// The turntable (Python) angle orbits the CAMERA around the model; the model itself never rotates.
let turnTargetDeg = 0;                       // camera orbit the turntable asks for (eased in updateTurntableOrbit)
let turnApplied = 0;                         // part of it currently applied to the camera (not saved with the pose)
// Shown in the console and in the D-mode overlay, so you can tell WHICH main.js the browser is running.
const BUILD_STAMP = 'camera-orbit v5 (no X/Y keys) 2026-12-19';
console.log('[build]', BUILD_STAMP);

// Debug "Reset": which parameter groups the reset button restores (checkboxes in the panel).
// Each group lists the keys of the saved debug state (see getState) it covers.
const RESET_GROUPS = {
    camera:    {label: 'Camera (pose, orbit, fly speed)', keys: ['camera', 'camOrbit', 'move']},
    lighting:  {label: 'Lighting (lights, shadows)',       keys: ['key', 'fill', 'sun2', 'shadows', 'shadowCast', 'locks', 'lightsRev']},
    materials: {label: 'Materials (colours, groups, sky, ground)', keys: ['gf', 'gfPopup', 'colorAssign', 'env']},
    turntable: {label: 'Turntable (offset)',               keys: ['encoderOffset']},
    display:   {label: 'Display (UI scale)',               keys: ['uiScale']},
};
const resetSel = {camera: true, lighting: true, materials: true, turntable: true, display: true};
const debugCam = {azimuth: 0, elevation: 0, distance: 10};
// Global UI scale multiplier: drives the --ui-scale CSS custom property, which (via
// calc() in style.css) scales the header/footer height + logos, the top-right step menu,
// the bottom-bar buttons/icons/spacing, the hotspot danger/info icons, and (together with the
// html font-size it also sets) every rem/em-based font size in those elements. The info-box
// (Schutzmaßnahmen / Gefahrstoffe popup) width is scaled the same way — see initInfoBox().
let uiScale = 1;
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

// Gefahrstoffe popup colours: custom overrides set in the debug panel (partName -> '#rrggbb').
// Without an override the popup uses the building colour, darkened by GF_POPUP_DARKEN.
const gfPopupColors = {};
const GF_POPUP_DARKEN = 0.2;                 // 0 = same as the building, 1 = black
let infoBoxDef = null;                       // definition of the open info box (to re-render it live)

// ----------------------------------------------------------------------------
// Scene setup
// ----------------------------------------------------------------------------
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
    // PCF (not PCFSoft): only PCF honours light.shadow.radius, which is what softens the edges
    // (and what the debug "blur" sliders change). PCFSoft ignores the radius.
    renderer.shadowMap.type = THREE.PCFShadowMap;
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

    // Even light rig, so the model is lit nicely from every side the camera can orbit to:
    // the three directional lights sit 120° apart around the model (azimuth 35° / 155° / 275°,
    // measured as atan2(x, z)), at different heights, with the ambient light and the camera
    // spot on top. Positions = direction only; fitShadowCameras() sets distance + target.
    //
    // Sun 1 (key): azimuth 35°, ~45° high.
    keyLight = new THREE.DirectionalLight(0xffffff, 4);
    keyLight.position.set(3.65, 6.36, 5.21);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(4096, 4096);
    keyLight.shadow.bias = -0.0003;
    keyLight.shadow.normalBias = 0.015;              // was 0.06: lets shadows reach into narrow openings
    keyLight.shadow.radius = 4;                      // edge softness (was 2)
    scene.add(keyLight, keyLight.target);

    // Fill: azimuth 275°, ~35° high; cool and softer than the suns, but strong enough to
    // model the side the suns miss (was a faint 0.3 in dark blue). Casts a soft shadow too.
    fillLight = new THREE.DirectionalLight(0x8fb0e0, 2);
    fillLight.position.set(-7.34, 5.16, 0.64);
    fillLight.castShadow = true;
    fillLight.shadow.mapSize.set(2048, 2048);        // half the key resolution: cheaper, fill shadows are soft anyway
    fillLight.shadow.bias = -0.0003;
    fillLight.shadow.normalBias = 0.015;
    fillLight.shadow.radius = 6;                     // was 3
    scene.add(fillLight, fillLight.target);          // target must be in the scene to take effect

    // Sun 2: azimuth 155°, ~30° high (lower, so its shadows cross the first sun's).
    sun2Light = new THREE.DirectionalLight(0xd6d6d6, 5);
    sun2Light.position.set(3.3, 4.5, -7.06);
    sun2Light.castShadow = true;
    sun2Light.shadow.mapSize.set(4096, 4096);
    sun2Light.shadow.bias = -0.0003;
    sun2Light.shadow.normalBias = 0.015;
    sun2Light.shadow.radius = 4;                     // was 2
    scene.add(sun2Light, sun2Light.target);


tuneShadow(keyLight, 0.05, -0.0008);     // less acne: more bias along the normal
tuneShadow(sun2Light, 0.05, -0.0008);
tuneShadow(fillLight, 0.1, -0.001);       // 2048 map + low angle

    // Keep the canvas matched to the grey stage (not the whole window).
    new ResizeObserver(resize).observe(stageEl);
    resize();
}


const modelCenter = new THREE.Vector3();               // pivot of the camera orbit, see computeModelCenter()

// Makes the GPU do its one-time work now instead of at the first "show everything" step:
// shader compilation, geometry / texture upload and shadow-map allocation only happen for objects
// that are actually rendered. So: show every mesh, switch frustum culling off, render, restore.
async function warmUpScene() {
    const t0 = performance.now();
    const prevVisible = new Map();
    const prevCulled = new Map();

    modelRoot.traverse((n) => {
        prevVisible.set(n, n.visible);
        if (n.isMesh) { prevCulled.set(n, n.frustumCulled); n.frustumCulled = false; }
        if (!n.isPoints) n.visible = true;        // Rhino "Punkte" markers stay hidden
    });

    try {
        if (renderer.compileAsync) await renderer.compileAsync(scene, camera);
        else renderer.compile(scene, camera);
        renderer.render(scene, camera);
        renderer.render(scene, camera);           // second pass: shadow maps are ready for the first real frame
        getHazardBodies();                        // lazy occlusion data, built now instead of on the first marker test
    } catch (err) {
        console.warn('[preload] warm-up failed:', err);
    } finally {
        prevVisible.forEach((v, n) => { n.visible = v; });
        prevCulled.forEach((v, n) => { n.frustumCulled = v; });
    }
    console.log(`[preload] scene warmed up in ${Math.round(performance.now() - t0)} ms`);
}

// Pivot of the camera orbit (world space) = centre of the BUILDING. The huge ground layer (Grundfläche)
// and the safety net are left out: if the ground is not centred under the building they would pull the
// pivot away from it. Also records floorY. Call once after loading (the model never moves afterwards).
function computeModelCenter() {
    modelRoot.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(modelRoot);
    floorY = box.min.y;                                    // lowest point of the whole model, incl. ground

    const building = new THREE.Box3();
    const meshBox = new THREE.Box3();
    modelRoot.traverse((n) => {
        if (!n.isMesh || n.userData.isSafetyNet) return;
        const label = layerInfo.get(n.userData.layerKey)?.label ?? '';
        if (GROUND_LABEL_RE.test(label)) return;
        if (!n.geometry.boundingBox) n.geometry.computeBoundingBox();
        building.union(meshBox.copy(n.geometry.boundingBox).applyMatrix4(n.matrixWorld));
    });
    (building.isEmpty() ? box : building).getCenter(modelCenter);
    console.log('[orbit] pivot', modelCenter.toArray().map((v) => +v.toFixed(2)),
        building.isEmpty() ? '(whole model)' : '(building only)');
}

// ----------------------------------------------------------------------------
// Lights and shadows
// ----------------------------------------------------------------------------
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

function fitShadowCameras() {
    modelRoot.updateMatrixWorld(true);

    // Fit to the building only. The Grundfläche is huge; including it would spread the
    // shadow map so thin that the ground shows stripes and blocky shadows.
    const box = new THREE.Box3();
    const tmpBox = new THREE.Box3();
    modelRoot.traverse((n) => {
        if (!n.isMesh || n.userData.isSafetyNet) return;
        const label = layerInfo.get(n.userData.layerKey)?.label ?? '';
        if (GROUND_LABEL_RE.test(label)) return;       // skip the ground
        box.union(tmpBox.setFromObject(n));
    });
    if (box.isEmpty()) box.setFromObject(modelRoot);       // fallback: no layers found
    const c = box.getCenter(new THREE.Vector3());
    const R = box.getSize(new THREE.Vector3()).length() / 2;   // sphere around the building: covers every camera orbit angle
    console.log(`[shadow] R=${R.toFixed(2)}  texel=${((2 * R) / 4096).toFixed(4)}`);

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

        // normalBias tied to the texel size (2 texels) instead of a hard-coded number
        light.shadow.normalBias = 2 * ((2 * R) / light.shadow.mapSize.width);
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
        if (info.label && GROUND_LABEL_RE.test(info.label)) {
            node.material = Array.isArray(node.material)
                ? node.material.map((m) => { const c = m.clone(); c.color.set(envColors.ground); return c; })
                : (() => { const c = node.material.clone(); c.color.set(envColors.ground); return c; })();
            groundMeshes.add(node);          // so the debug colour picker can recolour it later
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
    applyDebugHidden();          // objects hidden in the debug panel stay hidden on top of everything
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
    // also restore meshes that were tinted through a debug colour-group assignment
    assignTinted.forEach((n) => setMeshTransparency(n, null));
    assignTinted.clear();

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
            // a body assigned to another group in the debug panel is handled below
            if (isGf && assignedMeshes.has(n)) return;
            setMeshTint(n, gfColors[key] ?? hex);
        });
    });

    // Debug colour-group assignments: an assigned body takes the colour of its group
    // in every step whose tint contains that group.
    assignedMeshes.forEach((group, mesh) => {
        const hex = spec[group];
        if (hex === undefined) return;
        setMeshTint(mesh, gfColors[group] ?? hex);
        assignTinted.add(mesh);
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
// menu (subButtons) -> /mirror/bim-fall-check/.  Gefahren: active main button 'gefahr' -> /clickdummy2.
function updateClickDummyButton(step) {
    if (!clickDummyBtnEl) return;
    let url = null;
    if (step.active === 'gefahr') url = '/clickdummy2';
    else if (step.active === 'absturz' || (step.subButtons ?? []).length) url = '/mirror/bim-fall-check/';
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
// Parts that never block a marker's line of sight: the Sicherungsmaßnahmen.
const OCCLUDER_NEVER_PARTS = new Set(['sicher']);
// Parts skipped as occluders, EXCEPT for their blue Absturz bodies (see isHazardMesh):
// those do block, apart from the body a marker sits on (see ownBodyMeshes).
const OCCLUDER_SKIP_PARTS = new Set(['dach', 'wand', 'boden', 'konstr']);
// Blue Absturz bodies = meshes on the layers "Absturzkante an …" / "Absturz in Konstruktion".
const HAZARD_LABEL_RE = /^absturz/i;
// How far (fraction of the body's size) a marker may sit outside its own body's bounding box
// and still count as sitting on it.
const OWN_BODY_TOL_FRAC = 0.03;

const occRaycaster = new THREE.Raycaster();
const _occOrigin = new THREE.Vector3();
const _occDir = new THREE.Vector3();
let lastOcclusionTime = 0;

function isVisibleInHierarchy(node) {
    for (let n = node; n; n = n.parent) if (!n.visible) return false;
    return true;
}

function inParts(node, parts) {
    for (let n = node; n; n = n.parent) {
        const groups = nodeGroups.get(n);
        if (groups) for (const g of groups) if (parts.has(g)) return true;
    }
    return false;
}

function isHazardMesh(node) {
    const label = layerInfo.get(node.userData.layerKey)?.label;
    return !!label && HAZARD_LABEL_RE.test(label.trim());
}

// Hazard bodies with their bounding boxes in modelRoot space (the space of the marker
// positions). Built lazily, reset by indexBodies().
function getHazardBodies() {
    if (hazardBodies) return hazardBodies;

    modelRoot.updateMatrixWorld(true);
    const inv = modelRoot.matrixWorld.clone().invert();
    const toRoot = new THREE.Matrix4();
    const tmp = new THREE.Box3();
    const size = new THREE.Vector3();
    const minTol = OCCLUSION_EPS / (modelRoot.getWorldScale(new THREE.Vector3()).x || 1);

    hazardBodies = [];
    bodyMeshes.forEach((meshes) => {
        const box = new THREE.Box3();
        const own = new Set();
        meshes.forEach((m) => {
            if (!m.geometry || !isHazardMesh(m)) return;
            if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
            tmp.copy(m.geometry.boundingBox).applyMatrix4(toRoot.multiplyMatrices(inv, m.matrixWorld));
            box.union(tmp);
            own.add(m);
        });
        if (own.size === 0) return;

        box.getSize(size);
        const tol = Math.max(minTol, Math.max(size.x, size.y, size.z) * OWN_BODY_TOL_FRAC);
        hazardBodies.push({box: box.expandByScalar(tol), meshes: own});
    });
    console.log(`[occlusion] ${hazardBodies.length} blue Absturz bodies block marker line of sight`);
    return hazardBodies;
}

// The hazard body (all its meshes) a marker sits on / inside: it must not hide its own marker.
// null = the marker is not on any hazard body.
function ownBodyMeshes(item) {
    const bodies = getHazardBodies();
    if (item.ownSrc === bodies) return item.ownMeshes;

    let own = null;
    bodies.forEach((b) => {
        if (!b.box.containsPoint(item.local)) return;
        if (!own) own = new Set();
        b.meshes.forEach((m) => own.add(m));
    });
    item.ownSrc = bodies;
    item.ownMeshes = own;
    return own;
}

// Solid, visible meshes that can hide a marker.
function rebuildOccluders() {
    occluders = [];
    modelRoot.traverse((n) => {
        if (!n.isMesh || n === clickMarker) return;
        if (!isVisibleInHierarchy(n)) return;
        if (n.userData.isSafetyNet) return;
        if (inParts(n, OCCLUDER_NEVER_PARTS)) return;                 // Sicherungsmaßnahmen: never
        if (inParts(n, OCCLUDER_SKIP_PARTS) && !isHazardMesh(n)) return;   // …, but blue Absturz bodies block

        occluders.push(n);
    });
    occludersDirty = false;
}

// own = meshes of the body the marker sits on (ignored); see ownBodyMeshes().
function isOccluded(worldPos, own = null) {
    _occDir.copy(worldPos).sub(_occOrigin);
    const dist = _occDir.length();
    if (dist <= OCCLUSION_EPS) return false;
    _occDir.divideScalar(dist);

    occRaycaster.set(_occOrigin, _occDir);
    occRaycaster.near = 0;
    occRaycaster.far = dist - OCCLUSION_EPS;
    const hits = occRaycaster.intersectObjects(occluders, false);
    return own ? hits.some((h) => !own.has(h.object)) : hits.length > 0;
}

function updateHotspots() {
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
            const o = isOccluded(_hw, ownBodyMeshes(item));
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
}

// Overlay -------------------------------------------------------------------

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

// Info box (left) -------------------------------------------------------------
// 3 × { title, image } shown on the left of the 3D view.
function initInfoBox() {
    if (getComputedStyle(stageEl).position === 'static') stageEl.style.position = 'relative';
    infoBoxEl = document.createElement('aside');
    infoBoxEl.id = 'info-box';
    // calc(...  * var(--ui-scale)) so the popup width (and, via the % image rule in
    // style.css, its image size) follows the debug-panel "UI Scale" slider live, with no
    // need to re-set this whenever the slider changes.
    infoBoxEl.style.width = `calc(${CONFIG.infoBox?.width ?? 360}px * var(--ui-scale))`;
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
        // Popup colour: a bit darker than the building colour (or the custom colour from the debug panel)
        const base = gfPopupColor(def.part);

        // Top headline: popup colour, Source Sans 3 Black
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

        const swatchBase = gfPopupColors[def.part] ?? gfBuildingColor(def.part);

        def.items.forEach((text, i) => {
            const row = document.createElement('div');
            row.className = 'gf-row' + (i % 2 ? ' alt' : '');
            const swatch = document.createElement('span');
            swatch.className = 'gf-swatch';
            // Swatches keep their original tint (lightened building colour); they only follow
            // the header if a custom popup colour was picked in the debug panel.
            swatch.style.background = lightenHex(swatchBase, i % 2 ? 0.55 : 0.35);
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
    infoBoxDef = def;
}

function closeInfoBox() {
    if (!infoBoxEl) return;
    infoBoxEl.classList.remove('open');
    infoBoxOpen = false;
    infoBoxDef = null;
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

        </div>
    `;

    // Scoped to the stage (the 3D-view container), not the whole page, so it sits centered
    // over the content and doesn't cover the surrounding kiosk chrome (bar, logo, etc.).
    stageEl.appendChild(websiteOverlayEl);

    document
        .getElementById('website-overlay-close')
        .addEventListener('click', closeWebsiteOverlay);

    websiteOverlayEl.addEventListener('click', (e) => {
        if (e.target === websiteOverlayEl) {
            closeWebsiteOverlay();
        }
    });

}

// One iframe per page, created once and kept loaded: opening the overlay then only shows it.
function getWebsiteFrame(url) {
    let f = websiteFrames.get(url);
    if (f) return f;

    f = document.createElement('iframe');
    f.className = 'website-frame';
    f.loadedPromise = new Promise((resolve) => {
        f.addEventListener('load', () => {
            // Input inside the iframe doesn't bubble to this page: forward it to the idle timer.
            try {
                ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'].forEach((ev) =>
                    f.contentWindow.addEventListener(ev, markActivity, {passive: true}));
            } catch (e) { /* cross-origin page: not possible, the timer runs as normal */ }
            resolve();
        }, {once: true});
    });
    websiteOverlayEl.querySelector('.website-overlay-content').appendChild(f);
    f.setAttribute('src', url);
    websiteFrames.set(url, f);
    return f;
}

// Loads every page the overlay can show while the loading screen is up (max. `timeoutMs`, so an
// unreachable page can never block the start). The overlay is laid out but invisible meanwhile,
// so pages that measure their size on load get the real one.
async function preloadWebsites(urls = [WEBSITE_URL, '/mirror/bim-fall-check/', '/clickdummy2'], timeoutMs = 8000) {
    const t0 = performance.now();
    websiteOverlayEl.classList.add('preloading');
    const frames = urls.map(getWebsiteFrame);
    await Promise.race([
        Promise.all(frames.map((f) => f.loadedPromise)),
        new Promise((r) => setTimeout(r, timeoutMs)),
    ]);
    websiteOverlayEl.classList.remove('preloading');
    console.log(`[preload] ${urls.length} pages in ${Math.round(performance.now() - t0)} ms`);
}

function openWebsiteOverlay(url = WEBSITE_URL) {

    closeInfoBox();

    websiteFrameEl = getWebsiteFrame(url);       // already loaded by preloadWebsites() (created now otherwise)
    websiteFrames.forEach((f) => f.classList.toggle('active', f === websiteFrameEl));

    websiteOverlayEl.style.display = 'flex';
}


function closeWebsiteOverlay() {
    if (!websiteOverlayEl) return;
    websiteOverlayEl.style.display = 'none';
}


// Serial-connection warning (top right of the stage) ------------------------
// Polls Python's /api/state and shows a small badge whenever debug_state.serial_connected
// is false (sensor not plugged in / port not found) — or whenever the poll itself fails,
// since a kiosk with no answer at all is just as "no sensor" from the user's point of view.
function initSerialWarning() {
    serialWarningEl = document.createElement('div');
    serialWarningEl.id = 'serial-warning';
    serialWarningEl.textContent = 'Keine Sensorverbindung';
    stageEl.appendChild(serialWarningEl);
}

function setSerialWarning(visible) {
    serialWarningEl?.classList.toggle('visible', visible);
}

async function pollSerialStatus() {
    try {
        const res = await fetch('/api/state');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const state = await res.json();
        setSerialWarning(!state.serial_connected);
    } catch (e) {
        setSerialWarning(true);     // no answer from the server: treat as disconnected
    }
}

function startSerialStatusPolling() {
    pollSerialStatus();                               // first check right away, don't wait a full interval
    setInterval(pollSerialStatus, SERIAL_POLL_MS);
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
    initSerialWarning();

    window.addEventListener('keydown', (e) => {
        if (!flow) return;

        // Typing / pasting in a text field (e.g. the settings import box): no shortcuts at all,
        // otherwise arrow keys, D, F, C, V … would navigate, toggle panels or orbit the camera.
        const tgt = e.target;
        if (tgt instanceof HTMLElement &&
            (tgt.isContentEditable || tgt.tagName === 'TEXTAREA' ||
             (tgt.tagName === 'INPUT' && /^(text|number|search)$/.test(tgt.type)))) return;

        // Simulated input, checked by the key's label (e.key) so it is the same on QWERTY and QWERTZ.
        // Takes priority over the debug fly-keys below.
        //   C / V : manual camera orbit around the model (left / right). Shift+C logs the camera pose.
        const simKey = e.key?.toLowerCase();
        const isCamKey = (simKey === 'c' || simKey === 'v') && !e.shiftKey;
        if (isCamKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
            simulateCameraOrbit(simKey === 'v' ? 1 : -1);
            e.preventDefault();
            return;
        }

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
            case 'KeyC':       logCameraPose(); break;      // Shift+C (plain C orbits the camera)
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

// Sets the --ui-scale CSS custom property (see style.css) that scales the 2D chrome:
// header/footer + logos, the top-right step menu, the bottom-bar buttons/icons/spacing,
// the hotspot danger/info icons, the info-box popup width, and every font size in them.
function applyUiScale(v) {
    uiScale = THREE.MathUtils.clamp(Number(v) || 1, 0.5, 2);
    document.documentElement.style.setProperty('--ui-scale', String(uiScale));
}

// ---- Persistence ---------------------------------------------------------

function getState() {
    return {
        camera: {
            // saved without the live turntable orbit (that comes from the Python angle, not from the pose)
            azimuth: THREE.MathUtils.euclideanModulo(debugCam.azimuth - turnApplied + 180, 360) - 180,
            elevation: debugCam.elevation,
            distance: debugCam.distance,
            // (no orbit applied → plain copy: getState() also runs before modelCenter exists, at start-up)
            target: (turnApplied ? orbitPoint(controls.target.clone(), -turnApplied) : controls.target).toArray(),
        },
        move: {
            speed: debugMove.speed,
        },
        encoderOffset: encoderOffsetDeg,
        lightsRev: 2,                // even light rig defaults: older saved states keep the new light positions / intensities
        camOrbit: camOrbitDeg,       // the saved camera pose already includes this orbit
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
            sun2Radius:    sun2Light.shadow.radius,
            rev: 2,        // softer-shadow defaults: older saved states (no rev) keep the new type + radii
        },
        gf: {...gfColors},
        gfPopup: {...gfPopupColors},
        colorAssign: {...colorAssign},
        shadowCast: {key: keyLight.castShadow, fill: fillLight.castShadow, sun2: sun2Light.castShadow},
        locks: {...lightLocks},
        env: {...envColors},
        uiScale,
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
        turnApplied = 0;                     // the saved pose has no turntable orbit; animate() eases it back in
    }
    // the restored camera pose already contains the orbit: only remember its angle (no rotating again)
    if (typeof state.camOrbit === 'number') camOrbitDeg = camOrbitTargetDeg = state.camOrbit;
    if (state.move && typeof state.move.speed === 'number') {
        debugMove.speed = state.move.speed;
    }
    if (typeof state.encoderOffset === 'number') {
        encoderOffsetDeg = state.encoderOffset;
        applyTurntableTargets();
    }
    // Light positions / intensities: states saved before the even light rig (no lightsRev) are ignored
    // so the new rig shows up; they get replaced the next time something is saved. Colours still apply.
    const lightsCurrent = state.lightsRev === 2;
    if (state.key) {
        if (lightsCurrent && typeof state.key.intensity === 'number') keyLight.intensity = state.key.intensity;
        if (lightsCurrent && Array.isArray(state.key.position)) keyLight.position.fromArray(state.key.position);
        if (state.key.color) keyLight.color.set(state.key.color);
    }
    if (state.fill) {
        if (lightsCurrent && typeof state.fill.intensity === 'number') fillLight.intensity = state.fill.intensity;
        if (lightsCurrent && Array.isArray(state.fill.position)) fillLight.position.fromArray(state.fill.position);
        if (state.fill.color) fillLight.color.set(state.fill.color);
    }
    if (state.sun2) {
        if (lightsCurrent && typeof state.sun2.intensity === 'number') sun2Light.intensity = state.sun2.intensity;
        if (lightsCurrent && Array.isArray(state.sun2.position)) sun2Light.position.fromArray(state.sun2.position);
        if (state.sun2.color) sun2Light.color.set(state.sun2.color);
    }
    if (state.shadows) {
        if (typeof state.shadows.keyIntensity  === 'number') applyShadowIntensity(keyLight,  state.shadows.keyIntensity);
        if (typeof state.shadows.fillIntensity === 'number') applyShadowIntensity(fillLight, state.shadows.fillIntensity);
        // Type + radii: states saved before the softer-shadow change (no rev) would bring back
        // PCF Soft with the old radii, so they are ignored; the new defaults stay until you save again.
        if (state.shadows.rev === 2) {
            if (state.shadows.type) applyShadowType(state.shadows.type);
            if (typeof state.shadows.keyRadius  === 'number') keyLight.shadow.radius  = state.shadows.keyRadius;
            if (typeof state.shadows.fillRadius === 'number') fillLight.shadow.radius = state.shadows.fillRadius;
            if (typeof state.shadows.sun2Radius === 'number') sun2Light.shadow.radius = state.shadows.sun2Radius;
        }
    }
    if (state.gf) {
        Object.keys(gfColors).forEach((k) => delete gfColors[k]);
        Object.assign(gfColors, state.gf);
        reapplyTint();
    }
    if (state.gfPopup) {
        Object.keys(gfPopupColors).forEach((k) => delete gfPopupColors[k]);
        Object.assign(gfPopupColors, state.gfPopup);
    }
    if (state.colorAssign) {
        Object.keys(colorAssign).forEach((k) => delete colorAssign[k]);
        Object.assign(colorAssign, state.colorAssign);
        rebuildAssignedMeshes();
        reapplyTint();
    }
    if (state.shadowCast) {
        if (typeof state.shadowCast.key  === 'boolean') keyLight.castShadow  = state.shadowCast.key;
        if (typeof state.shadowCast.fill === 'boolean') fillLight.castShadow = state.shadowCast.fill;
        if (typeof state.shadowCast.sun2 === 'boolean') sun2Light.castShadow = state.shadowCast.sun2;
    }
    if (state.locks) Object.assign(lightLocks, state.locks);
    if (state.env) {
        Object.assign(envColors, state.env);
        applyEnvColors();
    }
    if (typeof state.uiScale === 'number') applyUiScale(state.uiScale);
    refreshDebugRows();
    refreshOpenInfoBox();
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

// ---- Export / import of all debug settings as one string -------------------------
// "BGBAU1:" + base64 of the UTF-8 JSON of getState(): one line you can paste into a chat,
// a file or another browser / machine. Plain JSON is accepted on import as well.
const SETTINGS_PREFIX = 'BGBAU1:';

function exportSettingsString() {
    const bytes = new TextEncoder().encode(JSON.stringify(getState()));
    let bin = '';
    bytes.forEach((b) => { bin += String.fromCharCode(b); });
    return SETTINGS_PREFIX + btoa(bin);
}

// Returns the state object, or throws an Error with a readable message.
function parseSettingsString(text) {
    const s = String(text ?? '').trim();
    if (!s) throw new Error('nothing to import – paste a settings string first');

    let json;
    if (s.startsWith(SETTINGS_PREFIX)) {
        try {
            const bin = atob(s.slice(SETTINGS_PREFIX.length).replace(/\s+/g, ''));
            json = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
        } catch (e) {
            throw new Error('the string is damaged (not valid base64)');
        }
    } else if (s.startsWith('{')) {
        json = s;                            // plain JSON, e.g. from localStorage
    } else {
        throw new Error(`not a settings string (should start with "${SETTINGS_PREFIX}")`);
    }

    let state;
    try { state = JSON.parse(json); } catch (e) { throw new Error('the string is damaged (not valid JSON)'); }

    const known = new Set(Object.values(RESET_GROUPS).flatMap((g) => g.keys));
    if (!state || typeof state !== 'object' || !Object.keys(state).some((k) => known.has(k))) {
        throw new Error('no known settings found in the string');
    }
    return state;
}

async function copyTextToClipboard(text, fallbackEl) {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* e.g. plain http */ }
    try { fallbackEl.focus(); fallbackEl.select(); return document.execCommand('copy'); } catch (e) { return false; }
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

// Debug arrow size, all as fractions of the light→target distance:
// length of the shaft, cone length, cone width, radius of the dot marking the light.
const LIGHT_VIZ = {length: 0.3, headLength: 0.025, headWidth: 0.006, dot: 0.007};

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
        arrow.setLength(len * LIGHT_VIZ.length, len * LIGHT_VIZ.headLength, len * LIGHT_VIZ.headWidth);
        arrow.setColor(light.color);                    // follows the colour picker

        dot.material.color.copy(light.color);
        dot.position.copy(light.position);
        dot.scale.setScalar(len * LIGHT_VIZ.dot);
    });
}

// ---- Debug: randomise lights -------------------------------------------------
// Randomises position + intensity of every light that is not locked. Colour is never touched.
// Position: random direction, the distance to the target stays as fitted (the shadow
// frustum was fitted for it). Intensity: a random factor of the default intensity.
const RANDOM_ELEVATION_DEG = [20, 80];       // sun height; very low angles give shadow acne
const RANDOM_INTENSITY_FACTOR = [0.5, 1.5];  // × default intensity

function debugLights() {
    return [['key', keyLight], ['fill', fillLight], ['sun2', sun2Light]];
}

function randomiseLights() {
    // remember the current state so "Undo" can restore it
    lightsBeforeRandomise = {};
    debugLights().forEach(([name, light]) => {
        lightsBeforeRandomise[name] = {intensity: light.intensity, position: light.position.toArray()};
    });

    const rand = THREE.MathUtils.randFloat;
    debugLights().forEach(([name, light]) => {
        if (lightLocks[name]) return;

        const t = light.target.position;
        const dist = light.position.distanceTo(t);
        const az = Math.random() * Math.PI * 2;
        const el = THREE.MathUtils.degToRad(rand(...RANDOM_ELEVATION_DEG));
        light.position.set(
            t.x + dist * Math.cos(el) * Math.sin(az),
            t.y + dist * Math.sin(el),
            t.z + dist * Math.cos(el) * Math.cos(az),
        );

        const base = DEFAULTS?.[name]?.intensity ?? light.intensity;
        light.intensity = THREE.MathUtils.clamp(base * rand(...RANDOM_INTENSITY_FACTOR), 0, 10);
    });

    refreshDebugRows();
    scheduleSave();
}

function undoRandomiseLights() {
    if (!lightsBeforeRandomise) return;
    debugLights().forEach(([name, light]) => {
        const s = lightsBeforeRandomise[name];
        if (!s) return;
        light.intensity = s.intensity;
        light.position.fromArray(s.position);
    });
    lightsBeforeRandomise = null;
    refreshDebugRows();
    scheduleSave();
}

// ---- Debug: sky + ground colours -------------------------------------------------
// Sky = scene background and fog (so the far ground fades into the same colour).
function applySkyColor() {
    if (!scene) return;
    scene.background?.set(envColors.sky);
    scene.fog?.color.set(envColors.sky);
}

function applyGroundColor() {
    groundMeshes.forEach((node) => {
        const mats = [
            ...(Array.isArray(node.material) ? node.material : [node.material]),
            ...(origMaterials.get(node) ?? []),
        ];
        mats.forEach((m) => { if (m?.color) m.color.set(envColors.ground); });
    });
}

function applyEnvColors() {
    applySkyColor();
    applyGroundColor();
}

// ---- Debug: colour group assignment ---------------------------------------------
// Click a body in debug mode (D), then choose one of the Gefahrstoffe colour groups for it.
// The body takes that group's colour in every step whose tint contains the group.
// The assignment is saved with the other debug values (colorAssign).

// Body = nearest ancestor-or-self carrying Rhino attributes (below the loaded root);
// models without attributes (glTF) fall back to the mesh itself.
function colorBodyOf(mesh) {
    for (let n = mesh; n && n.parent && n.parent !== modelRoot; n = n.parent) {
        if (n.userData?.attributes) return n;
    }
    return mesh;
}

// Stable key across reloads: Rhino object id, else the child-index path inside the model file.
function colorBodyKey(body) {
    const modelId = body.userData?.modelId ?? '';
    const id = body.userData?.attributes?.id;
    if (id) return `${modelId}:${id}`;
    const path = [];
    for (let n = body; n && n.parent && n.parent !== modelRoot; n = n.parent) {
        path.push(n.parent.children.indexOf(n));
    }
    return `${modelId}:path:${path.reverse().join('/')}`;
}

function indexBodies() {
    bodyMeshes.clear();
    hazardBodies = null;                     // occlusion: rebuild the hazard body boxes
    modelRoot.traverse((n) => {
        if (!n.isMesh || !n.userData.modelId || n === clickMarker) return;
        const key = colorBodyKey(colorBodyOf(n));
        if (!bodyMeshes.has(key)) bodyMeshes.set(key, new Set());
        bodyMeshes.get(key).add(n);
    });
    rebuildAssignedMeshes();
}

function rebuildAssignedMeshes() {
    assignedMeshes.clear();
    Object.entries(colorAssign).forEach(([key, group]) => {
        bodyMeshes.get(key)?.forEach((m) => assignedMeshes.set(m, group));
    });
}

function assignPickedBody(group) {
    if (!pickedBodyKey) return;
    if (group) colorAssign[pickedBodyKey] = group; else delete colorAssign[pickedBodyKey];
    rebuildAssignedMeshes();
    reapplyTint();                           // restores authored materials, then tints again
    updatePickedInfo();
}

function setPickedBody(mesh) {
    pickedMesh = mesh;
    pickedBodyKey = colorBodyKey(colorBodyOf(mesh));
    updatePickedInfo();
    refreshDebugRows();                      // syncs the group dropdown
}

function updatePickedInfo() {
    if (!pickedInfoEl) return;
    if (!pickedBodyKey || !pickedMesh) {
        pickedInfoEl.textContent = 'Click an object (debug mode) to pick it.';
        return;
    }
    const mesh = pickedMesh;
    const body = colorBodyOf(mesh);
    const lines = [];
    if (body) {
        lines.push(`picked: ${ownName(body) || body.userData?.attributes?.name || '(unnamed)'}`);
        lines.push(`layer: ${layerInfo.get(mesh.userData.layerKey)?.label ?? '(none)'}`);
    }
    lines.push(`meshes: ${bodyMeshes.get(pickedBodyKey)?.size ?? '?'}`);
    lines.push(`group: ${colorAssign[pickedBodyKey] ?? '(none)'}`);
    lines.push(`key: ${pickedBodyKey}`);
    pickedInfoEl.textContent = lines.join('\n');
}

// ---- Debug: temporarily hide objects -------------------------------------------
// Hides the picked body (all its meshes) so markers can be placed inside the model.
// Hidden = not rendered, no shadow cast, no hotspot occlusion (visible=false) and ignored by
// the debug click rays (see the debugHidden filter). Survives step / layer changes.
// Temporary: not saved, a reload brings everything back.
function applyDebugHidden() {
    debugHidden.forEach((m) => { m.visible = false; });
}

function updateHiddenInfo() {
    if (!hiddenInfoEl) return;
    hiddenInfoEl.textContent = debugHidden.size
        ? `hidden meshes: ${debugHidden.size}`
        : 'nothing hidden';
}

function hidePickedBody() {
    if (!pickedBodyKey) return;
    const meshes = bodyMeshes.get(pickedBodyKey);
    if (meshes && meshes.size) meshes.forEach((m) => debugHidden.add(m));
    else if (pickedMesh) debugHidden.add(pickedMesh);

    applyDebugHidden();
    occludersDirty = true;                   // hotspot occlusion must forget these meshes
    hideClickMarker();
    updateHiddenInfo();
}

function showAllHidden() {
    if (debugHidden.size === 0) return;
    const prev = [...debugHidden];
    debugHidden.clear();
    prev.forEach((m) => { m.visible = true; });   // meshes outside the step / layer logic need this
    if (currentStep) applyVisibility(currentStep);    // then re-apply what step and layers say
    applyLayerFilter();
    occludersDirty = true;
    updateHiddenInfo();
}

function logColorAssignments() {
    const text = 'const COLOR_ASSIGN = ' + JSON.stringify(colorAssign, null, 4) + ';';
    console.log(text);
    navigator.clipboard?.writeText(text).catch(() => {});
}

// ---- Panel construction --------------------------------------------------

function checkboxRow(label, getValue, onChange) {
    const row = document.createElement('label');
    row.style.cssText = 'display:flex; align-items:center; gap:6px; margin:4px 0; cursor:pointer;';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = getValue();
    cb.addEventListener('change', () => onChange(cb.checked));
    debugChecks.push({cb, getValue});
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

    // ---- Display (2D UI chrome) ----
    debugPanel.appendChild(section('Display'));
    debugPanel.appendChild(slider('UI Scale', 0.5, 2, 0.05,
        () => uiScale,
        (v) => applyUiScale(v)));
    debugPanel.appendChild(hint('Scales header/footer + logos, top-right menu, bottom-bar buttons/icons/spacing, hotspot icons, popup width + image size, and their fonts. (saved)'));
    debugPanel.appendChild(buttonRow([
        {label: 'Reset UI Scale', onClick: () => { applyUiScale(1); refreshDebugRows(); scheduleSave(); }},
    ]));

    // ---- Encoder zero calibration (Python-side, affects the raw sensor reading itself) ----
    debugPanel.appendChild(calibrateZeroButton());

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

    // ---- Turntable (Python /stream angle) ----
    debugPanel.appendChild(section('Turntable (Python angle)'));
    debugPanel.appendChild(slider('Offset °', -180, 180, 0.5,
        () => encoderOffsetDeg, (v) => { encoderOffsetDeg = v; applyTurntableTargets(); }));
    debugPanel.appendChild(hint('Angle = Python value + offset. It orbits the camera around the model (eased); the model never turns. (saved)'));

    // ---- Camera orbit around the model (keys C / V) ----
    debugPanel.appendChild(section('Camera orbit (keys C / V)'));
    debugPanel.appendChild(slider('Orbit °', -180, 180, 0.5,
        () => camOrbitTargetDeg, (v) => { setCameraOrbit(v); }));
    debugPanel.appendChild(slider('Step °', 1, 45, 1,
        () => camOrbitStep, (v) => { camOrbitStep = v; }));
    debugPanel.appendChild(hint('Camera swings around the model centre. Saved with the camera.'));
    debugPanel.appendChild(buttonRow([
        {label: '◀ C  left', onClick: () => simulateCameraOrbit(-1)},
        {label: 'V  right ▶', onClick: () => simulateCameraOrbit(1)},
        {label: 'Reset orbit', onClick: () => { setCameraOrbit(0); refreshDebugRows(); scheduleSave(); }},
    ]));

    // ---- Randomise lights (position + intensity, never colour) ----
    debugPanel.appendChild(section('Randomise lights'));
    [['key', 'Lock key light'], ['fill', 'Lock fill light'], ['sun2', 'Lock sun 2']].forEach(([name, label]) => {
        debugPanel.appendChild(checkboxRow(
            label,
            () => lightLocks[name],
            (on) => { lightLocks[name] = on; scheduleSave(); }));
    });
    debugPanel.appendChild(hint('Randomises position + intensity of unlocked lights, never the colour.'));
    debugPanel.appendChild(buttonRow([
        {label: 'Randomise', onClick: randomiseLights},
        {label: 'Undo', onClick: undoRandomiseLights},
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
    [[keyLight, 'Key light casts shadow'], [fillLight, 'Fill light casts shadow'], [sun2Light, 'Sun 2 casts shadow']]
        .forEach(([light, label]) => {
            debugPanel.appendChild(checkboxRow(
                label,
                () => light.castShadow,
                (on) => {
                    light.castShadow = on;
                    light.shadow.needsUpdate = true;       // redraw its shadow map when switched back on
                    scheduleSave();
                }));
        });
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

    // ---- Environment colours (saved with the other debug values) ----
    debugPanel.appendChild(section('Environment'));
    debugPanel.appendChild(colorRow('Sky',
        () => envColors.sky,
        (hex) => { envColors.sky = hex; applySkyColor(); }));
    debugPanel.appendChild(colorRow('Ground',
        () => envColors.ground,
        (hex) => { envColors.ground = hex; applyGroundColor(); }));

    // ---- Gefahrstoffe colours ----
    debugPanel.appendChild(section('Gefahrstoffe colours'));
    Object.keys(GF_DEFAULTS).forEach((key) => {
        debugPanel.appendChild(colorRow(
            key.replace('gf_', ''),
            () => gfBuildingColor(key),
            (hex) => {
                gfColors[key] = hex;
                reapplyTint();
                refreshDebugRows();          // the default popup colour follows the building colour
                refreshOpenInfoBox();
            }));
    });

    // ---- Gefahrstoffe popup colours (default: building colour, a bit darker) ----
    debugPanel.appendChild(section('Gefahrstoffe popup colours'));
    debugPanel.appendChild(hint(`Default: building colour darkened by ${Math.round(GF_POPUP_DARKEN * 100)} %`));
    Object.keys(GF_DEFAULTS).forEach((key) => {
        debugPanel.appendChild(colorRow(
            key.replace('gf_', ''),
            () => gfPopupColor(key),
            (hex) => { gfPopupColors[key] = hex; refreshOpenInfoBox(); }));
    });
    debugPanel.appendChild(buttonRow([
        {label: 'Log GF colours', onClick: logGfColors},
        {label: 'Reset popup colours', onClick: () => {
            Object.keys(gfPopupColors).forEach((k) => delete gfPopupColors[k]);
            refreshDebugRows();
            refreshOpenInfoBox();
            scheduleSave();
        }},
    ]));

    // ---- Colour group assignment (click an object in debug mode, then pick its group) ----
    debugPanel.appendChild(section('Colour group of clicked object'));
    pickedInfoEl = document.createElement('div');
    pickedInfoEl.style.cssText = 'margin: 4px 0; color: #ccc; font-size: 10px; white-space: pre-wrap; word-break: break-all;';
    pickedInfoEl.textContent = 'Click an object (debug mode) to pick it.';
    debugPanel.appendChild(pickedInfoEl);
    debugPanel.appendChild(selectRow(
        'Group',
        ['(none)', ...Object.keys(GF_DEFAULTS).map((k) => k.replace('gf_', ''))],
        () => (pickedBodyKey && colorAssign[pickedBodyKey]?.replace('gf_', '')) || '(none)',
        (name) => assignPickedBody(name === '(none)' ? null : `gf_${name}`)));
    debugPanel.appendChild(hint('Takes effect in steps whose tint contains that group.'));
    debugPanel.appendChild(buttonRow([
        {label: 'Clear all', onClick: () => {
            Object.keys(colorAssign).forEach((k) => delete colorAssign[k]);
            rebuildAssignedMeshes();
            reapplyTint();
            updatePickedInfo();
            refreshDebugRows();
            scheduleSave();
        }},
        {label: 'Log assignments', onClick: logColorAssignments},
    ]));

    // ---- Temporarily hide objects (pick one first, see above) ----
    debugPanel.appendChild(section('Hide objects (temporary)'));
    hiddenInfoEl = document.createElement('div');
    hiddenInfoEl.style.cssText = 'margin: 4px 0; color: #ccc; font-size: 10px;';
    hiddenInfoEl.textContent = 'nothing hidden';
    debugPanel.appendChild(hiddenInfoEl);
    debugPanel.appendChild(hint('Hides the clicked object: no collision, no shadow. A reload restores everything.'));
    debugPanel.appendChild(buttonRow([
        {label: 'Hide picked object', onClick: hidePickedBody},
        {label: 'Show all', onClick: showAllHidden},
    ]));

    // ---- Rhino layers (filled by renderLayerPanel() after the models load) ----
    layerSectionEl = document.createElement('div');
    debugPanel.appendChild(layerSectionEl);

    // ---- Export / import all settings as one string ----
    debugPanel.appendChild(section('Settings string (export / import)'));
    const settingsBox = document.createElement('textarea');
    settingsBox.rows = 4;
    settingsBox.spellcheck = false;
    settingsBox.placeholder = 'Export fills this box; paste a settings string here and press Import.';
    settingsBox.style.cssText =
        'width: 100%; box-sizing: border-box; margin: 4px 0; background: #222; color: #eee; ' +
        'border: 1px solid #555; border-radius: 3px; padding: 4px; font: 10px/1.3 ui-monospace, monospace; ' +
        'resize: vertical; user-select: text; -webkit-user-select: text;';   // body has user-select: none
    debugPanel.appendChild(settingsBox);

    const settingsStatus = document.createElement('div');
    settingsStatus.style.cssText = 'margin: 2px 0; font-size: 10px; color: #888; min-height: 12px;';
    const setSettingsStatus = (msg, ok = true) => {
        settingsStatus.textContent = msg;
        settingsStatus.style.color = ok ? '#7c7' : '#e66';
    };

    debugPanel.appendChild(buttonRow([
        {label: 'Export (copy)', onClick: async () => {
            settingsBox.value = exportSettingsString();
            const copied = await copyTextToClipboard(settingsBox.value, settingsBox);
            setSettingsStatus(copied
                ? `exported ${settingsBox.value.length} characters, copied to the clipboard`
                : `exported ${settingsBox.value.length} characters – copy it from the box`);
        }},
        {label: 'Import', onClick: () => {
            try {
                applyState(parseSettingsString(settingsBox.value));
                saveState();                 // keep it after a reload
                setSettingsStatus('imported and saved');
            } catch (err) {
                setSettingsStatus(err.message, false);
            }
        }},
    ]));
    debugPanel.appendChild(settingsStatus);
    debugPanel.appendChild(hint('Import replaces the groups contained in the string; the rest stays as it is.'));

    // ---- Reset: tick the groups that "Reset selected" should restore to their defaults ----
    debugPanel.appendChild(section('Reset: what to restore'));
    Object.entries(RESET_GROUPS).forEach(([id, g]) => {
        debugPanel.appendChild(checkboxRow(g.label, () => resetSel[id], (on) => { resetSel[id] = on; }));
    });

    // ---- Actions ----
    debugPanel.appendChild(buttonRow([
        {label: 'Log values', onClick: logDebugValues},
        {label: 'Reset selected', onClick: resetDebugState},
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

// Large button: tells Python to set its angle_offset so the encoder's CURRENT
// physical position reads as 0° (POST /api/settings {calibrate_zero: true}).
// This is the hardware/serial zero point, separate from the client-side
// "Offset °" slider below (which only nudges the already-received value).
function calibrateZeroButton() {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'margin: 2px 0 8px;';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '⟲ Set current position as zero';
    btn.style.cssText =
        'display: block; width: 100%; padding: 14px 8px; margin-bottom: 4px; ' +
        'background: #2a5; color: #fff; border: 1px solid #3c7; border-radius: 5px; ' +
        'cursor: pointer; font: inherit; font-size: 13px; font-weight: bold;';

    const status = document.createElement('div');
    status.style.cssText = 'font-size: 10px; color: #888; min-height: 12px;';

    btn.addEventListener('click', async () => {
        btn.disabled = true;
        status.textContent = 'calibrating…';
        status.style.color = '#888';
        try {
            const res = await fetch('/api/settings', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({calibrate_zero: true}),
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
                status.textContent = `done – angle_offset = ${Number(data.angle_offset).toFixed(1)}°`;
                status.style.color = '#7c7';
            } else {
                status.textContent = data.error || `failed (HTTP ${res.status})`;
                status.style.color = '#e66';
            }
        } catch (err) {
            status.textContent = `request failed: ${err.message}`;
            status.style.color = '#e66';
        } finally {
            btn.disabled = false;
        }
    });

    wrap.appendChild(btn);
    wrap.appendChild(status);
    wrap.appendChild(hint('Sets Python\'s angle_offset from the live sensor reading (/api/settings). Needs a connected, reporting encoder.'));
    return wrap;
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
    debugChecks.forEach(({ cb, getValue }) => { cb.checked = !!getValue(); });
}

// Restores the groups ticked in the "Reset: what to restore" checkboxes (RESET_GROUPS / resetSel).
// All ticked = the old full reset (also forgets the saved state); otherwise only the keys of the
// ticked groups go back to DEFAULTS and the result is saved, so the other groups keep their values.
function resetDebugState() {
    if (!DEFAULTS) return;
    const ids = Object.keys(RESET_GROUPS).filter((id) => resetSel[id]);
    if (ids.length === 0) return;

    if (ids.length === Object.keys(RESET_GROUPS).length) {
        clearSavedState();
        applyState(DEFAULTS);
        return;
    }

    const partial = {};
    ids.forEach((id) => RESET_GROUPS[id].keys.forEach((k) => {
        if (k in DEFAULTS) partial[k] = DEFAULTS[k];
    }));
    applyState(partial);
    saveState();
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
        .filter((h) => h.object !== clickMarker && !debugHidden.has(h.object));   // hidden = no collision

    if (hits.length === 0) {
        hideClickMarker();
        return;
    }

    const hitObj = hits[0].object;
    setPickedBody(hitObj);                   // remember it for the colour-group assignment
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
        .filter((h) => h.object !== clickMarker && !debugHidden.has(h.object));   // hidden = no collision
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
    const wrap = (d) => THREE.MathUtils.euclideanModulo(d + 180, 360) - 180;   // −180…180

    el.textContent =
        `build:  ${BUILD_STAMP}\n` +
        `model:  ${CONFIG.models.map((m) => m.id).join(', ')}\n` +
        `position: ${_infoVec.x.toFixed(3)}, ${_infoVec.y.toFixed(3)}, ${_infoVec.z.toFixed(3)}\n` +
        `turntable orbit: ${wrap(turnApplied).toFixed(2)}°   target: ${wrap(turnTargetDeg).toFixed(2)}°\n` +
        `button orbit:    ${wrap(camOrbitDeg).toFixed(2)}°   target: ${wrap(camOrbitTargetDeg).toFixed(2)}°\n` +
        `camera: ${camera.position.x.toFixed(2)}, ${camera.position.y.toFixed(2)}, ${camera.position.z.toFixed(2)}`;
}

// ----------------------------------------------------------------------------
// Turntable input and camera orbit
// ----------------------------------------------------------------------------
// The model and the lights never move. Two things swing the CAMERA around the vertical axis through
// the building centre (modelCenter); both are eased in animate():
//   • turntable: the Python angle (/stream) + offset, applied the OPPOSITE way round, so
//     it looks as if the model were turning. Not part of the saved camera pose.
//   • manual orbit: keys C / V and the debug slider. Part of the saved camera pose.

// ---- Turntable (Python angle) ----

// One encoder reading in degrees, from the /stream handler:
// deadband → activity timer → target angle → screensaver "model moved" trigger.
function onEncoderDeg(deg) {
    if (freeMode) return;                              // free camera owns the view
    if (Number.isNaN(deg)) return;

    // deadband: sensor noise below ENCODER_DEADBAND_DEG must not wiggle the view
    let dd = Math.abs(deg - lastAcceptedDeg) % 360;
    if (dd > 180) dd = 360 - dd;
    if (lastAcceptedDeg !== null && dd < ENCODER_DEADBAND_DEG) return;
    lastAcceptedDeg = deg;

    markActivity();
    applyTurntableTargets();
    checkRotateTrigger(deg);        // screensaver: model moved → leave step 0 (raw value: the offset is no movement)
}

// Turntable target = −(last accepted encoder value + offset). Also called when the offset slider moves
// (re-applies the last value right away; 0° if none has arrived yet).
function applyTurntableTargets() {
    turnTargetDeg = -((lastAcceptedDeg ?? 0) + encoderOffsetDeg);
}

// Eases the camera towards the orbit the turntable asks for.
function updateTurntableOrbit(dt) {
    if (freeMode || turnApplied === turnTargetDeg) return;    // the 360° camera is user-controlled
    const {step, arrived} = orbitEaseStep(turnApplied, turnTargetDeg, dt);
    rotateViewAbout(step);
    turnApplied = arrived ? turnTargetDeg : turnApplied + step;
}

// Server-sent events from the Python component: "data: [123.45]" = angle in degrees.
function initServerSentEvents() {
    if (!CONFIG.rotationFromEncoder) return;

    const es = new EventSource('/stream');
    es.onmessage = (event) => {
        if (!event.data || event.data === '[]') return;
        onEncoderDeg(parseFloat(event.data.replace('[', '').replace(']', '')));
    };
}

// ---- Manual orbit (keys C / V, debug panel) ----

// Positive = the camera moves to the right. Only sets the TARGET; updateButtonOrbit() eases the camera there.
function setCameraOrbit(deg) {
    camOrbitTargetDeg = deg;
}

// Eases the manual orbit towards its target the same way as the turntable.
// camOrbitDeg = the part currently applied (it is part of the saved camera pose).
function updateButtonOrbit(dt) {
    if (camOrbitDeg === camOrbitTargetDeg) return;
    const {step, arrived} = orbitEaseStep(camOrbitDeg, camOrbitTargetDeg, dt);
    rotateViewAbout(step);
    camOrbitDeg = arrived ? camOrbitTargetDeg : camOrbitDeg + step;
}

function simulateCameraOrbit(dir) {
    markActivity();
    const next = camOrbitTargetDeg + dir * camOrbitStep;  // from the target, so quick taps add up
    setCameraOrbit(((next + 540) % 360) - 180);           // wrap to −180…180
    refreshDebugRows();
}

// ---- Shared ----

// One easing step (degrees) from `from` towards `to`, the shortest way round.
// Frame-rate independent exponential smoothing; `arrived` = the rest of the way is < 0.012°.
function orbitEaseStep(from, to, dt) {
    const d = THREE.MathUtils.euclideanModulo(to - from + 180, 360) - 180;
    if (Math.abs(d) < 0.012) return {step: d, arrived: true};
    return {step: d * (1 - Math.exp(-rotationLerpSpeed * dt)), arrived: false};
}

// Rotates a point about the vertical axis through modelCenter (in place).
function orbitPoint(p, deg) {
    _orbV.set(p.x - modelCenter.x, 0, p.z - modelCenter.z)
        .applyAxisAngle(_UP, THREE.MathUtils.degToRad(deg));
    p.x = modelCenter.x + _orbV.x;
    p.z = modelCenter.z + _orbV.z;
    return p;
}

// Swings camera + look-at target (and the views stored for tweens / the 360° mode) about the model.
function rotateViewAbout(deltaDeg) {
    if (!deltaDeg) return;
    const rot = (p) => orbitPoint(p, deltaDeg);
    rot(camera.position);
    rot(controls.target);
    if (camTween) { rot(camTween.fromPos); rot(camTween.fromTarget); rot(camTween.toPos); rot(camTween.toTarget); }
    if (normalView) { rot(normalView.pos); rot(normalView.target); }   // view saved while in 360° mode

    camera.lookAt(controls.target);
    controls.update();
    readCameraFromView();                    // keep the debug camera sliders in sync
}

// ----------------------------------------------------------------------------
// Render loop
// ----------------------------------------------------------------------------
function animate() {
    const now = performance.now();
    const dt = Math.min((now - lastFrameTime) / 1000, 0.1);
    lastFrameTime = now;

    // The model never rotates: the turntable and the C / V keys orbit the CAMERA around it (eased).
    updateTurntableOrbit(dt);                // turntable (Python angle) → camera orbit
    updateButtonOrbit(dt);                   // keys C / V, debug slider → camera orbit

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
// Colour helpers (Gefahrstoffe)
// ----------------------------------------------------------------------------

function gfBuildingColor(key) {
    return gfColors[key] ?? GF_DEFAULTS[key] ?? '#4fb3f5';
}

function gfPopupColor(key) {
    return gfPopupColors[key] ?? darkenHex(gfBuildingColor(key), GF_POPUP_DARKEN);
}

// Re-renders an open Gefahrstoffe popup, so debug colour changes show up immediately.
function refreshOpenInfoBox() {
    if (infoBoxOpen && infoBoxDef && Array.isArray(infoBoxDef.items)) openInfoBox(infoBoxDef);
}


function reapplyTint() {
    if (!currentStep) return;
    applyTransparency(currentStep);   // restores authored materials first
    applyTint(currentStep);
}

function logGfColors() {
    const keys = Object.keys(GF_DEFAULTS);
    const lines = keys
        .map((k) => `    ${k.replace('gf_', '')}: '${gfBuildingColor(k)}',`);
    const popupLines = keys
        .map((k) => `    ${k.replace('gf_', '')}: '${gfPopupColor(k)}',`);
    const text = 'const GF = {\n' + lines.join('\n') + '\n};\n\n' +
        'const GF_POPUP = {\n' + popupLines.join('\n') + '\n};';
    console.log(text);
    navigator.clipboard?.writeText(text).catch(() => {});
}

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

// ----------------------------------------------------------------------------
// Bootstrap (last on purpose: every const / let above exists by the time this runs)
// ----------------------------------------------------------------------------
async function bootstrap() {
    initRenderer();
    initUI();
    initDebugState();                 // seed defaults, then apply the saved debug values (if any)
    buildDebugPanel();                // reads whatever state we ended up with

    await loadModels();
    computeModelCenter();             // camera-orbit pivot + floor height
    assignNetMaterials();
    renderLayerPanel();               // fill the "Layers" section of the debug panel
    fitShadowCameras();

    indexParts();
    indexBodies();                    // bodies for the debug colour-group assignment
    buildHotspots();
    snapHazardMarkers();

    flow = new StepFlow(CONFIG.steps, {startId: CONFIG.startStep, onChange: onStepChange});
    flow.validate({parts: CONFIG.parts, hotspots: CONFIG.hotspots})
        .forEach((p) => console.warn(`[steps] ${p}`));

    // Behind the loading screen: GPU upload / shader compile and the iframe pages, so the first
    // "show everything" step and the first website open do not stutter.
    $('loading-progress-text').textContent = 'Szene wird vorbereitet …';
    await warmUpScene();
    await preloadWebsites();
    $('loading-overlay').style.display = 'none';

    flow.start();
    initIdleTimer();
    renderer.setAnimationLoop(animate);
    initServerSentEvents();
    startSerialStatusPolling();
}

bootstrap();