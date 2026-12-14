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
//  nearestOnly  ['dach-g', ...] id prefixes; of the step's hotspots with such a
//               prefix only the one closest to the camera is shown.
//
//  hotspot.kind   'danger' (triangle with "!", colour in `color`) or
//                 'info'   (round white marker with "i").
//  hotspot.goto   danger hotspot → step to enter when clicked.
//  hotspot.infoId danger hotspot → info hotspot whose popup opens on click
//                 (falls back to the step's `infoHotspot`).
//  hotspot.sections  info marker → exactly 3 × { title, image }; shown in the
//                 info box on the LEFT. The renderer shifts the view so the
//                 building is not covered (see CONFIG.infoBox).
//  hotspot.items  info marker (Gefahrstoffe) → { title, subtitle, items:[...] };
//                 shown as title bar + subtitle box + list rows (see gfInfo()).
//
//  RHINO LAYERS
//  The five layers of the .3dm are parts (dach, wand, boden, konstr, sicher).
//  Every step hides all of them except the ones it needs (helper `only()`).
//  Everything that belongs to no part (the building itself) is always shown.
//  {layer:'regex'} matches the Rhino LAYER NAME (case-insensitive, mesh nodes
//  only); the regexes tolerate ö/ß/ä encoding differences. Check the names in
//  the debug panel (D) → "Layers", or in the console line "[layers]".
//  The hazard-layer patterns start with ^ so the "Punkte ..." layers do not match.
//  {re:'..'} / {contains:'..'} still match glTF/3dm NODE names as before.
//
//  DANGER HOTSPOTS
//  The positions of all danger markers live in HAZARD_POS below (one list per
//  layer, model space, from the "Print Punkte layers" debug button). They are turned
//  into hotspots with the ids  dach-g1…, wand-g1…, boden-g1…, konstr-g1…
//  (colour per layer) and dach-r1…, wand-r1…, … (all red, used by the
//  "Absturzsicherung" overview; a click opens the category menu).
//  At load, main.js snaps these markers onto the objects of the "Punkte" layers
//  (snapHazardMarkers); HAZARD_POS is the fallback.
//
//  TBD markers below: info positions [0,0,0], texts, images.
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
    rot:        '#d32f2f',   // NEW (a bit darker than the hazard red #e53935, so they don't clash)
    hellorange: '#ffcc80',   // NEW
};

const gfInfo = (title, subtitle, items, position, part) =>
    ({kind: 'info', position, title, subtitle, items, part});

const PLACEHOLDER = 'static/images/hotspots/placeholder.jpg';
const CONTENT_DIR = 'static/BGBAU/images/content/';

// UI images (BG BAU style) – all files live in static/BGBAU/images/ui/
const UI_DIR = 'static/BGBAU/images/ui/';
const UI = {
    logo:     UI_DIR + 'Logo-BG-BAU.png',
    logoFull: UI_DIR + 'Logo-BG-BAU_mit_Untertitel.png',   // not used yet (see TBD)
    prev:     UI_DIR + 'Zurueck_Icon.png',
    next:     UI_DIR + 'Vor_Icon.png',
    free:     UI_DIR + '360_Icon.png',                      // active: white circle
    freeOff:  UI_DIR + '360_Icon_inaktiv.png',              // inactive: no background
    bsc:      UI_DIR + 'BSC_Icon.png',                      // main buttons + brand
    alarm:    UI_DIR + 'Alarm_Icon.png',                    // danger hotspot
    info:     UI_DIR + 'INFO_Icon.png',                      // Website button
    infoDot:  UI_DIR + 'Infopunkt_Icon.png',                // info hotspot
    infoBar:  UI_DIR + 'Balken_dunkelblau.png',             // info box header
    infoSec:  UI_DIR + 'Balken_hellblau.png',               // info box section title bar
};

const danger = (color, position = [0, 0, 0], extra = {}) =>
    ({kind: 'danger', color, position, ...extra});

const info = (title, position = [0, 0, 0], customSections = null) => ({
    kind: 'info',
    position,
    sections: customSections || [
        {title: 'TBD 1', image: PLACEHOLDER},
        {title: 'TBD 2', image: PLACEHOLDER},
        {title: 'TBD 3', image: PLACEHOLDER},
    ],
    title,
});


