// Exercise engine: finite state machine, rep counting, form feedback, form
// score and the on-video overlays. Port of exercises/base_exercise.py and
// exercises/engine.py from the local app, driven by the same definitions
// (data/exercises.json is built from exercises/definitions/*.yaml).
//
// Differences from the Python version (see README "Differences"):
// - Angle smoothing keeps a separate history per angle. The Python version
//   shared one history between all angles of an exercise, which mixed e.g.
//   the plank's body-line and arm angles together.
// - A duration exercise whose definition names no hold_state (wall sit) holds
//   in its counter.trigger_state instead of a "hold" state it doesn't have.

import { evaluate } from './expr.js';
import { FatigueDetector, MIN_REPS_FOR_ANALYSIS } from './fatigue.js';

export const LANDMARK_MAP = {
    nose: 0,
    left_shoulder: 11, right_shoulder: 12,
    left_elbow: 13, right_elbow: 14,
    left_wrist: 15, right_wrist: 16,
    left_hip: 23, right_hip: 24,
    left_knee: 25, right_knee: 26,
    left_ankle: 27, right_ankle: 28,
};

const REST_STATES = new Set(['start', 'flex']);

// The definitions' colours are OpenCV BGR
const bgr = (c, fallback = [0, 255, 0]) => {
    const [b, g, r] = Array.isArray(c) ? c : fallback;
    return `rgb(${r},${g},${b})`;
};

function angleBetween(a, b, c) {
    const bax = a[0] - b[0], bay = a[1] - b[1];
    const bcx = c[0] - b[0], bcy = c[1] - b[1];
    const cos = (bax * bcx + bay * bcy) / (Math.hypot(bax, bay) * Math.hypot(bcx, bcy) + 1e-6);
    return Math.acos(Math.min(1, Math.max(-1, cos))) * 180 / Math.PI;
}

function safeEval(condition, context, label) {
    try {
        return Boolean(evaluate(condition, context));
    } catch (e) {
        if (!(e instanceof ReferenceError)) console.warn(`Condition error (${label}): ${e.message}`);
        return false;
    }
}

export class BaseExercise {
    constructor(config, clock) {
        this.clock = clock;
        this.name = config.name;
        this.displayName = config.display_name || this.name.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
        this.type = config.type || 'repetition';
        this.angles = config.angles || {};
        this.states = config.states || {};
        this.stateOrder = config.state_order || Object.keys(this.states);
        this.counterRule = config.counter || {};
        this.feedbackRules = config.feedback || {};
        this.visualization = config.visualization || {};
        this.stateDebounceFrames = Math.max(1, config.state_debounce_frames ?? 3);
        this.minRepDuration = config.min_rep_duration ?? 0.5;
        const calibration = config.calibration || {};
        this.calibrationEnabled = calibration.enabled ?? false;
        this.calibrationReps = calibration.reps ?? 3;
        const smoothing = config.smoothing || {};
        this.smoothingEnabled = smoothing.enabled ?? false;
        this.smoothingWindow = smoothing.window ?? 5;
        const formCfg = config.form_score || {};
        this.idealAngles = formCfg.ideal_angles || {};
        this.tempoRange = formCfg.tempo_range || { min: 1.0, max: 3.0 };

        const fatigueCfg = config.fatigue_detection || {};
        let primaryKey = fatigueCfg.primary_angle || 'primary';
        const angleNames = Object.keys(this.angles);
        if (!(primaryKey in this.angles) && angleNames.length) primaryKey = angleNames[0];
        this.fatigueDetector = new FatigueDetector({ primaryAngleKey: primaryKey });
        this.fatiguePrimaryKey = primaryKey;
        this.reset();
    }

