// step-engine.js — pure flow logic, no DOM and no three.js.
// Knows which step is current, what comes next, and where "back" goes.
//
// New in this version (all optional, old steps keep working):
//   step.on         { click: 'id', rotate: 'id' }  → events that leave the step
//                   (used by the screensaver). Fire with flow.trigger('click').
//   step.noHistory  true → entering the NEXT step does not put this step into
//                   the back-history (screensaver must not be reachable via ←).
//   step.forward    false → the RIGHT arrow is disabled on this step.
//   step.subButtons optional list of buttons (the six category buttons) shown
//                   between the two main buttons. Same shape as `buttons`.
//   step.active     id of the button (main or sub) that is highlighted.
//                   Because it comes from the step, the choice is automatically
//                   exclusive: entering a step deactivates all other buttons.
//   step.nearestOnly  ['dach-g', ...] id prefixes; of the step's hotspots with
//                   such a prefix only the one closest to the camera is shown
//                   (flow.nearestFilter(distances)).
//   hotspot.goto    clicking this hotspot leads to that step
//                   (flow.hotspotAction(id, hotspots)).

export class StepFlow {
    /**
     * @param {Array} steps  step definitions (see steps.js)
     * @param {{startId?: string, onChange?: (step: object) => void}} opts
     */
    constructor(steps, {startId, onChange} = {}) {
        if (!Array.isArray(steps) || steps.length === 0) {
            throw new Error('StepFlow needs at least one step');
        }
        this.steps = new Map(steps.map((s) => [s.id, s]));
        this.startId = startId ?? steps[0].id;
        this.onChange = onChange ?? (() => {});
        this.history = [];          // ids we came from, newest last
        this.currentId = null;
        this.nearestState = new Map();   // prefix -> id currently chosen (for hysteresis)
    }

    get current() {
        return this.steps.get(this.currentId) ?? null;
    }

    /** Enter step 0 and forget the history. */
    start() {
        this.history = [];
        this.#enter(this.startId);
    }

    /** Back to a step (default: step 0) and forget the history. */
    reset(id) {
        this.history = [];
        this.#enter(id && this.steps.has(id) ? id : this.startId);
    }

    goTo(id) {
        if (!this.steps.has(id)) {
            console.warn(`StepFlow: unknown step "${id}"`);
            return false;
        }
        if (this.currentId !== null && !this.current?.noHistory) {
            this.history.push(this.currentId);
            if (this.history.length > 100) this.history.shift();
        }
        this.#enter(id);
        return true;
    }

    /** Fire a named event ('click', 'rotate', ...) at the current step. */
    trigger(eventName) {
        const id = this.current?.on?.[eventName];
        return id ? this.goTo(id) : false;
    }

    /** Run the action of a clicked hotspot. Returns true if the step changed. */
    hotspotAction(hotspotId, hotspots = {}) {
        const target = hotspots[hotspotId]?.goto;
        return target ? this.goTo(target) : false;
    }

    /**
     * Applies step.nearestOnly. `distances` maps hotspot id → distance to the camera.
     * Returns the set of ids to hide. 5 % hysteresis keeps the choice from flickering
     * when two markers are about equally far away.
     */
    nearestFilter(distances, hysteresis = 0.05) {
        const hidden = new Set();
        for (const prefix of this.current?.nearestOnly ?? []) {
            let best = null, bestD = Infinity;
            for (const [id, d] of distances) {
                if (id.startsWith(prefix) && d < bestD) { best = id; bestD = d; }
            }
            if (best === null) continue;

            const cur = this.nearestState.get(prefix);
            const curD = cur !== undefined ? distances.get(cur) : undefined;
            if (curD !== undefined && curD <= bestD * (1 + hysteresis)) best = cur;
            this.nearestState.set(prefix, best);

            for (const id of distances.keys()) {
                if (id.startsWith(prefix) && id !== best) hidden.add(id);
            }
        }
        return hidden;
    }

    /** Step the RIGHT arrow leads to, or null. */
    forwardTarget() {
        const s = this.current;
        if (!s || s.forward === false) return null;
        return s.forward ?? s.buttons?.[0]?.next ?? null;
    }

    canForward() {
        return this.forwardTarget() !== null;
    }

    canBack() {
        return this.history.length > 0;
    }

    next() {
        const id = this.forwardTarget();
        return id ? this.goTo(id) : false;
    }

    back() {
        const id = this.history.pop();
        if (id === undefined) return false;
        this.#enter(id);
        return true;
    }

    /** Returns a list of human-readable problems with the configuration. */
    validate({parts = {}, hotspots = {}} = {}) {
        const problems = [];
        if (!this.steps.has(this.startId)) problems.push(`startStep "${this.startId}" does not exist`);

        for (const s of this.steps.values()) {
            const where = `step "${s.id}"`;
            if ((s.buttons?.length ?? 0) > 2) problems.push(`${where}: more than 2 buttons (only the first 2 are shown)`);

            const allButtons = [...(s.buttons ?? []), ...(s.subButtons ?? [])];
            for (const b of allButtons) {
                if (!this.steps.has(b.next)) problems.push(`${where}: button "${b.label}" points to unknown step "${b.next}"`);
            }
            if (s.active && !allButtons.some((b) => b.id === s.active)) {
                problems.push(`${where}: active button "${s.active}" is not shown on this step`);
            }
            for (const [ev, id] of Object.entries(s.on ?? {})) {
                if (!this.steps.has(id)) problems.push(`${where}: on.${ev} → unknown step "${id}"`);
            }
            if (s.forward && !this.steps.has(s.forward)) problems.push(`${where}: forward → unknown step "${s.forward}"`);

            const partRefs = [...(Array.isArray(s.visible) ? s.visible : []), ...(s.hidden ?? [])];
            for (const p of partRefs) if (!(p in parts)) problems.push(`${where}: unknown part "${p}"`);
            for (const key of Object.keys(s.transparent ?? {})) {
                if (!key.startsWith('model:') && !(key in parts)) {
                    problems.push(`${where}: transparent targets unknown part "${key}"`);
                }
            }
            for (const key of Object.keys(s.tint ?? {})) {
                if (!(key in parts)) {
                    problems.push(`${where}: tint targets unknown part "${key}"`);
                }
            }
            for (const h of s.hotspots ?? []) if (!(h in hotspots)) problems.push(`${where}: unknown hotspot "${h}"`);

            for (const prefix of s.nearestOnly ?? []) {
                if (!(s.hotspots ?? []).some((h) => h.startsWith(prefix))) {
                    problems.push(`${where}: nearestOnly "${prefix}" matches none of the step's hotspots`);
                }
            }
        }

        for (const [id, h] of Object.entries(hotspots)) {
            if (h.goto && !this.steps.has(h.goto)) problems.push(`hotspot "${id}": goto → unknown step "${h.goto}"`);
            if (h.kind === 'info' && (h.sections?.length ?? 0) !== 3) {
                problems.push(`hotspot "${id}": info marker should have exactly 3 sections (headline + image)`);
            }
        }
        return problems;
    }

    #enter(id) {
        this.currentId = id;
        this.nearestState.clear();
        this.onChange(this.current);
    }
}