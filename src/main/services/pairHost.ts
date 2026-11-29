import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import {
  attachHeartbeat,
  backoffDelay,
  buildPairLink,
  type CatalogEntry,
  createFrameReplay,
  createRemoteBinaryPartAssembler,
  createRemotePartAssembler,
  DEFAULT_RELAY_URL,
  DirectLink,
  type DirectSignal,
  type FrameReplay,
  fromBase64Url,
  type Heartbeat,
  type HostAppearance,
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
  type PairScope,
  type PairSyncCursor,
  type PhoneToHost,
  type ProjectEntry,
  type ProjectGroupEntry,
  type ProviderEntry,
  pollHostPairing,
  RELAY_CONNECT_TIMEOUT_MS,
  REMOTE_BIN_PART_BYTES,
  REMOTE_GZIP_MIN_CHARS,
  type RemoteBinaryPartAssembler,
  type RemotePartAssembler,
  revokePairing,
  sealFrame,
  sealFrameV2,
  shouldReplaceOnNudge,
  splitRemoteBinaryFrame,
  splitRemoteFrame,
  startHostPairing,
  type TerminalPalette,
  toBase64Url,
  toWebSocketUrl,
} from '@enso/pair';
import { app, powerMonitor, powerSaveBlocker } from '@platform';
import {
  catalogSyncFingerprint,
  channelsForMetaPush,
  forgetGuestSyncMeta,
  guestMetaChannels,
  mergeStableMeta,
  type PairMetaFingerprints,
  pairJsonFingerprint,
  planProviderEmit,
  providerChannelsToSend,
  providersSyncFingerprint,
  rememberStableMeta,
  shouldRelayPairSnapshot,
  slimCatalogForPhone,
  slimProjectsForPhone,
} from '@shared/pair/metaSync';
import { normalizeTimelinePrefs, type PairTimelinePrefs } from '@shared/pair/timelinePrefs';
import { hasPendingReminder, rootIdOfReminder } from '@shared/reminders';
import type {
  AgentSpawnRequest,
  ApprovalDecision,
  AttachedImage,
  RendererAgentEvent,
} from '@shared/types/agent';
import type {
  PairCreatedSession,
  PairQueueAction,
  PairSessionConfig,
  PairStatus,
} from '@shared/types/pair';
import {
  readPersistedConversation,
  readTrayPreventDisplaySleep,
  readTraySleepPolicy,
} from '../ipc/settings';
// 会话命令一律走 agentBridge（身份解析留在 ipc/agent.ts），这里只留无需身份的 snapshot。
import { requestSnapshot, setPinnedSessions } from './agentHost';
import { ApprovalNotificationGate } from './approvalNotificationGate';
import { MacosSystemSleepAssertion } from './macosSystemSleepAssertion';
import { readNotifyMainAgentOnly } from './notifyPolicy';
import type { BotSessionAccess } from './pairBotFrames';
import { builtinRelayUrl, dialRelayUrl, publicRelayUrl } from './pairBuiltinRelay';
import { PAIR_DIRECT_ENABLED, PAIR_STUN_SERVERS } from './pairDirectConfig';
import { isDirectPeerAvailable, mainDirectPeerFactory, preloadDirectPeer } from './pairDirectPeer';
import { nodeFrameCodec } from './pairFrameCodec';
import { currentPageAnswer, priorCursorAnswer } from './pairHistoryFrames';
import { flushChangedMeta, requestPairMeta } from './pairMetaFlush';
import { startPairNetworkWatch } from './pairNetworkWatch';
import {
  botCommandError,
  checkSetModel,
  checkSpawn,
  narrowSnapshot,
  parsePhoneCommand,
  type SpawnWhitelist,
  shouldForward,
  sliceHistory,
} from './pairPolicy';
import {
  applyPairPowerTaskEvent,
  powerSaveBlockerKind,
  shouldHoldPairPowerKeepAlive,
} from './pairPowerKeepAlive';
import { type PairProjectDeps, pairProjectReply } from './pairProjects';
import { seedRelayHostCache } from './pairRelayLookup';
import { openPairRelayWebSocket } from './pairRelayOpen';
import { PairReplayLog } from './pairReplay';
import { commandAllowedForScope, deviceScope, scopeRejection, setScopeInList } from './pairScope';
import {
  isSecureStorageAvailable,
  loadDevices,
  loadRelayHostCache,
  loadRelayUrl,
  renameDevice as renameInList,
  saveDevices,
  saveRelayUrl,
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
import { BulkWindow } from './remoteRenderer/bulkWindow';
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
 * 同一未答 sync 的重复订阅在这个窗口内视为同一批突发（socket onopen 与 peer-joined 抢跑），
 * 只打一次 worker。窗口外的重复订阅（手机每 10s 的定时重试）必须重新要快照：
 * 首轮请求可能丢在 resume/spawn 线上，只能靠重试自愈。
 */
const SYNC_BURST_DEDUPE_MS = 1_500;

/**
 * 手机第二屏 host：跑在 main，不依赖窗口焦点。
 * 连中继（每台已配对设备一条 WSS）、解密白名单命令打进 agentHost、
 * 加密下发 agent 事件与目录。中继只见密文。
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

interface Connection {
  device: PairedDevice;
  contentKey: Uint8Array;
  ws: WebSocket | null;
  heartbeat: Heartbeat | null;
  /** 立即拆掉当前中继链并走重连，不等 close 事件（半开链的 close 可能永不到达） */
  dropRelay: (() => void) | null;
  /** WebRTC 直连：业务帧优先出口；信令与在线态仍走中继 */
  direct: DirectLink;
  /** 手机当前订阅的会话（null = 列表页，不收正文） */
  subscribedId: string | null;
  sinceIndex?: number;
  /** 待应答的 history 分页请求（beforeIndex）；下一个 snapshot 事件到达时切片发回 */
  pendingHistory?: number;
  /** 手机 subscribe 已点名会话快照；桌面自发 snapshot 不转 */
  pendingSnapshot?: boolean;
  pendingSync?: {
    sessionId: string;
    requestId: string;
    revision: number;
    answered?: boolean;
  };
  /** 上一次为未答 sync 要快照的时刻：只有突发窗口内的重复订阅才不再要 */
  syncAskedAt?: number;
  syncRevision: number;
  syncLiveRevision?: number;
  /** 该连接用过 session-sync；之后 live 事件带 cursor，不受 pendingSync 应答影响 */
  syncCapable?: boolean;
  /** 已下发 meta 各通道指纹；相同内容不重发 */
  sentMeta?: PairMetaFingerprints;
  metaDirty: boolean;
  metaSending: boolean;
  metaEpoch?: number;
  providersSentFp?: string;
  providersSentAt?: number;
  /** 窗口内没发出的模型表：到点补推，不能把新指纹提前记成已同步 */
  providersRetry?: NodeJS.Timeout | null;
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
  /** 远程桌面上行大帧的分片重组 */
  remoteParts: RemotePartAssembler;
  /** 远程桌面/配对 v2 二进制大帧的分片重组 */
  remoteBinaryParts: RemoteBinaryPartAssembler;
  /** 远程桌面下行大帧的流控窗口 */
  remoteWindow: BulkWindow<HostToPhone>;
  /** 浏览器声明能解 gzip：大帧压缩后再发（桌面上行常是瓶颈） */
  remoteGzip: boolean;
  /** 对端支持二进制加密帧 v2 */
  remoteV2: boolean;
  /** 对端是完整模式（进房 snapshot 声明）：不推手机版目录/事件，跨重连保留，下次 snapshot 改写 */
  deskGuest: boolean;
  /** peer-joined 后短时间内仅走中继，避开直连抢先于重放重置到达 */
  relayOnlyUntil: number;
  /** 直连和中继共用：一帧只封一次 */
  replay: FrameReplay;
}