    reset() {
        this.currentState = null;
        this.prevState = null;
        this.counter = 0;
        this.counterLeft = 0;
        this.counterRight = 0;
        this.lastCountTime = 0;
        this.angleHistory = {};
        this.computedAngles = {};
        this._rawCandidate = null;
        this._rawStreak = 0;
        this.calibrationData = { max_angles: [], min_angles: [] };
        this.isCalibrated = false;
        this.repStartTime = null;
        this.repDurations = [];
        this.repFormScores = [];
        this.currentFormScore = 100;
        this.avgFormScore = 100;
        this.activeFeedbackCount = 0;
        this.fatigueDetector.reset();
    }

    landmarkCoords(landmarks, point, w, h) {
        const idx = LANDMARK_MAP[point];
        if (idx === undefined) throw new Error(`Unknown landmark: ${point}`);
        const lm = landmarks[idx];
        return [Math.trunc(lm.x * w), Math.trunc(lm.y * h)];
    }

    computeAngle(landmarks, name, w, h) {
        const def = this.angles[name];
        const [p1, p2, p3] = def.points.map((p) => this.landmarkCoords(landmarks, p, w, h));
        let angle = angleBetween(p1, p2, p3);
        if (this.smoothingEnabled) {
            const hist = (this.angleHistory[name] ||= []);
            hist.push(angle);
            if (hist.length > this.smoothingWindow) hist.shift();
            angle = hist.reduce((a, b) => a + b, 0) / hist.length;
        }
        this.computedAngles[name] = angle;
        return angle;
    }

    computeAllAngles(landmarks, w, h) {
        this.computedAngles = {};
        for (const name of Object.keys(this.angles)) this.computeAngle(landmarks, name, w, h);
        return this.computedAngles;
    }

    getContext(landmarks, w, h) {
        const ctx = {};
        for (const [name, value] of Object.entries(this.computedAngles)) {
            ctx[`${name}_angle`] = value;
            if (name === 'primary') ctx.angle = value;
        }
        for (const point of Object.keys(LANDMARK_MAP)) {
            const [x, y] = this.landmarkCoords(landmarks, point, w, h);
            ctx[`${point}_x`] = x;
            ctx[`${point}_y`] = y;
        }
        return ctx;
    }

    _rawState(context) {
        for (const name of this.stateOrder) {
            const cond = (this.states[name] || {}).condition ?? 'False';
            if (safeEval(cond, context, `state ${name}`)) return name;
        }
        return null;
    }

    updateState(context) {
        this.prevState = this.currentState;
        this.currentState = this._debounce(this._rawState(context));
        return this.currentState;
    }

    // A new raw state must hold for state_debounce_frames frames before it's committed
    _debounce(raw) {
        if (raw === null) return this.currentState;
        if (raw === this._rawCandidate) this._rawStreak += 1;
        else { this._rawCandidate = raw; this._rawStreak = 1; }
        if (this.currentState === null || this._rawStreak >= this.stateDebounceFrames) return raw;
        return this.currentState;
    }

    updateCounter() {
        const trigger = this.counterRule.trigger_state;
        const from = this.counterRule.from_state;
        const now = this.clock();
        const changed = this.prevState !== this.currentState;
        const reached = this.currentState === trigger;
        const fromValid = from ? this.prevState === from : true;
        const timeValid = now - this.lastCountTime >= this.minRepDuration;
        if (changed && reached && fromValid && timeValid) {
            this.counter += 1;
            this.lastCountTime = now;
            if (this.calibrationEnabled && !this.isCalibrated) this._collectCalibration();
            return true;
        }
        return false;
    }

    checkFeedback(context) {
        const out = [];
        for (const [name, def] of Object.entries(this.feedbackRules)) {
            if (safeEval(def.condition ?? 'False', context, `feedback ${name}`)) {
                out.push({ name, message: def.message ?? 'Form warning', severity: def.severity ?? 'warning' });
            }
        }
        return out;
    }

    calculateFormScore(context, feedback) {
        let score = 100;
        score -= Math.min(this._anglePenalty(context), 40);
        score -= Math.min(this._tempoPenalty(), 30);
        score -= Math.min(feedback.length * 10, 30);
        score = Math.max(0, Math.min(100, score));
        this.currentFormScore = score;
        this.activeFeedbackCount = feedback.length;
        return score;
    }

