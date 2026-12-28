import {
  browserWebSocketFactory,
  createHedgedRelaySocket,
  extractRevocationProof,
  HedgedDialError,
  hedgedDial,
  RELAY_CONNECT_TIMEOUT_MS,
  type RelayConnectParams,
  type RelaySocketLike,
  type RelayTransportKind,
  type RelayTransportLane,
} from '@enso/pair';
import { extractPosixError } from './desk/linkDropJournal';

/**
 * iOS 原生壳（WKWebView + NWProtocolQUIC + 本地 Desk HTTP 代理）注入到 `window.__ensoNative` 的桥接契约。
 * 浏览器 / PWA 环境不存在该对象，所有调用自动透明降级为标准 WebSocket / Service Worker / getUserMedia。
 */
export interface EnsoNativeQuicOpenParams {
  id: string;
  host: string;
  port: number;
  alpn: string;
  pairId: string;
  role: 'host' | 'guest';
  token: string;
  relayEpoch?: string;
  sinceRelaySeq?: number;
}

export interface EnsoNativeWsOpenParams {
  id: string;
  url: string;
  staggerMs?: number;
  deadlineMs?: number;
}

export interface EnsoNativeBridge {
  readonly platform: 'ios' | 'android';
  /** 是否具备原生 QUIC 传输能力（iOS Network.framework NWProtocolQUIC） */
  readonly quic?: boolean;
  /** 是否具备原生对冲拨号 WebSocket 能力（iOS HedgedDial + URLSessionWebSocketTask） */
  readonly hedgedWs?: boolean;
  /** 是否由原生壳在本地 loopback 提供 /desk/* 资源代理（替代 WKWebView 中缺失的 SW） */
  readonly deskProxy?: boolean;
  openQuic?(params: EnsoNativeQuicOpenParams): void;
  sendQuicText?(id: string, text: string): void;
  sendQuicBinary?(id: string, lane: RelayTransportLane, base64: string): void;
  closeQuic?(id: string, code?: number, reason?: string): void;
  onQuicOpen?(cb: (id: string) => void): void;
  onQuicControl?(cb: (id: string, text: string) => void): void;
  onQuicBinary?(cb: (id: string, base64: string) => void): void;
  /** 微批二进制帧回调：一次跨桥调用投递同一时间窗内的多帧，降低高频 evalJS 开销 */
  onQuicBinaryBatch?(cb: (id: string, frames: string[]) => void): void;
  onQuicClose?(cb: (id: string, code: number, reason: string) => void): void;
  onQuicDiag?(cb: (id: string, detail: string) => void): void;
  openWs?(params: EnsoNativeWsOpenParams): void;
  sendWsText?(id: string, text: string): void;
  sendWsBinary?(id: string, base64: string): void;
  closeWs?(id: string, code?: number, reason?: string): void;
  onWsOpen?(cb: (id: string) => void): void;
  onWsText?(cb: (id: string, text: string) => void): void;
  onWsBinary?(cb: (id: string, base64: string) => void): void;
  onWsBinaryBatch?(cb: (id: string, frames: string[]) => void): void;
  onWsClose?(cb: (id: string, code: number, reason: string) => void): void;
  onWsDiag?(cb: (id: string, detail: string) => void): void;
  /** 原生 AVFoundation 扫码；用户取消返回 null */
  scanQr?(): Promise<string | null>;
  /** 是否具备原生 APNs 端到端推送能力（iOS UNUserNotificationCenter + NSE 本地解密） */
  readonly push?: boolean;
  /** 申请系统通知权限、拿 APNs token 并用本机共享 Keychain E2E 密钥构造标准 WebPushSubscription */
  subscribePush?(
    vapidPublicKey: string,
    gatewayOrigin: string
  ): Promise<
    | { ok: true; subscription: { endpoint: string; keys: { p256dh: string; auth: string } } }
    | {
        ok: false;
        reason: 'unsupported' | 'permission-denied' | 'service-unreachable' | 'subscribe-failed';
      }
  >;
  /** 原生退订通知并清角标 */
  unsubscribePush?(): void;
  /** 是否具备原生灵动岛与小组件状态同步能力 */
  readonly widgets?: boolean;
  readonly liveActivity?: boolean;
  /** 把会话聚合快照同步给原生 App Group（小组件）与 ActivityKit（灵动岛） */
  updateWidgetState?(snapshot: NativeWidgetSnapshot): void;
  /** 把小组件用的秘书头像图片字节落盘到原生 App Group 容器 */
  saveWidgetAvatar?(fileName: string, base64: string): void;
  /** 回传 /desk/* 资源给原生 LocalDeskProxyServer */
  replyDeskAsset?(reqId: string, status: number, mime: string, bodyBase64: string): void;
  /** 是否具备原生画中画（AVPictureInPictureController）实时对话浮窗 */
  readonly pip?: boolean;
  startPip?(): void;
  stopPip?(): void;
  /** 切到后台时是否自动进入画中画 */
  setPipAuto?(enabled: boolean): void;
  /** 调整画中画窗口纵横比：竖屏大窗 / 方形 / 横屏 */
  setPipAspect?(aspect: NativePipAspect): void;
  /** 把当前对话的精简快照推给原生画中画浮窗 */
  updatePipState?(snapshot: NativePipSnapshot): void;
  onPipState?(cb: (state: NativePipStatus) => void): void;
  /** 是否具备原生系统动作通道（推送快捷动作 / App Intents / Share Extension） */
  readonly systemActions?: boolean;
  onSystemAction?(cb: (action: unknown) => void): void;
  ackSystemAction?(id: string, ok: boolean, error?: string): void;
  /** 是否具备原生系统栏样式控制（状态栏 / 导航栏底色与明暗图标） */
  readonly chrome?: boolean;
  setSystemBarStyle?(style: NativeSystemBarStyle): void;
  /** 是否具备原生后台保活服务（Android ForegroundService） */
  readonly keepAlive?: boolean;
  setKeepAlive?(enabled: boolean): void;
  getKeepAliveStatus?(): Promise<NativeKeepAliveStatus>;
  requestIgnoreBatteryOptimizations?(): void;
  /** 是否具备原生本地通知能力（保活期间不依赖 GMS 直接本地弹通知） */
  readonly localNotify?: boolean;
  postLocalNotification?(payload: NativeLocalNotificationPayload): void;
  clearLocalNotifications?(sessionId?: string): void;
  getNotificationPermission?(): Promise<boolean>;
  requestNotificationPermission?(): Promise<boolean>;
  /** 是否具备原生远程控屏增强（横竖屏锁定 / 沉浸 / 高刷 / 指针捕获 / 硬件按键 / 原生剪贴板 / Activity PiP） */
  readonly remoteScreen?: boolean;
  setScreenOrientation?(mode: NativeScreenOrientation): void;
  setRemoteScreenActive?(active: boolean, opts?: NativeRemoteScreenOptions): void;
  enterScreenPip?(aspect?: { width: number; height: number }): Promise<boolean>;
  exitScreenPip?(): void;
  onScreenPipState?(cb: (active: boolean) => void): void;
  readClipboard?(): Promise<NativeClipboardPayload | null>;
  writeClipboard?(payload: NativeClipboardPayload): Promise<boolean>;
  onNativePointer?(cb: (ev: NativePointerEvent) => void): void;
  onNativeKey?(cb: (ev: NativeKeyEvent) => void): void;
  /** 是否具备应用内 APK 更新能力 */
  readonly appUpdate?: boolean;
  getAppVersion?(): Promise<NativeAppVersion>;
  setUpdateChannel?(channel: NativeUpdateChannel): void;
  checkAppUpdate?(): Promise<NativeAppUpdateInfo>;
  downloadAndInstallUpdate?(opts?: {
    mirrorPrefix?: string;
  }): Promise<{ ok: boolean; error?: string }>;
  onAppUpdateProgress?(cb: (state: NativeAppUpdateProgress) => void): void;
}

