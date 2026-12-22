export type HitZone = 'HEAD' | 'TORSO';

export interface NormalizedPoint {
  x: number;
  y: number;
  visibility?: number;
}

export interface TargetPose {
  timestampMs: number;
  yawDeg: number;
  pitchDeg: number;
  pxPerDeg: number;
  headX: number;
  headY: number;
  headRadius: number;
  torsoTopX: number;
  torsoTopY: number;
  torsoBottomX: number;
  torsoBottomY: number;
  torsoRadius: number;
  confidence: number;
  nose?: NormalizedPoint;
  leftShoulder?: NormalizedPoint;
  rightShoulder?: NormalizedPoint;
  leftHip?: NormalizedPoint;
  rightHip?: NormalizedPoint;
}

export type PoseDetectionInput = TargetPose;

export interface InlineHitResult {
  hit: boolean;
  zone: HitZone | null;
  ageMs: number;
  confidence: number;
  targetScreenX: number;
  targetScreenY: number;
}

export type TargetHitResult = InlineHitResult;

interface TargetRingSlot extends TargetPose {
  occupied: boolean;
}

const RING_SIZE = 10;
const EMA_ALPHA = 0.45;
const LOCK_GRACE_MS = 380;

const MISS_RESULT: InlineHitResult = {
  hit: false,
  zone: null,
  ageMs: Number.POSITIVE_INFINITY,
  confidence: 0,
  targetScreenX: 0,
  targetScreenY: 0,
};

function wrapAngleDeg(delta: number): number {
  let d = delta % 360;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d;
}

function pointToSegmentDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 0.0001) {
    const dx = px - ax;
    const dy = py - ay;
    return dx * dx + dy * dy;
  }
  let t = ((px - ax) * abx + (py - ay) * aby) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const projX = ax + t * abx;
  const projY = ay + t * aby;
  const dx = px - projX;
  const dy = py - projY;
  return dx * dx + dy * dy;
}

function lerpEma(prev: number, next: number): number {
  return prev + EMA_ALPHA * (next - prev);
}

/**
 * Zero-allocation ring buffer of EMA-smoothed, pose-anchored targets with a 380ms gyro-compensated lock grace.
 */
export class TargetTracker {
  private readonly ring: TargetRingSlot[];
  private writeIndex = 0;
  private latestTimestampMs = 0;

  private hasEma = false;
  private emaHeadX = 0;
  private emaHeadY = 0;
  private emaHeadRadius = 28;
  private emaTorsoTopX = 0;
  private emaTorsoTopY = 0;
  private emaTorsoBottomX = 0;
  private emaTorsoBottomY = 0;
  private emaTorsoRadius = 34;

  private readonly resultScratch: InlineHitResult = {
    hit: false,
    zone: null,
    ageMs: Number.POSITIVE_INFINITY,
    confidence: 0,
    targetScreenX: 0,
    targetScreenY: 0,
  };

  constructor() {
    this.ring = Array.from({ length: RING_SIZE }, () => ({
      occupied: false,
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
    }));
  }

  pushDetection(pose: TargetPose): void {
    const isFreshStream =
      this.hasEma &&
      this.latestTimestampMs > 0 &&
      pose.timestampMs - this.latestTimestampMs <= LOCK_GRACE_MS;

    if (!isFreshStream) {
      this.emaHeadX = pose.headX;
      this.emaHeadY = pose.headY;
      this.emaHeadRadius = pose.headRadius;
      this.emaTorsoTopX = pose.torsoTopX;
      this.emaTorsoTopY = pose.torsoTopY;
      this.emaTorsoBottomX = pose.torsoBottomX;
      this.emaTorsoBottomY = pose.torsoBottomY;
      this.emaTorsoRadius = pose.torsoRadius;
      this.hasEma = true;
    } else {
      this.emaHeadX = lerpEma(this.emaHeadX, pose.headX);
      this.emaHeadY = lerpEma(this.emaHeadY, pose.headY);
      this.emaHeadRadius = lerpEma(this.emaHeadRadius, pose.headRadius);
      this.emaTorsoTopX = lerpEma(this.emaTorsoTopX, pose.torsoTopX);
      this.emaTorsoTopY = lerpEma(this.emaTorsoTopY, pose.torsoTopY);
      this.emaTorsoBottomX = lerpEma(this.emaTorsoBottomX, pose.torsoBottomX);
      this.emaTorsoBottomY = lerpEma(this.emaTorsoBottomY, pose.torsoBottomY);
      this.emaTorsoRadius = lerpEma(this.emaTorsoRadius, pose.torsoRadius);
    }

    const slot = this.ring[this.writeIndex];
    this.writeIndex = (this.writeIndex + 1) % RING_SIZE;

    slot.occupied = true;
    slot.timestampMs = pose.timestampMs;
    slot.yawDeg = pose.yawDeg;
    slot.pitchDeg = pose.pitchDeg;
    slot.pxPerDeg = pose.pxPerDeg;
    slot.headX = this.emaHeadX;
    slot.headY = this.emaHeadY;
    slot.headRadius = this.emaHeadRadius;
    slot.torsoTopX = this.emaTorsoTopX;
    slot.torsoTopY = this.emaTorsoTopY;
    slot.torsoBottomX = this.emaTorsoBottomX;
    slot.torsoBottomY = this.emaTorsoBottomY;
    slot.torsoRadius = this.emaTorsoRadius;
    slot.confidence = pose.confidence;

    if (pose.timestampMs > this.latestTimestampMs) {
      this.latestTimestampMs = pose.timestampMs;
    }
  }