    _anglePenalty(context) {
        const entries = Object.entries(this.idealAngles);
        if (!entries.length) return 0;
        let total = 0, count = 0;
        for (const [name, ideal] of entries) {
            const value = context[`${name}_angle`] || context.angle || 0;
            if (value) { total += (Math.abs(value - ideal) / 10) * 5; count += 1; }
        }
        return count ? Math.trunc(total / count) : 0;
    }

    _tempoPenalty() {
        if (!this.repDurations.length) return 0;
        const last = this.repDurations[this.repDurations.length - 1];
        const min = this.tempoRange.min ?? 1.0, max = this.tempoRange.max ?? 3.0;
        if (last < min) return Math.trunc((min - last) / 0.5 * 15);
        if (last > max) return Math.trunc((last - max) * 10);
        return 0;
    }

    startRepTracking() {
        this.repStartTime = this.clock();
        this.fatigueDetector.startRep(this.repStartTime);
    }

    endRepTracking() {
        if (this.repStartTime) {
            const now = this.clock();
            const duration = now - this.repStartTime;
            this.repDurations.push(duration);
            this.fatigueDetector.completeRep(duration, now);
            this.repStartTime = null;
            this.repFormScores.push(this.currentFormScore);
            this.avgFormScore = Math.trunc(this.repFormScores.reduce((a, b) => a + b, 0) / this.repFormScores.length);
        }
    }

    updateFatigueFrame(inMovement) {
        const angle = this.computedAngles[this.fatiguePrimaryKey];
        if (angle !== undefined && angle !== null) this.fatigueDetector.updateFrame(angle, this.clock(), inMovement);
    }

    formGrade(score = this.currentFormScore) {
        if (score >= 90) return 'A';
        if (score >= 80) return 'B';
        if (score >= 70) return 'C';
        if (score >= 60) return 'D';
        return 'F';
    }

    formColor(score = this.currentFormScore) {
        if (score >= 90) return 'rgb(0,255,0)';
        if (score >= 80) return 'rgb(255,255,0)';
        if (score >= 70) return 'rgb(255,165,0)';
        if (score >= 60) return 'rgb(255,100,0)';
        return 'rgb(255,0,0)';
    }

    _collectCalibration() {
        if (!('primary' in this.computedAngles)) return;
        const angle = this.computedAngles.primary;
        if (['down', 'bottom'].includes(this.currentState)) this.calibrationData.min_angles.push(angle);
        else if (['up', 'top', 'start'].includes(this.currentState)) this.calibrationData.max_angles.push(angle);
        if (this.calibrationData.min_angles.length >= this.calibrationReps
            && this.calibrationData.max_angles.length >= this.calibrationReps) this.isCalibrated = true;
    }

    getStatus() {
        return {
            name: this.name,
            display_name: this.displayName,
            counter: this.counter,
            current_state: this.currentState,
            angles: { ...this.computedAngles },
            is_calibrated: this.isCalibrated,
            form_score: this.currentFormScore,
            avg_form_score: this.avgFormScore,
            form_grade: this.formGrade(),
            rep_durations: [...this.repDurations],
            current_rep_elapsed: this.repStartTime ? this.clock() - this.repStartTime : 0.0,
            ...this.fatigueDetector.getStatus(),
        };
    }
}

export class BilateralExercise extends BaseExercise {
    constructor(config, clock) {
        super(config, clock);
        this.sides = config.sides || ['left', 'right'];
        this.activeSide = null;
    }

    reset() {
        super.reset();
        this.currentStateLeft = null;
        this.currentStateRight = null;
        this.prevStateLeft = null;
        this.prevStateRight = null;
        this.lastCountTimeLeft = 0;
        this.lastCountTimeRight = 0;
        this._sideRaw = { left: { candidate: null, streak: 0 }, right: { candidate: null, streak: 0 } };
    }

