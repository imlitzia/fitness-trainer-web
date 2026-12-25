// Workout page. Everything runs in this browser tab: camera, pose tracking,
// rep counting, fatigue detection, the encouragement coach and data logging.
// Nothing is uploaded anywhere; the video and CSV files download at the end of a session.

import { createTrackers, openCamera, closeCamera, elbowAngles } from './pose.js';
import { FaceTracker } from './facial.js';
import { Workout } from './workout.js';
import { text } from './exercise.js';
import { loadCatalog, getSettings, setSettings, resolveVoice, preloadClips } from './voice.js';
import { downloadAll, download } from './csv.js';
import { SessionRecorder, clock } from './recorder.js';
import { setSteady, clearSteady } from './steady.js';

const $ = (id) => document.getElementById(id);

// ==================== Elements ====================
const exerciseGrid = $('exercise-grid');
const exerciseCount = $('exercise-count');
const exerciseInfo = $('exercise-info');
const infoName = $('info-name');
const infoType = $('info-type');
const infoDescription = $('info-description');
const infoNote = $('info-note');
const categoryTabs = document.querySelectorAll('.category-tab');
const startBtn = $('start-btn');
const stopBtn = $('stop-btn');
const setsInput = $('sets');
const repsInput = $('reps');
const setModeSelect = $('set-mode');
const setModeHint = $('set-mode-hint');
const repsGroup = $('reps-group');
const failureTimeoutGroup = $('failure-timeout-group');
const failureTimeoutInput = $('failure-timeout');
const endSetBtn = $('end-set-btn');
const bestRepsItem = $('best-reps-item');
const bestReps = $('best-reps');
const failureCountdownItem = $('failure-countdown-item');
const failureCountdown = $('failure-countdown');
const armSelectGroup = $('arm-select-group');
const armSelect = $('arm-select');
const currentExercise = $('current-exercise');
const currentSet = $('current-set');
const currentReps = $('current-reps');
const formScore = $('form-score');
const formGrade = $('form-grade');
const fatigueScore = $('fatigue-score');
const fatigueLevel = $('fatigue-level');
const fatigueSignals = $('fatigue-signals');
const fatigueMessages = $('fatigue-messages');
const sigVelocity = $('sig-velocity');
const sigRom = $('sig-rom');
const sigShakiness = $('sig-shakiness');
const sigPause = $('sig-pause');
const encouragementBanner = $('encouragement-banner');
const encouragementText = $('encouragement-text');
const encouragementToggle = $('encouragement-toggle');
const encouragementToggleState = $('encouragement-toggle-state');
const conditionRadios = document.querySelectorAll('input[name="voice-condition"]');
const humanVoiceGroup = $('human-voice-group');
const humanVoiceSelect = $('human-voice-select');
const conditionStatus = $('voice-condition-status');
const recordToggle = $('record-toggle');
const recordToggleState = $('record-toggle-state');
const videoToggle = $('video-toggle');
const videoToggleState = $('video-toggle-state');
const videoHint = $('video-hint');
const recBadge = $('rec-badge');
const recTime = $('rec-time');
const emgFrame = $('emg-frame');
const csvPrefixGroup = $('csv-prefix-group');
const csvPrefixInput = $('csv-prefix');
const csvPathHint = $('csv-path-hint');
const redownloadBtn = $('redownload-btn');
const facePanelToggle = $('face-panel-toggle');
const faceVideoPanel = $('face-video-panel');
const facialStatusPanel = $('facial-status-panel');
const video = $('camera');
const canvas = $('video-canvas');
const videoPlaceholder = $('video-placeholder');
const faceCanvas = $('face-canvas');
const facePlaceholder = $('face-placeholder');
const startCameraBtn = $('start-camera-btn');
const cameraSelectGroup = $('camera-select-group');
const cameraSelect = $('camera-select');
const loadStatus = $('load-status');
const facialFatigueScore = $('facial-fatigue-score');
const facialFatigueLevel = $('facial-fatigue-level');
const faceTracking = $('face-tracking');
const facialSignals = $('facial-signals');
const facialMessages = $('facial-messages');
const sigEar = $('sig-ear');
const sigMouth = $('sig-mouth');
const sigBlink = $('sig-blink');
const sigHead = $('sig-head');

// ==================== State ====================
let definitions = {};
let catalog = null;
let workout = null;
let faceTracker = null;
let trackers = null;
let trackersPromise = null;
let cameraStarted = false;
let selectedExercise = null;
let currentCategory = 'all';
let workoutRunning = false;
let statusCheckInterval = null;
let lastEncouragementTriggerId = 0;
let encouragementHideTimeout = null;
let encouragementEnabled = localStorage.getItem('encouragementEnabled') !== 'false'; // default ON
let csvRecordEnabled = localStorage.getItem('csvRecordEnabled') !== 'false'; // default ON
let videoEnabled = localStorage.getItem('videoRecordEnabled') !== 'false'; // default ON
let clipUrls = {};        // phrase_id -> object URL of the preloaded clip
let lastFiles = [];       // last session's files, for "download again"
let overlayMessage = null; // {text, until, color}
let lastResult = null;
let lastStatus = {};      // latest workout.status(), for the session video
let videoTail = null;     // timer: the video runs on briefly after the last set
const encouragementAudio = new Audio();
const fps = { frames: 0, since: performance.now(), value: 0 };

