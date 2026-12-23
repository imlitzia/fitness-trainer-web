// One workout session: what app.py's /start_exercise, frame loop, /get_status
// and /stop_exercise did on the server, now in the page. Keeps the session's
// data (rep CSV, encouragement CSV, rep times for the EMG file) in memory.

import { ExerciseEngine } from './exercise.js';
import { EncouragementCoach } from './coach.js';
import { toCsv, fileStamp, isoSeconds, clockTime, safeName } from './csv.js';

const REP_FIELDS = [
    'rep_number', 'set_number', 'rep_in_set', 'timestamp', 'elapsed_time_sec', 'completion_time_sec',
    'rep_velocity_deg_per_sec', 'range_of_motion_deg', 'side', 'inter_rep_pause_sec', 'shakiness', 'form_score',
];
export const ENCOURAGEMENT_FIELDS = [
    'unix_ms', 'time', 'set', 'rep', 'remaining', 'state', 'phrase_id', 'text', 'reason',
    'condition', 'voice', 'audio_file', 'fatigue_score', 'fatigue_level', 'velocity_ratio',
];
const round = (x, d) => { const f = 10 ** d; return Math.round(Number(x || 0) * f) / f; };

export class Workout {
    constructor({ definitions, scriptLines, clock = () => Date.now() / 1000 }) {
        this.clock = clock;
        this.engine = new ExerciseEngine(definitions, clock);
        this.coach = new EncouragementCoach(scriptLines, { clock });
        this.coach.onFire = (event) => this._logEncouragement(event);
        this.running = false;
        this.exerciseType = null;
        this.setsGoal = 0;
        this.repGoal = 0;
        this.setsCompleted = 0;
        this.facialStatus = {};
        this.voice = null;      // resolved voice for this session (locked at start)
        this.session = null;    // data of the current/last session
    }

    start({ exerciseType, sets, reps, activeSide, recordCsv, prefix, voice }) {
        if (!this.engine.setExercise(exerciseType)) {
            return { success: false, error: `Unknown exercise: ${exerciseType}` };
        }
        this.exerciseType = exerciseType;
        this.setsGoal = sets;
        this.repGoal = reps;
        this.setsCompleted = 0;
        this.voice = voice;
        this.coach.reset();
        this.engine.setActiveSide(activeSide === 'left' || activeSide === 'right' ? activeSide : null);

        const now = new Date();
        const base = [safeName(prefix), exerciseType, fileStamp(now)].filter(Boolean).join('_');
        this.session = {
            base,
            recordCsv,
            startedAt: this.clock(),
            angleKeys: this.engine.csvAngleKeys(),
            repRows: [],
            encouragementRows: [],
            repEvents: [],   // {unix_ms, set, rep, side}: marks the reps in the EMG file
            ended: false,
        };
        this.running = true;
        console.log(`Started exercise: ${exerciseType}, goal: ${reps} reps x ${sets} sets`);
        return { success: true, base };
    }

    stop() {
        this.running = false;
        if (this.session) this.session.ended = true;
    }

    /**
     * Run one camera frame through the engine. Returns the engine result, plus
     * setCompleted (set number) / finished when that happened on this frame.
     */
    processFrame(landmarks, w, h) {
        if (!this.running || !this.engine.exercise || !landmarks) return null;
        const result = this.engine.processFrame(landmarks, w, h, this.facialStatus);
        if (!result.success) return result;

        const rep = result.rep_completed;
        if (rep) {
            const s = this.session;
            const repInSet = this.engine.getCounter();
            s.repEvents.push({ unix_ms: Math.round(this.clock() * 1000), set: this.setsCompleted + 1,
                               rep: repInSet, side: rep.side || 'both' });
            if (s.recordCsv) this._logRep(repInSet, rep, rep.angles || result.angles || {}, result.form_score);
        }

        const counter = this.engine.getCounter();
        if (counter >= this.repGoal) {
            this.setsCompleted += 1;
            const finished = this.engine.getStatus(); // before reset() clears the fatigue data
            this.coach.onSetComplete({ setNumber: this.setsCompleted, reps: counter,
                                       fatigueScore: finished.fatigue_score ?? 100,
                                       fatigueLevel: finished.fatigue_level ?? 'fresh' });
            this.engine.reset();
            result.setCompleted = this.setsCompleted;
            if (this.setsCompleted >= this.setsGoal) {
                result.finished = true;
                result.avgFormScore = finished.avg_form_score;
                this.stop();
            }
        }
        return result;
    }

