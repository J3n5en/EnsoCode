import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import {
  AdaptiveFlowController,
  attachHeartbeat,
  backoffDelay,
  buildPairLink,
  createFrameReplay,
  createRemoteBinaryPartAssembler,
  createRemotePartAssembler,
  DEFAULT_RELAY_URL,
  DirectLink,
  type DirectSignal,
  type FrameReplay,
  fromBase64Url,
  type Heartbeat,
  type HostCapability,
  type HostPairSession,
  type HostToPhone,
  isConnectStuck,
  isIncompressibleMime,
  isRemoteBinaryPart,
  isRemotePart,
  isReplayHello,
  openFrame,
  type PairedDevice,
  pollHostPairing,
  RELAY_CONNECT_TIMEOUT_MS,
  REMOTE_BIN_PART_BYTES,
  REMOTE_GZIP_MIN_CHARS,
  RelayDrain,
  type RemoteBinaryPartAssembler,
  type RemotePartAssembler,
  type RevocationProof,
  revokePairing,
  sealFrame,
  sealFrameV2,
  shouldReplaceOnNudge,
  signRevocationProof,
  splitRemoteBinaryFrame,
  splitRemoteFrame,
  startHostPairing,
  toBase64Url,
  toWebSocketUrl,
  verifyRevocationProof,
} from '@enso/pair';
import { app, powerMonitor, powerSaveBlocker } from '@platform';
import { hasPendingReminder, rootIdOfReminder } from '@shared/reminders';
import type { RendererAgentEvent } from '@shared/types/agent';
import type { PairStatus } from '@shared/types/pair';
import {
  readPersistedConversation,
  readTrayPreventDisplaySleep,
  readTraySleepPolicy,
} from '../ipc/settings';
import { ApprovalNotificationGate } from './approvalNotificationGate';
import { MacosSystemSleepAssertion } from './macosSystemSleepAssertion';
import { readNotifyMainAgentOnly } from './notifyPolicy';
import { builtinRelayUrl, dialRelayUrl, publicRelayUrl } from './pairBuiltinRelay';
import { PAIR_DIRECT_ENABLED, PAIR_STUN_SERVERS } from './pairDirectConfig';
import { isDirectPeerAvailable, mainDirectPeerFactory, preloadDirectPeer } from './pairDirectPeer';
import { nodeFrameCodec } from './pairFrameCodec';
import { startPairNetworkWatch } from './pairNetworkWatch';
import { formatLinkDropLog, parsePhoneCommand } from './pairPolicy';
import {
  applyPairPowerSubagentRuns,
  applyPairPowerTaskEvent,
  powerSaveBlockerKind,
  shouldHoldPairPowerKeepAlive,
} from './pairPowerKeepAlive';
import { seedRelayHostCache } from './pairRelayLookup';
import { openPairRelayWebSocket } from './pairRelayOpen';
import { relayFetch, selfSignedRelayOrigin } from './pairRelayTrust';
import {
  isSecureStorageAvailable,
  loadDevices,
  loadRelayHostCache,
  loadRelaySettings,
  type RelaySettings,
  renameDevice as renameInList,
  saveDevices,
  saveRelaySettings,
  upsertDevice,
} from './pairStore';
import {
  buildPushPayload,
  clearPushSubscription,
  getVapidPublicKey,
  hasPushSubscription,
  type PushPayload,
  sendPush,
  setPushSubscription,
} from './pushNotifier';
import {
  handleRemoteCommand,
  type RemoteLink,
  remoteLinkDown,
  remoteLinkRevoked,
} from './remoteRenderer/hostHooks';
import { isSessionMuted } from './sessionMuteGate';
import { readSessionReminders } from './sessionReminders';

const gzipAsync = promisify(gzip);
const RESET_RELAY_ONLY_MS = 3_000;

/**
 * 远程连接 host：跑在 main，不依赖窗口焦点。
 * 连中继（每台已配对设备一条 WSS）、管理 WebRTC 直连、转发远程桌面隧道帧（rpc-* / asset）
 * 并在设备离线或后台时发 E2E Web Push。中继只见密文。
 */

export interface PairStatusDevice {
  pairId: string;
  deviceName: string;
  pairedAt: number;
  connected: boolean;
  phoneOnline: boolean;
  transport?: 'relay' | 'direct';
  rttMs?: number;
}

export interface PairPushContext {
  backgroundWorkRunning?(sessionId: string): boolean;
  sessionTitle?(sessionId: string): string | undefined;
}

