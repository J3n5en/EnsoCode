import { randomUUID } from 'node:crypto';
import {
  fitAspectSize,
  isLockInputSubmit,
  mapNormalizedToSourcePoint,
  type NormalizedFitWindowOptions,
  type NormalizedStartOptions,
  REMOTE_SCREEN_DEFAULTS,
  REMOTE_SCREEN_LIMITS,
  type RemoteScreenAppEntry,
  type RemoteScreenAppListResult,
  type RemoteScreenClipboardReadResult,
  type RemoteScreenDisplay,
  type RemoteScreenEvent,
  type RemoteScreenFitWindowResult,
  type RemoteScreenFrame,
  type RemoteScreenInputCommand,
  type RemoteScreenInputErrorCode,
  type RemoteScreenInputResult,
  type RemoteScreenLockInputCommand,
  type RemoteScreenLockInputErrorCode,
  type RemoteScreenLockInputResult,
  type RemoteScreenLockSetup,
  type RemoteScreenRestoreResult,
  type RemoteScreenResumeFailure,
  type RemoteScreenSignalToHost,
  type RemoteScreenSimpleResult,
  type RemoteScreenSource,
  type RemoteScreenSourceList,
  type RemoteScreenStartResult,
  type RemoteScreenStopReason,
  type RemoteScreenStreamOptions,
  type RemoteScreenSwitchResult,
  type RemoteScreenTappedInput,
  type RemoteScreenUpdateOptionsResult,
  type RemoteScreenVirtualDisplayEnsureOptions,
  type RemoteScreenVirtualDisplayEnsureResult,
  type RemoteScreenWindow,
  type SourceRect,
} from '@shared/computer/remoteScreen';
import { typedCharacter } from '@shared/computer/screenKeyLayout';
import type { ComputerWindowInfo } from '@shared/computer/types';
import {
  assertWindowOwnerAllowed,
  matchSensitiveTarget,
  SensitiveTargetError,
} from './appAuthorization';
import type { DesktopBackend } from './backend';
import { HeldDrag } from './heldDrag';
import { LockInputLimiter } from './lockInputLimiter';
import type { MdnsCandidateResolver } from './mdnsCandidate';
import {
  createNativeScreenSessionManager,
  type NativeScreenSessionManager,
} from './nativeScreenSession';
import { pointerPlacement } from './pointerPlacement';
import {
  type CloseDesktopWindowDeps,
  closeDesktopWindow,
  isEnsoCodeAppName,
  listInstalledApps,
} from './remoteScreenAppCatalog';
import type { RemoteScreenBanner } from './remoteScreenBanner';
import type {
  CaptureDriver,
  CaptureDriverCallbacks,
  CaptureFramePayload,
  CaptureSignalPayload,
} from './remoteScreenCapture';
import {
  createHostClipboardSyncWatcher,
  type HostClipboardBridge,
  type HostClipboardSyncWatcher,
} from './remoteScreenClipboard';
import {
  type CursorShapeWatcher,
  createCursorShapeWatcher,
  type ReadCursorShapeFn,
} from './remoteScreenCursor';
import type { LockPreviewSource } from './remoteScreenLockPreview';
import type {
  HostDisplayModeController,
  HostPowerController,
  PrivacyScreenController,
} from './remoteScreenPrivacy';
import { createVideoLog, type VideoAttempt } from './remoteScreenVideoLog';
import {
  createFileLedgerStore,
  createWindowFitManager,
  WindowBoundsError,
  type WindowFitManager,
  type WindowFitRestoreSummary,
  type WindowFitTargetIdentity,
} from './remoteScreenWindowFit';
import type { VirtualDisplayManager } from './virtualDisplayManager';
import { placeWindow } from './windowMover';
import type { LockKeyResult, SecureDesktopPreviewSource } from './winLock/client';

const SOURCE_RECT_CACHE_MS = 500;
const MENU_BAR_HEIGHT = 28;
const TYPING_PAUSE_MS = 400;
const SCREEN_LOCKED_ERROR = 'The computer is locked.';
/** 手机没确认上一张锁屏画面时，最多等这么久再发下一张 */
const LOCK_PREVIEW_ACK_MS = 4_000;
const FOREGROUND_LEASE_LABEL = 'remote screen control';
const BANNER_PASSTHROUGH_RELEASE_MS = 50;
/** 锁屏时 Chromium 会掐断采集，而锁屏通知可能比「采集结束」晚到，等这么久再认定是真出错 */
const LOCK_NOTICE_GRACE_MS = 1_000;
/** 解锁后每次重开采集前各等多久：退避等待，给显示器和采集设备更长的恢复时间 */
const RESUME_WAITS_MS = [0, 500, 1_500, 3_000, 5_000, 10_000, 15_000] as const;
/** 单次重建采集中途卡死时的超时，避免永远停在 resuming 且堵住后续重试 */
const REOPEN_TIMEOUT_MS = 8_000;
/** 显示器拓扑切换（如虚拟屏挂载/拔出）后重接采集的退避步长 */
const DISPLAY_RECOVER_WAITS_MS = [0, 500, 1_500] as const;
/** 可能由锁屏造成的结束原因；采集页崩溃等其它原因与锁屏无关 */
const TRACK_ENDED_REASONS: ReadonlySet<string> = new Set(['source-ended', 'track-ended']);
const TAPPED_INPUT_TIMEOUT_MS = 800;
const PRESSING_KINDS: ReadonlySet<RemoteScreenInputCommand['kind']> = new Set([
  'tap',
  'doubleTap',
  'rightClick',
  'drag',
  'dragStart',
]);

export interface RemoteScreenSink {
  sendFrame(frame: RemoteScreenFrame): void;
  sendEvent(event: RemoteScreenEvent): void;
}

export interface RemoteScreenControllerDeps {
  isEnabled: () => boolean;
  getBackend: () => DesktopBackend;
  acquireForegroundLease: (owner: string, signal: AbortSignal, label: string) => Promise<void>;
  releaseForegroundLease: (owner: string) => void;
  checkCapturePermission: () => Promise<boolean>;
  primaryDisplayId: () => string | null;
  resolveMediaSourceId: (source: RemoteScreenSource) => Promise<string | null>;
  createCaptureDriver: (callbacks: CaptureDriverCallbacks) => CaptureDriver;
  /** 只有 Windows 有；没有时手机的候选原样交给采集页 */
  resolveMdnsCandidate?: MdnsCandidateResolver;
  /** 可选宿主光标形状读取器：传入时在活跃控屏期间同步推送光标形状变化 */
  readCursorShape?: ReadCursorShapeFn;
  /** 宿主剪贴板桥接（可选）：提供时支持图片剪贴板与双向自动同步 */
  clipboardBridge?: HostClipboardBridge;
  banner: RemoteScreenBanner;
  privacyScreen?: PrivacyScreenController;
  power?: HostPowerController;
  displayMode?: HostDisplayModeController;
  virtualDisplay?: VirtualDisplayManager;
  /** 尚未具备专属虚拟屏条件时的安装引导标识（如 Windows 未装 SudoVDA 驱动） */
  virtualDisplaySetup?: () => 'install-driver' | undefined;
  /** 移动端挂起断流后保留专属虚拟屏的宽限期（毫秒），超时才撤屏归位 */
  virtualDisplaySuspendGraceMs?: number;
  idleTimeoutMs?: number;
  now?: () => number;
  windowFitManager?: WindowFitManager;
  /** 每个 userData 一份：多个 EnsoCode 实例共用会互相恢复、删掉对方的账本 */
  windowFitLedgerPath: () => string;
  /** 屏幕除去菜单栏和程序坞的部分；查不到时返回 null */
  displayWorkArea: (displayId: string) => SourceRect | null;
  /** 控屏期间不让显示器自动熄灭；用户手动锁屏不受影响 */
  keepDisplayAwake?: (on: boolean) => void;
  /** 本机开关：锁屏时用低帧率图片代替视频 */
  isLockViewEnabled?: () => boolean;
  /** 不提供（Mac、Windows 以外）时锁屏只发 #1063 的提示 */
  createLockPreview?: () => LockPreviewSource;
  /** Windows：当前是否切入了 UAC 安全桌面（winsta0\Winlogon） */
  isSecureDesktopActive?: () => boolean;
  /** Windows：经由 SYSTEM 辅助服务采集 UAC 安全桌面画面 */
  createSecureDesktopPreview?: () => SecureDesktopPreviewSource;
  /** 测试可覆写安全桌面轮询间隔（默认 80ms） */
  secureDesktopPollMs?: number;
  /** 测试可注入原生流会话管理器 */
  createNativeSession?: typeof createNativeScreenSessionManager;
  /** 开关没开时让手机提示怎么打开；电脑的设置里没有这个开关就返回 undefined */
  lockViewSetup?: () => RemoteScreenLockSetup | undefined;
  /** 本机开关：允许在手机上逐键输入锁屏密码 */
  isLockInputEnabled?: () => boolean;
  /**
   * Windows 的锁屏界面只有锁屏服务碰得到。单独走这里，不进 DesktopBackend：
   * 那是 AI 工具也在用的接口。不提供时按键走 DesktopBackend（Mac）。
   */
  pressLockKey?: (
    command: RemoteScreenLockInputCommand,
    stillLocked: () => boolean
  ) => Promise<LockKeyResult>;
  /** 提交次数账本；不提供时只存在内存里 */
  lockInputLedgerPath?: () => string;
  listInstalledApps?: () => Promise<RemoteScreenAppEntry[]>;
  closeDesktopWindow?: (
    appName: string,
    windowTitle: string,
    platform: string,
    deps?: CloseDesktopWindowDeps
  ) => Promise<RemoteScreenSimpleResult>;
}

function belowMenuBar({ x, y, width, height }: SourceRect): SourceRect {
  return { x, y: y + MENU_BAR_HEIGHT, width, height: height - MENU_BAR_HEIGHT };
}

const MIN_NATIVE_CROP_PX = 16;

/**
 * 把窗口矩形转换为目标显示器本地像素坐标的裁剪框 `[x, y, width, height]`：
 * - macOS 的 `displays()` / `windows()` 为逻辑点，需乘 `scaleFactor` 对齐 `CGDisplayModeGetPixelWidth`；
 * - Windows 的 `displays()` / `windows()` 已是物理像素，直接按 1:1 计算。
 */
export function computeNativeCropRect(
  winRect: SourceRect,
  display: Pick<RemoteScreenDisplay, 'x' | 'y' | 'width' | 'height' | 'scaleFactor'>,
  platform: string
): [number, number, number, number] | null {
  if (display.width < 2 || display.height < 2) return null;
  const left = Math.max(display.x, winRect.x);
  const top = Math.max(display.y, winRect.y);
  const right = Math.min(display.x + display.width, winRect.x + winRect.width);
  const bottom = Math.min(display.y + display.height, winRect.y + winRect.height);
  if (right <= left || bottom <= top) return null;

  const scale =
    platform === 'darwin' && Number.isFinite(display.scaleFactor) && display.scaleFactor > 0
      ? display.scaleFactor
      : 1;
  const maxPxW = Math.max(MIN_NATIVE_CROP_PX, Math.round(display.width * scale));
  const maxPxH = Math.max(MIN_NATIVE_CROP_PX, Math.round(display.height * scale));
  const minW = Math.min(MIN_NATIVE_CROP_PX, maxPxW);
  const minH = Math.min(MIN_NATIVE_CROP_PX, maxPxH);
  const x = Math.max(0, Math.min(maxPxW - minW, Math.round((left - display.x) * scale)));
  const y = Math.max(0, Math.min(maxPxH - minH, Math.round((top - display.y) * scale)));
  const width = Math.max(minW, Math.min(maxPxW - x, Math.round((right - left) * scale)));
  const height = Math.max(minH, Math.min(maxPxH - y, Math.round((bottom - top) * scale)));
  return [x, y, width, height];
}

function sameCropRect(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number]
): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

/**
 * ended：采集断了，还不知道是不是锁屏；locked：没有采集，等解锁；resuming：解锁后正在重开。
 * 每次变化都换新对象，异步流程拿旧对象比一下就知道自己是否过时。
 */
interface CaptureState {
  readonly kind: 'opening' | 'running' | 'ended' | 'locked' | 'resuming';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

interface LockPreview {
  source: LockPreviewSource;
  announced: boolean;
  /** 手机还没确认的那一帧；慢网下等它，不让旧画面越积越多 */
  unacked: { seq: number; at: number } | null;
}

/** 排着队的滚动：位移累加、落点取最新的，结果由并进来的每一次调用共享 */
interface QueuedScroll {
  command: { kind: 'scroll'; fx: number; fy: number; dx: number; dy: number };
  outcome: { current: RemoteScreenInputResult };
  run: Promise<void>;
}

const SECURE_DESKTOP_MAX_WIDTH = 1600;
const SECURE_DESKTOP_MAX_HEIGHT = 1000;

interface SecureDesktopSession {
  source: SecureDesktopPreviewSource;
  primaryRect: SourceRect | null;
  receivedFrame: boolean;
  /** 切入 UAC 时原生 DataChannel 保持开启、仅暂停推流，退出时可秒切恢复 */
  nativePaused: boolean;
  /** UAC 期间底层 driver 若触发了 stream-ended，退出后后台补开 */
  driverEnded: boolean;
}

interface NativeCropState {
  windowId: string;
  sourceId: string;
  display: RemoteScreenDisplay;
  cropRect: [number, number, number, number];
}

interface ActiveSession {
  sessionId: string;
  viewerId: number;
  leaseOwner: string;
  leaseAbort: AbortController;
  source: RemoteScreenSource;
  /** Native 整屏流上当前正在裁切的适配窗口状态；为空表示整屏或独立 window 源 */
  nativeCrop?: NativeCropState | null;
  rect: SourceRect;
  rectUpdatedAt: number;
  opts: NormalizedStartOptions;
  sink: RemoteScreenSink;
  mode: 'jpeg' | 'webrtc';
  capture: CaptureState;
  lockPreview?: LockPreview;
  secureDesktop?: SecureDesktopSession;
  /** 本次安全桌面里服务拉不起来，UAC 退出前不再反复重试 */
  secureDesktopFailed?: boolean;
  /** 安全桌面退出后正在重开普通采集，期间不接受视频/信令 */
  secureDesktopReopening?: boolean;
  video?: VideoAttempt;
  /** 这次尝试里还在等系统解析的候选 */
  mdnsPending: Set<Promise<void>>;
  inputTail: Promise<void>;
  /** 正按着的左键 */
  drag: HeldDrag | null;
  /** 最近收到的一条按着移动；排在它前面还没执行的都过时了 */
  newestDragMove?: RemoteScreenInputCommand;
  /** 还没轮到执行的那条滚动；后来的位移并进它，不另排队 */
  queuedScroll?: QueuedScroll;
  /** 手机刚点的那一下；之后又做了别的就清掉，焦点再变也不算它的 */
  tap: { point: { x: number; y: number } } | null;
  /** 还没回来的焦点查询：应用卡住时不再叠加新的 */
  tapQuery: { tap: ActiveSession['tap']; result: Promise<boolean> } | null;
  /** 同一原因连续被拒只记一次日志 */
  lastInputError?: string;
  /** 每次切换画面源递增，防止 Native 后台兜底同步把过期源写回隐藏 Chromium driver */
  sourceEpoch: number;
  /** 当前代次的后台兜底同步任务；真正降级 WebRTC/JPEG 前 await 它落定 */
  driverSync?: Promise<void>;
  /** 串行化真正调用 driver.switchSource / updateOptions 的写操作，防止乱序覆盖 */
  driverOp?: Promise<void>;
  /** 切源与调画质都会重开采集流，必须逐个执行，否则后完成的会把旧源换回来 */
  captureTail: Promise<unknown>;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

export class RemoteScreenController {
  private active: ActiveSession | null = null;
  /** 后端平台；只问一次系统 */
  private platformName?: string;
  private driver: CaptureDriver | null = null;
  private windowFitManager: WindowFitManager | null = null;
  private closingVirtualDisplay: Promise<void> | null = null;
  private virtualDisplayGraceTimer: ReturnType<typeof setTimeout> | undefined;
  private virtualDisplayOwnerViewerId: number | null = null;
  private readonly virtualDisplaySuspendGraceMs: number;
  private bannerPassthroughDepth = 0;
  private bannerRestoreTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly idleTimeoutMs: number;
  private readonly now: () => number;
  private readonly viewerEpoch = new Map<number, number>();
  private typingTimer: ReturnType<typeof setTimeout> | undefined;
  private screenLocked = false;
  private lockInputBusy = false;
  /** 上一次拖动；锁屏时没能松开的话还在重试 */
  private lastDrag: HeldDrag | null = null;
  private lockInputLimiter: LockInputLimiter | null = null;
  private readonly newVideoAttempt: (number: number) => VideoAttempt;
  private cursorWatcher: CursorShapeWatcher | null = null;
  private nativeSession: NativeScreenSessionManager | null = null;
  private reopenSeq = 0;
  private clipboardWatcher: HostClipboardSyncWatcher | null = null;
  private secureDesktopWatcher: ReturnType<typeof setInterval> | undefined;
  private readonly secureDesktopPollMs: number;
  /** 默认不推：等观看端明确打开双向同步再开始 */
  private clipboardSyncEnabled = false;
  private autoLockOnDisconnect = false;