// ---- Danger hotspot positions (model space, from the "Punkte" layers) ----------
const HAZARD_POS = {
    // Punkte Absturzkante an Wandöffnung (11)
    wand: [
        [-106.4541, 342.9748, 140.7153], [-25.3750, 207.6537, 244.1971],
        [557.4052, 215.8628, 490.9713],  [440.4800, 351.8396, 490.9713],
        [444.2814, 101.9742, 490.9713],  [621.9398, 352.1916, -42.2956],
        [621.9398, 214.3281, 131.6206],  [621.9398, 100.9697, -41.7084],
        [523.3419, 220.3663, -159.2257], [195.7608, 101.8346, -159.2257],
        [-30.9979, 351.5073, -159.2257],
    ],
    // Punkte Absturzkante an Bodenöffnung (5)
    boden: [
        [196.0402, 450.8399, 136.6145],  [285.1716, 293.7599, 5.0572],
        [285.1716, 158.6805, 5.0572],    [285.1716, 56.2171, 5.0572],
        [-116.4928, 44.0004, -17.6935],
    ],
    // Punkte Absturzkante Dach (8)
    dach: [
        [210.0506, 458.7770, 431.8743],  [-106.4541, 458.7770, 42.4857],
        [621.9397, 458.7771, 165.8728],  [-169.5302, 178.2462, 428.2280],
        [-228.9132, 50.0000, 297.4679],  [158.0229, 50.0000, 498.9713],
        [298.2971, 173.3846, 492.9850],  [257.7427, 458.7770, -159.2257],
    ],
    // Punkte Absturz in Konstruktion (1)
    konstr: [
        [-7.5998, 150.7751, 334.8272],
    ],
};

const HAZARD_COLOR = {dach: BLUE, wand: BLUE, boden: BLUE, konstr: BLUE};

// HAZARD_HOTSPOTS: { 'wand-g1': danger(...), ... }
// HAZARD_IDS:      { wand: ['wand-g1', ...], ... }
const HAZARD_HOTSPOTS = {};
const HAZARD_IDS = {};
Object.entries(HAZARD_POS).forEach(([layer, list]) => {
    HAZARD_IDS[layer] = list.map((pos, i) => {
        const id = `${layer}-g${i + 1}`;
        // infoId: popup shown when this marker is clicked (dach-i1, wand-i1, boden-i1, konstr-i1)
        HAZARD_HOTSPOTS[id] = danger(HAZARD_COLOR[layer], pos, {infoId: `${layer}-i1`});
        return id;
    });
});

// Step entered when a red marker of a layer is clicked (blue markers of that category).
const RED_GOTO = {dach: 'dach', wand: 'wand', boden: 'boden', konstr: 'konstruktion'};

// Red copies of all danger markers, used by the "Absturzsicherung" overview.
// ALL_RED_IDS: ['dach-r1', ..., 'wand-r26', ...]
const ALL_RED_IDS = [];
Object.entries(HAZARD_POS).forEach(([layer, list]) => {
    list.forEach((pos, i) => {
        const id = `${layer}-r${i + 1}`;
        HAZARD_HOTSPOTS[id] = danger(RED, pos, {goto: RED_GOTO[layer]});
        ALL_RED_IDS.push(id);
    });
});

// Main buttons (top right). `id` is what `active` refers to.
const B_ABSTURZ = {id: 'absturz', label: 'Absturzrisiken identifizieren', next: 'hotspots'};
const B_GEFAHR  = {id: 'gefahr',  label: 'Gefahrstoffe identifizieren', next: 'gefahrstoffe'};