    setActiveSide(side) {
        this.activeSide = side === 'left' || side === 'right' ? side : null;
    }

    computeBilateralAngles(landmarks, w, h) {
        for (const side of this.sides) {
            const def = this.angles[side];
            if (def) {
                const [p1, p2, p3] = def.points.map((p) => this.landmarkCoords(landmarks, p, w, h));
                this.computedAngles[`${side}_angle`] = angleBetween(p1, p2, p3);
            }
        }
    }

    _sideDebounce(raw, side) {
        const current = side === 'left' ? this.currentStateLeft : this.currentStateRight;
        if (raw === null) return current;
        const s = this._sideRaw[side];
        if (raw === s.candidate) s.streak += 1;
        else { s.candidate = raw; s.streak = 1; }
        if (current === null || s.streak >= this.stateDebounceFrames) return raw;
        return current;
    }

    updateBilateralState(context) {
        this.prevStateLeft = this.currentStateLeft;
        this.prevStateRight = this.currentStateRight;
        if (this.activeSide === null || this.activeSide === 'left') {
            const raw = this._rawState({ ...context, angle: context.left_angle ?? 0 });
            this.currentStateLeft = this._sideDebounce(raw, 'left');
        }
        if (this.activeSide === null || this.activeSide === 'right') {
            const raw = this._rawState({ ...context, angle: context.right_angle ?? 0 });
            this.currentStateRight = this._sideDebounce(raw, 'right');
        }
    }

    updateBilateralCounter() {
        const trigger = this.counterRule.trigger_state;
        const from = this.counterRule.from_state;
        const now = this.clock();
        let left = false, right = false;
        if (this.activeSide === null || this.activeSide === 'left') {
            const fromValid = from ? this.prevStateLeft === from : true;
            if (this.prevStateLeft !== this.currentStateLeft && this.currentStateLeft === trigger
                && fromValid && now - this.lastCountTimeLeft >= this.minRepDuration) {
                this.counterLeft += 1;
                this.lastCountTimeLeft = now;
                left = true;
            }
        }
        if (this.activeSide === null || this.activeSide === 'right') {
            const fromValid = from ? this.prevStateRight === from : true;
            if (this.prevStateRight !== this.currentStateRight && this.currentStateRight === trigger
                && fromValid && now - this.lastCountTimeRight >= this.minRepDuration) {
                this.counterRight += 1;
                this.lastCountTimeRight = now;
                right = true;
            }
        }
        this.counter = this.counterLeft + this.counterRight;
        return [left, right];
    }

    getStatus() {
        return {
            ...super.getStatus(),
            counter_left: this.counterLeft,
            counter_right: this.counterRight,
            state_left: this.currentStateLeft,
            state_right: this.currentStateRight,
        };
    }
}

export class DurationExercise extends BaseExercise {
    constructor(config, clock) {
        super(config, clock);
        this.targetDuration = config.target_duration ?? 30;
        this.holdState = config.hold_state
            ?? ('hold' in this.states ? 'hold' : (config.counter || {}).trigger_state ?? 'hold');
    }

    reset() {
        super.reset();
        this.currentDuration = 0;
        this.holdStartTime = null;
        this.isHolding = false;
    }

    updateDuration(context) {
        this.updateState(context);
        if (this.currentState === this.holdState) {
            if (!this.isHolding) {
                this.holdStartTime = this.clock();
                this.isHolding = true;
            } else {
                this.currentDuration = this.clock() - this.holdStartTime;
            }
        } else {
            this.isHolding = false;
            if (this.currentDuration >= this.targetDuration) this.counter += 1;
            this.currentDuration = 0;
        }
        return this.currentDuration;
    }

    getStatus() {
        return {
            ...super.getStatus(),
            current_duration: this.currentDuration,
            target_duration: this.targetDuration,
            is_holding: this.isHolding,
        };
    }
}

export function createExercise(config, clock) {
    if ((config.type || 'repetition') === 'duration') return new DurationExercise(config, clock);
    if (config.bilateral) return new BilateralExercise(config, clock);
    return new BaseExercise(config, clock);
}