// ==================== Workout data recording (CSV) ====================
function setCsvRecordEnabled(enabled) {
    csvRecordEnabled = enabled;
    localStorage.setItem('csvRecordEnabled', enabled ? 'true' : 'false');
    recordToggle.classList.toggle('is-on', enabled);
    recordToggle.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    recordToggleState.textContent = enabled ? 'ON' : 'OFF';
    updatePrefixGroup();
}
// The prefix names the CSV files and the video
function updatePrefixGroup() {
    csvPrefixGroup.classList.toggle('disabled', !csvRecordEnabled && !videoEnabled);
}
recordToggle.addEventListener('click', () => setCsvRecordEnabled(!csvRecordEnabled));
setCsvRecordEnabled(csvRecordEnabled);

csvPrefixInput.value = localStorage.getItem('csvPrefix') || '';
csvPrefixInput.addEventListener('input', () => localStorage.setItem('csvPrefix', csvPrefixInput.value.trim()));

function showCsvHint(message, active = true) {
    csvPathHint.textContent = message;
    csvPathHint.classList.toggle('active', Boolean(message) && active);
}

redownloadBtn.addEventListener('click', () => downloadAll(lastFiles));

// ==================== Session video ====================
const VIDEO_TAIL_MS = 4000; // keeps the "workout complete" message and the coach's last line

function showVideoHint(message, isError = false) {
    videoHint.textContent = message;
    videoHint.classList.toggle('active', Boolean(message) && !isError);
    videoHint.classList.toggle('error-text', isError);
}

const recorder = new SessionRecorder({
    onSaved: ({ name, blob }) => {
        recBadge.classList.add('hidden');
        addSessionFile(name, blob);
        showVideoHint(`Video downloaded: ${name} (${(blob.size / 1e6).toFixed(1)} MB)`);
    },
    onError: (e) => {
        console.error('Session video:', e);
        recBadge.classList.add('hidden');
        showVideoHint(`Video problem: ${e.message}. The workout itself is not affected.`, true);
    },
});

function setVideoEnabled(enabled) {
    videoEnabled = enabled && SessionRecorder.supported();
    videoToggle.classList.toggle('is-on', videoEnabled);
    videoToggle.setAttribute('aria-pressed', videoEnabled ? 'true' : 'false');
    videoToggleState.textContent = videoEnabled ? 'ON' : 'OFF';
    updatePrefixGroup();
}
videoToggle.addEventListener('click', () => {
    setVideoEnabled(!videoEnabled);
    localStorage.setItem('videoRecordEnabled', videoEnabled ? 'true' : 'false');
});
setVideoEnabled(videoEnabled);
if (!SessionRecorder.supported()) {
    videoToggle.disabled = true;
    showVideoHint('This browser cannot record video. Use desktop Chrome.', true);
}

function startVideo(base) {
    try {
        recorder.start(base);
        recTime.textContent = '00:00';
        recBadge.classList.remove('hidden');
        showVideoHint('Recording video. It downloads when the workout ends.');
    } catch (e) {
        recorder.onError(e);
    }
}

function drawVideoFrame() {
    if (!recorder.active) return;
    try {
        recorder.draw(videoView());
        recTime.textContent = clock(recorder.seconds);
    } catch (e) {
        console.error('Session video frame:', e);
    }
}

/** What the video shows next to the camera. After the last set it keeps the final numbers. */
function videoView() {
    const s = lastStatus, running = workout.running;
    const reps = running ? workout.engine.getCounter() : workout.session.repEvents.at(-1)?.rep ?? 0;
    const set = running ? workout.setsCompleted + 1 : workout.setsCompleted;
    const signals = s.fatigue_signals || {};
    const emg = emgFrame.contentWindow && emgFrame.contentWindow.EMG;
    const e = emg ? emg.state() : { connected: false };
    const live = e.connected && e.live;
    return {
        camera: canvas,
        face: facePanelVisible ? faceCanvas : null,
        title: s.exercise_name && s.exercise_name !== 'N/A' ? s.exercise_name : currentExercise.textContent,
        rows: [
            ['Set', `${set} / ${workout.setsGoal}`],
            ['Reps', workout.untilFailure ? `${reps} (until failure)` : `${reps} / ${workout.repGoal}`],
            ['Form', s.form_score === undefined ? '--' : `${Math.round(s.avg_form_score || s.form_score)} (${s.form_grade || 'A'})`],
            ['Fatigue score', s.fatigue_score === undefined ? '--' : `${s.fatigue_score}%`],
            ['Fatigue level', (s.fatigue_level || '--').replace(/_/g, ' ')],
            ['Rep velocity', signals.velocity ? `${Math.round(signals.velocity.current_deg_per_sec)} deg/s` : '--'],
            ['Range of motion', signals.rom ? `${Math.round(signals.rom.current_deg)} deg` : '--'],
        ],
        line: encouragementBanner.classList.contains('hidden') ? null : encouragementText.textContent,
        emg: {
            value: !live ? '--' : e.pct !== null ? `${Math.max(0, Math.round(e.pct))}% MVC` : String(Math.round(e.env)),
            state: !e.connected ? 'Sensor not connected' : !e.live ? 'No signal'
                : (e.sim ? 'Simulated, ' : '') + (!e.calibrated ? 'not calibrated' : e.active ? 'contracting' : 'relaxed'),
            active: Boolean(live && e.active),
            trace: live ? emg.recent(8000, 400) : null,
        },
    };
}

