export type ReloadPhase = 'IDLE' | 'RELOAD_DOWN' | 'RELOAD_UP';

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function easeOutCubic(t: number): number {
  const inv = 1 - t;
  return 1 - inv * inv * inv;
}

function easeInOutQuad(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

/**
 * Zero-allocation reload animation controller that smoothly points #weaponRig
 * downward during reload and returns it to ready stance on completion.
 */
export class WeaponAnimController {
  public phase: ReloadPhase = 'IDLE';
  public progress01 = 0;
  public rigOffsetY = 0;
  public rigRotateDeg = 0;
  public rigRotateYDeg = 0;

  private elapsedMs = 0;
  private durationMs = 1000;

  startReload(reloadMs: number): void {
    this.durationMs = Math.max(300, reloadMs);
    this.elapsedMs = 0;
    this.progress01 = 0;
    this.phase = 'RELOAD_DOWN';
    this.updateState();
  }

  cancel(): void {
    this.phase = 'IDLE';
    this.progress01 = 0;
    this.elapsedMs = 0;
    this.rigOffsetY = 0;
    this.rigRotateDeg = 0;
    this.rigRotateYDeg = 0;
  }

  get isActive(): boolean {
    return this.phase !== 'IDLE';
  }

  update(dtSec: number): void {
    if (this.phase === 'IDLE') return;
    const dt = Math.min(Math.max(dtSec, 0), 0.05);
    this.elapsedMs += dt * 1000;
    if (this.elapsedMs >= this.durationMs) {
      this.cancel();
      return;
    }
    this.updateState();
  }

  private updateState(): void {
    const p = clamp01(this.elapsedMs / this.durationMs);
    this.progress01 = p;

    if (p < 0.22) {
      // Ease downward into low reload stance
      this.phase = 'RELOAD_DOWN';
      const t = easeOutCubic(p / 0.22);
      this.rigOffsetY = 76 * t;
      this.rigRotateDeg = 18 * t;
      this.rigRotateYDeg = -10 * t;
    } else if (p < 0.78) {
      // Hold pointed down while reload sound & ammo refill progress
      this.phase = 'RELOAD_DOWN';
      this.rigOffsetY = 76;
      this.rigRotateDeg = 18;
      this.rigRotateYDeg = -10;
    } else {
      // Smoothly bring gun back up to ready stance
      this.phase = 'RELOAD_UP';
      const t = easeInOutQuad((p - 0.78) / 0.22);
      this.rigOffsetY = 76 * (1 - t);
      this.rigRotateDeg = 18 * (1 - t);
      this.rigRotateYDeg = -10 * (1 - t);
    }
  }
}
