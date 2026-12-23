// Facial fatigue from MediaPipe Face Landmarker landmarks, and the zoomed face
// panel. Port of face_estimation/facial_fatigue.py and face_tracker.py.
//
// Signals: eye aspect ratio (drooping eyelids), mouth aspect ratio (yawning),
// blink rate, head stability. The score feeds the movement fatigue score (30%)
// while a face is detected, as in the local app.

const LEFT_EYE = [33, 160, 158, 133, 153, 144];
const RIGHT_EYE = [362, 385, 387, 263, 373, 380];
const MOUTH = [61, 291, 0, 17, 78, 308];
const NOSE_TIP = 1;
export const FACE_OVAL = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288,
    397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136,
    172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109];
const POSE_FACE_INDICES = [0, 1, 2, 3, 4, 5, 6, 7, 8];

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const mean = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0);
const std = (v) => { const m = mean(v); return Math.sqrt(mean(v.map((x) => (x - m) ** 2))); };
const round = (x, d) => { const f = 10 ** d; return Math.round(x * f) / f; };
const pushMax = (arr, item, max) => { arr.push(item); if (arr.length > max) arr.shift(); };

function eyeAspectRatio(lm, idx, w, h) {
    const p = idx.map((i) => [lm[i].x * w, lm[i].y * h]);
    const horizontal = dist(p[0], p[3]);
    if (horizontal < 1e-6) return 0.3;
    return (dist(p[1], p[5]) + dist(p[2], p[4])) / (2.0 * horizontal);
}

function mouthAspectRatio(lm, w, h) {
    const p = MOUTH.map((i) => [lm[i].x * w, lm[i].y * h]);
    const horizontal = dist(p[0], p[1]);
    if (horizontal < 1e-6) return 0.0;
    return (dist(p[2], p[3]) + dist(p[4], p[5])) / (2.0 * horizontal);
}

export class FacialFatigueDetector {
    static EAR_BLINK_THRESHOLD = 0.21;
    static BASELINE_SEC = 4.0;
    static WINDOW_SEC = 8.0;

    constructor(clock = () => Date.now() / 1000) {
        this.clock = clock;
        this.reset();
    }

    reset() {
        this._sessionStart = null;
        this._ear = [];    // [ts, ear], max 240
        this._mar = [];    // [ts, mar], max 120
        this._nose = [];   // [ts, x, y], max 90
        this._blinks = []; // ts, max 60
        this._eyeClosed = false;
        this._baselineEar = null;
        this._baselineMar = null;
        this._baselineHeadStd = null;
        this._score = 100;
        this._level = 'fresh';
        this._signals = {};
        this._messages = [];
        this._faceDetected = false;
    }

    update(lm, w, h) {
        const ts = this.clock();
        if (this._sessionStart === null) this._sessionStart = ts;
        this._faceDetected = true;
        const ear = (eyeAspectRatio(lm, LEFT_EYE, w, h) + eyeAspectRatio(lm, RIGHT_EYE, w, h)) / 2.0;
        const mar = mouthAspectRatio(lm, w, h);
        const nose = lm[NOSE_TIP];
        pushMax(this._ear, [ts, ear], 240);
        pushMax(this._mar, [ts, mar], 120);
        pushMax(this._nose, [ts, nose.x * w, nose.y * h], 90);

        const T = FacialFatigueDetector.EAR_BLINK_THRESHOLD;
        if (ear < T && !this._eyeClosed) { pushMax(this._blinks, ts, 60); this._eyeClosed = true; }
        else if (ear >= T) this._eyeClosed = false;

        if (ts - this._sessionStart >= FacialFatigueDetector.BASELINE_SEC && this._baselineEar === null) this._computeBaseline();
        if (this._baselineEar !== null) this._updateScore(ts);
        return this.getStatus();
    }

    markNoFace() { this._faceDetected = false; }

