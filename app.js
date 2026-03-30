const visionModule =
  await import("https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14");

const { FaceLandmarker, FilesetResolver } = visionModule;

const startButton = document.getElementById("startButton");
const videoUrlInput = document.getElementById("videoUrl");
const cameraFeed = document.getElementById("cameraFeed");
const overlayCanvas = document.getElementById("overlayCanvas");
const statusText = document.getElementById("statusText");
const videoOverlay = document.getElementById("videoOverlay");
const interruptionVideo = document.getElementById("interruptionVideo");
const closeButton = document.getElementById("closeButton");

const canvasContext = overlayCanvas.getContext("2d");
const DEFAULT_VIDEO_URL = videoUrlInput.value.trim();

let faceLandmarker = null;
let cameraStream = null;
let animationFrameId = null;
let isRunning = false;
let lookingDownForMs = 0;
let lookingAtScreenForMs = 0;
let lastFrameAt = 0;
let cooldownUntil = 0;
let baselinePitch = null;
let baselineSamples = [];
let isCalibrating = false;

const DOWN_DELTA_THRESHOLD = 8;
const HOLD_MS = 1800;
const COOLDOWN_MS = 15000;
const RETURN_TO_SCREEN_MS = 500;
const CALIBRATION_SAMPLE_COUNT = 45;

function setStatus(text) {
  statusText.textContent = text;
}

function estimatePitch(landmarks) {
  const noseTip = landmarks[1];
  const forehead = landmarks[10];
  const chin = landmarks[152];
  const leftEye = landmarks[33];
  const rightEye = landmarks[263];

  if (!noseTip || !forehead || !chin || !leftEye || !rightEye) {
    return 0;
  }

  const eyeCenterY = (leftEye.y + rightEye.y) / 2;
  const faceHeight = Math.max(chin.y - forehead.y, 0.001);
  const normalizedNoseDrop = (noseTip.y - eyeCenterY) / faceHeight;
  return normalizedNoseDrop * 110;
}

function resetCalibration() {
  baselinePitch = null;
  baselineSamples = [];
  isCalibrating = true;
}

function collectCalibrationSample(pitch) {
  if (!isCalibrating) {
    return;
  }

  baselineSamples.push(pitch);

  if (baselineSamples.length >= CALIBRATION_SAMPLE_COUNT) {
    const total = baselineSamples.reduce((sum, value) => sum + value, 0);
    baselinePitch = total / baselineSamples.length;
    baselineSamples = [];
    isCalibrating = false;
    setStatus("Calibrated. Now watching for phone-looking.");
  } else {
    setStatus("Calibrating. Keep looking at the screen.");
  }
}

function drawFace(landmarks, isLookingDown) {
  const width = cameraFeed.videoWidth;
  const height = cameraFeed.videoHeight;

  overlayCanvas.width = width;
  overlayCanvas.height = height;
  canvasContext.clearRect(0, 0, width, height);

  if (!landmarks) {
    return;
  }

  canvasContext.fillStyle = isLookingDown ? "#ff5a36" : "#26c281";

  for (const point of landmarks) {
    canvasContext.beginPath();
    canvasContext.arc(point.x * width, point.y * height, 2, 0, Math.PI * 2);
    canvasContext.fill();
  }
}

async function createLandmarker() {
  if (faceLandmarker) {
    return faceLandmarker;
  }

  const filesetResolver = await FilesetResolver.forVisionTasks(
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm",
  );

  faceLandmarker = await FaceLandmarker.createFromOptions(filesetResolver, {
    baseOptions: {
      modelAssetPath:
        "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
    },
    runningMode: "VIDEO",
    numFaces: 1,
  });

  return faceLandmarker;
}

async function showReminderVideo() {
  const url = videoUrlInput.value.trim() || DEFAULT_VIDEO_URL;
  if (!url) {
    setStatus("Add a video URL first.");
    return;
  }

  cooldownUntil = Date.now() + COOLDOWN_MS;
  videoOverlay.classList.remove("hidden");
  interruptionVideo.src = url;
  interruptionVideo.currentTime = 0;

  try {
    interruptionVideo.muted = false;
    interruptionVideo.volume = 1;
    await interruptionVideo.play();
  } catch (error) {
    setStatus("Video opened. If sound is blocked, press play once.");
  }
}