// ==================== Set goal: fixed reps / until failure ====================
setModeSelect.value = localStorage.getItem('setMode') === 'failure' ? 'failure' : 'fixed';
failureTimeoutInput.value = localStorage.getItem('failureTimeout') || '10';

const isDurationExercise = (name) => Boolean(name && definitions[name] && definitions[name].info.type === 'duration');

function updateSetMode() {
    const durationEx = isDurationExercise(selectedExercise);
    setModeSelect.options[1].disabled = durationEx;
    const failure = setModeSelect.value === 'failure' && !durationEx;
    repsGroup.classList.toggle('hidden', failure);
    failureTimeoutGroup.classList.toggle('hidden', !failure);
    setModeHint.textContent = durationEx
        ? 'Timed holds always use a fixed number of holds.'
        : failure
            ? `No rep goal: each set continues until the participant can't or won't do another rep. It ends after ${failureTimeoutInput.value || 10} s without a rep (timed from the first rep), or click "End set" / press F.`
            : '';
}
setModeSelect.addEventListener('change', () => { localStorage.setItem('setMode', setModeSelect.value); updateSetMode(); });
failureTimeoutInput.addEventListener('input', () => { localStorage.setItem('failureTimeout', failureTimeoutInput.value); updateSetMode(); });

endSetBtn.addEventListener('click', endSetAtFailure);
document.addEventListener('keydown', (e) => {
    if (e.key.toLowerCase() !== 'f' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName)) return;
    if (!endSetBtn.classList.contains('hidden')) { e.preventDefault(); endSetAtFailure(); }
});

function endSetAtFailure() {
    if (!workoutRunning || !workout.untilFailure) return;
    showSetResult(workout.endSet());
}

// Overlay when a set ends (from the frame loop, the timeout or "End set")
function showSetResult(result) {
    if (!result || !result.setCompleted) return;
    const failureText = workout.untilFailure ? `: ${result.setReps} REPS` : ' COMPLETE!';
    overlayMessage = result.finished
        ? { text: workout.untilFailure ? `WORKOUT COMPLETE! Set ${result.setCompleted}${failureText}`
                                       : `WORKOUT COMPLETE! Avg Score: ${result.avgFormScore}`,
            color: 'rgb(0,200,0)', until: performance.now() + 4000 }
        : { text: `SET ${result.setCompleted}${failureText}`, color: 'rgb(200,0,0)', until: performance.now() + 2500 };
}

// ==================== Models and camera ====================
function loadTrackers() {
    if (!trackersPromise) {
        loadStatus.textContent = 'Loading pose tracking models...';
        trackersPromise = createTrackers().then((t) => {
            trackers = t;
            loadStatus.textContent = '';
            return t;
        }).catch((e) => {
            trackersPromise = null;
            loadStatus.textContent = `Could not load the tracking models: ${e.message}. Reload the page to retry.`;
            loadStatus.classList.add('error-text');
            throw e;
        });
    }
    return trackersPromise;
}

function showCameraError(message) {
    videoPlaceholder.style.display = 'flex';
    let hint = videoPlaceholder.querySelector('.camera-error-hint');
    if (!hint) {
        hint = document.createElement('p');
        hint.className = 'camera-error-hint';
        videoPlaceholder.querySelector('.placeholder-content').appendChild(hint);
    }
    hint.textContent = message || 'Could not start camera.';
    canvas.style.display = 'none';
    faceCanvas.style.display = 'none';
    facePlaceholder.style.display = 'flex';
    cameraStarted = false;
}

async function listCameras() {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    const current = video.srcObject && video.srcObject.getVideoTracks()[0]?.getSettings().deviceId;
    cameraSelect.innerHTML = '';
    cams.forEach((c, i) => {
        const opt = new Option(c.label || `Camera ${i + 1}`, c.deviceId);
        opt.selected = c.deviceId === current;
        cameraSelect.add(opt);
    });
    cameraSelectGroup.classList.toggle('hidden', cams.length < 2);
}

async function startCamera(deviceId) {
    if (cameraStarted && !deviceId) return true;
    startCameraBtn.disabled = true;
    startCameraBtn.textContent = 'Starting...';
    try {
        if (!window.isSecureContext) throw new Error('The camera needs https:// (or localhost).');
        await loadTrackers();
        closeCamera(video);
        const savedId = deviceId || localStorage.getItem('cameraId') || undefined;
        try {
            await openCamera(video, savedId);
        } catch (e) {
            if (!savedId || e.name !== 'OverconstrainedError') throw e;
            await openCamera(video); // the saved camera is gone: use the default one
        }
        const errHint = videoPlaceholder.querySelector('.camera-error-hint');
        if (errHint) errHint.remove();
        cameraStarted = true;
        videoPlaceholder.style.display = 'none';
        canvas.style.display = 'block';
        facePlaceholder.style.display = 'none';
        faceCanvas.style.display = 'block';
        listCameras();
        startFrames();
        return true;
    } catch (e) {
        console.error(e);
        const msg = e.name === 'NotAllowedError'
            ? 'Camera permission was denied. Allow the camera in the address bar, then click Start camera.'
            : e.name === 'NotReadableError'
                ? 'The webcam is in use. Close Zoom/Teams/Camera app and try again.'
                : `Could not start the camera: ${e.message}`;
        showCameraError(msg);
        return false;
    } finally {
        startCameraBtn.disabled = false;
        startCameraBtn.textContent = 'Start camera';
    }
}

