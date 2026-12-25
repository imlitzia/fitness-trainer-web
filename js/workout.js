// One workout session: what app.py's /start_exercise, frame loop, /get_status
// and /stop_exercise did on the server, now in the page. Keeps the session's
// data (rep CSV, encouragement CSV, set CSV, rep times for the EMG file) in memory.
//
// Two set modes:
//   fixed reps      the set ends when the rep goal is reached (as before)
//   until failure   no rep goal: the set ends when the participant can't or
//                   won't do another rep - automatically after failureTimeout
//                   seconds without a completed rep (counted from the set's
//                   first rep, so the rest before a set never ends it), or
//                   when the experimenter clicks "End set" (endSet()).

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
    'mode', 'reps_after',   // reps_after: reps the participant still did in that set after the line
];
// One row per set: the performance outcome (persistence) of each set
export const SET_FIELDS = [
    'set_number', 'mode', 'rep_goal', 'reps_completed', 'end_reason', 'set_start', 'set_duration_sec',
    'time_to_last_rep_sec', 'time_since_last_rep_sec', 'avg_rep_duration_sec', 'last_rep_duration_sec',
    'first_rep_velocity', 'last_rep_velocity', 'fatigue_score_end', 'fatigue_level_end', 'avg_form_score',
    'best_earlier_set', 'encouragement_lines', 'one_more_prompts', 'reps_after_first_one_more',
    'failure_timeout_sec',
];
export const END_REASONS = {
    goal: 'goal_reached',                 // fixed reps: rep goal reached
    timeout: 'no_rep_timeout',            // until failure: no rep for failureTimeout seconds (unable)
    participant: 'participant_stopped',   // until failure: "End set" clicked (unwilling / can't continue)
    workout: 'workout_stopped',           // Stop Workout clicked mid-set
};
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
        this.untilFailure = false;
        this.failureTimeout = 10;
        this.facialStatus = {};
        this.elbows = null;     // latest elbow angles, for Unity (see pose.js)
        this.voice = null;      // resolved voice for this session (locked at start)
        this.session = null;    // data of the current/last session
    }

    start({ exerciseType, sets, reps, activeSide, recordCsv, prefix, voice,
            untilFailure = false, failureTimeout = 10 }) {
        if (!this.engine.setExercise(exerciseType)) {
            return { success: false, error: `Unknown exercise: ${exerciseType}` };
        }
        if (untilFailure && this.engine.info.type === 'duration') {
            return { success: false, error: 'Until failure is for repetition exercises, not timed holds.' };
        }
        this.exerciseType = exerciseType;
        this.setsGoal = sets;
        this.untilFailure = Boolean(untilFailure);
        this.repGoal = this.untilFailure ? 0 : reps;
        this.failureTimeout = failureTimeout;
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
            setRows: [],
            mode: this.untilFailure ? 'until_failure' : 'fixed_reps',
            ended: false,
        };
        this._startSet();
        this.running = true;
        console.log(`Started exercise: ${exerciseType}, goal: ${this.untilFailure ? 'until failure' : `${reps} reps`} x ${sets} sets`);
        return { success: true, base };
    }

    stop() {
        if (this.running && this.session) this._recordSet(END_REASONS.workout, this.engine.getStatus());
        this.running = false;
        if (this.session) this.session.ended = true;
    }

    _startSet() {
        this.setStartedAt = this.clock();
        this.lastRepAt = null;      // last completed rep of this set
        this.firstRepAt = null;
    }

    /** Most reps in an earlier set of this workout. */
    bestReps() {
        const rows = this.session ? this.session.setRows : [];
        return rows.reduce((m, r) => Math.max(m, r.reps_completed), 0);
    }

    /** Seconds since this set's last rep, or null before its first rep. */
    sinceLastRep() {
        return this.lastRepAt === null ? null : this.clock() - this.lastRepAt;
    }

    /**
     * Call every frame, also frames without a person in view (walking away is
     * stopping too). Until failure: ends the set after failureTimeout seconds
     * without a rep. Returns {setCompleted, finished, ...} when it ends one.
     */
    tick() {
        if (!this.running || !this.untilFailure) return null;
        const idle = this.sinceLastRep();
        if (idle === null || idle < this.failureTimeout) return null;
        return this._completeSet(END_REASONS.timeout, {});
    }

    /** Until failure: the experimenter ends the set ("can't / won't do another"). */
    endSet(reason = END_REASONS.participant) {
        if (!this.running) return null;
        return this._completeSet(reason, {});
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
            this.lastRepAt = this.clock();
            if (this.firstRepAt === null) this.firstRepAt = this.lastRepAt;
            if (s.recordCsv) this._logRep(repInSet, rep, rep.angles || result.angles || {}, result.form_score);
        }

        if (!this.untilFailure && this.engine.getCounter() >= this.repGoal) this._completeSet(END_REASONS.goal, result);
        return result;
    }

    /** End the current set: voice line, set row, next set or end of workout. */
    _completeSet(endReason, result) {
        const counter = this.engine.getCounter();
        const finished = this.engine.getStatus(); // before reset() clears the fatigue data
        this._recordSet(endReason, finished);
        this.setsCompleted += 1;
        this.coach.onSetComplete({ setNumber: this.setsCompleted, reps: counter,
                                   fatigueScore: finished.fatigue_score ?? 100,
                                   fatigueLevel: finished.fatigue_level ?? 'fresh',
                                   untilFailure: this.untilFailure, endReason });
        this.engine.reset();
        this._startSet();
        result.setCompleted = this.setsCompleted;
        result.setReps = counter;
        result.endReason = endReason;
        if (this.setsCompleted >= this.setsGoal) {
            result.finished = true;
            result.avgFormScore = finished.avg_form_score;
            this.running = false;
            if (this.session) this.session.ended = true;
        }
        return result;
    }

    /** The set's row for the set CSV, and reps_after for the lines said during it. */
    _recordSet(endReason, ex) {
        const s = this.session;
        const setNumber = this.setsCompleted + 1;
        const reps = this.engine.getCounter();
        const now = this.clock();
        const lines = s.encouragementRows.filter((r) => r.set === setNumber);
        for (const r of lines) r.reps_after = Math.max(0, reps - r.rep);
        const oneMore = lines.filter((r) => r.state === 'one_more');
        const repsHere = s.repRows.filter((r) => r.set_number === setNumber);
        const durations = (ex.rep_durations || []).filter((d) => d > 0);
        s.setRows.push({
            set_number: setNumber,
            mode: s.mode,
            rep_goal: this.untilFailure ? '' : this.repGoal,
            reps_completed: reps,
            end_reason: endReason,
            set_start: isoSeconds(new Date(this.setStartedAt * 1000)),
            set_duration_sec: round(now - this.setStartedAt, 2),
            time_to_last_rep_sec: this.lastRepAt === null ? '' : round(this.lastRepAt - this.setStartedAt, 2),
            time_since_last_rep_sec: this.lastRepAt === null ? '' : round(now - this.lastRepAt, 2),
            avg_rep_duration_sec: durations.length ? round(durations.reduce((a, b) => a + b, 0) / durations.length, 3) : '',
            last_rep_duration_sec: durations.length ? round(durations[durations.length - 1], 3) : '',
            first_rep_velocity: repsHere.length ? repsHere[0].rep_velocity_deg_per_sec : '',
            last_rep_velocity: repsHere.length ? repsHere[repsHere.length - 1].rep_velocity_deg_per_sec : '',
            fatigue_score_end: ex.fatigue_score ?? '',
            fatigue_level_end: ex.fatigue_level ?? '',
            avg_form_score: ex.avg_form_score ?? '',
            best_earlier_set: this.untilFailure ? this.bestReps() : '',
            encouragement_lines: lines.length,
            one_more_prompts: oneMore.length,
            reps_after_first_one_more: oneMore.length ? oneMore[0].reps_after : '',
            failure_timeout_sec: this.untilFailure ? this.failureTimeout : '',
        });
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
            until_failure: this.untilFailure,
            failure_timeout: this.failureTimeout,
            best_reps: this.untilFailure ? this.bestReps() : 0,
            since_last_rep: this.running ? this.sinceLastRep() : null,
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
                untilFailure: this.untilFailure, sinceLastRep: status.since_last_rep,
                bestReps: status.best_reps, failureTimeout: this.failureTimeout,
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
            mode: s.mode,
            reps_after: event.state === 'set_complete' || event.state === 'failure_reached' ? 0 : '',
        });
    }

    /** The session's CSV files: [{name, text}]. Encouragement file only if a line played. */
    files() {
        const s = this.session;
        if (!s || !s.recordCsv) return [];
        const out = [{ name: `${s.base}.csv`,
                       text: toCsv(REP_FIELDS.concat(s.angleKeys.map((k) => `angle_${k}`)), s.repRows) }];
        if (s.setRows.length) out.push({ name: `${s.base}_sets.csv`, text: toCsv(SET_FIELDS, s.setRows) });
        if (s.encouragementRows.length) {
            out.push({ name: `${s.base}_encouragement.csv`, text: toCsv(ENCOURAGEMENT_FIELDS, s.encouragementRows) });
        }
        return out;
    }
}