export interface NativeSystemBarStyle {
  topColor?: string;
  bottomColor?: string;
  lightStatusBar?: boolean;
  lightNavBar?: boolean;
  immersive?: boolean;
}

export interface NativeKeepAliveStatus {
  enabled: boolean;
  running: boolean;
  ignoringBatteryOptimizations: boolean;
}

export type NativeLocalNotificationKind = 'approval' | 'ask' | 'turn-end' | 'info';

export interface NativeLocalNotificationPayload {
  id?: string;
  sessionId: string;
  kind: NativeLocalNotificationKind;
  title: string;
  body: string;
  actionId?: string;
  actionSummary?: string;
}

export type NativeScreenOrientation = 'auto' | 'landscape' | 'portrait';

export interface NativeRemoteScreenOptions {
  keepScreenOn?: boolean;
  immersive?: boolean;
  highRefreshRate?: boolean;
  capturePointer?: boolean;
  excludeEdgeGestures?: boolean;
}

export interface NativeClipboardPayload {
  text?: string;
  imagePngBase64?: string;
}

export interface NativePointerEvent {
  kind: 'move' | 'down' | 'up' | 'wheel';
  dx?: number;
  dy?: number;
  button?: number;
  deltaX?: number;
  deltaY?: number;
}

export interface NativeKeyEvent {
  type: 'down' | 'up';
  code: string;
  key: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
}

export type NativeUpdateChannel = 'stable' | 'beta';

export interface NativeAppVersion {
  versionName: string;
  versionCode: number;
  channel: NativeUpdateChannel;
}

export interface NativeAppUpdateInfo {
  available: boolean;
  versionName?: string;
  versionCode?: number;
  releaseNotes?: string;
  sizeBytes?: number;
  apkUrl?: string;
  sha256?: string;
  error?: string;
}

export type NativeAppUpdatePhase =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'error';

export interface NativeAppUpdateProgress {
  phase: NativeAppUpdatePhase;
  progress?: number;
  message?: string;
}

export type NativePipAspect = 'portrait' | 'square' | 'landscape';

export interface NativePipStatus {
  supported: boolean;
  active: boolean;
  auto: boolean;
  aspect?: NativePipAspect;
  error?: string | null;
}

export interface NativePipToolStep {
  id: string;
  name: string;
  summary: string;
  state: 'running' | 'ok' | 'error';
  output?: string | null;
}

export interface NativePipTodoSummary {
  done: number;
  total: number;
  current?: string | null;
}

export interface NativePipPendingDetail {
  kind: 'approval' | 'ask';
  title: string;
  summary?: string | null;
}

export interface NativePipMessage {
  id: string;
  role: 'user' | 'assistant' | 'thinking' | 'tool' | 'tool-group' | 'system';
  text: string;
  toolName: string | null;
  toolState?: 'running' | 'ok' | 'error' | null;
  detail?: string | null;
  steps?: NativePipToolStep[] | null;
  stepCount?: number | null;
  isStreaming: boolean;
  isError: boolean;
  /** 整数毫秒 */
  timestamp: number;
}

export interface NativePipSnapshot {
  sessionId: string | null;
  title: string;
  projectName: string;
  /** 旧 App 只认这五个词（未知词画成「已完成」），等后台任务仍报 running、等提醒仍报 idle */
  status: 'running' | 'pending' | 'idle' | 'failed' | 'offline';
  /** 细分：回合已结束、后台任务仍在跑 / 等提醒。新 App 据此显示「等待后台任务」「等待提醒」，旧 App 忽略 */
  activity?: 'background' | 'reminder' | null;
  pendingHint: string | null;
  pendingDetail?: NativePipPendingDetail | null;
  todo?: NativePipTodoSummary | null;
  meta?: string | null;
  theme?: 'dark' | 'light';
  runningCount: number;
  pendingCount: number;
  connectionState: string;
  /** 最多 18 条，旧 → 新 */
  messages: NativePipMessage[];
  /** 整数毫秒 */
  updatedAt: number;
}

export interface NativeWidgetSessionItem {
  id: string;
  title: string;
  projectName: string;
  status: string;
  pendingCount: number;
  unread: boolean;
  /** 由秘书派出、接管或属于秘书自身的会话：展示该秘书的小头像 */
  secretaryName?: string | null;
  secretaryAvatarColor?: string | null;
  secretaryAvatarFile?: string | null;
  secretaryTakenOver?: boolean;
  updatedAt: number;
}

export interface NativeWidgetSecretaryItem {
  id: string;
  name: string;
  avatarColor: string;
  avatarFile?: string | null;
  needsYou: number;
  running: number;
  unread: boolean;
}

export interface NativeWidgetSnapshot {
  deviceLabel: string;
  connectionState: string;
  transport: string;
  rttMs: number | null;
  runningCount: number;
  pendingCount: number;
  unreadCount: number;
  activeTitle: string | null;
  activeProject: string | null;
  activeSessionId: string | null;
  activeStatus: string;
  activeDetail: string | null;
  startedAt: number | null;
  sessions: NativeWidgetSessionItem[];
  /** Desk 模式下按侧栏顺序同步的前 4 个秘书；未收到清单前省略以保留原生上次持久化结果 */
  secretaries?: NativeWidgetSecretaryItem[];
  updatedAt: number;
}

interface QuicEndpoint {
  host: string;
  port: number;
  alpn: string;
}

/** 同一中继的 /healthz QUIC 探测结果缓存（5 分钟内复用） */
const QUIC_PROBE_TTL_MS = 5 * 60_000;
/** 持久化到 localStorage 的 QUIC 端点缓存：冷启动直接跳过串行 /healthz RTT，后台静默刷新 */
const QUIC_PERSIST_CACHE_KEY = 'enso-quic-health-cache-v1';
const QUIC_PERSIST_TTL_MS = 24 * 60 * 60_000;
/** /healthz 网络/解析失败的短缓存：避免冷启动短暂波动把 QUIC 封杀 5 分钟 */
const QUIC_PROBE_FAIL_TTL_MS = 15_000;
/** Happy Eyeballs 并行竞速延迟：QUIC 先跑 450ms，未就绪时并行拉起 WSS 竞速（不先杀 QUIC） */
export const QUIC_RACE_WS_DELAY_MS = 450;
/** Happy Eyeballs 最终兜底超时：100ms+ 蜂窝/跨境网络下 QUIC 握手+开三流最晚 1.5s，超时停掉 QUIC 记冷却 */
export const QUIC_HAPPY_EYEBALLS_MS = 1_500;
/** UDP 被封连续超时后的冷却：期间直接走 WSS，避免每次重连都白等 */
const QUIC_FAILURE_COOLDOWN_MS = 60_000;
/** iOS 冷启/后台唤醒瞬态网络未就绪（ENETDOWN 50 / ENOMEM 12）的短冷却：不因瞬态抖动封杀 QUIC 1 分钟 */
export const QUIC_TRANSIENT_COOLDOWN_MS = 5_000;
const QUIC_BULK_BYTES = 16 * 1024;

/** 只看最终失败原因：等待期诊断里残留的 ENETDOWN 不能把随后的 TLS/握手失败洗成瞬态 */
const TRANSIENT_QUIC_FAILURE =
  /(?:POSIXErrorCode\(rawValue: (?:12|50|51|53)\)|\bposix=(?:12|50|51|53)\b)/;
/**
 * 竞速输家可能已在中继注册：它的握手晚到会把胜者以 4001 顶掉。这段时间内的 4001
 * 是自己顶自己，按普通断线重连，不能让 PairClient 停在「已在其他页面打开」。
 */
export const RACE_REPLACED_GRACE_MS = 5_000;