startCameraBtn.addEventListener('click', () => startCamera());
cameraSelect.addEventListener('change', () => {
    localStorage.setItem('cameraId', cameraSelect.value);
    startCamera(cameraSelect.value);
});

// ==================== Frame loop ====================
let lastVideoTime = -1;
let faceEvery = 1;      // run face tracking every Nth frame when the machine is slow
let frameIndex = 0;
let inferenceMs = 0;

// Frames follow the screen while the page is visible. When another window covers it or
// another tab is open, Chrome stops that callback, so a steady timer takes over:
// tracking, rep counting and the session video continue.
let framesStarted = false;
let lastScreenFrame = 0;

function startFrames() {
    if (framesStarted) return; // switching cameras keeps the same loop
    framesStarted = true;
    const onScreenFrame = () => {
        requestAnimationFrame(onScreenFrame);
        lastScreenFrame = performance.now();
        processFrame();
    };
    requestAnimationFrame(onScreenFrame);
    setSteady(() => { if (performance.now() - lastScreenFrame > 150) processFrame(); }, 33);
}

function processFrame() {
    if (!cameraStarted) return;
    if (video.readyState < 2 || video.currentTime === lastVideoTime) return;
    lastVideoTime = video.currentTime;

    const w = video.videoWidth, h = video.videoHeight;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const g = canvas.getContext('2d');

    const t0 = performance.now();
    const poseResult = trackers.pose.detectForVideo(video, t0);
    const landmarks = poseResult.landmarks && poseResult.landmarks[0];
    workout.elbows = elbowAngles(poseResult);
    let faceLandmarks = null;
    frameIndex += 1;
    const runFace = frameIndex % faceEvery === 0;
    if (runFace) {
        const faceResult = trackers.face.detectForVideo(video, t0 + 0.001);
        faceLandmarks = faceResult.faceLandmarks && faceResult.faceLandmarks[0] ? faceResult.faceLandmarks[0] : null;
    }
    // Keep ~30 fps for pose: run the face model every other frame on slow machines
    inferenceMs = 0.9 * inferenceMs + 0.1 * (performance.now() - t0);
    faceEvery = inferenceMs > 28 ? 2 : 1;

    g.drawImage(video, 0, 0, w, h);

    if (runFace) {
        workout.facialStatus = faceTracker.process(video, w, h, faceLandmarks, landmarks,
                                                   facePanelVisible ? faceCanvas : null);
    }

    if (workout.running && workout.engine.exercise) {
        if (landmarks) {
            const result = workout.processFrame(landmarks, w, h);
            if (result && result.success) {
                lastResult = result;
                showSetResult(result);
            }
        }
        // Until failure: no rep for the timeout ends the set, person in view or not
        showSetResult(workout.tick());
        const engine = workout.engine;
        if (landmarks) engine.drawVisualization(g, landmarks, w, h);
        if (lastResult && lastResult.feedback) engine.drawFeedback(g, lastResult.feedback, h);
        engine.drawStatus(g, workout.repGoal, workout.setsGoal, workout.setsCompleted);
        engine.drawFormScore(g, w);
        engine.drawFatigue(g, h);
    } else if (!recorder.active) { // not over the end of a session video
        g.textAlign = 'center';
        text(g, 'Select an exercise to begin', w / 2, h / 2, { size: 28, shadow: true });
        text(g, `Available: ${Object.keys(definitions).length} exercises`, w / 2, h / 2 + 40, { size: 20, color: '#c8c8c8', shadow: true });
        g.textAlign = 'start';
    }

    if (overlayMessage && performance.now() < overlayMessage.until) {
        g.font = '700 34px Roboto, Arial, sans-serif';
        const tw = g.measureText(overlayMessage.text).width;
        g.fillStyle = overlayMessage.color;
        g.fillRect(w / 2 - tw / 2 - 16, h / 2 - 34, tw + 32, 52);
        g.fillStyle = '#fff';
        g.fillText(overlayMessage.text, w / 2 - tw / 2, h / 2 + 4);
    }

    fps.frames += 1;
    const now = performance.now();
    if (now - fps.since >= 1000) { fps.value = fps.frames * 1000 / (now - fps.since); fps.frames = 0; fps.since = now; }
    text(g, `FPS: ${fps.value.toFixed(1)}`, w - 110, h - 16, { size: 18, color: 'rgb(0,255,0)', shadow: true });
    drawVideoFrame();
}

