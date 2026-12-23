// Fatigue-aware encouragement. Port of exercises/encouragement.py from the
// local app: same states, thresholds and priorities.
//
// Instead of playing the same line at a predetermined rep, the coach looks at
// how the participant is actually performing and picks one of four states:
//
//   performing_well    Steady pace and no fatigue signs (once per set, after
//                      the baseline reps).        "Great pace! Keep pushing!"
//   slowing_down       Reps getting slower, or fatigue building.
//                                                 "Take your time. Control the movement."
//   struggling_final   In the last two reps and struggling (high fatigue, or a
//                      slow or stalling rep).     "You're almost there. One more!"
//   set_complete       The set's rep goal was reached.
//                                                 "Excellent work. You finished strong!"
//
// The words come from the fixed script (voices/script.json), so the human-voice
// and AI-voice conditions say exactly the same thing.

export const PERFORMING_WELL = 'performing_well';
export const SLOWING_DOWN = 'slowing_down';
export const STRUGGLING_FINAL = 'struggling_final';
export const SET_COMPLETE = 'set_complete';

// --- Thresholds (identical to the Python version) -------------------------
const MIN_BASELINE_REPS = 2;      // reps needed before the pace has a baseline
const SLOW_RATIO = 1.35;          // a completed rep this much longer than earlier reps is slow
const STALL_RATIO = 1.6;          // a rep in progress this much longer (and...)
const STALL_MIN_EXTRA_SEC = 1.5;  // ...at least this much longer) is stalling
const STEADY_WINDOW = 3;          // "steady" = the last N reps...
const STEADY_TOLERANCE = 0.15;    // ...all within this fraction of their mean
const VELOCITY_WELL = 0.92;       // velocity ratio at or above: still at full speed
const VELOCITY_SLOW = 0.85;       // below: clearly slower
const FINAL_ZONE = 2;             // the last N reps of a set are the "final reps"
const COOLDOWN_SEC = 6.0;         // minimum gap between lines...
const FINAL_COOLDOWN_SEC = 2.5;   // ...shorter for the final reps
const FATIGUED_LEVELS = new Set(['high', 'critical']);

