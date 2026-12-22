export type SoundName =
  | 'laser'
  | 'pistol'
  | 'smg'
  | 'shotgun'
  | 'hit'
  | 'headshot'
  | 'blocked'
  | 'reload'
  | 'damage'
  | 'eliminated'
  | 'streak';

interface WindowWithWebkitAudio extends Window {
  webkitAudioContext?: typeof AudioContext;
}

const HEARTBEAT_INTERVAL_MS = 850;
const MASTER_VOLUME = 0.85;
const MAX_GUN_VOICES = 6;

interface ActiveGunVoice {
  stop: () => void;
}

/**
 * Mobile-safe Web Audio synthesizer & optional sample player.
 * Routes all audio through a DynamicsCompressorNode limiter -> master GainNode to prevent
 * speaker clipping on phones during rapid fire.
 */
export class SoundEngine {
  private ctx: AudioContext | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private masterGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;

  private readonly sampleCache = new Map<SoundName, AudioBuffer>();
  private readonly activeGunVoices: ActiveGunVoice[] = [];
  private weaponSoundsPreloaded = false;
  private muted = false;
  private disposed = false;

  private heartbeatRequested = false;
  private heartbeatTimer: number | null = null;
  private heartbeatDuckUntilMs = 0;
  private unlockBound = false;

  private readonly handleFirstGesture = (): void => {
    this.unlock();
    if (this.ctx && this.ctx.state === 'running') {
      this.detachUnlockListeners();
    }
  };

  constructor() {
    if (typeof window !== 'undefined') {
      this.attachUnlockListeners();
    }
  }

  get isMuted(): boolean {
    return this.muted;
  }

  unlock(): void {
    if (this.disposed) return;

    if (!this.ctx) {
      const win = window as WindowWithWebkitAudio;
      const AudioCtor = window.AudioContext ?? win.webkitAudioContext;
      if (!AudioCtor) return;

      try {
        const ctx = new AudioCtor();
        const compressor = ctx.createDynamicsCompressor();
        compressor.threshold.value = -3;
        compressor.knee.value = 6;
        compressor.ratio.value = 12;
        compressor.attack.value = 0.001;
        compressor.release.value = 0.06;

        const masterGain = ctx.createGain();
        masterGain.gain.value = this.muted ? 0 : MASTER_VOLUME;

        compressor.connect(masterGain);
        masterGain.connect(ctx.destination);

        // Reusable 0.25s white-noise buffer for transients & vents (zero per-shot alloc)
        const sampleCount = Math.floor(ctx.sampleRate * 0.25);
        const noiseBuffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
        const data = noiseBuffer.getChannelData(0);
        for (let i = 0; i < sampleCount; i++) {
          data[i] = Math.random() * 2 - 1;
        }

        this.ctx = ctx;
        this.compressor = compressor;
        this.masterGain = masterGain;
        this.noiseBuffer = noiseBuffer;
      } catch {
        return;
      }
    }

    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }

    if (!this.weaponSoundsPreloaded) {
      void this.preloadWeaponSounds();
    }
  }

  /**
   * Preloads pistol, smg, and shotgun MP3s into AudioBuffers once on first user gesture.
   */
  async preloadWeaponSounds(): Promise<void> {
    if (this.disposed || this.weaponSoundsPreloaded) return;
    this.weaponSoundsPreloaded = true;

    await Promise.all([
      this.loadSample('pistol', '/sounds/pistol.mp3'),
      this.loadSample('smg', '/sounds/smg.mp3'),
      this.loadSample('shotgun', '/sounds/shotgun.mp3').then((ok) =>
        ok ? true : this.loadSample('shotgun', '/sounds/shortgun.mp3'),
      ),
    ]);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;

    if (this.ctx && this.masterGain) {
      this.masterGain.gain.setTargetAtTime(
        muted ? 0 : MASTER_VOLUME,
        this.ctx.currentTime,
        0.015,
      );
    }

    if (muted) {
      this.stopHeartbeatInterval();
    } else {
      this.unlock();
      if (this.heartbeatRequested) {
        this.startHeartbeatInterval();
      }
    }
  }

  toggleMute(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  /**
   * Optional custom sample override. Fetches & decodes .mp3/.wav from public/sounds/,
   * caching into an AudioBuffer. Automatically falls back to synth if missing.
   */
  async loadSample(name: SoundName, url: string): Promise<boolean> {
    if (this.disposed) return false;
    if (!this.ctx) this.unlock();
    if (!this.ctx) return false;

    try {
      const response = await fetch(url);
      if (!response.ok) return false;
      const arrayBuffer = await response.arrayBuffer();
      const audioBuffer = await this.ctx.decodeAudioData(arrayBuffer);
      if (this.disposed) return false;
      this.sampleCache.set(name, audioBuffer);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Plays the custom MP3 for pistol, smg, or shotgun (3rd weapon).
   * Falls back to synthesized plasma shot if the sample hasn't finished decoding.
   */
  playWeaponShot(weaponId: string, pitchMultiplier = 1.0, lowAmmo = false): void {
    const bus = this.getOutputBus();
    if (!bus) return;

    if (lowAmmo) {
      // Crisp 3ms mechanical low-ammo warning tick
      this.playFilteredNoise(bus.ctx, bus.input, bus.ctx.currentTime, 0.018, 'highpass', 2800, 2.2, 0.22);
    }

    const normalized = weaponId.toLowerCase();
    const soundKey: SoundName = normalized.includes('pistol')
      ? 'pistol'
      : normalized.includes('smg')
        ? 'smg'
        : 'shotgun';

    // Lower gain (0.5) + exact 1.0 playbackRate prevents speaker clipping and keeps the crack sharp
    if (this.tryPlaySample(soundKey, 1.0, 0.5, true)) return;

    this.playLaser(pitchMultiplier);
  }

  /** Punchy plasma shot: 850→140Hz sweep + 150→55Hz thump + bandpass noise (±5% pitch) */
  playLaser(pitchMultiplier = 1.0): void {
    const bus = this.getOutputBus();
    if (!bus) return;
    const { ctx, input } = bus;

    const jitter = this.pitchJitter() * pitchMultiplier;
    if (this.tryPlaySample('laser', jitter, 0.85, true)) return;

    const now = ctx.currentTime;

    // Layer 1: High plasma downward sweep (850Hz -> 140Hz, 110ms)
    const sweep = ctx.createOscillator();
    const sweepGain = ctx.createGain();
    sweep.type = 'sawtooth';
    sweep.frequency.setValueAtTime(850 * jitter, now);
    sweep.frequency.exponentialRampToValueAtTime(140 * jitter, now + 0.11);
    sweepGain.gain.setValueAtTime(0.22, now);
    sweepGain.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
    sweep.connect(sweepGain);
    sweepGain.connect(input);
    this.registerGunVoice(sweep, [sweepGain]);
    sweep.start(now);
    sweep.stop(now + 0.115);

    // Layer 2: Short low-end punch/thump (150Hz -> 55Hz, 70ms)
    const thump = ctx.createOscillator();
    const thumpGain = ctx.createGain();
    thump.type = 'sine';
    thump.frequency.setValueAtTime(150 * jitter, now);
    thump.frequency.exponentialRampToValueAtTime(55 * jitter, now + 0.07);
    thumpGain.gain.setValueAtTime(0.32, now);
    thumpGain.gain.exponentialRampToValueAtTime(0.001, now + 0.072);
    thump.connect(thumpGain);
    thumpGain.connect(input);
    this.registerGunVoice(thump, [thumpGain]);
    thump.start(now);
    thump.stop(now + 0.078);

    // Layer 3: Tight bandpass noise transient (30ms)
    this.playFilteredNoise(ctx, input, now, 0.032, 'bandpass', 2200 * jitter, 2.2, 0.18);
  }

  /** Crisp shooter hitmarker tick: 35ms high-passed click + 1800Hz ping (±5% pitch) */
  playHit(): void {
    const bus = this.getOutputBus();
    if (!bus) return;
    const { ctx, input } = bus;

    const jitter = this.pitchJitter();
    if (this.tryPlaySample('hit', jitter, 0.9)) return;

    const now = ctx.currentTime;

    // 35ms high-passed click
    this.playFilteredNoise(ctx, input, now, 0.035, 'highpass', 2800 * jitter, 1.4, 0.28);

    // Crisp 1800Hz ping
    const ping = ctx.createOscillator();
    const pingGain = ctx.createGain();
    ping.type = 'triangle';
    ping.frequency.setValueAtTime(1800 * jitter, now);
    pingGain.gain.setValueAtTime(0.24, now);
    pingGain.gain.exponentialRampToValueAtTime(0.001, now + 0.06);
    ping.connect(pingGain);
    pingGain.connect(input);
    this.autoDisconnect(ping, [pingGain]);
    ping.start(now);
    ping.stop(now + 0.065);
  }

  /** Bright metallic headshot ding: playHit() + harmonic chime 1320Hz & 2640Hz (240ms) */
  playHeadshot(): void {
    const bus = this.getOutputBus();
    if (!bus) return;
    const { ctx, input } = bus;

    if (this.tryPlaySample('headshot', this.pitchJitter(), 0.95)) return;

    this.playHit();

    const now = ctx.currentTime;
    const duration = 0.24;

    const chime1 = ctx.createOscillator();
    const chime2 = ctx.createOscillator();
    const gain1 = ctx.createGain();
    const gain2 = ctx.createGain();

    chime1.type = 'sine';
    chime1.frequency.setValueAtTime(1320, now);
    gain1.gain.setValueAtTime(0.22, now);
    gain1.gain.exponentialRampToValueAtTime(0.001, now + duration);

    chime2.type = 'sine';
    chime2.frequency.setValueAtTime(2640, now);
    gain2.gain.setValueAtTime(0.14, now);
    gain2.gain.exponentialRampToValueAtTime(0.001, now + duration * 0.85);

    chime1.connect(gain1);
    chime2.connect(gain2);
    gain1.connect(input);
    gain2.connect(input);
    this.autoDisconnect(chime1, [gain1]);
    this.autoDisconnect(chime2, [gain2]);

    chime1.start(now);
    chime2.start(now);
    chime1.stop(now + duration + 0.01);
    chime2.stop(now + duration + 0.01);
  }

  /** Low metallic ricochet thud: 240→85Hz + brief resonant ring (110ms) */
  playBlocked(): void {
    const bus = this.getOutputBus();
    if (!bus) return;
    const { ctx, input } = bus;

    const jitter = this.pitchJitter();
    if (this.tryPlaySample('blocked', jitter, 0.9)) return;

    const now = ctx.currentTime;

    const thud = ctx.createOscillator();
    const thudGain = ctx.createGain();
    thud.type = 'triangle';
    thud.frequency.setValueAtTime(240 * jitter, now);
    thud.frequency.exponentialRampToValueAtTime(85 * jitter, now + 0.11);
    thudGain.gain.setValueAtTime(0.3, now);
    thudGain.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
    thud.connect(thudGain);
    thudGain.connect(input);
    this.autoDisconnect(thud, [thudGain]);
    thud.start(now);
    thud.stop(now + 0.115);

    // Metallic ring transient
    this.playFilteredNoise(ctx, input, now, 0.095, 'bandpass', 1200 * jitter, 8, 0.2);
  }

  /** Two-part 1.2s reload: click/vent -> rising charge (220→660Hz) -> lock-in click */
  playReload(): void {
    const bus = this.getOutputBus();
    if (!bus) return;
    const { ctx, input } = bus;

    if (this.tryPlaySample('reload', 1.0, 0.9)) return;

    const now = ctx.currentTime;

    // Part 1: Initial mechanical eject click + hiss vent
    this.playFilteredNoise(ctx, input, now, 0.08, 'bandpass', 1600, 1.8, 0.18);
    const click1 = ctx.createOscillator();
    const click1Gain = ctx.createGain();
    click1.type = 'square';
    click1.frequency.setValueAtTime(520, now);
    click1.frequency.exponentialRampToValueAtTime(180, now + 0.035);
    click1Gain.gain.setValueAtTime(0.14, now);
    click1Gain.gain.exponentialRampToValueAtTime(0.001, now + 0.038);
    click1.connect(click1Gain);
    click1Gain.connect(input);
    this.autoDisconnect(click1, [click1Gain]);
    click1.start(now);
    click1.stop(now + 0.04);

    // Part 2: Rising plasma energy charge (220Hz -> 660Hz)
    const charge = ctx.createOscillator();
    const chargeGain = ctx.createGain();
    charge.type = 'triangle';
    charge.frequency.setValueAtTime(220, now + 0.12);
    charge.frequency.exponentialRampToValueAtTime(660, now + 1.06);
    chargeGain.gain.setValueAtTime(0.001, now + 0.12);
    chargeGain.gain.linearRampToValueAtTime(0.13, now + 0.35);
    chargeGain.gain.exponentialRampToValueAtTime(0.001, now + 1.08);
    charge.connect(chargeGain);
    chargeGain.connect(input);
    this.autoDisconnect(charge, [chargeGain]);
    charge.start(now + 0.12);
    charge.stop(now + 1.1);

    // Part 3: Final crisp lock-in click at ~1.12s
    const lockAt = now + 1.11;
    this.playFilteredNoise(ctx, input, lockAt, 0.028, 'highpass', 2400, 2.0, 0.22);
    const click2 = ctx.createOscillator();
    const click2Gain = ctx.createGain();
    click2.type = 'triangle';
    click2.frequency.setValueAtTime(980, lockAt);
    click2.frequency.exponentialRampToValueAtTime(480, lockAt + 0.04);
    click2Gain.gain.setValueAtTime(0.22, lockAt);
    click2Gain.gain.exponentialRampToValueAtTime(0.001, lockAt + 0.045);
    click2.connect(click2Gain);
    click2Gain.connect(input);
    this.autoDisconnect(click2, [click2Gain]);
    click2.start(lockAt);
    click2.stop(lockAt + 0.05);
  }

  /** Distinct rising shield-recharge chime when #fullHealBtn restores HP */
  playHeal(): void {
    const bus = this.getOutputBus();
    if (!bus) return;
    const { ctx, input } = bus;
    const now = ctx.currentTime;

    const notes = [440, 660, 880];
    for (let i = 0; i < notes.length; i++) {
      const start = now + i * 0.055;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(notes[i], start);
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.linearRampToValueAtTime(0.18, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.18);
      osc.connect(gain);
      gain.connect(input);
      this.autoDisconnect(osc, [gain]);
      osc.start(start);
      osc.stop(start + 0.2);
    }
  }

  /** Deeper impact thump + metallic crack when hit in the HEAD */
  playHeadshotTaken(): void {
    this.playDamageTaken();
    const bus = this.getOutputBus();
    if (!bus) return;
    const { ctx, input } = bus;
    const now = ctx.currentTime;
    this.playFilteredNoise(ctx, input, now, 0.055, 'bandpass', 1900, 3.0, 0.28);
  }

  /** Heavy muffled low-frequency impact (110→40Hz, 140ms) when taking damage */
  playDamageTaken(): void {
    const bus = this.getOutputBus();
    if (!bus) return;
    const { ctx, input } = bus;

    const jitter = this.pitchJitter();
    if (this.tryPlaySample('damage', jitter, 0.95)) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(110 * jitter, now);
    osc.frequency.exponentialRampToValueAtTime(40 * jitter, now + 0.14);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(280, now);

    gain.gain.setValueAtTime(0.4, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.145);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(input);
    this.autoDisconnect(osc, [filter, gain]);

    osc.start(now);
    osc.stop(now + 0.15);
  }

  /** Dramatic downward power-down sweep (420→65Hz, 400ms) */
  playEliminated(): void {
    this.duckHeartbeat(450);
    const bus = this.getOutputBus();
    if (!bus) return;
    const { ctx, input } = bus;

    if (this.tryPlaySample('eliminated', 1.0, 0.95)) return;

    const now = ctx.currentTime;
    const duration = 0.4;

    const osc = ctx.createOscillator();
    const sub = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(420, now);
    osc.frequency.exponentialRampToValueAtTime(65, now + duration);

    sub.type = 'sine';
    sub.frequency.setValueAtTime(210, now);
    sub.frequency.exponentialRampToValueAtTime(48, now + duration);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1800, now);
    filter.frequency.exponentialRampToValueAtTime(220, now + duration);

    gain.gain.setValueAtTime(0.28, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + duration);

    osc.connect(filter);
    sub.connect(filter);
    filter.connect(gain);
    gain.connect(input);
    this.autoDisconnect(osc, [filter, gain]);
    this.autoDisconnect(sub, []);

    osc.start(now);
    sub.start(now);
    osc.stop(now + duration + 0.01);
    sub.stop(now + duration + 0.01);
  }

  /** Rising sci-fi chord chime for Double (1), Triple (2), and Unstoppable (3) streaks */
  playStreak(tier: 1 | 2 | 3): void {
    this.duckHeartbeat(420);
    const bus = this.getOutputBus();
    if (!bus) return;
    const { ctx, input } = bus;

    if (this.tryPlaySample('streak', 1 + (tier - 1) * 0.06, 0.95)) return;

    const now = ctx.currentTime;
    const chordSets: Readonly<Record<1 | 2 | 3, readonly number[]>> = {
      1: [523.25, 659.25], // C5 -> E5 (Double Kill)
      2: [523.25, 659.25, 783.99], // C5 -> E5 -> G5 (Triple Kill)
      3: [523.25, 659.25, 783.99, 1046.5], // C5 -> E5 -> G5 -> C6 (Unstoppable!)
    };
    const notes = chordSets[tier];
    const spacing = 0.075;
    const tail = 0.34;

    for (let i = 0; i < notes.length; i++) {
      const start = now + i * spacing;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = i === notes.length - 1 ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(notes[i], start);
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.linearRampToValueAtTime(0.22, start + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.001, start + tail);
      osc.connect(gain);
      gain.connect(input);
      this.autoDisconnect(osc, [gain]);
      osc.start(start);
      osc.stop(start + tail + 0.01);
    }
  }

  /** Subtle 65Hz double-thump heartbeat loop every 850ms while HP <= 25 && > 0 */
  setLowHpHeartbeat(active: boolean): void {
    this.heartbeatRequested = active;
    if (!active || this.muted || this.disposed) {
      this.stopHeartbeatInterval();
      return;
    }
    this.startHeartbeatInterval();
  }

  dispose(): void {
    this.disposed = true;
    this.heartbeatRequested = false;
    this.weaponSoundsPreloaded = false;
    this.stopHeartbeatInterval();
    this.detachUnlockListeners();
    this.sampleCache.clear();
    while (this.activeGunVoices.length > 0) {
      this.activeGunVoices.shift()?.stop();
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
      this.compressor = null;
      this.masterGain = null;
      this.noiseBuffer = null;
    }
  }

  private startHeartbeatInterval(): void {
    if (this.heartbeatTimer !== null) return;
    this.playHeartbeatPulse();
    this.heartbeatTimer = window.setInterval(() => {
      this.playHeartbeatPulse();
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeatInterval(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private playHeartbeatPulse(): void {
    const bus = this.getOutputBus();
    if (!bus) return;
    const { ctx, input } = bus;
    const now = ctx.currentTime;

    const triggerBeat = (offset: number, peak: number): void => {
      const t = now + offset;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(65, t);
      osc.frequency.exponentialRampToValueAtTime(42, t + 0.11);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(peak, t + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
      osc.connect(gain);
      gain.connect(input);
      this.autoDisconnect(osc, [gain]);
      osc.start(t);
      osc.stop(t + 0.13);
    };

    const duckScale = performance.now() < this.heartbeatDuckUntilMs ? 0.2 : 1;

    // Lub-dub double thump
    triggerBeat(0, 0.22 * duckScale);
    triggerBeat(0.19, 0.15 * duckScale);
  }

  private duckHeartbeat(durationMs: number): void {
    const until = performance.now() + durationMs;
    if (until > this.heartbeatDuckUntilMs) {
      this.heartbeatDuckUntilMs = until;
    }
  }

  private playFilteredNoise(
    ctx: AudioContext,
    destination: AudioNode,
    startTime: number,
    duration: number,
    filterType: BiquadFilterType,
    frequency: number,
    q: number,
    peakGain: number,
  ): void {
    if (!this.noiseBuffer) return;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const filter = ctx.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.setValueAtTime(frequency, startTime);
    filter.Q.setValueAtTime(q, startTime);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(peakGain, startTime);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + duration);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(destination);
    this.autoDisconnect(src, [filter, gain]);

    src.start(startTime);
    src.stop(startTime + duration + 0.005);
  }

  private tryPlaySample(
    name: SoundName,
    playbackRate: number,
    gainLevel: number,
    capGunVoice = false,
  ): boolean {
    const buffer = this.sampleCache.get(name);
    if (!buffer || !this.ctx || !this.compressor) return false;

    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = playbackRate;

    const highpass = this.ctx.createBiquadFilter();
    highpass.type = 'highpass';
    highpass.frequency.value = 120;

    const gain = this.ctx.createGain();
    gain.gain.value = gainLevel;

    src.connect(highpass);
    highpass.connect(gain);
    gain.connect(this.compressor);
    if (capGunVoice) {
      this.registerGunVoice(src, [highpass, gain]);
    } else {
      this.autoDisconnect(src, [highpass, gain]);
    }
    src.start();
    return true;
  }

  private registerGunVoice(source: AudioScheduledSourceNode, extraNodes: AudioNode[]): void {
    while (this.activeGunVoices.length >= MAX_GUN_VOICES) {
      this.activeGunVoices.shift()?.stop();
    }

    const voice: ActiveGunVoice = {
      stop: (): void => {
        try {
          source.stop();
        } catch {
          // Ignore if already stopped
        }
        try {
          source.disconnect();
        } catch {
          // Ignore
        }
        for (let i = 0; i < extraNodes.length; i++) {
          try {
            extraNodes[i].disconnect();
          } catch {
            // Ignore
          }
        }
      },
    };
    this.activeGunVoices.push(voice);

    source.onended = (): void => {
      source.onended = null;
      const idx = this.activeGunVoices.indexOf(voice);
      if (idx !== -1) {
        this.activeGunVoices.splice(idx, 1);
      }
      try {
        source.disconnect();
      } catch {
        // Ignore
      }
      for (let i = 0; i < extraNodes.length; i++) {
        try {
          extraNodes[i].disconnect();
        } catch {
          // Ignore
        }
      }
    };
  }

  private autoDisconnect(source: AudioScheduledSourceNode, extraNodes: AudioNode[]): void {
    source.onended = (): void => {
      source.onended = null;
      try {
        source.disconnect();
      } catch {
        // Ignore
      }
      for (let i = 0; i < extraNodes.length; i++) {
        try {
          extraNodes[i].disconnect();
        } catch {
          // Ignore
        }
      }
    };
  }

  private pitchJitter(): number {
    // ±5% pitch variation
    return 0.95 + Math.random() * 0.1;
  }

  private getOutputBus(): { ctx: AudioContext; input: AudioNode } | null {
    if (this.disposed || this.muted) return null;
    this.unlock();
    if (!this.ctx || !this.compressor || this.ctx.state !== 'running') {
      return null;
    }
    return { ctx: this.ctx, input: this.compressor };
  }

  private attachUnlockListeners(): void {
    if (this.unlockBound) return;
    this.unlockBound = true;
    window.addEventListener('pointerdown', this.handleFirstGesture, {
      capture: true,
      passive: true,
    });
    window.addEventListener('touchstart', this.handleFirstGesture, {
      capture: true,
      passive: true,
    });
  }

  private detachUnlockListeners(): void {
    if (!this.unlockBound) return;
    this.unlockBound = false;
    window.removeEventListener('pointerdown', this.handleFirstGesture, true);
    window.removeEventListener('touchstart', this.handleFirstGesture, true);
  }
}