// ==================== Exercises ====================
const exerciseCategories = {
    upper: ['push_up', 'hammer_curl', 'bicep_curl', 'preacher_curl', 'tricep_dip', 'shoulder_press', 'lateral_raise'],
    lower: ['squat', 'lunge', 'side_lunge', 'deadlift', 'glute_bridge', 'calf_raise', 'wall_sit', 'leg_raise'],
    cardio: ['mountain_climber', 'high_knees', 'jumping_jack', 'plank'],
};
const exerciseTypeInfo = {
    bilateral: { label: 'Bilateral',
        note: 'This exercise alternates between left and right sides. Each side counts separately (e.g., left curl = 1, right curl = 2).' },
    duration: { label: 'Timed hold',
        note: 'This is a timed hold exercise. The counter shows completed holds.' },
    standard: { label: 'Standard',
        note: 'Standard repetition exercise. Each complete movement cycle counts as 1 rep.' },
};
const exerciseDetails = {
    squat: { name: 'Squat', desc: 'Lower body compound movement targeting quads and glutes' },
    push_up: { name: 'Push Up', desc: 'Upper body pushing exercise for chest and triceps' },
    hammer_curl: { name: 'Hammer Curl', desc: 'Bicep curl with neutral grip, alternating arms' },
    bicep_curl: { name: 'Bicep Curl', desc: 'Classic bicep exercise alternating between arms' },
    preacher_curl: { name: 'Preacher Curl', desc: 'Strict bicep curl on a preacher bench' },
    tricep_dip: { name: 'Tricep Dip', desc: 'Chair/bench dips for tricep strength' },
    shoulder_press: { name: 'Shoulder Press', desc: 'Overhead pressing for shoulder development' },
    lateral_raise: { name: 'Lateral Raise', desc: 'Side raises for shoulder width' },
    lunge: { name: 'Lunge', desc: 'Forward lunge alternating between legs' },
    side_lunge: { name: 'Side Lunge', desc: 'Lateral lunge for inner thigh and glutes' },
    deadlift: { name: 'Deadlift', desc: 'Hip hinge movement for hamstrings and back' },
    glute_bridge: { name: 'Glute Bridge', desc: 'Hip bridge for glute activation' },
    calf_raise: { name: 'Calf Raise', desc: 'Standing raises for calf muscles' },
    wall_sit: { name: 'Wall Sit', desc: 'Isometric hold against wall for quad endurance' },
    leg_raise: { name: 'Leg Raise', desc: 'Lying leg raises for lower abs' },
    plank: { name: 'Plank', desc: 'Core stabilization hold exercise' },
    mountain_climber: { name: 'Mountain Climber', desc: 'Dynamic cardio with alternating knee drives' },
    high_knees: { name: 'High Knees', desc: 'Running in place with high knee lifts' },
    jumping_jack: { name: 'Jumping Jack', desc: 'Classic full body cardio movement' },
};
const typeOf = (info) => (info.type === 'duration' ? 'duration' : info.bilateral ? 'bilateral' : 'standard');

function renderExercises() {
    const names = Object.keys(definitions).sort();
    exerciseGrid.innerHTML = '';
    names.filter((n) => currentCategory === 'all' || exerciseCategories[currentCategory]?.includes(n)).forEach((name) => {
        const info = definitions[name].info;
        const details = exerciseDetails[name] || { name: info.name };
        const type = typeOf(info);
        const div = document.createElement('button');
        div.type = 'button';
        div.className = 'exercise-option' + (name === selectedExercise ? ' selected' : '');
        div.dataset.exercise = name;
        div.setAttribute('aria-pressed', String(name === selectedExercise));
        div.innerHTML = `<span class="exercise-name"></span>
            <span class="exercise-type type-${type}">${exerciseTypeInfo[type].label}</span>`;
        div.querySelector('.exercise-name').textContent = details.name;
        div.addEventListener('click', () => selectExercise(name));
        exerciseGrid.appendChild(div);
    });
}

function selectExercise(name) {
    if (workoutRunning) return;
    const info = definitions[name].info;
    selectedExercise = name;
    document.querySelectorAll('.exercise-option').forEach((o) => {
        o.classList.toggle('selected', o.dataset.exercise === name);
        o.setAttribute('aria-pressed', String(o.dataset.exercise === name));
    });
    const details = exerciseDetails[name] || { name: info.name, desc: info.description };
    const typeInfo = exerciseTypeInfo[typeOf(info)];
    infoName.textContent = details.name;
    infoType.textContent = typeInfo.label;
    infoType.className = `exercise-type type-${typeOf(info)}`;
    infoDescription.textContent = details.desc;
    infoNote.textContent = typeInfo.note;
    exerciseInfo.classList.remove('hidden');
    // Only bilateral exercises offer a single-arm mode; reset it for each exercise
    armSelect.value = 'both';
    armSelectGroup.classList.toggle('hidden', !info.bilateral);
    updateSetMode();
}

categoryTabs.forEach((tab) => tab.addEventListener('click', () => {
    categoryTabs.forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    currentCategory = tab.dataset.category;
    renderExercises();
}));

