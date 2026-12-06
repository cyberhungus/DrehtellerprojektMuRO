// =============================================================================
//  steps.js — the ONE place that defines the whole presentation.
//  Edit this file to change models, model parts, hotspots and the step flow.
// =============================================================================
//
//  Schema as before (models, parts, hotspots, steps: visible / hidden /
//  transparent / camera / hotspots / buttons / forward). New optional fields:
//
//  overlay      'screensaver' → renderer shows CONFIG.screensaver.image over
//               the whole screen on this step.
//  on           { click:'id', rotate:'id' } events that leave the step.
//  noHistory    true → this step is skipped by the LEFT arrow.
//  subButtons   the six category buttons, shown between the two main buttons.
//  active       id of the highlighted button (main or sub). Exclusive by design.
//  tint         { partName | 'model:<id>': '#rrggbb' } recolours parts on this
//               step (green safety objects, later the Gefahrstoffe colours).
//  forward:false disables the bottom-bar RIGHT arrow on this step.
//
//  hotspot.kind   'danger' (triangle with "!", colour in `color`) or
//                 'info'   (round white marker with "i").
//  hotspot.goto   danger hotspot → step to enter when clicked.
//  hotspot.sections  info marker → exactly 3 × { title, image }; shown in the
//                 info box on the LEFT. The renderer shifts the view so the
//                 building is not covered (see CONFIG.infoBox).
//
//  RHINO LAYERS
//  The five layers of the .3dm are parts (dach, wand, boden, konstr, sicher).
//  Every step hides all of them except the ones it needs (helper `only()`).
//  Everything that belongs to no part (the building itself) is always shown.
//  {layer:'regex'} matches the Rhino LAYER NAME (case-insensitive, mesh nodes
//  only); the regexes tolerate ö/ß/ä encoding differences. Check the names in
//  the debug panel (D) → "Layers", or in the console line "[layers]".
//  {re:'..'} / {contains:'..'} still match glTF/3dm NODE names as before.
//
//  DANGER HOTSPOTS
//  The positions of all danger markers live in HAZARD_POS below (one list per
//  layer, model space, from the "Hazard centers" debug button). They are turned
//  into hotspots with the ids  dach-g1…, wand-g1…, boden-g1…, konstr-g1…
//  (colour per layer) and dach-r1…, wand-r1…, … (all red, used by the
//  "Absturzsicherung" overview; a click opens the category menu).
//
//  TBD markers below: info positions [0,0,0], texts, images, Gefahrstoffe colours.
// =============================================================================

// ---- shared helpers ---------------------------------------------------------

const RED = '#e53935';
const BLUE = '#1e88e5';
const GREEN = '#43a047';

// Gefahrstoffe colours – one per colour word in the Rhino object names
const GF = {
    tuerkis:    '#00acc1',   // Wände
    orange:     '#fb8c00',   // Beton + Außenanlagen Beton
    hellblau:   '#81d4fa',   // Innenwände
    dunkelblau: '#0d47a1',   // Fahrstuhlschacht
    hellgruen:  '#9ccc65',   // Metall
    dunkelgruen:'#1b5e20',   // Bodenfläche Aussen
};

const PLACEHOLDER = 'static/images/hotspots/placeholder.jpg';

const danger = (color, position = [0, 0, 0], extra = {}) =>
    ({kind: 'danger', color, position, ...extra});

const info = (title, position = [0, 0, 0]) => ({
    kind: 'info',
    position,
    sections: [
        {title: 'TBD 1', image: PLACEHOLDER},
        {title: 'TBD 2', image: PLACEHOLDER},
        {title: 'TBD 3', image: PLACEHOLDER},
    ],
    title,
});

