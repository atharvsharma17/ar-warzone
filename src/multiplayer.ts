import { Peer, type DataConnection } from 'peerjs';

export type HitZone = 'HEAD' | 'TORSO' | 'LIMBS';
export type ConnectionRole = 'idle' | 'host' | 'client';
export type MultiplayerState = 'idle' | 'connecting' | 'connected' | 'error';
export type MatchMode = 'sandbox' | 'first-to-10' | 'timed';

export interface NetHitEvent {
  type: 'HIT';
  shotId: string;
  damage: number;
  zone?: HitZone;
  senderId?: string;
  senderTeam?: ConnectionRole;
  ts: number;
}

export interface NetHpSyncEvent {
  type: 'HP_SYNC';
  targetId: string;
  hp: number;
  lastShotId: string;
  eliminated: boolean;
  killerId?: string;
  ts: number;
}

const SEEN_SHOT_TTL_MS = 2500;
const MAX_SEEN_SHOTS = 160;

/**
 * Authoritative shot-ID generator, TTL deduplication, and HP-sync packet builder.
 */
export class HitSyncManager {
  private readonly seenShots = new Map<string, number>();
  private seq = 0;

  nextShotId(senderId: string): string {
    this.seq += 1;
    return `${senderId || 'p'}-${this.seq}-${Date.now()}`;
  }

  shouldAcceptShot(shotId: string, nowMs = Date.now()): boolean {
    if (!shotId) return true;

    for (const [id, expiresAt] of this.seenShots) {
      if (expiresAt <= nowMs) {
        this.seenShots.delete(id);
      } else {
        break;
      }
    }

    if (this.seenShots.has(shotId)) {
      return false;
    }

    while (this.seenShots.size >= MAX_SEEN_SHOTS) {
      const oldestKey = this.seenShots.keys().next().value;
      if (oldestKey === undefined) break;
      this.seenShots.delete(oldestKey);
    }

    this.seenShots.set(shotId, nowMs + SEEN_SHOT_TTL_MS);
    return true;
  }

  createHpSync(
    targetId: string,
    hp: number,
    lastShotId: string,
    eliminated: boolean,
    killerId?: string,
    ts = Date.now(),
  ): NetHpSyncEvent {
    return {
      type: 'HP_SYNC',
      targetId,
      hp: Math.max(0, Math.round(hp)),
      lastShotId,
      eliminated,
      ...(killerId ? { killerId } : {}),
      ts,
    };
  }

  clear(): void {
    this.seenShots.clear();
  }
}

export type GameEvent =
  | {
      type: 'HIT';
      damage: number;
      zone?: HitZone;
      senderId?: string;
      senderTeam?: ConnectionRole;
      shotId?: string;
      ts?: number;
      timestamp?: number;
    }
  | NetHpSyncEvent
  | { type: 'RESPAWN' }
  | { type: 'ELIMINATED' }
  | { type: 'SHIELDED' }
  | { type: 'MATCH_CONFIG'; mode: MatchMode; durationSec: number }
  | { type: 'REMATCH' }
  | { type: 'HELLO'; name: string };

interface PlayerCountMessage {
  type: 'PLAYER_COUNT';
  count: number;
}

interface PingMessage {
  type: 'PING';
  sentAt?: number;
}

interface PongMessage {
  type: 'PONG';
  sentAt: number;
}

type ChannelMessage = GameEvent | PlayerCountMessage | PingMessage | PongMessage;

export interface MultiplayerCallbacks {
  onEvent?: (event: GameEvent, senderId: string) => void;
  onPlayerCountChange?: (count: number) => void;
  onStateChange?: (state: MultiplayerState, message: string) => void;
  onStatus?: (state: MultiplayerState, message: string) => void;
  onRoomCodeChange?: (code: string | null) => void;
  onPeerJoined?: (peerId: string) => void;
}

export interface NetworkStats {
  sentHits: number;
  recvHits: number;
  dedupDropped: number;
  hpSyncSent: number;
  hpSyncRecv: number;
}

const PEER_ID_PREFIX = 'rww-';
// Excludes ambiguous glyphs (0, O, 1, I) for quick mobile typing
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 4;
const MAX_CREATE_ATTEMPTS = 5;
const JOIN_TIMEOUT_MS = 15_000;
const HEARTBEAT_INTERVAL_MS = 4000;
const RECONNECT_GRACE_MS = 3000;
const MAX_PENDING_HITS = 32;
const PENDING_HIT_TTL_MS = 3000;
const HIT_DEDUP_TTL_MS = 2500;
const HIT_DEDUP_MAX_ENTRIES = 128;

const PEER_OPTIONS = {
  pingInterval: 5000,
  config: {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ],
  },
};

function generateRoomCode(): string {
  let code = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    const idx = Math.floor(Math.random() * ROOM_CODE_ALPHABET.length);
    code += ROOM_CODE_ALPHABET[idx];
  }
  return code;
}

function normalizeRoomCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isHitZone(value: unknown): value is HitZone {
  return value === 'HEAD' || value === 'TORSO' || value === 'LIMBS';
}

function parseGameEvent(data: unknown): GameEvent | null {
  let parsed: unknown = data;
  if (typeof data === 'string') {
    try {
      parsed = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') {
    return null;
  }
  if (parsed.type === 'HIT') {
    const damage =
      typeof parsed.damage === 'number' && Number.isFinite(parsed.damage) && parsed.damage > 0
        ? parsed.damage
        : 20;
    const zone = isHitZone(parsed.zone) ? parsed.zone : undefined;
    const senderId =
      typeof parsed.senderId === 'string' && parsed.senderId.length > 0
        ? parsed.senderId
        : undefined;
    const senderTeam: ConnectionRole | undefined =
      parsed.senderTeam === 'host' || parsed.senderTeam === 'client'
        ? parsed.senderTeam
        : undefined;
    const shotId =
      typeof parsed.shotId === 'string' && parsed.shotId.length > 0 && parsed.shotId.length <= 120
        ? parsed.shotId
        : undefined;
    const timestamp =
      typeof parsed.ts === 'number' && Number.isFinite(parsed.ts)
        ? parsed.ts
        : typeof parsed.timestamp === 'number' && Number.isFinite(parsed.timestamp)
          ? parsed.timestamp
          : undefined;
    return {
      type: 'HIT',
      damage,
      ...(zone ? { zone } : {}),
      ...(senderId ? { senderId } : {}),
      ...(senderTeam ? { senderTeam } : {}),
      ...(shotId ? { shotId } : {}),
      ...(timestamp !== undefined ? { ts: timestamp, timestamp } : {}),
    };
  }
  if (
    parsed.type === 'HP_SYNC' &&
    typeof parsed.targetId === 'string' &&
    typeof parsed.hp === 'number' &&
    Number.isFinite(parsed.hp) &&
    typeof parsed.lastShotId === 'string'
  ) {
    const killerId =
      typeof parsed.killerId === 'string' && parsed.killerId.length > 0
        ? parsed.killerId
        : undefined;
    return {
      type: 'HP_SYNC',
      targetId: parsed.targetId,
      hp: Math.max(0, Math.round(parsed.hp)),
      lastShotId: parsed.lastShotId,
      eliminated: Boolean(parsed.eliminated),
      ...(killerId ? { killerId } : {}),
      ts:
        typeof parsed.ts === 'number' && Number.isFinite(parsed.ts)
          ? parsed.ts
          : Date.now(),
    };
  }
  if (parsed.type === 'RESPAWN') {
    return { type: 'RESPAWN' };
  }
  if (parsed.type === 'ELIMINATED') {
    return { type: 'ELIMINATED' };
  }
  if (parsed.type === 'SHIELDED') {
    return { type: 'SHIELDED' };
  }
  if (
    parsed.type === 'MATCH_CONFIG' &&
    (parsed.mode === 'sandbox' || parsed.mode === 'first-to-10' || parsed.mode === 'timed')
  ) {
    const durationSec =
      typeof parsed.durationSec === 'number' && Number.isFinite(parsed.durationSec) && parsed.durationSec >= 0
        ? Math.round(parsed.durationSec)
        : parsed.mode === 'timed'
          ? 180
          : 0;
    return { type: 'MATCH_CONFIG', mode: parsed.mode, durationSec };
  }
  if (parsed.type === 'REMATCH') {
    return { type: 'REMATCH' };
  }
  if (parsed.type === 'HELLO' && typeof parsed.name === 'string') {
    const cleanName = parsed.name.trim().slice(0, 12);
    if (cleanName.length > 0) {
      return { type: 'HELLO', name: cleanName };
    }
  }
  return null;
}

function parsePlayerCountMessage(data: unknown): PlayerCountMessage | null {
  let parsed: unknown = data;
  if (typeof data === 'string') {
    try {
      parsed = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (
    isRecord(parsed) &&
    parsed.type === 'PLAYER_COUNT' &&
    typeof parsed.count === 'number' &&
    Number.isInteger(parsed.count) &&
    parsed.count >= 0
  ) {
    return { type: 'PLAYER_COUNT', count: parsed.count };
  }
  return null;
}

export class MultiplayerManager {
  private peer: Peer | null = null;
  private connections: DataConnection[] = [];
  private hostConnection: DataConnection | null = null;
  private roomCode: string | null = null;
  private role: ConnectionRole = 'idle';
  private playerCount = 0;
  private joinTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private reconnectGraceTimer: number | null = null;
  private readonly pendingHitEvents: Array<{ event: GameEvent; queuedAt: number }> = [];
  private readonly seenHitIds = new Set<string>();
  private readonly seenHitQueue: Array<{ id: string; expiresAt: number }> = [];
  private shotSeq = 0;
  private rttMsEstimate: number | null = null;
  private netSentHits = 0;
  private netRecvHits = 0;
  private netDedupDropped = 0;
  private netHpSyncSent = 0;
  private netHpSyncRecv = 0;
  private disposed = false;
  private readonly callbacks: MultiplayerCallbacks;

  constructor(callbacks: MultiplayerCallbacks = {}) {
    this.callbacks = callbacks;
  }

  get code(): string | null {
    return this.roomCode;
  }

  get currentRole(): ConnectionRole {
    return this.role;
  }

  get myId(): string {
    return this.peer?.id ?? '';
  }

  get myTeam(): ConnectionRole {
    return this.role;
  }

  get connectedPlayers(): number {
    return this.playerCount;
  }

  get isInRoom(): boolean {
    return this.roomCode !== null && this.role !== 'idle';
  }

  get rttMs(): number | null {
    return this.rttMsEstimate;
  }

  getNetworkStats(): NetworkStats {
    return {
      sentHits: this.netSentHits,
      recvHits: this.netRecvHits,
      dedupDropped: this.netDedupDropped,
      hpSyncSent: this.netHpSyncSent,
      hpSyncRecv: this.netHpSyncRecv,
    };
  }

  async createRoom(): Promise<string> {
    if (this.disposed) {
      throw new Error('MultiplayerManager is disposed.');
    }

    this.leave(true);
    this.emitState('connecting', 'Creating room…');

    let lastError: unknown = null;

    for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt++) {
      const code = generateRoomCode();
      const peerId = `${PEER_ID_PREFIX}${code}`;

      try {
        const peer = await this.openHostPeer(peerId);
        if (this.disposed) {
          peer.destroy();
          throw new Error('MultiplayerManager is disposed.');
        }

        this.peer = peer;
        this.role = 'host';
        this.roomCode = code;

        this.attachHostRuntimeListeners(peer);
        this.startHeartbeat();
        this.emitRoomCode(code);
        this.updateHostPlayerCount();
        this.emitState('connected', `Hosting ${code}`);
        return code;
      } catch (err) {
        lastError = err;
        if (this.isPeerErrorType(err, 'unavailable-id')) {
          continue;
        }
        break;
      }
    }

    const message = this.formatErrorMessage(lastError, 'Could not create room.');
    this.emitState('error', message);
    throw new Error(message);
  }

  async joinRoom(rawCode: string): Promise<string> {
    if (this.disposed) {
      throw new Error('MultiplayerManager is disposed.');
    }

    const code = normalizeRoomCode(rawCode);
    if (code.length !== ROOM_CODE_LENGTH) {
      const msg = 'Enter a 4-letter room code.';
      this.emitState('error', msg);
      throw new Error(msg);
    }

    this.leave(true);
    this.emitState('connecting', `Joining ${code}…`);

    const targetPeerId = `${PEER_ID_PREFIX}${code}`;

    try {
      const { peer, conn } = await this.openClientConnection(targetPeerId);
      if (this.disposed) {
        conn.close();
        peer.destroy();
        throw new Error('MultiplayerManager is disposed.');
      }

      this.peer = peer;
      this.hostConnection = conn;
      this.role = 'client';
      this.roomCode = code;

      peer.on('error', (err) => {
        if (this.peer !== peer || this.disposed) return;
        this.emitState('error', this.formatErrorMessage(err, 'Connection error.'));
      });

      this.emitRoomCode(code);
      if (this.playerCount === 0) {
        // Host also pushes exact PLAYER_COUNT immediately on open
        this.emitPlayerCount(2);
      }
      this.emitState('connected', `Joined ${code}`);
      return code;
    } catch (err) {
      // Ensure no stale sockets/connections remain stuck before user retries Join
      this.leave(true);
      const message = this.formatErrorMessage(err, `Failed to join ${code}.`);
      this.emitState('error', message);
      throw new Error(message);
    }
  }

  sendEvent(event: GameEvent): number {
    if (!this.isInRoom) {
      return 0;
    }

    let sentCount = 0;
    for (const conn of this.connections) {
      if (conn.open === true) {
        if (this.sendRaw(conn, event)) {
          sentCount += 1;
        }
      }
    }
    return sentCount;
  }

  sendHit(damage = 20, zone?: HitZone, explicitShotId?: string): number {
    const senderId = this.myId || undefined;
    const senderTeam = this.role !== 'idle' ? this.role : undefined;
    this.shotSeq += 1;
    const timestamp = Date.now();
    const shotId =
      explicitShotId || `${this.myId || this.role || 'p'}-${this.shotSeq}-${timestamp}`;
    const payload: GameEvent = {
      type: 'HIT',
      damage,
      ...(zone ? { zone } : {}),
      ...(senderId ? { senderId } : {}),
      ...(senderTeam ? { senderTeam } : {}),
      shotId,
      ts: timestamp,
      timestamp,
    };

    this.flushPendingHitEvents();
    let sentCount = 0;
    if (this.role === 'client' && this.hostConnection?.open === true) {
      sentCount = this.sendRaw(this.hostConnection, payload) ? 1 : 0;
    } else {
      sentCount = this.sendEvent(payload);
    }

    if (sentCount > 0) {
      this.netSentHits += 1;
    } else if (
      this.isInRoom &&
      (this.role === 'client' ? this.hostConnection !== null : this.connections.length > 0)
    ) {
      if (this.pendingHitEvents.length >= MAX_PENDING_HITS) {
        this.pendingHitEvents.shift();
      }
      this.pendingHitEvents.push({ event: payload, queuedAt: Date.now() });
    }
    return sentCount;
  }

  sendHpSync(sync: NetHpSyncEvent): number {
    const count =
      this.role === 'client' && this.hostConnection?.open === true
        ? this.sendRaw(this.hostConnection, sync)
          ? 1
          : 0
        : this.sendEvent(sync);
    if (count > 0) {
      this.netHpSyncSent += 1;
    }
    return count;
  }

  sendRespawn(): number {
    return this.sendEvent({ type: 'RESPAWN' });
  }

  sendEliminated(): number {
    return this.sendEvent({ type: 'ELIMINATED' });
  }

  sendShielded(): number {
    return this.sendEvent({ type: 'SHIELDED' });
  }

  sendMatchConfig(mode: MatchMode, durationSec: number): number {
    return this.sendEvent({ type: 'MATCH_CONFIG', mode, durationSec });
  }

  sendRematch(): number {
    return this.sendEvent({ type: 'REMATCH' });
  }

  sendHello(name: string): number {
    const clean = name.trim().slice(0, 12);
    if (!clean) return 0;
    return this.sendEvent({ type: 'HELLO', name: clean });
  }

  leave(silent = false): void {
    this.clearJoinTimer();
    this.clearHeartbeat();
    this.clearReconnectGraceTimer();
    this.pendingHitEvents.length = 0;
    this.seenHitIds.clear();
    this.seenHitQueue.length = 0;
    this.rttMsEstimate = null;

    if (this.hostConnection) {
      try {
        this.hostConnection.close();
      } catch {
        // Ignore close errors during teardown
      }
      this.hostConnection = null;
    }

    for (const conn of this.connections) {
      try {
        conn.close();
      } catch {
        // Ignore close errors during teardown
      }
    }
    this.connections = [];

    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // Ignore destroy errors during teardown
      }
      this.peer = null;
    }

    this.role = 'idle';
    this.roomCode = null;
    this.emitRoomCode(null);
    this.emitPlayerCount(0);

    if (!silent && !this.disposed) {
      this.emitState('idle', 'Offline');
    }
  }

  dispose(): void {
    this.disposed = true;
    this.leave(true);
  }

  private openHostPeer(peerId: string): Promise<Peer> {
    return new Promise((resolve, reject) => {
      const peer = new Peer(peerId, PEER_OPTIONS);
      let settled = false;

      const onOpen = (): void => {
        if (settled) return;
        settled = true;
        peer.off('error', onError);
        resolve(peer);
      };

      const onError = (err: unknown): void => {
        if (settled) return;
        settled = true;
        peer.off('open', onOpen);
        try {
          peer.destroy();
        } catch {
          // Ignore destroy failure
        }
        reject(err);
      };

      peer.once('open', onOpen);
      peer.on('error', onError);
    });
  }

  private openClientConnection(
    targetPeerId: string,
  ): Promise<{ peer: Peer; conn: DataConnection }> {
    return new Promise((resolve, reject) => {
      const peer = new Peer(PEER_OPTIONS);
      let settled = false;
      let peerOpened = false;
      let lastIceState: RTCIceConnectionState | 'init' = 'init';
      let conn: DataConnection | null = null;

      const fail = (err: unknown): void => {
        if (settled) return;
        settled = true;
        this.clearJoinTimer();
        try {
          if (conn?.peerConnection) {
            conn.peerConnection.oniceconnectionstatechange = null;
          }
          conn?.close();
        } catch {
          // Ignore
        }
        try {
          peer.destroy();
        } catch {
          // Ignore
        }
        reject(err);
      };

      this.joinTimer = window.setTimeout(() => {
        if (!peerOpened) {
          fail(new Error('Signaling server unreachable (timeout)'));
        } else if (lastIceState === 'checking' || lastIceState === 'failed') {
          fail(new Error('Network/NAT blocked (ICE timeout)'));
        } else {
          fail(new Error('Room timed out (no answer from host)'));
        }
      }, JOIN_TIMEOUT_MS);

      peer.on('error', (err) => {
        if (settled) return;
        fail(err);
      });

      // Always wait for peer signaling 'open' before calling peer.connect()
      peer.on('open', () => {
        if (settled || peerOpened) return;
        peerOpened = true;
        this.emitState('connecting', 'Connecting to host…');

        conn = peer.connect(targetPeerId, {
          reliable: true,
          serialization: 'json',
        });

        const pc = conn.peerConnection;
        if (pc) {
          pc.oniceconnectionstatechange = (): void => {
            lastIceState = pc.iceConnectionState;
            if (settled) return;

            if (pc.iceConnectionState === 'checking') {
              this.emitState('connecting', 'Establishing WebRTC (ICE)…');
            } else if (pc.iceConnectionState === 'failed') {
              fail(new Error('Network/NAT blocked (ICE failed)'));
            }
          };
        }

        conn.once('open', () => {
          if (settled || !conn) return;
          settled = true;
          this.clearJoinTimer();
          this.hostConnection = conn;
          this.addActiveConnection(conn);
          this.attachClientPeerListeners(peer);
          this.attachClientConnectionListeners(conn);
          this.startHeartbeat();
          resolve({ peer, conn });
        });

        conn.once('error', (err) => {
          if (!settled) {
            fail(err);
          }
        });

        conn.once('close', () => {
          if (!settled) {
            fail(new Error('Host closed connection.'));
          }
        });
      });
    });
  }

  private attachClientPeerListeners(peer: Peer): void {
    peer.on('disconnected', () => {
      if (this.peer !== peer || this.disposed || peer.destroyed) return;
      this.emitState('connecting', 'Reconnecting…');
      try {
        peer.reconnect();
      } catch {
        // Grace timer will handle persistent disconnects
      }
    });
  }

  private attachHostRuntimeListeners(peer: Peer): void {
    peer.on('connection', (conn) => {
      if (this.peer !== peer || this.disposed) {
        conn.close();
        return;
      }
      this.handleIncomingPeer(conn);
    });

    peer.on('disconnected', () => {
      if (this.peer !== peer || this.disposed || peer.destroyed) return;
      this.emitState('connecting', 'Signaling lost • Reconnecting…');
      try {
        peer.reconnect();
      } catch {
        this.emitState('error', 'Signaling server unreachable');
      }
    });

    peer.on('error', (err) => {
      if (this.peer !== peer || this.disposed) return;
      this.emitState('error', this.formatErrorMessage(err, 'Host network error.'));
    });
  }

  private addActiveConnection(conn: DataConnection): void {
    if (!this.connections.includes(conn)) {
      this.connections.push(conn);
    }
  }

  private removeActiveConnection(conn: DataConnection): void {
    const idx = this.connections.indexOf(conn);
    if (idx !== -1) {
      this.connections.splice(idx, 1);
    }
  }

  private handleIncomingPeer(conn: DataConnection): void {
    const registerConnection = (): void => {
      this.addActiveConnection(conn);
      this.updateHostPlayerCount();
      this.flushPendingHitEvents();
      this.callbacks.onPeerJoined?.(conn.peer);
    };

    if (conn.open === true) {
      registerConnection();
    } else {
      conn.on('open', registerConnection);
    }

    conn.on('data', (rawData) => {
      let msg: unknown = rawData;
      if (typeof rawData === 'string') {
        try {
          msg = JSON.parse(rawData);
        } catch {
          return;
        }
      }
      if (isRecord(msg) && msg.type === 'PING') {
        if (typeof msg.sentAt === 'number' && Number.isFinite(msg.sentAt)) {
          this.sendRaw(conn, { type: 'PONG', sentAt: msg.sentAt });
        }
        return;
      }
      if (isRecord(msg) && msg.type === 'PONG') {
        if (typeof msg.sentAt === 'number' && Number.isFinite(msg.sentAt)) {
          this.recordRttSample(Date.now() - msg.sentAt);
        }
        return;
      }
      const event = parseGameEvent(msg);
      if (!event) return;

      // Deduplicate retries/duplicates by shotId within short TTL window
      if (event.type === 'HIT' && event.shotId && this.isDuplicateHit(event.shotId)) {
        this.netDedupDropped += 1;
        return;
      }

      // For HIT events, deliver to the Host locally when sender is not the Host itself
      if (event.type === 'HIT') {
        const effectiveSenderId = event.senderId ?? conn.peer;
        const fromSelf = this.myId.length > 0 && effectiveSenderId === this.myId;
        if (!fromSelf) {
          this.netRecvHits += 1;
          this.callbacks.onEvent?.(
            { ...event, senderId: effectiveSenderId },
            effectiveSenderId,
          );
        }
      } else {
        if (event.type === 'HP_SYNC') {
          this.netHpSyncRecv += 1;
        }
        this.callbacks.onEvent?.(event, conn.peer);
      }

      // Relay to all other connected peers (excluding the original sender)
      for (const other of this.connections) {
        if (other !== conn && other.open === true) {
          this.sendRaw(other, event);
        }
      }
    });

    const removeConnection = (): void => {
      this.removeActiveConnection(conn);
      this.updateHostPlayerCount();
    };

    conn.on('close', removeConnection);
    conn.on('error', removeConnection);
  }

  private attachClientConnectionListeners(conn: DataConnection): void {
    const pc = conn.peerConnection;
    if (pc) {
      pc.oniceconnectionstatechange = (): void => {
        if (this.hostConnection !== conn || this.disposed) return;
        if (pc.iceConnectionState === 'failed') {
          this.emitState('error', 'Network/NAT blocked (ICE failed)');
        }
      };
    }

    conn.on('open', () => {
      this.flushPendingHitEvents();
    });
    this.flushPendingHitEvents();

    conn.on('data', (rawData) => {
      let msg: unknown = rawData;
      if (typeof rawData === 'string') {
        try {
          msg = JSON.parse(rawData);
        } catch {
          return;
        }
      }
      if (isRecord(msg) && msg.type === 'PING') {
        this.clearReconnectGraceTimer();
        if (typeof msg.sentAt === 'number' && Number.isFinite(msg.sentAt)) {
          this.sendRaw(conn, { type: 'PONG', sentAt: msg.sentAt });
        }
        return;
      }
      if (isRecord(msg) && msg.type === 'PONG') {
        this.clearReconnectGraceTimer();
        if (typeof msg.sentAt === 'number' && Number.isFinite(msg.sentAt)) {
          this.recordRttSample(Date.now() - msg.sentAt);
        }
        return;
      }

      const countMsg = parsePlayerCountMessage(msg);
      if (countMsg) {
        this.clearReconnectGraceTimer();
        this.emitPlayerCount(countMsg.count);
        return;
      }

      const event = parseGameEvent(msg);
      if (event) {
        this.clearReconnectGraceTimer();
        if (event.type === 'HIT' && event.shotId && this.isDuplicateHit(event.shotId)) {
          this.netDedupDropped += 1;
          return;
        }
        if (event.type === 'HIT') {
          this.netRecvHits += 1;
        } else if (event.type === 'HP_SYNC') {
          this.netHpSyncRecv += 1;
        }
        this.callbacks.onEvent?.(event, conn.peer);
      }
    });

    const handleDisconnect = (): void => {
      this.removeActiveConnection(conn);
      if (this.hostConnection !== conn || this.disposed) return;

      // 3-second reconnect grace period so brief iOS WebRTC hiccups don't kick players to Lobby
      if (this.reconnectGraceTimer !== null) return;
      this.emitState('connecting', 'Connection hiccup • Reconnecting…');

      if (this.peer && !this.peer.destroyed && this.peer.disconnected) {
        try {
          this.peer.reconnect();
        } catch {
          // Ignore and wait for grace timeout
        }
      }

      this.reconnectGraceTimer = window.setTimeout(() => {
        this.reconnectGraceTimer = null;
        if (this.disposed) return;
        if (this.hostConnection && this.hostConnection.open) {
          this.emitState('connected', `Connected to ${this.roomCode ?? ''}`);
          return;
        }
        this.clearHeartbeat();
        this.hostConnection = null;
        this.emitRoomCode(null);
        this.emitPlayerCount(0);
        this.role = 'idle';
        this.roomCode = null;
        this.emitState('error', 'Host disconnected.');
      }, RECONNECT_GRACE_MS);
    };

    conn.on('close', handleDisconnect);
    conn.on('error', handleDisconnect);
  }

  private updateHostPlayerCount(): void {
    const openCount = this.connections.filter((conn) => conn.open).length;
    const totalPlayers = 1 + openCount;
    this.emitPlayerCount(totalPlayers);

    const payload: PlayerCountMessage = {
      type: 'PLAYER_COUNT',
      count: totalPlayers,
    };
    for (const conn of this.connections) {
      if (conn.open) {
        this.sendRaw(conn, payload);
      }
    }
  }

  private sendRaw(conn: DataConnection, message: ChannelMessage): boolean {
    if (conn.open !== true) {
      return false;
    }
    try {
      conn.send(message);
      return true;
    } catch {
      return false;
    }
  }

  private flushPendingHitEvents(): void {
    while (this.pendingHitEvents.length > 0) {
      const queued = this.pendingHitEvents[0];
      if (Date.now() - queued.queuedAt > PENDING_HIT_TTL_MS) {
        this.pendingHitEvents.shift();
        continue;
      }

      let sent = 0;
      if (this.role === 'client') {
        const host = this.hostConnection;
        if (host?.open === true && this.sendRaw(host, queued.event)) {
          sent = 1;
        }
      } else if (this.role === 'host') {
        sent = this.sendEvent(queued.event);
      }
      if (sent === 0) return;
      this.pendingHitEvents.shift();
    }
  }

  private startHeartbeat(): void {
    this.clearHeartbeat();
    this.heartbeatTimer = window.setInterval(() => {
      if (this.disposed) {
        this.clearHeartbeat();
        return;
      }
      if (this.peer && !this.peer.destroyed && this.peer.disconnected) {
        try {
          this.peer.reconnect();
        } catch {
          // Ignore
        }
      }
      const ping: PingMessage = { type: 'PING', sentAt: Date.now() };
      for (const conn of this.connections) {
        if (conn.open === true) {
          this.sendRaw(conn, ping);
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  private recordRttSample(rawMs: number): void {
    if (!Number.isFinite(rawMs) || rawMs < 0 || rawMs > 10_000) return;
    this.rttMsEstimate =
      this.rttMsEstimate === null
        ? Math.round(rawMs)
        : Math.round(this.rttMsEstimate * 0.65 + rawMs * 0.35);
  }

  private isDuplicateHit(shotId: string): boolean {
    const now = Date.now();
    while (this.seenHitQueue.length > 0 && this.seenHitQueue[0].expiresAt <= now) {
      const expired = this.seenHitQueue.shift();
      if (expired) {
        this.seenHitIds.delete(expired.id);
      }
    }
    if (this.seenHitIds.has(shotId)) {
      return true;
    }
    while (this.seenHitQueue.length >= HIT_DEDUP_MAX_ENTRIES) {
      const evicted = this.seenHitQueue.shift();
      if (evicted) {
        this.seenHitIds.delete(evicted.id);
      }
    }
    this.seenHitIds.add(shotId);
    this.seenHitQueue.push({ id: shotId, expiresAt: now + HIT_DEDUP_TTL_MS });
    return false;
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearReconnectGraceTimer(): void {
    if (this.reconnectGraceTimer !== null) {
      window.clearTimeout(this.reconnectGraceTimer);
      this.reconnectGraceTimer = null;
    }
  }

  private clearJoinTimer(): void {
    if (this.joinTimer !== null) {
      window.clearTimeout(this.joinTimer);
      this.joinTimer = null;
    }
  }

  private emitPlayerCount(count: number): void {
    this.playerCount = count;
    this.callbacks.onPlayerCountChange?.(count);
  }

  private emitRoomCode(code: string | null): void {
    this.callbacks.onRoomCodeChange?.(code);
  }

  private emitState(state: MultiplayerState, message: string): void {
    this.callbacks.onStateChange?.(state, message);
    this.callbacks.onStatus?.(state, message);
  }

  private isPeerErrorType(err: unknown, type: string): boolean {
    return isRecord(err) && err.type === type;
  }

  private formatErrorMessage(err: unknown, fallback: string): string {
    if (this.isPeerErrorType(err, 'peer-unavailable')) {
      return 'Room not found (peer-unavailable)';
    }
    if (this.isPeerErrorType(err, 'network')) {
      return 'Signaling server unreachable (network)';
    }
    if (this.isPeerErrorType(err, 'server-error')) {
      return 'Signaling server unreachable (server-error)';
    }
    if (
      this.isPeerErrorType(err, 'socket-error') ||
      this.isPeerErrorType(err, 'socket-closed')
    ) {
      return 'Signaling server unreachable';
    }
    if (this.isPeerErrorType(err, 'webrtc')) {
      return 'Network/NAT blocked (WebRTC error)';
    }
    if (this.isPeerErrorType(err, 'unavailable-id')) {
      return 'Room code already in use';
    }
    if (this.isPeerErrorType(err, 'browser-incompatible')) {
      return 'Browser does not support WebRTC';
    }
    if (err instanceof Error && err.message) {
      return err.message;
    }
    return fallback;
  }
}

export interface MatchNetworkCallbacks {
  onHit?: (event: NetHitEvent) => void;
  onHpSync?: (event: NetHpSyncEvent) => void;
  onConnected?: (remotePeerId: string) => void;
  onDisconnected?: () => void;
  onError?: (error: Error) => void;
}

const MATCH_NET_SEEN_CAP = 150;

/**
 * Lightweight 1v1 PeerJS network layer with reliable data channels,
 * TTL-based shotId deduplication, and authoritative HP synchronization.
 */
export class MatchNetwork {
  private peer: Peer | null = null;
  private conn: DataConnection | null = null;
  private peerId = '';
  private shotSeq = 0;
  private readonly seenShots = new Map<string, number>();
  private readonly callbacks: MatchNetworkCallbacks;

  public sentHits = 0;
  public recvHits = 0;
  public dedupDropped = 0;
  public hpSyncSent = 0;
  public hpSyncRecv = 0;

  constructor(callbacks: MatchNetworkCallbacks = {}) {
    this.callbacks = callbacks;
  }

  get isConnected(): boolean {
    return Boolean(this.conn && this.conn.open);
  }

  get localPeerId(): string {
    return this.peerId;
  }

  async host(roomId: string): Promise<string> {
    this.disconnect();
    return new Promise((resolve, reject) => {
      const peer = new Peer(roomId, PEER_OPTIONS);
      this.peer = peer;

      peer.once('open', (id) => {
        this.peerId = id;
        resolve(id);
      });

      peer.on('connection', (incoming) => {
        this.attachConnection(incoming);
      });

      peer.on('error', (err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        this.callbacks.onError?.(error);
        reject(error);
      });
    });
  }

  async join(hostId: string): Promise<void> {
    this.disconnect();
    return new Promise((resolve, reject) => {
      const peer = new Peer(PEER_OPTIONS);
      this.peer = peer;

      peer.once('open', (id) => {
        this.peerId = id;
        const conn = peer.connect(hostId, {
          reliable: true,
          serialization: 'json',
        });
        this.attachConnection(conn, () => resolve(), reject);
      });

      peer.on('error', (err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        this.callbacks.onError?.(error);
        reject(error);
      });
    });
  }

  shouldAcceptShot(shotId: string, nowMs = Date.now()): boolean {
    if (!shotId) return true;

    for (const [id, expiresAt] of this.seenShots) {
      if (expiresAt <= nowMs) {
        this.seenShots.delete(id);
      } else {
        break;
      }
    }

    if (this.seenShots.has(shotId)) {
      return false;
    }

    while (this.seenShots.size >= MATCH_NET_SEEN_CAP) {
      const oldestKey = this.seenShots.keys().next().value;
      if (oldestKey === undefined) break;
      this.seenShots.delete(oldestKey);
    }

    this.seenShots.set(shotId, nowMs + SEEN_SHOT_TTL_MS);
    return true;
  }

  sendHit(damage: number, zone?: HitZone): NetHitEvent | null {
    if (!this.conn || !this.conn.open) {
      return null;
    }

    const ts = Date.now();
    this.shotSeq += 1;
    const shotId = `${this.peerId || 'local'}-${ts}-${this.shotSeq}`;
    const event: NetHitEvent = {
      type: 'HIT',
      shotId,
      damage,
      ...(zone ? { zone } : {}),
      senderId: this.peerId,
      ts,
    };

    try {
      this.conn.send(event);
      this.sentHits += 1;
      return event;
    } catch {
      return null;
    }
  }

  sendHpSync(
    hp: number,
    lastShotId: string,
    killerId?: string,
  ): NetHpSyncEvent | null {
    if (!this.conn || !this.conn.open) {
      return null;
    }

    const clampedHp = Math.max(0, Math.round(hp));
    const event: NetHpSyncEvent = {
      type: 'HP_SYNC',
      targetId: this.peerId || 'target',
      hp: clampedHp,
      lastShotId,
      eliminated: clampedHp === 0,
      ...(killerId ? { killerId } : {}),
      ts: Date.now(),
    };

    try {
      this.conn.send(event);
      this.hpSyncSent += 1;
      return event;
    } catch {
      return null;
    }
  }

  disconnect(): void {
    this.seenShots.clear();
    if (this.conn) {
      try {
        this.conn.close();
      } catch {
        // Ignore close errors
      }
      this.conn = null;
    }
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // Ignore destroy errors
      }
      this.peer = null;
    }
    this.peerId = '';
  }

  private attachConnection(
    conn: DataConnection,
    onOpen?: () => void,
    onFail?: (err: Error) => void,
  ): void {
    if (this.conn && this.conn !== conn) {
      try {
        this.conn.close();
      } catch {
        // Ignore close errors
      }
    }
    this.conn = conn;

    conn.on('open', () => {
      this.callbacks.onConnected?.(conn.peer);
      onOpen?.();
    });

    conn.on('data', (raw) => {
      let msg: unknown = raw;
      if (typeof raw === 'string') {
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
      }
      if (!isRecord(msg) || typeof msg.type !== 'string') {
        return;
      }

      if (msg.type === 'HIT') {
        const shotId = typeof msg.shotId === 'string' ? msg.shotId : '';
        if (shotId && !this.shouldAcceptShot(shotId)) {
          this.dedupDropped += 1;
          return;
        }
        const damage = typeof msg.damage === 'number' ? msg.damage : 20;
        const zone = isHitZone(msg.zone) ? msg.zone : undefined;
        const senderId =
          typeof msg.senderId === 'string' ? msg.senderId : conn.peer;
        const ts = typeof msg.ts === 'number' ? msg.ts : Date.now();
        this.recvHits += 1;
        this.callbacks.onHit?.({
          type: 'HIT',
          shotId,
          damage,
          ...(zone ? { zone } : {}),
          senderId,
          ts,
        });
      } else if (msg.type === 'HP_SYNC') {
        const targetId =
          typeof msg.targetId === 'string' ? msg.targetId : conn.peer;
        const hp = typeof msg.hp === 'number' ? msg.hp : 0;
        const lastShotId =
          typeof msg.lastShotId === 'string' ? msg.lastShotId : '';
        const eliminated = Boolean(msg.eliminated);
        const killerId =
          typeof msg.killerId === 'string' ? msg.killerId : undefined;
        const ts = typeof msg.ts === 'number' ? msg.ts : Date.now();
        this.hpSyncRecv += 1;
        this.callbacks.onHpSync?.({
          type: 'HP_SYNC',
          targetId,
          hp,
          lastShotId,
          eliminated,
          ...(killerId ? { killerId } : {}),
          ts,
        });
      }
    });

    conn.on('close', () => {
      if (this.conn === conn) {
        this.conn = null;
        this.callbacks.onDisconnected?.();
      }
    });

    conn.on('error', (err) => {
      const error = err instanceof Error ? err : new Error(String(err));
      this.callbacks.onError?.(error);
      onFail?.(error);
    });
  }
}