/** High-level API used by the workout loop: process a frame, draw overlays. */
export class ExerciseEngine {
    constructor(definitions, clock = () => Date.now() / 1000) {
        this.definitions = definitions; // {name: {config, info}}
        this.clock = clock;
        this.exercise = null;
        this.exerciseName = null;
        this.info = {};
        this._lastActiveSide = 'left';
    }

    setExercise(name) {
        const def = this.definitions[name];
        if (!def) return false;
        this.exercise = createExercise(def.config, this.clock);
        this.exerciseName = name;
        this.info = def.info;
        this._lastActiveSide = 'left';
        return true;
    }

    setActiveSide(side) {
        if (this.exercise instanceof BilateralExercise) {
            this.exercise.setActiveSide(side);
            if (side === 'left' || side === 'right') this._lastActiveSide = side;
        }
    }

    reset() { if (this.exercise) this.exercise.reset(); }
    getCounter() { return this.exercise ? this.exercise.counter : 0; }
    getStatus() { return this.exercise ? this.exercise.getStatus() : {}; }

    /** Angle keys of the rep CSV's angle_* columns (as the local app's RepCSVLogger). */
    csvAngleKeys() {
        const ex = this.exercise;
        if (ex instanceof BilateralExercise) return ex.sides.map((s) => `${s}_angle`);
        return Object.keys(ex.angles);
    }

    processFrame(landmarks, w, h, facialStatus) {
        if (!this.exercise || !landmarks) return { success: false, error: 'No exercise or landmarks' };
        let result = { success: true, exercise_name: this.exerciseName, counter: 0, state: null,
                       angles: {}, feedback: [], counted: false };
        try {
            if (facialStatus && Object.keys(facialStatus).length) this.exercise.fatigueDetector.updateFacialFatigue(facialStatus);
            if (this.exercise instanceof BilateralExercise) result = this._processBilateral(landmarks, w, h, result);
            else if (this.exercise instanceof DurationExercise) result = this._processDuration(landmarks, w, h, result);
            else result = this._processStandard(landmarks, w, h, result);
        } catch (e) {
            result.success = false;
            result.error = String(e);
            console.error('Exercise processing error:', e);
        }
        return result;
    }

    _processStandard(landmarks, w, h, result) {
        const ex = this.exercise;
        ex.computeAllAngles(landmarks, w, h);
        const context = ex.getContext(landmarks, w, h);
        const prev = ex.currentState;
        ex.updateState(context);
        if (prev === 'start' && ex.currentState === 'descent') ex.startRepTracking();
        const counted = ex.updateCounter();
        const feedback = ex.checkFeedback(context);
        const inMovement = ex.currentState !== null && !REST_STATES.has(ex.currentState);
        ex.updateFatigueFrame(inMovement);
        const formScore = ex.calculateFormScore(context, feedback);
        if (counted) {
            ex.endRepTracking();
            result.rep_completed = this._repRecord('both');
        }
        return Object.assign(result, {
            counter: ex.counter, state: ex.currentState, angles: { ...ex.computedAngles }, feedback, counted,
            form_score: formScore, avg_form_score: ex.avgFormScore, form_grade: ex.formGrade(),
            ...ex.fatigueDetector.getStatus(),
        });
    }

