// Real-time fatigue detection from movement quality signals.
// Port of exercises/fatigue_detector.py from the local app.
//
// Tracks per-rep and rolling metrics:
// - Rep velocity (ROM / rep duration)
// - Movement shakiness (angle jitter during the rep)
// - ROM reduction vs early-rep baseline
// - Longer pauses between reps
// Optionally blended with the facial fatigue score (30%) while a face is seen.

export const MIN_REPS_FOR_ANALYSIS = 3;

const round = (x, d) => { const f = 10 ** d; return Math.round(x * f) / f; };
const mean = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0);

export class FatigueDetector {
    constructor({ primaryAngleKey = 'primary', baselineReps = 2, comparisonReps = 3,
                  useFacialFatigue = true, facialWeight = 0.3 } = {}) {
        this.primaryAngleKey = primaryAngleKey;
        this.baselineReps = baselineReps;
        this.comparisonReps = comparisonReps;
        this.useFacialFatigue = useFacialFatigue;
        this.facialWeight = facialWeight;
        this.reset();
    }

    reset() {
        this._frameBuffer = [];          // [ts, angle], last 30
        this._repActive = false;
        this._repStartTime = null;
        this._repAngleMin = 180.0;
        this._repAngleMax = 0.0;
        this._repJitterSamples = [];
        this._lastRepEndTime = null;
        this._completedReps = [];
        this._liveShakiness = 0.0;
        this._fatigueScore = 100;
        this._fatigueLevel = 'fresh';
        this._signals = {};
        this._messages = [];
        this._facialFatigueScore = 100;
        this._facialFatigueLevel = 'fresh';
        this._facialSignals = {};
        this._facialMessages = [];
        this._faceDetected = false;
    }

    startRep(ts) {
        this._repActive = true;
        this._repStartTime = ts;
        this._repAngleMin = 180.0;
        this._repAngleMax = 0.0;
        this._repJitterSamples = [];
        if (this._lastRepEndTime !== null && this._completedReps.length) {
            this._completedReps[this._completedReps.length - 1].inter_rep_pause = ts - this._lastRepEndTime;
        }
    }

    updateFrame(primaryAngle, ts, inMovement = true) {
        this._frameBuffer.push([ts, primaryAngle]);
        if (this._frameBuffer.length > 30) this._frameBuffer.shift();
        if (!inMovement) return;

        if (this._repActive) {
            this._repAngleMin = Math.min(this._repAngleMin, primaryAngle);
            this._repAngleMax = Math.max(this._repAngleMax, primaryAngle);
        }
        const n = this._frameBuffer.length;
        if (n >= 3) {
            const [t0, a0] = this._frameBuffer[n - 3];
            const [t1, a1] = this._frameBuffer[n - 2];
            const [t2, a2] = this._frameBuffer[n - 1];
            const vel1 = (a1 - a0) / Math.max(t1 - t0, 1e-6);
            const vel2 = (a2 - a1) / Math.max(t2 - t1, 1e-6);
            const jitter = Math.abs(vel2 - vel1);
            if (this._repActive) this._repJitterSamples.push(jitter);
            this._liveShakiness = this._liveShakiness <= 0 ? jitter : 0.25 * jitter + 0.75 * this._liveShakiness;
        }
    }

    completeRep(repDuration, ts) {
        const rom = Math.max(this._repAngleMax - this._repAngleMin, 1.0);
        const velocity = rom / Math.max(repDuration, 0.3);
        const shakiness = this._repJitterSamples.length ? mean(this._repJitterSamples) : this._liveShakiness;

        let interRepPause = 0.0;
        const last = this._completedReps[this._completedReps.length - 1];
        if (last && !('inter_rep_pause' in last) && this._repStartTime && this._lastRepEndTime) {
            interRepPause = this._repStartTime - this._lastRepEndTime;
        }
        this._completedReps.push({ rom, velocity, shakiness, duration: repDuration, inter_rep_pause: interRepPause });
        this._repActive = false;
        this._lastRepEndTime = ts;
        this._repStartTime = null;
        this._updateAssessment();
    }

    updateFacialFatigue(facial) {
        if (!this.useFacialFatigue || !facial) return;
        this._facialFatigueScore = facial.facial_fatigue_score ?? 100;
        this._facialFatigueLevel = facial.facial_fatigue_level ?? 'fresh';
        this._facialSignals = facial.facial_signals ?? {};
        this._facialMessages = facial.facial_messages ?? [];
        this._faceDetected = Boolean(facial.face_detected);
        if (this._completedReps.length >= MIN_REPS_FOR_ANALYSIS) this._updateAssessment();
    }