  constructor(private readonly deps: RemoteScreenControllerDeps) {
    this.idleTimeoutMs = deps.idleTimeoutMs ?? REMOTE_SCREEN_DEFAULTS.idleTimeoutMs;
    this.virtualDisplaySuspendGraceMs = deps.virtualDisplaySuspendGraceMs ?? 5 * 60_000;
    this.secureDesktopPollMs = deps.secureDesktopPollMs ?? 80;
    this.now = deps.now ?? Date.now;
    this.newVideoAttempt = createVideoLog(this.now, Boolean(deps.resolveMdnsCandidate));
  }

  private startCursorWatcher(session: ActiveSession): void {
    if (!this.deps.readCursorShape || this.screenLocked) return;
    this.cursorWatcher ??= createCursorShapeWatcher(this.deps.readCursorShape);
    const sid = session.sessionId;
    this.cursorWatcher.start((shape) => {
      if (this.active?.sessionId !== sid || this.screenLocked) return;
      this.active.sink.sendEvent({ kind: 'cursor-shape', sessionId: sid, shape });
    });
  }

  private stopCursorWatcher(): void {
    this.cursorWatcher?.stop();
  }

  private ensureNativeSession(): NativeScreenSessionManager {
    const factory = this.deps.createNativeSession ?? createNativeScreenSessionManager;
    this.nativeSession ??= factory({
      onOffer: (sessionId, sdp, codecs) => {
        if (this.active?.sessionId !== sessionId) return;
        this.active.sink.sendEvent({ kind: 'native-offer', sessionId, sdp, codecs });
      },
      onIce: (sessionId, candidate, sdpMid) => {
        if (this.active?.sessionId !== sessionId) return;
        this.active.sink.sendEvent({ kind: 'native-ice', sessionId, candidate, sdpMid });
      },
      onDowngrade: (sessionId, reason) => {
        if (this.active?.sessionId !== sessionId) return;
        if (this.active.nativeCrop) this.clearNativeCrop(this.active, true);
        this.active.sink.sendEvent({ kind: 'native-downgrade', sessionId, reason });
      },
      onActive: (sessionId) => {
        if (this.active?.sessionId !== sessionId) return;
        this.active.mode = 'webrtc';
        this.driver?.confirmWebRtcVideo(sessionId);
      },
      onActivity: (sessionId) => {
        if (this.active?.sessionId === sessionId) this.resetIdleTimer(this.active);
      },
    });
    return this.nativeSession;
  }

  private getClipboardBridge(): HostClipboardBridge {
    return (
      this.deps.clipboardBridge ?? {
        readText: () => this.deps.getBackend().clipboardRead(),
        writeText: (text) => this.deps.getBackend().clipboardWrite(text),
      }
    );
  }

  private startClipboardWatcher(session: ActiveSession): void {
    if (!this.clipboardSyncEnabled || this.screenLocked) return;
    if (!this.deps.clipboardBridge) return;
    this.clipboardWatcher ??= createHostClipboardSyncWatcher(this.deps.clipboardBridge);
    const sid = session.sessionId;
    this.clipboardWatcher.start((snap) => {
      if (this.active?.sessionId !== sid || this.screenLocked || !this.clipboardSyncEnabled) return;
      this.active.sink.sendEvent({
        kind: 'clipboard-sync',
        sessionId: sid,
        seq: snap.seq,
        ...(snap.text ? { text: snap.text } : {}),
        ...(snap.imagePngBase64 ? { imagePngBase64: snap.imagePngBase64 } : {}),
      });
    });
  }

  private stopClipboardWatcher(): void {
    this.clipboardWatcher?.stop();
  }

  private ensureDriver(): CaptureDriver {
    this.driver ??= this.deps.createCaptureDriver({
      onFrame: (frame) => this.handleDriverFrame(frame),
      onSignal: (signal) => this.handleDriverSignal(signal),
    });
    return this.driver;
  }

  private formatDisplays(
    rawDisplays: readonly {
      id: string;
      x: number;
      y: number;
      width: number;
      height: number;
      scaleFactor?: number;
    }[]
  ): RemoteScreenDisplay[] {
    const primaryId = this.deps.primaryDisplayId() ?? rawDisplays[0]?.id ?? null;
    return rawDisplays.map((display, index) => ({
      kind: 'display',
      id: `display:${display.id}`,
      name:
        display.id === primaryId || (primaryId === null && index === 0)
          ? `Display ${index + 1} (Primary)`
          : `Display ${index + 1}`,
      width: Math.max(1, Math.round(display.width)),
      height: Math.max(1, Math.round(display.height)),
      x: Math.round(display.x),
      y: Math.round(display.y),
      scaleFactor: display.scaleFactor ?? 1,
      primary: display.id === primaryId || (primaryId === null && index === 0),
    }));
  }

  private formatWindows(rawWindows: readonly ComputerWindowInfo[]): RemoteScreenWindow[] {
    return rawWindows
      .filter((win) => win.width >= 40 && win.height >= 40)
      .slice(0, 40)
      .map((win) => ({
        kind: 'window',
        id: `window:${win.id}`,
        app: win.app,
        name: win.title ? `${win.app} — ${win.title}` : win.app,
        width: Math.round(win.width),
        height: Math.round(win.height),
        x: Math.round(win.x),
        y: Math.round(win.y),
        primary: false,
        ...(win.focused ? { focused: true } : {}),
      }));
  }

  async listSources(): Promise<RemoteScreenSourceList> {
    const enabled = this.deps.isEnabled();
    const backend = this.deps.getBackend();
    const [caps, rawDisplays, rawWindows, preflightOk, virtualDisplaySupported] = await Promise.all(
      [
        backend.capabilities(),
        backend.displays().catch(() => []),
        backend.windows().catch(() => []),
        this.deps.checkCapturePermission().catch(() => false),
        this.deps.virtualDisplay?.isAvailable().catch(() => false) ?? Promise.resolve(false),
      ]
    );
    const permissionGranted =
      preflightOk ||
      caps.capturePermission === 'granted' ||
      (caps.platform !== 'darwin' && caps.capture);
    const displays = this.formatDisplays(rawDisplays);
    const windows = this.formatWindows(rawWindows);

    return {
      supported: true,
      enabled,
      platform: caps.platform,
      permissionGranted,
      inputEnabled: caps.input,
      virtualDisplaySupported,
      ...(!virtualDisplaySupported && this.deps.virtualDisplaySetup?.()
        ? { virtualDisplaySetup: this.deps.virtualDisplaySetup() }
        : {}),
      virtualDisplaySourceId: this.deps.virtualDisplay?.getState().sourceId ?? null,
      displays,
      windows,
    };
  }

  private async resolveSource(sourceId: string): Promise<RemoteScreenSource | null> {
    const backend = this.deps.getBackend();
    if (sourceId === 'primary' || sourceId === 'desktop' || sourceId.startsWith('display:')) {
      const displays = this.formatDisplays(await backend.displays().catch(() => []));
      if (sourceId === 'primary' || sourceId === 'desktop') {
        return displays.find((d) => d.primary) ?? displays[0] ?? null;
      }
      return displays.find((d) => d.id === sourceId || d.id === `display:${sourceId}`) ?? null;
    }
    if (sourceId.startsWith('window:')) {
      const windows = this.formatWindows(await backend.windows().catch(() => []));
      return windows.find((w) => w.id === sourceId || w.id === `window:${sourceId}`) ?? null;
    }
    const [rawDisplays, rawWindows] = await Promise.all([
      backend.displays().catch(() => []),
      backend.windows().catch(() => []),
    ]);
    const displays = this.formatDisplays(rawDisplays);
    const displayMatch = displays.find((d) => d.id === sourceId || d.id === `display:${sourceId}`);
    if (displayMatch) return displayMatch;
    const windows = this.formatWindows(rawWindows);
    return windows.find((w) => w.id === sourceId || w.id === `window:${sourceId}`) ?? null;
  }

  async start(
    viewerId: number,
    opts: NormalizedStartOptions,
    sink: RemoteScreenSink
  ): Promise<RemoteScreenStartResult> {
    if (!this.deps.isEnabled()) {
      return {
        ok: false,
        code: 'disabled',
        error: 'Remote screen control is disabled on the desktop host.',
      };
    }
    const epoch = this.viewerEpoch.get(viewerId) ?? 0;
    const live = (): RemoteScreenStartResult | null => {
      if (!this.deps.isEnabled()) {
        return {
          ok: false,
          code: 'disabled',
          error: 'Remote screen control is disabled on the desktop host.',
        };
      }
      if ((this.viewerEpoch.get(viewerId) ?? 0) !== epoch) {
        return {
          ok: false,
          code: 'error',
          error: 'Remote screen viewer disconnected.',
        };
      }
      return null;
    };

    // 若旧观看端挂起保留的虚拟屏被另一个观看端接管，先撤掉再枚举画面源
    if (
      this.virtualDisplayGraceTimer &&
      this.virtualDisplayOwnerViewerId !== null &&
      this.virtualDisplayOwnerViewerId !== viewerId
    ) {
      await this.releaseVirtualDisplay();
      const leftAfterVd = live();
      if (leftAfterVd) return leftAfterVd;
    }

    const list = await this.listSources();
    const left = live();
    if (left) return left;
    if (!list.permissionGranted && list.platform !== 'darwin') {
      return {
        ok: false,
        code: 'unsupported',
        error: 'Screen capture is not available on the desktop host.',
      };
    }
    if (!list.permissionGranted) {
      return {
        ok: false,
        code: 'permission-denied',
        error: 'Screen Recording permission is required on the desktop host.',
      };
    }

    const source =
      opts.sourceId === 'primary' || opts.sourceId === 'desktop'
        ? (list.displays.find((d) => d.primary) ?? list.displays[0] ?? null)
        : (list.displays.find(
            (d) => d.id === opts.sourceId || d.id === `display:${opts.sourceId}`
          ) ??
          list.windows.find((w) => w.id === opts.sourceId || w.id === `window:${opts.sourceId}`) ??
          null);

    if (!source) {
      return {
        ok: false,
        code: 'source-not-found',
        error: `Screen source '${opts.sourceId}' not found.`,
      };
    }

    const mediaSourceId = this.screenLocked ? null : await this.deps.resolveMediaSourceId(source);
    const leftAfterSource = live();
    if (leftAfterSource) return leftAfterSource;
    if (!mediaSourceId && !this.screenLocked) {
      return {
        ok: false,
        code: 'source-not-found',
        error: `Unable to resolve capture stream for '${source.id}'.`,
      };
    }

    if (this.active) {
      const sameViewer = this.active.viewerId === viewerId;
      this.teardownActive('replaced', undefined, true, sameViewer);
    }

    const sessionId = randomUUID();
    const leaseOwner = `remote-screen:${sessionId}`;
    const leaseAbort = new AbortController();

    try {
      await this.deps.acquireForegroundLease(leaseOwner, leaseAbort.signal, FOREGROUND_LEASE_LABEL);
    } catch (error) {
      return {
        ok: false,
        code: 'busy',
        error: error instanceof Error ? error.message : 'Desktop mouse and keyboard are busy.',
      };
    }
    const leftAfterLease = live();
    if (leftAfterLease) {
      leaseAbort.abort();
      this.deps.releaseForegroundLease(leaseOwner);
      return leftAfterLease;
    }

    const scaled = fitAspectSize(source.width, source.height, opts.maxWidth, opts.maxHeight);
    const session: ActiveSession = {
      sessionId,
      viewerId,
      leaseOwner,
      leaseAbort,
      source,
      rect: { x: source.x, y: source.y, width: source.width, height: source.height },
      rectUpdatedAt: this.now(),
      opts,
      sink,
      mode: 'jpeg',
      capture: { kind: mediaSourceId && !this.screenLocked ? 'opening' : 'locked' },
      mdnsPending: new Set(),
      inputTail: Promise.resolve(),
      drag: null,
      tap: null,
      tapQuery: null,
      sourceEpoch: 0,
      captureTail: Promise.resolve(),
      idleTimer: undefined,
    };
    this.active = session;
    this.clearVirtualDisplayGraceTimer();
    if (this.deps.virtualDisplay?.getState().active) {
      this.virtualDisplayOwnerViewerId = viewerId;
    }
    this.resetIdleTimer(session);
    this.deps.keepDisplayAwake?.(true);

    try {
      await this.deps.banner.show(
        () => {
          if (this.active?.sessionId === sessionId) this.teardownActive('host-disconnected');
        },
        (reason) => {
          if (this.active?.sessionId === sessionId) this.teardownActive('error', reason);
        }
      );
      const leftAfterBanner = live();
      if (leftAfterBanner || this.active !== session) {
        if (this.active === session) {
          this.teardownActive('error', 'Remote screen session was cancelled.', false);
        }
        return (
          leftAfterBanner ?? {
            ok: false,
            code: 'error',
            error: 'Remote screen session was cancelled.',
          }
        );
      }
      if (mediaSourceId && session.capture.kind === 'opening') {
        const opened = this.openCapture(session, mediaSourceId);
        session.captureTail = opened.catch(() => undefined);
        await opened;
      }
    } catch (error) {
      if (this.active === session) {
        this.teardownActive('error', error instanceof Error ? error.message : String(error), false);
      }
      return {
        ok: false,
        code: 'error',
        error: error instanceof Error ? error.message : String(error),
      };
    }

    if (this.active !== session) {
      return { ok: false, code: 'error', error: 'Remote screen session was cancelled.' };
    }
    const leftAfterCapture = live();
    if (leftAfterCapture && !leftAfterCapture.ok) {
      this.teardownActive(
        leftAfterCapture.code === 'disabled' ? 'disabled' : 'error',
        leftAfterCapture.error,
        false
      );
      return leftAfterCapture;
    }

    sink.sendEvent({
      kind: 'started',
      sessionId,
      sourceId: source.id,
      width: scaled.width,
      height: scaled.height,
      mode: 'jpeg',
    });
    if (this.isCapturePaused(session)) {
      this.emitLocked(session);
      this.startLockPreview(session);
      // 开流途中就解锁了，那次解锁通知没有会话可恢复
      if (session.capture.kind === 'locked' && !this.screenLocked) this.resumeCapture(session);
    } else {
      this.startCursorWatcher(session);
      this.startClipboardWatcher(session);
      this.startSecureDesktopWatcher(session);
    }

    return {
      ok: true,
      sessionId,
      sourceId: source.id,
      width: scaled.width,
      height: scaled.height,
    };
  }