    _processBilateral(landmarks, w, h, result) {
        const ex = this.exercise;
        const includeLeft = ex.activeSide === null || ex.activeSide === 'left';
        const includeRight = ex.activeSide === null || ex.activeSide === 'right';
        ex.computeBilateralAngles(landmarks, w, h);
        const context = ex.getContext(landmarks, w, h);
        context.left_angle = ex.computedAngles.left_angle ?? 0;
        context.right_angle = ex.computedAngles.right_angle ?? 0;
        const la = context.left_angle, ra = context.right_angle;
        if (ex.activeSide === 'left') { context.angle = la; context.angle_min = la; }
        else if (ex.activeSide === 'right') { context.angle = ra; context.angle_min = ra; }
        else { context.angle = Math.max(la, ra); context.angle_min = Math.min(la, ra); }

        ex.updateBilateralState(context);
        const [leftCounted, rightCounted] = ex.updateBilateralCounter();

        const pl = ex.prevStateLeft, pr = ex.prevStateRight;
        const leftStarted = includeLeft && (pl === null || REST_STATES.has(pl))
            && ex.currentStateLeft && !REST_STATES.has(ex.currentStateLeft);
        const rightStarted = includeRight && (pr === null || REST_STATES.has(pr))
            && ex.currentStateRight && !REST_STATES.has(ex.currentStateRight);
        if (leftStarted || rightStarted) ex.startRepTracking();

        const primary = ex.activeSide === 'left' ? la : ex.activeSide === 'right' ? ra : (la + ra) / 2;
        if (primary) ex.computedAngles[ex.fatiguePrimaryKey] = primary;
        const inMovement = (includeLeft && ex.currentStateLeft !== null && !REST_STATES.has(ex.currentStateLeft))
            || (includeRight && ex.currentStateRight !== null && !REST_STATES.has(ex.currentStateRight));
        ex.updateFatigueFrame(inMovement);

        if (leftCounted || rightCounted) {
            ex.endRepTracking();
            const side = leftCounted && !rightCounted ? 'left' : rightCounted && !leftCounted ? 'right' : 'both';
            result.rep_completed = this._repRecord(side);
        }
        context.counter_left = ex.counterLeft;
        context.counter_right = ex.counterRight;
        const feedback = ex.checkFeedback(context);
        const formScore = ex.calculateFormScore(context, feedback);
        return Object.assign(result, {
            counter: ex.counter, counter_left: ex.counterLeft, counter_right: ex.counterRight,
            state_left: ex.currentStateLeft, state_right: ex.currentStateRight,
            angles: { ...ex.computedAngles }, feedback, counted: leftCounted || rightCounted,
            form_score: formScore, avg_form_score: ex.avgFormScore, form_grade: ex.formGrade(),
            ...ex.fatigueDetector.getStatus(),
        });
    }

    _processDuration(landmarks, w, h, result) {
        const ex = this.exercise;
        ex.computeAllAngles(landmarks, w, h);
        const context = ex.getContext(landmarks, w, h);
        const duration = ex.updateDuration(context);
        const feedback = ex.checkFeedback(context);
        return Object.assign(result, {
            counter: ex.counter, state: ex.currentState, current_duration: duration,
            target_duration: ex.targetDuration, is_holding: ex.isHolding,
            angles: { ...ex.computedAngles }, feedback,
        });
    }

    _repRecord(side) {
        const record = this.exercise.fatigueDetector.getLastRep();
        record.side = side;
        record.angles = { ...this.exercise.computedAngles };
        return record;
    }

    // ------------------------------------------------------------------ //
    // Drawing (canvas 2D, same content as the OpenCV overlays)
    // ------------------------------------------------------------------ //

    drawVisualization(g, landmarks, w, h) {
        const ex = this.exercise;
        if (!ex || !landmarks) return;
        const viz = ex.visualization || {};
        const coords = (p) => ex.landmarkCoords(landmarks, p, w, h);
        if (ex instanceof BilateralExercise && (viz.bilateral_lines || viz.bilateral_circles)) {
            this._drawBilateral(g, coords, viz);
        } else {
            for (const line of viz.lines || []) {
                try {
                    const [a, b] = [coords(line.points[0]), coords(line.points[1])];
                    g.strokeStyle = bgr(line.color);
                    g.lineWidth = line.thickness ?? 2;
                    g.beginPath(); g.moveTo(...a); g.lineTo(...b); g.stroke();
                } catch { /* unknown landmark */ }
            }
            for (const circle of viz.circles || []) {
                try {
                    const c = coords(circle.point);
                    g.fillStyle = bgr(circle.color);
                    g.beginPath(); g.arc(c[0], c[1], circle.radius ?? 5, 0, Math.PI * 2); g.fill();
                } catch { /* unknown landmark */ }
            }
        }
        for (const label of viz.angle_display || []) {
            try {
                const pos = coords(label.position);
                const off = label.offset || [10, -10];
                const value = Math.trunc(ex.computedAngles[label.angle] ?? 0);
                text(g, `${label.label || 'Angle'}: ${value}`, pos[0] + off[0], pos[1] + off[1], { size: 16, color: '#fff', shadow: true });
            } catch { /* unknown landmark */ }
        }
    }