const connections = new Map<string, Connection>();
const stableMetaByPair = new Map<string, PairMetaFingerprints>();
const sentProviderFp = new Map<string, string>();
const replayLog = new PairReplayLog();
let pairingSession: HostPairSession | null = null;
let pairingTimer: NodeJS.Timeout | null = null;
let pairingInviteUri: string | null = null;
let pairingExpiresAt: number | null = null;
let onStatusChange: (() => void) | null = null;
/** 请渲染层恢复某会话（手机订阅历史会话时用） */
let onResumeRequest: ((sessionId: string) => void) | null = null;
let onSessionCreated: ((session: PairCreatedSession) => void) | null = null;
/** 手机改会话模型/推理档位：renderer 应用到会话 store（与桌面选择器同一路径） */
let onSessionConfig: ((config: PairSessionConfig) => void) | null = null;
/** 手机操作排队消息：队列只存于 renderer store，不能走 agentBridge（会绕过 store 失配） */
let onQueueAction: ((action: PairQueueAction) => void) | null = null;

/** renderer 推上来的目录快照（会话标题/项目/provider 只在 renderer 有） */
let catalog: CatalogEntry[] = [];
/**
 * renderer 是否已推过至少一次目录。为 false 时上面的空初值不是真目录，不得下发：
 * host 重启时对端已在房里，peer-joined 先于 renderer 首次 push，空目录会让对端误判幽灵会话。
 */
let catalogReady = false;
let pinnedOrder: string[] = [];
let projects: ProjectEntry[] = [];
let projectGroups: ProjectGroupEntry[] = [];
let providers: ProviderEntry[] = [];
/** false：还没有一份可下发的模型表（OAuth 暂态空列表不能当真） */
let providersSettled = false;
/** 桌面外观偏好，随目录下发给手机作为默认值 */
let theme: HostAppearance = 'system';
/** 桌面终端配色（bash 输出用），随外观一起下发 */
let terminal: TerminalPalette | undefined;
let terminalFontFamily: string | undefined;
let compactReadOnlyTools = true;
let expandLiveEdits = true;
let timelinePrefs: PairTimelinePrefs = normalizeTimelinePrefs({});
/** 剥密前的完整项目路径映射，用于 spawn 反查 cwd */
let whitelist: SpawnWhitelist = { projects: [], providers: [] };

export function setPairStatusListener(listener: () => void): void {
  onStatusChange = listener;
}

export function setPairResumeListener(listener: (sessionId: string) => void): void {
  onResumeRequest = listener;
}

/**
 * 手机侧只持有裸 sessionId，而 agentHost 的会话命令已收紧为 exact identity（带 generation）。
 * 身份解析与 spawn 准入属于策略，留在 ipc/agent.ts；pairHost 只做传输，通过此桥调用。
 * 未注入或解析不出身份时一律 fail-closed，不降级成按 sessionId 盲发。
 */
export interface PairAgentBridge {
  prompt(sessionId: string, text: string, images?: AttachedImage[]): void;
  steer(sessionId: string, text: string, images?: AttachedImage[]): void;
  abort(sessionId: string): void;
  respondApproval(sessionId: string, requestId: string, decision: ApprovalDecision): void;
  respondAsk(sessionId: string, requestId: string, answer: string): void;
  spawn(request: AgentSpawnRequest): Promise<{ ok: boolean; error?: string }>;
  /** 跨代分页读取（旧代 jsonl 由 Main 推导与校验边界） */
  readPriorGenerationPage?(
    sessionId: string,
    cursor: { genIndex: number; beforeIndex?: number }
  ): Promise<
    | { ok: true; entries: unknown[]; cursor: { genIndex: number; beforeIndex?: number } | null }
    | { ok: false; code: 'not-found' | 'unavailable'; error: string }
  >;
  /** 返回某会话最近旧代的起始游标；未换代返回 null */
  priorGenerationInitialCursor?(sessionId: string): { genIndex: number } | null;
  /** 会话树里还有活：子代理 / coworker 在跑或等你、后台命令在跑（回合结束后也可能） */
  backgroundWorkRunning?(sessionId: string): boolean;
}

let agentBridge: PairAgentBridge | null = null;

export function setPairAgentBridge(bridge: PairAgentBridge): void {
  agentBridge = bridge;
}

/** 会话树里还有活（无渲染器时 headless 目录据此补 backgroundRunning） */
export function pairBackgroundWorkRunning(sessionId: string): boolean {
  return agentBridge?.backgroundWorkRunning?.(sessionId) === true;
}

/** 回合结束时会话还没收尾：树里还有活，或挂着未到点的 remind_me。此时不推「完成」 */
function workContinuesAfterTurn(sessionId: string): boolean {
  if (pairBackgroundWorkRunning(sessionId)) return true;
  return hasPendingReminder(readSessionReminders(rootIdOfReminder(sessionId)), Date.now());
}

export function setPairSessionCreatedListener(
  listener: (session: PairCreatedSession) => void
): void {
  onSessionCreated = listener;
}

export function setPairSessionConfigListener(listener: (config: PairSessionConfig) => void): void {
  onSessionConfig = listener;
}

export function setPairQueueActionListener(listener: (action: PairQueueAction) => void): void {
  onQueueAction = listener;
}

export type PairBotCommand = Extract<
  PhoneToHost,
  {
    type:
      | 'bot-catalog-request'
      | 'bot-send'
      | 'bot-chat-open'
      | 'bot-timeline'
      | 'bot-stop'
      | 'bot-new-session'
      | 'bot-thread-create'
      | 'bot-thread-select'
      | 'bot-retry'
      | 'bot-inbox-request'
      | 'bot-inbox-dismiss'
      | 'bot-artifacts'
      | 'bot-artifact-image';
  }
>;
export type PairReply = (message: HostToPhone) => Promise<boolean>;

/**
 * Bot 模式挂点（ipc/pairBots 注入）：pairHost 只做传输。
 * Bot 成员会话不在 renderer 会话表里，订阅时由它判定放行与快照来源。
 */
export interface PairBotPort {
  handle(pairId: string, command: PairBotCommand, reply: PairReply): Promise<void>;
  /** 进房/重同步：补推 Bot 目录 */
  resync(pairId: string, reply: PairReply): void;
  sessionAccess(sessionId: string): BotSessionAccess;
  /** worker 无投影的 Bot 会话：由会话文件合成 snapshot 事件 */
  coldSnapshot(sessionId: string): Promise<RendererAgentEvent | null>;
  /** 推送标题：Bot 会话不在目录里 */
  sessionTitle(sessionId: string): string | undefined;
  observe(event: RendererAgentEvent): void;
}

let botPort: PairBotPort | null = null;

export function setPairBotPort(port: PairBotPort | null): void {
  botPort = port;
}

let projectDeps: PairProjectDeps = {};

export function setPairProjectDeps(deps: PairProjectDeps): void {
  projectDeps = deps;
}

/** 发给所有在线手机（Bot 事件/目录广播） */
export function broadcastPairFrame(message: HostToPhone): void {
  for (const conn of connections.values()) {
    if (conn.phoneOnline) void send(conn, message);
  }
}

