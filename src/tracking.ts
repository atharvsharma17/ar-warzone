export type TrackingMode = 'initializing' | 'lite';

export interface TrackingOptions {
  videoElement: HTMLVideoElement;
  startButton: HTMLButtonElement;
  shootButton: HTMLButtonElement;
  statusElement?: HTMLElement | null;
  deferStart?: boolean;
  onModeChanged?: (mode: TrackingMode) => void;
  onTrackingStatus?: (badge: string, active: boolean) => void;
}

export interface TrackingStartResult {
  gyroOk: boolean;
  cameraOk: boolean;
  cameraError: string | null;
}

export interface LookDelta {
  yaw: number;
  pitch: number;
}

export interface TrackingController {
  readonly mode: TrackingMode;
  start: () => Promise<TrackingStartResult>;
  update: (dt: number) => void;
  requestGyroPermission: () => Promise<boolean>;
  recenter: () => void;
  setBaseSensitivity: (scale: number) => void;
  setAimSensitivity: (scale: number) => void;
  getCenterDepthMeters: () => number | null;
  getLookDelta: () => LookDelta;
  getYawDegrees: () => number;
  getPitchDegrees: () => number;
  dispose: () => void;
}

interface DeviceOrientationEventWithPermission extends DeviceOrientationEvent {
  requestPermission?: () => Promise<'granted' | 'denied'>;
}

interface Quat4 {
  x: number;
  y: number;
  z: number;
  w: number;
}

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const HALF_SQRT_2 = Math.SQRT1_2;

function setQuatFromYawPitchRoll(
  out: Quat4,
  yaw: number,
  pitch: number,
  roll: number,
): void {
  const halfRoll = roll * 0.5;
  const halfPitch = pitch * 0.5;
  const halfYaw = yaw * 0.5;

  const sinRoll = Math.sin(halfRoll);
  const cosRoll = Math.cos(halfRoll);
  const sinPitch = Math.sin(halfPitch);
  const cosPitch = Math.cos(halfPitch);
  const sinYaw = Math.sin(halfYaw);
  const cosYaw = Math.cos(halfYaw);

  out.x = cosYaw * sinPitch * cosRoll + sinYaw * cosPitch * sinRoll;
  out.y = sinYaw * cosPitch * cosRoll - cosYaw * sinPitch * sinRoll;
  out.z = cosYaw * cosPitch * sinRoll - sinYaw * sinPitch * cosRoll;
  out.w = cosYaw * cosPitch * cosRoll + sinYaw * sinPitch * sinRoll;
}

function multiplyQuatInPlace(a: Quat4, b: Quat4): void {
  const ax = a.x;
  const ay = a.y;
  const az = a.z;
  const aw = a.w;
  const bx = b.x;
  const by = b.y;
  const bz = b.z;
  const bw = b.w;

  a.x = aw * bx + ax * bw + ay * bz - az * by;
  a.y = aw * by - ax * bz + ay * bw + az * bx;
  a.z = aw * bz + ax * by - ay * bx + az * bw;
  a.w = aw * bw - ax * bx - ay * by - az * bz;
}