    _drawBilateral(g, coords, viz) {
        const side = this._activeSide(viz);
        let anchor = null;
        for (const line of viz.bilateral_lines || []) {
            try {
                const a = coords(`${side}_${line.points[0]}`), b = coords(`${side}_${line.points[1]}`);
                g.strokeStyle = bgr(line.color);
                g.lineWidth = line.thickness ?? 2;
                g.beginPath(); g.moveTo(...a); g.lineTo(...b); g.stroke();
            } catch { /* unknown landmark */ }
        }
        for (const circle of viz.bilateral_circles || []) {
            try {
                const c = coords(`${side}_${circle.point}`);
                g.fillStyle = bgr(circle.color);
                g.beginPath(); g.arc(c[0], c[1], circle.radius ?? 5, 0, Math.PI * 2); g.fill();
                anchor = anchor || c;
            } catch { /* unknown landmark */ }
        }
        if (anchor) text(g, `${side[0].toUpperCase()}${side.slice(1)} arm`, anchor[0] - 10, anchor[1] - 25, { size: 18, color: '#fff', shadow: true });
    }

    _activeSide(viz) {
        const ex = this.exercise;
        if (ex.activeSide === 'left' || ex.activeSide === 'right') return (this._lastActiveSide = ex.activeSide);
        const rest = viz.rest_state;
        const left = ex.currentStateLeft !== null && ex.currentStateLeft !== rest;
        const right = ex.currentStateRight !== null && ex.currentStateRight !== rest;
        if (left && !right) this._lastActiveSide = 'left';
        else if (right && !left) this._lastActiveSide = 'right';
        return this._lastActiveSide;
    }

    drawStatus(g, repGoal, setsGoal, setsCompleted) {
        const ex = this.exercise;
        if (!ex) return;
        const lines = [
            [`Exercise: ${this.info.name || this.exerciseName}`, '#0e1d76'],
            [`Reps Goal: ${repGoal || 'Until failure'}`, '#0e1d76'],
            [`Sets Goal: ${setsGoal}`, '#0e1d76'],
            [`Current Set: ${setsCompleted + 1}`, '#0e1d76'],
        ];
        lines.forEach(([t, bg], i) => label(g, t, 40, 30 + i * 32, { bg, size: 20 }));
        label(g, `Count: ${ex.counter}`, 40, 170, { bg: '#c0c0c0', color: '#000', size: 28 });
        const state = ex.currentState || null;
        label(g, `Stage: ${state ? state[0].toUpperCase() + state.slice(1) : 'Ready'}`, 40, 214, { bg: '#c0c0c0', color: '#000', size: 20 });
        if (ex instanceof BilateralExercise) {
            label(g, `Left: ${ex.counterLeft} | Right: ${ex.counterRight}`, 40, 250, { bg: '#c0c0c0', color: '#000', size: 20 });
        }
        if (ex instanceof DurationExercise) {
            label(g, `Hold: ${Math.trunc(ex.currentDuration)}/${ex.targetDuration}s`, 40, 250, { bg: '#c0c0c0', color: '#000', size: 20 });
        }
    }