  getLatestAgeMs(nowMs = performance.now()): number | null {
    if (this.latestTimestampMs <= 0) return null;
    return Math.max(0, nowMs - this.latestTimestampMs);
  }

  clear(): void {
    this.writeIndex = 0;
    this.latestTimestampMs = 0;
    this.hasEma = false;
    for (let i = 0; i < RING_SIZE; i++) {
      this.ring[i].occupied = false;
      this.ring[i].timestampMs = 0;
    }
  }

  checkHit(
    crosshairX: number,
    crosshairY: number,
    currentYawDeg: number,
    currentPitchDeg: number,
    nowMs: number,
    obstacleBlocked: boolean,
    zoomFactor = 1,
  ): InlineHitResult {
    if (obstacleBlocked) {
      return MISS_RESULT;
    }

    const zoom = zoomFactor > 0 ? zoomFactor : 1;
    const invZoom = 1 / zoom;
    const torsoPad = zoom > 1.05 ? 1.08 : 1.2;

    // Scan from newest slot backward inside the 380ms lock grace window
    for (let offset = 1; offset <= RING_SIZE; offset++) {
      const idx = (this.writeIndex - offset + RING_SIZE) % RING_SIZE;
      const slot = this.ring[idx];
      if (!slot.occupied) continue;

      const ageMs = nowMs - slot.timestampMs;
      if (ageMs < 0 || ageMs > LOCK_GRACE_MS) continue;

      // Scale gyro-compensated angular deltas by 1 / zoomFactor for optical center lock
      const dYaw = wrapAngleDeg(currentYawDeg - slot.yawDeg) * invZoom;
      const dPitch = (currentPitchDeg - slot.pitchDeg) * invZoom;
      const shiftX = -dYaw * slot.pxPerDeg;
      const shiftY = dPitch * slot.pxPerDeg;

      // 1) Head circle check around nose/head anchor (scaled cleanly with optical zoom)
      const hx = crosshairX + (slot.headX - crosshairX) * zoom + shiftX;
      const hy = crosshairY + (slot.headY - crosshairY) * zoom + shiftY;
      const headRadius = Math.max(0.06, slot.headRadius * zoom * 1.25);
      const hdx = crosshairX - hx;
      const hdy = crosshairY - hy;
      if (hdx * hdx + hdy * hdy <= headRadius * headRadius) {
        this.resultScratch.hit = true;
        this.resultScratch.zone = 'HEAD';
        this.resultScratch.ageMs = ageMs;
        this.resultScratch.confidence = slot.confidence;
        this.resultScratch.targetScreenX = hx;
        this.resultScratch.targetScreenY = hy;
        return this.resultScratch;
      }

      // 2) Shoulder-to-hip capsule check for torso/body (tighter padding during ADS)
      const topX = crosshairX + (slot.torsoTopX - crosshairX) * zoom + shiftX;
      const topY = crosshairY + (slot.torsoTopY - crosshairY) * zoom + shiftY;
      const botX = crosshairX + (slot.torsoBottomX - crosshairX) * zoom + shiftX;
      const botY = crosshairY + (slot.torsoBottomY - crosshairY) * zoom + shiftY;
      const torsoRadius = Math.max(0.095, slot.torsoRadius * zoom * torsoPad);
      const distSq = pointToSegmentDistSq(
        crosshairX,
        crosshairY,
        topX,
        topY,
        botX,
        botY,
      );
      if (distSq <= torsoRadius * torsoRadius) {
        this.resultScratch.hit = true;
        this.resultScratch.zone = 'TORSO';
        this.resultScratch.ageMs = ageMs;
        this.resultScratch.confidence = slot.confidence;
        this.resultScratch.targetScreenX = (topX + botX) * 0.5;
        this.resultScratch.targetScreenY = (topY + botY) * 0.5;
        return this.resultScratch;
      }
    }

    return MISS_RESULT;
  }
}