    _computeBaseline() {
        if (this._ear.length < 10) return;
        this._baselineEar = mean(this._ear.map((e) => e[1]));
        if (this._mar.length) this._baselineMar = mean(this._mar.map((m) => m[1]));
        if (this._nose.length >= 10) this._baselineHeadStd = std(this._nose.map((p) => p[1])) + std(this._nose.map((p) => p[2]));
    }

    _blinkRate(ts) {
        const cutoff = ts - FacialFatigueDetector.WINDOW_SEC;
        while (this._blinks.length && this._blinks[0] < cutoff) this._blinks.shift();
        return this._blinks.length / (FacialFatigueDetector.WINDOW_SEC / 60.0);
    }

    _headJitter() {
        if (this._nose.length < 8) return 0.0;
        const recent = this._nose.slice(-30);
        return std(recent.map((p) => p[1])) + std(recent.map((p) => p[2]));
    }

    _updateScore(ts) {
        const recentEars = this._ear.filter(([t]) => t >= ts - 2.0).map((e) => e[1]);
        const recentMar = this._mar.filter(([t]) => t >= ts - 2.0).map((m) => m[1]);
        if (!recentEars.length) return;
        const currentEar = mean(recentEars);
        const currentMar = recentMar.length ? mean(recentMar) : 0.0;
        const blinkRate = this._blinkRate(ts);
        const headJitter = this._headJitter();

        const earRatio = this._baselineEar ? currentEar / this._baselineEar : 1.0;
        const marRatio = this._baselineMar && this._baselineMar > 0 ? currentMar / this._baselineMar : 1.0;
        const headRatio = this._baselineHeadStd && this._baselineHeadStd > 1 ? headJitter / this._baselineHeadStd : 1.0;

        const earScore = ratioScore(earRatio, 1.0, 0.92, 0.82, true);
        const marScore = ratioScore(marRatio, 1.0, 1.35, 1.7, false);
        const blinkScore = blinkRate < 18 ? 100 : blinkRate < 28 ? 70 : Math.max(20, 100 - Math.trunc(blinkRate * 2));
        const headScore = ratioScore(headRatio, 1.0, 1.4, 2.0, false);

        this._score = Math.trunc(0.35 * earScore + 0.25 * marScore + 0.20 * blinkScore + 0.20 * headScore);
        this._level = level(this._score);
        this._signals = {
            ear: { current: round(currentEar, 3), baseline: round(this._baselineEar, 3), ratio: round(earRatio, 2) },
            mouth: { current: round(currentMar, 3), ratio: round(marRatio, 2) },
            blink_rate_per_min: round(blinkRate, 1),
            head_jitter: round(headJitter, 1),
            head_ratio: round(headRatio, 2),
        };
        this._messages = facialMessages(earRatio, marRatio, blinkRate, headRatio, this._level);
    }

    getStatus() {
        return {
            facial_fatigue_score: this._score,
            facial_fatigue_level: this._level,
            facial_signals: this._signals,
            facial_messages: this._messages,
            face_detected: this._faceDetected,
        };
    }
}

function ratioScore(ratio, good, warn, bad, higherBetter) {
    if (higherBetter) {
        if (ratio >= good) return 100;
        if (ratio >= warn) return Math.trunc(70 + 30 * (ratio - warn) / (good - warn));
        if (ratio >= bad) return Math.trunc(35 + 35 * (ratio - bad) / (warn - bad));
        return Math.max(0, Math.trunc(35 * ratio / bad));
    }
    if (ratio <= good) return 100;
    if (ratio <= warn) return Math.trunc(70 + 30 * (warn - ratio) / (warn - good));
    if (ratio <= bad) return Math.trunc(35 + 35 * (bad - ratio) / (bad - warn));
    return 20;
}

function level(score) {
    if (score >= 75) return 'fresh';
    if (score >= 55) return 'moderate';
    if (score >= 35) return 'high';
    return 'critical';
}