    drawFormScore(g, w) {
        const ex = this.exercise;
        if (!ex) return;
        const score = ex.currentFormScore, color = ex.formColor();
        const x = w - 190, y = 10;
        g.fillStyle = 'rgb(50,50,50)'; g.fillRect(x, y, 180, 140);
        g.strokeStyle = color; g.lineWidth = 2; g.strokeRect(x, y, 180, 140);
        text(g, 'FORM SCORE', x + 10, y + 22, { size: 14, color: '#c8c8c8' });
        text(g, String(score), x + 28, y + 88, { size: 56, color, bold: true });
        text(g, ex.formGrade(), x + 122, y + 88, { size: 42, color, bold: true });
        text(g, `Avg: ${ex.avgFormScore}`, x + 10, y + 116, { size: 16, color: '#c8c8c8' });
        g.fillStyle = 'rgb(100,100,100)'; g.fillRect(x + 10, y + 124, 150, 8);
        g.fillStyle = color; g.fillRect(x + 10, y + 124, Math.trunc(score / 100 * 150), 8);
    }

    drawFatigue(g, h) {
        const ex = this.exercise;
        if (!ex) return;
        const fd = ex.fatigueDetector, s = fd.getStatus(), color = fd.overlayColor();
        const x = 20, y = h - 130;
        g.fillStyle = 'rgb(40,40,40)'; g.fillRect(x - 8, y - 28, 300, 110);
        g.strokeStyle = color; g.lineWidth = 2; g.strokeRect(x - 8, y - 28, 300, 110);
        const level = s.fatigue_level.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
        text(g, `FATIGUE: ${s.fatigue_score}% (${level})`, x, y, { size: 18, color, bold: true });
        const sig = s.signals || {};
        if (sig.velocity) {
            const pct = (v) => `${Math.round((v ?? 1) * 100)}%`;
            text(g, `Vel ${pct(sig.velocity.ratio)} | ROM ${pct(sig.rom?.ratio)}`, x, y + 26, { size: 15, color: '#c8c8c8' });
            text(g, `Shake ${pct(sig.shakiness?.ratio)} | Pause ${pct(sig.pause?.ratio)}`, x, y + 48, { size: 15, color: '#c8c8c8' });
        } else if ((s.reps_analyzed ?? 0) < MIN_REPS_FOR_ANALYSIS) {
            text(g, `Baseline: ${s.reps_analyzed ?? 0}/${MIN_REPS_FOR_ANALYSIS} reps`, x, y + 26, { size: 15, color: '#b4b4b4' });
        }
        if (s.messages && s.messages.length) label(g, s.messages[0], x - 8, y + 86, { bg: 'rgb(120,60,60)', size: 14 });
    }

    drawFeedback(g, feedback, h) {
        let y = h - 180;
        for (const fb of feedback) {
            const bg = fb.severity === 'error' ? 'rgb(200,0,0)' : fb.severity === 'warning' ? 'rgb(255,165,0)' : 'rgb(0,200,200)';
            label(g, fb.message, 20, y - 26, { bg, size: 18 });
            y -= 36;
        }
    }
}

// --- small canvas helpers ---------------------------------------------------

export function text(g, str, x, y, { size = 16, color = '#fff', bold = false, shadow = false } = {}) {
    g.font = `${bold ? '700 ' : ''}${size}px Roboto, Arial, sans-serif`;
    g.textBaseline = 'alphabetic';
    if (shadow) { g.lineWidth = 3; g.strokeStyle = 'rgba(0,0,0,0.8)'; g.strokeText(str, x, y); }
    g.fillStyle = color;
    g.fillText(str, x, y);
}

/** Text on a filled box; (x, y) is the box's top-left corner. */
export function label(g, str, x, y, { bg = '#000', color = '#fff', size = 18, pad = 6 } = {}) {
    g.font = `${size}px Roboto, Arial, sans-serif`;
    const w = g.measureText(str).width;
    g.fillStyle = bg;
    g.fillRect(x, y, w + pad * 2, size + pad * 2);
    g.fillStyle = color;
    g.textBaseline = 'top';
    g.fillText(str, x + pad, y + pad + 1);
    g.textBaseline = 'alphabetic';
}