interface Connection {
  device: PairedDevice;
  contentKey: Uint8Array;
  ws: WebSocket | null;
  heartbeat: Heartbeat | null;
  /** 立即拆掉当前中继链并走重连，不等 close 事件（半开链的 close 可能永不到达） */
  dropRelay: (() => void) | null;
  /** WebRTC 直连：业务帧优先出口；信令与在线态仍走中继 */
  direct: DirectLink;
  phoneOnline: boolean;
  /** 当前业务通道 RTT（ms）；切通道时清空 */
  rttMs: number | null;
  /** 手机页面可见性（presence 帧上报）：锁屏/切后台时 socket 半开不会 close，推送据此门控 */
  phoneVisible: boolean;
  attempt: number;
  timer: NodeJS.Timeout | null;
  closed: boolean;
  generation: number;
  ioEpoch: number;
  receiveQueue: Promise<void>;
  sendQueue: Promise<void>;
  /** 直连信令与 probe-ack 的独立串行队列：不排在补发积压后面，各自内部仍保序 */
  signalQueue: Promise<void>;
  /** 远程桌面上行大帧的分片重组 */
  remoteParts: RemotePartAssembler;
  /** 远程桌面/配对 v2 二进制大帧的分片重组 */
  remoteBinaryParts: RemoteBinaryPartAssembler;
  /** 远程桌面下行大帧的自适应滑动窗口流控 */
  remoteWindow: AdaptiveFlowController<HostToPhone>;
  /** 浏览器声明能解 gzip：大帧压缩后再发（桌面上行常是瓶颈） */
  remoteGzip: boolean;
  /** 对端支持二进制加密帧 v2 */
  remoteV2: boolean;
  /** peer-joined 后短时间内仅走中继，避开直连抢先于重放重置到达；手机报告已排空后提前结束 */
  relayOnlyUntil: number;
  drain: RelayDrain;
  drainNonce: number;
  /** 直连和中继共用：一帧只封一次 */
  replay: FrameReplay;
}

const connections = new Map<string, Connection>();
let pairingSession: HostPairSession | null = null;
let pairingTimer: NodeJS.Timeout | null = null;
let pairingInviteUri: string | null = null;
let pairingExpiresAt: number | null = null;
let onStatusChange: (() => void) | null = null;
let pushContext: PairPushContext = {};

export function setPairStatusListener(listener: () => void): void {
  onStatusChange = listener;
}

export function setPairPushContext(context: PairPushContext): void {
  pushContext = context;
}

/** 回合结束时会话还没收尾：树里还有活，或挂着未到点的 remind_me。此时不推「完成」 */
function workContinuesAfterTurn(sessionId: string): boolean {
  if (pushContext.backgroundWorkRunning?.(sessionId) === true) return true;
  return hasPendingReminder(readSessionReminders(rootIdOfReminder(sessionId)), Date.now());
}

function resolvePushSessionTitle(sessionId: string | undefined): string | undefined {
  if (!sessionId) return undefined;
  const fromContext = pushContext.sessionTitle?.(sessionId);
  if (fromContext) return fromContext;
  const persisted = readPersistedConversation(sessionId);
  const title = typeof persisted?.title === 'string' ? persisted.title.trim() : '';
  return title || undefined;
}

let powerBlockerId: number | null = null;
let powerBlockerKind: ReturnType<typeof powerSaveBlockerKind> | null = null;
const macosSystemSleepAssertion = new MacosSystemSleepAssertion();
let runningTaskIds = new Set<string>();
let remoteScreenAwake = false;

/**
 * 按托盘休眠策略持锁。默认屏幕仍可熄；打开「不休眠时阻止息屏」后改挡息屏。
 * macOS 再加 caffeinate -i -s（阻止息屏时含 -d）。合盖仍可能被系统强制睡。
 * 手机控屏期间一律挡息屏，结束后回到用户的设置。
 */
function syncPowerBlocker(): void {
  const preventDisplaySleep = remoteScreenAwake || readTrayPreventDisplaySleep();
  const shouldBlock =
    remoteScreenAwake || shouldHoldPairPowerKeepAlive(readTraySleepPolicy(), runningTaskIds.size);
  if (shouldBlock) {
    const kind = powerSaveBlockerKind(preventDisplaySleep);
    if (powerBlockerId !== null && powerBlockerKind !== kind) {
      powerSaveBlocker.stop(powerBlockerId);
      powerBlockerId = null;
      powerBlockerKind = null;
    }
    if (powerBlockerId === null) {
      powerBlockerId = powerSaveBlocker.start(kind);
      powerBlockerKind = kind;
    }
    macosSystemSleepAssertion.start('pair-keep-alive', { preventDisplaySleep });
  } else {
    if (powerBlockerId !== null) {
      powerSaveBlocker.stop(powerBlockerId);
      powerBlockerId = null;
      powerBlockerKind = null;
    }
    macosSystemSleepAssertion.stop('pair-keep-alive');
  }
}

export function refreshPowerKeepAlive(): void {
  syncPowerBlocker();
}

export function setRemoteScreenAwake(on: boolean): void {
  remoteScreenAwake = on;
  syncPowerBlocker();
}

function notifyStatus(): void {
  syncPowerBlocker();
  onStatusChange?.();
}

// ── 生命周期 ──────────────────────────────────────────────────────────

let resumeHooked = false;
let stopNetworkWatch: (() => void) | null = null;
let cacheSeeded = false;

function ensureRelayCacheSeeded(): void {
  if (cacheSeeded) return;
  cacheSeeded = true;
  seedRelayHostCache(loadRelayHostCache());
}

export function startPairHost(): void {
  ensureRelayCacheSeeded();
  syncPowerBlocker();
  if (!resumeHooked) {
    resumeHooked = true;
    // 睡眠唤醒后 TCP 多半已死但 close 事件不会来：活链立即探测，死链立即重连
    powerMonitor.on('resume', () => reviveAll('resume'));
    stopNetworkWatch = startPairNetworkWatch({ onChange: () => reviveAll('network-change') });
  }
  // 先装好 WebRTC 原生模块再进房：host-info 的能力声明在首次推送就要确定
  void preloadDirectPeer().finally(() => {
    for (const device of loadDevices()) {
      openConnection(device);
    }
  });
}

