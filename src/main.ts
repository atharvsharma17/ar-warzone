import './style.css';
import { SoundEngine } from './audio.ts';
import { BarrierGate } from './barrierGate.ts';
import { InlineHumanDetector } from './humanDetector.ts';
import { RecoilRig } from './recoilRig.ts';
import { WeaponAnimController } from './weaponAnim.ts';
import {
  HitSyncManager,
  MultiplayerManager,
  type HitZone,
  type MultiplayerState,
} from './multiplayer.ts';
import { initTracking } from './tracking.ts';
import {
  WEAPONS,
  createWeaponSystem,
  type WeaponConfig,
} from './weapon.ts';

const MAX_HP = 300;
const WIN_KILLS = 15;
const PISTOL_UNLOCK_KILLS = 3;
const RIFLE_UNLOCK_KILLS = 8; // 3 pistol kills + 5 rifle kills
const BASE_HEAD_DAMAGE = 50;
const BASE_BODY_DAMAGE = 20;
const RESPAWN_SECONDS = 3;
const SHIELD_DURATION_MS = 3000;
const CLOSE_WALL_BLOCK_METERS = 0.5;
const NO_PERSON_WALL_BLOCK_METERS = 3.0;
const KILL_FEED_MAX = 3;
const KILL_FEED_TTL_MS = 4000;
const STREAK_BANNER_MS = 1600;
const CALLSIGN_STORAGE_KEY = 'rww-callsign';
const SETTINGS_STORAGE_KEY = 'rww-settings-v1';
const TUTORIAL_STORAGE_KEY = 'rww-tutorial-seen-v1';
const RELOAD_RING_CIRCUMFERENCE = 182.2;

let vibrationSettingEnabled = false;

function vibrate(pattern: number | number[]): void {
  if (!vibrationSettingEnabled) return;
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(pattern);
    } catch {
      // Ignore blocked vibration calls (e.g., iOS Safari / Brave)
    }
  }
}

interface FullscreenDocument extends Document {
  webkitFullscreenElement?: Element | null;
  mozFullScreenElement?: Element | null;
  msFullscreenElement?: Element | null;
}

interface FullscreenElement extends HTMLElement {
  webkitRequestFullscreen?: () => Promise<void> | void;
  mozRequestFullScreen?: () => Promise<void> | void;
  msRequestFullscreen?: () => Promise<void> | void;
}

function isDocumentFullscreen(): boolean {
  const doc = document as FullscreenDocument;
  return Boolean(
    doc.fullscreenElement ||
      doc.webkitFullscreenElement ||
      doc.mozFullScreenElement ||
      doc.msFullscreenElement,
  );
}

function enterLandscapeFullscreen(): void {
  const lockLandscape = (): void => {
    try {
      const orientation = typeof screen !== 'undefined' ? screen.orientation : undefined;
      if (orientation && typeof orientation.lock === 'function') {
        void orientation.lock('landscape').catch(() => {});
      }
    } catch {
      // Ignore on iOS Safari / desktop browsers
    }
  };

  try {
    const docEl = document.documentElement as FullscreenElement;
    if (!isDocumentFullscreen()) {
      if (typeof docEl.requestFullscreen === 'function') {
        let req: Promise<void> | undefined;
        try {
          req = docEl.requestFullscreen({ navigationUI: 'hide' });
        } catch {
          req = docEl.requestFullscreen();
        }
        if (req && typeof req.then === 'function') {
          void req
            .then(() => {
              lockLandscape();
            })
            .catch(() => {
              lockLandscape();
            });
          return;
        }
      } else if (typeof docEl.webkitRequestFullscreen === 'function') {
        void Promise.resolve(docEl.webkitRequestFullscreen())
          .then(() => lockLandscape())
          .catch(() => lockLandscape());
        return;
      } else if (typeof docEl.mozRequestFullScreen === 'function') {
        void Promise.resolve(docEl.mozRequestFullScreen())
          .then(() => lockLandscape())
          .catch(() => lockLandscape());
        return;
      } else if (typeof docEl.msRequestFullscreen === 'function') {
        void Promise.resolve(docEl.msRequestFullscreen())
          .then(() => lockLandscape())
          .catch(() => lockLandscape());
        return;
      }
    }
  } catch {
    // Ignore on iOS Safari / restricted WebViews
  }

  lockLandscape();
}

function loadSavedCallsign(): string {
  try {
    const saved = window.localStorage.getItem(CALLSIGN_STORAGE_KEY)?.trim().slice(0, 12);
    if (saved) return saved;
  } catch {
    // Ignore storage access errors
  }
  const suffix = 100 + Math.floor(Math.random() * 900);
  const generated = `Player ${suffix}`;
  try {
    window.localStorage.setItem(CALLSIGN_STORAGE_KEY, generated);
  } catch {
    // Ignore
  }
  return generated;
}

function getRequiredElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required DOM element #${id}`);
  }
  return el as T;
}

