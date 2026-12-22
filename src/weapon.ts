export type WeaponId = 'plasma' | 'smg' | 'sniper';
export type HitRingTone = 'hit' | 'headshot' | 'blocked';

export interface WeaponConfig {
  id: WeaponId;
  name: string;
  shortName: string;
  imageUrl: string;
  supportsScope?: boolean;
  scopeImageUrl?: string;
  overlayClass: string;
  muzzleLeft: string;
  muzzleTop: string;
  baseRotDeg: number;
  ammo: number;
  fireCooldownMs: number;
  reloadMs: number;
  damageMultiplier: number;
  colorHex: string;
  hotColorHex: string;
  beamThicknessPx: number;
  crosshairSpread: number;
  pitchMultiplier: number;
  shakeIntensity: number;
  recoilKick: number;
  recoilRecovery: number;
  bloomPerShot: number;
  swayScale: number;
}

export const WEAPONS: readonly WeaponConfig[] = [
  {
    id: 'plasma',
    name: 'Heavy Rifle',
    shortName: 'RIFLE',
    imageUrl: '/assets/gun-rifel.png',
    supportsScope: false,
    overlayClass: 'weapon-rifle',
    muzzleLeft: '50%',
    muzzleTop: '19%',
    baseRotDeg: 0,
    ammo: 12,
    fireCooldownMs: 250,
    reloadMs: 1200,
    damageMultiplier: 1.0,
    colorHex: '#ff6a1a',
    hotColorHex: '#ffd27d',
    beamThicknessPx: 4,
    crosshairSpread: 1.0,
    pitchMultiplier: 1.0,
    shakeIntensity: 0.015,
    recoilKick: 1.0,
    recoilRecovery: 14,
    bloomPerShot: 0.25,
    swayScale: 1.0,
  },
  {
    id: 'smg',
    name: 'Tactical SMG',
    shortName: 'SMG',
    imageUrl: '/assets/gun-smg.png',
    supportsScope: true,
    scopeImageUrl: '/assets/gun-scope.png',
    overlayClass: 'weapon-smg',
    muzzleLeft: '26%',
    muzzleTop: '53%',
    baseRotDeg: -6,
    ammo: 24,
    fireCooldownMs: 130,
    reloadMs: 1000,
    damageMultiplier: 0.6,
    colorHex: '#7dff29',
    hotColorHex: '#d2ff9e',
    beamThicknessPx: 3,
    crosshairSpread: 1.24,
    pitchMultiplier: 1.28,
    shakeIntensity: 0.01,
    recoilKick: 0.65,
    recoilRecovery: 20,
    bloomPerShot: 0.16,
    swayScale: 0.82,
  },
  {
    id: 'sniper',
    name: 'Tactical Pistol',
    shortName: 'PISTOL',
    imageUrl: '/assets/gun-pistol.png',
    supportsScope: false,
    overlayClass: 'weapon-pistol',
    muzzleLeft: '38%',
    muzzleTop: '44%',
    baseRotDeg: -2,
    ammo: 4,
    fireCooldownMs: 750,
    reloadMs: 1800,
    damageMultiplier: 2.0,
    colorHex: '#ff2df0',
    hotColorHex: '#ffd626',
    beamThicknessPx: 7,
    crosshairSpread: 0.74,
    pitchMultiplier: 0.72,
    shakeIntensity: 0.032,
    recoilKick: 1.45,
    recoilRecovery: 11,
    bloomPerShot: 0.36,
    swayScale: 1.12,
  },
];

export interface LookDeltaInput {
  yaw: number;
  pitch: number;
}

export interface WeaponOptions {
  crosshairElement: HTMLElement;
  shootButton: HTMLButtonElement;
  weaponOverlay: HTMLElement;
  weaponImg: HTMLImageElement;
  muzzleFlashEl: HTMLElement;
  tracerLineEl: HTMLElement;
  hitRingEl: HTMLElement;
  getLookDelta?: () => LookDeltaInput;
  getPitchDegrees?: () => number;
  onShoot?: () => void;
  onFireTrigger?: () => void;
}