function reviveAll(reason: 'resume' | 'network-change'): void {
  for (const conn of connections.values()) {
    if (conn.closed) continue;
    if (reason === 'network-change') conn.direct.networkChange();
    if (shouldReplaceOnNudge(reason, conn.ws !== null, conn.ws?.readyState ?? null)) {
      if (conn.timer) clearTimeout(conn.timer);
      conn.attempt = 0;
      if (conn.dropRelay) conn.dropRelay();
      else connect(conn);
      continue;
    }
    conn.heartbeat?.probe();
  }
}

export function stopPairHost(): void {
  stopNetworkWatch?.();
  stopNetworkWatch = null;
  cancelPairing();
  for (const conn of connections.values()) {
    conn.closed = true;
    conn.ioEpoch++;
    if (conn.timer) clearTimeout(conn.timer);
    conn.heartbeat?.stop();
    conn.heartbeat = null;
    conn.direct.close();
    try {
      conn.ws?.close();
    } catch {}
  }
  connections.clear();
  syncPowerBlocker();
}

// ── 配对 ──────────────────────────────────────────────────────────────

// undefined = 尚未从磁盘读过
let relaySettings: RelaySettings | undefined;

function relayConfig(): RelaySettings {
  relaySettings ??= loadRelaySettings();
  return relaySettings;
}

export function getRelayUrl(): string {
  const builtin = builtinRelayUrl();
  if (builtin) return builtin;
  return relayConfig().relayUrl ?? DEFAULT_RELAY_URL;
}

/** 自签证书只在这个中继地址上被接受：用户在中继设置里显式打开 */
export function getRelayAllowSelfSigned(): boolean {
  return relayConfig().allowSelfSigned;
}

/** 被允许自签的中继 origin：开关只放行用户填写的那个地址，设备若挂在别的中继上照常严格校验 */
function selfSignedOrigin(): string | null {
  return selfSignedRelayOrigin(relayConfig());
}

export function setRelayUrl(url: string): void {
  updateRelaySettings({ relayUrl: url.trim() ? url.trim() : null });
}

export function setRelayAllowSelfSigned(allow: boolean): void {
  updateRelaySettings({ allowSelfSigned: allow });
}

/** 中继地址与证书信任都是拨号参数：改了立刻按新参数重拨，不要求重启应用 */
function updateRelaySettings(patch: Partial<RelaySettings>): void {
  const current = relayConfig();
  const next = { ...current, ...patch };
  if (next.relayUrl === current.relayUrl && next.allowSelfSigned === current.allowSelfSigned)
    return;
  relaySettings = next;
  saveRelaySettings(next);
  reconnectRelaysNow();
  notifyStatus();
}

/** 现有 socket 是用旧参数拨的：断掉并用新参数立刻重连（不等退避） */
function reconnectRelaysNow(): void {
  for (const conn of connections.values()) {
    if (conn.closed) continue;
    if (conn.timer) clearTimeout(conn.timer);
    conn.timer = null;
    conn.attempt = 0;
    if (conn.dropRelay) conn.dropRelay();
    else connect(conn);
  }
}

/** 配对码有效期，与中继侧 PAIR_TTL_MS 保持一致 */
const PAIRING_TTL_MS = 60_000;