// ==================== Start / stop ====================
startBtn.addEventListener('click', async () => {
    if (startBtn.disabled) return;
    if (!selectedExercise) { alert('Please select an exercise first!'); return; }
    const sets = parseInt(setsInput.value, 10), reps = parseInt(repsInput.value, 10);
    const untilFailure = setModeSelect.value === 'failure' && !isDurationExercise(selectedExercise);
    const failureTimeout = parseFloat(failureTimeoutInput.value);
    if (isNaN(sets) || sets < 1 || (!untilFailure && (isNaN(reps) || reps < 1))) {
        alert('Please enter valid numbers for sets and repetitions.');
        return;
    }
    if (untilFailure && (isNaN(failureTimeout) || failureTimeout < 4 || failureTimeout > 60)) {
        alert('The no-rep time must be between 4 and 60 seconds.');
        return;
    }
    startBtn.disabled = true;
    try {
        if (!(await startCamera())) { startBtn.disabled = false; return; }

        // Lock the voice for the whole session and load its clips up front
        const voice = resolveVoice(catalog);
        Object.values(clipUrls).forEach((u) => URL.revokeObjectURL(u));
        clipUrls = await preloadClips(voice);
        voice.clips = Object.fromEntries(Object.entries(voice.clips).filter(([id]) => clipUrls[id]));

        clearTimeout(videoTail);
        await recorder.stop(); // the previous video may still be running its last seconds
        if (videoEnabled) await recorder.prepare();

        const activeSide = armSelectGroup.classList.contains('hidden') ? 'both' : armSelect.value;
        faceTracker.reset();
        const res = workout.start({ exerciseType: selectedExercise, sets, reps, activeSide,
                                    recordCsv: csvRecordEnabled, prefix: csvPrefixInput.value, voice,
                                    untilFailure, failureTimeout });
        if (!res.success) throw new Error(res.error);
        workout.coach.setEnabled(encouragementEnabled);

        workoutRunning = true;
        lastResult = null;
        lastStatus = {};
        overlayMessage = null;
        stopBtn.disabled = false;
        setConditionLocked(true);
        setModeSelect.disabled = videoToggle.disabled = recordToggle.disabled = true;
        endSetBtn.classList.toggle('hidden', !untilFailure);
        bestRepsItem.classList.toggle('hidden', !untilFailure || sets < 2);
        failureCountdownItem.classList.toggle('hidden', !untilFailure);
        redownloadBtn.classList.add('hidden');
        showCsvHint(csvRecordEnabled ? `Recording this session. Files download when it ends: ${res.base}.csv` : '');
        showVoiceStatus(voice);

        const details = exerciseDetails[selectedExercise] || { name: selectedExercise };
        // emg_link.js records EMG alongside the workout
        document.dispatchEvent(new CustomEvent('workout:start', {
            detail: { exercise: details.name, side: activeSide, session: workout.session },
        }));
        currentExercise.textContent = details.name;
        currentSet.textContent = `1 / ${sets}`;
        currentReps.textContent = untilFailure ? '0' : `0 / ${reps}`;
        bestReps.textContent = '--';
        failureCountdown.textContent = 'after the first rep';
        formScore.textContent = '100';
        formGrade.textContent = 'A';
        formGrade.className = 'status-value form-grade grade-a';
        updateFatigueDisplay({ fatigue_score: 100, fatigue_level: 'warming_up' });
        showVideoHint('');
        if (videoEnabled) startVideo(res.base);
        statusCheckInterval = setSteady(checkStatus, 500);
    } catch (e) {
        console.error(e);
        startBtn.disabled = false;
        alert('Failed to start exercise: ' + e.message);
    }
});

stopBtn.addEventListener('click', () => {
    workout.stop();
    resetWorkoutUI();
    finishSession();
    recorder.stop();
});

// The session ended (all sets done, or Stop): download its files
function finishSession() {
    lastFiles = workout.files();
    if (!lastFiles.length) { showCsvHint(''); return; }
    downloadAll(lastFiles);
    redownloadBtn.classList.remove('hidden');
    showCsvHint(`Downloaded: ${lastFiles.map((f) => f.name).join(', ')} (Chrome's download folder).`);
}

// The EMG file and the video are ready a little after the CSV files
function addSessionFile(name, content) {
    lastFiles = lastFiles.filter((f) => f.name !== name).concat({ name, text: content });
    redownloadBtn.classList.toggle('hidden', workoutRunning);
    download(name, content);
}
document.addEventListener('workout:emg-file', (e) => addSessionFile(e.detail.name, e.detail.text));

window.addEventListener('beforeunload', (e) => {
    if (workoutRunning || recorder.active) { e.preventDefault(); e.returnValue = ''; }
});

// ==================== Status (every 500 ms, like the old /get_status poll) ====================
function checkStatus() {
    showSetResult(workout.tick()); // also here, in case the camera stops sending frames
    const data = workout.status();
    if (!data.exercise_running && workoutRunning) {
        // Workout has ended. The last set's "set complete" line comes in this
        // same status: show it after the reset so its banner isn't cleared.
        resetWorkoutUI();
        handleEncouragement(data);
        finishSession();
        videoTail = setTimeout(() => recorder.stop(), VIDEO_TAIL_MS);
        return;
    }
    lastStatus = data;
    currentSet.textContent = `${data.current_set} / ${data.total_sets}`;
    if (data.until_failure) {
        currentReps.textContent = String(data.current_reps);
        bestReps.textContent = data.best_reps ? `${data.best_reps} reps` : '--';
        const idle = data.since_last_rep;
        const left = idle === null ? null : Math.max(0, data.failure_timeout - idle);
        failureCountdown.textContent = left === null ? 'after the first rep'
            : idle < 2 ? `after ${data.failure_timeout} s without a rep` : `in ${Math.ceil(left)} s without a rep`;
        failureCountdown.classList.toggle('urgent', left !== null && idle >= 2);
    } else {
        currentReps.textContent = `${data.current_reps} / ${data.rep_goal}`;
    }
    if (data.form_score !== undefined) {
        formScore.textContent = Math.round(data.avg_form_score || data.form_score);
        const grade = data.form_grade || 'A';
        formGrade.textContent = grade;
        formGrade.className = `status-value form-grade grade-${grade.toLowerCase()}`;
    }
    if (data.fatigue_score !== undefined) updateFatigueDisplay(data);
    handleEncouragement(data);
}

// Facial panel updates whenever the camera runs, also between workouts
setInterval(() => {
    const f = workout && workout.facialStatus;
    if (cameraStarted && f && Object.keys(f).length) updateFacialFatigueDisplay({ ...f, face_tracking: f.tracking });
}, 600);