    _updateAssessment() {
        const n = this._completedReps.length;
        if (n < MIN_REPS_FOR_ANALYSIS) {
            this._fatigueScore = 100;
            this._fatigueLevel = n === 0 ? 'fresh' : 'warming_up';
            this._signals = { reps_recorded: n, reps_needed: MIN_REPS_FOR_ANALYSIS };
            this._messages = n > 0 ? [`Collecting baseline (${n}/${MIN_REPS_FOR_ANALYSIS} reps)`] : [];
            return;
        }
        const baseline = this._completedReps.slice(0, this.baselineReps);
        const recent = this._completedReps.slice(-this.comparisonReps);
        const pick = (reps, k) => reps.map((r) => r[k]);
        const pauses = (reps) => reps.map((r) => r.inter_rep_pause).filter((p) => p > 0);

        const baseVel = mean(pick(baseline, 'velocity')), recVel = mean(pick(recent, 'velocity'));
        const baseRom = mean(pick(baseline, 'rom')), recRom = mean(pick(recent, 'rom'));
        const baseShake = mean(pick(baseline, 'shakiness')), recShake = mean(pick(recent, 'shakiness'));
        const basePause = mean(pauses(baseline)), recPause = mean(pauses(recent));

        const velRatio = baseVel > 0 ? recVel / baseVel : 1.0;
        const romRatio = baseRom > 0 ? recRom / baseRom : 1.0;
        const shakeRatio = baseShake > 0 ? recShake / baseShake : 1.0;
        const pauseRatio = basePause > 0 ? recPause / basePause : 1.0;

        const velScore = ratioToScore(velRatio, 1.0, 0.88, 0.72, true);
        const romScore = ratioToScore(romRatio, 1.0, 0.92, 0.82, true);
        const shakeScore = ratioToScore(shakeRatio, 1.0, 1.25, 1.6, false);
        const pauseScore = ratioToScore(pauseRatio, 1.0, 1.35, 1.8, false);

        const movementScore = Math.trunc(0.30 * velScore + 0.30 * romScore + 0.20 * shakeScore + 0.20 * pauseScore);
        this._fatigueScore = this.useFacialFatigue && this._faceDetected
            ? Math.trunc((1 - this.facialWeight) * movementScore + this.facialWeight * this._facialFatigueScore)
            : movementScore;
        this._fatigueLevel = scoreToLevel(this._fatigueScore);

        this._signals = {
            reps_recorded: n,
            velocity: { current_deg_per_sec: round(recVel, 1), baseline_deg_per_sec: round(baseVel, 1),
                        ratio: round(velRatio, 2), score: velScore },
            rom: { current_deg: round(recRom, 1), baseline_deg: round(baseRom, 1), ratio: round(romRatio, 2), score: romScore },
            shakiness: { current: round(recShake, 2), baseline: round(baseShake, 2), ratio: round(shakeRatio, 2),
                         score: shakeScore, live: round(this._liveShakiness, 2) },
            pause: { current_sec: round(recPause, 2), baseline_sec: round(basePause, 2), ratio: round(pauseRatio, 2), score: pauseScore },
        };
        if (this.useFacialFatigue) {
            this._signals.facial = {
                score: this._facialFatigueScore, level: this._facialFatigueLevel, face_detected: this._faceDetected,
                weight: this.facialWeight, movement_score: movementScore, ...this._facialSignals,
            };
        }
        this._messages = buildMessages(velRatio, romRatio, shakeRatio, pauseRatio, this._fatigueLevel);
        if (this.useFacialFatigue && this._faceDetected) {
            this._messages = this._messages.concat(this._facialMessages).slice(0, 3);
        }
    }

    getLastRep() {
        const last = this._completedReps[this._completedReps.length - 1];
        return last ? { ...last } : {};
    }

    getStatus() {
        return {
            fatigue_score: this._fatigueScore,
            fatigue_level: this._fatigueLevel,
            live_shakiness: round(this._liveShakiness, 2),
            reps_analyzed: this._completedReps.length,
            signals: this._signals,
            messages: this._messages,
        };
    }

    overlayColor() {
        const s = this._fatigueScore;
        if (s >= 75) return 'rgb(0,200,0)';
        if (s >= 50) return 'rgb(255,200,0)';
        if (s >= 30) return 'rgb(255,140,0)';
        return 'rgb(220,0,0)';
    }
}

export function ratioToScore(ratio, good, warn, bad, higherIsBetter) {
    if (higherIsBetter) {
        if (ratio >= good) return 100;
        if (ratio >= warn) return Math.trunc(70 + 30 * (ratio - warn) / (good - warn));
        if (ratio >= bad) return Math.trunc(35 + 35 * (ratio - bad) / (warn - bad));
        return Math.max(0, Math.trunc(35 * ratio / bad));
    }
    if (ratio <= good) return 100;
    if (ratio <= warn) return Math.trunc(70 + 30 * (warn - ratio) / (warn - good));
    if (ratio <= bad) return Math.trunc(35 + 35 * (bad - ratio) / (bad - warn));
    return Math.max(0, Math.trunc(35 * (2.0 - ratio) / (2.0 - bad)));
}

export function scoreToLevel(score) {
    if (score >= 75) return 'fresh';
    if (score >= 55) return 'moderate';
    if (score >= 35) return 'high';
    return 'critical';
}

function buildMessages(vel, rom, shake, pause, level) {
    const msgs = [];
    if (vel < 0.88) msgs.push('Rep velocity slowing - consider shorter rest or fewer reps');
    if (rom < 0.90) msgs.push('Range of motion decreasing - fatigue may limit depth');
    if (shake > 1.25) msgs.push('Movement becoming shakier - stabilize before next rep');
    if (pause > 1.35) msgs.push('Longer pauses between reps - take a set break soon');
    if (level === 'critical' && !msgs.length) msgs.push('High fatigue detected - end set or rest');
    else if (level === 'high' && msgs.length < 2) msgs.push('Fatigue building - monitor form closely');
    return msgs.slice(0, 3);
}