// The six category buttons, shown between the two main buttons.
const SUB = [
    {id: 'dach',    label: 'Absturzkante an Dach-/Deckenrand', next: 'dach'},
    {id: 'wand',    label: 'Absturzkante an Wandöffnung', next: 'wand'},
    {id: 'boden',   label: 'Absturzkante an Bodenöffnung', next: 'boden'},
    {id: 'konstr',  label: 'Absturz in Konstruktion', next: 'konstruktion'},
    {id: 'alle',    label: 'Alle Risiken einblenden', next: 'alle-gefahren'},
    {id: 'sicher',  label: 'Alle Schutzobjekte einblenden', next: 'sicherheit'},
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
    ui: UI,
    brandText: 'BIM SAFETY CHECK',
    startStep: 'screensaver',        // "step 0"; the logo (top left) returns here too
    logoStep: 'main',             // uncomment: logo jumps to the main mode instead
    cameraTweenMs: 1400,
    rotationFromEncoder: true,
    rotationLerpSpeed: 4.5,
    idleTimeoutMs: 2 * 60 * 1000,    // back to the screensaver after this much inactivity (0 = off)

    screensaver: {
        image: 'static/BGBAU/images/ui/screensaver.jpg',
        rotateThresholdDeg: 2,       // sensor change that counts as "model moved"
    },

    infoBox: {
        side: 'left',
        width: 300,                      // px
        avoidOverlap: 'shiftViewport',
    },

    models: [
        {id: 'building', path: 'static/BGBAU/models/Building/Interface Gebaeude_update 5.3dm', scale: 1},
        // TBD: extra models/parts per category
    ],

    parts: {
        // Rhino layers (names from the Rhino layer panel). The leading ^ keeps the
        // "Punkte ..." layers out of these parts.
        dach:   [{layer: '^absturzkante.an.dach'}],                       // Absturzkante an Dach
        wand:   [{layer: '^absturzkante.an.wand.{1,3}ffnung'}],           // Absturzkante an Wandöffnung
        boden:  [{layer: '^absturzkante.an.boden.{1,3}ffnung'}],          // Absturzkante an Bodenöffnung
        konstr: [{layer: '^absturz.in.konstruktion'}],                    // Absturz in Konstruktion
        sicher: [{layer: 'sicherungsma.{1,3}nahmen'}],                    // Sicherungsmaßnahmen Alles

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
gf_rot:        [{mesh: '(^|,)\\s*rot\\s*(,|$)'}],
gf_hellorange: [{mesh: '(^|,)\\s*hell\\s*orange\\s*(,|$)'}],
    },

    hotspots: {
        // Danger markers: dach-g1…, wand-g1…, … (per category, see HAZARD_POS)
        // and dach-r1…, wand-r1…, … (all red, "Absturzsicherung" overview)
        ...HAZARD_HOTSPOTS,

        // Info markers with associated images
        'dach-i1': info('Dach/Decke 1', [0, 0, 0], [
            { title: 'Seitenschutz freistehend 2', image: CONTENT_DIR + 'Seitenschutz freistehend 2.png' },
            { title: 'Randsicherung 1', image: CONTENT_DIR + 'Randsicherung 1.png' },
            { title: 'Gerüst 1', image: CONTENT_DIR + 'Gerüst 1.png' },
        ]),
        'wand-i1': info('Wandöffnung 1', [0, 0, 0], [
            { title: 'Seitenschutz freistehend 2', image: CONTENT_DIR + 'Seitenschutz freistehend 2.png' },
            { title: 'Seitenschutz Wand Holz 1', image: CONTENT_DIR + 'Seitenschutz Wand Holz 1.png' },
            { title: 'Gerüst 1', image: CONTENT_DIR + 'Gerüst 1.png' },
        ]),
        'boden-i1': info('Bodenöffnung 1', [0, 0, 0], [
            { title: 'Abdeckung 2', image: CONTENT_DIR + 'Abdeckung 2.png' },
            { title: 'Seitenschutz freistehend 2', image: CONTENT_DIR + 'Seitenschutz freistehend 2.png' },
            { title: 'Schutznetz 1', image: CONTENT_DIR + 'Schutznetz 1.png' },
        ]),
        'konstr-i1': info('Konstruktion 1', [0, 0, 0], [
            { title: 'Schutznetz 1', image: CONTENT_DIR + 'Schutznetz 1.png' },
            { title: 'Abdeckung 2', image: CONTENT_DIR + 'Abdeckung 2.png' },
            { title: 'Gerüst 1', image: CONTENT_DIR + 'Gerüst 1.png' },
        ]),
        // Fallback popup for "Alle Risiken": normally every marker opens the popup
        // of its own type via hotspot.infoId.
        'alle-i1': info('Alle Gefahrenstellen', [0, 0, 0], [
            { title: 'Randsicherung 1', image: CONTENT_DIR + 'Randsicherung 1.png' },
            { title: 'Abdeckung 2', image: CONTENT_DIR + 'Abdeckung 2.png' },
            { title: 'Schutznetz 1', image: CONTENT_DIR + 'Schutznetz 1.png' },
        ]),
        'sicher-i1': {
            ...info('Sicherheitsobjekt 1', [0, 0, 0], [
                { title: 'Schutznetz 1', image: CONTENT_DIR + 'Schutznetz 1.png' },
                { title: 'Seitenschutz freistehend 2', image: CONTENT_DIR + 'Seitenschutz freistehend 2.png' },
                { title: 'Seitenschutz Wand Holz 1', image: CONTENT_DIR + 'Seitenschutz Wand Holz 1.png' },
            ]),
            icon: UI.infoDot
        },

        // Gefahrstoffe popups (title bar · subtitle box · list rows)
 'gf-i1': gfInfo('Kalksandstein', 'Maurer- und Betonhandwerk > Mauerwerk und Putz ',
    ['Zementprodukte', 'Steine schneiden/schlagen', 'Chemische Dübel'],
    [-80.9500, 337.7066, 52.5840], 'gf_tuerkis'),
'gf-i1b': gfInfo('Kalksandstein', 'Maurer- und Betonhandwerk > Mauerwerk und Putz ',
    ['Zementprodukte', 'Steine schneiden/schlagen', 'Chemische Dübel'],
    [263.8606, 258.3223, -150.2833], 'gf_tuerkis'),
'gf-i1c': gfInfo('Kalksandstein', 'Maurer- und Betonhandwerk > Mauerwerk und Putz',
    ['Zementprodukte', 'Steine schneiden/schlagen', 'Chemische Dübel'],
    [647.4439, 217.0398, 334.1145], 'gf_tuerkis'),
'gf-i1d': gfInfo('Kalksandstein', 'Maurer- und Betonhandwerk > Mauerwerk und Putz',
    ['Zementprodukte', 'Steine schneiden/schlagen', 'Chemische Dübel'],
    [519.6142, 104.6231, 516.4754], 'gf_tuerkis'),
'gf-i2': gfInfo('Baustahl', 'Metallbau > Fügen',
    ['Schweißen', 'Löten'],
    [-165.3954, 173.0900, 419.3686], 'gf_hellgruen'),
'gf-i3': gfInfo('Dachabdichtung', 'Dachdecker-Handwerk > Flachdach',
    ['Flüssigkunststoffe', 'Bitumenhaltige Produkte', 'Kunststoffbahnen'],
    [-36.4845, 448.7770, 203.6022], 'gf_hellorange'),
        'gf-i4': gfInfo('Holz', 'Zimmerer-Handwerk',
    ['Holzschutz', 'Sonstige Tätigkeiten/Produkte'],
    [-12.3227, 306.9609, 269.7012], 'gf_hellblau'),
'gf-i4b': gfInfo('Holz', 'Zimmerer-Handwerk',
    ['Holzschutz', 'Sonstige Tätigkeiten/Produkte'],
    [-6.6300, 222.7208, 269.7012], 'gf_hellblau'),
'gf-i4c': gfInfo('Holz', 'Zimmerer-Handwerk',
    ['Holzschutz', 'Sonstige Tätigkeiten/Produkte'],
    [647.4439, 91.1380, 109.2814], 'gf_hellblau'),
        'gf-i5': gfInfo('Beton', 'Maurer- und Betonhandwerk > Betonieren',
    ['Beton', 'Betontrennmittel/Schalöl', 'Sägen, Schleifen, Bohren, Stemmen'],
    [46.2572, 89.8754, -133.7216], 'gf_orange'),
'gf-i5b': gfInfo('Beton', 'Maurer- und Betonhandwerk > Betonieren',
    ['Beton', 'Betontrennmittel/Schalöl', 'Sägen, Schleifen, Bohren, Stemmen'],
    [647.4439, 62.2936, -26.5390], 'gf_orange'),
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

        // 1 – Main mode: building white, no layers, no pre-selected main button
        {
            id: 'main',
            visible: 'all',
            ...only(),
            forward: false,
            buttons: [B_ABSTURZ, B_GEFAHR],
            active: null,                    // logoStep: neither main button highlighted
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
            hotspots: HAZARD_IDS.dach,
            markerIcon: 'info',            // markers show Infopunkt_Icon, click → info box
            infoHotspot: 'dach-i1',
            forward: 'wand',
        }),
        categoryStep('wand', 'wand', {
            ...only('wand'),
            transparent: GLASS,
            hotspots: HAZARD_IDS.wand,
            markerIcon: 'info',            // markers show Infopunkt_Icon, click → info box
            infoHotspot: 'wand-i1',
            forward: 'boden',
        }),
        categoryStep('boden', 'boden', {
            ...only('boden'),
            transparent: GLASS,
            hotspots: HAZARD_IDS.boden,
            markerIcon: 'info',            // markers show Infopunkt_Icon, click → info box
            infoHotspot: 'boden-i1',
            forward: 'konstruktion',
        }),
        categoryStep('konstruktion', 'konstr', {
            ...only('konstr'),
            transparent: GLASS,
            hotspots: HAZARD_IDS.konstr,
            markerIcon: 'info',            // markers show Infopunkt_Icon, click → info box
            infoHotspot: 'konstr-i1',
            forward: 'alle-gefahren',
        }),
        categoryStep('alle-gefahren', 'alle', {
            // building white; all four danger layers together
            ...only('dach', 'wand', 'boden', 'konstr'),
            hotspots: [
                ...HAZARD_IDS.dach, ...HAZARD_IDS.wand,
                ...HAZARD_IDS.boden, ...HAZARD_IDS.konstr,
            ],
            markerIcon: 'info',            // markers show Infopunkt_Icon, click → popup of their own type (infoId)
            infoHotspot: 'alle-i1',        // fallback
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
    gf_rot:         GF.rot,
    gf_hellorange:  GF.hellorange,
},
            hotspots: ['gf-i1', 'gf-i1b', 'gf-i1c', 'gf-i1d', 'gf-i2', 'gf-i3',
           'gf-i4', 'gf-i4b', 'gf-i4c', 'gf-i5', 'gf-i5b'],
            forward: false,
            buttons: [B_ABSTURZ, B_GEFAHR],
            active: 'gefahr',
        },
    ],
};