const CACHE_TTL_MS = 200;
const VISIBILITY_THRESHOLD = 0.38;
const RECENT_TARGET_WINDOW_MS = 600;
const OCCLUDED_STREAK_REQUIRED = 2;
const DEPTH_THROTTLE_MS = 125;
const DEPTH_MARGIN_METERS = 0.35;
const CLOSE_WALL_METERS = 0.5;

/**
 * Lightweight two-layer occlusion/barrier gate with a 200ms cached state
 * so handleFireTrigger() stays synchronous at 0ms.
 */
export class BarrierGate {
  private visibilityOccluded = false;
  private depthBlocked = false;
  private cachedBlocked = false;
  private cachedUntilMs = 0;

  private lastVisibleAtMs = 0;
  private occludedStreak = 0;
  private lastDepthCheckMs = 0;

  /**
   * Layer 1: Immediate visibility gate.
   * Treats a target as occluded when core torso/head landmark confidence drops
   * below threshold or disappears mid-burst for >= 2 consecutive updates,
   * avoiding false blocks on brief 1-frame dips.
   */
  updateFromVisibility(
    hasPose: boolean,
    confidence: number,
    nowMs = performance.now(),
  ): void {
    if (hasPose && confidence >= VISIBILITY_THRESHOLD) {
      this.lastVisibleAtMs = nowMs;
      this.occludedStreak = 0;
      this.visibilityOccluded = false;
      this.refreshCache(nowMs);
      return;
    }

    const hadRecentTarget =
      this.lastVisibleAtMs > 0 &&
      nowMs - this.lastVisibleAtMs <= RECENT_TARGET_WINDOW_MS;

    if (hadRecentTarget) {
      this.occludedStreak += 1;
      if (this.occludedStreak >= OCCLUDED_STREAK_REQUIRED) {
        this.visibilityOccluded = true;
      }
    } else {
      this.occludedStreak = 0;
      this.visibilityOccluded = false;
    }

    this.refreshCache(nowMs);
  }

  /**
   * Layer 2: Extensible center-ray depth/obstacle hook (throttled to ~8 Hz).
   * Sets obstacleBlocked = true only when the crosshair surface is noticeably
   * closer than the target torso (or closer than 0.5m when targetDepth is null).
   */
  updateFromDepth(
    crosshairDepth: number | null,
    targetDepth: number | null,
    nowMs = performance.now(),
  ): void {
    if (nowMs - this.lastDepthCheckMs < DEPTH_THROTTLE_MS) {
      return;
    }
    this.lastDepthCheckMs = nowMs;

    if (
      crosshairDepth === null ||
      !Number.isFinite(crosshairDepth) ||
      crosshairDepth <= 0
    ) {
      this.depthBlocked = false;
    } else if (
      targetDepth !== null &&
      Number.isFinite(targetDepth) &&
      targetDepth > 0
    ) {
      this.depthBlocked = crosshairDepth + DEPTH_MARGIN_METERS < targetDepth;
    } else {
      this.depthBlocked = crosshairDepth < CLOSE_WALL_METERS;
    }

    this.refreshCache(nowMs);
  }

  /**
   * Synchronous 0ms read of the cached barrier state (valid for 200ms).
   */
  isBlocked(nowMs = performance.now()): boolean {
    if (nowMs > this.cachedUntilMs) {
      return false;
    }
    return this.cachedBlocked;
  }

  clear(): void {
    this.visibilityOccluded = false;
    this.depthBlocked = false;
    this.cachedBlocked = false;
    this.cachedUntilMs = 0;
    this.lastVisibleAtMs = 0;
    this.occludedStreak = 0;
    this.lastDepthCheckMs = 0;
  }

  private refreshCache(nowMs: number): void {
    this.cachedBlocked = this.visibilityOccluded || this.depthBlocked;
    this.cachedUntilMs = nowMs + CACHE_TTL_MS;
  }
}