// ---- Danger hotspot positions (model space, from "Hazard centers") ----------
const HAZARD_POS = {
    // Absturzkante an Wandöffnung (26)
    wand: [
        [644.7690, 102.0019, 175.3085], [644.7690, 102.0019, -18.5027],
        [-75.9501, 342.9748, 166.2194], [-75.9501, 207.4699, 166.2194],
        [-5.7311, 342.9748, 264.7013],  [0.1291, 206.7317, 264.7013],
        [287.0117, 334.9400, 264.7013], [287.0117, 203.0914, 264.7013],
        [387.3069, 95.7882, 262.2013],  [221.2648, 101.3860, -126.2215],
        [643.4440, 214.3281, 157.1248], [643.4440, 217.1122, -16.7915],
        [643.4440, 349.4075, 157.1248], [643.4440, 352.1916, -16.7915],
        [552.5419, 351.0586, -128.7216], [548.8459, 219.9176, -128.7216],
        [457.9867, 351.0586, -128.7216], [465.9840, 351.3909, 511.4754],
        [582.9092, 351.3909, 511.4754], [465.9840, 215.8628, 511.4754],
        [582.9092, 215.8628, 511.4754], [469.7854, 101.5255, 511.4754],
        [581.4340, 102.0551, 511.4754], [469.7854, 6.1391, 511.4754],
        [580.8145, 6.1391, 511.4754],   [7.7291, 101.3859, -125.2216],
    ],
    // Absturzkante an Bodenöffnung (8)
    boden: [
        [129.0223, 442.7770, 34.7786],  [-90.9887, 40.6755, 7.8106],
        [-90.9888, 40.6755, 178.3866],  [105.2816, 40.6755, 279.7399],
        [252.0535, 40.6755, 279.7399],  [221.5442, 442.7770, 162.1186],
        [310.6756, 50.1542, 30.5613],   [310.6756, 152.6177, 30.5613],
    ],
    // Absturzkante an Dach (14)
    dach: [
        [642.4439, 453.7770, 191.3769], [-75.9501, 453.7770, 67.9899],
        [283.2467, 453.7770, -128.7215], [533.7891, 453.7770, 511.4754],
        [415.1344, 453.7770, 393.0886], [90.7493, 453.7770, 264.7013],
        [368.6147, 453.7770, 264.7013], [235.5547, 453.8501, 358.5398],
        [-47.0804, 45.0000, 459.9959],  [183.5270, 45.0000, 520.4754],
        [-157.4349, 45.0000, 237.3296], [323.8011, 168.3846, 513.4891],
        [34.8732, 173.2462, 207.6089],  [163.7278, 173.2769, 499.3839],
    ],
    // Absturz in Konstruktion (2)
    konstr: [
        [39.6590, 150.7243, 253.4838],  [363.5046, 150.7243, 312.2957],
    ],
};

const HAZARD_COLOR = {dach: BLUE, wand: RED, boden: BLUE, konstr: BLUE};

// HAZARD_HOTSPOTS: { 'wand-g1': danger(...), ... }
// HAZARD_IDS:      { wand: ['wand-g1', ...], ... }
const HAZARD_HOTSPOTS = {};
const HAZARD_IDS = {};
Object.entries(HAZARD_POS).forEach(([layer, list]) => {
    HAZARD_IDS[layer] = list.map((pos, i) => {
        const id = `${layer}-g${i + 1}`;
        HAZARD_HOTSPOTS[id] = danger(HAZARD_COLOR[layer], pos);
        return id;
    });
});

// Red copies of all danger markers, used by the "Absturzsicherung" overview.
// ALL_RED_IDS: ['dach-r1', ..., 'wand-r26', ...]
const ALL_RED_IDS = [];
Object.entries(HAZARD_POS).forEach(([layer, list]) => {
    list.forEach((pos, i) => {
        const id = `${layer}-r${i + 1}`;
        HAZARD_HOTSPOTS[id] = danger(RED, pos, {goto: 'menu'});
        ALL_RED_IDS.push(id);
    });
});