  private isCapturePaused(session: ActiveSession): boolean {
    return session.capture.kind === 'locked' || session.capture.kind === 'resuming';
  }

  private startDriver(session: ActiveSession, mediaSourceId: string): Promise<void> {
    const { maxWidth, maxHeight, fps, quality, relayLimit } = session.opts;
    return this.ensureDriver().start({
      sessionId: session.sessionId,
      mediaSourceId,
      maxWidth,
      maxHeight,
      fps,
      quality,
      ...(relayLimit ? { relayLimit } : {}),
    });
  }

  /** 首次开采集。途中锁屏不算失败，会话停在「已锁屏」等解锁 */
  private async openCapture(session: ActiveSession, mediaSourceId: string): Promise<void> {
    const opening = session.capture;
    try {
      await this.startDriver(session, mediaSourceId);
    } catch (error) {
      if (session.capture === opening) await delay(LOCK_NOTICE_GRACE_MS);
      if (session.capture === opening) throw error;
      return;
    }
    if (session.capture === opening) session.capture = { kind: 'running' };
    else this.dropLateCapture(session);
  }

  /** 开成功时会话已经又锁屏或结束了：别让屏幕继续被采集 */
  private dropLateCapture(session: ActiveSession): void {
    if (!this.active || (this.active === session && session.capture.kind === 'locked')) {
      this.driver?.stop();
    }
  }

  private pauseCapture(session: ActiveSession): void {
    if (session.capture.kind === 'locked') return;
    session.sourceEpoch += 1;
    session.capture = { kind: 'locked' };
    void this.endDrag(session).catch(() => undefined);
    session.video?.stopped('screen-locked');
    this.driver?.stop();
    session.mode = 'jpeg';
    this.emitLocked(session);
    console.log('[remote-screen] paused: screen locked');
    this.startLockPreview(session);
  }

  private emitLocked(session: ActiveSession, needsReinstall = false): void {
    const turnOn = this.deps.lockViewSetup?.();
    const viewOn = this.deps.isLockViewEnabled?.() === true;
    const setup = viewOn ? needsReinstall && turnOn && 'reinstall' : turnOn;
    session.sink.sendEvent({
      kind: 'screen-lock',
      sessionId: session.sessionId,
      locked: true,
      ...(setup ? { setup } : {}),
    });
  }

  private sendScreenState(session: ActiveSession): void {
    if (this.screenLocked || this.isCapturePaused(session)) {
      this.emitLocked(session);
      if (session.lockPreview?.announced) {
        session.sink.sendEvent({
          kind: 'screen-lock-preview',
          sessionId: session.sessionId,
          active: true,
        });
      }
      return;
    }
    session.sink.sendEvent({
      kind: 'screen-lock',
      sessionId: session.sessionId,
      locked: false,
    });
  }

  private startLockPreview(session: ActiveSession): void {
    this.stopLockPreview(session, true);
    if (!this.screenLocked || session.capture.kind !== 'locked' || this.active !== session) return;
    if (!this.deps.isLockViewEnabled?.() || !this.deps.createLockPreview) return;
    const source = this.deps.createLockPreview();
    const preview: LockPreview = { source, announced: false, unacked: null };
    const { maxWidth, maxHeight, quality, relayLimit } = session.opts;
    session.lockPreview = preview;
    const displayId =
      session.source.kind === 'display'
        ? session.source.id.replace(/^display:/, '')
        : this.deps.primaryDisplayId();
    try {
      source.start(
        {
          sessionId: session.sessionId,
          displayId,
          maxWidth: Math.min(maxWidth, relayLimit?.maxWidth ?? maxWidth),
          maxHeight: Math.min(maxHeight, relayLimit?.maxHeight ?? maxHeight),
          quality: Math.min(quality, relayLimit?.quality ?? quality),
        },
        {
          onFrame: (frame) => {
            if (this.active !== session || session.lockPreview !== preview) return;
            if (session.capture.kind !== 'locked' || !this.screenLocked) return;
            if (!this.deps.isLockViewEnabled?.()) {
              this.stopLockPreview(session, true);
              return;
            }
            const { unacked } = preview;
            if (unacked && this.now() - unacked.at < LOCK_PREVIEW_ACK_MS) return;
            preview.unacked = { seq: frame.seq, at: this.now() };
            if (!preview.announced) {
              preview.announced = true;
              session.sink.sendEvent({
                kind: 'screen-lock-preview',
                sessionId: session.sessionId,
                active: true,
              });
              this.emitLockInputState(session);
            }
            session.sink.sendFrame({
              sessionId: session.sessionId,
              seq: frame.seq,
              sourceId: session.source.id,
              mimeType: 'image/jpeg',
              data: frame.data,
              width: frame.width,
              height: frame.height,
              ts: frame.ts,
            });
          },
          onUnavailable: (needsReinstall) => {
            if (this.active !== session || session.lockPreview !== preview) return;
            this.stopLockPreview(session, true);
            if (needsReinstall && this.deps.lockViewSetup?.()) this.emitLocked(session, true);
            console.log('[remote-screen] lock picture unavailable');
          },
        }
      );
    } catch {
      this.stopLockPreview(session, true);
      console.log('[remote-screen] lock picture unavailable');
    }
  }

  private stopLockPreview(session: ActiveSession, announce: boolean): void {
    const preview = session.lockPreview;
    if (!preview) return;
    session.lockPreview = undefined;
    preview.source.stop();
    if (announce && preview.announced) {
      session.sink.sendEvent({
        kind: 'screen-lock-preview',
        sessionId: session.sessionId,
        active: false,
      });
    }
  }

  private startSecureDesktopWatcher(session: ActiveSession): void {
    this.stopSecureDesktopWatcher();
    if (
      !this.deps.isSecureDesktopActive ||
      !this.deps.createSecureDesktopPreview ||
      this.screenLocked
    ) {
      return;
    }
    const tick = () => {
      if (this.active !== session || this.screenLocked || session.capture.kind !== 'running') {
        return;
      }
      const active = Boolean(this.deps.isSecureDesktopActive?.());
      if (!active) {
        session.secureDesktopFailed = false;
        if (session.secureDesktop) this.exitSecureDesktop(session, true);
        return;
      }
      if (!session.secureDesktop && !session.secureDesktopFailed) {
        this.enterSecureDesktop(session);
      }
    };
    tick();
    this.secureDesktopWatcher = setInterval(tick, this.secureDesktopPollMs);
    this.secureDesktopWatcher.unref?.();
  }

  private stopSecureDesktopWatcher(): void {
    if (!this.secureDesktopWatcher) return;
    clearInterval(this.secureDesktopWatcher);
    this.secureDesktopWatcher = undefined;
  }

  private enterSecureDesktop(session: ActiveSession): void {
    if (
      this.active !== session ||
      this.screenLocked ||
      session.secureDesktop ||
      session.secureDesktopFailed ||
      !this.deps.createSecureDesktopPreview
    ) {
      return;
    }
    const source = this.deps.createSecureDesktopPreview();
    const nativePaused = this.nativeSession?.pause(session.sessionId) ?? false;
    const sd: SecureDesktopSession = {
      source,
      primaryRect: null,
      receivedFrame: false,
      nativePaused,
      driverEnded: false,
    };
    session.secureDesktop = sd;
    session.sourceEpoch += 1;
    // UAC 始终展示在主物理屏，按主屏边界映射远控点位
    void this.deps
      .getBackend()
      .displays()
      .then((displays) => {
        if (this.active !== session || session.secureDesktop !== sd) return;
        const primaryId = this.deps.primaryDisplayId();
        const primary =
          (primaryId ? displays.find((d) => d.id === primaryId) : undefined) ?? displays[0];
        if (primary && primary.width > 0 && primary.height > 0) {
          sd.primaryRect = {
            x: Math.round(primary.x),
            y: Math.round(primary.y),
            width: Math.round(primary.width),
            height: Math.round(primary.height),
          };
        }
      })
      .catch(() => undefined);

    if (!nativePaused) {
      this.nativeSession?.stop();
      this.driver?.stop();
      session.mode = 'jpeg';
    }
    session.sink.sendEvent({
      kind: 'secure-desktop',
      sessionId: session.sessionId,
      active: true,
    });
    const { maxWidth, maxHeight, quality, relayLimit } = session.opts;
    try {
      source.start(
        {
          maxWidth: Math.min(SECURE_DESKTOP_MAX_WIDTH, maxWidth, relayLimit?.maxWidth ?? maxWidth),
          maxHeight: Math.min(
            SECURE_DESKTOP_MAX_HEIGHT,
            maxHeight,
            relayLimit?.maxHeight ?? maxHeight
          ),
          quality: Math.min(quality, relayLimit?.quality ?? quality),
        },
        {
          onFrame: (frame) => {
            if (this.active !== session || session.secureDesktop !== sd || this.screenLocked) {
              return;
            }
            sd.receivedFrame = true;
            session.sink.sendFrame({
              sessionId: session.sessionId,
              seq: frame.seq,
              sourceId: session.source.id,
              mimeType: 'image/jpeg',
              data: frame.data,
              width: frame.width,
              height: frame.height,
              ts: frame.ts,
            });
          },
          onInactive: () => {
            if (this.active !== session || session.secureDesktop !== sd) return;
            if (!sd.receivedFrame && this.deps.isSecureDesktopActive?.()) {
              session.secureDesktopFailed = true;
            }
            this.exitSecureDesktop(session, true);
          },
        }
      );
    } catch {
      if (this.deps.isSecureDesktopActive?.()) session.secureDesktopFailed = true;
      this.exitSecureDesktop(session, true);
    }
  }

  private exitSecureDesktop(session: ActiveSession, reopen: boolean): void {
    const sd = session.secureDesktop;
    if (!sd) return;
    session.secureDesktop = undefined;
    sd.source.stop();
    if (!reopen || this.active !== session || this.screenLocked) return;

    // Native 通道保活：立即恢复编码推流并通知客户端切回原生画布，免去重开采集与 ICE 握手
    if (sd.nativePaused && this.nativeSession?.resume(session.sessionId)) {
      session.sink.sendEvent({
        kind: 'secure-desktop',
        sessionId: session.sessionId,
        active: false,
      });
      if (sd.driverEnded) {
        const current = () =>
          this.active === session &&
          !this.screenLocked &&
          !session.secureDesktop &&
          session.capture.kind === 'running';
        session.captureTail = session.captureTail.then(async () => {
          if (!current()) return;
          const result = await this.reopenCapture(session, current).catch(() => 'error' as const);
          if (result === 'opened' && current()) {
            this.driver?.confirmWebRtcVideo(session.sessionId);
          }
        });
      }
      return;
    }

    if (sd.nativePaused) {
      this.driver?.stop();
      session.mode = 'jpeg';
    }
    session.secureDesktopReopening = true;
    const current = () =>
      this.active === session &&
      !this.screenLocked &&
      !session.secureDesktop &&
      session.capture.kind === 'running';
    session.captureTail = session.captureTail.then(async () => {
      try {
        if (!current()) return;
        const result = await this.reopenCapture(session, current).catch(() => 'error' as const);
        if (!current()) {
          if (result === 'opened' && (session.secureDesktop || this.screenLocked)) {
            this.driver?.stop();
          }
          return;
        }
        if (result === 'opened') {
          session.sink.sendEvent({
            kind: 'secure-desktop',
            sessionId: session.sessionId,
            active: false,
          });
          return;
        }
        this.teardownActive('resume-failed', result);
      } finally {
        if (this.active === session) session.secureDesktopReopening = false;
      }
    });
  }

  onLockViewEnabledChanged(enabled: boolean): void {
    const session = this.active;
    if (!session) return;
    if (!enabled) this.stopLockPreview(session, true);
    if (session.capture.kind !== 'locked' || !this.screenLocked) return;
    this.emitLocked(session);
    if (enabled) this.startLockPreview(session);
  }

  onLockInputEnabledChanged(): void {
    if (this.active?.lockPreview?.announced) this.emitLockInputState(this.active);
  }

  /** 解锁后按会话当前的画面源和画质重开；试满次数仍不行才结束会话 */
  private resumeCapture(session: ActiveSession): void {
    this.stopLockPreview(session, true);
    const resuming: CaptureState = { kind: 'resuming' };
    session.capture = resuming;
    const current = () => this.active === session && session.capture === resuming;
    const run = async (): Promise<void> => {
      let failure: RemoteScreenResumeFailure = 'error';
      for (const wait of RESUME_WAITS_MS) {
        if (wait > 0) await delay(wait);
        if (!current()) return;
        const result = await this.reopenAttempt(session, current);
        if (!current()) {
          if (result === 'opened') this.dropLateCapture(session);
          return;
        }
        if (result === 'opened') {
          session.capture = { kind: 'running' };
          this.resetIdleTimer(session);
          session.sink.sendEvent({
            kind: 'screen-lock',
            sessionId: session.sessionId,
            locked: false,
          });
          console.log('[remote-screen] resumed: screen unlocked');
          return;
        }
        failure = result;
      }
      this.teardownActive('resume-failed', failure);
    };
    session.captureTail = session.captureTail.then(run);
  }