export async function initTracking(
  options: TrackingOptions,
): Promise<TrackingController> {
  const {
    videoElement,
    startButton,
    shootButton,
    statusElement,
    deferStart = false,
    onModeChanged,
    onTrackingStatus,
  } = options;

  let currentMode: TrackingMode = 'initializing';
  let disposed = false;
  let mediaStream: MediaStream | null = null;

  // Pre-allocated quaternion scratch structs (zero per-frame allocations)
  const targetQuat: Quat4 = { x: 0, y: 0, z: 0, w: 1 };
  const screenQuat: Quat4 = { x: 0, y: 0, z: 0, w: 1 };
  const constantTiltQuat: Quat4 = { x: -HALF_SQRT_2, y: 0, z: 0, w: HALF_SQRT_2 };
  let smoothedPitchDeg = 0;
  let continuousYawDeg = 0;
  let smoothedYawDeg = 0;
  let yawOffsetDeg = 0;
  let pitchOffsetDeg = 0;

  let gyroActive = false;
  let hasGyroData = false;
  let gyroListening = false;
  let gyroCheckTimer: number | null = null;
  let rearCameraActive = false;
  let lastCameraError: string | null = null;
  let alphaDeg = 0;
  let betaDeg = 90;
  let gammaDeg = 0;
  let prevAlphaDeg = 0;
  let prevBetaDeg = 90;
  let lookDeltaAccumYaw = 0;
  let lookDeltaAccumPitch = 0;
  let baseSensitivity = 1;
  let scopeSensitivity = 1;
  let aimSensitivity = 1;
  let lastScreenAngle = 0;
  let orientationRecenterTimer: number | null = null;
  const lookDeltaRef: LookDelta = { yaw: 0, pitch: 0 };

  // Pointer drag fallback for desktop testing without gyroscope
  let dragging = false;
  let dragLastX = 0;
  let dragLastY = 0;
  let dragYawDeg = 0;
  let dragPitchDeg = 0;

  const setStatus = (mode: TrackingMode, label: string): void => {
    currentMode = mode;
    if (statusElement) {
      statusElement.textContent = label;
    }
    onModeChanged?.(mode);
  };

  const updateScreenAngle = (): void => {
    const legacyOrientation =
      typeof window !== 'undefined' &&
      'orientation' in window &&
      typeof (window as Window & { orientation?: number }).orientation === 'number'
        ? (window as Window & { orientation: number }).orientation
        : 0;
    const angle =
      typeof screen !== 'undefined' && screen.orientation
        ? screen.orientation.angle
        : legacyOrientation;
    const halfAngle = -(angle / 2) * DEG_TO_RAD;
    screenQuat.x = 0;
    screenQuat.y = Math.sin(halfAngle);
    screenQuat.z = 0;
    screenQuat.w = Math.cos(halfAngle);
  };

  const clearGyroCheckTimer = (): void => {
    if (gyroCheckTimer !== null) {
      window.clearTimeout(gyroCheckTimer);
      gyroCheckTimer = null;
    }
  };

  const handleDeviceOrientation = (evt: DeviceOrientationEvent): void => {
    if (evt.alpha === null && evt.beta === null && evt.gamma === null) {
      return;
    }

    hasGyroData = true;
    if (evt.alpha !== null) {
      let dAlpha = evt.alpha - prevAlphaDeg;
      if (dAlpha > 180) dAlpha -= 360;
      if (dAlpha < -180) dAlpha += 360;
      if (gyroActive) {
        lookDeltaAccumYaw += dAlpha * DEG_TO_RAD * aimSensitivity;
        // Turning phone RIGHT decreases alpha -> continuousYawDeg increases right
        continuousYawDeg -= dAlpha * aimSensitivity;
      }
      prevAlphaDeg = evt.alpha;
      alphaDeg = evt.alpha;
    }
    if (evt.beta !== null) {
      const dBeta = evt.beta - prevBetaDeg;
      if (gyroActive) {
        lookDeltaAccumPitch += dBeta * DEG_TO_RAD;
      }
      prevBetaDeg = evt.beta;
      betaDeg = evt.beta;
    }
    if (evt.gamma !== null) gammaDeg = evt.gamma;

    if (!gyroActive) {
      gyroActive = true;
      clearGyroCheckTimer();
      onTrackingStatus?.(rearCameraActive ? 'CAM+GYRO' : 'GYRO ONLY', true);
      if (currentMode === 'lite' && statusElement) {
        statusElement.textContent = rearCameraActive
          ? 'Lite Mode: Camera + Gyro active'
          : 'Lite Mode: Gyro active (No Camera)';
      }
    }
  };

  const handleOrientationChange = (): void => {
    const prevAngle = lastScreenAngle;
    updateScreenAngle();
    const legacyOrientation =
      typeof (window as Window & { orientation?: number }).orientation === 'number'
        ? (window as Window & { orientation: number }).orientation
        : 0;
    const nextAngle =
      typeof screen !== 'undefined' && screen.orientation
        ? screen.orientation.angle
        : legacyOrientation;
    lastScreenAngle = nextAngle;
    const diff = Math.abs(((nextAngle - prevAngle + 540) % 360) - 180);
    if (diff >= 170) {
      if (orientationRecenterTimer !== null) {
        window.clearTimeout(orientationRecenterTimer);
      }
      orientationRecenterTimer = window.setTimeout(() => {
        orientationRecenterTimer = null;
        recenter();
      }, 300);
    }
  };

  const handlePointerDown = (evt: PointerEvent): void => {
    if (hasGyroData || currentMode !== 'lite') return;
    const target = evt.target as HTMLElement | null;
    if (target && target.closest('button, input, section')) return;
    dragging = true;
    dragLastX = evt.clientX;
    dragLastY = evt.clientY;
  };

  const handlePointerMove = (evt: PointerEvent): void => {
    if (!dragging || hasGyroData || currentMode !== 'lite') return;
    const dx = evt.clientX - dragLastX;
    const dy = evt.clientY - dragLastY;
    dragLastX = evt.clientX;
    dragLastY = evt.clientY;
    lookDeltaAccumYaw += dx * 0.005 * aimSensitivity;
    lookDeltaAccumPitch += dy * 0.005 * aimSensitivity;
    dragYawDeg += dx * 0.15 * aimSensitivity;
    dragPitchDeg = Math.max(-75, Math.min(75, dragPitchDeg - dy * 0.25 * aimSensitivity));
  };

  const handlePointerUp = (): void => {
    dragging = false;
  };

  const update = (dt: number): void => {
    const smooth = Math.min(1, dt * 10);
    if (!hasGyroData) {
      if (dragging) {
        smoothedYawDeg += (dragYawDeg - smoothedYawDeg) * smooth;
        smoothedPitchDeg += (dragPitchDeg - smoothedPitchDeg) * smooth;
      } else {
        smoothedPitchDeg = 0;
      }
      return;
    }

    smoothedYawDeg += (continuousYawDeg - smoothedYawDeg) * smooth;

    // Orientation-safe pitch (-90° = straight down, 0° = horizon, +90° = sky)
    // Works identically in both 90° and 270°/-90° landscape orientations
    setQuatFromYawPitchRoll(
      targetQuat,
      alphaDeg * DEG_TO_RAD,
      betaDeg * DEG_TO_RAD,
      -gammaDeg * DEG_TO_RAD,
    );
    multiplyQuatInPlace(targetQuat, screenQuat);
    multiplyQuatInPlace(targetQuat, constantTiltQuat);
    targetQuat.z *= -1;
    targetQuat.w *= -1;

    const forwardY = 2 * (targetQuat.y * targetQuat.z - targetQuat.w * targetQuat.x);
    const rawPitchDeg = Math.asin(Math.max(-1, Math.min(1, forwardY))) * RAD_TO_DEG;
    smoothedPitchDeg += (rawPitchDeg - smoothedPitchDeg) * smooth;
  };

  const startGyroscope = async (): Promise<boolean> => {
    if (gyroListening) return true;
    updateScreenAngle();

    const orientationCtor = window.DeviceOrientationEvent as unknown as
      | (typeof DeviceOrientationEvent & {
          requestPermission?: DeviceOrientationEventWithPermission['requestPermission'];
        })
      | undefined;

    if (!orientationCtor) {
      return false;
    }

    if (typeof orientationCtor.requestPermission === 'function') {
      try {
        const result = await orientationCtor.requestPermission();
        if (result !== 'granted') {
          return false;
        }
      } catch {
        return false;
      }
    }

    window.addEventListener('orientationchange', handleOrientationChange);
    window.addEventListener('deviceorientation', handleDeviceOrientation, true);
    gyroListening = true;
    return true;
  };

  const stopGyroscope = (): void => {
    clearGyroCheckTimer();
    if (gyroListening) {
      window.removeEventListener('orientationchange', handleOrientationChange);
      window.removeEventListener('deviceorientation', handleDeviceOrientation, true);
      gyroListening = false;
    }
    gyroActive = false;
    hasGyroData = false;
  };

  const startRearCamera = async (): Promise<boolean> => {
    if (mediaStream) {
      videoElement.classList.remove('hidden');
      return true;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      lastCameraError = 'Camera API unavailable (HTTPS required)';
      return false;
    }
    lastCameraError = null;
    const isLowEnd =
      typeof navigator !== 'undefined' &&
      (((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8) <= 4 ||
        (navigator.hardwareConcurrency ?? 8) <= 4);
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: isLowEnd ? 480 : 640 },
          height: { ideal: isLowEnd ? 360 : 480 },
          frameRate: { ideal: 30, max: 30 },
        },
        audio: false,
      });
      if (disposed) {
        mediaStream.getTracks().forEach((track) => track.stop());
        mediaStream = null;
        return false;
      }
      videoElement.setAttribute('playsinline', '');
      videoElement.setAttribute('webkit-playsinline', '');
      videoElement.autoplay = true;
      videoElement.muted = true;
      videoElement.srcObject = mediaStream;
      videoElement.classList.remove('hidden');
      await videoElement.play().catch((err) => {
        console.warn('[tracking] video.play() deferred:', err);
      });
      return true;
    } catch (err) {
      const errName = err instanceof Error ? err.name : '';
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        const isNativeCapacitor = Boolean(
          (window as Window & { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.(),
        );
        lastCameraError = isNativeCapacitor
          ? 'Camera permission denied — allow Camera in App Settings'
          : 'Camera permission denied — allow camera in browser settings';
      } else if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
        lastCameraError = 'No rear camera found';
      } else if (errName === 'NotReadableError' || errName === 'TrackStartError') {
        lastCameraError = 'Camera is busy in another app';
      } else {
        lastCameraError = err instanceof Error ? err.message : 'Camera unavailable';
      }
      console.warn('[tracking] getUserMedia failed:', err);
      return false;
    }
  };

  const stopRearCamera = (): void => {
    if (mediaStream) {
      mediaStream.getTracks().forEach((track) => track.stop());
      mediaStream = null;
    }
    videoElement.srcObject = null;
    videoElement.classList.add('hidden');
  };

  const startLiteMode = async (): Promise<TrackingStartResult> => {
    if (disposed) {
      return { gyroOk: false, cameraOk: false, cameraError: 'Tracker disposed' };
    }

    // Request iOS Safari/Brave gyroscope permission FIRST while user-gesture token is fresh
    const gyroPromise = startGyroscope();
    const cameraPromise = startRearCamera();
    const [gyroOk, cameraOk] = await Promise.all([gyroPromise, cameraPromise]);

    if (disposed) {
      return { gyroOk, cameraOk, cameraError: lastCameraError };
    }

    rearCameraActive = cameraOk;
    if (!deferStart) {
      startButton.classList.add('hidden');
      startButton.disabled = false;
      shootButton.classList.remove('hidden');
    }

    clearGyroCheckTimer();

    if (gyroActive) {
      onTrackingStatus?.(cameraOk ? 'CAM+GYRO' : 'GYRO ONLY', true);
      setStatus(
        'lite',
        cameraOk ? 'Lite Mode: Camera + Gyro active' : 'Lite Mode: Gyro active (No Camera)',
      );
      return { gyroOk, cameraOk, cameraError: lastCameraError };
    }

    if (!gyroOk) {
      const badge = cameraOk
        ? 'CAM ONLY'
        : lastCameraError?.includes('denied')
          ? 'CAM DENIED'
          : 'UNAVAILABLE';
      onTrackingStatus?.(badge, cameraOk);
      setStatus(
        'lite',
        cameraOk
          ? 'Lite Mode: Camera only (No Gyro detected)'
          : lastCameraError || 'Camera unavailable • Drag to Aim',
      );
      return { gyroOk, cameraOk, cameraError: lastCameraError };
    }

    onTrackingStatus?.(cameraOk ? 'CAM ONLY' : 'INIT', cameraOk);
    setStatus(
      'lite',
      cameraOk
        ? 'Lite Mode: Camera active • Detecting Gyro…'
        : lastCameraError || 'Lite Mode: Detecting Gyro…',
    );

    gyroCheckTimer = window.setTimeout(() => {
      gyroCheckTimer = null;
      if (disposed || currentMode !== 'lite' || gyroActive || !statusElement) {
        return;
      }
      onTrackingStatus?.(cameraOk ? 'CAM ONLY' : 'UNAVAILABLE', cameraOk);
      statusElement.textContent = cameraOk
        ? 'Lite Mode: Camera only (No Gyro detected)'
        : 'Preview Mode: No Camera or Gyro';
    }, 2000);

    return { gyroOk, cameraOk, cameraError: lastCameraError };
  };

  const handleStartButtonClick = async (): Promise<void> => {
    if (disposed) return;
    startButton.disabled = true;
    startButton.textContent = 'Starting Camera…';
    await startLiteMode();
  };

  window.addEventListener('pointerdown', handlePointerDown);
  window.addEventListener('pointermove', handlePointerMove);
  window.addEventListener('pointerup', handlePointerUp);
  window.addEventListener('pointercancel', handlePointerUp);
  if (!deferStart) {
    startButton.addEventListener('click', handleStartButtonClick);
  }

  startButton.classList.remove('hidden');
  startButton.textContent = 'START GAME';
  shootButton.classList.add('hidden');
  setStatus('initializing', 'Ready • Tap START GAME');

  const getLookDelta = (): LookDelta => {
    lookDeltaRef.yaw = lookDeltaAccumYaw;
    lookDeltaRef.pitch = lookDeltaAccumPitch;
    lookDeltaAccumYaw = 0;
    lookDeltaAccumPitch = 0;
    return lookDeltaRef;
  };

  const recenter = (): void => {
    yawOffsetDeg = smoothedYawDeg;
    pitchOffsetDeg = smoothedPitchDeg;
    lookDeltaAccumYaw = 0;
    lookDeltaAccumPitch = 0;
  };

  const getYawDegrees = (): number => {
    return smoothedYawDeg - yawOffsetDeg;
  };

  const getPitchDegrees = (): number => {
    if (!gyroActive) return 0;
    return smoothedPitchDeg - pitchOffsetDeg;
  };

  return {
    get mode(): TrackingMode {
      return currentMode;
    },
    start: startLiteMode,
    update,
    requestGyroPermission: startGyroscope,
    recenter,
    setBaseSensitivity(scale: number): void {
      baseSensitivity = Math.max(0.4, Math.min(2.0, scale));
      aimSensitivity = baseSensitivity * scopeSensitivity;
    },
    setAimSensitivity(scale: number): void {
      scopeSensitivity = Math.max(0.25, Math.min(1.5, scale));
      aimSensitivity = baseSensitivity * scopeSensitivity;
    },
    getCenterDepthMeters: () => null,
    getLookDelta,
    getYawDegrees,
    getPitchDegrees,
    dispose(): void {
      disposed = true;
      if (orientationRecenterTimer !== null) {
        window.clearTimeout(orientationRecenterTimer);
        orientationRecenterTimer = null;
      }
      if (!deferStart) {
        startButton.removeEventListener('click', handleStartButtonClick);
      }
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
      stopGyroscope();
      stopRearCamera();
    },
  };
}