function closeReminderVideo() {
  interruptionVideo.pause();
  videoOverlay.classList.add("hidden");
  lookingDownForMs = 0;
  lookingAtScreenForMs = 0;
}

function stopCamera() {
  isRunning = false;
  startButton.textContent = "Start";
  lookingDownForMs = 0;
  lookingAtScreenForMs = 0;
  resetCalibration();

  if (animationFrameId) {
    cancelAnimationFrame(animationFrameId);
    animationFrameId = null;
  }

  if (cameraStream) {
    for (const track of cameraStream.getTracks()) {
      track.stop();
    }
    cameraStream = null;
  }

  cameraFeed.srcObject = null;
  canvasContext.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
  setStatus("Camera stopped.");
}

function detectLoop() {
  if (!isRunning) {
    return;
  }

  const now = performance.now();
  const elapsed = now - lastFrameAt;
  lastFrameAt = now;

  if (cameraFeed.readyState >= 2) {
    const result = faceLandmarker.detectForVideo(cameraFeed, now);
    const landmarks = result.faceLandmarks[0];

    if (!landmarks) {
      lookingDownForMs = 0;
      lookingAtScreenForMs = 0;
      drawFace(null, false);
      setStatus("No face detected.");
    } else {
      const pitch = estimatePitch(landmarks);
      collectCalibrationSample(pitch);

      if (baselinePitch === null) {
        drawFace(landmarks, false);
        animationFrameId = requestAnimationFrame(detectLoop);
        return;
      }

      const pitchDelta = pitch - baselinePitch;
      const isLookingDown = pitchDelta >= DOWN_DELTA_THRESHOLD;

      drawFace(landmarks, isLookingDown);

      if (
        isLookingDown &&
        Date.now() >= cooldownUntil &&
        videoOverlay.classList.contains("hidden")
      ) {
        lookingDownForMs += elapsed;
        lookingAtScreenForMs = 0;
        setStatus("Looking down detected.");
      } else {
        lookingDownForMs = Math.max(0, lookingDownForMs - elapsed * 1.2);
        if (!videoOverlay.classList.contains("hidden") && !isLookingDown) {
          lookingAtScreenForMs += elapsed;
          setStatus("Back on screen detected. Closing video...");
        } else {
          lookingAtScreenForMs = 0;
          setStatus("Watching...");
        }
        if (!isLookingDown) {
          baselinePitch = baselinePitch * 0.98 + pitch * 0.02;
        }
      }

      if (lookingDownForMs >= HOLD_MS) {
        lookingDownForMs = 0;
        showReminderVideo();
      }

      if (
        !videoOverlay.classList.contains("hidden") &&
        lookingAtScreenForMs >= RETURN_TO_SCREEN_MS
      ) {
        closeReminderVideo();
        setStatus("Watching...");
      }
    }
  }

  animationFrameId = requestAnimationFrame(detectLoop);
}

async function startCamera() {
  await createLandmarker();

  cameraStream = await navigator.mediaDevices.getUserMedia({
    video: {
      facingMode: "user",
      width: { ideal: 1280 },
      height: { ideal: 720 },
    },
    audio: false,
  });

  cameraFeed.srcObject = cameraStream;
  await cameraFeed.play();
  isRunning = true;
  resetCalibration();
  startButton.textContent = "Stop";
  lastFrameAt = performance.now();
  setStatus("Camera is running. Keep looking at the screen for calibration.");
  detectLoop();
}

async function toggleCamera() {
  if (isRunning) {
    stopCamera();
    return;
  }

  try {
    setStatus("Starting camera...");
    await startCamera();
  } catch (error) {
    stopCamera();
    setStatus(`Could not start camera: ${error.message}`);
  }
}

startButton.addEventListener("click", toggleCamera);
closeButton.addEventListener("click", closeReminderVideo);

if (!videoUrlInput.value.trim()) {
  videoUrlInput.value = DEFAULT_VIDEO_URL;
}