/** 生成一次性密钥对 + 中继登记，返回 QR 内容；随后轮询等待手机认领 */
export async function startPairing(): Promise<{ ok: boolean; inviteUri?: string; error?: string }> {
  cancelPairing();
  try {
    const relay = getRelayUrl();
    pairingSession = await startHostPairing(dialRelayUrl(relay), relayFetch(selfSignedOrigin()));
    pairingInviteUri = buildPairLink({
      relay,
      publicKey: fromBase64Url(pairingSession.publicKeyB64),
    });
    pairingExpiresAt = Date.now() + PAIRING_TTL_MS;
    pollPairing();
    notifyStatus();
    return { ok: true, inviteUri: pairingInviteUri };
  } catch (error) {
    pairingSession = null;
    pairingInviteUri = null;
    pairingExpiresAt = null;
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function cancelPairing(): void {
  if (pairingTimer) clearTimeout(pairingTimer);
  pairingTimer = null;
  pairingSession = null;
  pairingInviteUri = null;
  pairingExpiresAt = null;
  notifyStatus();
}

/** 轮询中继直到手机 claim；到期自动停（与 UI 倒计时同一时间戳） */
function pollPairing(): void {
  const tick = async (): Promise<void> => {
    const session = pairingSession;
    if (!session) return;
    if (pairingExpiresAt !== null && Date.now() > pairingExpiresAt) {
      cancelPairing();
      return;
    }
    try {
      const result = await pollHostPairing(session, relayFetch(selfSignedOrigin()));
      if (result) {
        const device: PairedDevice = {
          pairId: result.pairId,
          token: result.hostToken,
          contentKey: toBase64Url(result.contentKey),
          deviceName: result.deviceName,
          relayUrl: publicRelayUrl(session.relayUrl),
          pairedAt: Date.now(),
        };
        saveDevices(upsertDevice(loadDevices(), device));
        pairingSession = null;
        pairingInviteUri = null;
        pairingExpiresAt = null;
        openConnection(device);
        notifyStatus();
        return;
      }
    } catch {
      // 网络抖动：继续轮询直到 TTL
    }
    pairingTimer = setTimeout(() => void tick(), 800);
  };
  void tick();
}

export function renameDevice(pairId: string, deviceName: string): { ok: boolean; error?: string } {
  const list = loadDevices();
  if (!list.some((d) => d.pairId === pairId)) return { ok: false, error: 'device not found' };
  const next = renameInList(list, pairId, deviceName);
  saveDevices(next);
  const conn = connections.get(pairId);
  const renamed = next.find((d) => d.pairId === pairId);
  if (conn && renamed) conn.device = renamed;
  notifyStatus();
  return { ok: true };
}

export async function revokeDevice(pairId: string): Promise<void> {
  const device = loadDevices().find((d) => d.pairId === pairId);
  const conn = connections.get(pairId);
  let proof: RevocationProof | undefined;
  if (conn) {
    const peerNonce = conn.replay.peerChallenge();
    if (peerNonce) {
      try {
        proof = await signRevocationProof(conn.contentKey, pairId, peerNonce);
        await send(conn, { type: 'revoked', proof });
      } catch {}
    }
  }
  forgetDevice(pairId);
  if (device) {
    try {
      await revokePairing(
        dialRelayUrl(device.relayUrl),
        pairId,
        device.token,
        relayFetch(selfSignedOrigin()),
        proof
      );
    } catch {}
  }
  notifyStatus();
}

export function getPairStatus(): PairStatus {
  return {
    relayUrl: getRelayUrl(),
    allowSelfSigned: getRelayAllowSelfSigned(),
    pairing: pairingSession !== null,
    ...(pairingInviteUri ? { inviteUri: pairingInviteUri } : {}),
    ...(pairingExpiresAt ? { pairingExpiresAt } : {}),
    secureStorage: isSecureStorageAvailable(),
    devices: loadDevices().map((d) => {
      const conn = connections.get(d.pairId);
      return {
        pairId: d.pairId,
        deviceName: d.deviceName,
        pairedAt: d.pairedAt,
        relayUrl: d.relayUrl,
        connected: conn?.ws?.readyState === 1,
        phoneOnline: conn?.phoneOnline ?? false,
        transport: conn?.direct.transport() ?? 'relay',
        ...(conn?.phoneOnline && conn.rttMs != null ? { rttMs: conn.rttMs } : {}),
      };
    }),
  };
}

// ── 连接与重连 ────────────────────────────────────────────────────────

function openConnection(device: PairedDevice): void {
  const existing = connections.get(device.pairId);
  if (existing) {
    existing.closed = true;
    existing.ioEpoch++;
    if (existing.timer) clearTimeout(existing.timer);
    existing.heartbeat?.stop();
    existing.heartbeat = null;
    existing.direct.close();
    try {
      existing.ws?.close();
    } catch {}
  }
  const conn: Connection = {
    device,
    contentKey: fromBase64Url(device.contentKey),
    ws: null,
    heartbeat: null,
    dropRelay: null,
    direct: null as unknown as DirectLink,
    phoneOnline: false,
    rttMs: null,
    phoneVisible: true,
    attempt: 0,
    timer: null,
    closed: false,
    generation: 0,
    ioEpoch: 0,
    receiveQueue: Promise.resolve(),
    sendQueue: Promise.resolve(),
    signalQueue: Promise.resolve(),
    remoteParts: createRemotePartAssembler(),
    remoteBinaryParts: createRemoteBinaryPartAssembler({ codec: nodeFrameCodec }),
    remoteWindow: new AdaptiveFlowController((frame) => sendRemoteFrame(conn, frame), {
      initialWindowBytes: 512 * 1024,
    }),
    remoteGzip: false,
    remoteV2: false,
    relayOnlyUntil: 0,
    drain: new RelayDrain(),
    drainNonce: 0,
    replay: createFrameReplay(
      (key, payload, nonce) =>
        conn.remoteV2
          ? sealFrameV2(key, payload, { nonce, codec: nodeFrameCodec })
          : sealFrame(key, payload, nonce),
      (key, frame) => openFrame(key, frame, { codec: nodeFrameCodec })
    ),
  };
  conn.direct = new DirectLink({
    role: 'host',
    factory: PAIR_DIRECT_ENABLED && isDirectPeerAvailable() ? mainDirectPeerFactory : null,
    iceServers: PAIR_STUN_SERVERS,
    // 信令只走中继：绕过 send() 的出口选择
    sendSignal: (signal) => void sendViaRelay(conn, signal),
    onFrame: (frame) => enqueueFrame(conn, frame, conn.generation, conn.ioEpoch),
    onTransportChange: (transport) => {
      conn.rttMs = null;
      conn.remoteWindow.forgetRtt();
      if (transport === 'relay') conn.drain.cancel();
      // 直连掉了且中继也不在：两条路都没了才算离线，转系统推送
      if (transport === 'relay' && conn.ws?.readyState !== 1) conn.phoneOnline = false;
      notifyStatus();
    },
    onRtt: (ms) => {
      conn.rttMs = ms;
      conn.remoteWindow.noteRtt(ms);
      notifyStatus();
    },
    onResync: () => {
      sendHostMeta(conn);
    },
    onDiagnostic: (line) => console.log(`[pair] ${device.deviceName}: ${line}`),
  });
  connections.set(device.pairId, conn);
  connect(conn);
}

function connect(conn: Connection): void {
  if (conn.closed) return;
  const generation = ++conn.generation;
  const base = toWebSocketUrl(dialRelayUrl(conn.device.relayUrl));
  const url = `${base}/v1/pair/${encodeURIComponent(conn.device.pairId)}?role=host&token=${encodeURIComponent(conn.device.token)}`;
  void openPairRelayWebSocket(url, { selfSignedOrigin: selfSignedOrigin() })
    .then((ws) => attachHostSocket(conn, ws, generation))
    .catch(() => {
      if (!conn.closed && conn.generation === generation) scheduleReconnect(conn);
    });
}

function resetConnectionRuntime(conn: Connection): void {
  conn.ioEpoch++;
  conn.remoteParts.clear();
  conn.remoteBinaryParts.clear();
  conn.remoteWindow.reset();
  conn.remoteGzip = false;
  conn.remoteV2 = false;
  remoteLinkDown(conn.device.pairId);
  conn.receiveQueue = Promise.resolve();
  conn.sendQueue = Promise.resolve();
  conn.signalQueue = Promise.resolve();
}

function attachHostSocket(conn: Connection, ws: WebSocket, generation: number): void {
  if (conn.closed || conn.generation !== generation) {
    try {
      ws.close();
    } catch {}
    return;
  }
  ws.binaryType = 'arraybuffer';
  conn.ws = ws;

  let settled = false;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let openedAt = 0;
  const closed = (code: number | null): void => {
    if (settled) return;
    settled = true;
    if (connectTimer) clearTimeout(connectTimer);
    if (conn.closed || conn.generation !== generation || conn.ws !== ws) return;
    console.log(
      `[pair] ${conn.device.deviceName}: relay ${code === null ? 'dead' : `closed ${code}`}${openedAt ? ` after ${Math.round((Date.now() - openedAt) / 1000)}s` : ''}`
    );
    conn.heartbeat?.stop();
    conn.heartbeat = null;
    conn.ws = null;
    conn.dropRelay = null;
    conn.drain.cancel();
    if (conn.direct.transport() !== 'direct') {
      conn.phoneOnline = false;
      resetConnectionRuntime(conn);
    }
    /*
     * 1008 = 中继判定凭据已失效。三种中继在对端解绑后只发裸 1008（不带证明），凭据又只在这台中继上有效，
     * 保留它没有用处；而每次重连都会先 open 再 1008，退避被清零，会变成零间隔重连风暴。
     */
    if (code === 1008) {
      dropRevoked(conn);
      return;
    }
    notifyStatus();
    scheduleReconnect(conn);
  };
  const drop = (): void => {
    try {
      ws.close();
    } catch {}
    closed(null);
  };
  conn.dropRelay = drop;
  conn.heartbeat = attachHeartbeat(ws, drop, (ms) => {
    if (conn.direct.transport() === 'relay') {
      conn.rttMs = ms;
      conn.remoteWindow.noteRtt(ms);
      notifyStatus();
    }
  });
  connectTimer = setTimeout(() => {
    if (isConnectStuck(ws.readyState, RELAY_CONNECT_TIMEOUT_MS)) drop();
  }, RELAY_CONNECT_TIMEOUT_MS);

  ws.onopen = () => {
    if (connectTimer) clearTimeout(connectTimer);
    openedAt = Date.now();
    conn.attempt = 0;
    if (conn.direct.transport() === 'relay') conn.remoteWindow.forgetRtt();
    notifyStatus();
  };

  ws.onmessage = (event) => {
    if (conn.closed || conn.generation !== generation || conn.ws !== ws) return;
    if (typeof event.data === 'string') {
      try {
        const control = JSON.parse(event.data) as { type?: string };
        if (control.type === 'peer-joined') {
          conn.replay.peerReset();
          conn.relayOnlyUntil = Date.now() + RESET_RELAY_ONLY_MS;
          conn.drain.cancel();
          conn.phoneOnline = true;
          conn.phoneVisible = true;
          conn.direct.peerOnline(true);
          if (conn.direct.transport() !== 'direct') {
            resetConnectionRuntime(conn);
          }
          sendHostMeta(conn);
          notifyStatus();
        } else if (control.type === 'peer-left') {
          conn.phoneOnline = false;
          conn.direct.peerOnline(false);
          if (conn.direct.transport() !== 'direct') resetConnectionRuntime(conn);
          notifyStatus();
        } else if (control.type === 'revoked') {
          void verifyRevocationProof(conn.contentKey, control, {
            pairId: conn.device.pairId,
            nonce: conn.replay.localChallenge(),
          }).then((ok) => {
            if (conn.closed || conn.generation !== generation) return;
            if (ok) {
              dropRevoked(conn);
            } else {
              console.warn(
                `[pair] ${conn.device.deviceName}: rejected unauthenticated plaintext revoked frame`
              );
            }
          });
        }
      } catch {}
      return;
    }
    enqueueFrame(conn, new Uint8Array(event.data as ArrayBuffer), generation, conn.ioEpoch);
  };

  ws.onclose = (event) => closed(event.code);

  ws.onerror = () => {
    try {
      ws.close();
    } catch {}
  };
}

/** 断开并忘记某台设备（本端解绑与对端解绑共用） */
function forgetDevice(pairId: string): void {
  remoteLinkRevoked(pairId);
  const conn = connections.get(pairId);
  if (conn) {
    conn.closed = true;
    conn.ioEpoch++;
    if (conn.timer) clearTimeout(conn.timer);
    conn.heartbeat?.stop();
    conn.heartbeat = null;
    conn.direct.close();
    try {
      conn.ws?.close();
    } catch {}
    conn.ws = null;
    connections.delete(pairId);
  }
  clearPushSubscription(pairId);
  saveDevices(loadDevices().filter((d) => d.pairId !== pairId));
}

function dropRevoked(conn: Connection): void {
  forgetDevice(conn.device.pairId);
  notifyStatus();
}

function scheduleReconnect(conn: Connection): void {
  if (conn.closed) return;
  if (conn.timer) clearTimeout(conn.timer);
  const delay = backoffDelay(conn.attempt++);
  conn.timer = setTimeout(() => connect(conn), delay);
}

// ── 收：解密 + 白名单 + 路由至远程桌面隧道 ─────────────────────────────

function connectionCurrent(conn: Connection, generation: number, ioEpoch: number): boolean {
  return !conn.closed && conn.generation === generation && conn.ioEpoch === ioEpoch;
}

function enqueueFrame(
  conn: Connection,
  frame: Uint8Array,
  generation: number,
  ioEpoch: number
): void {
  const task = conn.receiveQueue.then(async () => {
    if (!connectionCurrent(conn, generation, ioEpoch)) return;
    await handleFrame(conn, frame, generation, ioEpoch);
  });
  conn.receiveQueue = task.catch((error) => {
    console.warn('[pair] receive failed', error);
  });
}

async function handleFrame(
  conn: Connection,
  frame: Uint8Array,
  generation: number,
  ioEpoch: number
): Promise<void> {
  let payload: unknown;
  try {
    payload = await conn.replay.open(conn.contentKey, frame);
  } catch {
    console.warn('[pair] frame decrypt failed, dropped');
    return;
  }
  if (payload === undefined) return;
  if (!connectionCurrent(conn, generation, ioEpoch)) return;
  if (conn.replay.takeHello()) void send(conn, { type: 'replay-hello' } as HostToPhone);
  if (isReplayHello(payload)) {
    if ((payload as { drained?: unknown }).drained === conn.replay.localChallenge())
      releaseRelayOnly(conn);
    return;
  }
  if (!conn.phoneOnline) {
    conn.phoneOnline = true;
    notifyStatus();
  }
  if (isRemotePart(payload)) {
    const assembled = conn.remoteParts.push(payload);
    if (assembled === null || isRemotePart(assembled) || isRemoteBinaryPart(assembled)) return;
    payload = assembled;
  } else if (isRemoteBinaryPart(payload)) {
    const assembled = await conn.remoteBinaryParts.push(payload);
    if (assembled === null || isRemotePart(assembled) || isRemoteBinaryPart(assembled)) return;
    payload = assembled;
  }
  const parsed = parsePhoneCommand(payload);
  if (!parsed.ok) {
    console.warn(`[pair] command rejected: ${parsed.error}`);
    return;
  }
  const command = parsed.command;
  switch (command.type) {
    case 'snapshot':
      if (command.v2 === true) conn.remoteV2 = true;
      sendHostMeta(conn);
      break;
    case 'push-subscribe':
      setPushSubscription(conn.device.pairId, command.subscription);
      break;
    case 'push-unsubscribe':
      clearPushSubscription(conn.device.pairId);
      break;
    case 'presence':
      conn.phoneVisible = command.visible;
      break;
    case 'direct-offer':
    case 'direct-ice':
    case 'direct-close':
      conn.direct.handleSignal(command);
      break;
    case 'probe':
      // 测速必须走中继，走直连会测到 DC 而不是中继路径
      void enqueueSend(conn, { type: 'probe-ack', nonce: command.nonce }, true);
      break;
    case 'probe-ack':
      if (conn.drain.ack(command.nonce)) conn.relayOnlyUntil = 0;
      break;
    case 'link-diagnostics':
      for (const drop of command.drops) {
        console.log(formatLinkDropLog(conn.device.deviceName, drop));
      }
      break;
    case 'revoked': {
      const ok = await verifyRevocationProof(conn.contentKey, command.proof, {
        pairId: conn.device.pairId,
        nonce: conn.replay.localChallenge(),
      });
      if (!connectionCurrent(conn, generation, ioEpoch)) return;
      if (ok) {
        dropRevoked(conn);
      } else {
        console.warn(
          `[pair] ${conn.device.deviceName}: rejected E2E revoked frame with invalid proof`
        );
      }
      return;
    }
    case 'rpc-hello':
      if (command.seq !== undefined) conn.remoteWindow.dropPrefix(`rpc:${command.cid}:`);
      conn.remoteWindow.unblock();
      await handleRemoteCommand(remoteLink(conn.device.pairId), command);
      return;
    case 'rpc-bye':
      conn.remoteWindow.dropPrefix(`rpc:${command.cid}:`);
      await handleRemoteCommand(remoteLink(conn.device.pairId), command);
      return;
    case 'rpc-invoke':
    case 'rpc-send':
    case 'asset-get':
      await handleRemoteCommand(remoteLink(conn.device.pairId), command);
      return;
    case 'remote-ack':
      conn.remoteGzip = command.gzip === true;
      if (command.v2 === true) conn.remoteV2 = true;
      conn.remoteWindow.ack(command.bytes);
      return;
    case 'part':
    case 'bpart':
      return;
  }
}

// ── 发：加密下行 ──────────────────────────────────────────────────────

async function sendNow(
  conn: Connection,
  message: HostToPhone | DirectSignal,
  relayOnly: boolean,
  generation: number,
  ioEpoch: number
): Promise<boolean> {
  if (!connectionCurrent(conn, generation, ioEpoch)) return false;
  if (
    relayOnly
      ? conn.ws?.readyState !== 1
      : conn.direct.transport() !== 'direct' && conn.ws?.readyState !== 1
  ) {
    return false;
  }
  try {
    const frame = await conn.replay.seal(conn.contentKey, message);
    if (!connectionCurrent(conn, generation, ioEpoch)) return false;
    // 中继对超过 1MB 的帧直接丢弃且不通知发送方：本地拦下并留痕，别白发（直连同限，分片上限对齐）
    if (frame.byteLength >= 1_000_000) {
      console.warn(`[pair] frame ${frame.byteLength}B over relay limit, dropped locally`);
      return false;
    }
    // 直连优先；背压/刚好断掉/peer-joined 重放保护窗口内走中继。信令始终只走中继。
    const forceRelay = relayOnly || (Date.now() < conn.relayOnlyUntil && conn.ws?.readyState === 1);
    const isBulkFrame =
      message.type === 'part' ||
      message.type === 'bpart' ||
      message.type === 'gzip' ||
      message.type === 'asset';
    if (!forceRelay && conn.direct.send(frame, isBulkFrame ? { bulk: true } : undefined))
      return true;
    return sendFrameViaRelay(conn, frame);
  } catch (error) {
    console.warn('[pair] send failed', error);
    return false;
  }
}

function enqueueSend(
  conn: Connection,
  message: HostToPhone | DirectSignal,
  relayOnly: boolean
): Promise<boolean> {
  const generation = conn.generation;
  const ioEpoch = conn.ioEpoch;
  // 信令与测速回包插到尚未封帧的积压之前；replay 计数在 seal 内同步自增，乱序在对端窗口内
  const lane =
    message.type === 'probe-ack' || message.type.startsWith('direct-')
      ? 'signalQueue'
      : 'sendQueue';
  const task = conn[lane].then(() => sendNow(conn, message, relayOnly, generation, ioEpoch));
  conn[lane] = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}

/** 手机已改走直连：下行同样先排空中继再切，避免后发的帧越过还在中继上的帧 */
function releaseRelayOnly(conn: Connection): void {
  if (Date.now() >= conn.relayOnlyUntil || conn.ws?.readyState !== 1) return;
  if (conn.direct.transport() !== 'direct' || conn.drain.pending) return;
  const nonce = ++conn.drainNonce;
  void enqueueSend(conn, { type: 'probe', nonce }, true);
  const drained = conn.drain.start(nonce);
  conn.sendQueue = conn.sendQueue.then(async () => {
    await drained;
  });
}

function send(conn: Connection, message: HostToPhone): Promise<boolean> {
  return enqueueSend(conn, message, false);
}

/** 进房 / snapshot / 切链时下发 host-info 与推送公钥 */
function sendHostMeta(conn: Connection): void {
  const directReady = PAIR_DIRECT_ENABLED && isDirectPeerAvailable();
  const capabilities: HostCapability[] = directReady ? ['direct-v1', 'frame-v2'] : ['frame-v2'];
  void send(conn, {
    type: 'host-info',
    hostname: os.hostname(),
    appVersion: app.getVersion(),
    capabilities,
    ...(directReady ? { iceServers: PAIR_STUN_SERVERS } : {}),
    remoteDesktop: true,
  });
  const vapidPublicKey = getVapidPublicKey();
  if (vapidPublicKey) {
    void send(conn, { type: 'push-config', vapidPublicKey });
  }
}

/**
 * 远程桌面下行：按 pairId 取当前连接（重连后 conn 对象可能已换代），超限消息切片。
 */
function remoteLink(pairId: string): RemoteLink {
  return {
    pairId,
    get gzip() {
      return connections.get(pairId)?.remoteGzip === true;
    },
    get v2() {
      return connections.get(pairId)?.remoteV2 === true;
    },
    send(message) {
      const conn = connections.get(pairId);
      if (!conn) return;
      // 手机已离开中继、直连也不在：发出去没人收。挂起远端 renderer（帧已在其保留窗口，续上时补发）
      if (!conn.phoneOnline && conn.direct.transport() !== 'direct') {
        remoteLinkDown(pairId);
        return;
      }
      const group = bulkGroupOf(message);
      if (conn.remoteV2) {
        const rawBytes =
          'bin' in message && message.bin instanceof Uint8Array
            ? message.bin.byteLength + 512
            : Buffer.byteLength(JSON.stringify(message));
        if (rawBytes <= REMOTE_BIN_PART_BYTES) sendRemoteFrame(conn, message);
        else sendRemoteBinaryParts(conn, message, group);
        return;
      }
      const json = JSON.stringify(message);
      const skipGzip = message.type === 'asset' && isIncompressibleMime(message.mime);
      if (conn.remoteGzip && !skipGzip && json.length >= REMOTE_GZIP_MIN_CHARS) {
        const { generation, ioEpoch } = conn;
        void gzipAsync(Buffer.from(json))
          .then((buf) => {
            if (!connectionCurrent(conn, generation, ioEpoch)) return;
            const b64 = buf.toString('base64');
            if (b64.length + 24 < json.length) {
              sendRemoteMessage(conn, { type: 'gzip' as const, data: b64 }, group);
            } else {
              sendRemoteMessage(conn, message, group);
            }
          })
          .catch((error) => console.warn('[pair] remote frame dropped', error));
      } else {
        sendRemoteMessage(conn, message, group);
      }
    },
  };
}

function bulkGroupOf(message: HostToPhone): string | undefined {
  if (
    (message.type === 'rpc-event' || message.type === 'rpc-result') &&
    typeof message.seq === 'number'
  ) {
    return `rpc:${message.cid}:${message.seq}`;
  }
  // 不编号的实时画面帧：新帧到来时清掉队里还没发出的旧帧
  if (message.type === 'rpc-event') return `live:${message.cid}:${message.ch}`;
  if (message.type === 'rpc-batch') {
    const first = message.frames[0];
    return first ? `rpc:${first.cid}:batch:${first.seq ?? 0}` : undefined;
  }
  if (message.type === 'asset') return `asset:${message.id}`;
  return undefined;
}

function sendRemoteBinaryParts(conn: Connection, message: HostToPhone, group?: string): void {
  const { generation, ioEpoch } = conn;
  void splitRemoteBinaryFrame(message, randomUUID, { codec: nodeFrameCodec })
    .then((frames) => {
      if (!connectionCurrent(conn, generation, ioEpoch)) return;
      if (group && frames.some((frame) => frame.type === 'bpart')) {
        conn.remoteWindow.dropGroup(group);
      }
      for (const frame of frames) {
        if (frame.type === 'bpart') conn.remoteWindow.push(frame, frame.bin.byteLength, group);
        else sendRemoteFrame(conn, frame);
      }
    })
    .catch((error) => console.warn('[pair] remote binary frame dropped', error));
}

function sendRemoteMessage(conn: Connection, message: HostToPhone, group?: string): void {
  try {
    const frames = splitRemoteFrame(message, randomUUID);
    if (group && frames.some((frame) => frame.type === 'part')) {
      conn.remoteWindow.dropGroup(group);
    }
    for (const frame of frames) {
      if (frame.type === 'part') conn.remoteWindow.push(frame, frame.data.length, group);
      else sendRemoteFrame(conn, frame);
    }
  } catch (error) {
    console.warn('[pair] remote frame dropped', error);
  }
}

function sendRemoteFrame(conn: Connection, frame: HostToPhone): void {
  const bulkPart = frame.type === 'part' || frame.type === 'bpart';
  const relayOnly = bulkPart && !conn.direct.hasBulk?.() && conn.ws?.readyState === 1;
  void enqueueSend(conn, frame, relayOnly);
}

function sendFrameViaRelay(conn: Connection, frame: Uint8Array): boolean {
  const ws = conn.ws;
  if (ws?.readyState !== 1) return false;
  ws.send(new Uint8Array(frame).slice().buffer as ArrayBuffer);
  return true;
}

/** 直连信令只能走中继（直连未建/已坏时信令就是为了修它） */
async function sendViaRelay(conn: Connection, message: DirectSignal): Promise<void> {
  await enqueueSend(conn, message, true);
}

// ── 后台推送与休眠保活 ────────────────────────────────────────────────

const approvalPushNotifications = new ApprovalNotificationGate();

/** 插件通知推手机：与会话事件同口径，只推离线或在后台、已订阅推送的设备 */
export function pushToBackgroundPhones(payload: PushPayload): void {
  for (const conn of connections.values()) {
    if (conn.phoneOnline && conn.phoneVisible) continue;
    if (!hasPushSubscription(conn.device.pairId)) continue;
    void sendPush(conn.device.pairId, payload);
  }
}

/** agentHost 事件出口：维护休眠保活，并向离线/后台的已订阅手机发系统推送 */
export function forwardAgentEvent(event: RendererAgentEvent): void {
  const shouldNotify = approvalPushNotifications.observe(event);
  runningTaskIds = applyPairPowerTaskEvent(runningTaskIds, event);
  syncPowerBlocker();
  if (!shouldNotify) return;
  const e = event as {
    type: string;
    sessionId?: string;
    identity?: { sessionId?: string };
  };
  const flatSessionId = e.identity?.sessionId ?? e.sessionId;
  let workContinues: boolean | undefined;
  const turnUnfinished = () => {
    workContinues ??=
      e.type === 'turn-completed' && flatSessionId !== undefined
        ? workContinuesAfterTurn(flatSessionId)
        : false;
    return workContinues;
  };
  for (const conn of connections.values()) {
    if (conn.phoneOnline && conn.phoneVisible) continue;
    if (!hasPushSubscription(conn.device.pairId)) continue;
    const payload = buildPushPayload(
      e,
      resolvePushSessionTitle(flatSessionId),
      readNotifyMainAgentOnly(),
      flatSessionId ? isSessionMuted(flatSessionId) : false,
      turnUnfinished()
    );
    if (payload) void sendPush(conn.device.pairId, payload);
  }
}

/** 父会话名下仍未结束的子代理 Run。与会话 status 共用同一把锁，空列表释放该会话的租约。 */
export function notePairPowerSubagents(sessionId: string, runIds: readonly string[]): void {
  runningTaskIds = applyPairPowerSubagentRuns(runningTaskIds, sessionId, runIds);
  syncPowerBlocker();
}