  private async reopenAttempt(
    session: ActiveSession,
    current: () => boolean
  ): Promise<'opened' | RemoteScreenResumeFailure> {
    const attemptSeq = ++this.reopenSeq;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = this.reopenCapture(
      session,
      () => current() && !timedOut,
      () => {
        if (timedOut && this.reopenSeq === attemptSeq) {
          this.driver?.stop();
        }
      }
    ).catch(() => 'error' as const);
    const timeout = new Promise<RemoteScreenResumeFailure>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        this.driver?.cancelStart?.();
        resolve('error');
      }, REOPEN_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      return await Promise.race([attempt, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async reopenCapture(
    session: ActiveSession,
    current: () => boolean,
    onTimedOutLateOpen?: () => void
  ): Promise<'opened' | RemoteScreenResumeFailure> {
    const list = await this.listSources();
    if (!list.permissionGranted) return 'permission-denied';
    let source = [...list.displays, ...list.windows].find((item) => item.id === session.source.id);
    // 锁屏期间显示器休眠/唤醒后可能被系统重新枚举成新 id：显示器源回落到当前主屏
    if (!source && session.source.kind === 'display') {
      source = list.displays.find((item) => item.primary) ?? list.displays[0];
    }
    if (!source) return 'source-not-found';
    const resolved = await this.deps.resolveMediaSourceId(source).catch(() => 'error' as const);
    if (resolved === 'error') return 'error';
    if (!resolved) return 'source-not-found';
    const mediaSourceId = resolved;
    if (!current()) return 'error';
    await this.startDriver(session, mediaSourceId);
    if (!current()) {
      this.dropLateCapture(session);
      onTimedOutLateOpen?.();
      return 'error';
    }
    if (
      source.id !== session.source.id ||
      source.x !== session.source.x ||
      source.y !== session.source.y ||
      source.width !== session.source.width ||
      source.height !== session.source.height
    ) {
      const previous = session.source;
      session.sourceEpoch += 1;
      session.nativeCrop = null;
      session.source = source;
      session.rect = {
        x: source.x,
        y: source.y,
        width: source.width,
        height: source.height,
      };
      session.rectUpdatedAt = this.now();
      this.nativeSession?.onSourceChanged(session.sessionId, source);
      const scaled = fitAspectSize(
        source.width,
        source.height,
        session.opts.maxWidth,
        session.opts.maxHeight
      );
      session.sink.sendEvent({
        kind: 'source-changed',
        sessionId: session.sessionId,
        sourceId: source.id,
        width: scaled.width,
        height: scaled.height,
      });
      if (previous.id !== source.id) {
        console.log(`[remote-screen] resumed on replacement display: ${source.id}`);
      }
    }
    return 'opened';
  }

  /** 排到前一个采集改动之后再跑；会话与开关在真正执行时才检查 */
  private changeCapture<T extends { ok: boolean }>(
    viewerId: number,
    sessionId: string,
    change: (session: ActiveSession) => Promise<T>
  ): Promise<T | { ok: false; error: string }> {
    const run = async (): Promise<T | { ok: false; error: string }> => {
      const session = this.active;
      if (!session || session.viewerId !== viewerId || session.sessionId !== sessionId) {
        return { ok: false, error: 'No matching active remote screen session.' };
      }
      if (!this.deps.isEnabled()) {
        this.teardownActive('disabled');
        return { ok: false, error: 'Remote screen control is disabled.' };
      }
      return change(session);
    };
    const session = this.active;
    if (!session || session.sessionId !== sessionId) return run();
    const result = session.captureTail.then(run);
    session.captureTail = result.catch(() => undefined);
    return result;
  }

  switchSource(
    viewerId: number,
    sessionId: string,
    sourceId: string
  ): Promise<RemoteScreenSwitchResult> {
    return this.changeCapture(viewerId, sessionId, (session) =>
      this.applySource(session, sourceId)
    );
  }

  /** Native 活跃切显示器时，隐藏 Chromium 兜底采集窗在后台异步跟进；带代次校验防旧源反写 */
  private syncFallbackDriverForSource(
    session: ActiveSession,
    source: RemoteScreenDisplay,
    epoch: number
  ): void {
    const stillValid = () =>
      this.active === session &&
      session.sourceEpoch === epoch &&
      session.capture.kind !== 'locked' &&
      !session.secureDesktop;
    const sync = (async () => {
      if (!stillValid()) return;
      // 只读解析立刻发起，不被已作废源的 desktopCapturer 重试队列阻塞
      const mediaSourceId = await this.deps.resolveMediaSourceId(source).catch(() => null);
      if (!stillValid()) return;
      if (!mediaSourceId) {
        console.warn(
          `[remote-screen] desktopCapturer did not resolve '${source.id}' yet; continuing switch on active native stream`
        );
        return;
      }
      const op = (session.driverOp ?? Promise.resolve())
        .catch(() => undefined)
        .then(async () => {
          if (!stillValid()) return;
          try {
            await this.ensureDriver().switchSource(
              mediaSourceId,
              session.opts.maxWidth,
              session.opts.maxHeight
            );
          } catch (error) {
            console.warn(
              `[remote-screen] fallback driver switchSource failed for '${source.id}'; continuing on native stream`,
              error
            );
            return;
          }
          if (stillValid() && this.nativeSession?.activeSessionId === session.sessionId) {
            this.driver?.confirmWebRtcVideo(session.sessionId);
          }
        });
      session.driverOp = op;
      await op;
    })();
    session.driverSync = sync;
  }

  /** Native 活跃调画质时，后台异步通知隐藏 Chromium 兜底 driver，不阻塞 Native 立即生效 */
  private syncFallbackDriverOptions(session: ActiveSession, opts: RemoteScreenStreamOptions): void {
    const epoch = session.sourceEpoch;
    const prevSync = session.driverSync ?? Promise.resolve();
    const sync = prevSync
      .catch(() => undefined)
      .then(async () => {
        if (
          this.active !== session ||
          session.sourceEpoch !== epoch ||
          session.capture.kind === 'locked' ||
          session.secureDesktop ||
          session.secureDesktopReopening
        ) {
          return;
        }
        const op = (session.driverOp ?? Promise.resolve())
          .catch(() => undefined)
          .then(async () => {
            if (
              this.active !== session ||
              session.sourceEpoch !== epoch ||
              session.capture.kind === 'locked' ||
              session.secureDesktop ||
              session.secureDesktopReopening
            ) {
              return;
            }
            await this.ensureDriver()
              .updateOptions(opts)
              .catch(() => undefined);
          });
        session.driverOp = op;
        await op;
      });
    session.driverSync = sync;
  }

  private async applySource(
    session: ActiveSession,
    sourceId: string
  ): Promise<RemoteScreenSwitchResult> {
    const source = await this.resolveSource(sourceId);
    if (!source) {
      return { ok: false, error: `Screen source '${sourceId}' not found.` };
    }
    const nativeDisplayActive =
      source.kind === 'display' && this.nativeSession?.activeSessionId === session.sessionId;
    // 锁屏时只记下选了哪个，解锁后按它重开；
    // 原生直连（enso-screen-stream）在切显示器时由 DXGI/SCK 按物理坐标秒切，
    // 隐藏 Chromium 采集窗仅作降级兜底，放到后台异步同步，避免阻塞虚拟屏切换 1.5~3.5 秒。
    if (session.capture.kind !== 'locked' && !nativeDisplayActive) {
      session.sourceEpoch += 1;
      if (session.driverSync) {
        await session.driverSync.catch(() => undefined);
      }
      if (this.active !== session) {
        return { ok: false, error: 'Session closed during source switch.' };
      }
      const mediaSourceId = await this.deps.resolveMediaSourceId(source).catch(() => null);
      if (!mediaSourceId) {
        return { ok: false, error: `Unable to resolve capture stream for '${source.id}'.` };
      }
      try {
        await this.ensureDriver().switchSource(
          mediaSourceId,
          session.opts.maxWidth,
          session.opts.maxHeight
        );
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    if (this.active !== session) {
      return { ok: false, error: 'Session closed during source switch.' };
    }
    const nextEpoch = ++session.sourceEpoch;
    const previousSource = session.source;
    const prevCropSourceId = session.nativeCrop?.sourceId ?? null;
    session.nativeCrop = null;
    void this.endDrag(session).catch(() => undefined);
    session.source = source;
    this.nativeSession?.onSourceChanged(session.sessionId, source);
    if (session.capture.kind !== 'locked' && nativeDisplayActive && source.kind === 'display') {
      this.syncFallbackDriverForSource(session, source, nextEpoch);
    }
    if (session.lockPreview) this.startLockPreview(session);
    session.rect = { x: source.x, y: source.y, width: source.width, height: source.height };
    session.rectUpdatedAt = this.now();
    this.resetIdleTimer(session);
    if (
      ((previousSource.kind === 'window' && previousSource.id !== source.id) ||
        (prevCropSourceId !== null && prevCropSourceId !== source.id)) &&
      this.windowFitManager?.hasFittedWindows()
    ) {
      await this.windowFitManager.restoreAll().catch(() => undefined);
    }
    const scaled = fitAspectSize(
      source.width,
      source.height,
      session.opts.maxWidth,
      session.opts.maxHeight
    );
    session.sink.sendEvent({
      kind: 'source-changed',
      sessionId: session.sessionId,
      sourceId: source.id,
      width: scaled.width,
      height: scaled.height,
    });
    return {
      ok: true,
      sourceId: source.id,
      width: scaled.width,
      height: scaled.height,
    };
  }

  updateOptions(
    viewerId: number,
    sessionId: string,
    opts: RemoteScreenStreamOptions
  ): Promise<RemoteScreenUpdateOptionsResult> {
    return this.changeCapture(viewerId, sessionId, (session) => this.applyOptions(session, opts));
  }

  private async applyOptions(
    session: ActiveSession,
    opts: RemoteScreenStreamOptions
  ): Promise<RemoteScreenUpdateOptionsResult> {
    const nativeActive = this.nativeSession?.activeSessionId === session.sessionId;
    if (!nativeActive) {
      try {
        if (
          session.capture.kind !== 'locked' &&
          !session.secureDesktop &&
          !session.secureDesktopReopening
        ) {
          await this.ensureDriver().updateOptions(opts);
        }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    if (this.active !== session) {
      return { ok: false, error: 'Session closed during quality update.' };
    }
    session.opts = {
      ...session.opts,
      maxWidth: opts.maxWidth,
      maxHeight: opts.maxHeight,
      fps: opts.fps,
      quality: opts.quality,
      relayLimit: opts.relayLimit,
    };
    this.nativeSession?.updateOptions(
      session.sessionId,
      opts.maxWidth,
      opts.maxHeight,
      opts.fps,
      opts.relayLimit ?? null
    );
    if (
      nativeActive &&
      session.capture.kind !== 'locked' &&
      !session.secureDesktop &&
      !session.secureDesktopReopening
    ) {
      this.syncFallbackDriverOptions(session, opts);
    }
    this.resetIdleTimer(session);
    const baseRect = session.nativeCrop ? session.rect : session.source;
    const scaled = fitAspectSize(baseRect.width, baseRect.height, opts.maxWidth, opts.maxHeight);
    return {
      ok: true,
      width: scaled.width,
      height: scaled.height,
      fps: opts.fps,
      quality: opts.quality,
    };
  }

  ack(viewerId: number, sessionId: string, seq: number): void {
    const session = this.active;
    if (!session || session.viewerId !== viewerId || session.sessionId !== sessionId) return;
    if (!this.deps.isEnabled()) {
      this.teardownActive('disabled');
      return;
    }
    this.resetIdleTimer(session);
    const preview = session.lockPreview;
    if (preview) {
      if (preview.unacked && seq >= preview.unacked.seq) preview.unacked = null;
      return;
    }
    this.driver?.ack(sessionId, seq);
  }

  async nudge(viewerId: number, sessionId: string): Promise<RemoteScreenSimpleResult> {
    const session = this.active;
    if (!session || session.viewerId !== viewerId || session.sessionId !== sessionId) {
      return { ok: false, error: 'No matching active remote screen session.' };
    }
    if (!this.deps.isEnabled()) {
      this.teardownActive('disabled');
      return { ok: false, error: 'Remote screen control is disabled.' };
    }
    this.resetIdleTimer(session);
    try {
      await this.ensureDriver().nudge(sessionId);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private getWindowFitManager(): WindowFitManager {
    if (this.windowFitManager) return this.windowFitManager;
    if (this.deps.windowFitManager) {
      this.windowFitManager = this.deps.windowFitManager;
      return this.windowFitManager;
    }
    const findWindow = async (windowId: string) =>
      (await this.deps.getBackend().windows()).find((item) => item.id === windowId);
    this.windowFitManager = createWindowFitManager({
      ...(this.platformName ? { platform: this.platformName as NodeJS.Platform } : {}),
      ...createFileLedgerStore(this.deps.windowFitLedgerPath()),
      getWindowBounds: async (target) => {
        if (target.rect && target.rect.width > 0 && target.rect.height > 0) {
          return target.rect;
        }
        const win = await findWindow(target.windowId);
        return win ? { x: win.x, y: win.y, width: win.width, height: win.height } : null;
      },
      setWindowBounds: async (target, rect) => {
        const placed = await placeWindow(this.deps.getBackend(), target.windowId, rect, {
          requireResize: true,
        });
        if (!placed.ok) throw new WindowBoundsError(placed.reason);
        return placed.bounds;
      },
      sendZoomChord: (target, keys) => this.sendZoomChord(target, keys),
      now: this.now,
    });
    return this.windowFitManager;
  }

  /** 前台按键只会送给最前面的 app，不看 target：窗口没真正到前面就不能发 */
  private async sendZoomChord(target: WindowFitTargetIdentity, keys: string[]): Promise<void> {
    if (this.screenLocked) throw new Error(SCREEN_LOCKED_ERROR);
    const backend = this.deps.getBackend();
    let windows = await backend.windows();
    if (windows.find((item) => item.id === target.windowId)?.focused !== true) {
      await backend.raise(target.windowId);
      windows = await backend.windows();
      if (windows.find((item) => item.id === target.windowId)?.focused !== true) {
        throw new Error(`Window '${target.windowId}' could not be brought to the front.`);
      }
    }
    await this.assertTargetsAllowed([], windows);
    try {
      await backend.keyChord(target.windowId, keys, { delivery: 'foreground' });
    } finally {
      this.scheduleEndRun();
    }
  }

  async recoverFittedWindows(): Promise<WindowFitRestoreSummary> {
    const windows = await this.deps
      .getBackend()
      .windows()
      .catch(() => [] as ComputerWindowInfo[]);
    // 读不到窗口列表不等于窗口都关了：留着账本，下次启动再恢复
    if (windows.length === 0) return { restored: [], failed: [] };
    const openWindows = windows.map((win) => ({
      windowId: win.id,
      app: win.app,
      title: win.title,
      ...(win.pid !== undefined ? { pid: win.pid } : {}),
    }));
    return this.getWindowFitManager().recoverFromLedger(openWindows);
  }

  private pickContainingDisplay(
    win: Pick<ComputerWindowInfo, 'x' | 'y' | 'width' | 'height'>,
    displays: readonly {
      id: string;
      x: number;
      y: number;
      width: number;
      height: number;
      scaleFactor?: number;
    }[]
  ) {
    if (displays.length === 0) return null;
    const centerX = win.x + win.width / 2;
    const centerY = win.y + win.height / 2;
    const containing = displays.find(
      (d) => centerX >= d.x && centerX < d.x + d.width && centerY >= d.y && centerY < d.y + d.height
    );
    const primaryId = this.deps.primaryDisplayId();
    return containing ?? displays.find((d) => d.id === primaryId) ?? displays[0];
  }

  private clearNativeCrop(session: ActiveSession, notifyClient: boolean): void {
    if (!session.nativeCrop) return;
    session.nativeCrop = null;
    this.nativeSession?.clearCrop?.(session.sessionId);
    session.rect = {
      x: session.source.x,
      y: session.source.y,
      width: session.source.width,
      height: session.source.height,
    };
    session.rectUpdatedAt = this.now();
    if (notifyClient && this.active === session) {
      const scaled = fitAspectSize(
        session.source.width,
        session.source.height,
        session.opts.maxWidth,
        session.opts.maxHeight
      );
      session.sink.sendEvent({
        kind: 'source-changed',
        sessionId: session.sessionId,
        sourceId: session.source.id,
        width: scaled.width,
        height: scaled.height,
      });
    }
  }

  private async assertWindowMutationAllowed(
    win: ComputerWindowInfo,
    opts?: { allowSelf?: boolean }
  ): Promise<void> {
    if (this.isBannerWindow(win)) {
      throw new Error('Refusing remote window operation on EnsoCode banner.');
    }
    const allowSelf = opts?.allowSelf === true;
    if (!allowSelf && (win.pid === process.pid || isEnsoCodeAppName(win.app))) {
      throw new Error('Refusing remote window operation on EnsoCode.');
    }
    assertWindowOwnerAllowed({ app: win.app, title: win.title });
    const backend = this.deps.getBackend();
    if (backend.appForTarget) {
      const app = await backend.appForTarget(win.id);
      if (!allowSelf && app?.pid === process.pid) {
        throw new Error('Refusing remote window operation on EnsoCode.');
      }
      if (app) {
        const blocked = matchSensitiveTarget(app);
        if (blocked) {
          throw new Error(`Blocked remote window operation on ${app.name}: ${blocked.reason}`);
        }
        // 操作按窗口而不是按坐标投递，盖在上面的是谁无关紧要
        return;
      }
    }
    const center = {
      x: Math.round(win.x + win.width / 2),
      y: Math.round(win.y + win.height / 2),
    };
    await this.assertTargetsAllowed([center]);
  }

  fitWindow(
    viewerId: number,
    sessionId: string,
    opts: NormalizedFitWindowOptions
  ): Promise<RemoteScreenFitWindowResult> {
    return this.changeCapture(viewerId, sessionId, (session) => this.applyFit(session, opts));
  }

  private async applyFit(
    session: ActiveSession,
    opts: NormalizedFitWindowOptions
  ): Promise<RemoteScreenFitWindowResult> {
    this.resetIdleTimer(session);
    // 改窗口字号要发按键
    if (session.capture.kind === 'locked') return { ok: false, error: SCREEN_LOCKED_ERROR };

    if (
      opts.sourceId.startsWith('display:') ||
      opts.sourceId === 'primary' ||
      opts.sourceId === 'desktop'
    ) {
      return { ok: false, error: 'Window fit requires a window source.' };
    }
    const backend = this.deps.getBackend();
    const platform = this.platformName ?? (await backend.capabilities()).platform;
    this.platformName = platform;
    if (platform !== 'darwin' && platform !== 'win32') {
      return { ok: false, error: 'Window fit is only supported on macOS and Windows.' };
    }
    const rawId = opts.sourceId.replace(/^window:/, '');
    const [windows, displays] = await Promise.all([
      backend.windows().catch(() => [] as ComputerWindowInfo[]),
      backend.displays().catch(() => []),
    ]);
    const win = windows.find((item) => item.id === rawId);
    if (!win || win.width <= 0 || win.height <= 0) {
      return { ok: false, error: `Window '${opts.sourceId}' not found.`, reason: 'closed' };
    }

    try {
      await this.assertWindowMutationAllowed(win, { allowSelf: true });
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        reason: 'protected',
      };
    }

    const chosenDisplay = this.pickContainingDisplay(win, displays);
    const workArea = chosenDisplay
      ? (this.deps.displayWorkArea(chosenDisplay.id) ?? belowMenuBar(chosenDisplay))
      : belowMenuBar({ x: 0, y: 0, width: 1920, height: 1080 });
    if (this.active !== session) {
      return { ok: false, error: 'Session closed during window fit.' };
    }
    const fitting = this.getWindowFitManager().fitWindow(
      {
        windowId: win.id,
        app: win.app,
        title: win.title,
        ...(win.pid !== undefined ? { pid: win.pid } : {}),
        rect: {
          x: Math.round(win.x),
          y: Math.round(win.y),
          width: Math.round(win.width),
          height: Math.round(win.height),
        },
      },
      workArea,
      {
        aspectWidth: opts.aspectWidth,
        aspectHeight: opts.aspectHeight,
        zoomSteps: opts.zoomSteps,
      }
    );
    const result = await fitting.catch((error: unknown) => ({
      ok: false as const,
      error: error instanceof Error ? error.message : String(error),
    }));

    if (!result.ok) return result;
    if (this.active !== session) {
      return { ok: false, error: 'Session closed during window fit.' };
    }

    // Native 整屏流活跃时，直接在宿主机侧原地裁剪到适配窗口区域并置顶，避免切 window 源触发降级 WebRTC 与重建流
    if (
      chosenDisplay &&
      this.nativeSession?.activeSessionId === session.sessionId &&
      typeof this.nativeSession.setCrop === 'function'
    ) {
      const displayIndex = displays.findIndex((d) => d.id === chosenDisplay.id);
      const primaryId = this.deps.primaryDisplayId() ?? displays[0]?.id ?? null;
      const isPrimary =
        chosenDisplay.id === primaryId || (primaryId === null && displayIndex === 0);
      const displaySource: RemoteScreenDisplay = {
        kind: 'display',
        id: `display:${chosenDisplay.id}`,
        name: isPrimary
          ? `Display ${Math.max(1, displayIndex + 1)} (Primary)`
          : `Display ${Math.max(1, displayIndex + 1)}`,
        width: Math.max(1, Math.round(chosenDisplay.width)),
        height: Math.max(1, Math.round(chosenDisplay.height)),
        x: Math.round(chosenDisplay.x),
        y: Math.round(chosenDisplay.y),
        scaleFactor: chosenDisplay.scaleFactor ?? 1,
        primary: isPrimary,
      };
      const cropRect = computeNativeCropRect(result.rect, displaySource, platform);
      if (cropRect && this.nativeSession.setCrop(session.sessionId, displaySource, cropRect)) {
        await backend.raise(win.id).catch(() => undefined);
        session.source = displaySource;
        session.nativeCrop = {
          windowId: win.id,
          sourceId: `window:${win.id}`,
          display: displaySource,
          cropRect,
        };
        session.rect = { ...result.rect };
        session.rectUpdatedAt = this.now();
        return {
          ok: true,
          sourceId: `window:${win.id}`,
          width: result.rect.width,
          height: result.rect.height,
          zoomSteps: result.zoomSteps,
          ...(result.restoredPrevious ? { restoredPrevious: true } : {}),
          nativeCropped: true,
        };
      }
    }

    if (session.source.kind === 'window' && session.source.id === `window:${win.id}`) {
      session.rect = { ...result.rect };
      session.source = {
        ...session.source,
        x: result.rect.x,
        y: result.rect.y,
        width: result.rect.width,
        height: result.rect.height,
      };
      session.rectUpdatedAt = this.now();
    }

    return {
      ok: true,
      sourceId: `window:${win.id}`,
      width: result.rect.width,
      height: result.rect.height,
      zoomSteps: result.zoomSteps,
      ...(result.restoredPrevious ? { restoredPrevious: true } : {}),
    };
  }

  restoreWindows(viewerId: number, sessionId: string): Promise<RemoteScreenRestoreResult> {
    return this.changeCapture(viewerId, sessionId, (session) => this.applyRestore(session));
  }

  private async applyRestore(session: ActiveSession): Promise<RemoteScreenRestoreResult> {
    this.resetIdleTimer(session);
    if (session.capture.kind === 'locked') return { ok: false, error: SCREEN_LOCKED_ERROR };

    const activeWindowId = session.nativeCrop?.sourceId ?? session.source.id;
    const summary = await this.getWindowFitManager().restoreAll();
    if (this.active === session) {
      if (session.nativeCrop) {
        this.clearNativeCrop(session, true);
      } else if (session.source.kind === 'window') {
        session.rectUpdatedAt = 0;
        session.source = { ...session.source, ...(await this.refreshSourceRect(session)) };
      }
    }
    const [failure] = summary.failed;
    if (!failure) return { ok: true };
    const shownFailed = summary.failed.some((item) => `window:${item.windowId}` === activeWindowId);
    if (summary.restored.length > 0 && !shownFailed) {
      return { ok: true, incomplete: failure.reason ?? 'failed' };
    }
    const reason = summary.failed.find((item) => item.reason)?.reason;
    return {
      ok: false,
      error: summary.failed.map((item) => item.error).join('; '),
      ...(reason ? { reason } : {}),
    };
  }

  async listApps(_viewerId: number): Promise<RemoteScreenAppListResult> {
    if (!this.deps.isEnabled()) {
      return { ok: false, error: 'Remote screen control is disabled on the desktop host.' };
    }
    try {
      const listAppsFn = this.deps.listInstalledApps ?? (() => listInstalledApps());
      const [installed, windows] = await Promise.all([
        listAppsFn().catch(() => [] as RemoteScreenAppEntry[]),
        this.deps
          .getBackend()
          .windows()
          .catch(() => [] as ComputerWindowInfo[]),
      ]);
      const runningNames = new Map<string, string>();
      for (const win of windows) {
        const trimmed = win.app.trim();
        if (!trimmed) continue;
        const key = trimmed.toLowerCase();
        if (!runningNames.has(key)) runningNames.set(key, trimmed);
      }

      const merged = new Map<string, RemoteScreenAppEntry>();
      for (const app of installed) {
        const key = app.name.trim().toLowerCase();
        if (!key) continue;
        merged.set(key, {
          name: app.name,
          path: app.path,
          ...(runningNames.has(key) || app.running ? { running: true } : {}),
        });
      }
      for (const [key, name] of runningNames) {
        if (!merged.has(key)) {
          merged.set(key, { name, path: '', running: true });
        }
      }

      const apps = [...merged.values()].sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
      );
      return { ok: true, apps };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async launchApp(viewerId: number, appName: string): Promise<RemoteScreenSimpleResult> {
    if (!this.deps.isEnabled()) {
      return { ok: false, error: 'Remote screen control is disabled on the desktop host.' };
    }
    // 与适配、关窗同一道门：桌面上有横幅、能断开时才许改动主机
    if (this.active?.viewerId !== viewerId) {
      return { ok: false, error: 'No matching active remote screen session.' };
    }
    try {
      assertWindowOwnerAllowed({ app: appName, title: '' });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    try {
      await this.deps.getBackend().launchApp(appName);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async closeWindow(
    viewerId: number,
    sessionId: string,
    sourceId: string
  ): Promise<RemoteScreenSimpleResult> {
    const session = this.active;
    if (!session || session.viewerId !== viewerId || session.sessionId !== sessionId) {
      return { ok: false, error: 'No matching active remote screen session.' };
    }
    if (!this.deps.isEnabled()) {
      this.teardownActive('disabled');
      return { ok: false, error: 'Remote screen control is disabled.' };
    }
    this.resetIdleTimer(session);

    if (sourceId.startsWith('display:') || sourceId === 'primary' || sourceId === 'desktop') {
      return { ok: false, error: 'Closing requires a window source.' };
    }
    const rawId = sourceId.replace(/^window:/, '');
    const backend = this.deps.getBackend();
    const windows = await backend.windows().catch(() => [] as ComputerWindowInfo[]);
    const win = windows.find((item) => item.id === rawId);
    if (!win) {
      return { ok: false, error: `Window '${sourceId}' not found.` };
    }

    try {
      await this.assertWindowMutationAllowed(win);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }

    const caps = await backend.capabilities();
    let res: RemoteScreenSimpleResult;
    if (backend.closeWindow) {
      const closed = await backend.closeWindow(win.id).catch(() => false);
      res = closed ? { ok: true } : { ok: false, error: `Could not close window '${sourceId}'.` };
    } else {
      const closeFn = this.deps.closeDesktopWindow ?? closeDesktopWindow;
      res = await closeFn(win.app, win.title, caps.platform, {
        ...(win.pid !== undefined ? { targetPid: win.pid } : {}),
        targetRect: { x: win.x, y: win.y, width: win.width, height: win.height },
      });
    }
    if (!res.ok) return res;

    await this.windowFitManager?.forgetWindow(win.id).catch(() => undefined);
    if (this.active === session && session.nativeCrop?.sourceId === `window:${win.id}`) {
      this.clearNativeCrop(session, true);
    }
    return { ok: true };
  }

  async readClipboard(
    viewerId: number,
    sessionId: string
  ): Promise<RemoteScreenClipboardReadResult> {
    const session = this.active;
    if (!session || session.viewerId !== viewerId || session.sessionId !== sessionId) {
      return { ok: false, error: 'No matching active remote screen session.' };
    }
    if (!this.deps.isEnabled()) {
      this.teardownActive('disabled');
      return { ok: false, error: 'Remote screen control is disabled.' };
    }
    this.resetIdleTimer(session);
    try {
      const bridge = this.getClipboardBridge();
      const raw = await bridge.readText();
      const text =
        raw.length > REMOTE_SCREEN_LIMITS.maxClipboardChars
          ? raw.slice(0, REMOTE_SCREEN_LIMITS.maxClipboardChars)
          : raw;
      const rawImage =
        text.length === 0 ? await bridge.readImagePngBase64?.().catch(() => null) : null;
      const imagePngBase64 =
        rawImage && rawImage.length <= REMOTE_SCREEN_LIMITS.maxClipboardImageBase64Chars
          ? rawImage
          : undefined;
      return imagePngBase64 ? { ok: true, text, imagePngBase64 } : { ok: true, text };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async signal(
    viewerId: number,
    signal: RemoteScreenSignalToHost
  ): Promise<RemoteScreenSimpleResult> {
    const session = this.active;
    if (!session || session.viewerId !== viewerId || session.sessionId !== signal.sessionId) {
      return { ok: false, error: 'No matching active remote screen session.' };
    }
    if (!this.deps.isEnabled()) {
      this.teardownActive('disabled');
      return { ok: false, error: 'Remote screen control is disabled.' };
    }
    this.resetIdleTimer(session);
    if (signal.kind === 'request-screen-state') {
      this.sendScreenState(session);
      return { ok: true };
    }
    // 没有采集就没有视频：手机得知锁屏/安全桌面前发出的都作废，恢复后它会重新要
    if (this.isCapturePaused(session) || session.secureDesktop || session.secureDesktopReopening) {
      return { ok: true };
    }
    const driver = this.ensureDriver();
    try {
      switch (signal.kind) {
        case 'request-offer': {
          this.nativeSession?.stop();
          if (session.nativeCrop) this.clearNativeCrop(session, true);
          if (session.driverSync) {
            await session.driverSync.catch(() => undefined);
            if (this.active !== session || this.isCapturePaused(session) || session.secureDesktop) {
              return { ok: true };
            }
          }
          session.video?.ended('computer', 'superseded');
          session.video = this.newVideoAttempt((session.video?.number ?? 0) + 1);
          session.mdnsPending = new Set();
          if (signal.audio === true) {
            await driver.requestWebRtcOffer(
              signal.sessionId,
              signal.iceServers,
              signal.lowLatency === true,
              session.video.number,
              true
            );
          } else {
            await driver.requestWebRtcOffer(
              signal.sessionId,
              signal.iceServers,
              signal.lowLatency === true,
              session.video.number
            );
          }
          return { ok: true };
        }
        case 'answer':
          session.video?.answered();
          await driver.setWebRtcAnswer(signal.sessionId, signal.sdp);
          return { ok: true };
        case 'ice':
          await this.addPhoneCandidate(session, driver, signal);
          return { ok: true };
        case 'downgrade':
          this.nativeSession?.stop();
          if (session.nativeCrop) this.clearNativeCrop(session, true);
          if (session.driverSync) {
            await session.driverSync.catch(() => undefined);
            if (this.active !== session) return { ok: true };
          }
          session.mode = 'jpeg';
          (session.video ?? this.newVideoAttempt(0)).ended('phone', signal.reason);
          driver.downgradeWebRtc(signal.sessionId, signal.reason);
          return { ok: true };
        case 'video-playing':
          session.video?.firstFrame();
          driver.confirmWebRtcVideo(signal.sessionId);
          return { ok: true };
        case 'request-native-offer':
          await this.ensureNativeSession().requestOffer({
            sessionId: signal.sessionId,
            source: session.source,
            cropRect: session.nativeCrop?.cropRect ?? null,
            maxWidth: session.opts.maxWidth,
            maxHeight: session.opts.maxHeight,
            fps: session.opts.fps,
            codecs: signal.codecs,
            yuv444: signal.yuv444,
            hybridTiles: signal.hybridTiles,
            iceServers: signal.iceServers,
            relayLimit: session.opts.relayLimit,
          });
          return { ok: true };
        case 'native-answer':
          this.nativeSession?.setAnswer(signal.sessionId, signal.sdp);
          return { ok: true };
        case 'native-ice':
          this.nativeSession?.addIce(signal.sessionId, signal.candidate, signal.sdpMid);
          return { ok: true };
        case 'native-downgrade':
          if (session.nativeCrop) this.clearNativeCrop(session, true);
          this.nativeSession?.downgrade(signal.sessionId, signal.reason);
          return { ok: true };
        case 'native-keyframe':
          this.nativeSession?.requestKeyframe(signal.sessionId);
          return { ok: true };
        case 'request-audio-offer':
          await driver.requestAudioOffer?.(signal.sessionId, signal.iceServers);
          return { ok: true };
        case 'audio-answer':
          await driver.setAudioAnswer?.(signal.sessionId, signal.sdp);
          return { ok: true };
        case 'audio-ice':
          await this.addAudioCandidate(session, driver, signal);
          return { ok: true };
        case 'audio-stop':
          driver.stopAudio?.(signal.sessionId);
          return { ok: true };
        case 'clipboard-sync-toggle':
          this.clipboardSyncEnabled = signal.enabled;
          if (signal.enabled) this.startClipboardWatcher(session);
          else this.stopClipboardWatcher();
          return { ok: true };
        case 'privacy-mode':
          this.deps.privacyScreen?.setEnabled(signal.enabled);
          return { ok: true };
        case 'auto-lock-on-disconnect':
          this.autoLockOnDisconnect = signal.enabled;
          return { ok: true };
        case 'power-action': {
          if (!this.deps.power) return { ok: false, error: 'Power actions are unsupported.' };
          const ok =
            signal.action === 'lock'
              ? await this.deps.power.lockScreen()
              : await this.deps.power.sleepHost();
          return ok ? { ok: true } : { ok: false, error: `Failed to ${signal.action} host.` };
        }
        case 'set-display-mode': {
          if (!this.deps.displayMode) {
            return { ok: false, error: 'Display mode switching is unsupported.' };
          }
          const targetId =
            session.source.kind === 'display'
              ? session.source.id
              : (this.deps.primaryDisplayId() ?? '0');
          const ok = await this.deps.displayMode.setResolution(
            targetId,
            signal.width,
            signal.height
          );
          return ok ? { ok: true } : { ok: false, error: 'Unsupported display resolution.' };
        }
        case 'restore-display-mode':
          await this.deps.displayMode?.restore();
          return { ok: true };
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private addAudioCandidate(
    session: ActiveSession,
    driver: CaptureDriver,
    {
      sessionId,
      candidate,
      sdpMid,
      sdpMLineIndex,
    }: RemoteScreenSignalToHost & { kind: 'audio-ice' }
  ): Promise<void> {
    const add = (text: string) =>
      driver.addAudioIce?.(sessionId, text, sdpMid, sdpMLineIndex) ?? Promise.resolve();
    const resolving = this.deps.resolveMdnsCandidate?.(candidate);
    if (!resolving) return add(candidate);
    return resolving
      .then((found) => (this.active === session ? add(found.candidate) : undefined))
      .catch(() => undefined);
  }

  private addPhoneCandidate(
    session: ActiveSession,
    driver: CaptureDriver,
    { sessionId, candidate, sdpMid, sdpMLineIndex }: RemoteScreenSignalToHost & { kind: 'ice' }
  ): Promise<void> {
    const { video, mdnsPending } = session;
    const add = (text: string) => driver.addWebRtcIce(sessionId, text, sdpMid, sdpMLineIndex);
    // 等的时候可能换了一次尝试或结束了会话，旧候选不能进新连接
    const addLater = async (text: string) => {
      if (this.active === session && session.video === video) await add(text);
    };
    video?.candidate('remote', candidate);
    // 空候选表示「没有更多了」，要排在还没解析完的后面
    if (!candidate && mdnsPending.size > 0) {
      void Promise.all(mdnsPending)
        .then(() => addLater(candidate))
        .catch(() => undefined);
      return Promise.resolve();
    }
    const resolving = this.deps.resolveMdnsCandidate?.(candidate);
    if (!resolving) return add(candidate);
    const pending = resolving
      .then((found) => {
        video?.mdns(found.outcome, found.ms);
        return addLater(found.candidate);
      })
      .catch(() => undefined)
      .finally(() => mdnsPending.delete(pending));
    mdnsPending.add(pending);
    return Promise.resolve();
  }

  async input(
    viewerId: number,
    sessionId: string,
    command: RemoteScreenInputCommand
  ): Promise<RemoteScreenInputResult> {
    const session = this.active;
    if (!session || session.viewerId !== viewerId || session.sessionId !== sessionId) {
      return { ok: false, error: 'No matching active remote screen session.' };
    }
    if (!this.deps.isEnabled()) {
      this.teardownActive('disabled');
      return { ok: false, code: 'disabled', error: 'Remote screen control is disabled.' };
    }
    this.resetIdleTimer(session);
    if (command.kind === 'dragMove') session.newestDragMove = command;

    // 滚动是相对位移：上一条还没轮到就把位移并进去。排队只会让画面越来越落后手指，
    // 手指停下以后还要把排着的一串滚完
    if (command.kind === 'scroll') {
      const queued = session.queuedScroll;
      if (queued) {
        queued.command.dx += command.dx;
        queued.command.dy += command.dy;
        queued.command.fx = command.fx;
        queued.command.fy = command.fy;
        await queued.run.catch(() => undefined);
        return queued.outcome.current;
      }
    }

    const outcome = {
      current: { ok: true } as RemoteScreenInputResult,
    };
    const { capture } = session;
    const queued: QueuedScroll | undefined =
      command.kind === 'scroll'
        ? {
            command: {
              kind: 'scroll',
              fx: command.fx,
              fy: command.fy,
              dx: command.dx,
              dy: command.dy,
            },
            outcome,
            run: Promise.resolve(),
          }
        : undefined;
    if (queued) session.queuedScroll = queued;
    const run = session.inputTail.then(async () => {
      // 开始执行了：后来的滚动另起一条，别再并进已经发出去的位移
      if (queued && session.queuedScroll === queued) session.queuedScroll = undefined;
      if (this.active !== session) {
        outcome.current = { ok: false, error: 'Session closed.' };
        return;
      }
      // 排队期间锁过屏的也作废，不能留到解锁后补发
      if (session.capture !== capture || capture.kind !== 'running') {
        outcome.current =
          session.capture.kind === 'ended'
            ? { ok: false, error: 'Screen capture has ended.' }
            : { ok: false, code: 'screen-locked', error: SCREEN_LOCKED_ERROR };
        return;
      }
      if (!this.deps.isEnabled()) {
        this.teardownActive('disabled');
        outcome.current = {
          ok: false,
          code: 'disabled',
          error: 'Remote screen control is disabled.',
        };
        return;
      }
      if (command.kind === 'dragMove' && session.newestDragMove !== command) return;
      session.tap = null;
      try {
        await this.dispatchInput(session, queued?.command ?? command);
        session.lastInputError = undefined;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // 手机不提示悬停失败，而悬停每秒二十多次，不值得查原因
        const moving = command.kind === 'move' || command.kind === 'dragMove';
        const code = moving ? undefined : await this.inputFailureCode(error);
        outcome.current = { ok: false, error: message, ...(code ? { code } : {}) };
        if (session.lastInputError !== message) {
          session.lastInputError = message;
          console.warn(`[remote-screen] ${command.kind} rejected: ${message}`);
        }
      }
    });
    if (queued) queued.run = run;
    session.inputTail = run.catch(() => undefined);
    await run;
    return outcome.current;
  }

  /** 手机刚点的那一下是不是落进了能打字的地方。查不出一律答「不是」，也不记日志 */
  async tappedInput(viewerId: number, sessionId: string): Promise<RemoteScreenTappedInput> {
    const session = this.active;
    const mine = session?.viewerId === viewerId && session.sessionId === sessionId;
    const watching = mine && this.deps.isEnabled() && session.capture.kind === 'running';
    const tap = watching ? session.tap : null;
    if (!session || !tap) return { editable: false };
    if (!session.tapQuery) {
      const query = {
        tap,
        result: Promise.resolve(this.deps.getBackend().inputAt?.(tap.point) ?? false)
          .catch(() => false)
          .finally(() => {
            if (session.tapQuery === query) session.tapQuery = null;
          }),
      };
      session.tapQuery = query;
    }
    const { tapQuery } = session;
    if (tapQuery.tap !== tap) return { editable: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLate = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), TAPPED_INPUT_TIMEOUT_MS);
    });
    const editable = await Promise.race([tapQuery.result, tooLate]);
    clearTimeout(timer);
    return { editable: editable && this.active === session && session.tap === tap };
  }

  /** 锁屏时把用户按的键原样交给锁屏界面。不排队：赶不上的直接丢，不会留到解锁后 */
  async lockInput(
    viewerId: number,
    sessionId: string,
    command: RemoteScreenLockInputCommand
  ): Promise<RemoteScreenLockInputResult> {
    const session = this.active;
    const limiter = this.getLockInputLimiter();
    const refuse = (code: RemoteScreenLockInputErrorCode): RemoteScreenLockInputResult => ({
      ok: false,
      code,
      error: 'The key was not sent to the lock screen.',
      ...limiter.allowance(),
    });
    if (!session || session.viewerId !== viewerId || session.sessionId !== sessionId) {
      return refuse('lock-input-dropped');
    }
    if (!this.lockInputEnabled()) return refuse('disabled');
    const { capture } = session;
    const stillLocked = () =>
      this.active === session &&
      this.screenLocked &&
      capture.kind === 'locked' &&
      session.capture === capture &&
      this.lockInputEnabled();
    if (!stillLocked() || this.lockInputBusy) return refuse('lock-input-dropped');
    if (limiter.allowance().retryAfterMs) return refuse('lock-input-limited');

    this.resetIdleTimer(session);
    const submit = isLockInputSubmit(command);
    // 先记后发：发到一半崩溃也不会少算
    if (submit && !this.deps.pressLockKey) limiter.submitted();
    this.lockInputBusy = true;
    try {
      if (this.deps.pressLockKey) {
        const { sent, allowance } = await this.deps.pressLockKey(command, stillLocked);
        // 等结果时可能已经解锁清零，不能把旧次数写回去
        if (allowance && stillLocked()) limiter.adopt(allowance);
        if (!sent) {
          return refuse(allowance?.retryAfterMs ? 'lock-input-limited' : 'lock-input-dropped');
        }
        return { ok: true, ...limiter.allowance() };
      }
      const backend = this.deps.getBackend();
      const opts = { delivery: 'foreground', onlyWhileLocked: stillLocked } as const;
      if (command.kind === 'text') {
        await backend.typeText('desktop', command.text, { ...opts, verify: false });
      } else {
        await backend.keyChord('desktop', [...(command.modifiers ?? []), command.key], opts);
      }
    } catch {
      // 原因里可能带按键，不记也不回传
      console.warn('[remote-screen] lock screen key not sent');
      return refuse('lock-input-dropped');
    } finally {
      this.lockInputBusy = false;
      this.scheduleEndRun();
      if (submit && this.active === session) this.emitLockInputState(session);
    }
    return { ok: true, ...limiter.allowance() };
  }

  private lockInputEnabled(): boolean {
    return (
      this.deps.isEnabled() &&
      this.deps.isLockViewEnabled?.() === true &&
      this.deps.isLockInputEnabled?.() === true
    );
  }

  private getLockInputLimiter(): LockInputLimiter {
    this.lockInputLimiter ??= new LockInputLimiter(this.deps.lockInputLedgerPath?.(), this.now);
    return this.lockInputLimiter;
  }

  private emitLockInputState(session: ActiveSession): void {
    session.sink.sendEvent({
      kind: 'screen-lock-input',
      sessionId: session.sessionId,
      enabled: this.lockInputEnabled(),
      ...this.getLockInputLimiter().allowance(),
    });
  }

  private async inputFailureCode(error: unknown): Promise<RemoteScreenInputErrorCode | undefined> {
    if (error instanceof SensitiveTargetError) return 'sensitive-target';
    const caps = await this.deps
      .getBackend()
      .capabilities()
      .catch(() => null);
    if (caps?.platform === 'darwin' && caps.axPermission === 'denied') return 'accessibility';
    return this.screenLocked ? 'screen-locked' : undefined;
  }

  private async refreshSourceRect(session: ActiveSession): Promise<SourceRect> {
    if (session.secureDesktop?.primaryRect) {
      return session.secureDesktop.primaryRect;
    }
    if (this.now() - session.rectUpdatedAt < SOURCE_RECT_CACHE_MS) {
      return session.rect;
    }
    const backend = this.deps.getBackend();
    if (session.nativeCrop) {
      const crop = session.nativeCrop;
      const win = (await backend.windows().catch(() => [])).find((w) => w.id === crop.windowId);
      if (win && win.width > 0 && win.height > 0) {
        const nextRect: SourceRect = {
          x: Math.round(win.x),
          y: Math.round(win.y),
          width: Math.round(win.width),
          height: Math.round(win.height),
        };
        session.rect = nextRect;
        const platform = this.platformName ?? (await backend.capabilities()).platform;
        this.platformName = platform;
        const nextCrop = computeNativeCropRect(nextRect, crop.display, platform);
        if (nextCrop && !sameCropRect(nextCrop, crop.cropRect)) {
          crop.cropRect = nextCrop;
          this.nativeSession?.setCrop?.(session.sessionId, crop.display, nextCrop);
        }
      } else {
        this.clearNativeCrop(session, true);
        return session.rect;
      }
    } else if (session.source.kind === 'window') {
      const rawId = session.source.id.replace(/^window:/, '');
      const win = (await backend.windows().catch(() => [])).find((w) => w.id === rawId);
      if (win && win.width > 0 && win.height > 0) {
        session.rect = {
          x: Math.round(win.x),
          y: Math.round(win.y),
          width: Math.round(win.width),
          height: Math.round(win.height),
        };
      }
    } else {
      const rawId = session.source.id.replace(/^display:/, '');
      const display = (await backend.displays().catch(() => [])).find((d) => d.id === rawId);
      if (display && display.width > 0 && display.height > 0) {
        session.rect = {
          x: Math.round(display.x),
          y: Math.round(display.y),
          width: Math.round(display.width),
          height: Math.round(display.height),
        };
      }
    }
    session.rectUpdatedAt = this.now();
    return session.rect;
  }

  private async withBannerMousePassThrough<T>(fn: () => Promise<T>): Promise<T> {
    if (this.bannerRestoreTimer) {
      clearTimeout(this.bannerRestoreTimer);
      this.bannerRestoreTimer = undefined;
    }
    this.bannerPassthroughDepth += 1;
    if (this.bannerPassthroughDepth === 1) {
      this.deps.banner.setIgnoreMouseEvents?.(true);
    }
    try {
      return await fn();
    } finally {
      this.bannerPassthroughDepth = Math.max(0, this.bannerPassthroughDepth - 1);
      if (this.bannerPassthroughDepth === 0) {
        // Delay re-enabling banner mouse hits so WindowServer finishes routing the posted HID event
        this.bannerRestoreTimer = setTimeout(() => {
          this.bannerRestoreTimer = undefined;
          if (this.bannerPassthroughDepth === 0 && this.active) {
            this.deps.banner.setIgnoreMouseEvents?.(false);
          }
        }, BANNER_PASSTHROUGH_RELEASE_MS);
        this.bannerRestoreTimer.unref?.();
      }
    }
  }

  private async startDrag(session: ActiveSession, fx: number, fy: number): Promise<void> {
    const rect = await this.refreshSourceRect(session);
    // 查落点的工夫里可能已经结束或锁屏，这时再按下就没人来松开了
    if (this.active !== session || session.capture.kind !== 'running') {
      throw new Error('Session closed.');
    }
    this.lastDrag?.forget();
    const drag = new HeldDrag(
      this.deps.getBackend(),
      mapNormalizedToSourcePoint(fx, fy, rect),
      rect,
      (point) =>
        this.assertTargetsAllowed([point]).then(
          () => true,
          () => false
        )
    );
    session.drag = drag;
    this.lastDrag = drag;
    await drag.press();
  }

  /** 松开正按着的左键。不给 point 就在原地松开 */
  private endDrag(session: ActiveSession, point?: { x: number; y: number }): Promise<void> {
    const { drag } = session;
    session.drag = null;
    return drag?.drop(point) ?? Promise.resolve();
  }

  private async dispatchInput(
    session: ActiveSession,
    command: RemoteScreenInputCommand
  ): Promise<void> {
    if (command.kind === 'dragMove' || command.kind === 'dragEnd') {
      const { drag } = session;
      // 电脑已经自己松开了，迟到的不再执行
      if (!drag) return;
      const point = mapNormalizedToSourcePoint(command.fx, command.fy, drag.rect);
      if (command.kind === 'dragMove') await drag.move(point);
      else await this.withBannerMousePassThrough(() => this.endDrag(session, point));
      return;
    }
    // 上一次的松开没送到
    if (PRESSING_KINDS.has(command.kind)) await this.endDrag(session);
    const backend = this.deps.getBackend();
    const onSecureDesktop = Boolean(session.secureDesktop);
    // 只移动指针不会触发任何操作，且每秒二十多次：不做目标检查，也不把窗口抢到前面
    const points = command.kind === 'move' ? null : await this.screenPoints(session, command);
    if (points && !onSecureDesktop) await this.assertTargetsAllowed(points);
    if (points && !onSecureDesktop && session.source.kind === 'window') {
      await this.ensureWindowReceives(session, points);
      const moved = await this.screenPoints(session, command);
      await this.assertTargetsAllowed(moved);
    }
    const typing =
      command.kind === 'text' ||
      command.kind === 'key' ||
      command.kind === 'clipboardPaste' ||
      command.kind === 'clipboardImage';
    const runCommand = async () => {
      const target =
        !onSecureDesktop && session.source.kind === 'window'
          ? session.source.id.replace(/^window:/, '')
          : 'desktop';
      const foreground = { delivery: 'foreground' as const };

      switch (command.kind) {
        case 'move': {
          const rect = await this.refreshSourceRect(session);
          const pt = mapNormalizedToSourcePoint(command.fx, command.fy, rect);
          await backend.move(target, pt.x, pt.y, foreground);
          return;
        }
        case 'tap': {
          const rect = await this.refreshSourceRect(session);
          const pt = mapNormalizedToSourcePoint(command.fx, command.fy, rect);
          await backend.click(target, pt.x, pt.y, {
            ...foreground,
            button: 'left',
            count: 1,
            modifiers: command.modifiers,
          });
          session.tap = { point: pt };
          return;
        }
        case 'doubleTap': {
          const rect = await this.refreshSourceRect(session);
          const pt = mapNormalizedToSourcePoint(command.fx, command.fy, rect);
          await backend.click(target, pt.x, pt.y, {
            ...foreground,
            button: 'left',
            count: 2,
            modifiers: command.modifiers,
          });
          session.tap = { point: pt };
          return;
        }
        case 'rightClick': {
          const rect = await this.refreshSourceRect(session);
          const pt = mapNormalizedToSourcePoint(command.fx, command.fy, rect);
          await backend.click(target, pt.x, pt.y, {
            ...foreground,
            button: 'right',
            count: 1,
            modifiers: command.modifiers,
          });
          return;
        }
        case 'dragStart':
          await this.startDrag(session, command.fx, command.fy);
          return;
        case 'drag': {
          const rect = await this.refreshSourceRect(session);
          const rawPoints =
            command.points && command.points.length >= 2
              ? command.points
              : [
                  { fx: command.fromFx, fy: command.fromFy },
                  { fx: command.toFx, fy: command.toFy },
                ];
          const points = rawPoints.map((p) => mapNormalizedToSourcePoint(p.fx, p.fy, rect));
          await backend.drag(target, points, foreground);
          return;
        }
        case 'scroll': {
          const rect = await this.refreshSourceRect(session);
          const pt = mapNormalizedToSourcePoint(command.fx, command.fy, rect);
          await backend.scroll(target, pt.x, pt.y, command.dx, command.dy, foreground);
          return;
        }
        case 'text':
        case 'key': {
          const char = typedCharacter(command);
          if (char !== null) {
            const opts = { ...foreground, verify: false, keepInputMethod: true };
            await backend.typeText(target, char, opts);
          } else if (command.kind === 'text') {
            await backend.typeText(target, command.text, { ...foreground, verify: false });
          } else {
            const keys = [...(command.modifiers ?? []), command.key];
            await backend.keyChord(target, keys, { ...foreground, keepInputMethod: true });
          }
          return;
        }
        case 'clipboardPaste': {
          this.clipboardWatcher?.noteRemoteWrite(command.text);
          try {
            await backend.clipboardWrite(command.text);
          } finally {
            // 系统可能改写写入的内容（换行、重编码），按真实结果重记基线
            await this.clipboardWatcher?.rebaseline();
          }
          if (command.paste !== false) {
            const caps = await backend.capabilities();
            const mod = caps.platform === 'darwin' ? 'cmd' : 'ctrl';
            await backend.keyChord(target, [mod, 'v'], foreground);
          }
          return;
        }
        case 'clipboardImage': {
          const writeImg = this.deps.clipboardBridge?.writeImagePngBase64;
          if (!writeImg) throw new Error('Image clipboard is not supported on this host.');
          this.clipboardWatcher?.noteRemoteWrite(undefined, command.imagePngBase64);
          try {
            await writeImg(command.imagePngBase64);
          } finally {
            await this.clipboardWatcher?.rebaseline();
          }
          if (command.paste !== false) {
            const caps = await backend.capabilities();
            const mod = caps.platform === 'darwin' ? 'cmd' : 'ctrl';
            await backend.keyChord(target, [mod, 'v'], foreground);
          }
          return;
        }
      }
    };
    if (command.kind === 'move') {
      // 移动不会点到横幅；连续移动时若一直穿透，桌面前的人就点不到「断开连接」
      await runCommand();
      return;
    }
    if (!typing) {
      await this.withBannerMousePassThrough(runCommand);
      return;
    }
    // 上一次输入留下的收尾不能落在这次输入中间，会让它中止
    clearTimeout(this.typingTimer);
    try {
      await runCommand();
    } finally {
      this.scheduleEndRun();
    }
  }

  /** 撤屏还没完成时非空：应用退出要等它，窗口才来得及归位 */
  get virtualDisplayClosing(): Promise<void> | null {
    return this.closingVirtualDisplay;
  }

  private clearVirtualDisplayGraceTimer(): void {
    if (!this.virtualDisplayGraceTimer) return;
    clearTimeout(this.virtualDisplayGraceTimer);
    this.virtualDisplayGraceTimer = undefined;
  }

  private scheduleVirtualDisplayGraceTeardown(viewerId: number, after?: Promise<void>): void {
    this.clearVirtualDisplayGraceTimer();
    if (this.virtualDisplaySuspendGraceMs <= 0) {
      void this.releaseVirtualDisplay(after);
      return;
    }
    this.virtualDisplayOwnerViewerId = viewerId;
    const timer = setTimeout(() => {
      if (this.virtualDisplayGraceTimer !== timer) return;
      this.virtualDisplayGraceTimer = undefined;
      this.virtualDisplayOwnerViewerId = null;
      if (!this.active) void this.releaseVirtualDisplay(after);
    }, this.virtualDisplaySuspendGraceMs);
    timer.unref?.();
    this.virtualDisplayGraceTimer = timer;
  }

  private releaseVirtualDisplay(after?: Promise<void>): Promise<void> {
    this.clearVirtualDisplayGraceTimer();
    this.virtualDisplayOwnerViewerId = null;
    const vd = this.deps.virtualDisplay;
    if (!vd) return Promise.resolve();
    const closing: Promise<void> = (after ? after.then(() => vd.teardown()) : vd.teardown())
      .catch(() => undefined)
      .then(() => {
        if (this.closingVirtualDisplay === closing) this.closingVirtualDisplay = null;
      });
    this.closingVirtualDisplay = closing;
    return closing;
  }

  async recoverVirtualDisplay(): Promise<void> {
    await this.deps.virtualDisplay?.recoverOnStartup().catch(() => undefined);
  }

  async ensureVirtualDisplay(
    viewerId: number,
    sessionId: string,
    opts: RemoteScreenVirtualDisplayEnsureOptions
  ): Promise<RemoteScreenVirtualDisplayEnsureResult> {
    const session = this.active;
    if (!session || session.viewerId !== viewerId || session.sessionId !== sessionId) {
      return { ok: false, error: 'No matching active remote screen session.' };
    }
    if (!this.deps.isEnabled()) {
      this.teardownActive('disabled');
      return { ok: false, error: 'Remote screen control is disabled.' };
    }
    const vd = this.deps.virtualDisplay;
    if (!vd) {
      return { ok: false, error: 'Virtual display is not supported on this host.' };
    }
    this.resetIdleTimer(session);
    this.clearVirtualDisplayGraceTimer();
    const created = await vd.ensureDisplay(opts);
    if (!created.ok) return created;
    this.virtualDisplayOwnerViewerId = viewerId;

    const switched = await this.switchSource(viewerId, sessionId, created.sourceId);
    if (!switched.ok) {
      // 会话已换人时，撤屏由旧会话的收尾负责；这里再撤会撤掉新会话的屏
      if (this.active === session) await this.releaseVirtualDisplay();
      return { ok: false, error: switched.error };
    }
    return {
      ok: true,
      displayId: created.displayId,
      sourceId: created.sourceId,
      width: switched.width,
      height: switched.height,
    };
  }

  async destroyVirtualDisplay(
    viewerId: number,
    sessionId: string
  ): Promise<RemoteScreenSimpleResult> {
    const session = this.active;
    if (!session || session.viewerId !== viewerId || session.sessionId !== sessionId) {
      return { ok: false, error: 'No matching active remote screen session.' };
    }
    const vd = this.deps.virtualDisplay;
    if (!vd) return { ok: true };
    const vdSourceId = vd.getState().sourceId;
    if (vdSourceId && session.source.id === vdSourceId) {
      await this.switchSource(viewerId, sessionId, 'primary').catch(() => undefined);
    }
    if (this.windowFitManager?.hasFittedWindows()) {
      await this.restoreWindows(viewerId, sessionId);
    }
    await this.releaseVirtualDisplay();
    return { ok: true };
  }

  async moveWindowToVirtualDisplay(
    viewerId: number,
    sessionId: string,
    sourceId: string
  ): Promise<RemoteScreenSimpleResult> {
    const session = this.active;
    if (!session || session.viewerId !== viewerId || session.sessionId !== sessionId) {
      return { ok: false, error: 'No matching active remote screen session.' };
    }
    if (!this.deps.isEnabled()) {
      this.teardownActive('disabled');
      return { ok: false, error: 'Remote screen control is disabled.' };
    }
    const vd = this.deps.virtualDisplay;
    if (!vd?.getState().active) {
      return { ok: false, error: 'No active virtual display.', reason: 'no-virtual-display' };
    }
    const rawWinId = sourceId.replace(/^window:/, '');
    const backend = this.deps.getBackend();
    const windows = await backend.windows().catch(() => []);
    const win = windows.find((item) => item.id === rawWinId);
    if (!win) {
      return { ok: false, error: 'The window is no longer open.', reason: 'closed' };
    }
    if (win.pid === process.pid) {
      return { ok: false, error: 'Refusing remote input into EnsoCode.', reason: 'protected' };
    }
    try {
      assertWindowOwnerAllowed({ app: win.app, title: win.title });
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Sensitive target',
        reason: 'protected',
      };
    }
    // 窗口上的应用名是本地化的，敏感应用要再按 bundle id 认一次
    const owner = await backend.appForTarget?.(rawWinId).catch(() => null);
    const blocked = owner ? matchSensitiveTarget(owner) : null;
    if (owner && blocked) {
      return {
        ok: false,
        error: `Blocked moving ${owner.name}: ${blocked.reason}`,
        reason: 'protected',
      };
    }
    // 虚拟屏账本要记真正的原位，不能记成适配后的样子
    if (this.windowFitManager?.getFittedEntry(rawWinId)) {
      const restored = await this.restoreWindows(viewerId, sessionId);
      if (!restored.ok && this.windowFitManager.getFittedEntry(rawWinId)) return restored;
    }
    const moved = await vd.moveWindowToVirtual(rawWinId);
    return moved;
  }

  stop(viewerId: number, sessionId?: string): void {
    const session = this.active;
    if (!session || session.viewerId !== viewerId) {
      this.bumpViewer(viewerId);
      return;
    }
    if (sessionId && session.sessionId !== sessionId) return;
    this.teardownActive('client-stopped');
  }

  disconnectViewer(viewerId: number, notifyClient = false): void {
    this.bumpViewer(viewerId);
    if (this.active?.viewerId !== viewerId) {
      // 页面/连接彻底销毁时，立即清理该观看端挂起宽限中的虚拟屏
      if (
        !notifyClient &&
        this.virtualDisplayGraceTimer &&
        this.virtualDisplayOwnerViewerId === viewerId
      ) {
        void this.releaseVirtualDisplay();
      }
      return;
    }
    // notifyClient=true 仅用于移动链路 suspended 断流，给虚拟屏一段重连宽限期
    this.teardownActive('client-stopped', undefined, notifyClient, notifyClient);
  }

  onEnabledChanged(enabled: boolean): void {
    if (!enabled) {
      if (this.active) {
        this.teardownActive('disabled');
      } else if (this.virtualDisplayGraceTimer) {
        void this.releaseVirtualDisplay();
      }
    }
  }

  /** 手机上的锁屏提示留到画面真的恢复为止，不在解锁那一刻撤 */
  onScreenLockChanged(locked: boolean): void {
    this.screenLocked = locked;
    if (!locked) this.getLockInputLimiter().reset();
    const session = this.active;
    if (!session) return;
    session.tap = null;
    if (locked) {
      this.stopCursorWatcher();
      this.stopSecureDesktopWatcher();
      this.exitSecureDesktop(session, false);
      session.nativeCrop = null;
      this.nativeSession?.stop();
      this.driver?.stopAudio?.(session.sessionId);
      this.stopClipboardWatcher();
      this.pauseCapture(session);
    } else if (session.capture.kind === 'locked') {
      this.resumeCapture(session);
      this.startCursorWatcher(session);
      this.startClipboardWatcher(session);
      this.startSecureDesktopWatcher(session);
    }
  }

  getActiveSessionId(): string | null {
    return this.active?.sessionId ?? null;
  }

  dispose(): void {
    if (this.active) {
      this.teardownActive('host-disconnected', undefined, false);
    }
    // 已经在撤就别再撤：那次排在还原适配之后，重复的会抢到前面
    if (!this.closingVirtualDisplay) void this.releaseVirtualDisplay();
    this.nativeSession?.dispose();
    this.nativeSession = null;
    this.driver?.dispose();
    this.driver = null;
    this.deps.privacyScreen?.dispose();
    void this.deps.displayMode?.restore().catch(() => undefined);
    this.deps.banner.dispose();
  }

  private resetIdleTimer(session: ActiveSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (this.idleTimeoutMs <= 0) return;
    session.idleTimer = setTimeout(() => {
      if (this.active === session) {
        this.teardownActive('idle');
      }
    }, this.idleTimeoutMs);
    session.idleTimer.unref?.();
  }

  private teardownActive(
    reason: RemoteScreenStopReason,
    detail?: string,
    notifyClient = true,
    preserveVirtualDisplay = false
  ): void {
    const session = this.active;
    if (!session) return;
    this.stopCursorWatcher();
    this.stopClipboardWatcher();
    this.stopSecureDesktopWatcher();
    this.exitSecureDesktop(session, false);
    this.stopLockPreview(session, false);
    this.active = null;
    // 错误原文可能带路径或窗口标题，只记固定格式的原因码
    const code = detail && /^[a-z][a-z-]*$/.test(detail) ? ` (${detail})` : '';
    console.log(`[remote-screen] ended: ${reason}${code}, screenLocked=${this.screenLocked}`);
    this.deps.keepDisplayAwake?.(false);
    session.video?.stopped(reason);
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    this.finishInputRun();
    const letGo = session.drag && this.endDrag(session).catch(() => undefined);
    if (this.bannerRestoreTimer) {
      clearTimeout(this.bannerRestoreTimer);
      this.bannerRestoreTimer = undefined;
    }
    this.bannerPassthroughDepth = 0;
    session.leaseAbort.abort();
    session.sourceEpoch += 1;
    session.nativeCrop = null;
    this.nativeSession?.stop();
    this.driver?.stop();
    this.deps.privacyScreen?.setEnabled(false);
    void this.deps.displayMode?.restore().catch(() => undefined);
    const shouldLock = this.autoLockOnDisconnect && !this.screenLocked && reason !== 'replaced';
    this.autoLockOnDisconnect = false;
    if (shouldLock) {
      // 手机这时已经走了，锁不上只能留在电脑侧日志里，不能静默吞掉
      void this.deps.power
        ?.lockScreen()
        .then((ok) => {
          if (!ok) console.log('[remote-screen] auto-lock-on-disconnect failed');
        })
        .catch(() => console.log('[remote-screen] auto-lock-on-disconnect failed'));
    }
    this.deps.banner.hide();
    // 适配可能是在虚拟屏上做的：先还原适配，再撤屏归位；挂起或同端顶替时留宽限期以免切后台丢屏
    const restoring = this.windowFitManager?.restoreAll().then(
      () => undefined,
      () => undefined
    );
    if (preserveVirtualDisplay && this.deps.virtualDisplay?.getState().active) {
      this.scheduleVirtualDisplayGraceTeardown(session.viewerId, restoring);
    } else {
      void this.releaseVirtualDisplay(restoring);
    }
    const releaseLease = () => this.deps.releaseForegroundLease(session.leaseOwner);
    // 还原字号要抢前台按键，按着的左键也要先松开；都做完再让出键鼠，否则会落进别人正在用的 app
    if (restoring || letGo) void Promise.all([restoring, letGo]).then(releaseLease);
    else releaseLease();
    if (notifyClient) {
      session.sink.sendEvent({
        kind: 'stopped',
        sessionId: session.sessionId,
        reason,
        ...(detail ? { detail } : {}),
      });
    }
  }

  private bumpViewer(viewerId: number): void {
    this.viewerEpoch.set(viewerId, (this.viewerEpoch.get(viewerId) ?? 0) + 1);
  }

  private scheduleEndRun(): void {
    if (this.typingTimer) clearTimeout(this.typingTimer);
    this.typingTimer = setTimeout(() => {
      this.typingTimer = undefined;
      void this.deps.getBackend().endRun?.();
    }, TYPING_PAUSE_MS);
    this.typingTimer.unref?.();
  }

  private finishInputRun(): void {
    if (this.typingTimer) {
      clearTimeout(this.typingTimer);
      this.typingTimer = undefined;
    }
    void this.deps.getBackend().endRun?.();
  }

  private pointInside(window: ComputerWindowInfo, point: { x: number; y: number }): boolean {
    return (
      point.x >= window.x &&
      point.y >= window.y &&
      point.x < window.x + window.width &&
      point.y < window.y + window.height
    );
  }

  /** 横幅是本进程的一块透明条，它盖住的点要按底下的窗口判断 */
  private isBannerWindow(window: ComputerWindowInfo): boolean {
    const bounds = this.deps.banner.bounds?.();
    if (!bounds || window.pid !== process.pid) return false;
    return (
      window.x === bounds.x &&
      window.y === bounds.y &&
      window.width === bounds.width &&
      window.height === bounds.height
    );
  }

  private pointBlocked(
    windows: ComputerWindowInfo[],
    targetId: string,
    point: { x: number; y: number }
  ): boolean {
    if (windows.length > 0 && windows.every((item) => item.width <= 0 || item.height <= 0)) {
      return false;
    }
    const placement = pointerPlacement(windows, targetId, point);
    if (!placement) return true;
    const target = windows.find((item) => item.id === targetId);
    const top = windows.find((item) => this.pointInside(item, point) && !this.isBannerWindow(item));
    if (top?.id === targetId) return false;
    if (target && top && typeof target.pid === 'number' && target.pid === top.pid) return false;
    return true;
  }

  private async screenPoints(
    session: ActiveSession,
    command: RemoteScreenInputCommand
  ): Promise<Array<{ x: number; y: number }>> {
    if (
      command.kind === 'text' ||
      command.kind === 'key' ||
      command.kind === 'clipboardPaste' ||
      command.kind === 'clipboardImage'
    ) {
      return [];
    }
    const rect = await this.rectForInput(session);
    if (command.kind === 'drag') {
      const raw =
        command.points && command.points.length >= 2
          ? [command.points[0], command.points[command.points.length - 1]]
          : [
              { fx: command.fromFx, fy: command.fromFy },
              { fx: command.toFx, fy: command.toFy },
            ];
      return raw.map((point) => mapNormalizedToSourcePoint(point.fx, point.fy, rect));
    }
    return [mapNormalizedToSourcePoint(command.fx, command.fy, rect)];
  }

  private async rectForInput(session: ActiveSession): Promise<SourceRect> {
    if (session.source.kind !== 'window') return this.refreshSourceRect(session);
    const id = session.source.id.replace(/^window:/, '');
    const win = (
      await this.deps
        .getBackend()
        .windows()
        .catch(() => [])
    ).find((item) => item.id === id);
    if (!win || win.width <= 0 || win.height <= 0) {
      throw new Error(`Window '${id}' is no longer open.`);
    }
    session.rect = {
      x: Math.round(win.x),
      y: Math.round(win.y),
      width: Math.round(win.width),
      height: Math.round(win.height),
    };
    session.rectUpdatedAt = this.now();
    return session.rect;
  }

  private async ensureWindowReceives(
    session: ActiveSession,
    points: Array<{ x: number; y: number }>
  ): Promise<void> {
    if (session.source.kind !== 'window') return;
    const id = session.source.id.replace(/^window:/, '');
    const backend = this.deps.getBackend();
    const read = () => backend.windows().catch(() => [] as ComputerWindowInfo[]);
    let win = (await read()).find((item) => item.id === id);
    if (!win || win.width <= 0 || win.height <= 0) {
      throw new Error(`Window '${id}' is no longer open.`);
    }
    if (win.focused !== true) {
      await backend.raise(id);
      win = (await read()).find((item) => item.id === id);
      if (win?.focused !== true) {
        throw new Error(`Window '${id}' could not be brought to the front; input was not sent.`);
      }
      session.rect = {
        x: Math.round(win.x),
        y: Math.round(win.y),
        width: Math.round(win.width),
        height: Math.round(win.height),
      };
      session.rectUpdatedAt = this.now();
    }
    const windows = await read();
    for (const point of points) {
      if (this.pointBlocked(windows, id, point)) {
        throw new Error(`The point is not on window '${id}'.`);
      }
    }
  }

  /**
   * 真人远程控屏可以操作 EnsoCode 自己，所以这里不看进程是不是自己；
   * 只拦密码管理器、钥匙串与系统密码框。系统密码框浮在普通窗口之上、不在 windows() 里，要另查。
   */
  private async assertTargetsAllowed(
    points: Array<{ x: number; y: number }>,
    prefetchedWindows?: readonly ComputerWindowInfo[]
  ): Promise<void> {
    const backend = this.deps.getBackend();
    // 平台不会中途变；capabilities 每次都要问系统（本机 p50 8.6ms），按条输入问太贵
    this.platformName ??= (await backend.capabilities()).platform;
    const darwin = this.platformName === 'darwin';
    const windows = prefetchedWindows ?? (await backend.windows().catch(() => []));
    const checks: Array<{ x: number; y: number } | undefined> =
      points.length > 0 ? points : [undefined];
    for (const point of checks) {
      const top = point
        ? windows.find((item) => this.pointInside(item, point) && !this.isBannerWindow(item))
        : windows.find((item) => item.focused && !this.isBannerWindow(item));
      if (top) assertWindowOwnerAllowed({ app: top.app, title: top.title });
      for (const overlay of (await backend.overlayApps?.(point)) ?? []) {
        const blocked = matchSensitiveTarget(overlay);
        // 打字没有落点：密码管理器常驻的菜单栏图标不算，系统密码框在屏幕上就不送
        if (blocked && (point || blocked.category === 'system-security')) {
          throw new SensitiveTargetError(overlay, blocked);
        }
      }
      if (!backend.appForDesktopInput) {
        if (darwin) throw new Error('Cannot tell which app would receive this input.');
        continue;
      }
      const app = await backend.appForDesktopInput(point ? { point } : {});
      if (!app) {
        if (darwin) throw new Error('Cannot tell which app would receive this input.');
        continue;
      }
      const blocked = matchSensitiveTarget(app);
      if (blocked) throw new SensitiveTargetError(app, blocked);
    }
  }

  private handleDriverFrame(frame: CaptureFramePayload): void {
    const session = this.active;
    if (!session || session.sessionId !== frame.sessionId) return;
    if (session.capture.kind === 'locked' || session.secureDesktop) return;
    session.sink.sendFrame({
      sessionId: frame.sessionId,
      seq: frame.seq,
      sourceId: session.source.id,
      mimeType: 'image/jpeg',
      data: frame.data,
      width: frame.width,
      height: frame.height,
      ts: frame.ts,
    });
  }

  private handleStreamEnded(session: ActiveSession, reason: string): void {
    if (session.capture.kind === 'locked' || session.capture.kind === 'ended') return;
    if (session.secureDesktop) {
      session.secureDesktop.driverEnded = true;
      return;
    }
    if (
      this.deps.isSecureDesktopActive?.() &&
      this.deps.createSecureDesktopPreview &&
      !session.secureDesktopFailed
    ) {
      this.enterSecureDesktop(session);
      return;
    }
    if (!TRACK_ENDED_REASONS.has(reason)) {
      this.teardownActive('error', reason);
      return;
    }
    const ended: CaptureState = { kind: 'ended' };
    session.capture = ended;
    void delay(LOCK_NOTICE_GRACE_MS).then(() => {
      if (this.active !== session || session.capture !== ended) return;
      if (session.source.kind === 'display' && reason === 'source-ended') {
        this.recoverEndedDisplay(session, ended, reason);
        return;
      }
      this.teardownActive('error', reason);
    });
  }

  /**
   * 其它远控（如 UU 远程虚拟屏）或显示器热插拔切换显示拓扑时，Chromium 旧桌面流会触发 source-ended。
   * 当原显示器已消失、或当前正由原生硬编驱动画面时，原地切到当前可用显示器并续接采集，避免整个会话断开。
   */
  private recoverEndedDisplay(session: ActiveSession, ended: CaptureState, reason: string): void {
    const current = () => this.active === session && session.capture === ended;
    const run = async (): Promise<void> => {
      for (const wait of DISPLAY_RECOVER_WAITS_MS) {
        if (wait > 0) await delay(wait);
        if (!current()) return;
        const list = await this.listSources().catch(() => null);
        if (!current()) return;
        if (!list?.permissionGranted || list.displays.length === 0) {
          if (wait === DISPLAY_RECOVER_WAITS_MS[DISPLAY_RECOVER_WAITS_MS.length - 1]) {
            this.teardownActive('error', reason);
          }
          continue;
        }
        const same = list.displays.find((d) => d.id === session.source.id);
        const nativeActive = this.nativeSession?.activeSessionId === session.sessionId;
        // 显示器列表没变且并非原生流：属于真正的采集异常，维持原有报错退出语义
        if (same && !nativeActive) {
          this.teardownActive('error', reason);
          return;
        }
        const nextSource = same ?? list.displays.find((d) => d.primary) ?? list.displays[0];
        const mediaSourceId = await this.deps.resolveMediaSourceId(nextSource).catch(() => null);
        if (!current()) return;
        if (!mediaSourceId) continue;
        try {
          await this.startDriver(session, mediaSourceId);
        } catch {
          continue;
        }
        if (!current()) {
          this.dropLateCapture(session);
          return;
        }
        const prev = session.source;
        session.sourceEpoch += 1;
        session.capture = { kind: 'running' };
        session.nativeCrop = null;
        session.source = nextSource;
        session.rect = {
          x: nextSource.x,
          y: nextSource.y,
          width: nextSource.width,
          height: nextSource.height,
        };
        session.rectUpdatedAt = this.now();
        this.resetIdleTimer(session);
        this.nativeSession?.onSourceChanged(session.sessionId, nextSource);
        if (nativeActive) {
          this.driver?.confirmWebRtcVideo(session.sessionId);
        }
        if (
          prev.id !== nextSource.id ||
          prev.width !== nextSource.width ||
          prev.height !== nextSource.height
        ) {
          const scaled = fitAspectSize(
            nextSource.width,
            nextSource.height,
            session.opts.maxWidth,
            session.opts.maxHeight
          );
          session.sink.sendEvent({
            kind: 'source-changed',
            sessionId: session.sessionId,
            sourceId: nextSource.id,
            width: scaled.width,
            height: scaled.height,
          });
        }
        console.log(`[remote-screen] recovered display capture after ${reason}: ${nextSource.id}`);
        return;
      }
      if (current()) {
        this.teardownActive('error', reason);
      }
    };
    session.captureTail = session.captureTail.then(run);
  }

  private handleDriverSignal(signal: CaptureSignalPayload): void {
    const session = this.active;
    if (!session || session.sessionId !== signal.sessionId) return;
    if (
      this.isCapturePaused(session) &&
      (signal.kind.startsWith('webrtc-') || signal.kind.startsWith('audio-'))
    ) {
      return;
    }
    const video =
      'attempt' in signal && signal.attempt === session.video?.number ? session.video : undefined;
    switch (signal.kind) {
      case 'webrtc-state':
        video?.iceState(signal.ice);
        return;
      case 'webrtc-path':
        video?.playing(signal.path);
        return;
      case 'webrtc-offer':
        video?.offered();
        session.sink.sendEvent({
          kind: 'webrtc-offer',
          sessionId: signal.sessionId,
          sdp: signal.sdp,
        });
        return;
      case 'webrtc-ice':
        video?.candidate('local', signal.candidate);
        session.sink.sendEvent({
          kind: 'webrtc-ice',
          sessionId: signal.sessionId,
          candidate: signal.candidate,
          sdpMid: signal.sdpMid,
          sdpMLineIndex: signal.sdpMLineIndex,
        });
        return;
      case 'webrtc-connected':
        session.mode = 'webrtc';
        this.resetIdleTimer(session);
        return;
      case 'webrtc-downgrade':
        session.mode = 'jpeg';
        video?.ended('computer', signal.reason);
        session.sink.sendEvent({
          kind: 'webrtc-downgrade',
          sessionId: signal.sessionId,
          reason: signal.reason,
        });
        return;
      case 'audio-offer':
        session.sink.sendEvent({
          kind: 'audio-offer',
          sessionId: signal.sessionId,
          sdp: signal.sdp,
        });
        return;
      case 'audio-ice':
        session.sink.sendEvent({
          kind: 'audio-ice',
          sessionId: signal.sessionId,
          candidate: signal.candidate,
          sdpMid: signal.sdpMid,
          sdpMLineIndex: signal.sdpMLineIndex,
        });
        return;
      case 'audio-stopped':
        session.sink.sendEvent({
          kind: 'audio-stopped',
          sessionId: signal.sessionId,
          reason: signal.reason,
        });
        return;
      case 'stream-ended':
        this.handleStreamEnded(session, signal.reason);
        return;
      case 'pulse':
        session.sink.sendEvent({
          kind: 'pulse',
          sessionId: signal.sessionId,
          mode: signal.mode,
          jpegSeq: signal.jpegSeq,
          videoFrames: signal.videoFrames,
          ts: signal.ts,
        });
        return;
      case 'error':
        session.sink.sendEvent({
          kind: 'error',
          sessionId: signal.sessionId,
          code: signal.code,
          message: signal.message,
        });
        return;
    }
  }
}
