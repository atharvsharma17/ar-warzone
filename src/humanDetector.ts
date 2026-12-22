import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import {
  TargetTracker,
  type HitZone,
  type InlineHitResult,
  type NormalizedPoint,
  type TargetPose,
} from './targetTracker.ts';

export type { HitZone, InlineHitResult, InlineHitResult as TargetHitResult };

export interface DetectorStats {
  ready: boolean;
  posesDetected: number;
  cadenceMs: number;
  inferMs: number;
  engaged: boolean;
  confidence: number;
  delegate: 'GPU' | 'CPU';
  lastError: string | null;
}

const WASM_CDN_ROOT =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/wasm';
const POSE_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';

const isIOS =
  typeof navigator !== 'undefined' &&
  (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

const isLowEndDevice =
  isIOS ||
  (typeof navigator !== 'undefined' &&
    (((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8) <= 4 ||
      (navigator.hardwareConcurrency ?? 8) <= 4));

const BASE_INTERVAL_MS = isIOS ? 150 : isLowEndDevice ? 130 : 80;
const MAX_INTERVAL_MS = isIOS ? 240 : isLowEndDevice ? 240 : 180;
const SLOW_INFER_MS = 12;
const VERTICAL_FOV_DEG = 48.7;

/**
 * Inline PoseLandmarker detector running synchronously in VIDEO mode on the <video> element
 * with zero main-thread frame copies and strict single-in-flight pacing.
 */
export class InlineHumanDetector {
  private landmarker: PoseLandmarker | null = null;
  private initPromise: Promise<void> | null = null;
  private disposed = false;
  private inFlight = false;
  private lastInferAtMs = 0;
  private lastVideoTimestampMs = 0;
  private lastVideoCurrentTime = -1;
  private rollingInferMs = 18;
  private currentIntervalMs = BASE_INTERVAL_MS;
  private engaged = false;
  private activeDelegate: 'GPU' | 'CPU' = isIOS ? 'CPU' : 'GPU';
  public posesDetected = 0;
  public lastError: string | null = null;
  private loggedInferError = false;

  public get ready(): boolean {
    return this.landmarker !== null;
  }

  private readonly tracker = new TargetTracker();
  private readonly noseScratch: NormalizedPoint = { x: 0, y: 0, visibility: 0 };
  private readonly lShoulderScratch: NormalizedPoint = { x: 0, y: 0, visibility: 0 };
  private readonly rShoulderScratch: NormalizedPoint = { x: 0, y: 0, visibility: 0 };
  private readonly lHipScratch: NormalizedPoint = { x: 0, y: 0, visibility: 0 };
  private readonly rHipScratch: NormalizedPoint = { x: 0, y: 0, visibility: 0 };
  private readonly poseScratch: TargetPose = {
    timestampMs: 0,
    yawDeg: 0,
    pitchDeg: 0,
    pxPerDeg: 6,
    headX: 0,
    headY: 0,
    headRadius: 28,
    torsoTopX: 0,
    torsoTopY: 0,
    torsoBottomX: 0,
    torsoBottomY: 0,
    torsoRadius: 34,
    confidence: 0,
    nose: undefined,
    leftShoulder: undefined,
    rightShoulder: undefined,
    leftHip: undefined,
    rightHip: undefined,
  };

  async init(): Promise<void> {
    if (this.disposed || this.landmarker) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      try {
        const vision = await FilesetResolver.forVisionTasks(WASM_CDN_ROOT);
        if (this.disposed) return;

        if (!isIOS) {
          try {
            this.landmarker = await PoseLandmarker.createFromOptions(vision, {
              baseOptions: {
                modelAssetPath: POSE_MODEL_URL,
                delegate: 'GPU',
              },
              runningMode: 'VIDEO',
              numPoses: 1,
              minPoseDetectionConfidence: 0.42,
              minPosePresenceConfidence: 0.42,
              minTrackingConfidence: 0.42,
            });
            this.activeDelegate = 'GPU';
            this.lastError = null;
            return;
          } catch (gpuErr) {
            console.warn('[detector] GPU delegate failed, falling back to CPU:', gpuErr);
          }
        }

        this.landmarker = await PoseLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath: POSE_MODEL_URL,
            delegate: 'CPU',
          },
          runningMode: 'VIDEO',
          numPoses: 1,
          minPoseDetectionConfidence: 0.42,
          minPosePresenceConfidence: 0.42,
          minTrackingConfidence: 0.42,
        });
        this.activeDelegate = 'CPU';
        this.lastError = null;
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        console.error('[detector] PoseLandmarker init failed:', err);
        this.initPromise = null;
      }
    })();

    return this.initPromise;
  }

  update(
    videoEl: HTMLVideoElement,
    yawDeg: number,
    pitchDeg: number,
    nowMs: number,
    paused = false,
  ): void {
    if (this.disposed || this.inFlight || paused) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (nowMs - this.lastInferAtMs < this.currentIntervalMs) return;

    if (
      videoEl.classList.contains('hidden') ||
      videoEl.readyState < 2 ||
      videoEl.videoWidth <= 0 ||
      videoEl.videoHeight <= 0
    ) {
      return;
    }

    if (videoEl.currentTime > 0 && videoEl.currentTime === this.lastVideoCurrentTime) {
      return;
    }

    if (!this.landmarker) {
      void this.init();
      return;
    }

    this.inFlight = true;
    this.lastInferAtMs = nowMs;

    try {
      this.lastVideoCurrentTime = videoEl.currentTime;
      const videoTs =
        nowMs > this.lastVideoTimestampMs ? nowMs : this.lastVideoTimestampMs + 1;
      this.lastVideoTimestampMs = videoTs;

      const t0 = performance.now();
      const result = this.landmarker.detectForVideo(videoEl, videoTs);
      const inferMs = Math.max(1, performance.now() - t0);
      this.rollingInferMs = this.rollingInferMs * 0.7 + inferMs * 0.3;

      if (inferMs > SLOW_INFER_MS) {
        this.currentIntervalMs = Math.min(
          MAX_INTERVAL_MS,
          Math.round(Math.max(this.currentIntervalMs * 1.4, inferMs * 3.2)),
        );
      } else {
        this.currentIntervalMs = Math.max(
          BASE_INTERVAL_MS,
          Math.round(this.currentIntervalMs * 0.88),
        );
      }

      const landmarks = result.landmarks?.[0];
      if (!landmarks || landmarks.length < 25) {
        this.engaged = false;
        return;
      }

      const srcW = videoEl.videoWidth;
      const srcH = videoEl.videoHeight;
      const viewW = window.innerWidth || srcW;
      const viewH = window.innerHeight || srcH;
      const coverScale = Math.max(viewW / srcW, viewH / srcH);
      const cropOffsetX = (srcW * coverScale - viewW) * 0.5;
      const cropOffsetY = (srcH * coverScale - viewH) * 0.5;
      const scaleX = srcW * coverScale;
      const scaleY = srcH * coverScale;

      const nose = landmarks[0];
      const leftEar = landmarks[7];
      const rightEar = landmarks[8];
      const leftShoulder = landmarks[11];
      const rightShoulder = landmarks[12];
      const leftHip = landmarks[23];
      const rightHip = landmarks[24];

      const noseX = nose.x * scaleX - cropOffsetX;
      const noseY = nose.y * scaleY - cropOffsetY;
      const earSpan = Math.hypot(
        (leftEar.x - rightEar.x) * scaleX,
        (leftEar.y - rightEar.y) * scaleY,
      );

      const lShX = leftShoulder.x * scaleX - cropOffsetX;
      const lShY = leftShoulder.y * scaleY - cropOffsetY;
      const rShX = rightShoulder.x * scaleX - cropOffsetX;
      const rShY = rightShoulder.y * scaleY - cropOffsetY;
      const shoulderWidth = Math.hypot(lShX - rShX, lShY - rShY);

      const torsoTopX = (lShX + rShX) * 0.5;
      const torsoTopY = (lShY + rShY) * 0.5;
      const torsoBottomX =
        ((leftHip.x + rightHip.x) * 0.5) * scaleX - cropOffsetX;
      const torsoBottomY =
        ((leftHip.y + rightHip.y) * 0.5) * scaleY - cropOffsetY;

      const headRadius = Math.max(26, earSpan * 0.95, shoulderWidth * 0.38);
      const torsoRadius = Math.max(30, shoulderWidth * 0.65);

      const vis =
        (nose.visibility ?? 0.8) * 0.34 +
        (leftShoulder.visibility ?? 0.8) * 0.33 +
        (rightShoulder.visibility ?? 0.8) * 0.33;

      this.noseScratch.x = nose.x;
      this.noseScratch.y = nose.y;
      this.noseScratch.visibility = nose.visibility;
      this.lShoulderScratch.x = leftShoulder.x;
      this.lShoulderScratch.y = leftShoulder.y;
      this.lShoulderScratch.visibility = leftShoulder.visibility;
      this.rShoulderScratch.x = rightShoulder.x;
      this.rShoulderScratch.y = rightShoulder.y;
      this.rShoulderScratch.visibility = rightShoulder.visibility;
      this.lHipScratch.x = leftHip.x;
      this.lHipScratch.y = leftHip.y;
      this.lHipScratch.visibility = leftHip.visibility;
      this.rHipScratch.x = rightHip.x;
      this.rHipScratch.y = rightHip.y;
      this.rHipScratch.visibility = rightHip.visibility;

      this.poseScratch.timestampMs = nowMs;
      this.poseScratch.yawDeg = yawDeg;
      this.poseScratch.pitchDeg = pitchDeg;
      this.poseScratch.pxPerDeg = scaleY / VERTICAL_FOV_DEG;
      this.poseScratch.headX = noseX;
      this.poseScratch.headY = noseY;
      this.poseScratch.headRadius = headRadius;
      this.poseScratch.torsoTopX = torsoTopX;
      this.poseScratch.torsoTopY = torsoTopY;
      this.poseScratch.torsoBottomX = torsoBottomX;
      this.poseScratch.torsoBottomY = torsoBottomY;
      this.poseScratch.torsoRadius = torsoRadius;
      this.poseScratch.confidence = Math.max(0, Math.min(1, vis));
      this.poseScratch.nose = this.noseScratch;
      this.poseScratch.leftShoulder = this.lShoulderScratch;
      this.poseScratch.rightShoulder = this.rShoulderScratch;
      this.poseScratch.leftHip = this.lHipScratch;
      this.poseScratch.rightHip = this.rHipScratch;

      this.tracker.pushDetection(this.poseScratch);
      this.posesDetected += 1;
      this.engaged = true;
    } catch (err) {
      this.engaged = false;
      if (!this.loggedInferError) {
        this.loggedInferError = true;
        this.lastError = err instanceof Error ? err.message : String(err);
        console.warn('[detector] detectForVideo error:', err);
      }
    } finally {
      this.inFlight = false;
    }
  }

  checkInlineShot(
    yawDeg: number,
    pitchDeg: number,
    crosshairX: number,
    crosshairY: number,
    obstacleBlocked: boolean,
    zoomFactor = 1,
  ): InlineHitResult {
    return this.tracker.checkHit(
      crosshairX,
      crosshairY,
      yawDeg,
      pitchDeg,
      performance.now(),
      obstacleBlocked,
      zoomFactor,
    );
  }

  getLatestDetectionAgeMs(): number | null {
    return this.tracker.getLatestAgeMs();
  }

  getStats(): DetectorStats {
    return {
      ready: this.landmarker !== null,
      posesDetected: this.posesDetected,
      cadenceMs: this.currentIntervalMs,
      inferMs: Math.round(this.rollingInferMs),
      engaged: this.engaged,
      confidence: this.engaged ? this.poseScratch.confidence : 0,
      delegate: this.activeDelegate,
      lastError: this.lastError,
    };
  }

  getLastConfidence(): number {
    return this.engaged ? this.poseScratch.confidence : 0;
  }

  clear(): void {
    this.engaged = false;
    this.tracker.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.inFlight = false;
    this.engaged = false;
    this.tracker.clear();
    if (this.landmarker) {
      try {
        this.landmarker.close();
      } catch {
        // Ignore close failure
      }
      this.landmarker = null;
    }
  }
}