function facialMessages(ear, mar, blink, head, lvl) {
    const msgs = [];
    if (ear < 0.90) msgs.push('Eyelids drooping - visual fatigue detected');
    if (mar > 1.4) msgs.push('Frequent yawning / open mouth - rest recommended');
    if (blink > 25) msgs.push('Elevated blink rate - eyes may be strained');
    if (head > 1.5) msgs.push('Head instability increasing - focus or take a break');
    if ((lvl === 'high' || lvl === 'critical') && msgs.length < 2) msgs.push('Facial fatigue building - consider ending the set');
    return msgs.slice(0, 3);
}

/** Finds the face box, keeps it smooth, runs the fatigue detector and draws the zoomed panel. */
export class FaceTracker {
    static OUTPUT = 480;
    static PADDING = 0.45;
    static SMOOTH = 0.3;

    constructor(clock) {
        this.fatigue = new FacialFatigueDetector(clock);
        this._bbox = null;
        this._framesWithoutFace = 0;
        this.status = {};
    }

    reset() {
        this.fatigue.reset();
        this._bbox = null;
        this._framesWithoutFace = 0;
        this.status = {};
    }

    /**
     * faceLandmarks: Face Landmarker landmarks (or null); poseLandmarks: fallback
     * for the box. Draws into `panel` (a canvas) when given. Returns the status.
     */
    process(video, w, h, faceLandmarks, poseLandmarks, panel) {
        let bbox = faceLandmarks ? this._landmarksBox(faceLandmarks, w, h) : this._poseBox(poseLandmarks, w, h);
        if (!bbox) {
            this._framesWithoutFace += 1;
            this.fatigue.markNoFace();
            this.status = { ...this.fatigue.getStatus(), tracking: false };
            if (panel) this._drawNoFace(panel);
            return this.status;
        }
        this._framesWithoutFace = 0;
        bbox = this._smooth(bbox, w, h);
        const [x1, y1, x2, y2] = bbox, cw = x2 - x1, ch = y2 - y1;

        if (faceLandmarks) {
            this.status = { ...this.fatigue.update(faceLandmarks, cw, ch), tracking: true };
        } else {
            // Box from the body pose only: no face landmarks to measure fatigue from
            this.fatigue.markNoFace();
            this.status = { ...this.fatigue.getStatus(), tracking: true,
                            facial_messages: ['Face region tracked (refine pose toward camera)'] };
        }
        if (panel) this._drawPanel(panel, video, bbox, faceLandmarks, w, h);
        return this.status;
    }

    _pad(x1, y1, x2, y2, w, h) {
        const px = Math.trunc((x2 - x1) * FaceTracker.PADDING), py = Math.trunc((y2 - y1) * FaceTracker.PADDING);
        return [Math.max(0, x1 - px), Math.max(0, y1 - py), Math.min(w, x2 + px), Math.min(h, y2 + py)];
    }

    _landmarksBox(lm, w, h) {
        const xs = FACE_OVAL.map((i) => lm[i].x * w), ys = FACE_OVAL.map((i) => lm[i].y * h);
        return this._pad(Math.trunc(Math.min(...xs)), Math.trunc(Math.min(...ys)),
                         Math.trunc(Math.max(...xs)), Math.trunc(Math.max(...ys)), w, h);
    }

    _poseBox(pose, w, h) {
        if (!pose) return null;
        const xs = [], ys = [];
        for (const i of POSE_FACE_INDICES) {
            const lm = pose[i];
            if (!lm || (lm.visibility !== undefined && lm.visibility < 0.5)) continue;
            xs.push(lm.x * w); ys.push(lm.y * h);
        }
        if (xs.length < 3) return null;
        let x1 = Math.trunc(Math.min(...xs)), x2 = Math.trunc(Math.max(...xs));
        let y1 = Math.trunc(Math.min(...ys)), y2 = Math.trunc(Math.max(...ys));
        const padX = Math.trunc((x2 - x1) * 0.8), padY = Math.trunc((y2 - y1) * 1.0);
        x1 = Math.max(0, x1 - padX); y1 = Math.max(0, y1 - Math.trunc(padY * 1.2));
        x2 = Math.min(w, x2 + padX); y2 = Math.min(h, y2 + padY);
        if (x2 - x1 < 60 || y2 - y1 < 60) return null;
        return [x1, y1, x2, y2];
    }

