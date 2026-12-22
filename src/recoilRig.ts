const STIFFNESS = 260;
const DAMPING = 22;
const SCOPED_STIFFNESS = 195;
const SCOPED_DAMPING = 13.5;
const SCOPED_RECOIL_MULT = 1.45;
const MAX_DT_SEC = 0.05;
const FLASH_DECAY_SEC = 0.075;
const REST_EPS = 0.001;

/**
 * Damped-spring visual weapon recoil + muzzle-flash opacity decay.
 * Purely visual: never alters crosshair hit-check origin or blocks rapid-fire.
 */
export class RecoilRig {
  public xPx = 0;
  public yPx = 0;
  public rotDeg = 0;
  public scale = 1;
  public flashOpacity = 0;
  public scopeDriftX = 0;
  public scopeDriftY = 0;

  private vx = 0;
  private vy = 0;
  private vRot = 0;
  private scaleOffset = 0;
  private vScale = 0;
  private scopedMode = false;
  private swayPhase = 0;

  setScoped(scoped: boolean): void {
    this.scopedMode = scoped;
    if (!scoped) {
      this.scopeDriftX = 0;
      this.scopeDriftY = 0;
    }
  }

  fire(multiplier = 1, scoped = this.scopedMode): void {
    this.scopedMode = scoped;
    const baseMult = Math.max(0.25, multiplier);
    const mult = scoped ? baseMult * SCOPED_RECOIL_MULT : baseMult;
    const jitter = 0.85 + Math.random() * 0.3; // 0.85x - 1.15x
    const lateralDir = Math.random() < 0.5 ? -1 : 1;

    if (scoped) {
      // Scoped ADS: stronger upward muzzle climb, wider horizontal kick, heavier roll
      this.vy += 310 * mult * jitter;
      this.vx += lateralDir * (70 + Math.random() * 55) * mult;
      this.vRot += (-28 + (Math.random() * 2 - 1) * 20) * mult * jitter;
      this.vScale += 0.85 * mult * jitter;
    } else {
      // Snappy hipfire kick + slight roll jitter
      this.vy += 220 * mult * jitter;
      this.vx += lateralDir * (45 + Math.random() * 35) * mult;
      this.vRot += (-22 + (Math.random() * 2 - 1) * 14) * mult * jitter;
      this.vScale += 0.65 * mult * jitter;
    }
    this.flashOpacity = 1;
  }

  update(dtSec: number): void {
    const dt = Math.min(Math.max(dtSec, 0), MAX_DT_SEC);
    if (dt <= 0) return;

    const k = this.scopedMode ? SCOPED_STIFFNESS : STIFFNESS;
    const d = this.scopedMode ? SCOPED_DAMPING : DAMPING;

    // X spring
    const ax = -k * this.xPx - d * this.vx;
    this.vx += ax * dt;
    this.xPx += this.vx * dt;
    if (Math.abs(this.xPx) < REST_EPS && Math.abs(this.vx) < REST_EPS) {
      this.xPx = 0;
      this.vx = 0;
    }

    // Y spring
    const ay = -k * this.yPx - d * this.vy;
    this.vy += ay * dt;
    this.yPx += this.vy * dt;
    if (Math.abs(this.yPx) < REST_EPS && Math.abs(this.vy) < REST_EPS) {
      this.yPx = 0;
      this.vy = 0;
    }

    // Rotation spring
    const aRot = -k * this.rotDeg - d * this.vRot;
    this.vRot += aRot * dt;
    this.rotDeg += this.vRot * dt;
    if (Math.abs(this.rotDeg) < REST_EPS && Math.abs(this.vRot) < REST_EPS) {
      this.rotDeg = 0;
      this.vRot = 0;
    }

    // Scale spring around 1.0
    const aScale = -k * this.scaleOffset - d * this.vScale;
    this.vScale += aScale * dt;
    this.scaleOffset += this.vScale * dt;
    if (
      Math.abs(this.scaleOffset) < REST_EPS &&
      Math.abs(this.vScale) < REST_EPS
    ) {
      this.scaleOffset = 0;
      this.vScale = 0;
    }
    this.scale = 1 + this.scaleOffset;

    if (this.scopedMode) {
      this.swayPhase += dt;
      this.scopeDriftX = Math.sin(this.swayPhase * 2.1) * 5.5;
      this.scopeDriftY = Math.cos(this.swayPhase * 1.6) * 4.5;
    } else {
      this.scopeDriftX = 0;
      this.scopeDriftY = 0;
    }

    if (this.flashOpacity > 0) {
      this.flashOpacity = Math.max(0, this.flashOpacity - dt / FLASH_DECAY_SEC);
    }
  }

  get isActive(): boolean {
    return (
      this.scopedMode ||
      this.xPx !== 0 ||
      this.yPx !== 0 ||
      this.rotDeg !== 0 ||
      this.scaleOffset !== 0 ||
      this.vx !== 0 ||
      this.vy !== 0 ||
      this.vRot !== 0 ||
      this.vScale !== 0 ||
      this.flashOpacity > 0
    );
  }

  reset(): void {
    this.xPx = 0;
    this.yPx = 0;
    this.rotDeg = 0;
    this.scale = 1;
    this.scaleOffset = 0;
    this.vx = 0;
    this.vy = 0;
    this.vRot = 0;
    this.vScale = 0;
    this.flashOpacity = 0;
    this.scopedMode = false;
    this.swayPhase = 0;
    this.scopeDriftX = 0;
    this.scopeDriftY = 0;
  }
}