const mean = (v) => v.reduce((a, b) => a + b, 0) / v.length;
function median(v) {
    const s = [...v].sort((a, b) => a - b), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
const pct = (r) => `${Math.round(r * 100)}%`;

export class EncouragementCoach {
    /**
     * scriptLines: [{id, text, state, remaining?}]
     * clock: () => seconds (wall clock)
     */
    constructor(scriptLines, { enabled = true, clock = () => Date.now() / 1000 } = {}) {
        this.scriptLines = scriptLines;
        this.enabled = enabled;
        this.clock = clock;
        this.onFire = null;
        this.triggerId = 0;
        this.message = null;
        this.situation = null;
        this.phraseId = null;
        this.reason = '';
        this._lineTurn = {};
        this._resetSetState(-1);
        this._lastFiredAt = 0.0;
    }

    _resetSetState(setNumber) {
        this._setNumber = setNumber;
        this._wellFired = false;
        this._finalFiredFor = new Set();   // remaining-rep counts already encouraged
        this._slowFiredForRep = -1;        // rep index we last said "slowing" on
    }

    reset() {
        this._resetSetState(-1);
        // Every workout starts the line rotation over, so a session in the human
        // condition and one in the AI condition hear the same wording in the same order
        this._lineTurn = {};
        this._lastFiredAt = 0.0;
        this.message = null;
        this.situation = null;
        this.phraseId = null;
        this.reason = '';
    }

    setEnabled(enabled) {
        this.enabled = enabled;
        if (!enabled) this.message = null;
    }

    /** Decide whether the participant's current performance calls for a line. */
    maybeTrigger({ currentReps, repGoal, currentSet, fatigueScore = 100, fatigueLevel = 'fresh',
                   fatigueSignals = null, repDurations = [], currentRepElapsed = 0.0 }) {
        if (!this.enabled || repGoal <= 0) return false;
        if (currentSet !== this._setNumber) this._resetSetState(currentSet);

        const durations = repDurations.filter((d) => d && d > 0);
        const remaining = repGoal - currentReps;
        const inFinalZone = remaining >= 1 && remaining <= Math.min(FINAL_ZONE, repGoal - 1);
        const velRatio = velocityRatio(fatigueSignals);
        const now = this.clock();
        const sinceLast = now - this._lastFiredAt;
        const [paceSlow, paceNote] = detectSlowing(durations, currentRepElapsed);
        const fatigued = FATIGUED_LEVELS.has(fatigueLevel);

        let state = null, reason = '';

        // 1. Struggling with the final reps
        if (inFinalZone && !this._finalFiredFor.has(remaining) && sinceLast >= FINAL_COOLDOWN_SEC
                && (fatigued || paceSlow)) {
            this._finalFiredFor.add(remaining);
            state = STRUGGLING_FINAL;
            reason = paceNote || `fatigue ${fatigueLevel} (${fatigueScore}%)`;
        // 2. Slowing down - at most once per rep
        } else if (sinceLast >= COOLDOWN_SEC && !inFinalZone && this._slowFiredForRep !== currentReps) {
            if (paceSlow) reason = paceNote;
            else if (fatigueLevel === 'moderate' || fatigued) reason = `fatigue ${fatigueLevel} (${fatigueScore}%)`;
            else if (velRatio !== null && velRatio < VELOCITY_SLOW) reason = `rep velocity at ${pct(velRatio)} of the first reps`;
            if (reason) {
                this._slowFiredForRep = currentReps;
                state = SLOWING_DOWN;
            }
        }

        // 3. Performing well - once per set
        if (state === null && sinceLast >= COOLDOWN_SEC && !inFinalZone && !this._wellFired
                && currentReps >= STEADY_WINDOW && (fatigueLevel === 'fresh' || fatigueLevel === 'warming_up')
                && !paceSlow && isSteady(durations) && (velRatio === null || velRatio >= VELOCITY_WELL)) {
            this._wellFired = true;
            state = PERFORMING_WELL;
            const recent = durations.slice(-STEADY_WINDOW);
            reason = `last ${recent.length} reps at ${mean(recent).toFixed(1)}s each, fatigue ${fatigueScore}%`;
        }

        if (state === null) return false;
        this._fire(state, reason, now, { remaining, set_number: currentSet, rep: currentReps,
                    fatigue_score: fatigueScore, fatigue_level: fatigueLevel, velocity_ratio: velRatio });
        return true;
    }

    /** The set's rep goal was just reached (called from the frame loop). */
    onSetComplete({ setNumber, fatigueScore = 100, fatigueLevel = 'fresh', reps = 0 }) {
        if (!this.enabled) return;
        this._fire(SET_COMPLETE, `set ${setNumber} done`, this.clock(), { remaining: 0, set_number: setNumber,
                    rep: reps, fatigue_score: fatigueScore, fatigue_level: fatigueLevel, velocity_ratio: null });
        // The next poll belongs to the next set; don't let it re-fire this one's lines
        this._resetSetState(setNumber + 1);
    }

    _pickLine(state, remaining) {
        let lines = this.scriptLines.filter((l) => l.state === state);
        if (!lines.length) return null;
        // Lines written for a specific number of remaining reps win when they match
        const counted = lines.filter((l) => l.remaining === remaining);
        if (counted.length) return counted[0];
        const general = lines.filter((l) => l.remaining === undefined || l.remaining === null);
        if (general.length) lines = general;
        // Rotate through the state's lines so the same one isn't heard every set
        const turn = this._lineTurn[state] || 0;
        this._lineTurn[state] = turn + 1;
        return lines[turn % lines.length];
    }

    _fire(state, reason, now, context) {
        const line = this._pickLine(state, context.remaining ?? 0);
        if (!line) return;
        this._lastFiredAt = now;
        this.triggerId += 1;
        this.situation = state;
        this.phraseId = line.id;
        this.message = line.text;
        this.reason = reason;
        const event = { trigger_id: this.triggerId, unix_ms: Math.round(now * 1000), state,
                        phrase_id: line.id, text: line.text, reason, ...context };
        console.log(`[Encouragement] ${state}: ${line.text} (${reason})`);
        if (this.onFire) {
            try { this.onFire(event); } catch (e) { console.error('[Encouragement] onFire failed:', e); }
        }
    }

    getStatus() {
        return {
            encouragement_enabled: this.enabled,
            encouragement_message: this.enabled ? this.message : null,
            encouragement_situation: this.situation,
            encouragement_phrase_id: this.phraseId,
            encouragement_reason: this.reason,
            encouragement_trigger_id: this.triggerId,
        };
    }
}

function velocityRatio(signals) {
    const vel = signals && typeof signals === 'object' ? signals.velocity : null;
    return vel && typeof vel === 'object' && typeof vel.ratio === 'number' ? vel.ratio : null;
}

/** [isSlow, note]: a rep stalling right now, or a just-completed rep well below the usual pace. */
function detectSlowing(durations, currentRepElapsed) {
    if (durations.length < MIN_BASELINE_REPS) return [false, ''];
    const baseline = median(durations);
    const stallLimit = Math.max(baseline * STALL_RATIO, baseline + STALL_MIN_EXTRA_SEC);
    if (currentRepElapsed > stallLimit) {
        return [true, `current rep ${currentRepElapsed.toFixed(1)}s vs usual ${baseline.toFixed(1)}s`];
    }
    if (durations.length >= MIN_BASELINE_REPS + 1) {
        const earlier = median(durations.slice(0, -1));
        const last = durations[durations.length - 1];
        if (last > earlier * SLOW_RATIO) return [true, `last rep ${last.toFixed(1)}s vs usual ${earlier.toFixed(1)}s`];
    }
    return [false, ''];
}

function isSteady(durations) {
    if (durations.length < STEADY_WINDOW) return false;
    const recent = durations.slice(-STEADY_WINDOW);
    const m = mean(recent);
    return recent.every((d) => Math.abs(d - m) <= m * STEADY_TOLERANCE);
}