export function isPairSessionRunning(sessionId: string): boolean {
  return runningTaskIds.has(sessionId);
}

/** 订阅/分页要快照：Bot 会话不走 renderer 恢复，冷会话由 Bot 层合成快照 */
function snapshotForPhone(sessionId: string, resume: boolean): void {
  const access = botPort?.sessionAccess(sessionId) ?? 'none';
  if (access === 'deny') return;
  if (access === 'cold') {
    void botPort
      ?.coldSnapshot(sessionId)
      .then((event) => {
        if (event) forwardSnapshot(event);
      })
      .catch((error) => console.warn('[pair] bot session snapshot failed', error));
    return;
  }
  if (access === 'none' && resume) onResumeRequest?.(sessionId);
  requestSnapshot(sessionId);
}

let powerBlockerId: number | null = null;
let powerBlockerKind: ReturnType<typeof powerSaveBlockerKind> | null = null;
const macosSystemSleepAssertion = new MacosSystemSleepAssertion();
let runningTaskIds = new Set<string>();

/**
 * 按托盘休眠策略持锁。默认屏幕仍可熄；打开「不休眠时阻止息屏」后改挡息屏。
 * macOS 再加 caffeinate -i -s（阻止息屏时含 -d）。合盖仍可能被系统强制睡。
 */
function syncPowerBlocker(): void {
  const preventDisplaySleep = readTrayPreventDisplaySleep();
  const shouldBlock = shouldHoldPairPowerKeepAlive(readTraySleepPolicy(), runningTaskIds.size);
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

function notifyStatus(): void {
  syncPowerBlocker();
  syncPinnedSessions();
  onStatusChange?.();
}

/** 手机在线且订阅中的会话不参与 worker 闲置回收（回收了手机就收不到投影了） */
function syncPinnedSessions(): void {
  const ids: string[] = [];
  for (const conn of connections.values()) {
    if (!conn.closed && conn.phoneOnline && conn.subscribedId) ids.push(conn.subscribedId);
  }
  setPinnedSessions('pair', ids);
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
  // 先装好 WebRTC 原生模块再进房：host-info 的能力声明在首次 meta 推送就要确定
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
    conn.syncRevision++;
    if (conn.timer) clearTimeout(conn.timer);
    if (conn.providersRetry) clearTimeout(conn.providersRetry);
    conn.heartbeat?.stop();
    conn.heartbeat = null;
    conn.direct.close();
    try {
      conn.ws?.close();
    } catch {}
  }
  connections.clear();
  replayLog.invalidateAll();
  syncPowerBlocker();
}

// ── 配对 ──────────────────────────────────────────────────────────────

// undefined = 尚未从磁盘读过；null = 读过且没有自定义值，用默认
let relayUrlOverride: string | null | undefined;

export function getRelayUrl(): string {
  const builtin = builtinRelayUrl();
  if (builtin) return builtin;
  if (relayUrlOverride === undefined) relayUrlOverride = loadRelayUrl();
  return relayUrlOverride ?? DEFAULT_RELAY_URL;
}

export function setRelayUrl(url: string): void {
  relayUrlOverride = url.trim() ? url.trim() : null;
  saveRelayUrl(relayUrlOverride);
}

/** 配对码有效期，与中继侧 PAIR_TTL_MS 保持一致 */
const PAIRING_TTL_MS = 60_000;