// Main buttons (top right). `id` is what `active` refers to.
const B_ABSTURZ = {id: 'absturz', label: 'ABSTURZSICHERUNG', next: 'hotspots'};
const B_GEFAHR  = {id: 'gefahr',  label: 'GEFAHRSTOFFE',     next: 'gefahrstoffe'};

// The six category buttons, shown between the two main buttons.
const SUB = [
    {id: 'dach',    label: 'DACH/DECKE',              next: 'dach'},
    {id: 'wand',    label: 'WANDÖFFNUNG',             next: 'wand'},
    {id: 'boden',   label: 'BODENÖFFNUNG',            next: 'boden'},
    {id: 'konstr',  label: 'ABSTURZ IN KONSTRUKTION', next: 'konstruktion'},
    {id: 'alle',    label: 'ALLE GEFAHRENSTELLEN',    next: 'alle-gefahren'},
    {id: 'sicher',  label: 'ALLE SICHERHEITSOBJEKTE', next: 'sicherheit'},
];

// Layer parts (keys of CONFIG.parts). Layers not listed in `only()` are hidden.
const LAYERS = ['dach', 'wand', 'boden', 'konstr', 'sicher'];
const only = (...shown) => ({hidden: LAYERS.filter((l) => !shown.includes(l))});

// Category steps share the same menu; `active` picks the highlighted one.
const categoryStep = (id, active, fields) => ({
    id,
    visible: 'all',
    buttons: [B_ABSTURZ, B_GEFAHR],
    subButtons: SUB,
    active,
    forward: true,
    ...fields,
});

// "Main building transparent": the shell, NOT the layers (see parts.gebaeude).
const GLASS = {gebaeude: 0.15};