async function bootstrap(): Promise<void> {
  const videoElement = getRequiredElement<HTMLVideoElement>('cameraFeed');
  const hudElement = getRequiredElement<HTMLElement>('hud');
  const startButton = getRequiredElement<HTMLButtonElement>('startBtn');
  const crosshairElement = getRequiredElement<HTMLElement>('crosshair');
  const thumbControlsEl = getRequiredElement<HTMLElement>('thumbControls');
  const shootButton = getRequiredElement<HTMLButtonElement>('shootBtn');
  const reloadButton = getRequiredElement<HTMLButtonElement>('reloadBtn');
  const weaponPerspectiveStageEl = getRequiredElement<HTMLElement>('weaponPerspectiveStage');
  const weaponOverlayEl = getRequiredElement<HTMLElement>('weaponOverlay');
  const weaponRigEl = getRequiredElement<HTMLElement>('weaponRig');
  const weaponImgEl = getRequiredElement<HTMLImageElement>('weaponImg');
  const muzzleFlashEl = getRequiredElement<HTMLElement>('muzzleFlash');
  const scopeOverlayEl = getRequiredElement<HTMLElement>('scopeOverlay');
  const scopeImgEl = getRequiredElement<HTMLImageElement>('scopeImg');
  const scopeBtn = getRequiredElement<HTMLButtonElement>('scopeBtn');
  const tracerLineEl = getRequiredElement<HTMLElement>('tracerLine');
  const hitRingEl = getRequiredElement<HTMLElement>('hitRing');

  // Preload & decode weapon .png images + SMG scope .png during startup
  const preloadedWeaponImages: HTMLImageElement[] = [];
  const assetDecodePromises: Promise<void>[] = [];
  const preloadAndDecodeImage = (src: string): Promise<void> => {
    const img = new Image();
    img.decoding = 'async';
    img.src = src;
    preloadedWeaponImages.push(img);
    if (typeof img.decode === 'function') {
      return img.decode().catch(() => {
        // Ignore decode rejection on older browsers
      });
    }
    return Promise.resolve();
  };
  for (let i = 0; i < WEAPONS.length; i++) {
    const w = WEAPONS[i];
    assetDecodePromises.push(preloadAndDecodeImage(w.imageUrl));
    if (w.scopeImageUrl) {
      assetDecodePromises.push(preloadAndDecodeImage(w.scopeImageUrl));
    }
  }
  assetDecodePromises.push(preloadAndDecodeImage('/assets/emblem-logo.png'));

  // Top-left 10-segment compact HP bar
  const hpBarEl = getRequiredElement<HTMLElement>('hpBar');
  const hpValueEl = getRequiredElement<HTMLElement>('hpValue');
  const hpLowTagEl = getRequiredElement<HTMLElement>('hpLowTag');
  const hpSegments = Array.from(hpBarEl.querySelectorAll<HTMLElement>('.hp-seg'));

  // Top-center lightweight FPS counter & Compact #diag Overlay
  const fpsCounterEl = getRequiredElement<HTMLElement>('fpsCounter');
  const enemyHpMicroEl = getRequiredElement<HTMLElement>('enemyHpMicro');
  const enemyHpFillEl = getRequiredElement<HTMLElement>('enemyHpFill');
  const enemyLowTagEl = getRequiredElement<HTMLElement>('enemyLowTag');
  const diagEl = getRequiredElement<HTMLElement>('diag');

  // Top-right Match Pill, Lobby Popover, Kill Feed
  const killCountEl = getRequiredElement<HTMLElement>('killCount');
  const deathCountEl = getRequiredElement<HTMLElement>('deathCount');
  const trackingBadgeEl = getRequiredElement<HTMLElement>('trackingBadge');
  const topRightHudEl = getRequiredElement<HTMLElement>('topRightHud');
  const topRightToggleBtn = getRequiredElement<HTMLButtonElement>('topRightToggleBtn');
  const topRightMiniDotEl = getRequiredElement<HTMLElement>('topRightMiniDot');
  const connDotEl = getRequiredElement<HTMLElement>('connDot');
  const connTextEl = getRequiredElement<HTMLElement>('connText');
  const weaponCardEl = getRequiredElement<HTMLElement>('weaponCard');
  const roomCodeBadge = getRequiredElement<HTMLButtonElement>('roomCodeBadge');
  const roomCodeTextEl = getRequiredElement<HTMLElement>('roomCodeText');
  const recenterBtn = getRequiredElement<HTMLButtonElement>('recenterBtn');
  const muteBtn = getRequiredElement<HTMLButtonElement>('muteBtn');
  const muteIconOn = getRequiredElement<HTMLElement>('muteIconOn');
  const muteIconOff = getRequiredElement<HTMLElement>('muteIconOff');
  const settingsBtn = getRequiredElement<HTMLButtonElement>('settingsBtn');
  const helpBtn = getRequiredElement<HTMLButtonElement>('helpBtn');
  const settingsPanelEl = getRequiredElement<HTMLElement>('settingsPanel');
  const sensSliderEl = getRequiredElement<HTMLInputElement>('sensSlider');
  const sensValEl = getRequiredElement<HTMLElement>('sensVal');
  const reticleStyleSelectEl = getRequiredElement<HTMLSelectElement>('reticleStyleSelect');
  const reticleSizeSelectEl = getRequiredElement<HTMLSelectElement>('reticleSizeSelect');
  const controlsSizeSelectEl = getRequiredElement<HTMLSelectElement>('controlsSizeSelect');
  const settingSoundEl = getRequiredElement<HTMLInputElement>('settingSound');
  const settingVibeEl = getRequiredElement<HTMLInputElement>('settingVibe');
  const settingReducedVfxEl = getRequiredElement<HTMLInputElement>('settingReducedVfx');
  const systemStatusBannerEl = getRequiredElement<HTMLElement>('systemStatusBanner');
  const startupRetryBtn = getRequiredElement<HTMLButtonElement>('startupRetryBtn');
  const startupContinueBtn = getRequiredElement<HTMLButtonElement>('startupContinueBtn');
  const emblemLoadingScreenEl = getRequiredElement<HTMLElement>('emblemLoadingScreen');
  const emblemLoadingTrackEl = getRequiredElement<HTMLElement>('emblemLoadingTrack');
  const emblemLoadingLineEl = getRequiredElement<HTMLElement>('emblemLoadingLine');
  const tutorialOverlayEl = getRequiredElement<HTMLElement>('tutorialOverlay');
  const dismissTutorialBtn = getRequiredElement<HTMLButtonElement>('dismissTutorialBtn');
  const lobbyPanelEl = getRequiredElement<HTMLElement>('lobbyPanel');
  const lobbyCollapseBtn = getRequiredElement<HTMLButtonElement>('lobbyCollapseBtn');
  const callsignInput = getRequiredElement<HTMLInputElement>('callsignInput');
  const createRoomBtn = getRequiredElement<HTMLButtonElement>('createRoomBtn');
  const joinCodeInput = getRequiredElement<HTMLInputElement>('joinCodeInput');
  const joinRoomBtn = getRequiredElement<HTMLButtonElement>('joinRoomBtn');
  const playerCountEl = getRequiredElement<HTMLElement>('playerCount');
  const lobbyStatusEl = getRequiredElement<HTMLElement>('lobbyStatus');
  const killFeedEl = getRequiredElement<HTMLElement>('killFeed');
  const streakBannerEl = getRequiredElement<HTMLElement>('streakBanner');

  // Left-side thumb-reach Full-Heal button (1 non-stacking charge per elimination)
  const fullHealBtn = document.createElement('button');
  fullHealBtn.id = 'fullHealBtn';
  fullHealBtn.type = 'button';
  fullHealBtn.hidden = true;
  fullHealBtn.setAttribute('aria-label', 'Full HP Heal');
  fullHealBtn.textContent = '+ FULL HP';
  hudElement.appendChild(fullHealBtn);

  // Crosshair Hitmarkers, Floating Damage Pool, & Shot Badge
  const hitmarkerXEl = getRequiredElement<HTMLElement>('hitmarkerX');
  const hitmarkerShieldEl = getRequiredElement<HTMLElement>('hitmarkerShield');
  const shotFeedbackEl = getRequiredElement<HTMLElement>('shotFeedback');
  const damageNumbersLayerEl = getRequiredElement<HTMLElement>('damageNumbersLayer');
  const damageFloatPool: HTMLDivElement[] = [];
  for (let i = 0; i < 6; i++) {
    const floatEl = document.createElement('div');
    floatEl.className = 'dmg-float';
    damageNumbersLayerEl.appendChild(floatEl);
    damageFloatPool.push(floatEl);
  }
  let damageFloatCursor = 0;

  // Bottom-left Kill Badge + Circular Ammo Badge
  const hudKillBadgeEl = getRequiredElement<HTMLElement>('hudKillBadge');
  const hudKillCountEl = getRequiredElement<HTMLElement>('hudKillCount');
  const ammoBadgeEl = getRequiredElement<HTMLElement>('ammoBadge');
  const ammoCurrentEl = getRequiredElement<HTMLElement>('ammoCurrent');
  const ammoStateTagEl = getRequiredElement<HTMLElement>('ammoStateTag');
  const reloadRingFillEl = document.getElementById('reloadRingFill') as unknown as SVGCircleElement;
  const reloadBtnLabelEl = getRequiredElement<HTMLElement>('reloadBtnLabel');
  let lastReloadPctStep = -1;

  // Shield, Vignette, Eliminated, & Rematch Overlays
  const shieldBorderEl = getRequiredElement<HTMLElement>('shieldBorder');
  const damageVignetteEl = getRequiredElement<HTMLElement>('damageVignette');
  const eliminatedOverlayEl = getRequiredElement<HTMLElement>('eliminatedOverlay');
  const respawnCountdownEl = getRequiredElement<HTMLElement>('respawnCountdown');
  const matchResultOverlayEl = getRequiredElement<HTMLElement>('matchResultOverlay');
  const matchResultTitleEl = getRequiredElement<HTMLElement>('matchResultTitle');
  const matchResultScoreEl = getRequiredElement<HTMLElement>('matchResultScore');
  const statKillsEl = getRequiredElement<HTMLElement>('statKills');
  const statDeathsEl = getRequiredElement<HTMLElement>('statDeaths');
  const statAccEl = getRequiredElement<HTMLElement>('statAcc');
  const playAgainBtn = getRequiredElement<HTMLButtonElement>('playAgainBtn');

  // --- Zero-Latency Web Audio Engine, Inline Pose Detector & Hit Sync ---
  const sound = new SoundEngine();
  const detector = new InlineHumanDetector();
  const barrierGate = new BarrierGate();
  const recoil = new RecoilRig();
  const weaponAnim = new WeaponAnimController();
  const hitSync = new HitSyncManager();

  const syncMuteUI = (): void => {
    const muted = sound.isMuted;
    muteBtn.classList.toggle('muted', muted);
    muteBtn.setAttribute('aria-pressed', String(muted));
    muteBtn.setAttribute('aria-label', muted ? 'Unmute audio' : 'Mute audio');
    muteIconOn.classList.toggle('hidden', muted);
    muteIconOff.classList.toggle('hidden', !muted);
  };

  const toggleMute = (): void => {
    sound.toggleMute();
    userSettings.soundEnabled = !sound.isMuted;
    settingSoundEl.checked = userSettings.soundEnabled;
    syncMuteUI();
    try {
      window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(userSettings));
    } catch {
      // Ignore
    }
  };

  // --- Gameplay State ---
  let playerName = loadSavedCallsign();
  let enemyName = 'Enemy';
  callsignInput.value = playerName;

  let hp = MAX_HP;
  let kills = 0;
  let deaths = 0;
  let currentStreak = 0;
  let currentWeaponIndex = 2;
  let activeWeapon: WeaponConfig = WEAPONS[2];
  let ammo = activeWeapon.ammo;
  let isReloading = false;
  let isEliminated = false;
  let isScoped = false;
  const ADS_ZOOM_SCALE = 1.55;
  let isShielded = false;
  let hasKillHealReady = false;
  let matchOver = false;
  let lobbyOpen = false;
  let isStarting = false;
  let isGameplayStarted = false;
  let lobbyCollapseTimer: number | null = null;
  let lobbyInteracting = false;
  const LOBBY_AUTO_COLLAPSE_MS = 5000;
  let topRightMinimized = false;
  let topRightMinimizeTimer: number | null = null;
  let topRightInteracting = false;
  const TOP_RIGHT_AUTO_MINIMIZE_MS = 2000;
  let devCalibrationOpen = false;
  let lastDevReason = 'idle';
  let lastDevZone = '-';
  let devFiredCount = 0;
  let devBlockedCount = 0;
  let devInlineHitsCount = 0;
  let devSentShotsCount = 0;
  let devRecvHitsCount = 0;
  let devShieldBlockedCount = 0;
  let devDedupDroppedCount = 0;
  let devHpSyncSentCount = 0;
  let devHpSyncRecvCount = 0;
  let connLabel = 'idle';
  let syncedEnemyHp = MAX_HP;

  // Timers
  let hitmarkerTimer: number | null = null;
  let shotFeedbackTimer: number | null = null;
  let streakBannerTimer: number | null = null;
  let vignetteTimer: number | null = null;
  let heatPulseTimer: number | null = null;
  let scopeFlashTimer: number | null = null;
  let shieldTimer: number | null = null;
  let reloadTimer: number | null = null;
  let reloadStartMs = 0;
  let reloadDurationMs = 1000;
  let respawnTimer: number | null = null;
  let countdownInterval: number | null = null;

  // --- Pooled Compact Kill Feed (max 3 lines, 4s auto-fade, zero GC) ---
  const killFeedPool: { el: HTMLDivElement; timer: number | null }[] = [];
  for (let i = 0; i < KILL_FEED_MAX; i++) {
    const el = document.createElement('div');
    el.className = 'kill-item';
    killFeedEl.appendChild(el);
    killFeedPool.push({ el, timer: null });
  }
  let killFeedCursor = 0;

  const pushKillFeed = (
    text: string,
    tone: 'default' | 'headshot' | 'danger' | 'blocked' = 'default',
  ): void => {
    const slot = killFeedPool[killFeedCursor];
    killFeedCursor = (killFeedCursor + 1) % KILL_FEED_MAX;
    if (slot.timer !== null) {
      window.clearTimeout(slot.timer);
      slot.timer = null;
    }
    const entry = slot.el;
    entry.className = tone === 'default' ? 'kill-item visible' : `kill-item ${tone} visible`;
    entry.textContent = text;
    killFeedEl.prepend(entry);

    slot.timer = window.setTimeout(() => {
      slot.timer = null;
      entry.classList.remove('visible');
    }, KILL_FEED_TTL_MS);
  };

  let lastDisplayedKills = -1;
  let lastDisplayedDeaths = -1;
  const updateScoreUI = (): void => {
    if (kills !== lastDisplayedKills) {
      lastDisplayedKills = kills;
      killCountEl.textContent = String(kills);
      hudKillCountEl.textContent = String(kills);
      hudKillBadgeEl.setAttribute('aria-label', `Kills: ${kills}`);
    }
    if (deaths !== lastDisplayedDeaths) {
      lastDisplayedDeaths = deaths;
      deathCountEl.textContent = String(deaths);
    }
  };

  const updateLobbyStatus = (state: MultiplayerState, message: string): void => {
    lobbyStatusEl.textContent = message;
    lobbyStatusEl.classList.remove('error', 'connected');
    if (state === 'error') {
      lobbyStatusEl.classList.add('error');
      systemStatusBannerEl.textContent = message;
      systemStatusBannerEl.classList.add('error');
      systemStatusBannerEl.classList.remove('hidden');
    } else if (state === 'connected') {
      lobbyStatusEl.classList.add('connected');
      if (isMatchActive) {
        systemStatusBannerEl.classList.add('hidden');
      }
    } else if (state === 'connecting') {
      systemStatusBannerEl.textContent = message;
      systemStatusBannerEl.classList.remove('error', 'hidden');
    }
  };

  // --- 10-Segment Compact HP Bar + Low-HP Vignette ---
  const updateHealthUI = (): void => {
    const filledCount = Math.max(0, Math.min(10, Math.ceil((hp / MAX_HP) * 10)));
    const isLow = filledCount <= 3 && filledCount > 0;
    for (let i = 0; i < hpSegments.length; i++) {
      const isFilled = i < filledCount;
      hpSegments[i].classList.toggle('filled', isFilled);
      hpSegments[i].classList.toggle('empty', !isFilled);
    }
    hpBarEl.classList.toggle('low-hp', isLow);
    hpBarEl.setAttribute('aria-valuenow', String(Math.max(0, Math.round(hp))));
    hpValueEl.textContent = String(Math.max(0, Math.round(hp)));
    hpLowTagEl.classList.toggle('hidden', !isLow);
    damageVignetteEl.classList.toggle('low-hp', isLow);
    syncFullHealBtn();
  };

  const triggerDamageVignette = (): void => {
    if (vignetteTimer !== null) {
      window.clearTimeout(vignetteTimer);
      vignetteTimer = null;
    }
    damageVignetteEl.classList.add('flash');
    vignetteTimer = window.setTimeout(() => {
      damageVignetteEl.classList.remove('flash');
      vignetteTimer = null;
    }, 300);
  };

  const showStreakBanner = (label: string, tier: 1 | 2 | 3): void => {
    if (streakBannerTimer !== null) {
      window.clearTimeout(streakBannerTimer);
      streakBannerTimer = null;
    }
    streakBannerEl.textContent = label;
    streakBannerEl.classList.remove('tier-2', 'tier-3');
    if (tier === 2) streakBannerEl.classList.add('tier-2');
    if (tier === 3) streakBannerEl.classList.add('tier-3');
    streakBannerEl.classList.add('visible');
    sound.playStreak(tier);

    streakBannerTimer = window.setTimeout(() => {
      streakBannerEl.classList.remove('visible');
      streakBannerTimer = null;
    }, STREAK_BANNER_MS);
  };

  let weaponRef: ReturnType<typeof createWeaponSystem> | null = null;
  let trackingRef: Awaited<ReturnType<typeof initTracking>> | null = null;

  const syncFullHealBtn = (): void => {
    const visible = hasKillHealReady && !isEliminated;
    fullHealBtn.hidden = !visible;
    fullHealBtn.disabled = hp >= MAX_HP;
    fullHealBtn.classList.toggle('ready', visible);
  };

  const handleFullHealTap = (evt: Event): void => {
    evt.preventDefault();
    evt.stopPropagation();
    if (!hasKillHealReady || isEliminated || matchOver || hp >= MAX_HP) return;
    hp = MAX_HP;
    hasKillHealReady = false;
    syncFullHealBtn();
    updateHealthUI();
    sound.setLowHpHeartbeat(false);
    sound.playHeal();
    const sentSync = multiplayer.sendHpSync(
      hitSync.createHpSync(multiplayer.myId || 'target', hp, 'heal', false),
    );
    if (sentSync > 0) {
      devHpSyncSentCount += 1;
    }
    spawnFloatingDamage('FULL HP', 'normal');
    pushKillFeed('FULL HP RESTORED', 'default');
  };

  // --- Micro Screen-Shake (safe for WebXR AR pose) ---
  let shakeIntensity = 0;
  let shakeRemainingMs = 0;
  let shakeDurationMs = 0;
  let shakeWasActive = false;

  const triggerCameraShake = (intensity: number, durationMs: number): void => {
    if (intensity >= shakeIntensity || shakeRemainingMs <= 0) {
      shakeIntensity = intensity;
      shakeDurationMs = Math.max(1, durationMs);
      shakeRemainingMs = durationMs;
    }
  };

  // --- Crosshair Hitmarkers & Zero-GC Pooled Floating Damage Numbers ---
  type FloatTone = 'normal' | 'headshot' | 'blocked' | 'shielded';
  const spawnFloatingDamage = (text: string, tone: FloatTone): void => {
    const el = damageFloatPool[damageFloatCursor];
    damageFloatCursor = (damageFloatCursor + 1) % damageFloatPool.length;
    const nextAnim = el.classList.contains('anim-a') ? 'anim-b' : 'anim-a';

    el.textContent = text;
    el.className = `dmg-float${tone === 'normal' ? '' : ` ${tone}`} ${nextAnim}`;
  };

  const showHitmarker = (
    kind: 'hit' | 'headshot' | 'blocked' | 'shielded',
    label?: string,
  ): void => {
    if (hitmarkerTimer !== null) {
      window.clearTimeout(hitmarkerTimer);
      hitmarkerTimer = null;
    }
    if (shotFeedbackTimer !== null) {
      window.clearTimeout(shotFeedbackTimer);
      shotFeedbackTimer = null;
    }

    hitmarkerXEl.classList.remove('visible', 'headshot');
    hitmarkerShieldEl.classList.remove('visible', 'shielded');
    crosshairElement.classList.remove('hit-confirm', 'headshot-confirm');

    if (kind === 'blocked' || kind === 'shielded') {
      hitmarkerShieldEl.classList.add('visible');
      hitmarkerShieldEl.classList.toggle('shielded', kind === 'shielded');
      shotFeedbackEl.textContent = label ?? (kind === 'shielded' ? 'SHIELDED' : 'BLOCKED');
      shotFeedbackEl.classList.remove('hit', 'headshot', 'blocked', 'shielded');
      shotFeedbackEl.classList.add(kind, 'visible');
    } else {
      const isHead = kind === 'headshot';
      hitmarkerXEl.classList.toggle('headshot', isHead);
      hitmarkerXEl.classList.add('visible');
      crosshairElement.classList.add(isHead ? 'headshot-confirm' : 'hit-confirm');
    }

    const duration = kind === 'headshot' ? 300 : kind === 'blocked' || kind === 'shielded' ? 360 : 200;
    hitmarkerTimer = window.setTimeout(() => {
      hitmarkerXEl.classList.remove('visible', 'headshot');
      hitmarkerShieldEl.classList.remove('visible', 'shielded');
      crosshairElement.classList.remove('hit-confirm', 'headshot-confirm');
      hitmarkerTimer = null;
    }, duration);

    if (kind === 'blocked' || kind === 'shielded') {
      shotFeedbackTimer = window.setTimeout(() => {
        shotFeedbackEl.classList.remove('visible');
        shotFeedbackTimer = null;
      }, 460);
    }
  };

  const registerConfirmedHit = (zone: HitZone, damage: number, feedText: string): void => {
    const isHead = zone === 'HEAD';
    const floatText = isHead ? `-${damage} CRIT!` : `-${damage}`;
    if (isHead) {
      sound.playHeadshot();
      vibrate([20, 30, 45]);
    } else {
      sound.playHit();
      vibrate([25]);
    }
    weaponRef?.spawnHitRing(isHead ? 'headshot' : 'hit');
    showHitmarker(isHead ? 'headshot' : 'hit');
    spawnFloatingDamage(floatText, isHead ? 'headshot' : 'normal');
    pushKillFeed(feedText, isHead ? 'headshot' : 'default');
  };

  // --- 3-Weapon Loadout, Magazine & Reload ---
  const computeWeaponDamage = (zone: HitZone): number => {
    const base = zone === 'HEAD' ? BASE_HEAD_DAMAGE : BASE_BODY_DAMAGE;
    return Math.max(1, Math.round(base * activeWeapon.damageMultiplier));
  };

  const syncScopeUI = (): void => {
    const supportsScope = Boolean(activeWeapon.supportsScope);
    if (!supportsScope || isEliminated || matchOver || isReloading) {
      isScoped = false;
    }
    if (activeWeapon.scopeImageUrl && scopeImgEl.getAttribute('src') !== activeWeapon.scopeImageUrl) {
      scopeImgEl.src = activeWeapon.scopeImageUrl;
    }
    const canScope = supportsScope && !isEliminated && !matchOver && !isReloading;
    scopeBtn.hidden = !supportsScope;
    scopeBtn.disabled = !canScope;
    scopeBtn.classList.toggle('active', isScoped);
    scopeBtn.setAttribute('aria-pressed', String(isScoped));
    scopeOverlayEl.classList.toggle('active', isScoped);
    scopeOverlayEl.classList.toggle('is-open', isScoped);
    scopeOverlayEl.setAttribute('aria-hidden', String(!isScoped));
    videoElement.classList.toggle('ads-zoomed', isScoped);
    crosshairElement.classList.toggle('ads-hidden', isScoped);
    weaponPerspectiveStageEl.classList.toggle('ads-tucked', isScoped);
    weaponRef?.setViewmodelHidden(isScoped);
    recoil.setScoped(isScoped);
    trackingRef?.setAimSensitivity(isScoped ? 0.6 : 1);
    if (!isScoped) {
      scopeImgEl.style.transform = 'translate3d(0px, 0px, 0) scale(1.04)';
    }
  };

  const handleScopeTap = (evt: Event): void => {
    evt.preventDefault();
    evt.stopPropagation();
    if (!activeWeapon.supportsScope || isEliminated || matchOver || isReloading) {
      return;
    }
    isScoped = !isScoped;
    syncScopeUI();
  };

  const syncFireButtons = (): void => {
    const locked = isEliminated || isReloading || matchOver;
    shootButton.disabled = locked;
    reloadButton.disabled = locked || ammo >= activeWeapon.ammo;
    syncScopeUI();
  };

  const updateAmmoUI = (): void => {
    const currentRounds = Math.max(0, Math.min(activeWeapon.ammo, ammo));
    const lowThreshold = Math.max(1, Math.ceil(activeWeapon.ammo * 0.25));
    const showLow = !isReloading && currentRounds <= lowThreshold;
    ammoBadgeEl.classList.toggle('low-ammo', showLow && currentRounds > 0);
    ammoBadgeEl.classList.toggle('reloading', isReloading);
    ammoBadgeEl.setAttribute(
      'aria-label',
      isReloading
        ? 'Reloading'
        : `Ammo ${currentRounds} bullets remaining`,
    );
    ammoCurrentEl.textContent = isReloading ? '--' : String(currentRounds);
    ammoStateTagEl.textContent = currentRounds <= 0 ? 'EMPTY' : 'LOW';
    ammoStateTagEl.classList.toggle('hidden', !showLow);
    syncFireButtons();
  };

  const resetReloadRingUI = (): void => {
    reloadRingFillEl.style.strokeDashoffset = String(RELOAD_RING_CIRCUMFERENCE);
    reloadBtnLabelEl.textContent = 'RELOAD';
  };

  const cancelReload = (): void => {
    if (reloadTimer !== null) {
      window.clearTimeout(reloadTimer);
      reloadTimer = null;
    }
    isReloading = false;
    lastReloadPctStep = -1;
    weaponAnim.cancel();
    reloadButton.classList.remove('reloading');
    resetReloadRingUI();
    weaponRef?.setReloading(false);
    updateAmmoUI();
    syncScopeUI();
  };

  const finishReload = (): void => {
    if (!isReloading) return;
    if (reloadTimer !== null) {
      window.clearTimeout(reloadTimer);
      reloadTimer = null;
    }
    isReloading = false;
    lastReloadPctStep = -1;
    weaponAnim.cancel();
    ammo = activeWeapon.ammo;
    reloadButton.classList.remove('reloading');
    resetReloadRingUI();
    weaponRef?.setReloading(false);
    updateAmmoUI();
  };

  const startReload = (): void => {
    if (isEliminated || isReloading || matchOver || ammo >= activeWeapon.ammo) return;

    const reloadMs = activeWeapon.reloadMs;
    reloadStartMs = performance.now();
    reloadDurationMs = reloadMs;
    lastReloadPctStep = 0;
    isReloading = true;
    reloadButton.classList.add('reloading');
    reloadRingFillEl.style.strokeDashoffset = String(RELOAD_RING_CIRCUMFERENCE);
    reloadBtnLabelEl.textContent = '0%';
    weaponRef?.setReloading(true);
    sound.playReload();
    updateAmmoUI();

    weaponAnim.startReload(reloadMs);

    reloadTimer = window.setTimeout(() => {
      reloadTimer = null;
      finishReload();
    }, reloadMs);
  };

  const applyWeapon = (index: number): void => {
    currentWeaponIndex = (index + WEAPONS.length) % WEAPONS.length;
    activeWeapon = WEAPONS[currentWeaponIndex];
    cancelReload();
    ammo = activeWeapon.ammo;

    crosshairElement.style.setProperty(
      '--crosshair-spread',
      String(activeWeapon.crosshairSpread),
    );
    weaponRef?.setWeapon(activeWeapon);
    updateAmmoUI();
    syncScopeUI();
  };

  const syncWeaponProgression = (announce: boolean): void => {
    // 0-2 kills: Tactical Pistol (index 2); 3-7 kills: Heavy Rifle (index 0); 8+ kills: Tactical SMG (index 1)
    const targetIndex =
      kills < PISTOL_UNLOCK_KILLS ? 2 : kills < RIFLE_UNLOCK_KILLS ? 0 : 1;
    if (currentWeaponIndex !== targetIndex) {
      applyWeapon(targetIndex);
      if (announce) {
        const label =
          activeWeapon.id === 'smg'
            ? 'SMG + SCOPE UNLOCKED!'
            : `${activeWeapon.name.toUpperCase()} UNLOCKED!`;
        pushKillFeed(`UNLOCKED: ${activeWeapon.name}!`, 'headshot');
        showStreakBanner(label, activeWeapon.id === 'smg' ? 3 : 2);
      }
    }
  };

  // --- Spawn Protection Shield (3s) ---
  const clearShield = (): void => {
    if (shieldTimer !== null) {
      window.clearTimeout(shieldTimer);
      shieldTimer = null;
    }
    isShielded = false;
    shieldBorderEl.classList.remove('active');
  };

  const activateSpawnShield = (): void => {
    clearShield();
    isShielded = true;
    shieldBorderEl.classList.add('active');
    shieldTimer = window.setTimeout(() => {
      clearShield();
    }, SHIELD_DURATION_MS);
  };

  // --- Gun-Game Progression & Synchronized Rematch ---
  const endMatch = (outcome: 'victory' | 'defeat' | 'draw'): void => {
    if (matchOver) return;
    matchOver = true;
    clearRespawnTimers();
    cancelReload();
    clearShield();
    sound.setLowHpHeartbeat(false);
    eliminatedOverlayEl.classList.add('hidden');
    syncFireButtons();

    matchResultTitleEl.classList.remove('defeat', 'draw');
    if (outcome === 'victory') {
      matchResultTitleEl.textContent = 'VICTORY';
    } else if (outcome === 'defeat') {
      matchResultTitleEl.textContent = 'DEFEAT';
      matchResultTitleEl.classList.add('defeat');
    } else {
      matchResultTitleEl.textContent = 'DRAW';
      matchResultTitleEl.classList.add('draw');
    }
    matchResultScoreEl.textContent = `${playerName} ${kills} – ${deaths} ${enemyName}`;
    statKillsEl.textContent = String(kills);
    statDeathsEl.textContent = String(deaths);
    const accPct =
      devFiredCount > 0 ? Math.round((devInlineHitsCount / devFiredCount) * 100) : 0;
    statAccEl.textContent = `${accPct}%`;
    matchResultOverlayEl.classList.remove('hidden');
  };

  const resetMatchState = (): void => {
    clearRespawnTimers();
    cancelReload();
    clearShield();
    recoil.reset();
    hasKillHealReady = false;
    syncFullHealBtn();
    matchOver = false;
    isEliminated = false;
    isScoped = false;
    syncScopeUI();
    hp = MAX_HP;
    syncedEnemyHp = MAX_HP;
    kills = 0;
    deaths = 0;
    currentStreak = 0;
    devFiredCount = 0;
    devInlineHitsCount = 0;
    devBlockedCount = 0;
    hitSync.clear();
    barrierGate.clear();
    detector.clear();
    syncWeaponProgression(false);
    ammo = activeWeapon.ammo;
    sound.setLowHpHeartbeat(false);
    if (streakBannerTimer !== null) {
      window.clearTimeout(streakBannerTimer);
      streakBannerTimer = null;
    }
    streakBannerEl.classList.remove('visible');
    eliminatedOverlayEl.classList.add('hidden');
    matchResultOverlayEl.classList.add('hidden');
    if (multiplayer.isInRoom) {
      enemyHpMicroEl.classList.remove('hidden');
      const enemyHpPct = Math.max(0, Math.min(100, (syncedEnemyHp / MAX_HP) * 100));
      enemyHpFillEl.style.width = `${enemyHpPct.toFixed(1)}%`;
      const low = syncedEnemyHp > 0 && syncedEnemyHp <= MAX_HP * 0.25;
      enemyHpMicroEl.classList.toggle('low', low);
      enemyLowTagEl.classList.toggle('hidden', !low);
    } else {
      enemyHpMicroEl.classList.add('hidden');
    }
    updateHealthUI();
    updateAmmoUI();
    updateScoreUI();
  };

  const clearRespawnTimers = (): void => {
    if (respawnTimer !== null) {
      window.clearTimeout(respawnTimer);
      respawnTimer = null;
    }
    if (countdownInterval !== null) {
      window.clearInterval(countdownInterval);
      countdownInterval = null;
    }
  };

  // --- Multiplayer Manager & Top-Right Collapse ---
  const clearTopRightMinimize = (): void => {
    if (topRightMinimizeTimer !== null) {
      window.clearTimeout(topRightMinimizeTimer);
      topRightMinimizeTimer = null;
    }
  };

  const scheduleTopRightAutoMinimize = (): void => {
    clearTopRightMinimize();
    if (
      !isGameplayStarted ||
      topRightMinimized ||
      topRightInteracting ||
      settingsOpen ||
      lobbyOpen
    ) {
      return;
    }
    topRightMinimizeTimer = window.setTimeout(() => {
      topRightMinimizeTimer = null;
      if (
        isGameplayStarted &&
        !topRightMinimized &&
        !topRightInteracting &&
        !settingsOpen &&
        !lobbyOpen
      ) {
        setTopRightMinimized(true);
      }
    }, TOP_RIGHT_AUTO_MINIMIZE_MS);
  };

  const setTopRightMinimized = (minimized: boolean): void => {
    const next = minimized && isGameplayStarted;
    topRightMinimized = next;
    topRightHudEl.classList.toggle('minimized', next);
    topRightToggleBtn.setAttribute('aria-expanded', String(!next));
    topRightToggleBtn.setAttribute(
      'aria-label',
      next ? 'Open match controls' : 'Minimize match controls',
    );
    if (next) {
      clearTopRightMinimize();
      if (lobbyOpen) setLobbyOpen(false);
      if (settingsOpen) setSettingsOpen(false);
    } else if (isGameplayStarted && !topRightInteracting && !settingsOpen && !lobbyOpen) {
      scheduleTopRightAutoMinimize();
    }
  };

  const clearLobbyAutoCollapse = (): void => {
    if (lobbyCollapseTimer !== null) {
      window.clearTimeout(lobbyCollapseTimer);
      lobbyCollapseTimer = null;
    }
  };

  const scheduleLobbyAutoCollapse = (): void => {
    clearLobbyAutoCollapse();
    if (!isGameplayStarted || !lobbyOpen || lobbyInteracting) return;
    lobbyCollapseTimer = window.setTimeout(() => {
      lobbyCollapseTimer = null;
      if (isGameplayStarted && lobbyOpen && !lobbyInteracting) {
        setLobbyOpen(false);
      }
    }, LOBBY_AUTO_COLLAPSE_MS);
  };

  const setLobbyOpen = (open: boolean): void => {
    lobbyOpen = open;
    lobbyPanelEl.classList.toggle('hidden', !open);
    roomCodeBadge.setAttribute('aria-expanded', String(open));
    roomCodeBadge.setAttribute('aria-label', open ? 'Collapse Lobby' : 'Open Lobby');
    if (open) {
      clearTopRightMinimize();
      if (topRightMinimized) setTopRightMinimized(false);
      if (isGameplayStarted && !lobbyInteracting) {
        scheduleLobbyAutoCollapse();
      }
    } else {
      clearLobbyAutoCollapse();
      scheduleTopRightAutoMinimize();
    }
  };

  const multiplayer = new MultiplayerManager({
    onEvent: (event, senderId) => {
      if (event.type === 'HELLO') {
        enemyName = event.name;
        pushKillFeed(`${enemyName} joined`, 'default');
      } else if (event.type === 'HIT') {
        if (matchOver) return;
        const hitSenderId = event.senderId ?? senderId;
        if (multiplayer.myId.length > 0 && hitSenderId === multiplayer.myId) {
          return;
        }
        if (event.shotId && !hitSync.shouldAcceptShot(event.shotId)) {
          devDedupDroppedCount += 1;
          return;
        }
        if (isEliminated) return;
        if (isShielded) {
          devShieldBlockedCount += 1;
          multiplayer.sendShielded();
          pushKillFeed('Spawn shield absorbed HIT!', 'default');
          return;
        }
        devRecvHitsCount += 1;
        applyDamage(event.damage, event.zone, hitSenderId);
        const sentSync = multiplayer.sendHpSync(
          hitSync.createHpSync(
            multiplayer.myId || 'target',
            hp,
            event.shotId ?? '',
            hp === 0,
            hitSenderId,
          ),
        );
        if (sentSync > 0) {
          devHpSyncSentCount += 1;
        }
      } else if (event.type === 'HP_SYNC') {
        devHpSyncRecvCount += 1;
        syncedEnemyHp = event.hp;
        enemyHpMicroEl.classList.remove('hidden');
        const enemyHpPct = Math.max(0, Math.min(100, (syncedEnemyHp / MAX_HP) * 100));
        enemyHpFillEl.style.width = `${enemyHpPct.toFixed(1)}%`;
        const isEnemyLow = syncedEnemyHp > 0 && syncedEnemyHp <= MAX_HP * 0.25;
        enemyHpMicroEl.classList.toggle('low', isEnemyLow);
        enemyLowTagEl.classList.toggle('hidden', !isEnemyLow);
        if (
          event.eliminated &&
          event.killerId &&
          event.killerId === multiplayer.myId &&
          !hasKillHealReady
        ) {
          hasKillHealReady = true;
          syncFullHealBtn();
        }
        if (import.meta.env.DEV) {
          const stats = detector.getStats();
          console.debug('[burst-verify]', {
            detectorReady: stats.ready,
            posesDetected: stats.posesDetected,
            fired: devFiredCount,
            inlineHits: devInlineHitsCount,
            sentHits: devSentShotsCount,
            recvHits: devRecvHitsCount,
            shieldBlocked: devShieldBlockedCount,
            dedupDropped: devDedupDroppedCount,
            hpSyncSent: devHpSyncSentCount,
            hpSyncRecv: devHpSyncRecvCount,
            syncedHp: syncedEnemyHp,
          });
        }
      } else if (event.type === 'SHIELDED') {
        showHitmarker('shielded', 'SHIELDED');
        spawnFloatingDamage('SHIELDED', 'shielded');
        pushKillFeed(`${enemyName} is SHIELDED`, 'default');
      } else if (event.type === 'ELIMINATED') {
        if (matchOver) return;
        kills += 1;
        currentStreak += 1;
        updateScoreUI();
        pushKillFeed(`${playerName} eliminated ${enemyName}`, 'headshot');
        syncWeaponProgression(true);

        // Grant 1 non-stacking full-heal charge after eliminating an enemy
        if (!hasKillHealReady) {
          hasKillHealReady = true;
          syncFullHealBtn();
        }

        if (isScoped && activeWeapon.id === 'smg') {
          scopeOverlayEl.classList.add('kill-flash');
          if (scopeFlashTimer !== null) window.clearTimeout(scopeFlashTimer);
          scopeFlashTimer = window.setTimeout(() => {
            scopeOverlayEl.classList.remove('kill-flash');
            scopeFlashTimer = null;
          }, 240);
        }

        if (kills === WIN_KILLS - 1) {
          showStreakBanner('FINAL KILL!', 3);
          pushKillFeed('1 KILL TO WIN!', 'headshot');
        } else if (currentStreak === 2) {
          showStreakBanner('DOUBLE KILL!', 1);
        } else if (currentStreak === 3) {
          showStreakBanner('TRIPLE KILL!', 2);
        } else if (currentStreak === 5) {
          showStreakBanner('UNSTOPPABLE!', 3);
        }

        if (kills >= WIN_KILLS) {
          endMatch('victory');
        }
      } else if (event.type === 'REMATCH') {
        resetMatchState();
        pushKillFeed('Match reset', 'default');
      } else if (event.type === 'RESPAWN') {
        updateLobbyStatus('connected', `${enemyName} respawned`);
      }
    },
    onPeerJoined: () => {
      multiplayer.sendHello(playerName);
    },
    onPlayerCountChange: (count) => {
      playerCountEl.textContent = `P: ${count}`;
    },
    onStateChange: (state, message) => {
      connLabel = state;
      updateLobbyStatus(state, message);
      if (state === 'connected') {
        connDotEl.className = 'conn-dot good';
        topRightMiniDotEl.className = 'conn-dot good';
        connTextEl.textContent = 'LIVE';
      } else if (state === 'connecting') {
        connDotEl.className = 'conn-dot warn';
        topRightMiniDotEl.className = 'conn-dot warn';
        connTextEl.textContent = 'SYNC';
      } else if (state === 'error') {
        connDotEl.className = 'conn-dot bad';
        topRightMiniDotEl.className = 'conn-dot bad';
        connTextEl.textContent = 'LOST';
      } else {
        connDotEl.className = 'conn-dot offline';
        topRightMiniDotEl.className = 'conn-dot offline';
        connTextEl.textContent = 'OFF';
      }
    },
    onRoomCodeChange: (code) => {
      if (code) {
        roomCodeTextEl.textContent = code;
        createRoomBtn.textContent = `ROOM: ${code}`;
        createRoomBtn.classList.add('has-code');
      } else {
        roomCodeTextEl.textContent = 'LOBBY';
        createRoomBtn.textContent = 'Create Room';
        createRoomBtn.classList.remove('has-code');
      }
    },
  });

  const enterEliminatedState = (): void => {
    try {
      clearRespawnTimers();
      cancelReload();
      clearShield();
      isEliminated = true;
      currentStreak = 0;
      syncFullHealBtn();
      syncScopeUI();
      try {
        sound.setLowHpHeartbeat(false);
        sound.playEliminated();
      } catch {
        // Ignore iOS AudioContext errors during death
      }
      vibrate([120, 50, 120]);
      deaths += 1;
      updateScoreUI();
      syncFireButtons();
      pushKillFeed(`${enemyName} eliminated ${playerName}`, 'danger');
      try {
        multiplayer.sendEliminated();
      } catch {
        // Never interrupt respawn if peer broadcast fails
      }

      if (kills >= WIN_KILLS || deaths >= WIN_KILLS) {
        endMatch(deaths >= WIN_KILLS ? 'defeat' : 'victory');
        return;
      }

      let remaining = RESPAWN_SECONDS;
      respawnCountdownEl.textContent = `Respawning in ${remaining}s…`;
      eliminatedOverlayEl.classList.remove('hidden');

      countdownInterval = window.setInterval(() => {
        try {
          remaining -= 1;
          if (remaining > 0) {
            respawnCountdownEl.textContent = `Respawning in ${remaining}s…`;
          }
        } catch {
          // Ignore UI tick error
        }
      }, 1000);

      respawnTimer = window.setTimeout(() => {
        try {
          clearRespawnTimers();
          hp = MAX_HP;
          ammo = activeWeapon.ammo;
          isEliminated = false;
          hasKillHealReady = false;
          syncFullHealBtn();
          eliminatedOverlayEl.classList.add('hidden');
          try {
            sound.setLowHpHeartbeat(false);
          } catch {
            // Ignore
          }
          updateHealthUI();
          updateAmmoUI();
          activateSpawnShield();
          pushKillFeed('Spawn Shield active (3s)', 'default');
          try {
            multiplayer.sendRespawn();
          } catch {
            // Ignore peer send error
          }
        } catch {
          hp = MAX_HP;
          isEliminated = false;
          eliminatedOverlayEl.classList.add('hidden');
          updateHealthUI();
        }
      }, RESPAWN_SECONDS * 1000);
    } catch {
      // Guarantee player stays in match and resets cleanly even on unexpected iOS API errors
      clearRespawnTimers();
      hp = MAX_HP;
      isEliminated = false;
      eliminatedOverlayEl.classList.add('hidden');
      updateHealthUI();
      syncFireButtons();
    }
  };

  const applyDamage = (
    damage: number,
    zone?: HitZone,
    _senderId?: string,
  ): void => {
    try {
      if (isEliminated || isShielded || matchOver) return;
      const tag = zone === 'HEAD' ? ' [HEADSHOT]' : '';
      pushKillFeed(
        `${enemyName}${tag} hit ${playerName} -${damage}`,
        zone === 'HEAD' ? 'headshot' : 'danger',
      );
      hp = Math.max(0, hp - damage);
      updateHealthUI();
      triggerDamageVignette();
      triggerCameraShake(0.05, 180);
      if (hp === 0) {
        enterEliminatedState();
      } else {
        try {
          if (zone === 'HEAD') {
            sound.playHeadshotTaken();
          } else {
            sound.playDamageTaken();
          }
          sound.setLowHpHeartbeat(hp <= 25);
        } catch {
          // Ignore iOS AudioContext errors
        }
        vibrate(zone === 'HEAD' ? [80, 30, 80] : [60, 40, 60]);
      }
    } catch {
      // Never let a damage-feedback error kick players out of a match
    }
  };

  updateHealthUI();
  updateAmmoUI();
  updateScoreUI();

  const handleGameplayFullscreenRestore = (): void => {
    if (isGameplayStarted && !isDocumentFullscreen()) {
      enterLandscapeFullscreen();
    }
  };

  const handlePlayAgain = (): void => {
    enterLandscapeFullscreen();
    resetMatchState();
    multiplayer.sendRematch();
  };

  const handleGyroRecenter = (): void => {
    if (!trackingRef) return;
    trackingRef.recenter();
    pushKillFeed('Gyro Recentered', 'default');
  };

  let fpsTapCount = 0;
  let fpsTapResetTimer: number | null = null;
  const handleFpsTap = (): void => {
    fpsTapCount += 1;
    if (fpsTapResetTimer !== null) {
      window.clearTimeout(fpsTapResetTimer);
    }
    fpsTapResetTimer = window.setTimeout(() => {
      if (fpsTapCount === 2) {
        handleGyroRecenter();
      } else if (fpsTapCount >= 3) {
        devCalibrationOpen = !devCalibrationOpen;
        diagEl.classList.toggle('hidden', !devCalibrationOpen);
      }
      fpsTapCount = 0;
      fpsTapResetTimer = null;
    }, 280);
  };

  // --- Settings & First-Time Tutorial ---
  interface UserSettings {
    sensitivity: number;
    reticleStyle: 'brackets' | 'cross' | 'dot';
    reticleSize: 'sm' | 'md' | 'lg';
    controlsSize: 'compact' | 'standard' | 'large';
    soundEnabled: boolean;
    vibrationEnabled: boolean;
    reducedVfx: boolean;
  }

  const supportsHaptics =
    typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function';
  if (!supportsHaptics) {
    settingVibeEl.disabled = true;
    settingVibeEl.closest('label')?.classList.add('hidden');
  }

  let settingsOpen = false;
  let reducedVfxEnabled = false;
  const userSettings: UserSettings = {
    sensitivity: 1.0,
    reticleStyle: 'brackets',
    reticleSize: 'md',
    controlsSize: 'standard',
    soundEnabled: true,
    vibrationEnabled: false,
    reducedVfx: false,
  };

  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<UserSettings>;
      if (typeof parsed.sensitivity === 'number') {
        userSettings.sensitivity = Math.max(0.5, Math.min(1.6, parsed.sensitivity));
      }
      if (
        parsed.reticleStyle === 'brackets' ||
        parsed.reticleStyle === 'cross' ||
        parsed.reticleStyle === 'dot'
      ) {
        userSettings.reticleStyle = parsed.reticleStyle;
      }
      if (
        parsed.reticleSize === 'sm' ||
        parsed.reticleSize === 'md' ||
        parsed.reticleSize === 'lg'
      ) {
        userSettings.reticleSize = parsed.reticleSize;
      }
      if (
        parsed.controlsSize === 'compact' ||
        parsed.controlsSize === 'standard' ||
        parsed.controlsSize === 'large'
      ) {
        userSettings.controlsSize = parsed.controlsSize;
      }
      if (typeof parsed.soundEnabled === 'boolean') {
        userSettings.soundEnabled = parsed.soundEnabled;
      }
      if (typeof parsed.vibrationEnabled === 'boolean') {
        userSettings.vibrationEnabled = parsed.vibrationEnabled;
      }
      if (typeof parsed.reducedVfx === 'boolean') {
        userSettings.reducedVfx = parsed.reducedVfx;
      }
    }
  } catch {
    // Ignore storage errors
  }

  const applySettings = (persist: boolean): void => {
    sensSliderEl.value = userSettings.sensitivity.toFixed(1);
    sensValEl.textContent = `${userSettings.sensitivity.toFixed(1)}x`;
    reticleStyleSelectEl.value = userSettings.reticleStyle;
    reticleSizeSelectEl.value = userSettings.reticleSize;
    controlsSizeSelectEl.value = userSettings.controlsSize;
    settingSoundEl.checked = userSettings.soundEnabled;
    settingVibeEl.checked = userSettings.vibrationEnabled;
    settingReducedVfxEl.checked = userSettings.reducedVfx;

    crosshairElement.classList.remove('reticle-cross', 'reticle-dot');
    if (userSettings.reticleStyle === 'cross') {
      crosshairElement.classList.add('reticle-cross');
    } else if (userSettings.reticleStyle === 'dot') {
      crosshairElement.classList.add('reticle-dot');
    }
    const reticleScale =
      userSettings.reticleSize === 'sm'
        ? '0.85'
        : userSettings.reticleSize === 'lg'
          ? '1.2'
          : '1';
    crosshairElement.style.setProperty('--reticle-user-scale', reticleScale);

    thumbControlsEl.classList.remove('controls-compact', 'controls-large');
    if (userSettings.controlsSize === 'compact') {
      thumbControlsEl.classList.add('controls-compact');
    } else if (userSettings.controlsSize === 'large') {
      thumbControlsEl.classList.add('controls-large');
    }

    trackingRef?.setBaseSensitivity(userSettings.sensitivity);
    sound.setMuted(!userSettings.soundEnabled);
    syncMuteUI();
    vibrationSettingEnabled = supportsHaptics && userSettings.vibrationEnabled;
    reducedVfxEnabled = userSettings.reducedVfx;
    document.body.classList.toggle('reduced-vfx', reducedVfxEnabled);

    if (persist) {
      try {
        window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(userSettings));
      } catch {
        // Ignore
      }
    }
  };
  applySettings(false);

  const setSettingsOpen = (open: boolean): void => {
    settingsOpen = open;
    settingsBtn.setAttribute('aria-expanded', String(open));
    settingsPanelEl.classList.toggle('hidden', !open);
    if (open) {
      clearTopRightMinimize();
      if (topRightMinimized) setTopRightMinimized(false);
      setLobbyOpen(false);
    } else {
      scheduleTopRightAutoMinimize();
    }
  };

  const handleToggleSettings = (): void => setSettingsOpen(!settingsOpen);
  const handleSensChange = (): void => {
    userSettings.sensitivity = parseFloat(sensSliderEl.value) || 1.0;
    applySettings(true);
  };
  const handleReticleStyleChange = (): void => {
    const val = reticleStyleSelectEl.value;
    if (val === 'brackets' || val === 'cross' || val === 'dot') {
      userSettings.reticleStyle = val;
      applySettings(true);
    }
  };
  const handleReticleSizeChange = (): void => {
    const val = reticleSizeSelectEl.value;
    if (val === 'sm' || val === 'md' || val === 'lg') {
      userSettings.reticleSize = val;
      applySettings(true);
    }
  };
  const handleControlsSizeChange = (): void => {
    const val = controlsSizeSelectEl.value;
    if (val === 'compact' || val === 'standard' || val === 'large') {
      userSettings.controlsSize = val;
      applySettings(true);
    }
  };
  const handleSoundSettingChange = (): void => {
    userSettings.soundEnabled = settingSoundEl.checked;
    applySettings(true);
  };
  const handleVibeSettingChange = (): void => {
    userSettings.vibrationEnabled = settingVibeEl.checked;
    applySettings(true);
  };
  const handleReducedVfxChange = (): void => {
    userSettings.reducedVfx = settingReducedVfxEl.checked;
    applySettings(true);
  };

  const showTutorial = (): void => {
    tutorialOverlayEl.classList.remove('hidden');
  };
  const dismissTutorial = (): void => {
    tutorialOverlayEl.classList.add('hidden');
    try {
      window.localStorage.setItem(TUTORIAL_STORAGE_KEY, '1');
    } catch {
      // Ignore
    }
  };

  try {
    if (!window.localStorage.getItem(TUTORIAL_STORAGE_KEY)) {
      showTutorial();
    }
  } catch {
    // Ignore
  }

  // --- Clean Lobby Actions ---
  const handleCallsignChange = (): void => {
    const cleaned = callsignInput.value.trim().slice(0, 12);
    if (!cleaned) return;
    playerName = cleaned;
    try {
      window.localStorage.setItem(CALLSIGN_STORAGE_KEY, playerName);
    } catch {
      // Ignore
    }
    if (multiplayer.isInRoom) {
      multiplayer.sendHello(playerName);
    }
  };

  const setLobbyBusy = (busy: boolean): void => {
    createRoomBtn.disabled = busy;
    joinRoomBtn.disabled = busy;
  };

  const handleCreateRoom = async (): Promise<void> => {
    sound.unlock();
    void trackingRef?.requestGyroPermission();
    enterLandscapeFullscreen();
    if (multiplayer.currentRole === 'host' && multiplayer.code) {
      const activeCode = multiplayer.code;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(activeCode).catch(() => {});
        updateLobbyStatus('connected', `Copied ${activeCode}`);
        pushKillFeed(`Room ${activeCode} copied!`, 'default');
      }
      return;
    }
    setLobbyBusy(true);
    try {
      await multiplayer.createRoom();
    } catch {
      // Error surfaced via onStateChange
    } finally {
      setLobbyBusy(false);
    }
  };

  const handleJoinRoom = async (): Promise<void> => {
    sound.unlock();
    void trackingRef?.requestGyroPermission();
    enterLandscapeFullscreen();
    const rawCode = joinCodeInput.value;
    setLobbyBusy(true);
    try {
      await multiplayer.joinRoom(rawCode);
      multiplayer.sendHello(playerName);
      joinCodeInput.blur();
      setLobbyOpen(false);
    } catch {
      // Error surfaced via onStateChange
    } finally {
      setLobbyBusy(false);
    }
  };

  const handleTopRightToggleClick = (): void => {
    topRightInteracting = false;
    setTopRightMinimized(!topRightMinimized);
  };

  const handleTopRightInteractionStart = (): void => {
    topRightInteracting = true;
    clearTopRightMinimize();
  };

  const handleTopRightInteractionEnd = (): void => {
    topRightInteracting = false;
    scheduleTopRightAutoMinimize();
  };

  const handleRoomPillClick = (): void => {
    lobbyInteracting = false;
    setLobbyOpen(!lobbyOpen);
  };

  const handleLobbyCollapseClick = (): void => {
    lobbyInteracting = false;
    setLobbyOpen(false);
  };

  const handleLobbyInteractionStart = (): void => {
    lobbyInteracting = true;
    clearLobbyAutoCollapse();
  };

  const handleLobbyPointerUp = (): void => {
    const active = document.activeElement;
    if (!active || !lobbyPanelEl.contains(active)) {
      lobbyInteracting = false;
      scheduleLobbyAutoCollapse();
    }
  };

  const handleLobbyFocusOut = (evt: FocusEvent): void => {
    const nextTarget = evt.relatedTarget as Node | null;
    if (!nextTarget || !lobbyPanelEl.contains(nextTarget)) {
      lobbyInteracting = false;
      scheduleLobbyAutoCollapse();
    }
  };

  const handleJoinInput = (): void => {
    joinCodeInput.value = joinCodeInput.value
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 4);
  };

  const handleJoinKeyDown = (evt: KeyboardEvent): void => {
    if (evt.key === 'Enter') {
      evt.preventDefault();
      void handleJoinRoom();
    }
  };

  const handleReloadClick = (evt: Event): void => {
    evt.preventDefault();
    startReload();
  };

  const handleReloadKey = (evt: KeyboardEvent): void => {
    const target = evt.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
    if (evt.key === 'r' || evt.key === 'R') {
      startReload();
    }
  };

  // --- Screen Wake Lock (keeps screen awake during active matches) ---
  let wakeLockSentinel: WakeLockSentinel | null = null;
  let isMatchActive = false;

  const requestWakeLock = async (): Promise<void> => {
    try {
      if (typeof navigator !== 'undefined' && navigator.wakeLock) {
        if (wakeLockSentinel && !wakeLockSentinel.released) return;
        wakeLockSentinel = await navigator.wakeLock.request('screen');
        wakeLockSentinel.addEventListener('release', () => {
          wakeLockSentinel = null;
        });
      }
    } catch {
      wakeLockSentinel = null;
    }
  };

  const releaseWakeLock = (): void => {
    if (!wakeLockSentinel) return;
    const sentinel = wakeLockSentinel;
    wakeLockSentinel = null;
    try {
      void sentinel.release().catch(() => {});
    } catch {
      // Ignore
    }
  };

  const handleVisibilityChange = (): void => {
    if (document.visibilityState === 'visible' && isMatchActive) {
      void requestWakeLock();
    }
  };
  document.addEventListener('visibilitychange', handleVisibilityChange);

  const setStartupStatus = (message: string, isError = false): void => {
    systemStatusBannerEl.textContent = message;
    systemStatusBannerEl.classList.toggle('error', isError);
    systemStatusBannerEl.classList.remove('hidden');
  };

  const waitWithTimeout = <T,>(promise: Promise<T>, timeoutMs: number): Promise<T | null> =>
    new Promise((resolve) => {
      let settled = false;
      const timer = window.setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      }, timeoutMs);
      void promise
        .then((val) => {
          if (!settled) {
            settled = true;
            window.clearTimeout(timer);
            resolve(val);
          }
        })
        .catch(() => {
          if (!settled) {
            settled = true;
            window.clearTimeout(timer);
            resolve(null);
          }
        });
    });

  const warmupRenderer = (): Promise<void> =>
    new Promise((resolve) => {
      let frames = 0;
      let done = false;
      const timeoutId = window.setTimeout(() => {
        if (!done) {
          done = true;
          resolve();
        }
      }, 400);
      const step = (): void => {
        if (done) return;
        frames += 1;
        if (frames >= 3) {
          done = true;
          window.clearTimeout(timeoutId);
          resolve();
          return;
        }
        window.requestAnimationFrame(step);
      };
      window.requestAnimationFrame(step);
    });

  const setEmblemLoaderProgress = (progress01: number): void => {
    const clamped = Math.max(0, Math.min(1, progress01));
    emblemLoadingLineEl.style.transform = `scaleX(${clamped.toFixed(3)})`;
    emblemLoadingTrackEl.setAttribute('aria-valuenow', String(Math.round(clamped * 100)));
  };

  const runStartupSequence = async (allowNoCamera: boolean): Promise<void> => {
    if (isStarting || isGameplayStarted) return;
    isStarting = true;
    startButton.disabled = true;
    startButton.classList.add('hidden');
    systemStatusBannerEl.classList.add('hidden');
    startupRetryBtn.classList.add('hidden');
    startupContinueBtn.classList.add('hidden');
    setEmblemLoaderProgress(0.15);
    emblemLoadingTrackEl.classList.remove('hidden');

    try {
      // 1) Engine/audio + camera & gyro permission request inside user gesture
      sound.unlock();
      enterLandscapeFullscreen();
      void requestWakeLock();

      const startRes = trackingRef
        ? await trackingRef.start()
        : { gyroOk: false, cameraOk: false, cameraError: 'Tracking unavailable' };

      if (!startRes.cameraOk && !allowNoCamera) {
        emblemLoadingTrackEl.classList.add('hidden');
        setStartupStatus(
          startRes.cameraError || 'Camera unavailable • Tap RETRY or PLAY WITHOUT CAM',
          true,
        );
        startupRetryBtn.classList.remove('hidden');
        startupContinueBtn.classList.remove('hidden');
        isStarting = false;
        startButton.disabled = false;
        return;
      }

      // 2) Advance thin gold line from actual asset decode + PoseLandmarker init readiness
      setEmblemLoaderProgress(0.35);
      await waitWithTimeout(Promise.all(assetDecodePromises), 2500);
      setEmblemLoaderProgress(0.6);

      await waitWithTimeout(detector.init(), 8000);
      setEmblemLoaderProgress(0.88);

      // 3) Brief render settle / warm-up (timeout-guarded)
      await warmupRenderer();
      setEmblemLoaderProgress(1);

      emblemLoadingScreenEl.classList.add('hidden');
      startButton.disabled = false;
      thumbControlsEl.classList.remove('hidden');
      shootButton.classList.remove('hidden');
      isMatchActive = true;
      isGameplayStarted = true;
      trackingRef?.setBaseSensitivity(userSettings.sensitivity);

      if (detector.lastError) {
        pushKillFeed(`Pose fallback: ${detector.lastError}`, 'default');
      }

      // Keep upper-right controls briefly visible, then auto-minimize after ~2s of gameplay
      setTopRightMinimized(false);
      scheduleTopRightAutoMinimize();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Startup failed';
      emblemLoadingTrackEl.classList.add('hidden');
      setStartupStatus(`Startup error: ${msg}`, true);
      startupRetryBtn.classList.remove('hidden');
      startupContinueBtn.classList.remove('hidden');
    } finally {
      isStarting = false;
      startButton.disabled = false;
    }
  };

  const handleStartButtonTap = (): void => {
    void runStartupSequence(false);
  };

  const handleRetryStartTap = (): void => {
    void runStartupSequence(false);
  };

  const handleContinueNoCamTap = (): void => {
    void runStartupSequence(true);
  };

  const handleCapacitorCameraGranted = (): void => {
    if (!isGameplayStarted && !isStarting && !startupRetryBtn.classList.contains('hidden')) {
      void runStartupSequence(false);
    }
  };

  document.addEventListener('pointerdown', handleGameplayFullscreenRestore, { passive: true });
  window.addEventListener('capacitorCameraGranted', handleCapacitorCameraGranted);
  startButton.addEventListener('click', handleStartButtonTap);
  startupRetryBtn.addEventListener('click', handleRetryStartTap);
  startupContinueBtn.addEventListener('click', handleContinueNoCamTap);
  topRightToggleBtn.addEventListener('click', handleTopRightToggleClick);
  topRightHudEl.addEventListener('pointerdown', handleTopRightInteractionStart);
  topRightHudEl.addEventListener('focusin', handleTopRightInteractionStart);
  topRightHudEl.addEventListener('pointerup', handleTopRightInteractionEnd);
  topRightHudEl.addEventListener('pointercancel', handleTopRightInteractionEnd);
  topRightHudEl.addEventListener('focusout', handleTopRightInteractionEnd);
  lobbyCollapseBtn.addEventListener('click', handleLobbyCollapseClick);
  lobbyPanelEl.addEventListener('pointerdown', handleLobbyInteractionStart);
  lobbyPanelEl.addEventListener('focusin', handleLobbyInteractionStart);
  lobbyPanelEl.addEventListener('input', handleLobbyInteractionStart);
  lobbyPanelEl.addEventListener('keydown', handleLobbyInteractionStart);
  lobbyPanelEl.addEventListener('pointerup', handleLobbyPointerUp);
  lobbyPanelEl.addEventListener('pointercancel', handleLobbyPointerUp);
  lobbyPanelEl.addEventListener('focusout', handleLobbyFocusOut);
  recenterBtn.addEventListener('click', handleGyroRecenter);
  fpsCounterEl.addEventListener('click', handleFpsTap);
  muteBtn.addEventListener('click', toggleMute);
  settingsBtn.addEventListener('click', handleToggleSettings);
  helpBtn.addEventListener('click', showTutorial);
  dismissTutorialBtn.addEventListener('click', dismissTutorial);
  sensSliderEl.addEventListener('input', handleSensChange);
  reticleStyleSelectEl.addEventListener('change', handleReticleStyleChange);
  reticleSizeSelectEl.addEventListener('change', handleReticleSizeChange);
  controlsSizeSelectEl.addEventListener('change', handleControlsSizeChange);
  settingSoundEl.addEventListener('change', handleSoundSettingChange);
  settingVibeEl.addEventListener('change', handleVibeSettingChange);
  settingReducedVfxEl.addEventListener('change', handleReducedVfxChange);
  roomCodeBadge.addEventListener('click', handleRoomPillClick);
  callsignInput.addEventListener('change', handleCallsignChange);
  playAgainBtn.addEventListener('click', handlePlayAgain);
  createRoomBtn.addEventListener('click', () => void handleCreateRoom());
  joinRoomBtn.addEventListener('click', () => void handleJoinRoom());
  joinCodeInput.addEventListener('input', handleJoinInput);
  joinCodeInput.addEventListener('keydown', handleJoinKeyDown);
  scopeBtn.addEventListener('pointerdown', handleScopeTap);
  reloadButton.addEventListener('pointerdown', handleReloadClick);
  fullHealBtn.addEventListener('pointerdown', handleFullHealTap);
  window.addEventListener('keydown', handleReloadKey);

  // --- Pure GPU 2.5D Weapon & Tracking System (zero WebGL overhead) ---
  let handleFireTrigger: () => void = () => {};
  const weapon = createWeaponSystem({
    crosshairElement,
    shootButton,
    weaponOverlay: weaponOverlayEl,
    weaponImg: weaponImgEl,
    muzzleFlashEl,
    tracerLineEl,
    hitRingEl,
    getLookDelta: () => (trackingRef ? trackingRef.getLookDelta() : { yaw: 0, pitch: 0 }),
    getPitchDegrees: () => (trackingRef ? trackingRef.getPitchDegrees() : 0),
    onFireTrigger: () => {
      handleFireTrigger();
    },
  });
  weaponRef = weapon;
  applyWeapon(2);

  const tracking = await initTracking({
    videoElement,
    startButton,
    shootButton,
    statusElement: systemStatusBannerEl,
    deferStart: true,
    onTrackingStatus: (badge, active) => {
      trackingBadgeEl.textContent = badge;
      trackingBadgeEl.classList.toggle('ok', active);
    },
    onModeChanged: (mode) => {
      const playing = mode === 'lite';
      if (!playing) {
        isMatchActive = false;
        thumbControlsEl.classList.add('hidden');
        releaseWakeLock();
        detector.clear();
        barrierGate.clear();
      }
    },
  });
  trackingRef = tracking;

  const consumeAmmoAndAutoReload = (): void => {
    ammo -= 1;
    updateAmmoUI();
    if (ammo <= 0) {
      startReload();
    }
  };

  // --- INSTANT 0ms INLINE HITSCAN FIRING ---
  handleFireTrigger = (): void => {
    if (isEliminated || isReloading || matchOver) return;
    if (ammo <= 0) {
      startReload();
      return;
    }

    const centerDepthMeters = tracking.getCenterDepthMeters();
    const barrierBlocked = barrierGate.isBlocked();
    const isCloseWallBlock =
      centerDepthMeters !== null && centerDepthMeters < CLOSE_WALL_BLOCK_METERS;
    const isObstacleBlocked =
      isCloseWallBlock ||
      barrierBlocked ||
      (centerDepthMeters !== null && centerDepthMeters < NO_PERSON_WALL_BLOCK_METERS);

    const crosshairX = (window.innerWidth || 1) * 0.5;
    const crosshairY = (window.innerHeight || 1) * 0.5;
    const zoomFactor = isScoped && Boolean(activeWeapon.supportsScope) ? ADS_ZOOM_SCALE : 1;
    const inlineResult =
      tracking.mode === 'lite'
        ? detector.checkInlineShot(
            tracking.getYawDegrees(),
            tracking.getPitchDegrees(),
            crosshairX,
            crosshairY,
            barrierBlocked || isCloseWallBlock,
            zoomFactor,
          )
        : null;

    const isPersonHit =
      Boolean(inlineResult?.hit) && !isCloseWallBlock && !barrierBlocked;

    const fired = weapon.fire();
    if (!fired) return;

    const isLowAmmo = ammo <= Math.max(1, Math.ceil(activeWeapon.ammo * 0.25));
    recoil.fire(activeWeapon.recoilKick, isScoped && Boolean(activeWeapon.supportsScope));
    devFiredCount += 1;
    vibrate([15]);
    sound.playWeaponShot(activeWeapon.name, activeWeapon.pitchMultiplier, isLowAmmo);
    triggerCameraShake(activeWeapon.shakeIntensity, 80);
    if (activeWeapon.id === 'smg') {
      weaponCardEl.classList.add('heat-pulse');
      if (heatPulseTimer !== null) window.clearTimeout(heatPulseTimer);
      heatPulseTimer = window.setTimeout(() => {
        weaponCardEl.classList.remove('heat-pulse');
        heatPulseTimer = null;
      }, 90);
    }
    consumeAmmoAndAutoReload();

    // Same-frame synchronous resolution: zero delay between muzzle flash and hit/block feedback
    if (isPersonHit && inlineResult?.zone) {
      const zone = inlineResult.zone;
      devInlineHitsCount += 1;
      lastDevReason = 'hit';
      lastDevZone = zone;
      const baseDamage = computeWeaponDamage(zone);
      const damage =
        isScoped && activeWeapon.id === 'smg'
          ? Math.max(1, Math.round(baseDamage * 1.2))
          : baseDamage;
      const feedText =
        zone === 'HEAD'
          ? `${playerName} [HEADSHOT] ${enemyName}`
          : `${playerName} [${zone}] ${enemyName} -${damage}`;
      registerConfirmedHit(zone, damage, feedText);
      const shotId = hitSync.nextShotId(multiplayer.myId || 'local');
      if (multiplayer.sendHit(damage, zone, shotId) > 0) {
        devSentShotsCount += 1;
      }
      if (import.meta.env.DEV) {
        const stats = detector.getStats();
        console.debug('[burst-verify]', {
          detectorReady: stats.ready,
          posesDetected: stats.posesDetected,
          fired: devFiredCount,
          inlineHits: devInlineHitsCount,
          sentHits: devSentShotsCount,
          recvHits: devRecvHitsCount,
          shieldBlocked: devShieldBlockedCount,
          dedupDropped: devDedupDroppedCount,
          hpSyncSent: devHpSyncSentCount,
          hpSyncRecv: devHpSyncRecvCount,
          syncedHp: syncedEnemyHp,
        });
      }
      return;
    }

    if (import.meta.env.DEV && devInlineHitsCount === 0) {
      const stats = detector.getStats();
      console.debug('[fire-miss]', {
        detectorReady: stats.ready,
        posesDetected: stats.posesDetected,
        lastError: stats.lastError,
        ageMs: detector.getLatestDetectionAgeMs(),
        obstacleBlocked: isObstacleBlocked,
      });
    }

    if (isObstacleBlocked) {
      devBlockedCount += 1;
      lastDevReason = 'wall';
      lastDevZone = '-';
      sound.playBlocked();
      weapon.spawnHitRing('blocked');
      showHitmarker('blocked', 'BLOCKED');
      spawnFloatingDamage('BLOCKED', 'blocked');
      const reason =
        centerDepthMeters !== null
          ? `${centerDepthMeters.toFixed(1)}m`
          : barrierBlocked
            ? 'occluded'
            : 'obstacle';
      pushKillFeed(`Shot blocked (${reason})`, 'blocked');
    } else {
      lastDevReason = 'miss';
      lastDevZone = '-';
    }
  };

  // --- Unified 60fps requestAnimationFrame Loop (motion, shake, VFX, & FPS counter) ---
  const isLowEndPerf =
    typeof navigator !== 'undefined' &&
    (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
      ((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8) <= 4 ||
      (navigator.hardwareConcurrency ?? 8) <= 4);
  if (isLowEndPerf) {
    document.body.classList.add('low-end-perf');
  }
  const isAndroid12 =
    typeof navigator !== 'undefined' && /Android 12\b/i.test(navigator.userAgent);
  let rafId = 0;
  let lastFrameTime = performance.now();
  let fpsFrameCount = 0;
  let fpsLastSampleTime = lastFrameTime;
  let smoothedFps = 0;
  let lastDiagUpdateMs = lastFrameTime;
  let lastDiagText = '';
  const DIAG_THROTTLE_MS = 350;

  let recoilWasActive = false;
  let lastDisplayedFps = -1;
  let lastBarrierVisCheckMs = 0;
  const BARRIER_VIS_CHECK_INTERVAL_MS = 110;

  const frameLoop = (now: number): void => {
    if (document.hidden || !isMatchActive) {
      lastFrameTime = now;
      fpsLastSampleTime = now;
      fpsFrameCount = 0;
      rafId = window.requestAnimationFrame(frameLoop);
      return;
    }

    const rawDt = (now - lastFrameTime) / 1000;
    const dt = Math.min(rawDt, 0.05);
    lastFrameTime = now;
    const skipHeavyDomThisFrame = (isAndroid12 || isLowEndPerf) && rawDt > 0.045;

    tracking.update(dt);
    if (!isReloading && !isEliminated) {
      barrierGate.updateFromDepth(tracking.getCenterDepthMeters(), null, now);
    }
    if (tracking.mode === 'lite') {
      if (!skipHeavyDomThisFrame) {
        detector.update(
          videoElement,
          tracking.getYawDegrees(),
          tracking.getPitchDegrees(),
          now,
          isReloading || isEliminated || matchOver,
        );
      }
      if (
        !isReloading &&
        !isEliminated &&
        !matchOver &&
        now - lastBarrierVisCheckMs >= BARRIER_VIS_CHECK_INTERVAL_MS
      ) {
        lastBarrierVisCheckMs = now;
        barrierGate.updateFromVisibility(
          detector.posesDetected > 0 && (detector.getLatestDetectionAgeMs() ?? 9999) <= 250,
          detector.getLastConfidence(),
          now,
        );
      }
    }

    if (shakeRemainingMs > 0) {
      shakeWasActive = true;
      shakeRemainingMs = Math.max(0, shakeRemainingMs - dt * 1000);
      const decay = shakeDurationMs > 0 ? shakeRemainingMs / shakeDurationMs : 0;
      const amp = shakeIntensity * decay;
      const rx = (Math.random() * 2 - 1) * amp;
      const ry = (Math.random() * 2 - 1) * amp;

      weapon.setShakeOffset(rx, ry);
      if (!isLowEndPerf && !reducedVfxEnabled) {
        hudElement.style.transform = `translate3d(${(rx * 180).toFixed(2)}px, ${(ry * 180).toFixed(2)}px, 0)`;
      }
    } else if (shakeWasActive) {
      shakeWasActive = false;
      weapon.setShakeOffset(0, 0);
      hudElement.style.transform = '';
    }

    weapon.update(dt);
    recoil.update(dt);
    weaponAnim.update(dt);

    if (isReloading) {
      const progress = Math.min(
        1,
        Math.max(0, (now - reloadStartMs) / Math.max(1, reloadDurationMs)),
      );
      const pctStep = Math.floor(progress * 20);
      if (pctStep !== lastReloadPctStep) {
        lastReloadPctStep = pctStep;
        reloadRingFillEl.style.strokeDashoffset = (
          RELOAD_RING_CIRCUMFERENCE *
          (1 - progress)
        ).toFixed(1);
        reloadBtnLabelEl.textContent = `${Math.round(progress * 100)}%`;
      }
    }

    if (recoil.isActive || weaponAnim.isActive) {
      recoilWasActive = true;
      const rigY = recoil.yPx + weaponAnim.rigOffsetY;
      const rigRot = recoil.rotDeg + weaponAnim.rigRotateDeg;
      weaponRigEl.style.transform = `perspective(900px) translate3d(${recoil.xPx.toFixed(2)}px, ${rigY.toFixed(2)}px, 0) rotateY(${weaponAnim.rigRotateYDeg.toFixed(2)}deg) rotate(${rigRot.toFixed(2)}deg) scale(${recoil.scale.toFixed(4)})`;
      muzzleFlashEl.style.opacity = recoil.flashOpacity.toFixed(3);
      if (isScoped) {
        const rx = recoil.xPx * 0.38 + recoil.scopeDriftX;
        const ry = recoil.yPx * 0.42 + recoil.scopeDriftY;
        const rRot = recoil.rotDeg * 0.22;
        scopeImgEl.style.transform = `translate3d(${rx.toFixed(2)}px, ${ry.toFixed(2)}px, 0) rotate(${rRot.toFixed(2)}deg) scale(1.04)`;
      }
    } else if (recoilWasActive) {
      recoilWasActive = false;
      weaponRigEl.style.transform = 'perspective(900px) translate3d(0px, 0px, 0) rotateY(0deg) rotate(0deg) scale(1)';
      muzzleFlashEl.style.opacity = '0';
      if (isScoped) {
        scopeImgEl.style.transform = 'translate3d(0px, 0px, 0) scale(1.04)';
      }
    }

    fpsFrameCount += 1;
    const elapsed = now - fpsLastSampleTime;
    if (elapsed >= 500 && !skipHeavyDomThisFrame) {
      const rawFps = (fpsFrameCount * 1000) / elapsed;
      smoothedFps = smoothedFps === 0 ? rawFps : smoothedFps * 0.8 + rawFps * 0.2;
      const roundedFps = Math.round(smoothedFps);
      if (roundedFps !== lastDisplayedFps) {
        lastDisplayedFps = roundedFps;
        fpsCounterEl.textContent = `${roundedFps} FPS`;
      }
      fpsFrameCount = 0;
      fpsLastSampleTime = now;
    }

    if (
      devCalibrationOpen &&
      !skipHeavyDomThisFrame &&
      now - lastDiagUpdateMs >= DIAG_THROTTLE_MS
    ) {
      lastDiagUpdateMs = now;
      const stats = detector.getStats();
      const netStats = multiplayer.getNetworkStats();
      const errTag = stats.lastError ? ` | err:${stats.lastError}` : '';
      const nextDiag = `conn:${connLabel} | fps:${Math.round(smoothedFps)} | pose:${stats.ready ? stats.posesDetected : 'init'} | blk:${devBlockedCount} | fire:${devFiredCount} hit:${devInlineHitsCount}(${lastDevReason}:${lastDevZone}) | tx:${netStats.sentHits} rx:${netStats.recvHits} | syncTx:${netStats.hpSyncSent} syncRx:${netStats.hpSyncRecv} | dup:${netStats.dedupDropped} | ehp:${syncedEnemyHp}${errTag}`;
      if (nextDiag !== lastDiagText) {
        lastDiagText = nextDiag;
        diagEl.textContent = nextDiag;
      }
    }

    rafId = window.requestAnimationFrame(frameLoop);
  };
  const getDiagSummary = () => {
    const stats = detector.getStats();
    const netStats = multiplayer.getNetworkStats();
    return {
      conn: connLabel,
      fps: Math.round(smoothedFps),
      poseReady: stats.ready,
      posesDetected: stats.posesDetected,
      delegate: stats.delegate,
      blk: devBlockedCount,
      fire: devFiredCount,
      hit: devInlineHitsCount,
      reason: lastDevReason,
      zone: lastDevZone,
      tx: netStats.sentHits,
      rx: netStats.recvHits,
      syncTx: netStats.hpSyncSent,
      syncRx: netStats.hpSyncRecv,
      dup: netStats.dedupDropped,
      ehp: syncedEnemyHp,
      hp,
      hasKillHealReady,
      lastError: stats.lastError,
    };
  };
  (window as unknown as { __rwwDiag?: typeof getDiagSummary }).__rwwDiag =
    getDiagSummary;

  rafId = window.requestAnimationFrame(frameLoop);

  window.addEventListener(
    'beforeunload',
    () => {
      delete (window as unknown as { __rwwDiag?: unknown }).__rwwDiag;
      window.cancelAnimationFrame(rafId);
      clearTopRightMinimize();
      clearLobbyAutoCollapse();
      clearRespawnTimers();
      clearShield();
      cancelReload();
      if (hitmarkerTimer !== null) window.clearTimeout(hitmarkerTimer);
      if (shotFeedbackTimer !== null) window.clearTimeout(shotFeedbackTimer);
      if (streakBannerTimer !== null) window.clearTimeout(streakBannerTimer);
      if (vignetteTimer !== null) window.clearTimeout(vignetteTimer);
      if (fpsTapResetTimer !== null) window.clearTimeout(fpsTapResetTimer);
      if (heatPulseTimer !== null) window.clearTimeout(heatPulseTimer);
      if (scopeFlashTimer !== null) window.clearTimeout(scopeFlashTimer);
      for (let i = 0; i < killFeedPool.length; i++) {
        if (killFeedPool[i].timer !== null) {
          window.clearTimeout(killFeedPool[i].timer!);
          killFeedPool[i].timer = null;
        }
      }
      window.removeEventListener('keydown', handleReloadKey);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      document.removeEventListener('pointerdown', handleGameplayFullscreenRestore);
      window.removeEventListener('capacitorCameraGranted', handleCapacitorCameraGranted);
      releaseWakeLock();
      startButton.removeEventListener('click', handleStartButtonTap);
      startupRetryBtn.removeEventListener('click', handleRetryStartTap);
      startupContinueBtn.removeEventListener('click', handleContinueNoCamTap);
      topRightToggleBtn.removeEventListener('click', handleTopRightToggleClick);
      topRightHudEl.removeEventListener('pointerdown', handleTopRightInteractionStart);
      topRightHudEl.removeEventListener('focusin', handleTopRightInteractionStart);
      topRightHudEl.removeEventListener('pointerup', handleTopRightInteractionEnd);
      topRightHudEl.removeEventListener('pointercancel', handleTopRightInteractionEnd);
      topRightHudEl.removeEventListener('focusout', handleTopRightInteractionEnd);
      lobbyCollapseBtn.removeEventListener('click', handleLobbyCollapseClick);
      lobbyPanelEl.removeEventListener('pointerdown', handleLobbyInteractionStart);
      lobbyPanelEl.removeEventListener('focusin', handleLobbyInteractionStart);
      lobbyPanelEl.removeEventListener('input', handleLobbyInteractionStart);
      lobbyPanelEl.removeEventListener('keydown', handleLobbyInteractionStart);
      lobbyPanelEl.removeEventListener('pointerup', handleLobbyPointerUp);
      lobbyPanelEl.removeEventListener('pointercancel', handleLobbyPointerUp);
      lobbyPanelEl.removeEventListener('focusout', handleLobbyFocusOut);
      recenterBtn.removeEventListener('click', handleGyroRecenter);
      fpsCounterEl.removeEventListener('click', handleFpsTap);
      muteBtn.removeEventListener('click', toggleMute);
      settingsBtn.removeEventListener('click', handleToggleSettings);
      helpBtn.removeEventListener('click', showTutorial);
      dismissTutorialBtn.removeEventListener('click', dismissTutorial);
      sensSliderEl.removeEventListener('input', handleSensChange);
      reticleStyleSelectEl.removeEventListener('change', handleReticleStyleChange);
      reticleSizeSelectEl.removeEventListener('change', handleReticleSizeChange);
      controlsSizeSelectEl.removeEventListener('change', handleControlsSizeChange);
      settingSoundEl.removeEventListener('change', handleSoundSettingChange);
      settingVibeEl.removeEventListener('change', handleVibeSettingChange);
      settingReducedVfxEl.removeEventListener('change', handleReducedVfxChange);
      roomCodeBadge.removeEventListener('click', handleRoomPillClick);
      callsignInput.removeEventListener('change', handleCallsignChange);
      playAgainBtn.removeEventListener('click', handlePlayAgain);
      scopeBtn.removeEventListener('pointerdown', handleScopeTap);
      reloadButton.removeEventListener('pointerdown', handleReloadClick);
      fullHealBtn.removeEventListener('pointerdown', handleFullHealTap);
      joinCodeInput.removeEventListener('input', handleJoinInput);
      joinCodeInput.removeEventListener('keydown', handleJoinKeyDown);
      sound.dispose();
      detector.dispose();
      hitSync.clear();
      multiplayer.dispose();
      tracking.dispose();
      weapon.dispose();
    },
    { once: true },
  );
}

// Register lightweight Cache-First Service Worker for offline .onnx & .webp assets
if (
  typeof window !== 'undefined' &&
  'serviceWorker' in navigator &&
  window.isSecureContext
) {
  window.addEventListener(
    'load',
    () => {
      void navigator.serviceWorker.register('/sw.js').catch(() => {
        // Ignore SW registration failure on restricted browsers
      });
    },
    { once: true },
  );
}

void bootstrap();