function isReplacedClose(code: number, reason: string): boolean {
  return code === 4001 || reason === 'replaced';
}

interface RelayHealthInfo {
  at: number;
  endpoint: QuicEndpoint | null;
  apns: boolean;
  ok: boolean;
  reason: string;
}

const endpointCache = new Map<string, RelayHealthInfo>();
const quicCooldownUntil = new Map<string, number>();
let quicConnSeq = 0;

function readPersistedHealth(relayKey: string, now: number): RelayHealthInfo | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(QUIC_PERSIST_CACHE_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, RelayHealthInfo>;
    const entry = map?.[relayKey];
    if (!entry || typeof entry !== 'object' || typeof entry.at !== 'number') return null;
    if (!entry.ok || now - entry.at > QUIC_PERSIST_TTL_MS) return null;
    return entry;
  } catch {
    return null;
  }
}

function writePersistedHealth(relayKey: string, info: RelayHealthInfo): void {
  if (!info.ok) return;
  try {
    if (typeof localStorage === 'undefined') return;
    let map: Record<string, RelayHealthInfo> = {};
    const raw = localStorage.getItem(QUIC_PERSIST_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') map = parsed as Record<string, RelayHealthInfo>;
    }
    map[relayKey] = info;
    // 只保留最近 8 个中继记录
    const keys = Object.keys(map);
    if (keys.length > 8) {
      for (const k of keys
        .sort((a, b) => (map[a]?.at ?? 0) - (map[b]?.at ?? 0))
        .slice(0, keys.length - 8)) {
        delete map[k];
      }
    }
    localStorage.setItem(QUIC_PERSIST_CACHE_KEY, JSON.stringify(map));
  } catch {}
}

export function getNativeBridge(): EnsoNativeBridge | null {
  if (typeof window === 'undefined') return null;
  const direct = (window as unknown as { __ensoNative?: EnsoNativeBridge }).__ensoNative;
  if (direct && typeof direct === 'object') return direct;
  try {
    if (window.top && window.top !== window) {
      const topBridge = (window.top as unknown as { __ensoNative?: EnsoNativeBridge }).__ensoNative;
      if (topBridge && typeof topBridge === 'object') return topBridge;
    }
  } catch {}
  return null;
}

export function isNativeIosApp(): boolean {
  return getNativeBridge()?.platform === 'ios';
}

export function isNativeAndroidApp(): boolean {
  return getNativeBridge()?.platform === 'android';
}

export function isNativeApp(): boolean {
  const platform = getNativeBridge()?.platform;
  return platform === 'ios' || platform === 'android';
}

export function hasNativeDeskProxy(): boolean {
  return Boolean(getNativeBridge()?.deskProxy);
}

export function hasNativeChrome(): boolean {
  const bridge = getNativeBridge();
  return Boolean(bridge?.chrome && typeof bridge.setSystemBarStyle === 'function');
}

const lastBarStyleByBridge = new WeakMap<EnsoNativeBridge, string>();

export function setNativeSystemBarStyle(style: NativeSystemBarStyle): void {
  const bridge = getNativeBridge();
  if (typeof bridge?.setSystemBarStyle !== 'function') return;
  const serialized = JSON.stringify(style);
  if (lastBarStyleByBridge.get(bridge) === serialized) return;
  lastBarStyleByBridge.set(bridge, serialized);
  try {
    bridge.setSystemBarStyle(style);
  } catch {}
}

export function hasNativeKeepAlive(): boolean {
  const bridge = getNativeBridge();
  return Boolean(bridge?.keepAlive && typeof bridge.setKeepAlive === 'function');
}

export function setNativeKeepAlive(enabled: boolean): void {
  const bridge = getNativeBridge();
  if (!bridge?.keepAlive || typeof bridge.setKeepAlive !== 'function') return;
  try {
    bridge.setKeepAlive(enabled);
  } catch {}
}

export async function getNativeKeepAliveStatus(): Promise<NativeKeepAliveStatus | null> {
  const bridge = getNativeBridge();
  if (!bridge?.keepAlive || typeof bridge.getKeepAliveStatus !== 'function') return null;
  try {
    const raw = await bridge.getKeepAliveStatus();
    if (!raw || typeof raw !== 'object') return null;
    return {
      enabled: raw.enabled === true,
      running: raw.running === true,
      ignoringBatteryOptimizations: raw.ignoringBatteryOptimizations === true,
    };
  } catch {
    return null;
  }
}

export function requestNativeIgnoreBatteryOptimizations(): void {
  const bridge = getNativeBridge();
  if (!bridge?.keepAlive || typeof bridge.requestIgnoreBatteryOptimizations !== 'function') return;
  try {
    bridge.requestIgnoreBatteryOptimizations();
  } catch {}
}

export function hasNativeLocalNotify(): boolean {
  const bridge = getNativeBridge();
  return Boolean(bridge?.localNotify && typeof bridge.postLocalNotification === 'function');
}

export function postNativeLocalNotification(payload: NativeLocalNotificationPayload): void {
  const bridge = getNativeBridge();
  if (!bridge?.localNotify || typeof bridge.postLocalNotification !== 'function') return;
  try {
    bridge.postLocalNotification(payload);
  } catch {}
}

export function clearNativeLocalNotifications(sessionId?: string): void {
  const bridge = getNativeBridge();
  if (!bridge?.localNotify || typeof bridge.clearLocalNotifications !== 'function') return;
  try {
    bridge.clearLocalNotifications(sessionId);
  } catch {}
}

export async function getNativeNotificationPermission(): Promise<boolean> {
  const bridge = getNativeBridge();
  if (!bridge?.localNotify || typeof bridge.getNotificationPermission !== 'function') return true;
  try {
    return (await bridge.getNotificationPermission()) === true;
  } catch {
    return true;
  }
}

export async function requestNativeNotificationPermission(): Promise<boolean> {
  const bridge = getNativeBridge();
  if (!bridge?.localNotify || typeof bridge.requestNotificationPermission !== 'function') {
    return true;
  }
  try {
    return (await bridge.requestNotificationPermission()) === true;
  } catch {
    return false;
  }
}

export function hasNativeRemoteScreen(): boolean {
  return Boolean(getNativeBridge()?.remoteScreen);
}

export function hasNativeAppUpdate(): boolean {
  const bridge = getNativeBridge();
  return Boolean(bridge?.appUpdate && typeof bridge.checkAppUpdate === 'function');
}

function normalizeUpdateChannel(raw: unknown): NativeUpdateChannel {
  return raw === 'beta' ? 'beta' : 'stable';
}

export async function getNativeAppVersion(): Promise<NativeAppVersion | null> {
  const bridge = getNativeBridge();
  if (!bridge?.appUpdate || typeof bridge.getAppVersion !== 'function') return null;
  try {
    const raw = await bridge.getAppVersion();
    if (!raw || typeof raw !== 'object') return null;
    const versionName = typeof raw.versionName === 'string' ? raw.versionName : '';
    const versionCode =
      typeof raw.versionCode === 'number' && Number.isFinite(raw.versionCode) ? raw.versionCode : 0;
    if (!versionName) return null;
    return { versionName, versionCode, channel: normalizeUpdateChannel(raw.channel) };
  } catch {
    return null;
  }
}

export function setNativeUpdateChannel(channel: NativeUpdateChannel): void {
  const bridge = getNativeBridge();
  if (!bridge?.appUpdate || typeof bridge.setUpdateChannel !== 'function') return;
  try {
    bridge.setUpdateChannel(channel);
  } catch {}
}

