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
