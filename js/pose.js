// MediaPipe Pose Landmarker (full model: what the local app's model_complexity=1
// used) and Face Landmarker, both served from this site (vendor/) so a session
// never depends on an outside CDN and the model version never changes mid-study.

import { FilesetResolver, PoseLandmarker, FaceLandmarker } from '../vendor/mediapipe/vision_bundle.mjs';

const WASM = new URL('../vendor/mediapipe/wasm', import.meta.url).href;
const POSE_MODEL = new URL('../vendor/models/pose_landmarker_full.task', import.meta.url).href;
const FACE_MODEL = new URL('../vendor/models/face_landmarker.task', import.meta.url).href;

async function create(Task, options) {
    const fileset = await FilesetResolver.forVisionTasks(WASM);
    try {
        return await Task.createFromOptions(fileset, { ...options, baseOptions: { ...options.baseOptions, delegate: 'GPU' } });
    } catch (e) {
        console.warn(`${Task.name}: GPU unavailable, using CPU`, e);
        return Task.createFromOptions(fileset, { ...options, baseOptions: { ...options.baseOptions, delegate: 'CPU' } });
    }
}

export async function createTrackers() {
    const [pose, face] = await Promise.all([
        create(PoseLandmarker, {
            baseOptions: { modelAssetPath: POSE_MODEL },
            runningMode: 'VIDEO',
            numPoses: 1,
            minPoseDetectionConfidence: 0.5,
            minPosePresenceConfidence: 0.5,
            minTrackingConfidence: 0.5,
        }),
        create(FaceLandmarker, {
            baseOptions: { modelAssetPath: FACE_MODEL },
            runningMode: 'VIDEO',
            numFaces: 1,
            minFaceDetectionConfidence: 0.3,
            minFacePresenceConfidence: 0.3,
            minTrackingConfidence: 0.3,
        }),
    ]);
    return { pose, face };
}

/**
 * Elbow angles in degrees (180 = straight arm), for Unity: they keep the virtual hand moving
 * while the headset can't see the real one. Measured in 3D, so they don't depend on where the
 * webcam stands. -1 when the arm isn't clearly visible.
 */
export function elbowAngles(poseResult) {
    const points = poseResult.worldLandmarks && poseResult.worldLandmarks[0];
    const angle = (shoulder, elbow, wrist) => {
        if (!points || [shoulder, elbow, wrist].some((i) => points[i].visibility < 0.5)) return -1;
        const [s, e, w] = [points[shoulder], points[elbow], points[wrist]];
        const a = [s.x - e.x, s.y - e.y, s.z - e.z], b = [w.x - e.x, w.y - e.y, w.z - e.z];
        const cos = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(...a) * Math.hypot(...b) + 1e-9);
        return Math.round(Math.acos(Math.min(1, Math.max(-1, cos))) * 1800 / Math.PI) / 10;
    };
    return { left: angle(11, 13, 15), right: angle(12, 14, 16), at: performance.now() };
}

/** Open the webcam at 1280x720 / 30 fps (as the local app asked OpenCV for). */
export async function openCamera(video, deviceId) {
    const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
            width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 },
            ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        },
    });
    video.srcObject = stream;
    await video.play();
    return stream;
}

export function closeCamera(video) {
    const stream = video.srcObject;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
}