export async function checkNativeAppUpdate(): Promise<NativeAppUpdateInfo | null> {
  const bridge = getNativeBridge();
  if (!bridge?.appUpdate || typeof bridge.checkAppUpdate !== 'function') return null;
  try {
    const raw = await bridge.checkAppUpdate();
    if (!raw || typeof raw !== 'object') return null;
    return {
      available: raw.available === true,
      ...(typeof raw.versionName === 'string' ? { versionName: raw.versionName } : {}),
      ...(typeof raw.versionCode === 'number' && Number.isFinite(raw.versionCode)
        ? { versionCode: raw.versionCode }
        : {}),
      ...(typeof raw.releaseNotes === 'string' ? { releaseNotes: raw.releaseNotes } : {}),
      ...(typeof raw.sizeBytes === 'number' && Number.isFinite(raw.sizeBytes)
        ? { sizeBytes: raw.sizeBytes }
        : {}),
      ...(typeof raw.apkUrl === 'string' ? { apkUrl: raw.apkUrl } : {}),
      ...(typeof raw.sha256 === 'string' ? { sha256: raw.sha256 } : {}),
      ...(typeof raw.error === 'string' && raw.error ? { error: raw.error } : {}),
    };
  } catch (err) {
    return { available: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function downloadAndInstallNativeUpdate(opts?: {
  mirrorPrefix?: string;
}): Promise<{ ok: boolean; error?: string }> {
  const bridge = getNativeBridge();
  if (!bridge?.appUpdate || typeof bridge.downloadAndInstallUpdate !== 'function') {
    return { ok: false, error: 'unsupported' };
  }
  try {
    const raw = await bridge.downloadAndInstallUpdate(opts);
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'invalid-response' };
    return {
      ok: raw.ok === true,
      ...(typeof raw.error === 'string' && raw.error ? { error: raw.error } : {}),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const UPDATE_PHASES = new Set<NativeAppUpdatePhase>([
  'idle',
  'checking',
  'downloading',
  'verifying',
  'installing',
  'error',
]);

function parseAppUpdateProgress(raw: unknown): NativeAppUpdateProgress | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.phase !== 'string' || !UPDATE_PHASES.has(value.phase as NativeAppUpdatePhase)) {
    return null;
  }
  return {
    phase: value.phase as NativeAppUpdatePhase,
    ...(typeof value.progress === 'number' && Number.isFinite(value.progress)
      ? { progress: Math.max(0, Math.min(1, value.progress)) }
      : {}),
    ...(typeof value.message === 'string' && value.message ? { message: value.message } : {}),
  };
}

const appUpdateProgressListeners = new Set<(state: NativeAppUpdateProgress) => void>();
let appUpdateBoundBridge: EnsoNativeBridge | null = null;
let lastAppUpdateProgress: NativeAppUpdateProgress | null = null;

export function subscribeNativeAppUpdateProgress(
  cb: (state: NativeAppUpdateProgress) => void
): () => void {
  const bridge = getNativeBridge();
  if (!bridge?.appUpdate || typeof bridge.onAppUpdateProgress !== 'function') return () => {};
  if (appUpdateBoundBridge !== bridge) {
    appUpdateBoundBridge = bridge;
    lastAppUpdateProgress = null;
    bridge.onAppUpdateProgress((raw) => {
      if (appUpdateBoundBridge !== bridge) return;
      const state = parseAppUpdateProgress(raw);
      if (!state) return;
      lastAppUpdateProgress = state;
      for (const listener of [...appUpdateProgressListeners]) {
        try {
          listener(state);
        } catch {}
      }
    });
  }
  appUpdateProgressListeners.add(cb);
  if (lastAppUpdateProgress) cb(lastAppUpdateProgress);
  return () => {
    appUpdateProgressListeners.delete(cb);
  };
}

export function hasNativeQrScan(): boolean {
  const bridge = getNativeBridge();
  return isNativeApp() && typeof bridge?.scanQr === 'function';
}

export function hasNativePush(): boolean {
  const bridge = getNativeBridge();
  return Boolean(bridge?.push && typeof bridge.subscribePush === 'function');
}

export function pushNativeWidgetState(snapshot: NativeWidgetSnapshot): void {
  const bridge = getNativeBridge();
  if (!bridge?.updateWidgetState) return;
  try {
    bridge.updateWidgetState(snapshot);
  } catch {}
}

export function hasNativeWidgetAvatarSync(): boolean {
  const bridge = getNativeBridge();
  return typeof bridge?.saveWidgetAvatar === 'function';
}

export function pushNativeWidgetAvatar(fileName: string, bytes: Uint8Array): void {
  const bridge = getNativeBridge();
  if (!bridge?.saveWidgetAvatar || !fileName || bytes.byteLength === 0) return;
  try {
    bridge.saveWidgetAvatar(fileName, bytesToBase64(bytes));
  } catch {}
}

export async function requestNativeQrScan(): Promise<string | null> {
  const scan = getNativeBridge()?.scanQr;
  if (!scan) return null;
  return scan();
}

/** 原生画中画能力：iOS 与声明 pip:true 的 Android 原生壳均支持，浏览器与 PWA 视为不存在 */
function nativePipBridge(): EnsoNativeBridge | null {
  const bridge = getNativeBridge();
  return (bridge?.platform === 'ios' || bridge?.platform === 'android') &&
    bridge.pip === true &&
    typeof bridge.startPip === 'function'
    ? bridge
    : null;
}

export function hasNativePip(): boolean {
  return nativePipBridge() !== null;
}

function callPip(invoke: (bridge: EnsoNativeBridge) => void): void {
  const bridge = nativePipBridge();
  if (!bridge) return;
  try {
    invoke(bridge);
  } catch {}
}

export function startNativePip(): void {
  callPip((bridge) => bridge.startPip?.());
}

export function stopNativePip(): void {
  callPip((bridge) => bridge.stopPip?.());
}

export function setNativePipAuto(enabled: boolean): void {
  callPip((bridge) => bridge.setPipAuto?.(enabled));
}

export function setNativePipAspect(aspect: NativePipAspect): void {
  callPip((bridge) => bridge.setPipAspect?.(aspect));
}

export function pushNativePipState(snapshot: NativePipSnapshot): void {
  callPip((bridge) => bridge.updatePipState?.(snapshot));
}

/** 原生回调只能挂一个：这里收口后按 Set 分发，晚到的订阅者先拿到最近一次状态 */
const pipListeners = new Set<(status: NativePipStatus) => void>();
let pipBoundBridge: EnsoNativeBridge | null = null;
let lastPipStatus: NativePipStatus | null = null;

function parsePipStatus(raw: unknown): NativePipStatus | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const aspect =
    value.aspect === 'portrait' || value.aspect === 'square' || value.aspect === 'landscape'
      ? value.aspect
      : 'portrait';
  return {
    supported: value.supported === true,
    active: value.active === true,
    auto: value.auto === true,
    aspect,
    error: typeof value.error === 'string' && value.error ? value.error : null,
  };
}

export function subscribeNativePipState(cb: (status: NativePipStatus) => void): () => void {
  const bridge = nativePipBridge();
  if (!bridge?.onPipState) return () => {};
  if (pipBoundBridge !== bridge) {
    pipBoundBridge = bridge;
    lastPipStatus = null;
    bridge.onPipState((raw) => {
      if (pipBoundBridge !== bridge) return;
      const status = parsePipStatus(raw);
      if (!status) return;
      lastPipStatus = status;
      for (const listener of [...pipListeners]) {
        try {
          listener(status);
        } catch {}
      }
    });
  }
  pipListeners.add(cb);
  if (lastPipStatus) cb(lastPipStatus);
  return () => {
    pipListeners.delete(cb);
  };
}

const systemActionListeners = new Set<(action: unknown) => void>();
let systemActionBoundBridge: EnsoNativeBridge | null = null;
const bufferedSystemActions: unknown[] = [];

export function hasNativeSystemActions(): boolean {
  const bridge = getNativeBridge();
  return Boolean(bridge?.systemActions && typeof bridge.onSystemAction === 'function');
}

export function subscribeNativeSystemActions(cb: (action: unknown) => void): () => void {
  const bridge = getNativeBridge();
  if (!bridge?.onSystemAction) return () => {};
  if (systemActionBoundBridge !== bridge) {
    systemActionBoundBridge = bridge;
    bufferedSystemActions.length = 0;
    bridge.onSystemAction((raw) => {
      if (systemActionBoundBridge !== bridge) return;
      if (systemActionListeners.size === 0) {
        bufferedSystemActions.push(raw);
        if (bufferedSystemActions.length > 32) bufferedSystemActions.shift();
        return;
      }
      for (const listener of [...systemActionListeners]) {
        try {
          listener(raw);
        } catch {}
      }
    });
  }
  systemActionListeners.add(cb);
  if (bufferedSystemActions.length > 0) {
    const batch = bufferedSystemActions.splice(0, bufferedSystemActions.length);
    for (const item of batch) {
      try {
        cb(item);
      } catch {}
    }
  }
  return () => {
    systemActionListeners.delete(cb);
  };
}

export function ackNativeSystemAction(id: string, ok: boolean, error?: string): void {
  const bridge = getNativeBridge();
  if (!bridge?.ackSystemAction || !id) return;
  try {
    bridge.ackSystemAction(id, ok, error);
  } catch {}
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const fromBase64 = (Uint8Array as unknown as { fromBase64?: (input: string) => Uint8Array })
    .fromBase64;
  if (typeof fromBase64 === 'function') {
    const bytes = fromBase64(b64);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

function toBytes(data: ArrayBuffer | Uint8Array): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

function normalizeRelayHttpUrl(relayUrl: string): string {
  return relayUrl
    .trim()
    .replace(/^wss:\/\//i, 'https://')
    .replace(/^ws:\/\//i, 'http://');
}

async function probeRelayHealth(
  relayUrl: string,
  options?: { fresh?: boolean }
): Promise<RelayHealthInfo | null> {
  const now = Date.now();
  const normalized = normalizeRelayHttpUrl(relayUrl);
  const cached = endpointCache.get(normalized);
  const ttl = cached?.ok ? QUIC_PROBE_TTL_MS : QUIC_PROBE_FAIL_TTL_MS;
  if (!options?.fresh && cached && now - cached.at < ttl) return cached;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return { at: now, endpoint: null, apns: false, ok: false, reason: 'invalid-url' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      at: now,
      endpoint: null,
      apns: false,
      ok: false,
      reason: `bad-proto:${parsed.protocol}`,
    };
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    const res = await fetch(`${parsed.origin}/healthz`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) {
      const miss: RelayHealthInfo = {
        at: now,
        endpoint: null,
        apns: false,
        ok: false,
        reason: `http-${res.status}`,
      };
      endpointCache.set(normalized, miss);
      return miss;
    }
    const body = (await res.json()) as {
      quic?: unknown;
      quicPort?: unknown;
      alpn?: unknown;
      apns?: unknown;
    };
    const endpoint: QuicEndpoint | null =
      body.quic === true &&
      typeof body.quicPort === 'number' &&
      Number.isInteger(body.quicPort) &&
      body.quicPort > 0 &&
      body.quicPort <= 65535
        ? {
            host: parsed.hostname,
            port: body.quicPort,
            alpn: typeof body.alpn === 'string' && body.alpn ? body.alpn : 'enso-pair/1',
          }
        : null;
    const info: RelayHealthInfo = {
      at: now,
      endpoint,
      apns: body.apns === true,
      ok: true,
      reason: endpoint ? 'ok' : `no-quic(apns=${body.apns === true})`,
    };
    endpointCache.set(normalized, info);
    writePersistedHealth(normalized, info);
    return info;
  } catch (err) {
    const errMsg = err instanceof Error ? `${err.name}:${err.message}` : String(err ?? 'unknown');
    const miss: RelayHealthInfo = {
      at: now,
      endpoint: null,
      apns: false,
      ok: false,
      reason: `err:${errMsg.slice(0, 80)}`,
    };
    endpointCache.set(normalized, miss);
    return miss;
  }
}

/**
 * 解析当前中继的 APNs E2E 推送网关：只有当前中继为 `https://` 且 `/healthz` 返回 `apns: true`
 * 时返回其 origin；未配置 APNs 证书的中继（例如空置的 CF 中继）返回 null，避免假成功订阅。
 */
export async function resolveNativePushGatewayOrigin(relayUrl?: string): Promise<string | null> {
  if (!relayUrl) return null;
  try {
    const normalized = normalizeRelayHttpUrl(relayUrl);
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'https:') return null;
    const cached = endpointCache.get(normalized);
    // 仅命中过 apns:true 时复用缓存；未命中或曾因弱网/未重启中继失败时重新探测，避免 5 分钟假失败
    const health = await probeRelayHealth(normalized, { fresh: !cached?.apns });
    return health?.apns ? parsed.origin : null;
  } catch {
    return null;
  }
}

// 全局复用原生 QUIC 回调分发器：每个连接按 id 路由，避免反复覆盖 native callback
interface QuicCallbacks {
  onOpen: () => void;
  onControl: (text: string) => void;
  onBinary: (base64: string) => void;
  onClose: (code: number, reason: string) => void;
  onDiag?: (detail: string) => void;
}

const quicRegistry = new Map<string, QuicCallbacks>();
let wiredBridge: EnsoNativeBridge | null = null;

interface WsCallbacks {
  onOpen: () => void;
  onText: (text: string) => void;
  onBinary: (base64: string) => void;
  onClose: (code: number, reason: string) => void;
  onDiag?: (detail: string) => void;
}

const wsRegistry = new Map<string, WsCallbacks>();
let wiredWsBridge: EnsoNativeBridge | null = null;
let wsConnSeq = 0;
/** 页面重载后计数从头开始，而原生壳按连接号保存并覆盖连接：加上本页前缀，别与上一页的残留连接撞号 */
const wsPageId = Math.random().toString(36).slice(2, 10);

function ensureWsWired(native: EnsoNativeBridge): void {
  if (wiredWsBridge === native) return;
  wiredWsBridge = native;
  native.onWsOpen?.((id) => wsRegistry.get(id)?.onOpen());
  native.onWsText?.((id, text) => wsRegistry.get(id)?.onText(text));
  native.onWsBinary?.((id, base64) => wsRegistry.get(id)?.onBinary(base64));
  native.onWsBinaryBatch?.((id, frames) => {
    const entry = wsRegistry.get(id);
    if (!entry || !Array.isArray(frames)) return;
    for (const base64 of frames) entry.onBinary(base64);
  });
  native.onWsClose?.((id, code, reason) => wsRegistry.get(id)?.onClose(code, reason));
  native.onWsDiag?.((id, detail) => wsRegistry.get(id)?.onDiag?.(detail));
}

/** 原生 iOS 对冲拨号 WebSocket 适配器（HedgedDial + URLSessionWebSocketTask） */
class NativeHedgedWebSocket implements RelaySocketLike {
  readyState = 0;
  binaryType = 'arraybuffer';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly transportKind: RelayTransportKind = 'ws';
  transportDetail = 'hedged-ws-dial';

  private readonly id: string;
  private closed = false;
  /** 拉起过第二路拨号：落败的那路可能晚到中继，把胜者以 4001 顶掉 */
  private hedged = false;
  private replacedGraceUntil = 0;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(
    private native: EnsoNativeBridge,
    params: RelayConnectParams
  ) {
    ensureWsWired(native);
    const id = `w-${wsPageId}-${++wsConnSeq}`;
    this.id = id;
    wsRegistry.set(id, {
      onOpen: () => {
        if (this.closed) return;
        this.readyState = 1;
        if (this.hedged) this.replacedGraceUntil = Date.now() + RACE_REPLACED_GRACE_MS;
        this.onopen?.();
        this.dispatch('open', { type: 'open' });
      },
      onText: (text) => {
        if (this.closed) return;
        const event = { data: text };
        this.onmessage?.(event);
        this.dispatch('message', event);
      },
      onBinary: (base64) => {
        if (this.closed) return;
        const event = { data: base64ToArrayBuffer(base64) };
        this.onmessage?.(event);
        this.dispatch('message', event);
      },
      onClose: (code, reason) => {
        wsRegistry.delete(id);
        if (this.closed) return;
        this.closed = true;
        this.readyState = 3;
        const event =
          isReplacedClose(code, reason) && Date.now() < this.replacedGraceUntil
            ? { code: 1006, reason: 'race-replaced' }
            : { code, reason };
        this.onclose?.(event);
        this.dispatch('close', event);
      },
      onDiag: (detail) => {
        // 与 HedgedDial.swift 的诊断文案对应
        const attempt = /^hedged-attempt-(\d+)-start$/.exec(detail);
        if (attempt && Number(attempt[1]) > 1) this.hedged = true;
        this.transportDetail = detail.slice(0, 120);
      },
    });
    native.openWs?.({ id, url: params.wsUrl });
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  private dispatch(type: string, event: unknown): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(event);
      } catch {}
    }
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    if (this.closed || this.readyState !== 1) return;
    if (typeof data === 'string') {
      this.native.sendWsText?.(this.id, data);
      return;
    }
    this.native.sendWsBinary?.(this.id, bytesToBase64(toBytes(data)));
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    wsRegistry.delete(this.id);
    this.native.closeWs?.(this.id, code, reason);
  }
}

function createWsTransport(
  native: EnsoNativeBridge | null,
  params: RelayConnectParams
): RelaySocketLike {
  if (native?.hedgedWs && native.openWs) {
    return new NativeHedgedWebSocket(native, params);
  }
  return browserWebSocketFactory(params);
}

function ensureQuicWired(native: EnsoNativeBridge): void {
  if (wiredBridge === native) return;
  wiredBridge = native;
  native.onQuicOpen?.((id) => quicRegistry.get(id)?.onOpen());
  native.onQuicControl?.((id, text) => quicRegistry.get(id)?.onControl(text));
  native.onQuicBinary?.((id, base64) => quicRegistry.get(id)?.onBinary(base64));
  native.onQuicBinaryBatch?.((id, frames) => {
    const entry = quicRegistry.get(id);
    if (!entry || !Array.isArray(frames)) return;
    for (const base64 of frames) entry.onBinary(base64);
  });
  native.onQuicClose?.((id, code, reason) => quicRegistry.get(id)?.onClose(code, reason));
  native.onQuicDiag?.((id, detail) => quicRegistry.get(id)?.onDiag?.(detail));
}

/**
 * 复合 RelaySocketLike（RFC 8305 并行 Happy Eyeballs）：
 * - 冷启动优先复用 localStorage 持久化的 /healthz QUIC 端点（同时后台静默刷新），消除串行 HTTP RTT；
 * - QUIC 先发起建连；超过 QUIC_RACE_WS_DELAY_MS（450ms）未就绪时并行拉起 WSS 竞速，谁先连上用谁并关掉另一条；
 * - 超过 QUIC_HAPPY_EYEBALLS_MS（1500ms）QUIC 仍未就绪则停掉 QUIC 并记短冷却；
 * - pending 阶段收到 revoked / close(1008|4001) 直接终态收口，不误进 QUIC 冷却或回落 WSS。
 */
class HappyEyeballsRelaySocket implements RelaySocketLike {
  readyState = 0; // CONNECTING
  binaryType = 'arraybuffer';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  transportKind: RelayTransportKind = 'ws';
  transportDetail = 'quic-init';

  private active: 'pending' | 'quic' | 'ws' | 'closed' = 'pending';
  private quicId: string | null = null;
  private ws: RelaySocketLike | null = null;
  private dialAbort: AbortController | null = null;
  private raceGraceUntil = 0;
  private listeners = new Map<string, Set<(event: unknown) => void>>();
  private lastNativeDiag: string | null = null;
  private readonly relayKey: string;

  constructor(
    private native: EnsoNativeBridge,
    private params: RelayConnectParams
  ) {
    this.relayKey = normalizeRelayHttpUrl(params.relayUrl);
    ensureQuicWired(native);
    void this.start();
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  private dispatch(type: string, event: unknown): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(event);
      } catch {}
    }
  }

  private emitOpen(): void {
    this.readyState = 1;
    this.onopen?.();
    this.dispatch('open', { type: 'open' });
  }

  private emitMessage(event: { data: unknown }): void {
    this.onmessage?.(event);
    this.dispatch('message', event);
  }

  private emitError(): void {
    this.onerror?.();
    this.dispatch('error', { type: 'error' });
  }

  private clearTimers(): void {
    if (this.dialAbort && !this.dialAbort.signal.aborted) {
      this.dialAbort.abort();
    }
    this.dialAbort = null;
  }

  private closePendingQuic(code: number, reason: string): void {
    if (!this.quicId) return;
    const id = this.quicId;
    this.quicId = null;
    quicRegistry.delete(id);
    this.native.closeQuic?.(id, code, reason);
  }

  private closePendingWs(): void {
    const ws = this.ws;
    if (!ws) return;
    this.ws = null;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    try {
      ws.close(1000, 'quic-won');
    } catch {}
  }

  private async verifyRevocationControl(parsed: unknown): Promise<boolean> {
    const proof = extractRevocationProof(parsed);
    if (!proof) return false;
    if (this.params.verifyRevocation) {
      return this.params.verifyRevocation(parsed);
    }
    return true;
  }

  /** 竞速时放弃了一条可能已到达中继的连接 */
  private markRaceGrace(): void {
    this.raceGraceUntil = Date.now() + RACE_REPLACED_GRACE_MS;
  }

  private async start(): Promise<void> {
    const now = Date.now();
    const cooledUntil = quicCooldownUntil.get(this.relayKey) ?? 0;
    if (now < cooledUntil) {
      this.transportDetail = `cooldown(${Math.max(1, Math.ceil((cooledUntil - now) / 1000))}s)`;
      this.startWs(true);
      return;
    }
    // 优先使用内存或持久化缓存跳过串行 /healthz RTT；命中持久化缓存时后台静默刷新
    let health: RelayHealthInfo | null = endpointCache.get(this.relayKey) ?? null;
    const memTtl = health?.ok ? QUIC_PROBE_TTL_MS : QUIC_PROBE_FAIL_TTL_MS;
    if (!health || now - health.at >= memTtl) {
      const persisted = readPersistedHealth(this.relayKey, now);
      if (persisted?.endpoint) {
        health = persisted;
        void probeRelayHealth(this.relayKey, { fresh: true }).catch(() => {});
      } else {
        health = await probeRelayHealth(this.relayKey);
      }
    }
    if (this.active !== 'pending') return;
    const endpoint = health?.endpoint ?? null;
    if (!endpoint) {
      this.transportDetail = `probe-${health?.reason ?? 'null'}`;
      this.startWs(true);
      return;
    }
    if (!this.native.openQuic) {
      this.transportDetail = 'no-open-quic';
      this.startWs(true);
      return;
    }
    const dialAbort = new AbortController();
    this.dialAbort = dialAbort;
    const id = `q-${++quicConnSeq}`;
    this.quicId = id;
    const quicStartAt = Date.now();
    this.transportDetail = `quic-dial(${endpoint.host}:${endpoint.port})`;

    let quicSettled = false;
    let resolveQuic!: (kind: 'quic') => void;
    let rejectQuic!: (err: unknown) => void;
    const quicAttemptPromise = new Promise<'quic'>((res, rej) => {
      resolveQuic = res;
      rejectQuic = rej;
    });

    let wsSettled = false;
    let resolveWs: ((kind: 'ws') => void) | null = null;
    let rejectWs: ((err: unknown) => void) | null = null;

    const failQuic = (err: unknown): void => {
      if (quicSettled) return;
      quicSettled = true;
      rejectQuic(err);
    };

    const winWs = (): void => {
      if (wsSettled) return;
      wsSettled = true;
      resolveWs?.('ws');
    };

    const failWs = (err: unknown): void => {
      if (wsSettled) return;
      wsSettled = true;
      rejectWs?.(err);
    };

    const openQuicAttempt = (signal: AbortSignal): Promise<'quic'> => {
      quicRegistry.set(id, {
        onOpen: () => {
          if (this.active !== 'pending' || this.quicId !== id) return;
          if (this.ws) this.markRaceGrace();
          this.closePendingWs();
          quicCooldownUntil.delete(this.relayKey);
          this.active = 'quic';
          this.transportKind = 'quic';
          this.transportDetail = `quic-ok(${endpoint.host}:${endpoint.port},${Date.now() - quicStartAt}ms)`;
          quicSettled = true;
          resolveQuic('quic');
          this.emitOpen();
        },
        onControl: (text) => {
          if (this.quicId !== id || (this.active !== 'quic' && this.active !== 'pending')) return;
          // 心跳与终态控制帧：即使在 pending 态（control 流早于 ctrl 流到达）收到 revoked/close 也立即收口
          try {
            const parsed = JSON.parse(text) as { type?: string; code?: number; reason?: string };
            if (parsed.type === 'pong') {
              if (this.active === 'quic') this.emitMessage({ data: 'pong' });
              return;
            }
            if (parsed.type === 'revoked') {
              void this.verifyRevocationControl(parsed).then((ok) => {
                if (!ok || this.quicId !== id || this.active === 'closed') return;
                // 先投递带证明的控制帧给 PairClient 校验，再终态收口（不进 QUIC 冷却、不回落 WSS）
                this.emitMessage({ data: text });
                this.closePendingQuic(1008, 'revoked');
                this.closePendingWs();
                this.finishClose(1008, 'revoked');
                failQuic(new Error('revoked'));
              });
              return;
            }
            if (parsed.type === 'close') {
              const code = parsed.code ?? 1000;
              const reason = parsed.reason ?? '';
              if (this.active === 'pending' && this.ws && isReplacedClose(code, reason)) {
                // 并行的 WSS 已注册并顶掉了 QUIC：丢掉 QUIC，等 WSS
                this.closePendingQuic(code, reason);
                failQuic(new Error('replaced-by-ws'));
                return;
              }
              this.closePendingQuic(code, reason);
              this.closePendingWs();
              this.finishClose(code, reason);
              failQuic(new Error(`close:${code}`));
              return;
            }
          } catch {}
          if (this.active === 'quic') this.emitMessage({ data: text });
        },
        onBinary: (base64) => {
          if (this.active !== 'quic' || this.quicId !== id) return;
          this.emitMessage({ data: base64ToArrayBuffer(base64) });
        },
        onClose: (code, reason) => {
          quicRegistry.delete(id);
          if (this.active === 'pending') {
            if (this.quicId !== id) return;
            if (this.ws && isReplacedClose(code, reason)) {
              this.quicId = null;
              failQuic(new Error('replaced-by-ws'));
              return;
            }
            // 1008 = 中继判定凭据已失效：直接收口，换 WSS 再拨也是同样结果
            if (code === 1008 || reason === 'revoked' || isReplacedClose(code, reason)) {
              this.quicId = null;
              this.closePendingWs();
              this.finishClose(code, reason);
              failQuic(new Error(`terminal:${code}`));
              return;
            }
            // 建连阶段 QUIC 失败 → 立即回落（或继续已有竞速的）WSS；瞬态系统网络未就绪只给短冷却
            this.quicId = null;
            const diag = this.lastNativeDiag ? `;${this.lastNativeDiag}` : '';
            const detail = `quic-close(${code},${reason || 'empty'}${diag})`;
            this.transportDetail = detail;
            const posixError =
              extractPosixError(reason) ?? extractPosixError(this.lastNativeDiag ?? undefined);
            this.params.onTransportEvent?.({
              cause: 'quic-fallback',
              transport: 'quic',
              code,
              detail,
              ...(posixError !== undefined ? { posixError } : {}),
            });
            const cooldownMs = TRANSIENT_QUIC_FAILURE.test(reason)
              ? QUIC_TRANSIENT_COOLDOWN_MS
              : QUIC_FAILURE_COOLDOWN_MS;
            quicCooldownUntil.set(this.relayKey, Date.now() + cooldownMs);
            this.startWs(
              true,
              (err) => failWs(err),
              () => winWs()
            );
            failQuic(new Error(detail));
            return;
          }
          if (this.active === 'quic') {
            this.finishClose(code, reason);
          }
        },
        onDiag: (detail) => {
          if (this.quicId !== id) return;
          this.lastNativeDiag = detail.slice(0, 120);
          if (this.active === 'pending') {
            this.transportDetail = `quic-pending(${this.lastNativeDiag})`;
          }
        },
      });

      signal.addEventListener(
        'abort',
        () => {
          if (this.active !== 'pending' || this.quicId !== id) return;
          // 1500ms QUIC 独立超时触发：记冷却、切 WSS 独占继续等到外层 deadline
          this.markRaceGrace();
          this.closePendingQuic(1000, 'happy-eyeballs-fallback');
          const diag = this.lastNativeDiag ? `;${this.lastNativeDiag}` : '';
          const detail = `quic-timeout(${QUIC_HAPPY_EYEBALLS_MS}ms${diag})`;
          this.transportDetail = detail;
          const posixError = extractPosixError(this.lastNativeDiag ?? undefined);
          this.params.onTransportEvent?.({
            cause: 'quic-fallback',
            transport: 'quic',
            detail,
            ...(posixError !== undefined ? { posixError } : {}),
          });
          quicCooldownUntil.set(this.relayKey, Date.now() + QUIC_FAILURE_COOLDOWN_MS);
          this.startWs(
            true,
            (err) => failWs(err),
            () => winWs()
          );
          failQuic(new Error(detail));
        },
        { once: true }
      );

      this.native.openQuic?.({
        id,
        host: endpoint.host,
        port: endpoint.port,
        alpn: endpoint.alpn,
        pairId: this.params.pairId,
        role: this.params.role,
        token: this.params.token,
        ...(this.params.relayEpoch !== undefined ? { relayEpoch: this.params.relayEpoch } : {}),
        ...(this.params.sinceRelaySeq !== undefined
          ? { sinceRelaySeq: this.params.sinceRelaySeq }
          : {}),
      });

      return quicAttemptPromise;
    };

    const openWsAttempt = (signal: AbortSignal): Promise<'ws'> =>
      new Promise<'ws'>((resolve, reject) => {
        resolveWs = resolve;
        rejectWs = reject;
        signal.addEventListener(
          'abort',
          () => {
            if (this.active === 'pending' || (this.active === 'ws' && this.readyState === 0)) {
              this.closePendingWs();
            }
            failWs(new Error('ws-aborted'));
          },
          { once: true }
        );
        if (this.active === 'ws' && this.ws) {
          if (wsSettled || this.ws.readyState === 1) {
            wsSettled = true;
            resolve('ws');
          }
          return;
        }
        if (this.active !== 'pending') {
          failWs(new Error('not-pending'));
          return;
        }
        this.startWs(
          false,
          (err) => failWs(err),
          () => winWs()
        );
      });

    void hedgedDial<'quic' | 'ws'>(
      [
        {
          id: 'quic',
          delayMs: 0,
          timeoutMs: QUIC_HAPPY_EYEBALLS_MS,
          dial: openQuicAttempt,
        },
        {
          id: 'ws',
          delayMs: QUIC_RACE_WS_DELAY_MS,
          dial: openWsAttempt,
        },
      ],
      {
        deadlineMs: RELAY_CONNECT_TIMEOUT_MS,
        signal: dialAbort.signal,
      }
    ).then(
      () => {
        if (this.dialAbort === dialAbort) this.dialAbort = null;
      },
      (err) => {
        if (this.dialAbort === dialAbort) this.dialAbort = null;
        if (this.active === 'closed' || this.readyState === 1) return;
        const dialErr = err instanceof HedgedDialError ? err : null;
        if (dialErr?.code === 'aborted') return;
        const reason =
          dialErr?.code === 'deadline'
            ? `hedged-deadline(${RELAY_CONNECT_TIMEOUT_MS}ms)`
            : 'dial-failed';
        this.transportDetail = reason;
        this.params.onTransportEvent?.({
          cause: dialErr?.code === 'deadline' ? 'handshake' : 'dial-failed',
          transport: this.transportKind === 'quic' ? 'quic' : 'wss',
          code: 1006,
          detail: reason,
        });
        this.closePendingQuic(1006, reason);
        this.closePendingWs();
        this.finishClose(1006, reason);
      }
    );
  }

  /** 启动或切入 WSS：exclusive=true 表示放弃 QUIC 仅用 WSS；false 表示与 QUIC 并行竞速 */
  private startWs(
    exclusive: boolean,
    onAttemptError?: (err: unknown) => void,
    onAttemptOpen?: () => void
  ): void {
    if (this.active !== 'pending') return;
    if (exclusive) {
      this.active = 'ws';
      this.transportKind = 'ws';
      if (this.ws) {
        if (this.ws.readyState === 1) {
          onAttemptOpen?.();
          this.emitOpen();
        }
        return;
      }
    } else if (this.ws) {
      return;
    }
    let ws: RelaySocketLike;
    try {
      ws = createWsTransport(this.native, this.params);
    } catch (err) {
      onAttemptError?.(err);
      if (exclusive || !this.quicId) this.finishClose(1006, 'ws-create-failed');
      return;
    }
    ws.binaryType = this.binaryType;
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      if (this.active === 'pending') {
        // 并行竞速中 WSS 先胜出：关闭慢 QUIC 并记短冷却
        if (this.quicId) {
          this.markRaceGrace();
          this.closePendingQuic(1000, 'ws-won-race');
          const diag = this.lastNativeDiag ? `;${this.lastNativeDiag}` : '';
          this.transportDetail = `ws-won-race(${diag ? diag.slice(1) : 'quic-slow'})`;
          quicCooldownUntil.set(this.relayKey, Date.now() + QUIC_FAILURE_COOLDOWN_MS);
        }
        this.active = 'ws';
        this.transportKind = 'ws';
      }
      if (this.active !== 'ws') return;
      onAttemptOpen?.();
      this.emitOpen();
    };
    ws.onmessage = (event) => {
      if (this.ws !== ws || this.active !== 'ws') return;
      this.emitMessage(event);
    };
    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      if (this.active === 'pending') {
        // 竞速期间 WSS 失败：若 QUIC 还在拨号则静默丢弃 WSS 等 QUIC（4001 也是被自家 QUIC 顶掉）；1008 直接收口
        this.ws = null;
        onAttemptError?.(new Error(`ws-close:${event.code}`));
        if (event.code === 1008 || event.reason === 'revoked' || !this.quicId) {
          this.closePendingQuic(event.code, event.reason);
          this.finishClose(event.code, event.reason);
        }
        return;
      }
      if (this.active !== 'ws') return;
      onAttemptError?.(new Error(`ws-close:${event.code}`));
      this.finishClose(event.code, event.reason);
    };
    ws.onerror = () => {
      if (this.ws !== ws || this.active !== 'ws') return;
      this.emitError();
    };
  }

  private finishClose(code: number, reason: string): void {
    if (this.active === 'closed') return;
    if (isReplacedClose(code, reason) && Date.now() < this.raceGraceUntil) {
      code = 1006;
      reason = 'race-replaced';
    }
    this.active = 'closed';
    this.readyState = 3;
    this.clearTimers();
    const event = { code, reason };
    this.onclose?.(event);
    this.dispatch('close', event);
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    if (this.active === 'ws') {
      this.ws?.send(data);
      return;
    }
    if (this.active !== 'quic' || !this.quicId) return;
    if (typeof data === 'string') {
      const payload = data === 'ping' ? JSON.stringify({ type: 'ping' }) : data;
      this.native.sendQuicText?.(this.quicId, payload);
      return;
    }
    const bytes = toBytes(data);
    const lane: RelayTransportLane = bytes.byteLength >= QUIC_BULK_BYTES ? 'bulk' : 'ctrl';
    this.native.sendQuicBinary?.(this.quicId, lane, bytesToBase64(bytes));
  }

  sendOnLane(data: ArrayBuffer | Uint8Array, lane: RelayTransportLane): void {
    if (this.active === 'ws') {
      this.ws?.send(data);
      return;
    }
    if (this.active !== 'quic' || !this.quicId) return;
    this.native.sendQuicBinary?.(this.quicId, lane, bytesToBase64(toBytes(data)));
  }

  close(code = 1000, reason = ''): void {
    if (this.active === 'closed') return;
    // 先置 closed 再取消拨号：否则取消会被当成 QUIC 超时，误记冷却并多拉一条 WSS
    this.active = 'closed';
    this.readyState = 3;
    this.clearTimers();
    this.closePendingQuic(code, reason);
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try {
        ws.close(code, reason);
      } catch {}
    }
  }
}