export interface WeaponController {
  setWeapon: (config: WeaponConfig) => void;
  fire: () => boolean;
  setReloading: (reloading: boolean) => void;
  setViewmodelHidden: (hidden: boolean) => void;
  spawnHitRing: (tone: HitRingTone) => void;
  setShakeOffset: (x: number, y: number) => void;
  update: (dt: number) => void;
  dispose: () => void;
}

const MUZZLE_FLASH_DURATION = 0.045;
const TRACER_DURATION = 0.055;
const HIT_RING_DURATION = 0.16;
const MAX_LAG_YAW = 0.095;
const MAX_LAG_PITCH = 0.075;

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function lerp(start: number, end: number, amount: number): number {
  return start + (end - start) * amount;
}

export function createWeaponSystem(options: WeaponOptions): WeaponController {
  const {
    crosshairElement,
    shootButton,
    weaponOverlay,
    weaponImg,
    muzzleFlashEl,
    tracerLineEl,
    hitRingEl,
    getLookDelta,
    getPitchDegrees,
    onShoot,
    onFireTrigger,
  } = options;

  let activeWeapon: WeaponConfig = WEAPONS[0];
  let activeBaseRotDeg = activeWeapon.baseRotDeg;
  let lastShotTimeMs = 0;

  // Motion state
  let bobTime = 0;
  let lagYaw = 0;
  let lagPitch = 0;
  let recoilAmount = 0;
  let recoilTarget = 0;
  let bloomLevel = 0;
  let lastBloomSent = -1;
  let reloadFlag = false;
  let viewmodelHidden = false;
  let reloadTilt = 0;
  let lowReadyFactor = 0;
  let lowReadyFireTimer = 0;
  let shakeX = 0;
  let shakeY = 0;

  // VFX timers (pure GPU CSS opacity + transform)
  let flashTimer = 0;
  let tracerTimer = 0;
  let tracerAngleStr = '0';
  let cachedMuzzleX = 0;
  let cachedMuzzleY = 0;
  let hasCachedMuzzle = false;
  let hitRingTimer = 0;
  let crosshairResetTimer = 0;

  const refreshMuzzleCache = (): void => {
    const rect = muzzleFlashEl.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      cachedMuzzleX = rect.left + rect.width * 0.5;
      cachedMuzzleY = rect.top + rect.height * 0.5;
      hasCachedMuzzle = true;
    } else {
      hasCachedMuzzle = false;
    }
  };
  window.addEventListener('resize', refreshMuzzleCache, { passive: true });

  const setWeapon = (config: WeaponConfig): void => {
    activeWeapon = config;
    activeBaseRotDeg = config.baseRotDeg;

    weaponOverlay.classList.remove('weapon-rifle', 'weapon-smg', 'weapon-pistol');
    weaponOverlay.classList.add(config.overlayClass);

    if (weaponImg.getAttribute('src') !== config.imageUrl) {
      weaponImg.src = config.imageUrl;
    }

    muzzleFlashEl.style.left = config.muzzleLeft;
    muzzleFlashEl.style.top = config.muzzleTop;
    tracerLineEl.style.setProperty('--tracer-color', config.colorHex);
    tracerLineEl.style.setProperty('--tracer-core', config.hotColorHex);
    tracerLineEl.style.setProperty('--tracer-width', `${config.beamThicknessPx}px`);
    hasCachedMuzzle = false;
  };

  const triggerTracerFromMuzzle = (): void => {
    if (!hasCachedMuzzle) {
      refreshMuzzleCache();
    }
    const endX = (window.innerWidth || 1) * 0.5;
    const endY = (window.innerHeight || 1) * 0.5;
    const startX = hasCachedMuzzle ? cachedMuzzleX : endX;
    const startY = hasCachedMuzzle ? cachedMuzzleY : endY * 1.44;

    const dx = endX - startX;
    const dy = endY - startY;
    const length = Math.max(24, Math.hypot(dx, dy));
    tracerAngleStr = ((Math.atan2(dy, dx) * 180) / Math.PI + 90).toFixed(2);

    tracerLineEl.style.left = `${startX.toFixed(1)}px`;
    tracerLineEl.style.top = `${startY.toFixed(1)}px`;
    tracerLineEl.style.height = `${length.toFixed(1)}px`;
    tracerLineEl.style.transformOrigin = '50% 0%';
    tracerLineEl.style.transform = `translate3d(-50%, 0, 0) rotate(${tracerAngleStr}deg) scaleY(1)`;
    tracerLineEl.style.opacity = '1';
    tracerTimer = TRACER_DURATION;
  };

  const spawnHitRing = (tone: HitRingTone): void => {
    hitRingEl.classList.remove('tone-hit', 'tone-headshot', 'tone-blocked');
    hitRingEl.classList.add(
      tone === 'headshot'
        ? 'tone-headshot'
        : tone === 'blocked'
          ? 'tone-blocked'
          : 'tone-hit',
    );
    hitRingEl.style.opacity = '1';
    hitRingEl.style.transform = 'translate3d(-50%, -50%, 0) scale(0.4)';
    hitRingTimer = HIT_RING_DURATION;
  };

  const fire = (): boolean => {
    const now = performance.now();
    if (now - lastShotTimeMs < activeWeapon.fireCooldownMs) {
      return false;
    }
    lastShotTimeMs = now;

    // Snappy weapon-specific kickback + bloom + Low-Ready snap-up
    recoilTarget = activeWeapon.recoilKick;
    bloomLevel = Math.min(1.5, bloomLevel + activeWeapon.bloomPerShot);
    lowReadyFireTimer = 0.35;

    // Muzzle starburst flash (45ms)
    const randRot = Math.random() * 360;
    const randScale = 0.92 + Math.random() * 0.28;
    muzzleFlashEl.style.opacity = '1';
    muzzleFlashEl.style.transform = `rotate(${randRot.toFixed(1)}deg) scale(${randScale.toFixed(2)})`;
    flashTimer = MUZZLE_FLASH_DURATION;

    // Tapered GPU tracer streak from barrel tip to center crosshair (55ms)
    triggerTracerFromMuzzle();

    // Dynamic crosshair pulse (120ms)
    crosshairElement.classList.add('firing');
    if (crosshairResetTimer) {
      window.clearTimeout(crosshairResetTimer);
    }
    crosshairResetTimer = window.setTimeout(() => {
      crosshairElement.classList.remove('firing');
      crosshairResetTimer = 0;
    }, 120);

    onShoot?.();
    return true;
  };

  const update = (dt: number): void => {
    // 1) Figure-8 idle breathing sway
    bobTime += dt;

    // 2) Gyroscope lag behind camera turn
    if (getLookDelta) {
      const delta = getLookDelta();
      lagYaw = clamp(lagYaw - delta.yaw * 0.55, -MAX_LAG_YAW, MAX_LAG_YAW);
      lagPitch = clamp(lagPitch - delta.pitch * 0.5, -MAX_LAG_PITCH, MAX_LAG_PITCH);
    }
    lagYaw = lerp(lagYaw, 0, Math.min(1, 9 * dt));
    lagPitch = lerp(lagPitch, 0, Math.min(1, 9 * dt));

    // 3) Weapon-specific recoil kickback, recovery, & crosshair bloom decay
    const recSpeed = activeWeapon.recoilRecovery;
    recoilTarget = lerp(recoilTarget, 0, Math.min(1, recSpeed * dt));
    const recoilLerp = recoilTarget > recoilAmount ? 30 : recSpeed;
    recoilAmount = lerp(recoilAmount, recoilTarget, Math.min(1, recoilLerp * dt));
    if (recoilAmount < 0.0005 && recoilTarget < 0.0005) {
      recoilAmount = 0;
      recoilTarget = 0;
    }

    bloomLevel = lerp(bloomLevel, 0, Math.min(1, recSpeed * 0.65 * dt));
    if (bloomLevel < 0.002) bloomLevel = 0;
    if (bloomLevel !== lastBloomSent) {
      lastBloomSent = bloomLevel;
      crosshairElement.style.setProperty('--crosshair-bloom', bloomLevel.toFixed(3));
    }

    // 4) Reload tilt downward/sideways
    const targetTilt = reloadFlag ? 0.18 : 0;
    reloadTilt = lerp(reloadTilt, targetTilt, Math.min(1, (reloadFlag ? 8 : 16) * dt));

    // 5) Low-Ready tilt when pointing downward (-25° -> -55°)
    const pitchDeg = getPitchDegrees ? getPitchDegrees() : 0;
    let lowReadyTarget = clamp((-pitchDeg - 25) / 30, 0, 1);
    if (lowReadyFireTimer > 0) {
      lowReadyFireTimer = Math.max(0, lowReadyFireTimer - dt);
      lowReadyTarget = Math.min(lowReadyTarget, 0.25);
    }
    lowReadyFactor = lerp(lowReadyFactor, lowReadyTarget, Math.min(1, dt * 8));
    const lr = lowReadyFactor * (1 - reloadTilt);

    // 6) Full 3D-style CSS transform on bottom-center #weaponOverlay
    if (!viewmodelHidden) {
      const lagYawNorm = clamp(lagYaw / MAX_LAG_YAW, -1, 1);
      const lagPitchNorm = clamp(lagPitch / MAX_LAG_PITCH, -1, 1);
      const swayMult = activeWeapon.swayScale;

      const idleX = Math.sin(bobTime * 1.8) * 6 * swayMult;
      const idleY = Math.sin(bobTime * 3.6) * 4 * swayMult;

      const swayXpx = idleX + lagYawNorm * 26 * swayMult + shakeX * 420;
      const swayYpx = idleY + lagPitchNorm * 18 * swayMult + lr * 105 + shakeY * 420;
      const recoilZpx = -recoilAmount * 45 - lr * 32;

      const rotXdeg = lagPitchNorm * 10 * swayMult + recoilAmount * 10 - lr * 24;
      const rotYdeg = lagYawNorm * 12 * swayMult + lr * 12;
      const rotZdeg = activeBaseRotDeg + lagYawNorm * -4 * swayMult - lr * 10;
      const scale = 1 + recoilAmount * 0.05;

      weaponOverlay.style.transform = `translate3d(calc(-50% + ${swayXpx.toFixed(1)}px), ${swayYpx.toFixed(1)}px, ${recoilZpx.toFixed(1)}px) rotateX(${rotXdeg.toFixed(2)}deg) rotateY(${rotYdeg.toFixed(2)}deg) rotateZ(${rotZdeg.toFixed(2)}deg) scale(${scale.toFixed(3)})`;
    }

    // 7) Muzzle flash transform timer (opacity owned by RecoilRig to avoid double DOM writes)
    if (flashTimer > 0) {
      flashTimer = Math.max(0, flashTimer - dt);
    }

    // 8) Tapered tracer fade & scaleY collapse (55ms)
    if (tracerTimer > 0) {
      tracerTimer -= dt;
      if (tracerTimer <= 0) {
        tracerTimer = 0;
        tracerLineEl.style.opacity = '0';
      } else {
        const ratio = tracerTimer / TRACER_DURATION;
        tracerLineEl.style.opacity = ratio.toFixed(2);
        tracerLineEl.style.transform = `translate3d(-50%, 0, 0) rotate(${tracerAngleStr}deg) scaleY(${(0.35 + ratio * 0.65).toFixed(2)})`;
      }
    }

    // 9) Crosshair hit ring expansion (scale 0.4 -> 1.6) & fade (160ms)
    if (hitRingTimer > 0) {
      hitRingTimer -= dt;
      if (hitRingTimer <= 0) {
        hitRingTimer = 0;
        hitRingEl.style.opacity = '0';
      } else {
        const progress = 1 - hitRingTimer / HIT_RING_DURATION;
        const ringScale = 0.4 + progress * 1.2;
        const ringOpacity = 1 - progress;
        hitRingEl.style.transform = `translate3d(-50%, -50%, 0) scale(${ringScale.toFixed(2)})`;
        hitRingEl.style.opacity = ringOpacity.toFixed(2);
      }
    }
  };

  const triggerFireAction = (): void => {
    if (shootButton.disabled) return;
    if (onFireTrigger) {
      onFireTrigger();
    } else {
      fire();
    }
  };

  // Press-and-hold continuous firing (adapts dynamically to active weapon cooldown)
  let holdFireTimer = 0;
  let isFireHeld = false;
  let activeFirePointerId: number | null = null;

  const stopHoldFire = (): void => {
    isFireHeld = false;
    if (holdFireTimer) {
      window.clearTimeout(holdFireTimer);
      holdFireTimer = 0;
    }
  };

  const scheduleHoldFire = (): void => {
    if (!isFireHeld || shootButton.disabled) {
      stopHoldFire();
      return;
    }
    holdFireTimer = window.setTimeout(() => {
      holdFireTimer = 0;
      if (!isFireHeld || shootButton.disabled) {
        stopHoldFire();
        return;
      }
      triggerFireAction();
      scheduleHoldFire();
    }, activeWeapon.fireCooldownMs);
  };

  const handleShootPointerDown = (evt: PointerEvent): void => {
    evt.preventDefault();
    evt.stopPropagation();
    if (shootButton.disabled || isFireHeld) return;
    isFireHeld = true;
    activeFirePointerId = evt.pointerId;
    triggerFireAction();
    if (holdFireTimer) {
      window.clearTimeout(holdFireTimer);
      holdFireTimer = 0;
    }
    scheduleHoldFire();
  };

  const handleShootPointerUp = (evt: PointerEvent): void => {
    if (activeFirePointerId !== null && evt.pointerId !== activeFirePointerId) return;
    activeFirePointerId = null;
    stopHoldFire();
  };

  const handleWindowBlur = (): void => {
    activeFirePointerId = null;
    stopHoldFire();
  };

  const handleKeyDown = (evt: KeyboardEvent): void => {
    const target = evt.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
      return;
    }
    if (evt.code === 'Space' && !evt.repeat) {
      evt.preventDefault();
      triggerFireAction();
    }
  };

  shootButton.addEventListener('pointerdown', handleShootPointerDown);
  shootButton.addEventListener('pointerup', handleShootPointerUp);
  shootButton.addEventListener('pointercancel', handleShootPointerUp);
  shootButton.addEventListener('pointerleave', handleShootPointerUp);
  window.addEventListener('blur', handleWindowBlur);
  window.addEventListener('keydown', handleKeyDown);
  setWeapon(activeWeapon);

  return {
    setWeapon,
    fire,
    setReloading(reloading: boolean): void {
      reloadFlag = reloading;
    },
    setViewmodelHidden(hidden: boolean): void {
      viewmodelHidden = hidden;
    },
    spawnHitRing,
    setShakeOffset(x: number, y: number): void {
      shakeX = x;
      shakeY = y;
    },
    update,
    dispose(): void {
      stopHoldFire();
      window.removeEventListener('resize', refreshMuzzleCache);
      shootButton.removeEventListener('pointerdown', handleShootPointerDown);
      shootButton.removeEventListener('pointerup', handleShootPointerUp);
      shootButton.removeEventListener('pointercancel', handleShootPointerUp);
      shootButton.removeEventListener('pointerleave', handleShootPointerUp);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('keydown', handleKeyDown);
      if (crosshairResetTimer) {
        window.clearTimeout(crosshairResetTimer);
        crosshairResetTimer = 0;
      }
      muzzleFlashEl.style.opacity = '0';
      tracerLineEl.style.opacity = '0';
      hitRingEl.style.opacity = '0';
    },
  };
}