    /** Same fields as app.py's /get_status. Also lets the coach decide on a line. */
    status() {
        const running = this.running && this.engine.exercise;
        const status = {
            exercise_running: this.running,
            exercise_name: 'N/A',
            current_reps: this.engine.exercise ? this.engine.getCounter() : 0,
            current_set: this.running ? this.setsCompleted + 1 : 0,
            total_sets: this.setsGoal,
            rep_goal: this.repGoal,
        };
        if (running) {
            const ex = this.engine.getStatus();
            Object.assign(status, {
                exercise_name: ex.display_name || ex.name || 'N/A',
                form_score: ex.form_score ?? 100,
                avg_form_score: ex.avg_form_score ?? 100,
                form_grade: ex.form_grade ?? 'A',
                fatigue_score: ex.fatigue_score ?? 100,
                fatigue_level: ex.fatigue_level ?? 'fresh',
                fatigue_signals: ex.signals || {},
                fatigue_messages: ex.messages || [],
                live_shakiness: ex.live_shakiness ?? 0,
            });
            this.coach.maybeTrigger({
                currentReps: status.current_reps, repGoal: this.repGoal, currentSet: status.current_set,
                fatigueScore: status.fatigue_score, fatigueLevel: status.fatigue_level,
                fatigueSignals: status.fatigue_signals, repDurations: ex.rep_durations || [],
                currentRepElapsed: ex.current_rep_elapsed || 0,
            });
        }
        // Outside the running check: the last set's "set complete" line arrives
        // in the same status that reports the workout has ended
        Object.assign(status, this.coach.getStatus());
        const f = this.facialStatus;
        if (f && Object.keys(f).length) {
            Object.assign(status, {
                facial_fatigue_score: f.facial_fatigue_score ?? 100,
                facial_fatigue_level: f.facial_fatigue_level ?? 'fresh',
                facial_signals: f.facial_signals || {},
                facial_messages: f.facial_messages || [],
                face_detected: Boolean(f.face_detected),
                face_tracking: Boolean(f.tracking),
            });
        }
        return status;
    }

    _logRep(repInSet, metrics, angles, formScore) {
        const s = this.session;
        const row = {
            rep_number: s.repRows.length + 1,
            set_number: this.setsCompleted + 1,
            rep_in_set: repInSet,
            timestamp: isoSeconds(),
            elapsed_time_sec: round(this.clock() - s.startedAt, 2),
            completion_time_sec: round(metrics.duration, 3),
            rep_velocity_deg_per_sec: round(metrics.velocity, 2),
            range_of_motion_deg: round(metrics.rom, 2),
            side: metrics.side || 'n/a',
            inter_rep_pause_sec: round(metrics.inter_rep_pause, 3),
            shakiness: round(metrics.shakiness, 3),
            form_score: formScore ?? '',
        };
        for (const key of s.angleKeys) {
            const v = angles[key];
            row[`angle_${key}`] = typeof v === 'number' ? round(v, 2) : '';
        }
        s.repRows.push(row);
    }

    _logEncouragement(event) {
        const s = this.session;
        if (!s) return;
        const voice = this.voice || {};
        const path = voice.clips && voice.clips[event.phrase_id];
        s.encouragementRows.push({
            ...event,
            set: event.set_number,
            time: clockTime(new Date(event.unix_ms)),
            condition: voice.condition,
            voice: voice.label,
            audio_file: path || '(browser speech fallback)',
            velocity_ratio: event.velocity_ratio ?? '',
        });
    }

    /** The session's CSV files: [{name, text}]. Encouragement file only if a line played. */
    files() {
        const s = this.session;
        if (!s || !s.recordCsv) return [];
        const out = [{ name: `${s.base}.csv`,
                       text: toCsv(REP_FIELDS.concat(s.angleKeys.map((k) => `angle_${k}`)), s.repRows) }];
        if (s.encouragementRows.length) {
            out.push({ name: `${s.base}_encouragement.csv`, text: toCsv(ENCOURAGEMENT_FIELDS, s.encouragementRows) });
        }
        return out;
    }
}
