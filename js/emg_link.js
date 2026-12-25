// Links the EMG monitor (emg.html in the Muscle tab) with the workout page:
// tabs, live muscle strip, and recording EMG alongside each workout. The EMG
// file downloads next to the workout's CSV files as <same name>_emg.csv.
document.addEventListener('DOMContentLoaded', () => {
    const frame = document.getElementById('emg-frame');
    const tabs = {
        workout: { button: document.getElementById('tab-workout'), view: document.getElementById('view-workout') },
        emg: { button: document.getElementById('tab-emg'), view: document.getElementById('view-emg') },
    };
    const valueText = document.getElementById('emg-value');
    const stateText = document.getElementById('emg-state');
    const savedText = document.getElementById('emg-saved');
    const openBtn = document.getElementById('emg-open');
    const autoRecord = document.getElementById('emg-auto-record');
    const trace = document.getElementById('emg-trace');

    const TRACE_MS = 8000;
    let session = null; // the workout session the EMG recording belongs to

    // Null until the EMG page has loaded
    const emg = () => frame.contentWindow && frame.contentWindow.EMG;

    // ==================== Tabs ====================
    function showTab(name) {
        Object.entries(tabs).forEach(([key, tab]) => {
            const active = key === name;
            tab.view.hidden = !active;
            tab.button.classList.toggle('active', active);
            tab.button.setAttribute('aria-selected', String(active));
        });
        history.replaceState(null, '', name === 'emg' ? '#emg' : location.pathname);
    }
    tabs.workout.button.addEventListener('click', () => showTab('workout'));
    tabs.emg.button.addEventListener('click', () => showTab('emg'));
    openBtn.addEventListener('click', () => showTab('emg'));
    if (location.hash === '#emg') showTab('emg');

    // ==================== Live strip ====================
    autoRecord.checked = localStorage.getItem('emgAutoRecord') !== 'false'; // default ON
    autoRecord.addEventListener('change', () => localStorage.setItem('emgAutoRecord', String(autoRecord.checked)));

    function updateStrip() {
        const link = emg();
        if (link) link.workoutStatus = unityStatus; // set again if the EMG page reloads
        const s = link ? link.state() : { connected: false };
        const readable = s.connected && s.live;
        valueText.textContent = !readable ? '--' : s.pct !== null ? `${Math.max(0, Math.round(s.pct))}% MVC` : Math.round(s.env);
        valueText.classList.toggle('contracting', Boolean(readable && s.active));
        stateText.textContent = !s.connected ? 'Sensor not connected'
            : !s.live ? 'No signal - check the sensor'
            : (s.recording ? '● Recording · ' : '') + (s.sim ? 'Simulated · ' : '')
                + (!s.calibrated ? 'Not calibrated' : s.active ? 'Contracting' : 'Relaxed');
        openBtn.textContent = s.connected ? 'Open EMG' : 'Set up sensor';
        if (!tabs.workout.view.hidden) drawTrace(readable ? link.recent(TRACE_MS, 300) : []);
    }

    function drawTrace(values) {
        const dpr = window.devicePixelRatio || 1;
        const w = trace.clientWidth, h = trace.clientHeight;
        trace.width = Math.round(w * dpr);
        trace.height = Math.round(h * dpr);
        const ctx = trace.getContext('2d');
        ctx.scale(dpr, dpr);
        const top = Math.max(100, ...values.filter((v) => v !== null)) * 1.1;
        ctx.strokeStyle = '#5aa9ff';
        ctx.lineWidth = 2;
        ctx.beginPath();
        values.forEach((v, i) => {
            if (v !== null) ctx.lineTo(i / (values.length - 1) * w, h - 2 - v / top * (h - 4));
        });
        ctx.stroke();
    }
    setInterval(updateStrip, 100);

    // ==================== Workout status for Unity ====================
    // The flat fields Unity's FitnessDataFetcher.cs reads, named as in the local
    // app's /get_status. Doesn't call workout.status(): that also triggers the coach.
    function unityStatus() {
        const w = window.fitnessWorkout;
        if (!w) return null;
        const status = {
            exercise_running: w.running,
            exercise_name: 'N/A',
            current_reps: w.engine.exercise ? w.engine.getCounter() : 0,
            current_set: w.running ? w.setsCompleted + 1 : 0,
            total_sets: w.setsGoal,
            rep_goal: w.repGoal,
            until_failure: Boolean(w.untilFailure),
        };
        // The coach's latest line, for the avatar (CoachAvatar.cs). Also after the
        // workout ends: the last set's line comes just then.
        const coach = w.coach.getStatus();
        Object.assign(status, {
            encouragement_trigger_id: coach.encouragement_trigger_id,
            encouragement_situation: coach.encouragement_situation || '',
            encouragement_message: coach.encouragement_message || '',
        });
        // For the virtual hands (HandKeeper.cs); -1 = not visible
        const elbows = w.elbows && performance.now() - w.elbows.at < 400 ? w.elbows : { left: -1, right: -1 };
        Object.assign(status, { elbow_left: elbows.left, elbow_right: elbows.right });
        if (w.running && w.engine.exercise) {
            const ex = w.engine.getStatus();
            const signals = ex.signals || {};
            Object.assign(status, {
                exercise_name: ex.display_name || ex.name || 'N/A',
                form_score: ex.form_score ?? 100,
                fatigue_score: ex.fatigue_score ?? 100,
                live_shakiness: ex.live_shakiness ?? 0,
                rep_velocity: signals.velocity?.current_deg_per_sec ?? 0,
                rom_deg: signals.rom?.current_deg ?? 0,
            });
        }
        const f = w.facialStatus;
        if (f && Object.keys(f).length) {
            Object.assign(status, {
                facial_fatigue_score: f.facial_fatigue_score ?? 100,
                facial_fatigue_level: f.facial_fatigue_level ?? 'fresh',
                face_detected: Boolean(f.face_detected),
                eyes_ear: f.facial_signals?.ear?.current ?? 0,
                blink_rate: f.facial_signals?.blink_rate_per_min ?? 0,
            });
        }
        return status;
    }

    // ==================== Recording with the workout ====================
    function showSaved(text, isError) {
        savedText.textContent = text;
        savedText.classList.toggle('active', !isError);
        savedText.classList.toggle('error-text', Boolean(isError));
    }

    document.addEventListener('workout:start', (event) => {
        showSaved('');
        session = event.detail.session;
        if (!autoRecord.checked) return;
        const link = emg();
        const side = { left: 'L', right: 'R' }[event.detail.side];
        const started = link && link.state().live && link.startWorkout({
            exercise: event.detail.exercise,
            set_number: 'all', // the camera's set numbers are in the event column
            ...(side && { side }),
        });
        if (!started) {
            showSaved('EMG is not being recorded for this workout: the sensor is not streaming, or the EMG tab is busy.', true);
            return;
        }
        link.onWorkoutTrial = saveTrial;
    });

    document.addEventListener('workout:stop', () => {
        const link = emg();
        if (link) link.stopWorkout();
    });

    // Runs when a workout recording ends, also if the sensor was unplugged part-way
    function saveTrial(trial) {
        const link = emg();
        try {
            if (!session) throw new Error('no workout session');
            link.addPoseReps(trial, session.repEvents);
            if (!session.recordCsv) {
                showSaved('EMG kept in the EMG tab only, because CSV recording is off.');
                return;
            }
            const name = `${session.base}_emg.csv`;
            document.dispatchEvent(new CustomEvent('workout:emg-file', { detail: { name, text: link.csv(trial) } }));
            showSaved(`EMG downloaded: ${name}`);
        } catch (error) {
            console.error('Error saving EMG:', error);
            showSaved(`Could not save the EMG file (${error.message}). The recording is still in the EMG tab: export it there.`, true);
        }
    }
});