/** 根据运行环境选择原生 QUIC（带 Happy Eyeballs 回落）、原生对冲拨号 WebSocket 或标准浏览器 WebSocket */
export function createNativeOrBrowserRelaySocket(params: RelayConnectParams): RelaySocketLike {
  const native = getNativeBridge();
  if (native?.quic && native.openQuic) {
    return new HappyEyeballsRelaySocket(native, params);
  }
  return createWsTransport(native, params);
}

/** 生产默认拨号器：原生壳走 QUIC+WSS 对冲竞速或原生对冲 WebSocket，浏览器/PWA 走对冲 WebSocket 抗代理卡死 */
export function createResilientRelaySocket(params: RelayConnectParams): RelaySocketLike {
  const native = getNativeBridge();
  if ((native?.quic && native.openQuic) || (native?.hedgedWs && native.openWs)) {
    return createNativeOrBrowserRelaySocket(params);
  }
  return createHedgedRelaySocket(browserWebSocketFactory, params);
}

/**
 * 注册给原生 iOS LocalDeskProxyServer 调用的资源拉取钩子：
 * WKWebView 加载本地 loopback `/desk/<pairId>/<ver>/*` 时，原生代理直接回调此函数通过加密隧道取资源。
 */
export function registerNativeDeskFetcher(
  fetcher: (path: string) => Promise<{ status: number; mime: string; body: Uint8Array }>
): () => void {
  const native = getNativeBridge();
  if (!native?.replyDeskAsset || typeof window === 'undefined') return () => {};
  const win = window as unknown as {
    __ensoDeskNativeFetch?: (reqId: string, path: string) => void;
  };
  const handler = (reqId: string, path: string) => {
    void fetcher(path)
      .then((asset) => {
        native.replyDeskAsset?.(reqId, asset.status, asset.mime, bytesToBase64(asset.body));
      })
      .catch(() => {
        native.replyDeskAsset?.(reqId, 502, 'text/plain', '');
      });
  };
  win.__ensoDeskNativeFetch = handler;
  return () => {
    if (win.__ensoDeskNativeFetch === handler) delete win.__ensoDeskNativeFetch;
  };
}