export const CONFIG = {
    brandText: 'BIM SAFETY CHECK',
    startStep: 'screensaver',        // "step 0"; the logo (top left) returns here too
    // logoStep: 'main',             // uncomment: logo jumps to the main mode instead
    cameraTweenMs: 1400,
    rotationFromEncoder: true,
    rotationLerpSpeed: 4.5,

    screensaver: {
        image: 'static/images/screensaver.png',
        rotateThresholdDeg: 2,       // sensor change that counts as "model moved"
    },

    infoBox: {
        side: 'left',
        width: 360,                      // px; the 3D view is shifted right by half of this
        avoidOverlap: 'shiftViewport',
    },

    models: [
        {id: 'building', path: 'static/models/Building/Interface Gebäude_update.3dm', scale: 1},
        // TBD: extra models/parts per category
    ],

    parts: {
        // Rhino layers (names from the Rhino layer panel):
        dach:   [{layer: 'absturzkante.an.dach'}],                       // Absturzkante an Dach
        wand:   [{layer: 'absturzkante.an.wand.{1,3}ffnung'}],           // Absturzkante an Wandöffnung
        boden:  [{layer: 'absturzkante.an.boden.{1,3}ffnung'}],          // Absturzkante an Bodenöffnung
        konstr: [{layer: 'absturz.in.konstruktion'}],                    // Absturz in Konstruktion
        sicher: [{layer: 'sicherungsma.{1,3}nahmen'}],                   // Sicherungsmaßnahmen Alles

        // Building shell. Only these fade in the category steps (GLASS);
        // the Absturz layers stay solid.
        gebaeude: [
            {layer: '^innenw.{1,3}nde$'},
            {layer: '^w.{1,3}nde$'},
            {layer: '^beton$'},
        ],

        // Gefahrstoffe colour groups (matched by Rhino layer name)
        gf_tuerkis:     [{layer: '^w.{1,3}nde$'}],
        gf_orange:      [{layer: '^beton$'}, {layer: '^au.{1,3}enanlagen.beton$'}],
        gf_hellblau:    [{layer: '^innenw.{1,3}nde$'}],
        gf_dunkelblau:  [{layer: '^fahrstuhlschacht$'}],
        gf_hellgruen:   [{layer: '^metall$'}],
        gf_dunkelgruen: [{layer: '^bodenfl.{1,3}che.aussen$'}],
    },

    hotspots: {
        // Danger markers: dach-g1…, wand-g1…, … (per category, see HAZARD_POS)
        // and dach-r1…, wand-r1…, … (all red, "Absturzsicherung" overview)
        ...HAZARD_HOTSPOTS,

        // Info markers (positions still TBD)
        'dach-i1':   info('Dach/Decke 1'),
        'wand-i1':   info('Wandöffnung 1'),
        'boden-i1':  info('Bodenöffnung 1'),
        'konstr-i1': info('Konstruktion 1'),
        'sicher-i1': info('Sicherheitsobjekt 1'),
    },

    steps: [
        // 0 – Screensaver: image over everything; click or rotation dismisses it
        {
            id: 'screensaver',
            overlay: 'screensaver',
            visible: 'all',
            ...only(),                       // all layers off
            noHistory: true,
            forward: false,
            on: {click: 'main', rotate: 'main'},
            buttons: [],
        },

        // 1 – Main mode: building white, no layers
        {
            id: 'main',
            visible: 'all',
            ...only(),
            forward: false,
            buttons: [B_ABSTURZ, B_GEFAHR],
        },

        // 2.0 – all danger markers in red; clicking one → 2.1
        {
            id: 'hotspots',
            visible: 'all',
            ...only(),
            hotspots: ALL_RED_IDS,
            forward: 'menu',
            buttons: [B_ABSTURZ, B_GEFAHR],
            active: 'absturz',
        },

        // 2.1 – the six category buttons appear, nothing selected yet
        {
            id: 'menu',
            visible: 'all',
            ...only(),
            hotspots: ALL_RED_IDS,
            forward: 'dach',
            buttons: [B_ABSTURZ, B_GEFAHR],
            subButtons: SUB,
            active: 'absturz',
        },

        // 2.2.x – one step per category; each shows exactly its Rhino layer
        categoryStep('dach', 'dach', {
            ...only('dach'),
            transparent: GLASS,
            hotspots: [...HAZARD_IDS.dach, 'dach-i1'],
            forward: 'wand',
        }),
        categoryStep('wand', 'wand', {
            ...only('wand'),
            transparent: GLASS,
            hotspots: [...HAZARD_IDS.wand, 'wand-i1'],
            forward: 'boden',
        }),
        categoryStep('boden', 'boden', {
            ...only('boden'),
            transparent: GLASS,
            hotspots: [...HAZARD_IDS.boden, 'boden-i1'],
            forward: 'konstruktion',
        }),
        categoryStep('konstruktion', 'konstr', {
            ...only('konstr'),
            transparent: GLASS,
            hotspots: [...HAZARD_IDS.konstr, 'konstr-i1'],
            forward: 'alle-gefahren',
        }),
        categoryStep('alle-gefahren', 'alle', {
            // building white; all four danger layers together
            ...only('dach', 'wand', 'boden', 'konstr'),
            hotspots: [
                ...HAZARD_IDS.dach, ...HAZARD_IDS.wand,
                ...HAZARD_IDS.boden, ...HAZARD_IDS.konstr,
            ],
            forward: 'sicherheit',
        }),
        categoryStep('sicherheit', 'sicher', {
            // building white; safety layer in green
            ...only('sicher'),
            tint: {sicher: GREEN},
            hotspots: ['sicher-i1'],
            forward: false,
        }),

        // 3 – Gefahrstoffe: recolour parts of the building
        {
            id: 'gefahrstoffe',
            visible: 'all',
            ...only(),
            tint: {
                gf_tuerkis:     GF.tuerkis,
                gf_orange:      GF.orange,
                gf_hellblau:    GF.hellblau,
                gf_dunkelblau:  GF.dunkelblau,
                gf_hellgruen:   GF.hellgruen,
                gf_dunkelgruen: GF.dunkelgruen,
            },
            forward: false,
            buttons: [B_ABSTURZ, B_GEFAHR],
            active: 'gefahr',
        },
    ],
};