    _smooth(bbox, w, h) {
        if (!this._bbox) return (this._bbox = bbox);
        const a = FaceTracker.SMOOTH;
        let [nx1, ny1, nx2, ny2] = bbox.map((v, i) => Math.trunc((1 - a) * this._bbox[i] + a * v));
        nx1 = Math.max(0, nx1); ny1 = Math.max(0, ny1); nx2 = Math.min(w, nx2); ny2 = Math.min(h, ny2);
        if (nx2 - nx1 < 40 || ny2 - ny1 < 40) return this._bbox;
        return (this._bbox = [nx1, ny1, nx2, ny2]);
    }

    _drawPanel(panel, video, [x1, y1, x2, y2], lm, w, h) {
        const S = FaceTracker.OUTPUT;
        if (panel.width !== S) { panel.width = S; panel.height = S; }
        const g = panel.getContext('2d');
        g.drawImage(video, x1, y1, x2 - x1, y2 - y1, 0, 0, S, S);
        if (lm) {
            g.strokeStyle = 'rgb(255,220,0)';
            g.lineWidth = 1;
            g.beginPath();
            FACE_OVAL.forEach((i, k) => {
                const px = (lm[i].x * w - x1) / Math.max(x2 - x1, 1) * S;
                const py = (lm[i].y * h - y1) / Math.max(y2 - y1, 1) * S;
                if (k) g.lineTo(px, py); else g.moveTo(px, py);
            });
            g.closePath();
            g.stroke();
        } else {
            g.strokeStyle = 'rgb(255,220,0)';
            g.lineWidth = 2;
            g.strokeRect(8, 8, S - 16, S - 16);
        }
        this._drawHud(g);
    }

    _drawHud(g) {
        const s = this.status, score = s.facial_fatigue_score ?? 100;
        const color = score >= 75 ? 'rgb(0,200,0)' : score >= 50 ? 'rgb(255,200,0)' : score >= 35 ? 'rgb(255,100,0)' : 'rgb(220,0,0)';
        g.fillStyle = 'rgb(30,30,30)'; g.fillRect(8, 8, 272, 64);
        g.strokeStyle = color; g.lineWidth = 2; g.strokeRect(8, 8, 272, 64);
        g.font = '700 19px Roboto, Arial, sans-serif'; g.fillStyle = color;
        g.fillText(`FACIAL FATIGUE: ${score}%`, 16, 34);
        g.font = '16px Roboto, Arial, sans-serif'; g.fillStyle = '#c8c8c8';
        g.fillText((s.facial_fatigue_level || 'fresh').replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase()), 16, 60);
        const msgs = s.facial_messages || [];
        if (msgs.length) {
            g.font = '14px Roboto, Arial, sans-serif'; g.fillStyle = 'rgb(255,180,180)';
            g.fillText(msgs[0].slice(0, 48), 16, FaceTracker.OUTPUT - 16);
        }
    }

    _drawNoFace(panel) {
        const S = FaceTracker.OUTPUT;
        if (panel.width !== S) { panel.width = S; panel.height = S; }
        const g = panel.getContext('2d');
        g.fillStyle = '#1a1a2e'; g.fillRect(0, 0, S, S);
        g.font = '24px Roboto, Arial, sans-serif'; g.fillStyle = '#c8c8c8'; g.textAlign = 'center';
        g.fillText('Looking for face...', S / 2, S / 2 - 20);
        const hints = ['Face the camera directly', 'Move closer or improve lighting', 'Using body pose to find head...'];
        g.font = '16px Roboto, Arial, sans-serif'; g.fillStyle = '#8c8ca0';
        g.fillText(hints[Math.min(this._framesWithoutFace, hints.length - 1)], S / 2, S / 2 + 25);
        g.textAlign = 'start';
    }
}