// ==================== Encouragement ====================
function handleEncouragement(data) {
    if (!encouragementEnabled) return;
    const id = data.encouragement_trigger_id || 0;
    if (id === 0 || id === lastEncouragementTriggerId || !data.encouragement_message) return;
    lastEncouragementTriggerId = id;
    showEncouragement(data.encouragement_message, data.encouragement_situation, clipUrls[data.encouragement_phrase_id]);
}

function setEncouragementEnabled(enabled) {
    encouragementEnabled = enabled;
    localStorage.setItem('encouragementEnabled', enabled ? 'true' : 'false');
    encouragementToggle.classList.toggle('is-on', enabled);
    encouragementToggle.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    encouragementToggleState.textContent = enabled ? 'ON' : 'OFF';
    if (workout) workout.coach.setEnabled(enabled);
    if (!enabled) {
        encouragementBanner.classList.add('hidden');
        clearTimeout(encouragementHideTimeout);
        encouragementHideTimeout = null;
        stopVoice();
    }
}
encouragementToggle.addEventListener('click', () => setEncouragementEnabled(!encouragementEnabled));
setEncouragementEnabled(encouragementEnabled);

function showEncouragement(message, situation, audioUrl) {
    encouragementText.textContent = message;
    encouragementBanner.dataset.situation = situation || '';
    encouragementBanner.classList.remove('hidden');
    clearTimeout(encouragementHideTimeout);
    const hideBanner = () => {
        encouragementBanner.classList.add('hidden');
        clearTimeout(encouragementHideTimeout);
        encouragementHideTimeout = null;
    };
    encouragementHideTimeout = setTimeout(hideBanner, 15000); // in case audio never ends
    speak(message, audioUrl, hideBanner);
}

function stopVoice() {
    encouragementAudio.pause();
    recorder.stopClip();
    encouragementAudio.onended = encouragementAudio.onerror = null;
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
}

// Plays the active condition's clip. Without one, the browser's own speech
// says the line, and the encouragement CSV records that fallback.
function speak(message, audioUrl, onDone) {
    stopVoice(); // never stack overlapping lines
    const done = () => { if (onDone) onDone(); };
    if (audioUrl) {
        let fellBack = false;
        const fallBack = (reason) => {
            if (fellBack) return;
            fellBack = true;
            console.warn('Encouragement clip failed, using browser speech:', reason);
            speakWithBrowser(message, done);
        };
        encouragementAudio.src = audioUrl;
        encouragementAudio.onended = done;
        encouragementAudio.onerror = () => fallBack('load error');
        recorder.playClip(audioUrl);
        encouragementAudio.play().catch((e) => { if (e.name !== 'AbortError') fallBack(e); });
        return;
    }
    speakWithBrowser(message, done);
}

function speakWithBrowser(message, onDone) {
    if (!('speechSynthesis' in window)) { onDone(); return; }
    const u = new SpeechSynthesisUtterance(message);
    u.onend = onDone;
    u.onerror = onDone;
    window.speechSynthesis.speak(u);
}

// ==================== Voice condition ====================
function showVoiceStatus(voice) {
    conditionRadios.forEach((r) => { r.checked = r.value === voice.condition; });
    humanVoiceGroup.classList.toggle('hidden', voice.condition !== 'human');
    const s = voice.status;
    const who = voice.condition === 'human' ? `Human voice: ${voice.label}` : `AI voice: ${voice.label}`;
    if (voice.condition === 'human' && !voice.id) {
        conditionStatus.textContent = 'No recorded voice on this site yet. See the Voices page for how to add one.';
    } else if (!s.complete) {
        conditionStatus.textContent = `${who} - ${s.ready}/${s.total} clips. Missing lines use the browser voice.`;
    } else {
        conditionStatus.textContent = `${who} - all ${s.total} lines ready.`;
    }
    const ok = s.complete && !(voice.condition === 'human' && !voice.id);
    conditionStatus.classList.toggle('error-text', !ok);
    conditionStatus.classList.toggle('active', ok);
}

function setConditionLocked(locked) {
    conditionRadios.forEach((r) => { r.disabled = locked; });
    humanVoiceSelect.disabled = locked;
}

function renderHumanVoices() {
    const { humanId } = getSettings(catalog);
    humanVoiceSelect.innerHTML = '';
    for (const v of catalog.voices.human || []) humanVoiceSelect.add(new Option(v.label, v.id, false, v.id === humanId));
    if (!humanVoiceSelect.options.length) humanVoiceSelect.add(new Option('No recorded voices yet', ''));
}

conditionRadios.forEach((r) => r.addEventListener('change', () => {
    setSettings({ condition: r.value });
    showVoiceStatus(resolveVoice(catalog));
}));
humanVoiceSelect.addEventListener('change', () => {
    if (humanVoiceSelect.value) setSettings({ humanId: humanVoiceSelect.value });
    showVoiceStatus(resolveVoice(catalog));
});

// ==================== Facial fatigue panel ====================
let facePanelVisible = localStorage.getItem('facePanelVisible') === 'true';
function setFacePanelVisible(visible) {
    facePanelVisible = visible;
    localStorage.setItem('facePanelVisible', visible ? 'true' : 'false');
    faceVideoPanel.classList.toggle('hidden', !visible);
    facialStatusPanel.classList.toggle('hidden', !visible);
    facePanelToggle.classList.toggle('is-on', visible);
    facePanelToggle.setAttribute('aria-pressed', visible ? 'true' : 'false');
    facePanelToggle.textContent = visible ? 'Hide face panel' : 'Show face panel';
}
facePanelToggle.addEventListener('click', () => setFacePanelVisible(!facePanelVisible));
setFacePanelVisible(facePanelVisible);