/** 生成一次性密钥对 + 中继登记，返回 QR 内容；随后轮询等待手机认领 */
export async function startPairing(): Promise<{ ok: boolean; inviteUri?: string; error?: string }> {
  cancelPairing();
  try {
    const relay = getRelayUrl();
    pairingSession = await startHostPairing(dialRelayUrl(relay));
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
      const result = await pollHostPairing(session);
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

export function setDeviceScope(pairId: string, scope: PairScope): { ok: boolean; error?: string } {
  const list = loadDevices();
  if (!list.some((d) => d.pairId === pairId)) return { ok: false, error: 'device not found' };
  const next = setScopeInList(list, pairId, scope);
  saveDevices(next);
  const conn = connections.get(pairId);
  const updated = next.find((d) => d.pairId === pairId);
  if (conn && updated) {
    conn.device = updated;
    // host-info 指纹含 readOnly，变了即重发给在线手机
    requestMeta(conn);
  }
  // 降为只读即收回远程桌面：已接入的浏览器 renderer 立刻失效
  if (scope === 'read') remoteLinkRevoked(pairId);
  notifyStatus();
  return { ok: true };
}

export async function revokeDevice(pairId: string): Promise<void> {
  const device = loadDevices().find((d) => d.pairId === pairId);
  forgetDevice(pairId);
  if (device) {
    try {
      await revokePairing(dialRelayUrl(device.relayUrl), pairId, device.token);
    } catch {}
  }
  notifyStatus();
}

export function getPairStatus(): PairStatus {
  return {
    relayUrl: getRelayUrl(),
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
        scope: deviceScope(d),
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
    existing.syncRevision++;
    if (existing.timer) clearTimeout(existing.timer);
    if (existing.providersRetry) clearTimeout(existing.providersRetry);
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
    subscribedId: null,
    metaDirty: false,
    metaSending: false,
    phoneOnline: false,
    rttMs: null,
    phoneVisible: true,
    attempt: 0,
    timer: null,
    closed: false,
    generation: 0,
    ioEpoch: 0,
    syncRevision: 0,
    receiveQueue: Promise.resolve(),
    sendQueue: Promise.resolve(),
    remoteParts: createRemotePartAssembler(),
    remoteBinaryParts: createRemoteBinaryPartAssembler({ codec: nodeFrameCodec }),
    remoteWindow: new BulkWindow((frame) => sendRemoteFrame(conn, frame)),
    remoteGzip: false,
    remoteV2: false,
    deskGuest: false,
    relayOnlyUntil: 0,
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
      // 直连掉了且中继也不在：两条路都没了才算离线，转系统推送
      if (transport === 'relay' && conn.ws?.readyState !== 1) conn.phoneOnline = false;
      notifyStatus();
    },
    onRtt: (ms) => {
      conn.rttMs = ms;
      notifyStatus();
    },
    // 切通道的瞬间旧通道在途帧可能丢：目录类重推，会话正文由手机自己 subscribe 补
    onResync: () => {
      // 直连打开不是新进房：catalog 指纹还在就别再打一遍 14kB 瘦目录
      resyncGuestMeta(conn, false);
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
  void openPairRelayWebSocket(url)
    .then((ws) => attachHostSocket(conn, ws, generation))
    .catch(() => {
      if (!conn.closed && conn.generation === generation) scheduleReconnect(conn);
    });
}

function clearConnectionSubscription(conn: Connection): void {
  conn.ioEpoch++;
  conn.syncRevision++;
  conn.remoteParts.clear();
  conn.remoteBinaryParts.clear();
  conn.remoteWindow.reset();
  conn.remoteGzip = false;
  conn.remoteV2 = false;
  remoteLinkDown(conn.device.pairId);
  conn.receiveQueue = Promise.resolve();
  conn.sendQueue = Promise.resolve();
  conn.subscribedId = null;
  conn.sinceIndex = undefined;
  conn.pendingSnapshot = undefined;
  conn.pendingHistory = undefined;
  conn.pendingSync = undefined;
  conn.syncLiveRevision = undefined;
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

  // 半开死链的 close 事件可能永不到达：心跳判死后直接走关闭路径，幂等防双跑
  let settled = false;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let openedAt = 0;
  const closed = (code: number | null): void => {
    if (settled) return;
    settled = true;
    if (connectTimer) clearTimeout(connectTimer);
    if (conn.closed || conn.generation !== generation || conn.ws !== ws) return;
    // 留痕：半开死链只能靠心跳发现，诊断时要知道桌面到中继断了多久、怎么断的
    console.log(
      `[pair] ${conn.device.deviceName}: relay ${code === null ? 'dead' : `closed ${code}`}${openedAt ? ` after ${Math.round((Date.now() - openedAt) / 1000)}s` : ''}`
    );
    conn.heartbeat?.stop();
    conn.heartbeat = null;
    conn.ws = null;
    conn.dropRelay = null;
    // 直连还活着就不算手机离线：业务帧继续走 DataChannel（直连再掉时由 onTransportChange 补置离线）
    if (conn.direct.transport() !== 'direct') {
      conn.phoneOnline = false;
      clearConnectionSubscription(conn);
    }
    // 1008 = 中继明确告知凭据已失效（解绑时下发，或带失效凭据重连时下发）。
    // 不能只看「连不上」就放弃，那是正常的网络波动，仍需重连。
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
      notifyStatus();
    }
  });
  // 心跳只管 OPEN：握手卡住（固定 IP 链路 headersTimeout 为 0）时靠这里拆链重连
  connectTimer = setTimeout(() => {
    if (isConnectStuck(ws.readyState, RELAY_CONNECT_TIMEOUT_MS)) drop();
  }, RELAY_CONNECT_TIMEOUT_MS);

  ws.onopen = () => {
    if (connectTimer) clearTimeout(connectTimer);
    openedAt = Date.now();
    conn.attempt = 0;
    notifyStatus();
  };

  ws.onmessage = (event) => {
    if (conn.closed || conn.generation !== generation || conn.ws !== ws) return;
    if (typeof event.data === 'string') {
      // 中继明文控制帧
      try {
        const control = JSON.parse(event.data) as { type?: string };
        if (control.type === 'peer-joined') {
          conn.replay.peerReset();
          conn.relayOnlyUntil = Date.now() + RESET_RELAY_ONLY_MS;
          conn.phoneOnline = true;
          conn.phoneVisible = true;
          conn.direct.peerOnline(true);
          // 中继重连期间直连一直在用：订阅没断过，不清
          if (conn.direct.transport() !== 'direct') {
            clearConnectionSubscription(conn);
          }
          // 进房重推 catalog；providers 等低频通道按指纹跳过
          resyncGuestMeta(conn);
          notifyStatus();
        } else if (control.type === 'peer-left') {
          conn.phoneOnline = false;
          conn.direct.peerOnline(false);
          if (conn.direct.transport() !== 'direct') clearConnectionSubscription(conn);
          notifyStatus();
        } else if (control.type === 'revoked') {
          // 手机端解除了配对：连凭据一起清掉，否则设置页会一直挂着一个连不上的设备
          dropRevoked(conn);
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
  stableMetaByPair.delete(pairId);
  sentProviderFp.delete(pairId);
  remoteLinkRevoked(pairId);
  const conn = connections.get(pairId);
  if (conn) {
    conn.closed = true;
    conn.ioEpoch++;
    conn.syncRevision++;
    if (conn.timer) clearTimeout(conn.timer);
    if (conn.providersRetry) clearTimeout(conn.providersRetry);
    conn.heartbeat?.stop();
    conn.heartbeat = null;
    conn.direct.close();
    try {
      conn.ws?.close();
    } catch {}
    conn.ws = null;
    connections.delete(pairId);
  }
  // 设备忘掉，推送订阅也一并清：避免继续向已解绑的手机发通知
  clearPushSubscription(pairId);
  saveDevices(loadDevices().filter((d) => d.pairId !== pairId));
}

/** 配对已被对端解除：清干净并通知渲染层，不再重连 */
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

// ── 收：解密 + 白名单 + 打进 agentHost ─────────────────────────────────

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

function isCurrentSync(conn: Connection, revision: number, sessionId: string): boolean {
  return (
    conn.syncRevision === revision &&
    conn.subscribedId === sessionId &&
    conn.pendingSync?.revision === revision
  );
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
  if (isReplayHello(payload)) return;
  // 解密成功才证明当前连接的手机仍在房间里，旧队列不能复活已关闭连接。
  if (!conn.phoneOnline) {
    conn.phoneOnline = true;
    notifyStatus();
  }
  // 远程桌面大帧分片：只有可操作设备能用，只读设备的分片直接丢，免得被拿来占内存
  if (isRemotePart(payload)) {
    if (deviceScope(conn.device) !== 'operate') return;
    const assembled = conn.remoteParts.push(payload);
    if (assembled === null || isRemotePart(assembled) || isRemoteBinaryPart(assembled)) return;
    payload = assembled;
  } else if (isRemoteBinaryPart(payload)) {
    if (deviceScope(conn.device) !== 'operate') return;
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
  if (!commandAllowedForScope(deviceScope(conn.device), command.type)) {
    console.warn(`[pair] command rejected: ${command.type} needs operate scope`);
    void send(conn, scopeRejection(command));
    return;
  }
  if ('sessionId' in command && command.sessionId) {
    const error = botCommandError(
      command.type,
      (botPort?.sessionAccess(command.sessionId) ?? 'none') !== 'none'
    );
    if (error) {
      console.warn(`[pair] command rejected: ${error}`);
      return;
    }
  }
  switch (command.type) {
    case 'prompt':
      agentBridge?.prompt(command.sessionId, command.text, command.images);
      break;
    case 'steer':
      agentBridge?.steer(command.sessionId, command.text, command.images);
      break;
    case 'abort':
      agentBridge?.abort(command.sessionId);
      break;
    case 'approval-respond':
      agentBridge?.respondApproval(command.sessionId, command.requestId, command.decision);
      break;
    case 'ask-respond':
      agentBridge?.respondAsk(command.sessionId, command.requestId, command.answer);
      break;
    case 'subscribe': {
      if (command.sessionId && botPort?.sessionAccess(command.sessionId) === 'deny') {
        console.warn('[pair] subscribe rejected: bot mode disabled');
        return;
      }
      const waiting =
        Boolean(command.sessionId) &&
        Boolean(command.sync) &&
        conn.pendingSync !== undefined &&
        !conn.pendingSync.answered &&
        conn.pendingSync.sessionId === command.sessionId &&
        Date.now() - (conn.syncAskedAt ?? 0) < SYNC_BURST_DEDUPE_MS;
      const revision = ++conn.syncRevision;
      conn.subscribedId = command.sessionId;
      conn.sinceIndex = command.sync ? undefined : command.sinceIndex;
      // 换了订阅，旧会话的分页请求作废
      conn.pendingHistory = undefined;
      conn.pendingSnapshot = undefined;
      conn.syncLiveRevision = undefined;
      if (command.sessionId && command.sync) {
        const sessionId = command.sessionId;
        const replay = command.sync.cursor
          ? replayLog.replay(sessionId, command.sync.cursor)
          : null;
        conn.syncCapable = true;
        conn.pendingSync = {
          sessionId,
          requestId: command.sync.requestId,
          revision,
        };
        if (replay) {
          void send(
            conn,
            {
              type: 'session-sync',
              sessionId,
              requestId: command.sync.requestId,
              cursor: replay.cursor,
              mode: 'replay',
              fromSeq: replay.fromSeq,
              events: replay.events,
            },
            () => isCurrentSync(conn, revision, sessionId)
          );
          conn.pendingSync.answered = true;
          conn.syncLiveRevision = revision;
        } else if (!waiting) {
          conn.syncAskedAt = Date.now();
          snapshotForPhone(sessionId, true);
        }
      } else if (command.sessionId) {
        // 历史会话在 worker 里没有投影，先请渲染层恢复（与桌面点开会话同路径）。
        conn.pendingSync = undefined;
        conn.pendingSnapshot = true;
        snapshotForPhone(command.sessionId, true);
      } else {
        conn.pendingSync = undefined;
      }
      // 切换订阅后目录要重裁（cwd/排队/目标只挂当前会话）
      requestMeta(conn);
      break;
    }
    case 'snapshot':
      // 只要目录；会话正文走 subscribe。peer-joined 已经 forget 过 catalog，
      // 这里再 forget 会把刚发出的 14kB 瘦目录再打一遍。
      conn.deskGuest = command.desk === true;
      if (command.v2 === true) conn.remoteV2 = true;
      resyncGuestMeta(conn, false);
      break;
    case 'set-model': {
      const check = checkSetModel(command, whitelist);
      if (!check.ok) {
        console.warn(`[pair] set-model rejected: ${check.error}`);
        return;
      }
      onSessionConfig?.(command);
      break;
    }
    case 'set-reasoning':
    case 'set-thinking':
      // 结构已校验；store 的 setReasoning/setThinking 自带「已启动会话即时下发」逻辑
      onSessionConfig?.(command);
      break;
    case 'enqueue':
    case 'queue-remove':
    case 'queue-update':
    case 'queue-send-now':
    case 'queue-interrupt-send':
    case 'goal-pause':
    case 'goal-resume':
    case 'goal-clear':
    case 'goal-set':
    case 'compact':
    case 'rewind':
    case 'retry':
    case 'task-stop':
    case 'subagent-stop':
      // 结构已校验；交 renderer 的会话 store / electronAPI（与桌面同一路径）
      onQueueAction?.(command);
      break;
    case 'history': {
      // 只服务当前订阅会话：其它会话的正文本就不该下发
      if (command.sessionId !== conn.subscribedId) return;
      const revision = conn.syncRevision;
      const subscribedId = conn.subscribedId;
      const rawCursor = command.cursor;
      const validCursor =
        rawCursor &&
        typeof rawCursor.genIndex === 'number' &&
        Number.isInteger(rawCursor.genIndex) &&
        rawCursor.genIndex >= 0 &&
        (rawCursor.beforeIndex === undefined ||
          (typeof rawCursor.beforeIndex === 'number' &&
            Number.isInteger(rawCursor.beforeIndex) &&
            rawCursor.beforeIndex >= 0))
          ? {
              genIndex: rawCursor.genIndex,
              ...(rawCursor.beforeIndex !== undefined
                ? { beforeIndex: rawCursor.beforeIndex }
                : {}),
            }
          : null;
      const readPage = agentBridge?.readPriorGenerationPage;
      if (validCursor && readPage) {
        const current = () => conn.syncRevision === revision && conn.subscribedId === subscribedId;
        void priorCursorAnswer(subscribedId, validCursor, (cursor) =>
          readPage(subscribedId, cursor)
        ).then((frame) => send(conn, frame, current));
        break;
      }
      conn.pendingHistory = command.beforeIndex;
      snapshotForPhone(command.sessionId, false);
      break;
    }
    case 'bot-catalog-request':
    case 'bot-send':
    case 'bot-chat-open':
    case 'bot-timeline':
    case 'bot-stop':
    case 'bot-new-session':
    case 'bot-thread-create':
    case 'bot-thread-select':
    case 'bot-retry':
    case 'bot-inbox-request':
    case 'bot-inbox-dismiss':
    case 'bot-artifacts':
    case 'bot-artifact-image':
      // 发送可能要等 spawn：不卡本连接的收帧队列
      void botPort
        ?.handle(conn.device.pairId, command, (message) => send(conn, message))
        .catch((error) => console.warn('[pair] bot command failed', error));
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
    case 'host-dirs':
    case 'project-add':
      void pairProjectReply(command, projectDeps)
        .then((reply) => {
          if (connectionCurrent(conn, generation, ioEpoch)) void send(conn, reply);
        })
        .catch((error) => console.warn('[pair] project command failed', error));
      break;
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
    case 'spawn': {
      const check = checkSpawn(command, whitelist);
      if (!check.ok) {
        console.warn(`[pair] spawn rejected: ${check.error}`);
        return;
      }
      const result = (await agentBridge?.spawn({
        sessionId: command.sessionId,
        providerId: command.providerId,
        modelId: command.modelId,
        cwd: check.resolved.cwd,
        ...(command.presetId ? { presetId: command.presetId } : {}),
        ...(command.approvalMode ? { approvalMode: command.approvalMode } : {}),
        ...(command.autoRejectApprovals ? { autoRejectApprovals: true } : {}),
        ...(command.reasoningEnabled ? { reasoningEnabled: true } : {}),
        ...(command.thinkingLevel ? { thinkingLevel: command.thinkingLevel } : {}),
      })) ?? { ok: false, error: 'pair agent bridge is not wired' };
      if (!connectionCurrent(conn, generation, ioEpoch)) return;
      if (!result.ok) {
        console.warn(`[pair] spawn failed: ${result.error}`);
        break;
      }
      conn.syncRevision++;
      conn.pendingSync = undefined;
      conn.syncLiveRevision = undefined;
      conn.subscribedId = command.sessionId;
      /*
       * 会话已在 worker 侧起来，但 renderer 的 store 里没有它——桌面列表看不到，
       * 且它的 agent 事件会因「未知会话」被直接丢弃。这里请 renderer 补登记。
       */
      onSessionCreated?.({
        sessionId: command.sessionId,
        projectId: command.projectId,
        providerId: command.providerId,
        modelId: command.modelId,
        reasoningEnabled: command.reasoningEnabled ?? false,
        ...(command.thinkingLevel ? { thinkingLevel: command.thinkingLevel } : {}),
        ...(command.presetId ? { presetId: command.presetId } : {}),
        ...(command.approvalMode ? { approvalMode: command.approvalMode } : {}),
        ...(command.autoRejectApprovals ? { autoRejectApprovals: true } : {}),
      });
      break;
    }
  }
  syncPinnedSessions();
}

// ── 发：加密下行 ──────────────────────────────────────────────────────

type SendGuard = () => boolean;

async function sendNow(
  conn: Connection,
  message: HostToPhone | DirectSignal,
  relayOnly: boolean,
  generation: number,
  ioEpoch: number,
  guard?: SendGuard
): Promise<boolean> {
  if (!connectionCurrent(conn, generation, ioEpoch) || (guard && !guard())) return false;
  if (
    relayOnly
      ? conn.ws?.readyState !== 1
      : conn.direct.transport() !== 'direct' && conn.ws?.readyState !== 1
  ) {
    return false;
  }
  if (!relayOnly && message.type === 'providers') {
    const fp = providersSyncFingerprint(message.providers);
    if (sentProviderFp.get(conn.device.pairId) === fp) return true;
    sentProviderFp.set(conn.device.pairId, fp);
  }
  const releaseProviderFp = (): void => {
    if (!relayOnly && message.type === 'providers') sentProviderFp.delete(conn.device.pairId);
  };
  try {
    const frame = await conn.replay.seal(conn.contentKey, message);
    if (!connectionCurrent(conn, generation, ioEpoch) || (guard && !guard())) {
      releaseProviderFp();
      return false;
    }
    // 中继对超过 1MB 的帧直接丢弃且不通知发送方：本地拦下并留痕，别白发（直连同限，分片上限对齐）
    if (frame.byteLength >= 1_000_000) {
      console.warn(`[pair] frame ${frame.byteLength}B over relay limit, dropped locally`);
      releaseProviderFp();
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
    const ok = sendFrameViaRelay(conn, frame);
    if (!ok) releaseProviderFp();
    return ok;
  } catch (error) {
    releaseProviderFp();
    console.warn('[pair] send failed', error);
    return false;
  }
}

function enqueueSend(
  conn: Connection,
  message: HostToPhone | DirectSignal,
  relayOnly: boolean,
  guard?: SendGuard
): Promise<boolean> {
  const generation = conn.generation;
  const ioEpoch = conn.ioEpoch;
  const task = conn.sendQueue.then(() =>
    sendNow(conn, message, relayOnly, generation, ioEpoch, guard)
  );
  conn.sendQueue = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}

function send(conn: Connection, message: HostToPhone, guard?: SendGuard): Promise<boolean> {
  return enqueueSend(conn, message, false, guard);
}

/**
 * 远程桌面下行：按 pairId 取当前连接（重连后 conn 对象可能已换代），超限消息切片。
 * 分片（大资源/大结果）经流控窗口发出，且优先走中继：连发 MB 级数据会塞满 DataChannel，
 * 直连探活超时被判坏重建，在途分片随之丢失；中继是 TCP，不受影响。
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
      // 压缩是异步的，可能与后续小帧换序：rpc 帧浏览器按 seq 重排，资源按 id 对应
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
  // WebRTC 已建立独立 pair-bulk 通道时允许分片走直连（背压打满自动回落中继），避免大帧强绕中继造成 seq 乱序缺口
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

function requestMeta(conn: Connection): void {
  requestPairMeta(conn, sendMeta);
}

function scheduleProvidersResync(conn: Connection, delayMs: number): void {
  if (conn.closed || conn.providersRetry) return;
  conn.providersRetry = setTimeout(() => {
    conn.providersRetry = null;
    if (conn.closed || !conn.phoneOnline) return;
    requestMeta(conn);
  }, delayMs);
}

/** 进房重发目录/项目/模型表/推送配置。 */
function resyncGuestMeta(conn: Connection, forgetCatalog = true): void {
  if (forgetCatalog && !conn.metaSending) {
    conn.sentMeta = forgetGuestSyncMeta(conn.sentMeta);
    const next = forgetGuestSyncMeta(stableMetaByPair.get(conn.device.pairId));
    if (next) stableMetaByPair.set(conn.device.pairId, next);
    else stableMetaByPair.delete(conn.device.pairId);
    sentProviderFp.delete(conn.device.pairId);
    conn.providersSentFp = undefined;
    conn.providersSentAt = undefined;
  }
  requestMeta(conn);
  if (!conn.deskGuest) botPort?.resync(conn.device.pairId, (message) => send(conn, message));
}

async function sendMeta(conn: Connection): Promise<void> {
  const appearance = {
    type: 'appearance' as const,
    theme,
    ...(terminal ? { terminal } : {}),
    ...(terminalFontFamily ? { terminalFontFamily } : {}),
    compactReadOnlyTools,
    expandLiveEdits,
    ...timelinePrefs,
  };
  const vapidPublicKey = getVapidPublicKey();
  const directReady = PAIR_DIRECT_ENABLED && isDirectPeerAvailable();
  const capabilities: HostCapability[] = directReady ? ['direct-v1', 'frame-v2'] : ['frame-v2'];
  const hostInfo = {
    hostname: os.hostname(),
    appVersion: app.getVersion(),
    capabilities,
    ...(directReady ? { iceServers: PAIR_STUN_SERVERS } : {}),
    ...(deviceScope(conn.device) === 'read'
      ? { readOnly: true as const }
      : { remoteDesktop: true as const }),
  };
  const catalogEntries = slimCatalogForPhone(catalog, conn.subscribedId);
  const projectEntries = slimProjectsForPhone(projects);
  const next: PairMetaFingerprints = {
    catalog: catalogSyncFingerprint(catalogEntries, pinnedOrder),
    projects: pairJsonFingerprint({ projects: projectEntries, groups: projectGroups }),
    ...(providersSettled ? { providers: providersSyncFingerprint(providers) } : {}),
    appearance: pairJsonFingerprint(appearance),
    pushConfig: pairJsonFingerprint(vapidPublicKey),
    hostInfo: pairJsonFingerprint(hostInfo),
  };
  // renderer 尚未推过目录时扣下 renderer-owned 通道（catalog/projects/providers/appearance）：
  // host 重启后 guest 往往已在房里，peer-joined 先于 renderer 首推到达，空 catalog 当真目录发出去
  // 会让 guest 把仍在订阅的会话误判为幽灵。被扣下的通道不进 next，flushChangedMeta 只记实际发出的。
  const last = mergeStableMeta(stableMetaByPair.get(conn.device.pairId), conn.sentMeta);
  const providerPlan =
    next.providers && !conn.deskGuest
      ? planProviderEmit(conn.providersSentFp, conn.providersSentAt, next.providers, Date.now())
      : ({ kind: 'unchanged' } as const);
  const emit = providerChannelsToSend(
    guestMetaChannels(channelsForMetaPush(last, next, catalogReady), conn.deskGuest),
    providerPlan
  );
  if (emit.deferMs !== undefined) scheduleProvidersResync(conn, emit.deferMs);
  const allowed = new Set(emit.channels);
  const remembered = rememberStableMeta(stableMetaByPair.get(conn.device.pairId), allowed, next);
  if (remembered) stableMetaByPair.set(conn.device.pairId, remembered);
  const gated: PairMetaFingerprints = {};
  for (const key of allowed) gated[key] = next[key];
  await flushChangedMeta(
    last,
    gated,
    {
      catalog: () => send(conn, { type: 'catalog', entries: catalogEntries, pinnedOrder }),
      projects: () =>
        send(conn, {
          type: 'projects',
          projects: projectEntries,
          ...(projectGroups.length > 0 ? { groups: projectGroups } : {}),
        }),
      providers: async () => {
        const fp = next.providers ?? providersSyncFingerprint(providers);
        const now = Date.now();
        const plan = planProviderEmit(conn.providersSentFp, conn.providersSentAt, fp, now);
        if (plan.kind === 'unchanged') return true;
        if (plan.kind === 'defer') {
          scheduleProvidersResync(conn, plan.delayMs);
          return false;
        }
        const ok = await send(conn, { type: 'providers', providers });
        if (ok) {
          conn.providersSentFp = fp;
          conn.providersSentAt = now;
          if (conn.providersRetry) {
            clearTimeout(conn.providersRetry);
            conn.providersRetry = null;
          }
        }
        return ok;
      },
      appearance: () => send(conn, appearance),
      pushConfig: () => send(conn, { type: 'push-config', vapidPublicKey }),
      hostInfo: () => send(conn, { type: 'host-info', ...hostInfo }),
    },
    conn
  );
}

interface PairSnapshotSession {
  sessionId?: string;
  identity?: { sessionId?: string; generation?: string };
  messages?: unknown[];
}

function forwardSnapshot(event: RendererAgentEvent): void {
  const full = event as {
    type: string;
    sessions?: PairSnapshotSession[];
    partial?: boolean;
    sessionId?: string;
  };
  const baselines = new Map<string, { cursor: PairSyncCursor; rotated: boolean }>();
  for (const session of full.sessions ?? []) {
    const sessionId = session.identity?.sessionId ?? session.sessionId;
    if (!sessionId) continue;
    const previous = replayLog.cursorOf(sessionId);
    const snapshot = narrowSnapshot({ type: 'snapshot', sessions: [session] }, sessionId) ?? {
      type: 'snapshot' as const,
      sessions: [{ ...session, sessionId }],
    };
    const cursor = replayLog.checkpoint(sessionId, snapshot, session.identity?.generation);
    baselines.set(sessionId, {
      cursor,
      rotated: !previous || previous.epoch !== cursor.epoch,
    });
  }

  for (const conn of connections.values()) {
    if (!conn.phoneOnline || !conn.subscribedId) continue;
    const subscribedId = conn.subscribedId;
    const revision = conn.syncRevision;
    const session = full.sessions?.find(
      (candidate) => (candidate.identity?.sessionId ?? candidate.sessionId) === subscribedId
    );
    const sync = conn.pendingSync;
    if (conn.pendingHistory !== undefined) {
      if (session && Array.isArray(session.messages)) {
        const page = sliceHistory(session.messages, conn.pendingHistory);
        const readPage = agentBridge?.readPriorGenerationPage;
        const answer = currentPageAnswer(
          subscribedId,
          page,
          page.messages.length === 0
            ? (agentBridge?.priorGenerationInitialCursor?.(subscribedId) ?? null)
            : null,
          readPage ? (cursor) => readPage(subscribedId, cursor) : undefined
        );
        const current = () => conn.syncRevision === revision && conn.subscribedId === subscribedId;
        void send(conn, answer.history, current);
        void answer.prior?.then((frame) => {
          if (frame) void send(conn, frame, current);
        });
      }
      conn.pendingHistory = undefined;
      if (!(sync?.sessionId === subscribedId && !sync.answered)) {
        continue;
      }
    }

    const narrowed = narrowSnapshot(full, subscribedId);
    const baseline = baselines.get(subscribedId);
    if (narrowed && baseline && sync?.sessionId === subscribedId && !sync.answered) {
      conn.syncLiveRevision = sync.revision;
      conn.sinceIndex = undefined;
      conn.pendingSnapshot = undefined;
      sync.answered = true;
      void send(
        conn,
        {
          type: 'session-sync',
          sessionId: subscribedId,
          requestId: sync.requestId,
          cursor: baseline.cursor,
          mode: 'snapshot',
          snapshot: narrowed,
        },
        () => isCurrentSync(conn, sync.revision, subscribedId)
      );
      // 首屏/重连时附带旧代游标；当前代不足一页（含 0 条）自动补发上一代尾部窗口避免空屏
      const initialPriorCursor = agentBridge?.priorGenerationInitialCursor?.(subscribedId) ?? null;
      if (initialPriorCursor && !conn.deskGuest) {
        const currentCount = Array.isArray(session?.messages) ? session.messages.length : 0;
        if (currentCount < 8 && agentBridge?.readPriorGenerationPage) {
          void agentBridge
            .readPriorGenerationPage(subscribedId, initialPriorCursor)
            .then((result) => {
              if (!result.ok) return;
              void send(
                conn,
                {
                  type: 'prior-history',
                  sessionId: subscribedId,
                  entries: result.entries,
                  cursor: result.cursor,
                  replace: true,
                },
                () => isCurrentSync(conn, sync.revision, subscribedId)
              );
            })
            .catch(() => {});
        } else {
          void send(
            conn,
            {
              type: 'prior-history',
              sessionId: subscribedId,
              entries: [],
              cursor: initialPriorCursor,
              replace: true,
            },
            () => isCurrentSync(conn, sync.revision, subscribedId)
          );
        }
      }
      continue;
    }

    // 未 spawn：supervisor 回 partial + 空 sessions。这不是读失败，要回空 session-sync
    // 并放行后续 live 事件。无 partial、id 不符、或桌面完整模式保持不应答。
    // 例外：持久化里有 sessionFile 的冷历史会话——subscribe 已同步发了 resume，
    // 真快照马上到，此时回空应答只会让手机先闪一遍空视图再 invalidate 重订阅一轮。
    // 全新会话没有 sessionFile，不受此限。
    if (
      !conn.deskGuest &&
      !narrowed &&
      full.partial === true &&
      full.sessionId === subscribedId &&
      (full.sessions?.length ?? 0) === 0 &&
      typeof readPersistedConversation(subscribedId)?.sessionFile !== 'string' &&
      sync?.sessionId === subscribedId &&
      !sync.answered
    ) {
      const snapshot = {
        type: 'snapshot' as const,
        sessions: [{ sessionId: subscribedId, messages: [] as unknown[], baseIndex: 0 }],
      };
      const cursor = replayLog.checkpoint(subscribedId, snapshot);
      conn.syncLiveRevision = sync.revision;
      conn.sinceIndex = undefined;
      conn.pendingSnapshot = undefined;
      sync.answered = true;
      void send(
        conn,
        {
          type: 'session-sync',
          sessionId: subscribedId,
          requestId: sync.requestId,
          cursor,
          mode: 'snapshot',
          snapshot,
        },
        () => isCurrentSync(conn, sync.revision, subscribedId)
      );
      continue;
    }

    if (baseline?.rotated && conn.syncCapable) {
      void send(
        conn,
        {
          type: 'agent-event',
          event: { type: 'session-invalidated', sessionId: subscribedId },
          cursor: baseline.cursor,
        },
        () => conn.syncRevision === revision && conn.subscribedId === subscribedId
      );
      continue;
    }

    if (!shouldRelayPairSnapshot(conn) || !narrowed) continue;
    // 旧端仍收原 agent-event snapshot；新协议不用 sinceIndex 猜增量。
    conn.sinceIndex = undefined;
    conn.pendingSnapshot = undefined;
    void send(
      conn,
      { type: 'agent-event', event: narrowed },
      () => conn.syncRevision === revision && conn.subscribedId === subscribedId
    );
  }
}

/**
 * 秘书换代后手机端收口：
 * - 补一条 messages-truncated(length 0)：不认 session-rotated 的旧手机 / 旧 iOS 壳也会清空当前代，
 *   新一代从 index 0 写入时不会和旧代残留混排（新手机已把它们挪进旧代，裁剪是空操作）；
 * - 给订阅着的新手机按权威记录重推上一代尾页与游标（replace），只加载过半截历史时也不会缺口。
 */
function afterSessionRotated(event: RendererAgentEvent, sessionId: string): void {
  const identity = (event as { identity?: unknown }).identity;
  forwardAgentEvent({
    type: 'messages-truncated',
    identity,
    seq: (event as { seq?: number }).seq ?? 0,
    length: 0,
  } as unknown as RendererAgentEvent);
  const cursor = agentBridge?.priorGenerationInitialCursor?.(sessionId) ?? null;
  const readPage = agentBridge?.readPriorGenerationPage;
  if (!cursor || !readPage) return;
  for (const conn of connections.values()) {
    if (!conn.phoneOnline || conn.deskGuest || conn.subscribedId !== sessionId) continue;
    const revision = conn.syncRevision;
    const current = () => conn.syncRevision === revision && conn.subscribedId === sessionId;
    void priorCursorAnswer(sessionId, cursor, (next) => readPage(sessionId, next)).then((frame) => {
      if (frame.type === 'prior-history') void send(conn, { ...frame, replace: true }, current);
    });
  }
}

const approvalPushNotifications = new ApprovalNotificationGate();

/** 插件通知推手机：与会话事件同口径，只推离线或在后台、已订阅推送的设备 */
export function pushToBackgroundPhones(payload: PushPayload): void {
  for (const conn of connections.values()) {
    if (conn.phoneOnline && conn.phoneVisible) continue;
    if (!hasPushSubscription(conn.device.pairId)) continue;
    void sendPush(conn.device.pairId, payload);
  }
}

/** agentHost 事件出口：所有会话事件先入日志，再按订阅规则下发。 */
export function forwardAgentEvent(event: RendererAgentEvent): void {
  const shouldNotify = approvalPushNotifications.observe(event);
  runningTaskIds = applyPairPowerTaskEvent(runningTaskIds, event);
  syncPowerBlocker();
  botPort?.observe(event);
  const e = event as {
    type: string;
    sessionId?: string;
    identity?: { sessionId?: string };
    index?: number;
  };
  if (e.type === 'snapshot') {
    forwardSnapshot(event);
    return;
  }
  if (e.type === 'worker-exited') replayLog.invalidateAll();
  const recorded = replayLog.record(event);
  // worker 新格式把会话归属嵌在 identity 里；日志和下行都补扁平 sessionId。
  const flatSessionId = recorded?.sessionId ?? e.identity?.sessionId ?? e.sessionId;
  const outgoingEvent =
    recorded?.event ?? (flatSessionId ? { ...event, sessionId: flatSessionId } : event);
  // 只在要推「完成」时才查：读提醒文件有 IO，每个事件一次足够
  let workContinues: boolean | undefined;
  const turnUnfinished = () => {
    workContinues ??=
      e.type === 'turn-completed' && flatSessionId !== undefined
        ? workContinuesAfterTurn(flatSessionId)
        : false;
    return workContinues;
  };

  for (const conn of connections.values()) {
    // 离线或锁屏/切后台（socket 半开不算离线）都转系统推送，只发通用文案
    if (!conn.phoneOnline || !conn.phoneVisible) {
      if (shouldNotify && hasPushSubscription(conn.device.pairId)) {
        const payload = buildPushPayload(
          e,
          catalog.find((entry) => entry.id === flatSessionId)?.title ??
            (flatSessionId ? botPort?.sessionTitle(flatSessionId) : undefined),
          readNotifyMainAgentOnly(),
          flatSessionId ? isSessionMuted(flatSessionId) : false,
          turnUnfinished()
        );
        if (payload) void sendPush(conn.device.pairId, payload);
      }
      if (!conn.phoneOnline) continue;
    }
    // 完整模式经 renderer 隧道收事件，手机协议这份没人看
    if (conn.deskGuest) continue;
    // snapshot/replay 响应已先入发送队列；在途期间不让被快照覆盖的会话事件抢跑。
    const sync = conn.pendingSync;
    if (sync && flatSessionId === conn.subscribedId && conn.syncLiveRevision !== sync.revision) {
      continue;
    }
    // 时间线被截断：后续同 index 重建的消息必须放行
    if (e.type === 'messages-truncated' && flatSessionId === conn.subscribedId) {
      conn.sinceIndex = undefined;
    }
    if (!shouldForward(e, conn.subscribedId, conn.sinceIndex)) continue;
    const revision = conn.syncRevision;
    const subscribedId = conn.subscribedId;
    void send(
      conn,
      {
        type: 'agent-event',
        event: outgoingEvent,
        ...(conn.syncCapable && recorded && recorded.sessionId === subscribedId
          ? { cursor: recorded.cursor }
          : {}),
      },
      () => conn.syncRevision === revision && conn.subscribedId === subscribedId
    );
  }
  if (e.type === 'session-rotated' && flatSessionId) afterSessionRotated(event, flatSessionId);
}

/** renderer 推来的目录/项目/provider（provider 已剥 apiKey/baseUrl） */
let lastCatalogPayload: Parameters<typeof updatePairCatalog>[0] | null = null;
let catalogSink: ((payload: Parameters<typeof updatePairCatalog>[0]) => void) | null = null;

/** 目录每次变化都交给 sink（无界面宿主据此落盘） */
export function setPairCatalogSink(
  sink: ((payload: Parameters<typeof updatePairCatalog>[0]) => void) | null
): void {
  catalogSink = sink;
}

export function updatePairCatalog(payload: {
  catalog: CatalogEntry[];
  pinnedOrder?: string[];
  projects: ProjectEntry[];
  projectGroups?: ProjectGroupEntry[];
  providers: ProviderEntry[];
  projectPaths: { id: string; path: string }[];
  theme: HostAppearance;
  terminal?: TerminalPalette;
  terminalFontFamily?: string;
  compactReadOnlyTools?: boolean;
  expandLiveEdits?: boolean;
  expandLiveReasoning?: boolean;
  autoCollapseTurns?: boolean;
  collapseCompletedActivity?: boolean;
  collapseLiveActivity?: boolean;
  pinUnfinishedTodos?: boolean;
  /** false：OAuth 暂态空列表，不能覆盖上一份真列表，也不能下发 */
  providersSettled?: boolean;
}): void {
  catalog = payload.catalog;
  catalogReady = true;
  lastCatalogPayload = payload;
  catalogSink?.(payload);
  pinnedOrder = payload.pinnedOrder ?? [];
  projects = payload.projects;
  projectGroups = payload.projectGroups ?? [];
  theme = payload.theme;
  terminal = payload.terminal;
  terminalFontFamily = payload.terminalFontFamily;
  compactReadOnlyTools = payload.compactReadOnlyTools !== false;
  expandLiveEdits = payload.expandLiveEdits !== false;
  timelinePrefs = normalizeTimelinePrefs(payload);
  if (payload.providersSettled !== false) {
    providers = payload.providers;
    providersSettled = true;
  }
  whitelist = {
    projects: payload.projectPaths,
    providers: (payload.providersSettled === false ? providers : payload.providers).map((p) => ({
      id: p.id,
      models: p.models.map((m) => ({ id: m.id })),
    })),
  };
  for (const conn of connections.values()) {
    // 人对端在房才推：readyState 开着但 peer-left 时往 relay 白发且会误记 sentMeta
    if (conn.phoneOnline) requestMeta(conn);
  }
}

export function getPairCatalog(): CatalogEntry[] {
  return catalog;
}

export function getPairProjects(): ProjectEntry[] {
  return projects;
}

export function mutatePairCatalog(mutate: (entries: CatalogEntry[]) => CatalogEntry[]): void {
  if (!catalogReady) return;
  catalog = mutate(catalog);
  if (lastCatalogPayload) {
    lastCatalogPayload = { ...lastCatalogPayload, catalog };
    catalogSink?.(lastCatalogPayload);
  }
  for (const conn of connections.values()) {
    if (conn.phoneOnline) requestMeta(conn);
  }
}
