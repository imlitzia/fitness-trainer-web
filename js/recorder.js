// Session video: one 1280x720 file per workout with the camera and pose overlay,
// the live muscle signal, the set/rep/form/fatigue readings, and the coach's voice.
// Built on a canvas in this tab and kept in memory; nothing is uploaded.

const W = 1280, H = 720;
const CAM_W = 960, CAM_H = 540;      // camera area, top left
const FONT = 'Roboto, Arial, sans-serif';
const C = { bg: '#0c1016', panel: '#151b24', line: '#2a3442', ink: '#e8edf4', muted: '#98a5b6',
            accent: '#5aa9ff', ok: '#3ecf8e', rec: '#ff5d68' };

// MP4 plays everywhere; older Chrome versions can only write WebM
const TYPES = [
    ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'mp4'],
    ['video/mp4;codecs=avc1.640028,opus', 'mp4'],
    ['video/webm;codecs=vp9,opus', 'webm'],
    ['video/webm;codecs=vp8,opus', 'webm'],
    ['video/webm', 'webm'],
];
const pickType = () => TYPES.find(([type]) => MediaRecorder.isTypeSupported(type));

export const clock = (seconds) => {
    const s = Math.max(0, Math.floor(seconds));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

export class SessionRecorder {
    /** onSaved({name, blob}) runs when a recording ends, also if it ended because of an error. */
    constructor({ onSaved, onError }) {
        this.onSaved = onSaved;
        this.onError = onError;
        this.canvas = document.createElement('canvas');
        this.canvas.width = W;
        this.canvas.height = H;
        this.g = this.canvas.getContext('2d', { alpha: false });
        this.media = null;
        this.stopped = null;     // promise: the current recording has been handed to onSaved
        this.audio = null;       // {ctx, out}: the coach's voice, for the file only
        this.clip = null;
    }

    static supported() {
        return typeof MediaRecorder !== 'undefined' && 'captureStream' in HTMLCanvasElement.prototype && Boolean(pickType());
    }

    get active() { return Boolean(this.media); }
    get seconds() { return this.active ? (performance.now() - this.startedAt) / 1000 : 0; }

    /** Call from the Start click, before the workout starts: finishes an earlier recording and opens audio. */
    async prepare() {
        await this.stop();
        try {
            if (!this.audio) {
                const ctx = new AudioContext();
                const out = ctx.createMediaStreamDestination();
                // Constant silence: with no source playing, the track sends no samples at
                // all and the whole file stalls until the coach first speaks
                const silence = ctx.createConstantSource();
                silence.offset.value = 0;
                silence.connect(out);
                silence.start();
                this.audio = { ctx, out };
            }
            await Promise.race([this.audio.ctx.resume(), new Promise((r) => setTimeout(r, 500))]);
        } catch (e) {
            console.warn('Session video: no audio track', e);
        }
    }

    start(base) {
        const [mimeType, extension] = pickType();
        const stream = this.canvas.captureStream(30);
        // An audio track that never delivers samples would stall the file
        if (this.audio && this.audio.ctx.state === 'running') {
            stream.addTrack(this.audio.out.stream.getAudioTracks()[0]);
        }
        const chunks = [];
        const media = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 4_000_000, audioBitsPerSecond: 128_000 });
        media.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
        media.onerror = (e) => this.onError(e.error || new Error('recording error')); // onstop follows
        this.stopped = new Promise((resolve) => {
            media.onstop = () => {
                stream.getVideoTracks().forEach((t) => t.stop()); // the audio track is reused
                if (this.media === media) this.media = null;
                const blob = new Blob(chunks, { type: mimeType.split(';')[0] });
                if (blob.size) this.onSaved({ name: `${base}_video.${extension}`, blob });
                else this.onError(new Error('the recording is empty'));
                resolve();
            };
        });
        this.base = base;
        this.g.fillStyle = C.bg;
        this.g.fillRect(0, 0, W, H);
        media.start(1000);
        this.media = media;
        this.startedAt = performance.now();
    }

    async stop() {
        if (!this.media) return;
        this.stopClip();
        if (this.media.state !== 'inactive') this.media.stop();
        await this.stopped;
    }

    // ---------- coach's voice ----------
    // Played a second time into the file, so what the participant hears is never rerouted.
    async playClip(url) {
        this.stopClip();
        if (!this.active || !this.audio) return;
        const token = this.clip = {};
        try {
            const data = await (await fetch(url)).arrayBuffer();
            const buffer = await this.audio.ctx.decodeAudioData(data);
            if (this.clip !== token) return; // stopped or replaced meanwhile
            token.source = this.audio.ctx.createBufferSource();
            token.source.buffer = buffer;
            token.source.connect(this.audio.out);
            token.source.start();
        } catch (e) {
            console.warn('Session video: voice clip not recorded', e);
        }
    }

    stopClip() {
        if (this.clip && this.clip.source) this.clip.source.stop();
        this.clip = null;
    }

    // ---------- picture ----------
    /**
     * Draw one frame. view: {camera, face, title, rows: [[label, value]], line,
     * emg: {value, state, active, trace}}; face, line and trace may be null.
     */
    draw(view) {
        const g = this.g;
        g.textAlign = 'left';
        g.fillStyle = C.bg;
        g.fillRect(0, 0, W, H);

        const scale = Math.min(CAM_W / view.camera.width, CAM_H / view.camera.height);
        const cw = view.camera.width * scale, ch = view.camera.height * scale;
        g.drawImage(view.camera, (CAM_W - cw) / 2, (CAM_H - ch) / 2, cw, ch);
        if (view.line) this._line(view.line);
        this._side(view);
        this._emg(view.emg);
    }

    _text(s, x, y, size, color, weight = 400, maxWidth = undefined) {
        this.g.font = `${weight} ${size}px ${FONT}`;
        this.g.fillStyle = color;
        this.g.fillText(s, x, y, maxWidth);
    }

    _line(line) {
        const g = this.g;
        g.font = `700 22px ${FONT}`;
        const w = Math.min(g.measureText(line).width, CAM_W - 80);
        g.fillStyle = 'rgba(12,16,22,0.85)';
        g.fillRect(CAM_W / 2 - w / 2 - 18, CAM_H - 66, w + 36, 44);
        g.textAlign = 'center';
        this._text(line, CAM_W / 2, CAM_H - 36, 22, '#fff', 700, CAM_W - 80);
        g.textAlign = 'left';
    }

    _side(view) {
        const g = this.g, x = CAM_W + 20, right = W - 20;
        g.fillStyle = C.panel;
        g.fillRect(CAM_W, 0, W - CAM_W, CAM_H);
        let y = 34;
        g.fillStyle = C.rec;
        g.beginPath(); g.arc(x + 6, y - 6, 6, 0, 7); g.fill();
        this._text(clock(this.seconds), x + 20, y, 18, C.ink, 700);
        g.textAlign = 'right';
        this._text(new Date().toLocaleTimeString('en-GB'), right, y, 18, C.muted); // lines up with the CSV times
        g.textAlign = 'left';
        y += 34;
        this._text(view.title, x, y, 24, C.ink, 700, right - x);
        y += 14;
        if (view.face) {
            const s = 210;
            g.drawImage(view.face, CAM_W + (W - CAM_W - s) / 2, y, s, s);
            y += s + 6;
        }
        const step = view.face ? 31 : 48, size = view.face ? 18 : 22;
        for (const [label, value] of view.rows) {
            y += step;
            this._text(label, x, y, size - 3, C.muted);
            g.textAlign = 'right';
            this._text(value, right, y, size, C.ink, 700);
            g.textAlign = 'left';
        }
    }

    _emg(emg) {
        const g = this.g, x = 230, y = CAM_H + 20, w = W - x - 20, h = H - CAM_H - 52;
        g.fillStyle = C.line;
        g.fillRect(0, CAM_H, W, 1);
        this._text('Muscle activity (EMG)', 20, CAM_H + 36, 16, C.muted);
        this._text(emg.value, 20, CAM_H + 82, 34, emg.active ? C.ok : C.accent, 700, 200);
        this._text(emg.state, 20, CAM_H + 110, 15, C.muted, 400, 200);
        this._text(this.base, 20, H - 14, 13, C.muted);
        g.fillStyle = C.panel;
        g.fillRect(x, y, w, h);
        if (!emg.trace) return;
        const top = Math.max(100, ...emg.trace.filter((v) => v !== null)) * 1.1;
        g.strokeStyle = emg.active ? C.ok : C.accent;
        g.lineWidth = 2;
        g.beginPath();
        emg.trace.forEach((v, i) => {
            if (v !== null) g.lineTo(x + i / (emg.trace.length - 1) * w, y + h - 3 - v / top * (h - 6));
        });
        g.stroke();
    }
}