// ==================== Status display ====================
function setMessages(el, messages, cls) {
    el.classList.toggle('hidden', !messages.length);
    el.innerHTML = '';
    for (const m of messages) {
        const p = document.createElement('p');
        p.className = cls;
        p.textContent = m;
        el.appendChild(p);
    }
}

function updateFatigueDisplay(data) {
    const level = data.fatigue_level || 'fresh';
    fatigueScore.textContent = `${data.fatigue_score ?? 100}%`;
    fatigueLevel.textContent = level.replace(/_/g, ' ');
    fatigueScore.className = `status-value fatigue-score level-${level}`;
    fatigueLevel.className = `status-value fatigue-level level-${level}`;
    const s = data.fatigue_signals || {};
    if (s.velocity) {
        fatigueSignals.classList.remove('hidden');
        sigVelocity.textContent = `${Math.round(s.velocity.ratio * 100)}%`;
        sigRom.textContent = `${Math.round((s.rom?.ratio || 1) * 100)}%`;
        sigShakiness.textContent = `${Math.round((s.shakiness?.ratio || 1) * 100)}%`;
        sigPause.textContent = `${Math.round((s.pause?.ratio || 1) * 100)}%`;
    } else if (s.reps_needed) {
        fatigueSignals.classList.remove('hidden');
        sigVelocity.textContent = sigRom.textContent = sigPause.textContent = '…';
        sigShakiness.textContent = data.live_shakiness != null ? String(data.live_shakiness) : '…';
    }
    setMessages(fatigueMessages, data.fatigue_messages || [], 'fatigue-msg');
}

function updateFacialFatigueDisplay(data) {
    if (data.facial_fatigue_score === undefined) return;
    const level = data.facial_fatigue_level || 'fresh';
    facialFatigueScore.textContent = `${data.facial_fatigue_score}%`;
    facialFatigueLevel.textContent = level.replace(/_/g, ' ');
    facialFatigueScore.className = `status-value facial-fatigue-score level-${level}`;
    facialFatigueLevel.className = `status-value facial-fatigue-level level-${level}`;
    if (data.face_tracking) { faceTracking.textContent = 'Locked'; faceTracking.style.color = '#27ae60'; }
    else { faceTracking.textContent = 'Searching'; faceTracking.style.color = '#e67e22'; }
    const s = data.facial_signals || {};
    if (s.ear) {
        facialSignals.classList.remove('hidden');
        sigEar.textContent = `${Math.round((s.ear.ratio || 1) * 100)}%`;
        sigMouth.textContent = `${Math.round((s.mouth?.ratio || 1) * 100)}%`;
        sigBlink.textContent = s.blink_rate_per_min != null ? String(s.blink_rate_per_min) : '--';
        sigHead.textContent = `${Math.round((s.head_ratio || 1) * 100)}%`;
    }
    setMessages(facialMessages, data.facial_messages || [], 'fatigue-msg facial-msg');
}

function resetWorkoutUI() {
    workoutRunning = false;
    document.dispatchEvent(new CustomEvent('workout:stop'));
    startBtn.disabled = false;
    stopBtn.disabled = true;
    setConditionLocked(false);
    setModeSelect.disabled = recordToggle.disabled = false;
    videoToggle.disabled = !SessionRecorder.supported();
    endSetBtn.classList.add('hidden');
    bestRepsItem.classList.add('hidden');
    failureCountdownItem.classList.add('hidden');
    failureCountdown.classList.remove('urgent');
    clearSteady(statusCheckInterval);
    statusCheckInterval = null;
    currentExercise.textContent = 'Not started';
    currentSet.textContent = '0 / 0';
    currentReps.textContent = '0 / 0';
    formScore.textContent = '--';
    formGrade.textContent = '--';
    formGrade.className = 'status-value form-grade';
    fatigueScore.textContent = '--';
    fatigueLevel.textContent = '--';
    fatigueScore.className = 'status-value fatigue-score';
    fatigueLevel.className = 'status-value fatigue-level';
    fatigueSignals.classList.add('hidden');
    setMessages(fatigueMessages, [], '');
    lastEncouragementTriggerId = 0;
    encouragementBanner.classList.add('hidden');
    clearTimeout(encouragementHideTimeout);
    encouragementHideTimeout = null;
    // The voice is NOT stopped: a line triggered on the final rep plays to the end
}

// ==================== Init ====================
async function init() {
    try {
        const [defs, cat] = await Promise.all([
            fetch('data/exercises.json', { cache: 'no-cache' }).then((r) => r.json()),
            loadCatalog(),
        ]);
        definitions = defs;
        catalog = cat;
    } catch (e) {
        console.error(e);
        exerciseGrid.innerHTML = '<div class="error">Failed to load exercises</div>';
        return;
    }
    workout = new Workout({ definitions, scriptLines: catalog.script.lines });
    faceTracker = new FaceTracker();
    window.fitnessWorkout = workout; // for the console and the EMG link
    exerciseCount.textContent = `(${Object.keys(definitions).length} exercises)`;
    renderExercises();
    updateSetMode();
    renderHumanVoices();
    showVoiceStatus(resolveVoice(catalog));
    loadTrackers().catch(() => {}); // start downloading the models straight away
}

init();
