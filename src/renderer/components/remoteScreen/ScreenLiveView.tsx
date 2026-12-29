import {
  clamp01,
  isLockInputSubmit,
  isMissingHandlerError,
  parseRemoteScreenLockInputCommand,
  parseRemoteScreenQualityOptions,
  REMOTE_SCREEN_DEFAULTS,
  REMOTE_SCREEN_LOCK_INPUT_MAX_ATTEMPTS,
  REMOTE_SCREEN_QUALITY_PRESETS,
  REMOTE_SCREEN_RELAY_LIMIT,
  type RemoteScreenAppEntry,
  type RemoteScreenClipboardReadResult,
  type RemoteScreenCursorShape,
  type RemoteScreenEvent,
  type RemoteScreenFrame,
  type RemoteScreenInputCommand,
  type RemoteScreenLockInputCommand,
  type RemoteScreenLockSetup,
  type RemoteScreenMode,
  type RemoteScreenModifier,
  type RemoteScreenModifierMapMode,
  type RemoteScreenQualityOptions,
  type RemoteScreenScaleMode,
  type RemoteScreenSource,
  type RemoteScreenSourceList,
  type RemoteScreenStopReason,
  type RemoteScreenWindow,
} from '@shared/computer/remoteScreen';
import {
  applyPanDelta,
  applyPinchGesture,
  canPanStage,
  clampStageTransform,
  clientPointToNormalizedTransformed,
  computeStageRenderedRect,
  cursorFollowGap,
  DEFAULT_STAGE_TRANSFORM,
  normalizedToTransformedPosition,
  type StageTransform,
} from '@shared/computer/remoteScreenTransform';
import {
  createScreenFreezeWatch,
  type FreezeWatchStatus,
} from '@shared/computer/screenFreezeWatch';
import {
  createTouchGestureController,
  DEFAULT_TOUCH_GESTURE_CONFIG,
  type RemoteScreenPointerMode,
  type TouchGestureEmit,
} from '@shared/computer/screenTouchGesture';
import {
  type FingerPair,
  type FingerPoint,
  fingerDistance,
  fingerMiddle,
  isTwoFingerTap,
  judgeTwoFingers,
  TWO_FINGER_SLOP_PX,
} from '@shared/computer/screenTwoFingerGesture';
import { createScreenVideoRetry } from '@shared/computer/screenVideoRetry';
import {
  computeAdaptiveStreamSize,
  isPortraitViewport,
  orientCeilingForSource,
  pickPortraitFocusWindow,
  type StreamSizeBudget,
  shouldNegotiateAdaptiveResize,
} from '@shared/computer/screenViewportPlan';
import {
  VIRTUAL_DISPLAY_DENSITIES,
  type VirtualDisplayDensity,
} from '@shared/computer/virtualDisplayPlan';
import { SCREEN_STUN_SERVERS } from '@shared/pair/stunServers';
import { nativeCaptionSize, REMOTE_SCREEN_TRAFFIC_LIGHT_INSET } from '@shared/windowControls';
import {
  AlertTriangle,
  ChevronDown,
  ChevronsUp,
  ChevronsUpDown,
  Copy,
  Expand,
  Gauge,
  Keyboard,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  Minus,
  Monitor,
  PictureInPicture2,
  RefreshCw,
  Scan,
  Shrink,
  Square,
  Wifi,
  X,
} from 'lucide-react';
import {
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useWindowChromeKind } from '@/components/app/WindowChrome';
import { addToast } from '@/components/ui/toast';
import { useRemoteLink } from '@/hooks/useRemoteLink';
import { useWindowFullscreen } from '@/hooks/useWindowFullscreen';
import { useWindowMaximized } from '@/hooks/useWindowMaximized';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { Z_INDEX } from '@/lib/z-index';
import { moveWindowFailureText } from './moveWindowFailure';
import { ScreenAppLibrary } from './ScreenAppLibrary';
import { ScreenCompactToolbar, ScreenLinkMark, type ScreenLinkState } from './ScreenCompactToolbar';
import {
  ScreenComputerKeyboard,
  ScreenKeyboardClose,
  type ScreenKeyboardMode,
  ScreenKeyboardSwitch,
  ScreenKeyboardTabs,
} from './ScreenComputerKeyboard';
import { ScreenKeyboardHint, useKeyboardHint } from './ScreenKeyboardHint';
import {
  ScreenAccessoryKeys,
  ScreenLiveKeyboard,
  usePhysicalRemoteKeyboard,
  useSoftKeyboardInset,
} from './ScreenLiveKeyboard';
import { ScreenMenuRow } from './ScreenMenuRow';
import { ScreenNetworkDetails } from './ScreenNetworkDetails';
import { ScreenQuickRow } from './ScreenQuickRow';
import { ScreenScaleMenu } from './ScreenScaleMenu';
import { ScreenScrollBall } from './ScreenScrollBall';
import { ScreenStutterHint } from './ScreenStutterHint';
import { ScreenToolbarHandle } from './ScreenToolbarHandle';
import { ScreenTouchGuide, TOUCH_MODE_ORDER, TOUCH_MODES } from './ScreenTouchGuide';
import { classifyLinkTier, pickLinkQualityPreset, sameLinkPath } from './screenAutoQuality';
import {
  clipboardContentFingerprint,
  createClipboardSyncGate,
  readLocalClipboardContent,
  writeLocalClipboardContent,
} from './screenClipboardSync';
import {
  demoteCodecInSdp,
  offerHasAv1,
  offerHasH264,
  probeAv1HardwareDecode,
} from './screenCodecHint';
import { type CursorDotLook, createScreenCursorDot } from './screenCursorDot';
import { createScreenDragSender } from './screenDragSender';
import {
  connectFailureText,
  HOST_LOCKED_TEXT,
  inputFailureText,
  isLinkFailure,
  resumeFailureText,
} from './screenFailure';
import { createInputRejectionNotice } from './screenInputNotice';
import {
  computeKeyboardShiftTransform,
  MIN_KEYBOARD_SHRINK_PX,
  resolveMinKeyboardShrinkPx,
} from './screenKeyboardShift';
import { systemKeyboardLockCodes } from './screenModifierMap';
import { type CursorPoint, createScreenMoveSender } from './screenMoveSender';
import { createNativeScreenClient, type NativeScreenClient } from './screenNativeClient';
import {
  createNativePointerController,
  hasNativeClipboardRead,
  hasNativeOrientationLock,
  hasNativePointer,
  hasNativeRemoteScreen,
  hasNativeScreenPip,
  type NativeScreenOrientation,
  nextOrientationMode,
  setNativeRemoteScreenActive,
  setNativeScreenOrientation,
  subscribeNativeBackPressed,
  subscribeNativePointer,
} from './screenNativeHost';
import {
  jpegSnapshot,
  type NetworkPath,
  type PeerSnapshot,
  readPeerSnapshot,
} from './screenNetworkStats';
import { readScreenPeerStats, type ScreenVideoRoute } from './screenPeerStats';
import {
  boxToPlacement,
  dockedPlacement,
  loadPipPlacement,
  PIP_FALLBACK_HEIGHT,
  PIP_WIDTH,
  type PipPlacement,
  pipBounds,
  placementToBox,
  savePipPlacement,
} from './screenPipPlacement';
import { readScreenPref, writeScreenPref } from './screenPrefs';
import { isCompactScreen, NO_INSETS, type ScreenInsets, useScreenSafeArea } from './screenSafeArea';
import { createScreenScrollSender, type ScrollDelta } from './screenScrollSender';
import { screenSourceLabel } from './screenSourceLabel';
import {
  createScreenPip,
  isSystemPipSupported,
  isVideoInSystemPip,
  type ScreenPip,
  type ScreenPipFailure,
  type ScreenPipState,
} from './screenSystemPip';
import { prefersNativeVideoRoute, shouldRebuildVideoRoute } from './screenVideoRoute';
import { probeNativeWebCodecsSupport } from './screenWebCodecsDecoder';
import { useStickyModifiers } from './stickyModifiers';
import { isTouchGuideSeen, markTouchGuideSeen } from './touchGuideSeen';
import { useBrowserFullscreen } from './useBrowserFullscreen';
import { usePanelDismiss } from './usePanelDismiss';
import { useRelayLimit } from './useRelayLimit';
import { useStutterHint } from './useStutterHint';

export interface ScreenLiveViewProps {
  minimized: boolean;
  onMinimize: () => void;
  onExpand: () => void;
  onClose: () => void;
  /**
   * embedded = 主窗口内嵌铺满；window = 独立无边框窗口，顶栏自己就是标题栏
   * （空处可拖动窗口，Windows 自绘最小化/最大化，macOS 按红绿灯留 inset）。
   */
  chrome?: 'embedded' | 'window';
}

/** more、menu 只在手机布局里有 */
type ScreenPanel = 'source' | 'network' | 'scale' | 'quality' | 'touch' | 'more' | 'menu';
/** 手机上同一个工具栏按钮管的几块面板：开着任何一块，再点就是关 */
const SOURCE_PANELS: readonly ScreenPanel[] = ['source', 'network'];
const MORE_PANELS: readonly ScreenPanel[] = ['more', 'scale', 'quality'];
/** 浮层离画面区边缘的距离 */
const PANEL_GAP = 8;
/** 面板里现成的按钮只有 28 上下，手机上撑到手指点得准的高度 */
const COMPACT_PANEL =
  'max-h-[calc(100%-1rem)] overflow-y-auto [&_button]:min-h-[40px] [&_button]:min-w-[40px]';

type ConnectionPhase =
  | 'connecting'
  | 'live'
  | 'disabled'
  | 'permission-denied'
  | 'error'
  | 'stopped';

/** unlocked=正常；locked=只有锁屏提示；locked-preview=锁屏提示位置换成低帧率锁屏画面 */
type HostLockState = 'unlocked' | 'locked' | 'locked-preview';

type ConnectOutcome =
  | 'live'
  /** 电脑明确不让连，重试没有意义 */
  | 'refused'
  | 'failed'
  /** 期间用户关掉了控屏，或又发起了一次连接 */
  | 'superseded';

interface ReconnectPlan {
  /** 第几次自动重连，从 0 数 */
  attempt: number;
  sourceId?: string;
}

interface TapFeedback {
  id: number;
  fx: number;
  fy: number;
  kind: 'tap' | 'rightClick';
}

const PICTURE_CENTER: CursorPoint = { fx: 0.5, fy: 0.5 };
/** 双指滚动按两指中点算成一根手指，交给单指滚动那套去滚；编号不会和真手指撞上 */
const PAIR_POINTER_ID = -1;

interface ActiveFinger extends FingerPoint {
  downX: number;
  downY: number;
  /** 离开落点最远到过多少像素 */
  travelPx: number;
}

/** 从第二根手指落下，到全部抬起 */
interface TwoFingerGesture {
  /** 定下来后不再变；local 只动手机上的画面 */
  kind: 'undecided' | 'scroll' | 'local';
  travelPx: number;
  /** 上次判定后又动过的手指 */
  moved: Set<number>;
  /** 第一根手指落在哪；null 表示已经不可能是轻点 */
  tap: (FingerPoint & { at: number }) | null;
}

const DEFAULT_ICE_SERVERS: RTCIceServer[] = SCREEN_STUN_SERVERS;
const LONG_PRESS_MS = 450;
const DOUBLE_TAP_MS = 280;
const ZOOM_BADGE_VISIBLE_MS = 2_500;
const ZOOM_BADGE_FADE_MS = 300;
const DRAG_THRESHOLD_PX = 10;
/** 鼠标比手指稳，选一两个字也只走几像素 */
const MOUSE_DRAG_THRESHOLD_PX = 3;
/** 触控板模式下手指划 1 像素，光标在手机画面上走几像素 */
const TRACKPAD_GAIN = 1.4;
/** 放大时两指很少同时落下；这段时间里先不把单指移动发给电脑，等等看有没有第二根手指 */
const SECOND_FINGER_WAIT_MS = 100;
/** 光标离画面区边缘这么近，放大的画面就跟着移；比滚动球宽，光标不会钻到它下面 */
const CURSOR_FOLLOW_MARGIN_PX = 56;
/** 光标已经在外面时画面滑过去的快慢：每过这么久，剩下的路少掉约三分之二 */
const CURSOR_FOLLOW_GLIDE_MS = 80;
/** 离得再远也不会一下甩过去 */
const CURSOR_FOLLOW_MAX_PX_PER_MS = 3;
const WEBRTC_CONNECT_MS = 8_000;
const KEEPALIVE_MS = 30_000;
/** 自动重连前各等多久；用完就停下，留给用户手动重连 */
const RECONNECT_WAITS_MS = [0, 2_000, 5_000, 10_000] as const;
/** 没人主动结束，只是手机离开了一阵：回来可以自己接上 */
const RECONNECTABLE_STOPS: ReadonlySet<RemoteScreenStopReason> = new Set([
  'client-stopped',
  'idle',
]);
const FREEZE_TICK_MS = 1_000;
const FREEZE_UNOBSERVED_MS = 3_000;
/** 同一次回前台会连续到达 visibilitychange / pageshow / enso:foreground，合并为一次恢复 */
const FOREGROUND_RESUME_DEDUPE_MS = 500;
/** 按链路自动画质不用每秒看：线路切换是秒级的事，采太密只会多跑 getStats */
const AUTO_LINK_SAMPLE_MS = 5_000;
const ADAPTIVE_RESIZE_DEBOUNCE_MS = 260;
/** 横屏手机和平板的宽度，够一屏排下整块电脑键盘 */
const WIDE_KEYBOARD_MIN_PX = 600;
/** 连点两下收放按钮，第二下会落在换出来的按钮或画面上；这段时间不接受触摸 */
const TOOLBARS_TAP_GUARD_MS = 400;
/** 收放后至少隔这么久才换流尺寸，来回收放时只在停手后换一次 */
const TOOLBARS_STREAM_SETTLE_MS = 800;
/** 长宽比差这么多以内，窗口已经合适，不再改它 */
const FITTED_ASPECT_TOLERANCE = 0.01;
// 编码器把宽高对齐到 16 的倍数，长宽比会有约 1% 的出入
const STREAM_SHAPE_TOLERANCE = 0.02;

const RESOLUTION_CHOICES: ReadonlyArray<{ label: string; maxWidth: number; maxHeight: number }> = [
  { label: '720p', maxWidth: 1280, maxHeight: 800 },
  { label: '1080p', maxWidth: 1920, maxHeight: 1200 },
  { label: '2K', maxWidth: 2560, maxHeight: 1600 },
  { label: '4K', maxWidth: 3840, maxHeight: 2160 },
];
const FPS_CHOICES = [8, 15, 24, 30, 60, 90] as const;
const JPEG_QUALITY_CHOICES = [68, 82, 92] as const;

const DEFAULT_QUALITY: RemoteScreenQualityOptions = {
  maxWidth: REMOTE_SCREEN_DEFAULTS.maxWidth,
  maxHeight: REMOTE_SCREEN_DEFAULTS.maxHeight,
  fps: REMOTE_SCREEN_DEFAULTS.fps,
  quality: REMOTE_SCREEN_DEFAULTS.quality,
};

function readSavedQuality(): Record<string, unknown> {
  try {
    const saved: unknown = JSON.parse(readScreenPref('quality') ?? 'null');
    if (typeof saved === 'object' && saved !== null && !Array.isArray(saved)) return { ...saved };
  } catch {}
  return {};
}

/** 逐项读：某一项坏了或超出范围，只有那一项回落 */
function loadStoredQuality(): RemoteScreenQualityOptions {
  const saved = readSavedQuality();
  let quality = DEFAULT_QUALITY;
  for (const key of ['maxWidth', 'maxHeight', 'fps', 'quality'] as const) {
    quality = parseRemoteScreenQualityOptions({ [key]: saved[key] }, quality) ?? quality;
  }
  return quality;
}

/** 只改用户这次选的项，回落中的其它项保留原来存的值 */
function saveStoredQuality(patch: Partial<RemoteScreenQualityOptions>): void {
  writeScreenPref('quality', JSON.stringify({ ...readSavedQuality(), ...patch }));
}

function loadStoredScaleMode(): RemoteScreenScaleMode {
  const raw = readScreenPref('scale-mode');
  return raw === 'fill' || raw === 'original' ? raw : 'fit';
}

function loadStoredVirtualDensity(): VirtualDisplayDensity {
  const raw = readScreenPref('virtual-density');
  return VIRTUAL_DISPLAY_DENSITIES.includes(raw as VirtualDisplayDensity)
    ? (raw as VirtualDisplayDensity)
    : 'balanced';
}

function loadStoredPointerMode(): RemoteScreenPointerMode {
  if (readScreenPref('trackpad') === 'true') return 'trackpad';
  return prefersTouchScroll() ? 'touch' : 'pointer';
}

function prefersTouchScroll(): boolean {
  const raw = readScreenPref('touch-scroll');
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  try {
    return (
      typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)')?.matches === true
    );
  } catch {
    return false;
  }
}

/** 横屏高度紧张，压低键高给画面留地方 */
function computerKeyRowHeight(wide: boolean, screenHeight: number): number {
  if (wide) return screenHeight < 500 ? 36 : 48;
  return screenHeight < 700 ? 40 : 46;
}

function resolutionShortLabel(maxWidth: number): string {
  if (maxWidth >= 3200) return '4K';
  if (maxWidth >= 2200) return '2K';
  if (maxWidth >= 1600) return '1080p';
  return '720p';
}

type Translate = ReturnType<typeof useI18n>['t'];

/** 开关和按钮在电脑设置里的位置 */
const settingsPlace = (t: Translate) => `${t('Settings')} → ${t('Devices')}`;

/** 锁屏提示下面那行：去电脑上怎么弄好。不认识的取值当没有 */
function lockSetupText(t: Translate, setup: RemoteScreenLockSetup | undefined): string | null {
  const place = settingsPlace(t);
  if (setup === 'reinstall') {
    return t(
      'The Windows system helper service on the remote computer needs attention. After unlocking, open EnsoCode there and choose “{{button}}” under {{place}}.',
      { button: t('Update now'), place }
    );
  }
  if (setup !== 'turn-on' && setup !== 'turn-on-approve') return null;
  const names = {
    view:
      setup === 'turn-on-approve'
        ? t('Windows system helper service')
        : t('Show the lock screen on paired devices'),
    input: t('Allow typing the lock screen password on paired devices'),
    place,
  };
  return setup === 'turn-on'
    ? t(
        'To see the lock screen and unlock from the local device next time, unlock the remote computer, then turn on “{{view}}” and “{{input}}” under {{place}} in EnsoCode there.',
        names
      )
    : t(
        'To see the lock screen and unlock from the local device next time, unlock the remote computer, then turn on “{{view}}” and “{{input}}” under {{place}} in EnsoCode there. Windows asks for permission on the remote computer the first time.',
        names
      );
}

type LockNotice = { kind: 'wrong'; remaining: number } | { kind: 'limited'; until: number };

const LOCK_WRONG_NOTICE_DELAY_MS = 1_500;

type StoppedEvent = Extract<RemoteScreenEvent, { kind: 'stopped' }>;

interface PointerSample {
  x: number;
  y: number;
  /** performance.now() */
  at: number;
}

export function ScreenLiveView({
  minimized,
  onMinimize,
  onExpand,
  onClose,
  chrome = 'embedded',
}: ScreenLiveViewProps) {
  const { t } = useI18n();
  const api = window.electronAPI?.remoteScreen;
  const chromeKind = useWindowChromeKind();
  const inWindow = chrome === 'window';
  const windowsChrome = chromeKind === 'windows';

  const [phase, setPhase] = useState<ConnectionPhase>('connecting');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  /** 电脑已锁屏或解锁后还没恢复画面：没有画面可等，也不发输入 */
  const [hostLockState, setHostLockState] = useState<HostLockState>('unlocked');
  const hostLockStateRef = useRef<HostLockState>('unlocked');
  const hostLocked = hostLockState !== 'unlocked';
  const [sources, setSources] = useState<RemoteScreenSourceList | null>(null);
  const [activeSourceId, setActiveSourceId] = useState<string | null>(null);
  const activeSourceIdRef = useRef<string | null>(null);
  activeSourceIdRef.current = activeSourceId;
  const [mode, setMode] = useState<RemoteScreenMode>('idle');
  const modeRef = useRef<RemoteScreenMode>('idle');
  modeRef.current = mode;
  const [videoSize, setVideoSize] = useState<{ width: number; height: number } | null>(null);
  const [frameSize, setFrameSize] = useState<{ width: number; height: number }>({
    width: 1280,
    height: 720,
  });
  const [frameSrc, setFrameSrc] = useState<string | null>(null);
  const [latestSeq, setLatestSeq] = useState<number>(0);
  /** Windows UAC 安全桌面激活时，Native 模式保活通道、待首帧 UAC JPEG 到达后叠层显示，退出零重连切回 */
  const [secureDesktopActive, setSecureDesktopActive] = useState(false);
  const secureDesktopActiveRef = useRef(false);
  const [secureDesktopFrameReady, setSecureDesktopFrameReady] = useState(false);
  const secureDesktopFrameReadyRef = useRef(false);
  const lockPreviewVisible = hostLockState === 'locked-preview' && frameSrc !== null;
  const [lockSetup, setLockSetup] = useState<RemoteScreenLockSetup>();
  const [lockInputEnabled, setLockInputEnabled] = useState(false);
  /** 电脑明说没开输入；没说过就不提示 */
  const [lockInputOff, setLockInputOff] = useState(false);
  const lockInputEnabledRef = useRef(false);
  const lockAttemptsRemainingRef = useRef(REMOTE_SCREEN_LOCK_INPUT_MAX_ATTEMPTS);
  const [lockNotice, setLockNotice] = useState<LockNotice | null>(null);
  const [lockNow, setLockNow] = useState(() => Date.now());
  const lockLimitedUntilRef = useRef(0);
  const lockInputTailRef = useRef<Promise<boolean>>(Promise.resolve(true));
  const lockWrongTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Interactive control states
  const [pointerMode, setPointerMode] = useState(loadStoredPointerMode);
  const trackpadMode = pointerMode === 'trackpad';
  const [longPressDragReady, setLongPressDragReady] = useState(false);
  const [installedApps, setInstalledApps] = useState<RemoteScreenAppEntry[]>([]);
  const [fittedWindowId, setFittedWindowId] = useState<string | null>(null);
  const [windowFitBusy, setWindowFitBusy] = useState<{
    kind: 'fitting' | 'restoring';
    windowId: string;
  } | null>(null);
  const windowFitBusyRef = useRef(false);
  /** 切后台/断线自动重连时记住先前适配过的窗口，连回同一窗口后自动重新适配，避免状态丢失 */
  const refitOnReconnectRef = useRef<string | null>(null);
  /** 记住上次适配是否走了 Native 原地裁剪，重连时优先连回整屏保持 Native 再自动裁切 */
  const refitNativeCropRef = useRef(false);
  /** 重连回整屏后等待 Native 通道就绪再触发原地裁剪的窗口 id */
  const pendingNativeRefitRef = useRef<string | null>(null);
  /** 切后台/断线自动重连时记住正在使用的专属虚拟屏，宽限期过后再连上也能自动重建 */
  const reopenVirtualDisplayOnReconnectRef = useRef(false);
  const cursorRef = useRef<CursorPoint>({ fx: 0.5, fy: 0.5 });
  const cursorDotRef = useRef<HTMLDivElement | null>(null);
  const [cursorLook, setCursorLook] = useState<CursorDotLook>('hidden');
  const [cursorDot] = useState(() => createScreenCursorDot(setCursorLook));
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [keyboardMode, setKeyboardMode] = useState<ScreenKeyboardMode>(() =>
    readScreenPref('keyboard') === 'computer' ? 'computer' : 'ime'
  );
  const [liveInputPosition, setLiveInputPosition] = useState<'top' | 'bottom'>(() =>
    readScreenPref('live-input-position') === 'top' ? 'top' : 'bottom'
  );
  const [openPanel, setOpenPanel] = useState<ScreenPanel | null>(null);
  const [qualityOpts, setQualityOpts] = useState<RemoteScreenQualityOptions>(loadStoredQuality);
  const qualityOptsRef = useRef<RemoteScreenQualityOptions>(qualityOpts);
  qualityOptsRef.current = qualityOpts;
  const [autoViewport, setAutoViewport] = useState<boolean>(
    () => readScreenPref('auto-viewport') !== 'false'
  );
  const autoViewportRef = useRef<boolean>(autoViewport);
  autoViewportRef.current = autoViewport;
  const [lowLatency, setLowLatency] = useState(() => readScreenPref('low-latency') !== 'false');
  const [modifierMapMode, setModifierMapMode] = useState<RemoteScreenModifierMapMode>(() => {
    const saved = readScreenPref('modifier-map');
    return saved === 'direct' || saved === 'swap' ? saved : 'smart';
  });
  const [captureSystemKeys, setCaptureSystemKeys] = useState(
    () => readScreenPref('capture-system-keys') !== 'false'
  );
  const [remoteCursorShape, setRemoteCursorShape] = useState<RemoteScreenCursorShape>('default');
  const [remoteAudio, setRemoteAudio] = useState(() => readScreenPref('remote-audio') === 'true');
  // 默认关：密码管理器复制的密码/一次性验证码会跟着进去，而剪贴板里读不到 concealed 标记
  const [autoClipboard, setAutoClipboard] = useState(
    () => readScreenPref('auto-clipboard') === 'true'
  );
  const [privacyScreen, setPrivacyScreen] = useState(
    () => readScreenPref('privacy-screen') === 'true'
  );
  const [autoLockDisconnect, setAutoLockDisconnect] = useState(
    () => readScreenPref('auto-lock-disconnect') === 'true'
  );
  const [autoLinkQuality, setAutoLinkQuality] = useState(
    () => readScreenPref('auto-link-quality') === 'true'
  );
  const lastAutoLinkTierRef = useRef<string | null>(null);
  const [scrollStripOn, setScrollStripOn] = useState(
    () => readScreenPref('scroll-strip') !== 'false'
  );
  const [scrollBallBounds, setScrollBallBounds] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  const [scrollGestureEpoch, setScrollGestureEpoch] = useState(0);
  const lowLatencyRef = useRef(lowLatency);
  lowLatencyRef.current = lowLatency;
  const remoteAudioRef = useRef(remoteAudio);
  remoteAudioRef.current = remoteAudio;
  const autoClipboardRef = useRef(autoClipboard);
  autoClipboardRef.current = autoClipboard;
  const [clipboardGate] = useState(createClipboardSyncGate);
  /** 眼下这路视频是按哪种要求建的 */
  const videoLowLatencyRef = useRef(lowLatency);
  const videoAudioRef = useRef(remoteAudio);
  const [transform, setTransform] = useState<StageTransform>(() => ({
    ...DEFAULT_STAGE_TRANSFORM,
    scaleMode: loadStoredScaleMode(),
  }));
  const transformRef = useRef<StageTransform>(transform);
  transformRef.current = transform;
  const [freezeStatus, setFreezeStatus] = useState<FreezeWatchStatus>('healthy');
  const [freezeNotify, setFreezeNotify] = useState(false);
  const [videoRoute, setVideoRoute] = useState<ScreenVideoRoute | null>(null);
  /** 视频这条链路是局域网、公网直连还是中继；只按链路自动画质时才采 */
  const [videoLinkPath, setVideoLinkPath] = useState<NetworkPath | null>(null);
  /** 这一场里电脑的报价出现过 H.264 没有；换会话时清空，重连时保留（回退后报价就没有了） */
  const [h264Offered, setH264Offered] = useState<boolean | null>(null);
  /** 这次控屏会话开始的时刻；换线路、换画面源仍是同一次 */
  const [connectedAt, setConnectedAt] = useState<number | null>(null);
  /** 真正收到的 JPEG；frameSize 会先填上电脑打算发的尺寸 */
  const jpegReceivedRef = useRef<{
    frames: number;
    size: PeerSnapshot['frameSize'];
    sourceId: string | null;
  }>({ frames: 0, size: null, sourceId: null });
  const remoteLink = useRemoteLink();
  const linkDown = remoteLink !== null && remoteLink.state !== 'online';
  const relayLimit = useRelayLimit(remoteLink);
  const relayLimitRef = useRef(relayLimit);
  relayLimitRef.current = relayLimit;
  const linkDownRef = useRef(linkDown);
  linkDownRef.current = linkDown;
  const [pageHidden, setPageHidden] = useState(() => document.hidden);
  /** 等页面在前台、链路在线就执行；null 表示不自动重连 */
  const [reconnectPlan, setReconnectPlan] = useState<ReconnectPlan | null>(null);
  /** 切后台或断链的次数：连接期间变过，说明失败多半是离开造成的 */
  const leftCountRef = useRef(0);
  const awaitingReturn = reconnectPlan !== null && pageHidden;
  const sticky = useStickyModifiers(
    keyboardOpen && !minimized && phase === 'live' && !linkDown ? keyboardMode : null
  );
  const { active: modifiers, consume: consumeModifiers } = sticky;
  const [systemPipState, setSystemPipState] = useState<ScreenPipState>('preparing');
  const [virtualDisplaySourceId, setVirtualDisplaySourceId] = useState<string | null>(null);
  const virtualDisplaySourceIdRef = useRef<string | null>(null);
  virtualDisplaySourceIdRef.current = virtualDisplaySourceId;
  const [virtualDisplayBusy, setVirtualDisplayBusy] = useState(false);
  const [virtualDisplayDensity, setVirtualDisplayDensity] =
    useState<VirtualDisplayDensity>(loadStoredVirtualDensity);
  const virtualDisplayDensityRef = useRef<VirtualDisplayDensity>(virtualDisplayDensity);
  virtualDisplayDensityRef.current = virtualDisplayDensity;
  /** 上次创建或重塑虚拟屏时的横竖屏方向，旋转后自动重新匹配比例消除黑边 */
  const virtualDisplayShapeRef = useRef<'portrait' | 'landscape' | null>(null);
  /** 键盘未弹出时的舞台尺寸与变换快照，用于软键盘弹起时保持字号不缩小并平移 */
  const preKeyboardStateRef = useRef<{
    stage: { width: number; height: number };
    transform: StageTransform;
  } | null>(null);
  const keyboardShiftBaseRef = useRef<{
    stage: { width: number; height: number };
    transform: StageTransform;
  } | null>(null);
  const keyboardShiftAppliedHeightRef = useRef<number | null>(null);
  const [tapFeedback, setTapFeedback] = useState<TapFeedback | null>(null);
  const [zoomBadgePhase, setZoomBadgePhase] = useState<'shown' | 'fading' | 'hidden'>('shown');
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });

  const [toolbarsCollapsed, setToolbarsCollapsed] = useState(
    () => readScreenPref('toolbars') === 'collapsed'
  );
  const toolbarsCollapsedRef = useRef(toolbarsCollapsed);
  toolbarsCollapsedRef.current = toolbarsCollapsed;
  const [toolbarsMoving, setToolbarsMoving] = useState(false);
  const [barHeights, setBarHeights] = useState({ top: 0, bottom: 0 });
  const [toastClearance, setToastClearance] = useState(0);
  /** 收起的小窗拖到哪；null = 还没拖过，贴在右下角 */
  const [pipPlacement, setPipPlacement] = useState<PipPlacement | null>(loadPipPlacement);
  const [pipSize, setPipSize] = useState({ width: PIP_WIDTH, height: PIP_FALLBACK_HEIGHT });
  const [pipViewport, setPipViewport] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));

  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const topBarRef = useRef<HTMLDivElement | null>(null);
  const bottomBarRef = useRef<HTMLDivElement | null>(null);
  const fittedAspectRef = useRef(0);
  const toolbarsToggledAtRef = useRef(Number.NEGATIVE_INFINITY);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioPcRef = useRef<RTCPeerConnection | null>(null);
  const pendingAudioIceRef = useRef<RTCIceCandidateInit[]>([]);
  const audioOfferRequestedForRef = useRef<string | null>(null);
  const nativeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const nativeClientRef = useRef<NativeScreenClient | null>(null);
  const nativeBlockedRef = useRef(false);
  const lastLockStateQueryRef = useRef(0);
  const nativeFirstFrameSentRef = useRef(false);
  const nativeResumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastForegroundResumeAtRef = useRef(Number.NEGATIVE_INFINITY);
  const pipVideoRef = useRef<HTMLVideoElement | null>(null);
  const screenPipRef = useRef<ScreenPip | null>(null);
  const pipAspectRef = useRef<{ width: number; height: number } | null>(null);
  const [nativeOrientation, setNativeOrientation] = useState<NativeScreenOrientation>('auto');
  const pipWindowRef = useRef<HTMLDivElement | null>(null);
  const pipDragRef = useRef<{
    id: number;
    x: number;
    y: number;
    from: PipPlacement;
    moved: boolean;
    next: PipPlacement | null;
  } | null>(null);
  /** 手指在标题栏上拖动过：浏览器补的那个 click 不算点标题 */
  const pipDraggedRef = useRef(false);
  const connectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const connectIdRef = useRef(0);
  const connectTailRef = useRef<Promise<unknown>>(Promise.resolve());
  /** 开流结果还没处理完、先到的通知；认得会话后再补上 */
  const earlyEventsRef = useRef<RemoteScreenEvent[]>([]);
  const videoRetryRef = useRef(createScreenVideoRetry());
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const playBlockedRef = useRef(false);
  const pendingRemoteIceRef = useRef<RTCIceCandidateInit[]>([]);
  const decodingRef = useRef(false);
  const pendingFrameRef = useRef<RemoteScreenFrame | null>(null);
  const earlyFrameRef = useRef<RemoteScreenFrame | null>(null);
  const lastAckedSeqRef = useRef(0);
  const ackFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const freezeWatchRef = useRef(createScreenFreezeWatch());
  const prevDisplayIdRef = useRef<string | null>(null);
  const lastNegotiatedSizeRef = useRef<StreamSizeBudget>({
    maxWidth: qualityOpts.maxWidth,
    maxHeight: qualityOpts.maxHeight,
  });

  const activePointersRef = useRef<Map<number, ActiveFinger>>(new Map());
  /** 手势作废时还按着的手指；它们全部抬起前，新落下的手指也不算 */
  const staleFingersRef = useRef(new Set<number>());
  /** 屏幕上第一根手指何时落下，是不是用来按停惯性滚动的 */
  const firstTouchRef = useRef({ at: 0, stoppedInertia: false });
  const twoFingerRef = useRef<TwoFingerGesture | null>(null);
  /** 现在这两根手指的起点；手指数量一变就重取，否则画面会跳 */
  const pairRef = useRef<{ start: FingerPair; startTransform: StageTransform } | null>(null);
  const pointerDownRef = useRef<{
    pointerId: number;
    mouse: boolean;
    /** 这一下按哪种方式算；真鼠标不套用触摸手势，总是 pointer */
    pointerMode: RemoteScreenPointerMode;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    startFx: number;
    startFy: number;
    moved: boolean;
    panning: boolean;
    longPressed: boolean;
    timer: ReturnType<typeof setTimeout> | null;
    /** 等第二根手指期间攒下的移动；null 表示不用等 */
    heldMoves: PointerSample[] | null;
    /** 触控板模式等第二根手指时光标照走，只是先不告诉电脑；真是双指就退回这里 */
    cursorBefore: CursorPoint | null;
    holdTimer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  /** 上次在画面里点过或滑过的位置；手指没落在画面上时从这里滚 */
  const lastSpotRef = useRef<CursorPoint | null>(null);
  const lastTapRef = useRef<{ at: number; x: number; y: number } | null>(null);
  const touchGestureRef = useRef(createTouchGestureController());
  const inertiaRafRef = useRef<number | null>(null);
  const followRafRef = useRef<number | null>(null);

  const softKeyboardInset = useSoftKeyboardInset(!minimized && keyboardOpen);
  const safeArea = useScreenSafeArea(!minimized);
  const safeInsets = safeArea.insets;
  // Windows 的系统按钮盖在页面右上角，落在它下面的控件点不到，点下去关的是整个窗口
  // 独立窗口没有原生按钮（Windows 自绘、macOS 红绿灯在左），不再为它让位
  const caption =
    windowsChrome && !inWindow
      ? nativeCaptionSize(window.electronAPI.remote?.zoomFactor?.())
      : undefined;
  // 独立窗口没有「收成小窗」这套布局，窄一点也用完整顶栏，窗口按钮不能消失
  const compact = !inWindow && isCompactScreen(safeArea.screen.width);
  const fullScreenSizeRef = useRef(safeArea.size);
  fullScreenSizeRef.current = safeArea.size;
  const edgeToEdgeSize = safeArea.size
    ? {
        width: safeArea.size.width + safeInsets.left + safeInsets.right,
        height: safeArea.size.height + safeInsets.top + safeInsets.bottom,
      }
    : safeArea.screen.width > 0 && safeArea.screen.height > 0
      ? safeArea.screen
      : null;
  const edgeToEdgeSizeRef = useRef(edgeToEdgeSize);
  edgeToEdgeSizeRef.current = edgeToEdgeSize;
  const fullScreenShape =
    safeArea.size && (safeArea.size.width > safeArea.size.height ? 'landscape' : 'portrait');
  const bottomEdge = Math.max(safeInsets.bottom, softKeyboardInset);
  const imeAtTop =
    !compact && keyboardOpen && keyboardMode === 'ime' && liveInputPosition === 'top';
  // Android 原生 Activity PiP 缩整个窗口：进入 PiP 时藏掉所有控件与安全区，只留纯桌面画面
  const nativeScreenPipActive = hasNativeScreenPip() && systemPipState === 'active';
  const topBarHidden = nativeScreenPipActive || (toolbarsCollapsed && !imeAtTop);
  // 键盘条是软键盘的输入框所在，收起时留着，否则键盘会跟着关掉
  const bottomBarHidden =
    nativeScreenPipActive || (toolbarsCollapsed && (!keyboardOpen || imeAtTop));
  // 悬浮控件（工具栏把手、滚屏球、浮层）始终避开刘海/挖孔与手势条
  const controlInsets: ScreenInsets =
    minimized || nativeScreenPipActive
      ? NO_INSETS
      : {
          ...safeInsets,
          top: topBarHidden ? safeInsets.top : barHeights.top,
          bottom: bottomBarHidden ? bottomEdge : barHeights.bottom,
        };
  // 隐藏工具栏时画布直接全屏沉浸（顶/底/左右贴边无黑边），仅在键盘弹起时给键盘让位
  const immersiveStage = !minimized && !nativeScreenPipActive && toolbarsCollapsed;
  const stageInsets: ScreenInsets =
    minimized || nativeScreenPipActive
      ? NO_INSETS
      : immersiveStage
        ? {
            top: topBarHidden ? 0 : barHeights.top,
            right: 0,
            bottom: bottomBarHidden ? softKeyboardInset : barHeights.bottom,
            left: 0,
          }
        : controlInsets;
  // 浮层往下让，不往左让：窄窗口左边没有余地。工具栏展开时通常已经在系统按钮下面
  const floatTop = Math.max(PANEL_GAP, (caption?.height ?? 0) + PANEL_GAP - controlInsets.top);
  const captionTop = caption && { top: floatTop };
  const captionPanel = caption && {
    top: floatTop,
    maxHeight: `calc(100% - ${floatTop + PANEL_GAP}px)`,
  };

  /** 虚拟屏统一按隐藏工具栏沉浸态的整屏比例创建，避免铺满全屏时上下留黑边 */
  const measureVirtualDisplayViewport = useCallback((): { width: number; height: number } => {
    const full = edgeToEdgeSizeRef.current ?? fullScreenSizeRef.current;
    if (full && full.width > 0 && full.height > 0) {
      return { width: full.width, height: full.height };
    }
    const stageEl = stageRef.current;
    if (stageEl && stageEl.clientWidth > 0 && stageEl.clientHeight > 0) {
      return { width: stageEl.clientWidth, height: stageEl.clientHeight };
    }
    return {
      width: window.innerWidth || 390,
      height: window.innerHeight || 844,
    };
  }, []);

  useLayoutEffect(() => {
    if (minimized) return;
    const bars = [topBarRef.current, bottomBarRef.current];
    const measure = () => {
      const [top, bottom] = bars.map((el) => el?.offsetHeight ?? 0);
      setBarHeights((prev) =>
        prev.top === top && prev.bottom === bottom ? prev : { top, bottom }
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    for (const el of bars) if (el) observer.observe(el, { box: 'border-box' });
    return () => observer.disconnect();
  }, [minimized]);

  // 界面铺到屏幕边后，全局通知也要避开底部横条、刘海和小圆钮
  const toastBottom = minimized ? 0 : Math.max(safeInsets.bottom, toastClearance);
  const toastRight = minimized ? 0 : safeInsets.right;
  useEffect(() => {
    const { style } = document.documentElement;
    style.setProperty('--toast-clear-bottom', `${toastBottom}px`);
    style.setProperty('--toast-clear-right', `${toastRight}px`);
    return () => {
      style.removeProperty('--toast-clear-bottom');
      style.removeProperty('--toast-clear-right');
    };
  }, [toastBottom, toastRight]);

  // 收起的小窗：量出它真正占多大，旋转后可视区变了也跟着换
  useLayoutEffect(() => {
    if (!minimized) return;
    const measure = () => {
      const rect = pipWindowRef.current?.getBoundingClientRect();
      const width = rect && rect.width > 0 ? rect.width : PIP_WIDTH;
      const height = rect && rect.height > 0 ? rect.height : PIP_FALLBACK_HEIGHT;
      setPipSize((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height }
      );
      const next = { width: window.innerWidth, height: window.innerHeight };
      setPipViewport((prev) =>
        prev.width === next.width && prev.height === next.height ? prev : next
      );
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [minimized]);

  const keyboardModeRef = useRef(keyboardMode);
  keyboardModeRef.current = keyboardMode;
  const handleKeyboardMode = useCallback((next: ScreenKeyboardMode) => {
    // 先让输入框失焦，系统键盘才会收起；切回来时输入框挂载即聚焦
    if (next === 'computer' && document.activeElement instanceof HTMLInputElement) {
      document.activeElement.blur();
    }
    setKeyboardMode(next);
    writeScreenPref('keyboard', next);
  }, []);

  const toggleLiveInputPosition = useCallback(() => {
    setLiveInputPosition((prev) => {
      const next = prev === 'top' ? 'bottom' : 'top';
      writeScreenPref('live-input-position', next);
      return next;
    });
  }, []);

  const closePanels = useCallback(() => setOpenPanel(null), []);
  const togglePanel = (panel: ScreenPanel) =>
    setOpenPanel((open) => (open === panel ? null : panel));
  const toggleGroup = (panels: readonly ScreenPanel[]) =>
    setOpenPanel((open) => (open && panels.includes(open) ? null : panels[0]));
  const panelDismiss = usePanelDismiss(
    !minimized && openPanel !== null,
    closePanels,
    openPanel !== 'menu' && openPanel !== 'more'
  );

  const setToolbars = useCallback(
    (collapsed: boolean) => {
      setToolbarsCollapsed(collapsed);
      writeScreenPref('toolbars', collapsed ? 'collapsed' : 'expanded');
      setToolbarsMoving(true);
      toolbarsToggledAtRef.current = performance.now();
      // 软键盘已经用系统按钮收掉时，剩下的键盘条也一起收走
      if (
        collapsed &&
        keyboardModeRef.current === 'ime' &&
        document.activeElement?.getAttribute('data-enso') !== 'screen-live-input'
      ) {
        setKeyboardOpen(false);
      }
      closePanels();
    },
    [closePanels]
  );

  useEffect(() => {
    if (!toolbarsMoving) return;
    const timer = setTimeout(() => setToolbarsMoving(false), TOOLBARS_TAP_GUARD_MS);
    return () => clearTimeout(timer);
  }, [toolbarsMoving]);

  const reportRejectedInput = useMemo(
    () =>
      createInputRejectionNotice((code) =>
        addToast({ type: 'error', title: inputFailureText(t, code) })
      ),
    [t]
  );

  const keyboardHint = useKeyboardHint({
    enabled:
      !minimized &&
      phase === 'live' &&
      !linkDown &&
      !hostLocked &&
      !keyboardOpen &&
      openPanel === null,
    ask: () => (sessionIdRef.current ? api?.tappedInput?.(sessionIdRef.current) : undefined),
  });
  const { track: trackKeyboardHint, hide: hideKeyboardHint } = keyboardHint;
  const showLockLimited = useCallback((retryAfterMs: number) => {
    const until = Date.now() + Math.max(1, retryAfterMs);
    lockLimitedUntilRef.current = until;
    if (lockWrongTimerRef.current) {
      clearTimeout(lockWrongTimerRef.current);
      lockWrongTimerRef.current = undefined;
    }
    setLockNotice({ kind: 'limited', until });
    setLockNow(Date.now());
  }, []);

  const clearLockInput = useCallback(() => {
    if (lockWrongTimerRef.current) {
      clearTimeout(lockWrongTimerRef.current);
      lockWrongTimerRef.current = undefined;
    }
    lockLimitedUntilRef.current = 0;
    lockInputTailRef.current = Promise.resolve(true);
    lockInputEnabledRef.current = false;
    setLockInputEnabled(false);
    setLockInputOff(false);
    setLockNotice(null);
  }, []);

  const applyLockInput = useCallback(
    (enabled: boolean, attemptsRemaining: number, retryAfterMs?: number) => {
      lockInputEnabledRef.current = enabled;
      setLockInputEnabled(enabled);
      setLockInputOff(!enabled);
      lockAttemptsRemainingRef.current = attemptsRemaining;
      if (enabled && retryAfterMs && retryAfterMs > 0) {
        showLockLimited(retryAfterMs);
      } else if (!enabled) {
        if (lockWrongTimerRef.current) {
          clearTimeout(lockWrongTimerRef.current);
          lockWrongTimerRef.current = undefined;
        }
        lockLimitedUntilRef.current = 0;
        setLockNotice(null);
      }
    },
    [showLockLimited]
  );

  useEffect(() => {
    if (lockNotice?.kind !== 'limited') return;
    const until = lockNotice.until;
    const tick = () => {
      const now = Date.now();
      setLockNow(now);
      if (now >= until) {
        lockLimitedUntilRef.current = 0;
        setLockNotice((current) =>
          current?.kind === 'limited' && current.until === until ? null : current
        );
      }
    };
    tick();
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, [lockNotice]);

  const sendLockCommand = useCallback(
    async (sid: string, command: RemoteScreenLockInputCommand): Promise<boolean> => {
      const lockInput = api?.lockInput;
      if (!lockInput) return false;
      // 排队时解锁了：剩下的作废
      if (hostLockStateRef.current !== 'locked-preview') return false;
      if (lockLimitedUntilRef.current > Date.now()) return false;
      try {
        const res = await lockInput(sid, command);
        if (sessionIdRef.current !== sid || !res) return false;
        if (typeof res.attemptsRemaining === 'number') {
          lockAttemptsRemainingRef.current = res.attemptsRemaining;
        }
        if (!res.ok) {
          if (res.code === 'lock-input-limited' && res.retryAfterMs && res.retryAfterMs > 0) {
            showLockLimited(res.retryAfterMs);
          } else if (hostLockStateRef.current === 'locked-preview') {
            // 少一个字符密码就不对，得让用户知道
            reportRejectedInput(command, undefined);
          }
          return false;
        }
        if (isLockInputSubmit(command)) {
          if (lockWrongTimerRef.current) clearTimeout(lockWrongTimerRef.current);
          const remaining = res.attemptsRemaining ?? lockAttemptsRemainingRef.current;
          const retryAfterMs = res.retryAfterMs ?? 0;
          lockWrongTimerRef.current = setTimeout(() => {
            lockWrongTimerRef.current = undefined;
            if (hostLockStateRef.current !== 'locked-preview') return;
            if (retryAfterMs > 0) showLockLimited(retryAfterMs);
            else setLockNotice({ kind: 'wrong', remaining });
          }, LOCK_WRONG_NOTICE_DELAY_MS);
        }
        return true;
      } catch (error) {
        if (sessionIdRef.current === sid && hostLockStateRef.current === 'locked-preview') {
          reportRejectedInput(command, isLinkFailure(error) ? 'offline' : undefined);
        }
        return false;
      }
    },
    [api, reportRejectedInput, showLockLimited]
  );

  const sendNow = useCallback(
    async (command: RemoteScreenInputCommand): Promise<boolean> => {
      const sid = sessionIdRef.current;
      if (!sid || !api) return false;
      if (hostLockStateRef.current !== 'unlocked') {
        if (
          hostLockStateRef.current !== 'locked-preview' ||
          !lockInputEnabledRef.current ||
          lockLimitedUntilRef.current > Date.now()
        ) {
          return false;
        }
        const lockCommand = parseRemoteScreenLockInputCommand(command);
        if (!lockCommand) return false;
        const run = lockInputTailRef.current.then(() => sendLockCommand(sid, lockCommand));
        lockInputTailRef.current = run.catch(() => false);
        return run;
      }
      if ('fx' in command && command.kind !== 'move') {
        lastSpotRef.current = { fx: command.fx, fy: command.fy };
      }
      const tapDone = trackKeyboardHint(command);
      try {
        const res = await api.input(sid, command);
        if (sessionIdRef.current !== sid) return false;
        tapDone?.(!res || res.ok);
        if (!res || res.ok) return true;
        console.warn('[remote-screen] input rejected:', command.kind, res.error);
        reportRejectedInput(command, res.code);
      } catch (error) {
        tapDone?.(false);
        if (sessionIdRef.current === sid) {
          reportRejectedInput(command, isLinkFailure(error) ? 'offline' : undefined);
        }
      }
      return false;
    },
    [api, reportRejectedInput, sendLockCommand, trackKeyboardHint]
  );

  const sendNowRef = useRef(sendNow);
  sendNowRef.current = sendNow;
  const [moveSender] = useState(() =>
    createScreenMoveSender((point) => sendNowRef.current({ kind: 'move', ...point }))
  );
  const [dragSender] = useState(() =>
    createScreenDragSender((command) => {
      moveSender.flush();
      return sendNowRef.current(command);
    })
  );
  const [scrollSender] = useState(() =>
    createScreenScrollSender((delta) => {
      moveSender.flush();
      return sendNowRef.current({ kind: 'scroll', ...delta });
    })
  );

  const sendInput = useCallback(
    (command: RemoteScreenInputCommand): Promise<boolean> => {
      moveSender.flush();
      return sendNow(command);
    },
    [moveSender, sendNow]
  );

  const sendSpecialKey = useCallback(
    (key: string) => {
      sendInput({
        kind: 'key',
        key,
        ...(modifiers.length > 0 ? { modifiers } : {}),
      });
      if (modifiers.length > 0) consumeModifiers();
    },
    [consumeModifiers, modifiers, sendInput]
  );

  const sendQuickKey = useCallback(
    (key: string, mods?: RemoteScreenModifier[]) => {
      sendInput({
        kind: 'key',
        key,
        ...(mods && mods.length > 0 ? { modifiers: mods } : {}),
      });
    },
    [sendInput]
  );

  const handleClipboardPaste = useCallback(
    async (text: string, paste: boolean): Promise<boolean> => {
      const sid = sessionIdRef.current;
      if (!sid || !api) return false;
      moveSender.flush();
      const command = { kind: 'clipboardPaste', text, paste } as const;
      const res = await api.input(sid, command).catch((error: unknown) => ({
        ok: false as const,
        code: isLinkFailure(error) ? 'offline' : undefined,
      }));
      if (res.ok) return true;
      // 面板自己会说粘贴失败；查得出原因时再补充
      if (res.code && sessionIdRef.current === sid) reportRejectedInput(command, res.code);
      return false;
    },
    [api, moveSender, reportRejectedInput]
  );

  const handleClipboardRead = useCallback(async (): Promise<RemoteScreenClipboardReadResult> => {
    const sid = sessionIdRef.current;
    if (!sid || !api?.readClipboard) {
      return { ok: false, error: t('Failed to read remote clipboard') };
    }
    try {
      return await api.readClipboard(sid);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : t('Failed to read remote clipboard'),
      };
    }
  }, [api, t]);

  const windowFullscreen = useWindowFullscreen(inWindow);
  // 独立窗口全屏后没有系统图层可退：Esc 先退全屏，且不能再转发给电脑。
  // 监听器要在挂载时就注册（早于 usePhysicalRemoteKeyboard），否则电脑键盘那边会先
  // 在捕获阶段 stopImmediatePropagation，Esc 还没退全屏就被发走了；状态用 ref 读，避免重挂。
  const fullscreenOnRef = useRef(windowFullscreen.on);
  fullscreenOnRef.current = windowFullscreen.on;
  const fullscreenToggleRef = useRef(windowFullscreen.toggle);
  fullscreenToggleRef.current = windowFullscreen.toggle;
  useEffect(() => {
    if (!inWindow) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !fullscreenOnRef.current) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      fullscreenToggleRef.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [inWindow]);

  usePhysicalRemoteKeyboard({
    enabled: !minimized && phase === 'live' && openPanel === null,
    modifiers,
    modifierMapMode,
    remotePlatform: sources?.platform ?? '',
    onClearModifiers: consumeModifiers,
    onSendInput: sendInput,
  });

  /** 流要多大：按画面在手机上实际占的物理像素算，不超过所选画质 */
  const planStreamSize = useCallback(
    (
      quality: RemoteScreenQualityOptions,
      source: { width: number; height: number },
      view: Pick<StageTransform, 'scaleMode' | 'zoom'>
    ): StreamSizeBudget => {
      const ceiling = { maxWidth: quality.maxWidth, maxHeight: quality.maxHeight };
      const stage = stageRef.current?.getBoundingClientRect();
      if (!autoViewportRef.current || !stage?.width || !stage.height) {
        return orientCeilingForSource(ceiling, source);
      }
      return computeAdaptiveStreamSize({
        viewportWidth: stage.width,
        viewportHeight: stage.height,
        dpr: window.devicePixelRatio || 1,
        scaleMode: view.scaleMode,
        zoom: view.zoom,
        ceiling,
        sourceWidth: source.width,
        sourceHeight: source.height,
      });
    },
    []
  );

  const showRipple = useCallback((fx: number, fy: number, kind: 'tap' | 'rightClick') => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    setTapFeedback({ id: Date.now(), fx, fy, kind });
    feedbackTimerRef.current = setTimeout(() => setTapFeedback(null), 500);
  }, []);

  const teardownAudioPeer = useCallback(
    (notifyHost: boolean) => {
      const apc = audioPcRef.current;
      audioPcRef.current = null;
      pendingAudioIceRef.current = [];
      audioOfferRequestedForRef.current = null;
      if (apc) {
        apc.ontrack = null;
        apc.onicecandidate = null;
        apc.oniceconnectionstatechange = null;
        apc.onconnectionstatechange = null;
        try {
          apc.close();
        } catch {}
      }
      if (audioRef.current && !pcRef.current) {
        audioRef.current.srcObject = null;
      }
      const sid = sessionIdRef.current;
      if (notifyHost && sid && api) {
        void api.signal({ kind: 'audio-stop', sessionId: sid }).catch(() => undefined);
      }
    },
    [api]
  );

  const teardownPeer = useCallback(
    (notifyHost: boolean, reason?: string) => {
      if (connectTimerRef.current) {
        clearTimeout(connectTimerRef.current);
        connectTimerRef.current = null;
      }
      const pc = pcRef.current;
      pcRef.current = null;
      setVideoRoute(null);
      pendingRemoteIceRef.current = [];
      if (pc) {
        pc.ontrack = null;
        pc.onicecandidate = null;
        pc.oniceconnectionstatechange = null;
        pc.onconnectionstatechange = null;
        try {
          pc.close();
        } catch {}
      }
      teardownAudioPeer(false);
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
      if (audioRef.current) {
        audioRef.current.srcObject = null;
      }
      if (nativeResumeTimerRef.current) {
        clearTimeout(nativeResumeTimerRef.current);
        nativeResumeTimerRef.current = null;
      }
      if (nativeClientRef.current) {
        nativeClientRef.current.close();
        nativeClientRef.current = null;
      }
      nativeFirstFrameSentRef.current = false;
      screenPipRef.current?.setLive(null);
      setMode((prev) => {
        if (prev === 'webrtc' || prev === 'native') {
          freezeWatchRef.current.setMode('jpeg', Date.now());
          return 'jpeg';
        }
        return prev;
      });
      if (notifyHost) videoRetryRef.current.ended(Date.now());
      const sid = sessionIdRef.current;
      if (notifyHost && sid && api) {
        void api
          .signal({ kind: 'downgrade', sessionId: sid, reason: reason ?? 'client-downgrade' })
          .catch(() => undefined);
      }
    },
    [api, teardownAudioPeer]
  );

  const stopFollowing = useCallback(() => {
    if (followRafRef.current !== null) cancelAnimationFrame(followRafRef.current);
    followRafRef.current = null;
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 换触控方式、收成小窗、退出时停下
  useEffect(
    () => () => {
      stopFollowing();
      dragSender.cancel();
      cursorDot.reset();
    },
    [cursorDot, dragSender, minimized, stopFollowing, trackpadMode]
  );

  /** 按着的手指、没发完的滚动都作废，不能带到回来之后或下一个会话里 */
  const moveCursorRef = useRef<(point: CursorPoint) => void>(() => {});
  const dropGestures = useCallback(() => {
    const press = pointerDownRef.current;
    if (press?.timer) clearTimeout(press.timer);
    if (press?.holdTimer) clearTimeout(press.holdTimer);
    if (press?.cursorBefore) moveCursorRef.current(press.cursorBefore);
    moveSender.cancel();
    dragSender.cancel();
    pointerDownRef.current = null;
    lastTapRef.current = null;
    for (const id of activePointersRef.current.keys()) staleFingersRef.current.add(id);
    activePointersRef.current.clear();
    twoFingerRef.current = null;
    pairRef.current = null;
    setScrollGestureEpoch((epoch) => epoch + 1);
    scrollSender.cancel();
    if (inertiaRafRef.current !== null) cancelAnimationFrame(inertiaRafRef.current);
    inertiaRafRef.current = null;
    stopFollowing();
    cursorDot.reset();
    touchGestureRef.current.cancel();
    setLongPressDragReady(false);
  }, [cursorDot, dragSender, moveSender, scrollSender.cancel, stopFollowing]);

  /** 这一路采集到此为止；下一路的画面从 1 重新编号 */
  const dropPicture = useCallback(() => {
    teardownPeer(false);
    videoRetryRef.current.reset();
    if (ackFallbackTimerRef.current) clearTimeout(ackFallbackTimerRef.current);
    ackFallbackTimerRef.current = null;
    decodingRef.current = false;
    pendingFrameRef.current = null;
    lastAckedSeqRef.current = 0;
    setLatestSeq(0);
    secureDesktopActiveRef.current = false;
    setSecureDesktopActive(false);
    secureDesktopFrameReadyRef.current = false;
    setSecureDesktopFrameReady(false);
    dropGestures();
  }, [dropGestures, teardownPeer]);

  /** 放下当前会话，返回它的 id；之后到的旧回调、旧画面都对不上号 */
  const dropSession = useCallback((): string | null => {
    dragSender.cancel();
    const sid = sessionIdRef.current;
    sessionIdRef.current = null;
    dropPicture();
    return sid;
  }, [dragSender, dropPicture]);

  const markVideoPlaying = useCallback(() => {
    const sid = sessionIdRef.current;
    if (!pcRef.current || !sid) return;
    if (videoRetryRef.current.playing(Date.now())) {
      void api?.signal({ kind: 'video-playing', sessionId: sid }).catch(() => undefined);
    }
    if (connectTimerRef.current) {
      clearTimeout(connectTimerRef.current);
      connectTimerRef.current = null;
    }
    const video = videoRef.current;
    if (video && video.videoWidth > 0 && video.videoHeight > 0) {
      setVideoSize({ width: video.videoWidth, height: video.videoHeight });
    }
    screenPipRef.current?.setLive((video?.srcObject as MediaStream | null) ?? null);
    freezeWatchRef.current.setMode('webrtc', Date.now());
    setFreezeStatus('healthy');
    setMode('webrtc');
    setPhase('live');
  }, [api]);

  const rememberVideoSize = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.videoWidth <= 0 || video.videoHeight <= 0) return;
    setVideoSize({ width: video.videoWidth, height: video.videoHeight });
  }, []);

  const armConnectTimer = useCallback(() => {
    if (connectTimerRef.current) clearTimeout(connectTimerRef.current);
    connectTimerRef.current = setTimeout(() => {
      connectTimerRef.current = null;
      const sid = sessionIdRef.current;
      if (nativeClientRef.current) {
        // 原生通道连上却没出首帧：直接换回老 WebRTC 视频轨，别让用户对着黑屏等
        nativeBlockedRef.current = true;
        nativeClientRef.current.close();
        nativeClientRef.current = null;
        if (sid) {
          armConnectTimer();
          sendLegacyWebRtcOfferRequestRef.current(sid);
        }
        return;
      }
      // 电脑靠这几个词记下卡在哪，格式见 remoteScreenVideoLog.ts
      const pc = pcRef.current;
      const seen = pc ? `ice-${pc.iceConnectionState}` : 'no-offer';
      const blocked = pc && playBlockedRef.current ? ' play-blocked' : '';
      teardownPeer(true, `connect-timeout ${seen}${blocked}`);
    }, WEBRTC_CONNECT_MS);
  }, [teardownPeer]);

  /** 改流的尺寸、帧率或画质都走这里：带上中继上限，没送到就让它稍后重发 */
  const updateStream = useCallback(
    async (sid: string, opts: RemoteScreenQualityOptions) => {
      const relay = relayLimitRef.current;
      try {
        return (await api?.updateOptions?.(sid, relay.attach(opts))) ?? null;
      } catch {
        relayLimitRef.current.unsent();
        return null;
      }
    },
    [api]
  );

  const sendLegacyWebRtcOfferRequest = useCallback(
    (sessionId: string) => {
      if (!api) return;
      const wanted = lowLatencyRef.current;
      const wantAudio = remoteAudioRef.current;
      videoLowLatencyRef.current = wanted;
      videoAudioRef.current = wantAudio;
      void api
        .signal({
          kind: 'request-offer',
          sessionId,
          iceServers: DEFAULT_ICE_SERVERS,
          ...(wanted ? { lowLatency: true } : {}),
          ...(wantAudio ? { audio: true } : {}),
        })
        .catch(() => undefined);
    },
    [api]
  );

  const requestWebRtcUpgrade = useCallback(
    (sessionId: string) => {
      if (!api) return;
      if (typeof RTCPeerConnection === 'undefined') {
        void api
          .signal({ kind: 'downgrade', sessionId, reason: 'no-webrtc' })
          .catch(() => undefined);
        return;
      }
      videoRetryRef.current.started(Date.now());
      armConnectTimer();
      // 这一路是按什么要求建的；原生只出画面，所以音频请求必须落到下面那条 WebRTC 轨
      const wanted = lowLatencyRef.current;
      const wantAudio = remoteAudioRef.current;
      videoLowLatencyRef.current = wanted;
      videoAudioRef.current = wantAudio;
      // 支持 WebCodecs 且当前是整屏源时，优先尝试原生硬编 DataChannel（HEVC / H.264 / 4:4:4 + 混合无损脏块）；
      // 宿主无原生二进制或协商失败时回落到标准 WebRTC 视频轨
      const isWindowSource = activeSourceIdRef.current?.startsWith('window:') === true;
      if (
        prefersNativeVideoRoute({
          hasVideoDecoder: typeof VideoDecoder !== 'undefined',
          windowSource: isWindowSource,
          wantAudio,
          nativeBlocked: nativeBlockedRef.current,
        })
      ) {
        void probeNativeWebCodecsSupport().then((probe) => {
          if (sessionIdRef.current !== sessionId) return;
          if (!probe.supported || nativeBlockedRef.current) {
            sendLegacyWebRtcOfferRequest(sessionId);
            return;
          }
          void api
            .signal({
              kind: 'request-native-offer',
              sessionId,
              codecs: probe.codecs,
              hybridTiles: true,
              iceServers: DEFAULT_ICE_SERVERS,
            })
            .catch(() => sendLegacyWebRtcOfferRequest(sessionId));
        });
        return;
      }
      sendLegacyWebRtcOfferRequest(sessionId);
    },
    [api, armConnectTimer, sendLegacyWebRtcOfferRequest]
  );

  const applyHostLock = useCallback(
    (locked: boolean, setup?: RemoteScreenLockSetup) => {
      setLockSetup(locked ? setup : undefined);
      const next: HostLockState = locked
        ? hostLockStateRef.current === 'locked-preview'
          ? 'locked-preview'
          : 'locked'
        : 'unlocked';
      if (hostLockStateRef.current === next) return;
      hostLockStateRef.current = next;
      setHostLockState(next);
      freezeWatchRef.current.reset(Date.now(), 'jpeg');
      setFreezeStatus('healthy');
      setFreezeNotify(false);
      const sid = sessionIdRef.current;
      if (locked) {
        clearLockInput();
        dropPicture();
        // 电脑都锁了，手机上也不留锁屏前的桌面
        setFrameSrc(null);
        setOpenPanel(null);
      } else {
        clearLockInput();
        if (sid) requestWebRtcUpgrade(sid);
      }
    },
    [clearLockInput, dropPicture, requestWebRtcUpgrade]
  );

  const applyLockPreview = useCallback(
    (active: boolean) => {
      const current = hostLockStateRef.current;
      if (active) {
        if (current === 'locked-preview') return;
        hostLockStateRef.current = 'locked-preview';
        setHostLockState('locked-preview');
        freezeWatchRef.current.reset(Date.now(), 'jpeg');
        setFreezeStatus('healthy');
        setFreezeNotify(false);
        dropPicture();
        setFrameSrc(null);
        setOpenPanel(null);
        return;
      }
      if (current !== 'locked-preview') return;
      hostLockStateRef.current = 'locked';
      setHostLockState('locked');
      clearLockInput();
      freezeWatchRef.current.reset(Date.now(), 'jpeg');
      setFreezeStatus('healthy');
      setFreezeNotify(false);
      dropPicture();
      setFrameSrc(null);
      setOpenPanel(null);
    },
    [clearLockInput, dropPicture]
  );

  // 同步隐私防窥黑屏与断开自动锁屏策略到宿主
  useEffect(() => {
    const sid = sessionIdRef.current;
    if (phase !== 'live' || !sid || !api) return;
    void api
      .signal({ kind: 'privacy-mode', sessionId: sid, enabled: privacyScreen })
      .catch(() => undefined);
  }, [api, phase, privacyScreen]);

  useEffect(() => {
    const sid = sessionIdRef.current;
    if (phase !== 'live' || !sid || !api) return;
    void api
      .signal({ kind: 'auto-lock-on-disconnect', sessionId: sid, enabled: autoLockDisconnect })
      .catch(() => undefined);
  }, [api, autoLockDisconnect, phase]);

  // 开启「按链路自动画质」时，根据当前直连 / 中继变化自动调整分辨率与帧率
  useEffect(() => {
    if (!autoLinkQuality || phase !== 'live') {
      lastAutoLinkTierRef.current = null;
      return;
    }
    const effectiveRoute =
      mode === 'webrtc' ? videoRoute : remoteLink?.state === 'online' ? remoteLink.transport : null;
    const tier = classifyLinkTier(videoLinkPath, effectiveRoute);
    if (!tier || tier === lastAutoLinkTierRef.current) return;
    lastAutoLinkTierRef.current = tier;
    const next = pickLinkQualityPreset(tier);
    setQualityOpts(next);
    const sid = sessionIdRef.current;
    if (sid) void updateStream(sid, next);
  }, [autoLinkQuality, mode, phase, remoteLink, updateStream, videoLinkPath, videoRoute]);

  // 直连也分局域网和公网：只有采到候选地址才分得出来，否则公网直连会被当成局域网顶到 4K
  useEffect(() => {
    if (!autoLinkQuality || phase !== 'live') {
      setVideoLinkPath(null);
      return;
    }
    let stopped = false;
    const sample = async () => {
      const pc = modeRef.current === 'webrtc' ? pcRef.current : null;
      if (!pc) {
        setVideoLinkPath(null);
        return;
      }
      const snapshot = await readPeerSnapshot(pc).catch(() => null);
      if (stopped || pcRef.current !== pc) return;
      const next = snapshot?.path ?? null;
      setVideoLinkPath((prev) => (sameLinkPath(prev, next) ? prev : next));
    };
    void sample();
    const timer = setInterval(() => void sample(), AUTO_LINK_SAMPLE_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [autoLinkQuality, phase]);

  // 显式同步独立 <audio> 的 DOM muted/volume 属性（避免 React muted prop 不同步或 autoplay 拦截后永久静音）
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.muted = !remoteAudio;
    audio.volume = 1;
    if (remoteAudio && audio.srcObject) {
      void audio.play().catch(() => undefined);
    }
  }, [remoteAudio]);

  // 延迟或声音要求在建视频时就定下，改了要换一路；还在连的等播出来再换，中途再要一次会收到两份。
  // native 模式下声音由下方独立并行通道负责，不再切回 WebRTC
  useEffect(() => {
    const sid = sessionIdRef.current;
    if (
      !sid ||
      !shouldRebuildVideoRoute({
        mode,
        linkDown,
        builtAudio: videoAudioRef.current,
        remoteAudio,
        builtLowLatency: videoLowLatencyRef.current,
        lowLatency,
      })
    ) {
      return;
    }
    teardownPeer(true, videoAudioRef.current !== remoteAudio ? 'audio-changed' : 'latency-changed');
    requestWebRtcUpgrade(sid);
  }, [linkDown, lowLatency, mode, remoteAudio, requestWebRtcUpgrade, teardownPeer]);

  // Native 60–90fps 画面下并行建立独立 Opus 音频通道，开关声音完全不中断视频流
  useEffect(() => {
    const sid = sessionIdRef.current;
    const wantParallelAudio =
      phase === 'live' &&
      mode === 'native' &&
      remoteAudio &&
      !hostLocked &&
      !linkDown &&
      Boolean(sid);
    if (!wantParallelAudio) {
      if (audioPcRef.current || audioOfferRequestedForRef.current) {
        teardownAudioPeer(true);
      }
      return;
    }
    if (!api || !sid || typeof RTCPeerConnection === 'undefined') return;
    if (audioPcRef.current || audioOfferRequestedForRef.current === sid) return;
    audioOfferRequestedForRef.current = sid;
    void api
      .signal({
        kind: 'request-audio-offer',
        sessionId: sid,
        iceServers: DEFAULT_ICE_SERVERS,
      })
      .catch(() => {
        if (audioOfferRequestedForRef.current === sid) {
          audioOfferRequestedForRef.current = null;
        }
      });
  }, [api, hostLocked, linkDown, mode, phase, remoteAudio, teardownAudioPeer]);

  // 同步宿主剪贴板推送开关，并在窗口获焦时把本机新复制的文本/图片静默同步到远程电脑
  useEffect(() => {
    const sid = sessionIdRef.current;
    if (phase !== 'live' || !sid || !api) return;
    void api
      .signal({ kind: 'clipboard-sync-toggle', sessionId: sid, enabled: autoClipboard })
      .catch(() => undefined);
  }, [api, autoClipboard, phase]);

  useEffect(() => {
    if (phase !== 'live' || !autoClipboard || !api) return;
    const syncLocalToHost = async () => {
      const sid = sessionIdRef.current;
      if (!sid || hostLockStateRef.current !== 'unlocked') return;
      const local = await readLocalClipboardContent();
      if (!local || !clipboardGate.shouldPush(local.fingerprint)) return;
      clipboardGate.notePushed(local.fingerprint);
      if (local.imagePngBase64) {
        void api
          .input(sid, {
            kind: 'clipboardImage',
            imagePngBase64: local.imagePngBase64,
            paste: false,
          })
          .catch(() => undefined);
      } else if (local.text) {
        void api
          .input(sid, { kind: 'clipboardPaste', text: local.text, paste: false })
          .catch(() => undefined);
      }
    };
    const onFocus = () => {
      void syncLocalToHost();
    };
    window.addEventListener('focus', onFocus);
    const nativeClipboard = hasNativeClipboardRead();
    const onVisibility = () => {
      if (!document.hidden) void syncLocalToHost();
    };
    if (nativeClipboard) {
      document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('enso:foreground', onFocus);
    }
    return () => {
      window.removeEventListener('focus', onFocus);
      if (nativeClipboard) {
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('enso:foreground', onFocus);
      }
    };
  }, [api, autoClipboard, phase, clipboardGate.notePushed, clipboardGate.shouldPush]);

  const isWatching = useCallback(
    () => !document.hidden || isVideoInSystemPip(pipVideoRef.current),
    []
  );

  const retryVideoIfDue = useCallback(() => {
    const sid = sessionIdRef.current;
    if (
      !sid ||
      !isWatching() ||
      linkDownRef.current ||
      hostLockStateRef.current !== 'unlocked' ||
      secureDesktopActiveRef.current
    )
      return;
    // 还在等 offer：这次尝试没碰过旧网络，再要一次反而会收到两份
    if (connectTimerRef.current && !pcRef.current && !nativeClientRef.current) return;
    if (!videoRetryRef.current.due(Date.now())) return;
    if (pcRef.current || nativeClientRef.current) teardownPeer(true, 'network-changed');
    requestWebRtcUpgrade(sid);
  }, [isWatching, requestWebRtcUpgrade, teardownPeer]);

  const retryVideoSoon = useCallback(() => {
    videoRetryRef.current.trigger(Date.now());
    retryVideoIfDue();
  }, [retryVideoIfDue]);

  const ackFrame = useCallback(
    (sessionId: string, seq: number) => {
      if (seq <= lastAckedSeqRef.current) return;
      lastAckedSeqRef.current = seq;
      api?.ack(sessionId, seq);
    },
    [api]
  );

  const applyFrame = useCallback(
    (frame: RemoteScreenFrame) => {
      // 断线后才轮到的旧帧会把界面拉回「已连接」，盖掉重连页
      if (frame.sessionId !== sessionIdRef.current) return;
      decodingRef.current = true;
      jpegReceivedRef.current = {
        frames: jpegReceivedRef.current.frames + 1,
        size: { width: frame.width, height: frame.height },
        sourceId: frame.sourceId,
      };
      setFrameSize({ width: frame.width, height: frame.height });
      setLatestSeq(frame.seq);
      setFrameSrc(`data:${frame.mimeType};base64,${frame.data}`);
      if (secureDesktopActiveRef.current && !secureDesktopFrameReadyRef.current) {
        secureDesktopFrameReadyRef.current = true;
        setSecureDesktopFrameReady(true);
      }
      setPhase('live');
      setMode((prev) => (prev === 'idle' ? 'jpeg' : prev));
      if (ackFallbackTimerRef.current) clearTimeout(ackFallbackTimerRef.current);
      ackFallbackTimerRef.current = setTimeout(() => {
        decodingRef.current = false;
        ackFrame(frame.sessionId, frame.seq);
        freezeWatchRef.current.onJpegDrawn(frame.seq, Date.now());
        setFreezeStatus('healthy');
        const queued = pendingFrameRef.current;
        if (queued) {
          pendingFrameRef.current = null;
          applyFrame(queued);
        }
      }, 220);
    },
    [ackFrame]
  );

  const handleImageLoaded = useCallback(() => {
    if (ackFallbackTimerRef.current) {
      clearTimeout(ackFallbackTimerRef.current);
      ackFallbackTimerRef.current = null;
    }
    decodingRef.current = false;
    screenPipRef.current?.drawFrame();
    const sid = sessionIdRef.current;
    if (sid && latestSeq > 0) {
      ackFrame(sid, latestSeq);
      freezeWatchRef.current.onJpegDrawn(latestSeq, Date.now());
      setFreezeStatus('healthy');
    }
    const queued = pendingFrameRef.current;
    if (queued) {
      pendingFrameRef.current = null;
      applyFrame(queued);
    }
  }, [ackFrame, applyFrame, latestSeq]);

  const handleWebRtcOffer = useCallback(
    async (sessionId: string, sdp: string) => {
      if (!api || typeof RTCPeerConnection === 'undefined') return;
      if (sessionIdRef.current !== sessionId) return;
      teardownPeer(false);
      armConnectTimer();
      const offered = offerHasH264(sdp);
      if (offered !== null) setH264Offered((prev) => offered || prev === true);
      videoRetryRef.current.started(Date.now());
      let created: RTCPeerConnection | null = null;
      try {
        const pc = new RTCPeerConnection({ iceServers: DEFAULT_ICE_SERVERS });
        created = pc;
        pcRef.current = pc;
        playBlockedRef.current = false;

        const remoteVideoStream = typeof MediaStream !== 'undefined' ? new MediaStream() : null;
        const remoteAudioStream = typeof MediaStream !== 'undefined' ? new MediaStream() : null;

        pc.ontrack = (ev) => {
          if (pcRef.current !== pc || !mountedRef.current) return;
          if (ev.track?.kind === 'audio') {
            const audio = audioRef.current;
            if (!audio) return;
            if (remoteAudioStream && typeof remoteAudioStream.addTrack === 'function') {
              if (!remoteAudioStream.getTracks().includes(ev.track)) {
                remoteAudioStream.addTrack(ev.track);
              }
              if (audio.srcObject !== remoteAudioStream) {
                audio.srcObject = remoteAudioStream;
              }
            } else if (ev.streams[0]) {
              audio.srcObject = ev.streams[0];
            }
            audio.muted = !remoteAudioRef.current;
            audio.volume = 1;
            if (remoteAudioRef.current) {
              void audio.play().catch(() => undefined);
            }
            return;
          }

          const video = videoRef.current;
          if (!video) return;
          if (remoteVideoStream && typeof remoteVideoStream.addTrack === 'function') {
            if (!remoteVideoStream.getTracks().includes(ev.track)) {
              remoteVideoStream.addTrack(ev.track);
            }
            if (video.srcObject !== remoteVideoStream) {
              video.srcObject = remoteVideoStream;
            }
          } else {
            const incoming = ev.streams[0];
            if (incoming) {
              video.srcObject = incoming;
            }
          }
          // <video> 始终静音只播画面，永不被有声 autoplay 策略拦截黑屏
          video.muted = true;
          void video.play().catch((error?: { name?: string }) => {
            if (pcRef.current === pc) playBlockedRef.current = error?.name === 'NotAllowedError';
          });
        };

        pc.onicecandidate = (ev) => {
          if (pcRef.current !== pc || !ev.candidate) return;
          void api
            .signal({
              kind: 'ice',
              sessionId,
              candidate: ev.candidate.candidate,
              sdpMid: ev.candidate.sdpMid ?? null,
              sdpMLineIndex: ev.candidate.sdpMLineIndex ?? null,
            })
            .catch(() => undefined);
        };

        const checkState = () => {
          if (pcRef.current !== pc) return;
          const ice = pc.iceConnectionState;
          const conn = pc.connectionState;
          if (ice === 'failed' || conn === 'failed' || ice === 'closed' || conn === 'closed') {
            teardownPeer(true, 'ice-failed');
          } else if (ice === 'disconnected' || conn === 'disconnected') {
            teardownPeer(true, 'ice-disconnected');
          }
        };
        pc.oniceconnectionstatechange = checkState;
        pc.onconnectionstatechange = checkState;

        // 发送端若因硬编把 AV1 放最前，无 AV1 硬解的观看端把它压到末尾，首轮直接协商 H.265 / H.264
        let effectiveOffer = sdp;
        if (offerHasAv1(sdp) && !(await probeAv1HardwareDecode())) {
          if (pcRef.current !== pc) return;
          effectiveOffer = demoteCodecInSdp(sdp, 'AV1');
        }
        await pc.setRemoteDescription({ type: 'offer', sdp: effectiveOffer });
        if (pcRef.current !== pc) return;
        for (const candidate of pendingRemoteIceRef.current) {
          await pc.addIceCandidate(candidate).catch(() => undefined);
        }
        pendingRemoteIceRef.current = [];

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (pcRef.current !== pc || !answer.sdp) return;
        await api.signal({ kind: 'answer', sessionId, sdp: answer.sdp });
      } catch {
        // 已被新连接换下的那条出错，不能连累新的
        if (pcRef.current === created) teardownPeer(true, 'answer-failed');
      }
    },
    [api, armConnectTimer, teardownPeer]
  );

  const handleNativeOffer = useCallback(
    async (sessionId: string, sdp: string) => {
      if (!api || typeof RTCPeerConnection === 'undefined' || sessionIdRef.current !== sessionId) {
        return;
      }
      teardownPeer(false);
      armConnectTimer();
      nativeFirstFrameSentRef.current = false;
      const client = createNativeScreenClient(() => nativeCanvasRef.current, {
        onSendAnswer: async (sid, answerSdp) => {
          await api.signal({ kind: 'native-answer', sessionId: sid, sdp: answerSdp });
        },
        onSendIce: (sid, candidate, sdpMid, sdpMLineIndex) => {
          void api
            .signal({ kind: 'native-ice', sessionId: sid, candidate, sdpMid, sdpMLineIndex })
            .catch(() => undefined);
        },
        onFrameRendered: ({ width, height, decodedFrames }) => {
          if (sessionIdRef.current !== sessionId || !mountedRef.current) return;
          if (secureDesktopActiveRef.current) return;
          if (nativeResumeTimerRef.current) {
            clearTimeout(nativeResumeTimerRef.current);
            nativeResumeTimerRef.current = null;
          }
          if (!nativeFirstFrameSentRef.current) {
            nativeFirstFrameSentRef.current = true;
            if (connectTimerRef.current) {
              clearTimeout(connectTimerRef.current);
              connectTimerRef.current = null;
            }
            if (videoRetryRef.current.playing(Date.now())) {
              void api.signal({ kind: 'video-playing', sessionId }).catch(() => undefined);
            }
            freezeWatchRef.current.setMode('webrtc', Date.now());
            setFreezeStatus('healthy');
            setMode('native');
            setPhase('live');
          }
          setVideoSize((prev) =>
            prev && prev.width === width && prev.height === height ? prev : { width, height }
          );
          freezeWatchRef.current.onVideoFrameObserved(decodedFrames, Date.now());
        },
        onFallback: (reason) => {
          if (sessionIdRef.current !== sessionId) return;
          if (reason === 'native-webgl-context-loop') {
            nativeBlockedRef.current = true;
          }
          // 已经成功出过原生帧后才断线（如 iOS 切后台、网络切换）不是编解码不兼容，不能永久拉黑 Native
          if (nativeFirstFrameSentRef.current) {
            teardownPeer(true, reason);
            if (
              isWatching() &&
              !linkDownRef.current &&
              hostLockStateRef.current === 'unlocked' &&
              !secureDesktopActiveRef.current
            ) {
              retryVideoSoon();
            }
            return;
          }
          nativeBlockedRef.current = true;
          teardownPeer(false);
          if (
            isWatching() &&
            !linkDownRef.current &&
            hostLockStateRef.current === 'unlocked' &&
            !secureDesktopActiveRef.current
          ) {
            sendLegacyWebRtcOfferRequest(sessionId);
          }
        },
      });
      nativeClientRef.current = client;
      await client.acceptOffer(sessionId, sdp, DEFAULT_ICE_SERVERS);
    },
    [api, armConnectTimer, isWatching, retryVideoSoon, sendLegacyWebRtcOfferRequest, teardownPeer]
  );

  const handleAudioOffer = useCallback(
    async (sessionId: string, sdp: string) => {
      if (
        !api ||
        typeof RTCPeerConnection === 'undefined' ||
        sessionIdRef.current !== sessionId ||
        !remoteAudioRef.current
      ) {
        return;
      }
      teardownAudioPeer(false);
      audioOfferRequestedForRef.current = sessionId;
      let created: RTCPeerConnection | null = null;
      try {
        const apc = new RTCPeerConnection({ iceServers: DEFAULT_ICE_SERVERS });
        created = apc;
        audioPcRef.current = apc;
        const remoteAudioStream = typeof MediaStream !== 'undefined' ? new MediaStream() : null;

        apc.ontrack = (ev) => {
          if (audioPcRef.current !== apc || !mountedRef.current) return;
          const audio = audioRef.current;
          if (!audio) return;
          if (remoteAudioStream && typeof remoteAudioStream.addTrack === 'function') {
            if (!remoteAudioStream.getTracks().includes(ev.track)) {
              remoteAudioStream.addTrack(ev.track);
            }
            if (audio.srcObject !== remoteAudioStream) {
              audio.srcObject = remoteAudioStream;
            }
          } else if (ev.streams[0]) {
            audio.srcObject = ev.streams[0];
          }
          audio.muted = !remoteAudioRef.current;
          audio.volume = 1;
          if (remoteAudioRef.current) {
            void audio.play().catch(() => undefined);
          }
        };

        apc.onicecandidate = (ev) => {
          if (audioPcRef.current !== apc || !ev.candidate) return;
          void api
            .signal({
              kind: 'audio-ice',
              sessionId,
              candidate: ev.candidate.candidate,
              sdpMid: ev.candidate.sdpMid ?? null,
              sdpMLineIndex: ev.candidate.sdpMLineIndex ?? null,
            })
            .catch(() => undefined);
        };

        const checkAudioState = () => {
          if (audioPcRef.current !== apc) return;
          const ice = apc.iceConnectionState;
          const conn = apc.connectionState;
          if (ice === 'failed' || conn === 'failed' || ice === 'closed' || conn === 'closed') {
            teardownAudioPeer(false);
          }
        };
        apc.oniceconnectionstatechange = checkAudioState;
        apc.onconnectionstatechange = checkAudioState;

        await apc.setRemoteDescription({ type: 'offer', sdp });
        if (audioPcRef.current !== apc) return;
        for (const candidate of pendingAudioIceRef.current) {
          await apc.addIceCandidate(candidate).catch(() => undefined);
        }
        pendingAudioIceRef.current = [];

        const answer = await apc.createAnswer();
        await apc.setLocalDescription(answer);
        if (audioPcRef.current !== apc || !answer.sdp) return;
        await api.signal({ kind: 'audio-answer', sessionId, sdp: answer.sdp });
      } catch {
        if (audioPcRef.current === created) teardownAudioPeer(false);
      }
    },
    [api, teardownAudioPeer]
  );

  const handleNativeOfferRef = useRef(handleNativeOffer);
  handleNativeOfferRef.current = handleNativeOffer;
  const handleAudioOfferRef = useRef(handleAudioOffer);
  handleAudioOfferRef.current = handleAudioOffer;
  const teardownAudioPeerRef = useRef(teardownAudioPeer);
  teardownAudioPeerRef.current = teardownAudioPeer;
  const sendLegacyWebRtcOfferRequestRef = useRef(sendLegacyWebRtcOfferRequest);
  sendLegacyWebRtcOfferRequestRef.current = sendLegacyWebRtcOfferRequest;

  const refreshSources = useCallback(async () => {
    if (!api) return { ok: false as const, unsupported: true };
    try {
      const list = await api.listSources();
      if (mountedRef.current) {
        setSources(list);
        if (list.virtualDisplaySourceId !== undefined) {
          setVirtualDisplaySourceId(list.virtualDisplaySourceId);
        }
      }
      if (list.supported === false) {
        return { ok: false as const, unsupported: true };
      }
      return { ok: true as const, list };
    } catch (err) {
      return { ok: false as const, unsupported: isMissingHandlerError(err), error: err };
    }
  }, [api]);

  const handleStopped = useCallback(
    (ev: StoppedEvent) => {
      dropSession();
      setMode('idle');
      setFreezeStatus('healthy');
      if (ev.reason === 'disabled') {
        setPhase('disabled');
      } else if (ev.reason === 'resume-failed' && ev.detail === 'permission-denied') {
        setPhase('permission-denied');
      } else if (RECONNECTABLE_STOPS.has(ev.reason)) {
        setPhase('connecting');
        setErrorMessage(null);
        setReconnectPlan({ attempt: 0 });
      } else {
        setPhase('stopped');
        setErrorMessage(
          ev.reason === 'host-disconnected'
            ? t('Disconnected by the remote computer.')
            : ev.reason === 'resume-failed'
              ? resumeFailureText(t, ev.detail)
              : (ev.detail ?? t('Remote screen session ended.'))
        );
      }
    },
    [dropSession, t]
  );

  const openSession = useCallback(
    async (superseded: () => boolean, requestedSourceId?: string): Promise<ConnectOutcome> => {
      if (superseded()) return 'superseded';
      if (!api) {
        setPhase('error');
        setErrorMessage(t('Remote screen streaming is unavailable on this host.'));
        return 'refused';
      }
      setH264Offered(null);

      const prevVirtualId = virtualDisplaySourceIdRef.current;

      const listed = await refreshSources();
      if (superseded()) return 'superseded';
      if (!listed.ok) {
        setPhase('error');
        setErrorMessage(
          listed.unsupported
            ? t('Remote screen control is only available on the desktop app.')
            : connectFailureText(t, isLinkFailure(listed.error) ? 'offline' : undefined)
        );
        return listed.unsupported ? 'refused' : 'failed';
      }
      const list = listed.list;
      if (!list.enabled) {
        setPhase('disabled');
        return 'refused';
      }
      // 主机挂起宽限期内虚拟屏还在的话直接续上；只有主机真撤掉了才把它从候选里剔除
      const hostVirtualId = list.virtualDisplaySourceId ?? null;
      const goneSourceId = prevVirtualId && hostVirtualId !== prevVirtualId ? prevVirtualId : null;
      if (goneSourceId && prevDisplayIdRef.current === goneSourceId) {
        prevDisplayIdRef.current = null;
      }
      const wantedSourceIds = [
        requestedSourceId,
        refitNativeCropRef.current && refitOnReconnectRef.current
          ? (prevDisplayIdRef.current ?? 'primary')
          : activeSourceIdRef.current,
        readScreenPref('display'),
      ].filter((id) => id && id !== goneSourceId);
      // 旧版电脑在 Windows、Linux 上也会报缺权限，那里没有这项权限可开
      const denyCapture = () => {
        if (list.platform === 'darwin') {
          setPhase('permission-denied');
          return;
        }
        setPhase('error');
        setErrorMessage(t('Remote screen streaming is unavailable on this host.'));
      };
      if (!list.permissionGranted) {
        denyCapture();
        return 'refused';
      }

      try {
        const q = qualityOptsRef.current;
        const auto = autoViewportRef.current;
        const available = [...list.displays, ...list.windows];
        const wanted = wantedSourceIds
          .map((id) => available.find((item) => item.id === id))
          .find((item) => item !== undefined);
        const primary = list.displays.find((item) => item.primary) ?? list.displays[0];
        let source = wanted ?? primary;
        // 适配窗口或直连回仍在宽限期的虚拟屏时保留 fit，否则回到用户选的缩放方式
        const scaleMode =
          (refitOnReconnectRef.current && source?.id === refitOnReconnectRef.current) ||
          (hostVirtualId !== null && source?.id === hostVirtualId)
            ? 'fit'
            : loadStoredScaleMode();
        if (transformRef.current.scaleMode !== scaleMode) {
          transformRef.current = { scaleMode, zoom: 1, panX: 0, panY: 0 };
          setTransform(transformRef.current);
        }
        const sizeOf = (item: RemoteScreenSource | undefined) =>
          item ?? { width: q.maxWidth, height: q.maxHeight };
        let initialBudget = planStreamSize(q, sizeOf(source), transformRef.current);
        const open = (sourceId: string) =>
          api.start(
            relayLimitRef.current.attach({
              sourceId,
              maxWidth: initialBudget.maxWidth,
              maxHeight: initialBudget.maxHeight,
              fps: q.fps,
              quality: q.quality,
              preferWebRtc: true,
            })
          );

        let res = await open(wanted?.id ?? 'primary');
        // 还在列表里却打不开：别每次进来都卡在它上面
        const unusable = !res.ok && (res.code === 'source-not-found' || res.code === 'error');
        if (wanted && unusable && !superseded()) {
          source = primary;
          initialBudget = planStreamSize(q, sizeOf(source), transformRef.current);
          res = await open('primary');
        }
        if (superseded()) {
          if (res.ok) void api.stop(res.sessionId).catch(() => undefined);
          return 'superseded';
        }
        if (!res.ok) {
          if (res.code === 'disabled') setPhase('disabled');
          else if (res.code === 'permission-denied') denyCapture();
          else {
            console.warn('[remote-screen] could not start:', res.code, res.error);
            setPhase('error');
            setErrorMessage(connectFailureText(t, res.code));
            if (res.code !== 'unsupported') return 'failed';
          }
          return 'refused';
        }
        let locked = false;
        let setup: RemoteScreenLockSetup | undefined;
        let lockPreview = false;
        let lockInputState: {
          enabled: boolean;
          attemptsRemaining: number;
          retryAfterMs?: number;
        } | null = null;
        for (const ev of earlyEventsRef.current) {
          if (ev.sessionId !== res.sessionId) continue;
          if (ev.kind === 'screen-lock') {
            locked = ev.locked;
            setup = ev.setup;
          }
          if (ev.kind === 'screen-lock-preview') {
            lockPreview = ev.active;
            if (ev.active) locked = true;
          }
          if (ev.kind === 'screen-lock-input') {
            lockInputState = {
              enabled: ev.enabled,
              attemptsRemaining: ev.attemptsRemaining,
              ...(ev.retryAfterMs !== undefined ? { retryAfterMs: ev.retryAfterMs } : {}),
            };
            if (ev.enabled) locked = true;
          }
          if (ev.kind !== 'stopped') continue;
          handleStopped(ev);
          return 'superseded';
        }
        sessionIdRef.current = res.sessionId;
        setConnectedAt(Date.now());
        jpegReceivedRef.current.size = null;
        lastAckedSeqRef.current = 0;
        lastNegotiatedSizeRef.current = initialBudget;
        freezeWatchRef.current.reset(Date.now(), 'jpeg');
        setFreezeStatus('healthy');
        setActiveSourceId(res.sourceId);
        setFrameSize({ width: res.width, height: res.height });
        setMode('jpeg');
        setPhase('live');

        // 开流期间改的画质当时没有会话可发，现在补上
        const latest = qualityOptsRef.current;
        if (latest !== q || autoViewportRef.current !== auto || relayLimitRef.current.stale()) {
          const budget = planStreamSize(latest, sizeOf(source), transformRef.current);
          lastNegotiatedSizeRef.current = budget;
          void updateStream(res.sessionId, { ...latest, ...budget });
        }

        if (locked) applyHostLock(true, setup);
        if (lockPreview) applyLockPreview(true);
        if (lockInputState) {
          applyLockInput(
            lockInputState.enabled,
            lockInputState.attemptsRemaining,
            lockInputState.retryAfterMs
          );
        }
        // 首帧可能比开流的回执先到；中继上静止画面不会很快再发一次
        const early = earlyFrameRef.current;
        earlyFrameRef.current = null;
        if (early) applyFrame(early);

        if (!locked) requestWebRtcUpgrade(res.sessionId);

        // 切后台或网络闪断重连回到之前适配过的同一个窗口时，自动重新应用适配状态
        const refitTarget = refitOnReconnectRef.current;
        const canNativeRefit =
          refitNativeCropRef.current &&
          refitTarget !== null &&
          res.sourceId.startsWith('display:') &&
          list.windows.some((w) => w.id === refitTarget);
        if (refitTarget && canNativeRefit) {
          pendingNativeRefitRef.current = !locked ? refitTarget : null;
        } else if (refitTarget && res.sourceId === refitTarget) {
          pendingNativeRefitRef.current = null;
          if (!locked && typeof api.fitWindow === 'function') {
            const stageEl = stageRef.current;
            const full = toolbarsCollapsedRef.current
              ? (edgeToEdgeSizeRef.current ?? fullScreenSizeRef.current)
              : null;
            const aspectWidth = full?.width || stageEl?.clientWidth || window.innerWidth || 390;
            const aspectHeight = full?.height || stageEl?.clientHeight || window.innerHeight || 844;
            windowFitBusyRef.current = true;
            setWindowFitBusy({ kind: 'fitting', windowId: refitTarget });
            void fitWindowToRef
              .current(res.sessionId, refitTarget, aspectWidth, aspectHeight)
              .then((fitted) => {
                if (!mountedRef.current || sessionIdRef.current !== res.sessionId) return;
                if (fitted) {
                  refitNativeCropRef.current = fitted.nativeCropped;
                  setFittedWindowId(refitTarget);
                  setTransform({ scaleMode: 'fit', zoom: 1, panX: 0, panY: 0 });
                } else {
                  refitOnReconnectRef.current = null;
                  refitNativeCropRef.current = false;
                }
              })
              .finally(() => {
                windowFitBusyRef.current = false;
                if (mountedRef.current) setWindowFitBusy(null);
              });
          }
        } else if (refitTarget) {
          refitOnReconnectRef.current = null;
          refitNativeCropRef.current = false;
          pendingNativeRefitRef.current = null;
        }
        // 切后台超宽限期后虚拟屏已被主机回收：自动重连成功后再重建并切回虚拟屏
        if (reopenVirtualDisplayOnReconnectRef.current) {
          if (hostVirtualId !== null && res.sourceId === hostVirtualId) {
            setVirtualDisplaySourceId(hostVirtualId);
          } else if (
            !locked &&
            list.virtualDisplaySupported === true &&
            typeof api.ensureVirtualDisplay === 'function'
          ) {
            const { width: viewportWidth, height: viewportHeight } =
              measureVirtualDisplayViewport();
            const nextShape = viewportWidth > viewportHeight ? 'landscape' : 'portrait';
            setVirtualDisplayBusy(true);
            void api
              .ensureVirtualDisplay(res.sessionId, {
                viewportWidth,
                viewportHeight,
                dpr: window.devicePixelRatio || 1,
                density: virtualDisplayDensityRef.current,
              })
              .then((ensured) => {
                if (!mountedRef.current || sessionIdRef.current !== res.sessionId) return;
                if (ensured.ok) {
                  virtualDisplayShapeRef.current = nextShape;
                  setVirtualDisplaySourceId(ensured.sourceId);
                  setActiveSourceId(ensured.sourceId);
                  setFrameSize({ width: ensured.width, height: ensured.height });
                  setTransform({ scaleMode: 'fit', zoom: 1, panX: 0, panY: 0 });
                  void refreshSources();
                } else {
                  reopenVirtualDisplayOnReconnectRef.current = false;
                }
              })
              .catch(() => {
                reopenVirtualDisplayOnReconnectRef.current = false;
              })
              .finally(() => {
                if (mountedRef.current) setVirtualDisplayBusy(false);
              });
          } else if (hostVirtualId === null) {
            reopenVirtualDisplayOnReconnectRef.current = false;
          }
        }
        return 'live';
      } catch (err) {
        if (superseded()) return 'superseded';
        console.warn('[remote-screen] could not start:', err);
        setPhase('error');
        setErrorMessage(connectFailureText(t, isLinkFailure(err) ? 'offline' : undefined));
        return 'failed';
      }
    },
    [
      api,
      applyFrame,
      applyHostLock,
      applyLockInput,
      applyLockPreview,
      handleStopped,
      measureVirtualDisplayViewport,
      planStreamSize,
      refreshSources,
      requestWebRtcUpgrade,
      t,
      updateStream,
    ]
  );

  /** autoAttempt 只在自动重连时给；用户点的连接失败就停在原因页 */
  const connect = useCallback(
    async (sourceId?: string, autoAttempt?: number) => {
      connectIdRef.current += 1;
      const id = connectIdRef.current;
      const superseded = () => !mountedRef.current || connectIdRef.current !== id;
      const leftBefore = leftCountRef.current;
      setReconnectPlan(null);
      setPhase('connecting');
      setErrorMessage(null);
      nativeBlockedRef.current = false;
      hostLockStateRef.current = 'unlocked';
      setHostLockState('unlocked');
      clearLockInput();
      setFreezeStatus('healthy');
      if (autoAttempt === undefined) {
        refitOnReconnectRef.current = null;
        refitNativeCropRef.current = false;
        pendingNativeRefitRef.current = null;
        reopenVirtualDisplayOnReconnectRef.current = false;
      }
      setFittedWindowId(null);
      earlyEventsRef.current = [];
      earlyFrameRef.current = null;
      relayLimitRef.current.reset();
      const prev = dropSession();
      if (prev) void api?.stop(prev).catch(() => undefined);

      // 逐个来：电脑同时只留一个会话，两个开流交错会把后开的那个顶掉
      const opening = connectTailRef.current.then(() => openSession(superseded, sourceId));
      connectTailRef.current = opening;
      const outcome = await opening;
      if (outcome !== 'failed' || superseded()) return;
      const left = leftCountRef.current !== leftBefore;
      const attempt = left ? 0 : autoAttempt === undefined ? null : autoAttempt + 1;
      if (attempt === null || attempt >= RECONNECT_WAITS_MS.length) return;
      setPhase('connecting');
      setReconnectPlan({ attempt, sourceId });
    },
    [api, clearLockInput, dropSession, openSession]
  );

  useEffect(() => {
    if (!reconnectPlan || pageHidden || linkDown) return;
    const { attempt, sourceId } = reconnectPlan;
    const timer = setTimeout(
      () => void connectRef.current(sourceId, attempt),
      RECONNECT_WAITS_MS[attempt]
    );
    return () => clearTimeout(timer);
  }, [linkDown, pageHidden, reconnectPlan]);

  // 配对没了或被别的页面占走，链路不会再回来
  const linkGone = remoteLink?.state === 'unauthorized' || remoteLink?.state === 'replaced';
  useEffect(() => {
    if (!linkGone || !reconnectPlan) return;
    setReconnectPlan(null);
    setPhase('stopped');
    setErrorMessage(null);
  }, [linkGone, reconnectPlan]);

  useEffect(() => {
    if (!linkDown) return;
    leftCountRef.current += 1;
    dropGestures();
  }, [dropGestures, linkDown]);

  const resyncHostLockState = useCallback(
    (sid: string, throttleMs = 0) => {
      if (!api) return;
      const now = Date.now();
      if (throttleMs > 0 && now - lastLockStateQueryRef.current < throttleMs) return;
      lastLockStateQueryRef.current = now;
      void api
        .signal({ kind: 'request-screen-state', sessionId: sid })
        .then((res) => {
          if (!mountedRef.current || sessionIdRef.current !== sid || linkDownRef.current) return;
          // 锁屏较久后宿主可能已因 idle 回收会话；若手机漏收 stopped 事件，收到 ok:false 立即重连
          if (res && res.ok === false) {
            handleStoppedRef.current({ kind: 'stopped', sessionId: sid, reason: 'idle' });
          }
        })
        .catch(() => undefined);
    },
    [api]
  );
  const resyncHostLockStateRef = useRef(resyncHostLockState);
  resyncHostLockStateRef.current = resyncHostLockState;

  // 重新在线、中继与直连互换，都说明网络变过
  const linkPath = remoteLink?.state === 'online' ? remoteLink.transport : null;
  useEffect(() => {
    if (!linkPath) return;
    const sid = sessionIdRef.current;
    if (sid && hostLockStateRef.current !== 'unlocked') {
      resyncHostLockState(sid);
    }
    retryVideoSoon();
  }, [linkPath, resyncHostLockState, retryVideoSoon]);

  const resumeForeground = useCallback(() => {
    if (document.hidden) return;
    const now = Date.now();
    if (now - lastForegroundResumeAtRef.current < FOREGROUND_RESUME_DEDUPE_MS) return;
    lastForegroundResumeAtRef.current = now;
    const sid = sessionIdRef.current;
    if (!sid || linkDownRef.current) {
      retryVideoSoon();
      return;
    }
    if (hostLockStateRef.current !== 'unlocked') {
      resyncHostLockState(sid);
      retryVideoSoon();
      return;
    }
    if (secureDesktopActiveRef.current) {
      void api?.nudge?.(sid).catch(() => undefined);
      freezeWatchRef.current.resume(now);
      return;
    }
    if (modeRef.current === 'native' && nativeClientRef.current) {
      const client = nativeClientRef.current;
      if (client.resumeFromBackground()) {
        const framesBefore = client.getStatsSnapshot().frames;
        if (nativeResumeTimerRef.current) clearTimeout(nativeResumeTimerRef.current);
        nativeResumeTimerRef.current = setTimeout(() => {
          nativeResumeTimerRef.current = null;
          if (
            !mountedRef.current ||
            document.hidden ||
            linkDownRef.current ||
            secureDesktopActiveRef.current ||
            hostLockStateRef.current !== 'unlocked' ||
            sessionIdRef.current !== sid ||
            modeRef.current !== 'native' ||
            nativeClientRef.current !== client
          ) {
            return;
          }
          if (client.getStatsSnapshot().frames > framesBefore) return;
          teardownPeer(true, 'resume-native-timeout');
          requestWebRtcUpgrade(sid);
        }, 2_500);
        void api?.nudge?.(sid).catch(() => undefined);
        freezeWatchRef.current.resume(Date.now());
        return;
      }
      teardownPeer(true, 'resume-stale-native');
      requestWebRtcUpgrade(sid);
      return;
    }
    if (modeRef.current === 'webrtc' && pcRef.current) {
      const ice = pcRef.current.iceConnectionState;
      const conn = pcRef.current.connectionState;
      if (
        ice === 'disconnected' ||
        ice === 'failed' ||
        ice === 'closed' ||
        conn === 'disconnected' ||
        conn === 'failed' ||
        conn === 'closed'
      ) {
        teardownPeer(true, `resume-stale-webrtc-${ice}`);
        requestWebRtcUpgrade(sid);
        return;
      }
      const video = videoRef.current;
      const stream = video?.srcObject as MediaStream | null;
      const videoTracks =
        stream && typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks() : [];
      const trackEnded =
        videoTracks.length > 0 && videoTracks.every((track) => track.readyState === 'ended');
      if (trackEnded) {
        teardownPeer(true, 'resume-stale-webrtc-track');
        requestWebRtcUpgrade(sid);
        return;
      }
      if (video) {
        void video.play().catch(() => undefined);
      }
      void api?.nudge?.(sid).catch(() => undefined);
      freezeWatchRef.current.resume(Date.now());
      return;
    }
    if (connectTimerRef.current) {
      teardownPeer(true, 'resume-stale-connect');
      requestWebRtcUpgrade(sid);
      return;
    }
    void api?.nudge?.(sid).catch(() => undefined);
    retryVideoSoon();
  }, [api, requestWebRtcUpgrade, resyncHostLockState, retryVideoSoon, teardownPeer]);

  useEffect(() => {
    const onVisibility = () => {
      setPageHidden(document.hidden);
      if (document.hidden) {
        lastForegroundResumeAtRef.current = Number.NEGATIVE_INFINITY;
        if (nativeResumeTimerRef.current) {
          clearTimeout(nativeResumeTimerRef.current);
          nativeResumeTimerRef.current = null;
        }
        leftCountRef.current += 1;
        dropGestures();
      } else {
        resumeForeground();
      }
    };
    const onForeground = () => {
      setPageHidden(document.hidden);
      resumeForeground();
    };
    const onBackground = () => {
      // 仅清掉回前台去重窗口，确保极短的 后台→前台 切换不会被吞；不主动拆连接
      lastForegroundResumeAtRef.current = Number.NEGATIVE_INFINITY;
    };
    // iOS 没有 connection，换网与切回前台靠 online / pageshow / enso:foreground / visibilitychange 发现
    const { connection } = navigator as { connection?: EventTarget };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', onForeground);
    window.addEventListener('enso:foreground', onForeground);
    window.addEventListener('enso:background', onBackground);
    window.addEventListener('online', retryVideoSoon);
    connection?.addEventListener?.('change', retryVideoSoon);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onForeground);
      window.removeEventListener('enso:foreground', onForeground);
      window.removeEventListener('enso:background', onBackground);
      window.removeEventListener('online', retryVideoSoon);
      connection?.removeEventListener?.('change', retryVideoSoon);
    };
  }, [dropGestures, resumeForeground, retryVideoSoon]);

  // 主机一切走画面源就会把适配过的窗口恢复原样
  useEffect(() => {
    setFittedWindowId((prev) => (prev === activeSourceId ? prev : null));
    lastSpotRef.current = null;
  }, [activeSourceId]);

  const lockSetupLine = lockSetupText(t, lockSetup);
  const pictureReady =
    phase === 'live' &&
    !hostLocked &&
    (frameSrc !== null || mode === 'webrtc' || mode === 'native');
  useEffect(() => {
    if (minimized) return;
    if (openPanel === 'touch') {
      markTouchGuideSeen(pointerMode);
    } else if (openPanel === null && pictureReady && !isTouchGuideSeen(pointerMode)) {
      // 弹出时可能正按着画面，这根手指松开不能算点击
      dropGestures();
      setOpenPanel('touch');
    }
  }, [dropGestures, minimized, openPanel, pictureReady, pointerMode]);

  const choosePointerMode = (next: RemoteScreenPointerMode) => {
    dropGestures();
    setPointerMode(next);
    writeScreenPref('trackpad', String(next === 'trackpad'));
    if (next !== 'trackpad') writeScreenPref('touch-scroll', String(next === 'touch'));
  };

  const connectRef = useRef(connect);
  connectRef.current = connect;
  const handleStoppedRef = useRef(handleStopped);
  handleStoppedRef.current = handleStopped;
  const dropSessionRef = useRef(dropSession);
  dropSessionRef.current = dropSession;
  const applyFrameRef = useRef(applyFrame);
  applyFrameRef.current = applyFrame;
  const applyHostLockRef = useRef(applyHostLock);
  applyHostLockRef.current = applyHostLock;
  const applyLockPreviewRef = useRef(applyLockPreview);
  applyLockPreviewRef.current = applyLockPreview;
  const applyLockInputRef = useRef(applyLockInput);
  applyLockInputRef.current = applyLockInput;
  const handleWebRtcOfferRef = useRef(handleWebRtcOffer);
  handleWebRtcOfferRef.current = handleWebRtcOffer;
  const teardownPeerRef = useRef(teardownPeer);
  teardownPeerRef.current = teardownPeer;
  const requestWebRtcUpgradeRef = useRef(requestWebRtcUpgrade);
  requestWebRtcUpgradeRef.current = requestWebRtcUpgrade;

  // WebRTC 不回确认，中继上的静止画面也不发帧：都要自己报平安，否则电脑按空闲断开
  useEffect(() => {
    if (mode === 'idle') return;
    const report = () => {
      const sid = sessionIdRef.current;
      if (!sid) return;
      // 切到后台又没开画中画就是离开了，让电脑照常到点断开
      if (mode === 'jpeg' && document.hidden && !isVideoInSystemPip(pipVideoRef.current)) return;
      api?.ack(sid, Math.max(0, lastAckedSeqRef.current));
    };
    const timer = setInterval(report, KEEPALIVE_MS);
    document.addEventListener('visibilitychange', report);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', report);
    };
  }, [api, mode]);

  // 直连与中继之间切换：只换上限，用户选的画质原样再报一遍
  const syncRelayLimit = useCallback(() => {
    const sid = sessionIdRef.current;
    if (!sid || !relayLimitRef.current.stale()) return;
    void updateStream(sid, { ...qualityOptsRef.current, ...lastNegotiatedSizeRef.current });
  }, [updateStream]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 上限一变就同步
  useEffect(syncRelayLimit, [syncRelayLimit, relayLimit.active]);

  // Freeze watch tick loop: observes decoded video frames and triggers auto-recovery
  useEffect(() => {
    if (phase !== 'live' || hostLocked) return;
    let disposed = false;
    let lastTickAt = Date.now();
    const check = async () => {
      const sid = sessionIdRef.current;
      if (!sid || !mountedRef.current) return;
      // 换线路时请求最容易丢，没送到就在这里补
      syncRelayLimit();
      const pc = modeRef.current === 'webrtc' ? pcRef.current : null;
      const sample = pc ? await readScreenPeerStats(pc).catch(() => null) : null;
      if (disposed || sessionIdRef.current !== sid) return;
      if (pc && pcRef.current !== pc) return;
      const now = Date.now();
      const sinceLastTick = now - lastTickAt;
      lastTickAt = now;
      if (sample?.route) setVideoRoute(sample.route);
      if (!isWatching() || sinceLastTick >= FREEZE_UNOBSERVED_MS) {
        freezeWatchRef.current.resume(now);
      }
      if (sample && sample.decodedFrames !== null) {
        freezeWatchRef.current.onVideoFrameObserved(sample.decodedFrames, now);
      }
      const tick = freezeWatchRef.current.tick(now);
      setFreezeStatus(tick.status);
      setFreezeNotify(tick.notify);
      // 断链时什么都送不到；会话留着，才对得上电脑补发的结束原因
      if (linkDownRef.current) return;
      if (tick.action === 'nudge-jpeg') {
        void api?.nudge?.(sid).catch(() => undefined);
      } else if (tick.action === 'rebuild-webrtc') {
        teardownPeerRef.current(true, 'freeze-rebuild');
      } else if (tick.action === 'reconnect') {
        void connectRef.current(undefined, 0);
        return;
      }
      retryVideoIfDue();
    };
    const timer = setInterval(() => void check(), FREEZE_TICK_MS);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [api, hostLocked, isWatching, phase, retryVideoIfDue, syncRelayLimit]);

  useEffect(() => {
    const video = pipVideoRef.current;
    if (!video || !isSystemPipSupported()) return;
    const pip = createScreenPip(video, {
      picture: () => (modeRef.current === 'webrtc' ? videoRef.current : imgRef.current),
      aspect: () => pipAspectRef.current,
      onState: setSystemPipState,
    });
    screenPipRef.current = pip;
    return () => {
      screenPipRef.current = null;
      pip.dispose();
    };
  }, []);

  useEffect(() => {
    if (phase === 'live') screenPipRef.current?.prepare();
    const notice =
      phase === 'live'
        ? hostLocked
          ? t(HOST_LOCKED_TEXT)
          : null
        : phase === 'connecting' && !awaitingReturn
          ? t('Connecting to remote screen…')
          : t('Remote screen disconnected. Return to the app to reconnect.');
    screenPipRef.current?.setNotice(notice);
  }, [awaitingReturn, hostLocked, phase, t]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onPlaying = () => markVideoPlaying();
    const onResize = () => rememberVideoSize();
    video.addEventListener('playing', onPlaying);
    video.addEventListener('loadeddata', onPlaying);
    video.addEventListener('resize', onResize);
    return () => {
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('loadeddata', onPlaying);
      video.removeEventListener('resize', onResize);
    };
  }, [markVideoPlaying, rememberVideoSize]);

  // Subscribe to host frames & lifecycle/WebRTC/pulse events
  useEffect(() => {
    mountedRef.current = true;
    const remoteScreenApi = window.electronAPI?.remoteScreen;
    if (!remoteScreenApi) return;
    const offFrame = remoteScreenApi.onFrame((frame) => {
      if (!mountedRef.current) return;
      if (sessionIdRef.current === null) earlyFrameRef.current = frame;
      if (frame.sessionId !== sessionIdRef.current) return;
      // 漏收解锁事件时，恢复出的画面会触发一次状态核对，确认后自动解除锁屏提示
      if (hostLockStateRef.current === 'locked') {
        resyncHostLockStateRef.current(frame.sessionId, 1_000);
      }
      if (decodingRef.current) {
        pendingFrameRef.current = frame;
        return;
      }
      applyFrameRef.current(frame);
    });
    const offEvent = remoteScreenApi.onEvent((ev: RemoteScreenEvent) => {
      if (!mountedRef.current) return;
      if (ev.sessionId && ev.sessionId !== sessionIdRef.current) {
        if (sessionIdRef.current) return;
        if (ev.kind === 'stopped' && ev.reason === 'host-disconnected') {
          // 电脑前的人在接上之前点了断开：这次连接作废，也不再自动连
          connectIdRef.current += 1;
          handleStoppedRef.current(ev);
        } else {
          earlyEventsRef.current.push(ev);
        }
        return;
      }
      switch (ev.kind) {
        case 'started':
          setActiveSourceId(ev.sourceId);
          setFrameSize({ width: ev.width, height: ev.height });
          setMode(ev.mode);
          setPhase('live');
          return;
        case 'source-changed':
          setActiveSourceId(ev.sourceId);
          setFrameSize({ width: ev.width, height: ev.height });
          if (ev.sourceId.startsWith('display:')) {
            setFittedWindowId(null);
          }
          return;
        case 'screen-lock':
          applyHostLockRef.current(ev.locked, ev.setup);
          return;
        case 'screen-lock-preview':
          applyLockPreviewRef.current(ev.active);
          return;
        case 'secure-desktop':
          if (ev.active) {
            secureDesktopActiveRef.current = true;
            setSecureDesktopActive(true);
            secureDesktopFrameReadyRef.current = false;
            setSecureDesktopFrameReady(false);
            if (nativeClientRef.current && modeRef.current === 'native') {
              // Native 模式保活 DataChannel 与 WebGL2 画布，避免退出 UAC 时重握手
              freezeWatchRef.current.reset(Date.now(), 'jpeg');
            } else {
              if (nativeClientRef.current) {
                nativeClientRef.current.close();
                nativeClientRef.current = null;
              }
              teardownPeerRef.current(false, 'secure-desktop');
              freezeWatchRef.current.reset(Date.now(), 'jpeg');
              setMode('jpeg');
            }
          } else {
            secureDesktopActiveRef.current = false;
            setSecureDesktopActive(false);
            secureDesktopFrameReadyRef.current = false;
            setSecureDesktopFrameReady(false);
            if (sessionIdRef.current === ev.sessionId) {
              if (
                nativeClientRef.current &&
                modeRef.current === 'native' &&
                nativeClientRef.current.resumeFromBackground()
              ) {
                freezeWatchRef.current.reset(Date.now(), 'webrtc');
                setFreezeStatus('healthy');
              } else {
                if (nativeClientRef.current) {
                  nativeClientRef.current.close();
                  nativeClientRef.current = null;
                }
                nativeBlockedRef.current = false;
                requestWebRtcUpgradeRef.current(ev.sessionId);
              }
            }
          }
          return;
        case 'screen-lock-input':
          applyLockInputRef.current(ev.enabled, ev.attemptsRemaining, ev.retryAfterMs);
          return;
        case 'webrtc-offer':
          void handleWebRtcOfferRef.current(ev.sessionId, ev.sdp);
          return;
        case 'webrtc-ice': {
          const candidate: RTCIceCandidateInit = {
            candidate: ev.candidate,
            sdpMid: ev.sdpMid ?? undefined,
            sdpMLineIndex: ev.sdpMLineIndex ?? undefined,
          };
          const pc = pcRef.current;
          if (pc?.remoteDescription) {
            void pc.addIceCandidate(candidate).catch(() => undefined);
          } else {
            pendingRemoteIceRef.current.push(candidate);
          }
          return;
        }
        case 'webrtc-downgrade':
          // 我们先断开时电脑也会回一条；此时手上没有连接，或已在等新的 offer
          if (!pcRef.current) return;
          videoRetryRef.current.ended(Date.now());
          teardownPeerRef.current(false);
          return;
        case 'native-offer':
          void handleNativeOfferRef.current(ev.sessionId, ev.sdp);
          return;
        case 'native-ice':
          nativeClientRef.current?.addIce({
            candidate: ev.candidate,
            sdpMid: ev.sdpMid ?? undefined,
            sdpMLineIndex: ev.sdpMLineIndex ?? undefined,
          });
          return;
        case 'native-downgrade':
          nativeBlockedRef.current = true;
          // 已切到标准 WebRTC 后才姗姗来迟的 native-downgrade 不能拆掉现有连接
          if (pcRef.current && !nativeClientRef.current && modeRef.current !== 'native') {
            return;
          }
          videoRetryRef.current.ended(Date.now());
          teardownPeerRef.current(false);
          if (
            sessionIdRef.current === ev.sessionId &&
            !pcRef.current &&
            !linkDownRef.current &&
            hostLockStateRef.current === 'unlocked' &&
            !secureDesktopActiveRef.current
          ) {
            requestWebRtcUpgradeRef.current(ev.sessionId);
          }
          return;
        case 'audio-offer':
          void handleAudioOfferRef.current(ev.sessionId, ev.sdp);
          return;
        case 'audio-ice': {
          const candidate: RTCIceCandidateInit = {
            candidate: ev.candidate,
            sdpMid: ev.sdpMid ?? undefined,
            sdpMLineIndex: ev.sdpMLineIndex ?? undefined,
          };
          const apc = audioPcRef.current;
          if (apc?.remoteDescription) {
            void apc.addIceCandidate(candidate).catch(() => undefined);
          } else {
            pendingAudioIceRef.current.push(candidate);
          }
          return;
        }
        case 'audio-stopped':
          teardownAudioPeerRef.current(false);
          return;
        case 'pulse':
          if (secureDesktopActiveRef.current) return;
          freezeWatchRef.current.onPulse(
            {
              mode: ev.mode === 'native' ? 'webrtc' : ev.mode,
              jpegSeq: ev.jpegSeq,
              videoFrames: ev.videoFrames,
            },
            Date.now()
          );
          return;
        case 'cursor-shape':
          setRemoteCursorShape(ev.shape);
          return;
        case 'clipboard-sync': {
          if (!autoClipboardRef.current) return;
          clipboardGate.noteRemoteApplied(clipboardContentFingerprint(ev.text, ev.imagePngBase64));
          void writeLocalClipboardContent({
            text: ev.text,
            imagePngBase64: ev.imagePngBase64,
          }).then(async (written) => {
            if (!written) return;
            // 系统会重编码图片：按本地真正读到的内容重记，免得下次获焦又推回去
            const applied = await readLocalClipboardContent();
            if (applied) clipboardGate.noteRemoteApplied(applied.fingerprint);
          });
          return;
        }
        case 'stopped':
          handleStoppedRef.current(ev);
          return;
        case 'error':
          setErrorMessage(ev.message);
          return;
      }
    });

    void connectRef.current();

    return () => {
      mountedRef.current = false;
      offFrame();
      offEvent();
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      scrollSender.cancel();
      if (lockWrongTimerRef.current) {
        clearTimeout(lockWrongTimerRef.current);
        lockWrongTimerRef.current = undefined;
      }
      const sid = dropSessionRef.current();
      if (sid) void remoteScreenApi.stop(sid).catch(() => undefined);
    };
  }, [scrollSender.cancel, clipboardGate.noteRemoteApplied]);

  const stageSizeRef = useRef(stageSize);
  stageSizeRef.current = stageSize;
  // Track stage box size for transform layout, adaptive viewport negotiation & cursor/ripple positioning
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    // 与 mapPointer 用同一个量法；clientWidth 会取整，和点击换算差半个像素
    const update = () => {
      const { width, height } = el.getBoundingClientRect();
      setStageSize({ width, height });
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // React 把 wheel 注册成 passive，onWheel 里 preventDefault 无效；整页缩放只能用原生监听拦
  useEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;
    const blockPageZoom = (ev: WheelEvent) => {
      if (ev.ctrlKey || ev.metaKey) ev.preventDefault();
    };
    el.addEventListener('wheel', blockPageZoom, { passive: false });
    return () => el.removeEventListener('wheel', blockPageZoom);
  }, []);

  const activeSource = useMemo(() => {
    if (!sources || !activeSourceId) return null;
    return (
      sources.displays.find((d) => d.id === activeSourceId) ??
      sources.windows.find((w) => w.id === activeSourceId) ??
      null
    );
  }, [activeSourceId, sources]);

  // 码流分辨率随缩放、画质和网络变化，画面大小不能跟着变：尺寸取画面源的，形状明显不同时才信码流
  const contentDims = useMemo(() => {
    const stream =
      (mode === 'webrtc' || mode === 'native') &&
      !(secureDesktopActive && secureDesktopFrameReady) &&
      videoSize &&
      videoSize.width > 0 &&
      videoSize.height > 0
        ? videoSize
        : frameSize;
    if (!activeSource || activeSource.width <= 0 || activeSource.height <= 0) return stream;
    const { width } = activeSource;
    const height = (width * stream.height) / stream.width;
    const sameShape = Math.abs(height / activeSource.height - 1) <= STREAM_SHAPE_TOLERANCE;
    return { width, height: sameShape ? activeSource.height : height };
  }, [activeSource, frameSize, mode, secureDesktopActive, secureDesktopFrameReady, videoSize]);
  const contentDimsRef = useRef(contentDims);
  contentDimsRef.current = contentDims;
  pipAspectRef.current = contentDims;

  // 容器或画面源尺寸变了：倍率保留，越界的平移夹回，能放下的画面居中
  useEffect(() => {
    if (stageSize.width <= 0 || stageSize.height <= 0) return;
    if (contentDims.width <= 0 || contentDims.height <= 0) return;
    const cur = transformRef.current;
    const next = clampStageTransform(
      cur,
      stageSize.width,
      stageSize.height,
      contentDims.width,
      contentDims.height
    );
    if (
      next.zoom !== cur.zoom ||
      next.panX !== cur.panX ||
      next.panY !== cur.panY ||
      next.scaleMode !== cur.scaleMode
    ) {
      transformRef.current = next;
      setTransform(next);
    }
  }, [stageSize.width, stageSize.height, contentDims.width, contentDims.height]);

  // 软键盘弹起时保持字号不缩小，改为根据输入位置上下平移可见画面；收起后恢复原变换
  const keyboardShiftEligible = compact || softKeyboardInset >= MIN_KEYBOARD_SHRINK_PX;
  const clearKeyboardShiftTracking = useCallback(() => {
    keyboardShiftBaseRef.current = null;
    keyboardShiftAppliedHeightRef.current = null;
  }, []);

  useEffect(() => {
    const stageW = stageSize.width;
    const stageH = stageSize.height;
    const contentW = contentDims.width;
    const contentH = contentDims.height;

    const restoreIfShifted = (): boolean => {
      const base = keyboardShiftBaseRef.current;
      if (!base) return false;
      keyboardShiftBaseRef.current = null;
      keyboardShiftAppliedHeightRef.current = null;
      if (stageW > 0 && stageH > 0 && contentW > 0 && contentH > 0) {
        const restored = clampStageTransform(base.transform, stageW, stageH, contentW, contentH);
        transformRef.current = restored;
        setTransform(restored);
      }
      return true;
    };

    if (!keyboardOpen || minimized || !keyboardShiftEligible) {
      const restored = restoreIfShifted();
      // 关键盘瞬间 transform/stageH 可能仍停留在动画前旧值：仅在未发生本次还原且无软键盘遮挡时刷新基准快照，防止放大倍率污染基准
      if (
        !restored &&
        !keyboardOpen &&
        !minimized &&
        softKeyboardInset < MIN_KEYBOARD_SHRINK_PX &&
        stageW > 0 &&
        stageH > 0
      ) {
        preKeyboardStateRef.current = {
          stage: { width: stageW, height: stageH },
          transform: transformRef.current,
        };
      }
      return;
    }

    if (stageW <= 0 || stageH <= 0 || contentW <= 0 || contentH <= 0) {
      return;
    }

    const existingBase = keyboardShiftBaseRef.current;
    const fallbackStage = toolbarsCollapsedRef.current
      ? (edgeToEdgeSizeRef.current ?? fullScreenSizeRef.current)
      : fullScreenSizeRef.current;
    const baseStage =
      existingBase?.stage ??
      preKeyboardStateRef.current?.stage ??
      (fallbackStage && fallbackStage.width > 0 && fallbackStage.height > 0 ? fallbackStage : null);
    if (!baseStage) return;

    const minShrink = resolveMinKeyboardShrinkPx(
      keyboardMode,
      softKeyboardInset,
      barHeights.bottom
    );
    if (baseStage.height - stageH < minShrink) {
      // 系统软键盘已收起（即便底部键盘条 keyboardOpen 仍保持展开），立即还原到弹起前的缩放与偏移
      restoreIfShifted();
      return;
    }
    if (keyboardShiftAppliedHeightRef.current === stageH) return;

    const base = existingBase ?? {
      stage: baseStage,
      transform: transformRef.current,
    };
    if (!existingBase) {
      keyboardShiftBaseRef.current = base;
    }
    const focus =
      pointerMode === 'trackpad' ? cursorRef.current : (lastSpotRef.current ?? cursorRef.current);
    const shifted = computeKeyboardShiftTransform({
      baseStage: base.stage,
      currentStage: { width: stageW, height: stageH },
      content: { width: contentW, height: contentH },
      baseTransform: base.transform,
      focus,
    });
    if (!shifted) {
      restoreIfShifted();
      return;
    }
    keyboardShiftAppliedHeightRef.current = stageH;
    transformRef.current = shifted;
    setTransform(shifted);
  }, [
    barHeights.bottom,
    contentDims.height,
    contentDims.width,
    keyboardMode,
    keyboardOpen,
    keyboardShiftEligible,
    minimized,
    pointerMode,
    softKeyboardInset,
    stageSize.height,
    stageSize.width,
  ]);

  // Adaptive viewport pixel sizing (debounced on resize / rotation / scaleMode / zoom)
  useEffect(() => {
    if (phase !== 'live' || minimized || !autoViewport) return;
    if (stageSize.width <= 0 || stageSize.height <= 0) return;
    const sid = sessionIdRef.current;
    if (!sid) return;

    const sinceToggle = performance.now() - toolbarsToggledAtRef.current;
    const delay = Math.max(ADAPTIVE_RESIZE_DEBOUNCE_MS, TOOLBARS_STREAM_SETTLE_MS - sinceToggle);
    const timer = setTimeout(() => {
      if (!mountedRef.current || sessionIdRef.current !== sid) return;
      const q = qualityOptsRef.current;
      const budget = planStreamSize(
        q,
        { width: contentDims.width, height: contentDims.height },
        { scaleMode: transform.scaleMode, zoom: transform.zoom }
      );
      if (!shouldNegotiateAdaptiveResize(lastNegotiatedSizeRef.current, budget)) return;
      lastNegotiatedSizeRef.current = budget;
      void updateStream(sid, {
        ...q,
        maxWidth: budget.maxWidth,
        maxHeight: budget.maxHeight,
      }).then((res) => {
        if (res?.ok && mountedRef.current) {
          setFrameSize({ width: res.width, height: res.height });
        }
      });
    }, delay);

    return () => clearTimeout(timer);
  }, [
    autoViewport,
    minimized,
    phase,
    planStreamSize,
    stageSize.height,
    stageSize.width,
    contentDims.height,
    contentDims.width,
    transform.scaleMode,
    transform.zoom,
    updateStream,
  ]);

  const handleClose = useCallback(() => {
    connectIdRef.current += 1;
    refitOnReconnectRef.current = null;
    refitNativeCropRef.current = false;
    pendingNativeRefitRef.current = null;
    reopenVirtualDisplayOnReconnectRef.current = false;
    setReconnectPlan(null);
    const sid = dropSession();
    void screenPipRef.current?.exit();
    if (sid) void api?.stop(sid).catch(() => undefined);
    onClose();
  }, [api, dropSession, onClose]);

  // 收起的小窗：只从标题栏起拖，跟在手指下面走，松手停在原处
  const pipRoom = pipBounds(pipViewport, pipSize);
  const pipBox = minimized && pipPlacement ? placementToBox(pipPlacement, pipRoom) : null;
  const handlePipPointerDown = (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (ev.isPrimary === false) return;
    pipDraggedRef.current = false;
    pipDragRef.current = {
      id: ev.pointerId,
      x: ev.clientX,
      y: ev.clientY,
      from: pipPlacement ?? dockedPlacement(pipViewport, pipSize),
      moved: false,
      next: null,
    };
  };
  const handlePipPointerMove = (ev: ReactPointerEvent<HTMLDivElement>) => {
    const drag = pipDragRef.current;
    if (!drag || drag.id !== ev.pointerId) return;
    const dx = ev.clientX - drag.x;
    const dy = ev.clientY - drag.y;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      drag.moved = true;
      pipDraggedRef.current = true;
      // 拖起来才抓指针：只是点一下标题时浏览器还能把 click 交给那个按钮
      try {
        ev.currentTarget.setPointerCapture(ev.pointerId);
      } catch {}
    }
    const next = boxToPlacement(
      pipRoom.minLeft + drag.from.x * (pipRoom.maxLeft - pipRoom.minLeft) + dx,
      pipRoom.minTop + drag.from.y * (pipRoom.maxTop - pipRoom.minTop) + dy,
      pipRoom
    );
    drag.next = next;
    setPipPlacement(next);
  };
  const endPipDrag = (ev: ReactPointerEvent<HTMLDivElement>) => {
    const drag = pipDragRef.current;
    if (!drag || drag.id !== ev.pointerId) return;
    pipDragRef.current = null;
    if (drag.next) savePipPlacement(drag.next);
  };

  const handleToggleSystemPip = useCallback(async () => {
    const pip = screenPipRef.current;
    if (!pip) return;
    if (systemPipState === 'active') {
      await pip.exit();
      return;
    }
    const failure = await pip.enter();
    if (!failure || !mountedRef.current) return;
    const reasons: Record<ScreenPipFailure, string> = {
      'not-ready': t('The picture is still being prepared. Please try again in a moment'),
      denied: t('The system declined the request. Please tap again'),
      unsupported: t("This device or app version doesn't support it. Update the app and try again"),
      failed: t("The system couldn't open the window. Please try again"),
    };
    addToast({
      type: failure === 'not-ready' ? 'info' : 'error',
      title: t("Picture-in-picture didn't open"),
      description: reasons[failure],
    });
  }, [systemPipState, t]);

  const browserFullscreen = useBrowserFullscreen(
    !minimized,
    () =>
      addToast({ type: 'error', title: t("The browser didn't go fullscreen. Please tap again") }),
    systemKeyboardLockCodes(captureSystemKeys)
  );
  const fullscreen = inWindow ? windowFullscreen : browserFullscreen;
  const maximized = useWindowMaximized(inWindow);

  const nativeRemoteScreen = hasNativeRemoteScreen();
  const nativeOrientationAvailable = hasNativeOrientationLock();
  const nativePointerCapture =
    !minimized && phase === 'live' && openPanel === null && !hostLocked && hasNativePointer();

  const handleCycleOrientation = useCallback(() => {
    setNativeOrientation((prev) => {
      const next = nextOrientationMode(prev);
      setNativeScreenOrientation(next);
      return next;
    });
  }, []);

  // 控屏活跃期间接管原生常亮、高刷、沉浸全屏、边缘手势豁免与指针捕获；收起、卸载或 pagehide 时统一复原
  useEffect(() => {
    if (!nativeRemoteScreen || minimized) return;
    const reset = () => {
      setNativeRemoteScreenActive(false);
      setNativeScreenOrientation('auto');
      setNativeOrientation('auto');
    };
    window.addEventListener('pagehide', reset);
    return () => {
      window.removeEventListener('pagehide', reset);
      reset();
    };
  }, [minimized, nativeRemoteScreen]);

  useEffect(() => {
    if (!nativeRemoteScreen || minimized) return;
    setNativeRemoteScreenActive(true, {
      keepScreenOn: true,
      immersive: fullscreen.on || toolbarsCollapsed,
      highRefreshRate: true,
      capturePointer: nativePointerCapture,
      excludeEdgeGestures: true,
    });
  }, [fullscreen.on, minimized, nativePointerCapture, nativeRemoteScreen, toolbarsCollapsed]);

  const toggleActiveFullscreenRef = useRef(fullscreen.toggle);
  toggleActiveFullscreenRef.current = fullscreen.toggle;
  const sendInputForNativeRef = useRef(sendInput);
  sendInputForNativeRef.current = sendInput;
  const nativeModifiersRef = useRef(modifiers);
  nativeModifiersRef.current = modifiers;
  const nativeConsumeModifiersRef = useRef(consumeModifiers);
  nativeConsumeModifiersRef.current = consumeModifiers;
  const nativeRemotePlatformRef = useRef(sources?.platform ?? '');
  nativeRemotePlatformRef.current = sources?.platform ?? '';

  // Android 返回手势分层处理：先关子面板，再退全屏，最后在拦截快捷键开启时转发 Escape
  useEffect(() => {
    if (minimized) return;
    return subscribeNativeBackPressed((event) => {
      if (openPanel !== null) {
        event.preventDefault();
        closePanels();
        return;
      }
      if (fullscreen.on) {
        event.preventDefault();
        toggleActiveFullscreenRef.current();
        return;
      }
      if (phase === 'live' && captureSystemKeys) {
        event.preventDefault();
        void sendInputForNativeRef.current({ kind: 'key', key: 'Escape' });
      }
    });
  }, [captureSystemKeys, closePanels, fullscreen.on, minimized, openPanel, phase]);

  // 订阅原生外接鼠标指针捕获（相对位移、左/中/右键、滚轮），复用现有移动/拖拽/滚动发送器
  useEffect(() => {
    if (!nativePointerCapture) return;
    const controller = createNativePointerController({
      getCursor: () => cursorRef.current,
      setCursor: (point) => moveCursorRef.current(point),
      getViewportSize: () => {
        const rect = stageRef.current?.getBoundingClientRect();
        const picture = computeStageRenderedRect(
          Math.max(1, rect?.width ?? stageSizeRef.current.width ?? 320),
          Math.max(1, rect?.height ?? stageSizeRef.current.height ?? 240),
          contentDimsRef.current.width,
          contentDimsRef.current.height,
          transformRef.current
        );
        return { width: Math.max(1, picture.width), height: Math.max(1, picture.height) };
      },
      getModifiers: () => nativeModifiersRef.current,
      consumeModifiers: () => nativeConsumeModifiersRef.current(),
      getRemotePlatform: () => nativeRemotePlatformRef.current,
      pushMove: (point) => moveSender.push(point),
      startDrag: (point) => dragSender.start(point),
      moveDrag: (point) => dragSender.move(point),
      endDrag: (point) => dragSender.end(point),
      cancelDrag: () => dragSender.cancel(),
      pushScroll: (delta) => scrollSender.push(delta),
      sendInput: (command) => {
        void sendInputForNativeRef.current(command);
      },
    });
    const offPointer = subscribeNativePointer((ev) => controller.handleEvent(ev));
    const onVisibility = () => {
      if (document.hidden) controller.cancel();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      offPointer();
      controller.cancel();
    };
  }, [dragSender, moveSender, nativePointerCapture, scrollSender]);

  const refreshApps = useCallback(async () => {
    if (!api?.listApps) return;
    try {
      const res = await api.listApps();
      if (res.ok && mountedRef.current) {
        setInstalledApps(res.apps);
      }
    } catch {}
  }, [api]);

  const handleSwitchSource = useCallback(
    async (source: RemoteScreenSource) => {
      closePanels();
      if (source.id !== refitOnReconnectRef.current) {
        refitOnReconnectRef.current = null;
        refitNativeCropRef.current = false;
        pendingNativeRefitRef.current = null;
      }
      reopenVirtualDisplayOnReconnectRef.current =
        virtualDisplaySourceIdRef.current !== null &&
        source.id === virtualDisplaySourceIdRef.current;
      if (source.kind === 'window' && activeSourceIdRef.current?.startsWith('display:')) {
        prevDisplayIdRef.current = activeSourceIdRef.current;
      }
      // 窗口和虚拟屏只在这次有意义，记住的只有真实显示器
      const remember = () => {
        if (source.kind === 'display' && source.id !== virtualDisplaySourceIdRef.current) {
          writeScreenPref('display', source.id);
        }
      };
      const sid = sessionIdRef.current;
      if (!sid || !api) {
        remember();
        await connect(source.id);
        return;
      }
      const res = await api.switchSource(sid, source.id);
      if (res.ok) {
        remember();
        clearKeyboardShiftTracking();
        setActiveSourceId(res.sourceId);
        setFrameSize({ width: res.width, height: res.height });
        if (source.kind === 'display') setFittedWindowId(null);
        setTransform((prev) => ({ ...prev, zoom: 1, panX: 0, panY: 0 }));
      }
    },
    [api, clearKeyboardShiftTracking, closePanels, connect]
  );

  const fitWindowTo = useCallback(
    async (
      sid: string,
      sourceId: string,
      width: number,
      height: number
    ): Promise<{ ok: true; nativeCropped: boolean; width: number; height: number } | null> => {
      if (!api?.fitWindow) return null;
      const res = await api
        .fitWindow(sid, {
          sourceId,
          aspectWidth: width,
          aspectHeight: height,
          zoomSteps: height > width ? 2 : 0,
        })
        .catch((err) => ({ ok: false as const, error: String(err), reason: undefined }));
      if (!mountedRef.current || sessionIdRef.current !== sid) return null;
      if (!res.ok) {
        addToast({
          type: 'error',
          title: t('Fit to screen'),
          description: moveWindowFailureText(t, res.reason),
        });
        return null;
      }
      fittedAspectRef.current = width / height;
      if (res.nativeCropped || activeSourceIdRef.current === sourceId) {
        if (res.nativeCropped) setActiveSourceId(res.sourceId);
        setFrameSize({ width: res.width, height: res.height });
      }
      // 自适应分辨率按画面源的长宽比算，窗口变形后要重新读尺寸，否则竖屏画面发糊
      void refreshSources();
      return {
        ok: true,
        nativeCropped: res.nativeCropped === true,
        width: res.width,
        height: res.height,
      };
    },
    [api, refreshSources, t]
  );
  const fitWindowToRef = useRef(fitWindowTo);
  fitWindowToRef.current = fitWindowTo;

  // 重连回整屏后 Native 通道一旦就绪，立即触发原地裁剪恢复之前的适配窗口
  useEffect(() => {
    if (mode !== 'native' || phase !== 'live') return;
    const refitTarget = pendingNativeRefitRef.current;
    const sid = sessionIdRef.current;
    if (!refitTarget || !sid || !api?.fitWindow || windowFitBusyRef.current) return;
    pendingNativeRefitRef.current = null;
    const stageEl = stageRef.current;
    const full = toolbarsCollapsedRef.current
      ? (edgeToEdgeSizeRef.current ?? fullScreenSizeRef.current)
      : null;
    const aspectWidth = full?.width || stageEl?.clientWidth || window.innerWidth || 390;
    const aspectHeight = full?.height || stageEl?.clientHeight || window.innerHeight || 844;
    windowFitBusyRef.current = true;
    setWindowFitBusy({ kind: 'fitting', windowId: refitTarget });
    void fitWindowToRef
      .current(sid, refitTarget, aspectWidth, aspectHeight)
      .then((fitted) => {
        if (!mountedRef.current || sessionIdRef.current !== sid) return;
        if (fitted) {
          refitNativeCropRef.current = fitted.nativeCropped;
          setFittedWindowId(refitTarget);
          setTransform({ scaleMode: 'fit', zoom: 1, panX: 0, panY: 0 });
        } else {
          refitOnReconnectRef.current = null;
          refitNativeCropRef.current = false;
        }
      })
      .finally(() => {
        windowFitBusyRef.current = false;
        if (mountedRef.current) setWindowFitBusy(null);
      });
  }, [api, mode, phase]);

  // 只在收起时按沉浸整屏重新适配（收起后转屏也算）：展开时窗口等比缩小即可，来回收放不会反复改它的大小
  useEffect(() => {
    if (!toolbarsCollapsed || minimized || !fittedWindowId || !fullScreenShape) return;
    const timer = setTimeout(() => {
      const sid = sessionIdRef.current;
      const size = edgeToEdgeSizeRef.current ?? fullScreenSizeRef.current;
      if (!sid || !size || size.width <= 0 || size.height <= 0) return;
      const { width, height } = size;
      const change = fittedAspectRef.current / (width / height) - 1;
      if (Math.abs(change) <= FITTED_ASPECT_TOLERANCE) return;
      void fitWindowToRef.current(sid, fittedWindowId, width, height);
    }, ADAPTIVE_RESIZE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [fittedWindowId, fullScreenShape, minimized, toolbarsCollapsed]);

  const handleFitWindow = useCallback(
    async (win: RemoteScreenWindow) => {
      closePanels();
      const sid = sessionIdRef.current;
      if (!sid || !api || windowFitBusyRef.current) return;
      windowFitBusyRef.current = true;
      setWindowFitBusy({ kind: 'fitting', windowId: win.id });
      try {
        if (activeSourceIdRef.current?.startsWith('display:')) {
          prevDisplayIdRef.current = activeSourceIdRef.current;
        }
        const stageEl = stageRef.current;
        const aspectWidth = stageEl?.clientWidth || window.innerWidth || 390;
        const aspectHeight = stageEl?.clientHeight || window.innerHeight || 844;

        // Native 整屏流活跃时直接单次 RPC 原地裁剪，免去切 window 源导致的降级 WebRTC 与重建流开销
        if (modeRef.current === 'native') {
          const fitted = await fitWindowTo(sid, win.id, aspectWidth, aspectHeight);
          if (!fitted || !mountedRef.current || sessionIdRef.current !== sid) return;
          if (!fitted.nativeCropped && activeSourceIdRef.current !== win.id) {
            const switched = await api
              .switchSource(sid, win.id)
              .catch((err) => ({ ok: false as const, error: String(err) }));
            if (!switched.ok || !mountedRef.current || sessionIdRef.current !== sid) return;
            setActiveSourceId(switched.sourceId);
            setFrameSize({ width: switched.width, height: switched.height });
          }
          refitOnReconnectRef.current = win.id;
          refitNativeCropRef.current = fitted.nativeCropped;
          pendingNativeRefitRef.current = null;
          reopenVirtualDisplayOnReconnectRef.current = false;
          clearKeyboardShiftTracking();
          setFittedWindowId(win.id);
          setTransform({ scaleMode: 'fit', zoom: 1, panX: 0, panY: 0 });
          return;
        }

        if (activeSourceIdRef.current !== win.id) {
          const switched = await api
            .switchSource(sid, win.id)
            .catch((err) => ({ ok: false as const, error: String(err) }));
          if (!switched.ok) {
            if (mountedRef.current && sessionIdRef.current === sid) {
              addToast({
                type: 'error',
                title: t('Fit to screen'),
                description: moveWindowFailureText(t, undefined),
              });
            }
            return;
          }
          if (mountedRef.current) {
            clearKeyboardShiftTracking();
            setActiveSourceId(switched.sourceId);
            setFrameSize({ width: switched.width, height: switched.height });
            setTransform({ scaleMode: 'fit', zoom: 1, panX: 0, panY: 0 });
          }
        }
        const fitted = await fitWindowTo(sid, win.id, aspectWidth, aspectHeight);
        if (fitted) {
          refitOnReconnectRef.current = win.id;
          refitNativeCropRef.current = fitted.nativeCropped;
          pendingNativeRefitRef.current = null;
          reopenVirtualDisplayOnReconnectRef.current = false;
          clearKeyboardShiftTracking();
          setFittedWindowId(win.id);
          setTransform({ scaleMode: 'fit', zoom: 1, panX: 0, panY: 0 });
        }
      } finally {
        windowFitBusyRef.current = false;
        if (mountedRef.current) setWindowFitBusy(null);
      }
    },
    [api, clearKeyboardShiftTracking, closePanels, fitWindowTo, t]
  );

  const handleRestoreWindows = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || !api?.restoreWindows || windowFitBusyRef.current) return;
    windowFitBusyRef.current = true;
    setWindowFitBusy({ kind: 'restoring', windowId: fittedWindowId ?? '' });
    try {
      const res = await api
        .restoreWindows(sid)
        .catch((err) => ({ ok: false as const, error: String(err), reason: undefined }));
      if (!mountedRef.current) return;
      if (res.ok) {
        refitOnReconnectRef.current = null;
        refitNativeCropRef.current = false;
        pendingNativeRefitRef.current = null;
        setFittedWindowId(null);
      }
      if ((!res.ok || res.incomplete) && sessionIdRef.current === sid) {
        addToast({
          type: 'error',
          title: t('Restore windows'),
          description: moveWindowFailureText(t, res.ok ? res.incomplete : res.reason),
        });
      }
      void refreshSources();
    } finally {
      windowFitBusyRef.current = false;
      if (mountedRef.current) setWindowFitBusy(null);
    }
  }, [api, fittedWindowId, refreshSources, t]);

  const handleCloseWindow = useCallback(
    async (win: RemoteScreenWindow) => {
      const sid = sessionIdRef.current;
      if (!sid || !api?.closeWindow) return;
      const res = await api.closeWindow(sid, win.id).catch(() => null);
      if (!res?.ok || !mountedRef.current) return;
      if (refitOnReconnectRef.current === win.id) {
        refitOnReconnectRef.current = null;
        refitNativeCropRef.current = false;
        pendingNativeRefitRef.current = null;
      }
      setFittedWindowId((prev) => (prev === win.id ? null : prev));
      if (activeSourceIdRef.current === win.id) {
        const back = await api.switchSource(sid, prevDisplayIdRef.current ?? 'primary');
        if (back.ok && mountedRef.current) {
          setActiveSourceId(back.sourceId);
          setFrameSize({ width: back.width, height: back.height });
        }
      }
      void refreshSources();
    },
    [api, refreshSources]
  );

  const handleLaunchApp = useCallback(
    async (appName: string) => {
      if (!api?.launchApp) return;
      await api.launchApp(appName).catch(() => undefined);
      setTimeout(() => {
        if (mountedRef.current) {
          void refreshSources();
          void refreshApps();
        }
      }, 600);
    },
    [api, refreshApps, refreshSources]
  );

  const handleApplyQuality = useCallback(
    async (patch: Partial<RemoteScreenQualityOptions>) => {
      const next: RemoteScreenQualityOptions = {
        ...qualityOptsRef.current,
        ...patch,
      };
      qualityOptsRef.current = next;
      setQualityOpts(next);
      saveStoredQuality(patch);
      if (modeRef.current !== 'webrtc') relayLimitRef.current.pick(patch);
      const budget = planStreamSize(next, contentDimsRef.current, transformRef.current);
      lastNegotiatedSizeRef.current = budget;
      const sid = sessionIdRef.current;
      if (!sid) return;
      const res = await updateStream(sid, { ...next, ...budget });
      if (res?.ok && mountedRef.current) {
        setFrameSize({ width: res.width, height: res.height });
      }
    },
    [planStreamSize, updateStream]
  );

  const handleScaleModeChange = useCallback((scaleMode: RemoteScreenScaleMode) => {
    keyboardShiftBaseRef.current = null;
    keyboardShiftAppliedHeightRef.current = null;
    writeScreenPref('scale-mode', scaleMode);
    const next = { scaleMode, zoom: 1, panX: 0, panY: 0 };
    transformRef.current = next;
    setTransform(next);
  }, []);

  const handleResetZoom = useCallback(() => {
    keyboardShiftBaseRef.current = null;
    keyboardShiftAppliedHeightRef.current = null;
    const next = { ...transformRef.current, zoom: 1, panX: 0, panY: 0 };
    transformRef.current = next;
    setTransform(next);
  }, []);

  const isStageTransformed = useCallback(() => {
    const cur = transformRef.current;
    return Math.abs(cur.zoom - 1) > 0.01 || Math.abs(cur.panX) > 0.5 || Math.abs(cur.panY) > 0.5;
  }, []);

  const handleToggleAutoViewport = useCallback(
    (enabled: boolean) => {
      autoViewportRef.current = enabled;
      setAutoViewport(enabled);
      writeScreenPref('auto-viewport', String(enabled));
      if (!enabled) {
        // Turning off adaptive cap restores user's full quality ceiling immediately (oriented to current source)
        const sid = sessionIdRef.current;
        const q = qualityOptsRef.current;
        const oriented = orientCeilingForSource(q, contentDimsRef.current);
        lastNegotiatedSizeRef.current = oriented;
        if (sid) {
          void updateStream(sid, { ...q, ...oriented }).then((res) => {
            if (res?.ok && mountedRef.current) {
              setFrameSize({ width: res.width, height: res.height });
            }
          });
        }
      }
    },
    [updateStream]
  );

  const portraitTargetWindow = useMemo(
    () => pickPortraitFocusWindow(sources?.windows ?? [], activeSourceId),
    [activeSourceId, sources?.windows]
  );
  const isPortrait = isPortraitViewport(stageSize.width, stageSize.height);
  const isWindowSource = activeSourceId?.startsWith('window:') ?? false;

  const hostPlatform = sources?.platform ?? 'darwin';
  const wideKeyboard =
    safeArea.screen.width - safeInsets.left - safeInsets.right >= WIDE_KEYBOARD_MIN_PX;
  // macOS（辅助功能）与 Windows（Win32 SetWindowPos / WM_CLOSE）均支持窗口适配与关闭
  const canManageWindows = sources?.platform === 'darwin' || sources?.platform === 'win32';

  const handleTogglePortraitFocus = useCallback(async () => {
    closePanels();
    const sid = sessionIdRef.current;
    if (!sid || !api) return;
    if (isWindowSource) {
      refitOnReconnectRef.current = null;
      refitNativeCropRef.current = false;
      pendingNativeRefitRef.current = null;
      const targetDisplay = prevDisplayIdRef.current ?? 'primary';
      const res = await api.switchSource(sid, targetDisplay);
      if (res.ok && mountedRef.current) {
        setActiveSourceId(res.sourceId);
        setFrameSize({ width: res.width, height: res.height });
        setTransform((prev) => ({ ...prev, zoom: 1, panX: 0, panY: 0 }));
      }
      return;
    }
    if (!portraitTargetWindow) return;
    if (activeSourceIdRef.current?.startsWith('display:')) {
      prevDisplayIdRef.current = activeSourceIdRef.current;
    }
    if (canManageWindows && typeof api.fitWindow === 'function') {
      await handleFitWindow(portraitTargetWindow);
      return;
    }
    const res = await api.switchSource(sid, portraitTargetWindow.id);
    if (res.ok && mountedRef.current) {
      setActiveSourceId(res.sourceId);
      setFrameSize({ width: res.width, height: res.height });
      setTransform({ scaleMode: 'fit', zoom: 1, panX: 0, panY: 0 });
    }
  }, [api, canManageWindows, closePanels, handleFitWindow, isWindowSource, portraitTargetWindow]);

  const handleToggleVirtualDisplay = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || !api || virtualDisplayBusy) return;
    if (!sources?.virtualDisplaySupported && sources?.virtualDisplaySetup === 'install-driver') {
      closePanels();
      addToast({
        type: 'info',
        title: t('Dedicated virtual screen'),
        description: t(
          'Open EnsoCode Settings → Connected Devices on the Windows computer to install the virtual display driver with one click.'
        ),
      });
      return;
    }
    setVirtualDisplayBusy(true);
    const reportFailure = (error?: string) =>
      addToast({ type: 'error', title: t('Dedicated virtual screen'), description: error });
    try {
      if (virtualDisplaySourceId) {
        const res = await api.destroyVirtualDisplay?.(sid);
        if (!mountedRef.current) return;
        if (!res?.ok) {
          reportFailure(res?.error);
          return;
        }
        if (prevDisplayIdRef.current === virtualDisplaySourceId) prevDisplayIdRef.current = null;
        refitOnReconnectRef.current = null;
        reopenVirtualDisplayOnReconnectRef.current = false;
        virtualDisplayShapeRef.current = null;
        setVirtualDisplaySourceId(null);
        setFittedWindowId(null);
        void refreshSources();
        return;
      }
      const { width: viewportWidth, height: viewportHeight } = measureVirtualDisplayViewport();
      const nextShape = viewportWidth > viewportHeight ? 'landscape' : 'portrait';
      const res = await api.ensureVirtualDisplay?.(sid, {
        viewportWidth,
        viewportHeight,
        dpr: window.devicePixelRatio || 1,
        density: virtualDisplayDensityRef.current,
      });
      if (!mountedRef.current) return;
      if (!res?.ok) {
        reportFailure(res?.error);
        return;
      }
      reopenVirtualDisplayOnReconnectRef.current = true;
      virtualDisplayShapeRef.current = nextShape;
      clearKeyboardShiftTracking();
      setVirtualDisplaySourceId(res.sourceId);
      setActiveSourceId(res.sourceId);
      setFrameSize({ width: res.width, height: res.height });
      setTransform({ scaleMode: 'fit', zoom: 1, panX: 0, panY: 0 });
      const q = qualityOptsRef.current;
      const budget = planStreamSize(
        q,
        { width: res.width, height: res.height },
        { scaleMode: 'fit', zoom: 1 }
      );
      if (
        budget.maxWidth !== lastNegotiatedSizeRef.current.maxWidth ||
        budget.maxHeight !== lastNegotiatedSizeRef.current.maxHeight
      ) {
        lastNegotiatedSizeRef.current = budget;
        void updateStream(sid, { ...q, ...budget });
      }
      void refreshSources();
    } catch (err) {
      if (mountedRef.current) reportFailure(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setVirtualDisplayBusy(false);
    }
  }, [
    api,
    clearKeyboardShiftTracking,
    closePanels,
    measureVirtualDisplayViewport,
    planStreamSize,
    refreshSources,
    sources?.virtualDisplaySetup,
    sources?.virtualDisplaySupported,
    t,
    updateStream,
    virtualDisplayBusy,
    virtualDisplaySourceId,
  ]);

  const handleChangeVirtualDisplayDensity = useCallback(
    async (density: VirtualDisplayDensity) => {
      virtualDisplayDensityRef.current = density;
      setVirtualDisplayDensity(density);
      writeScreenPref('virtual-density', density);
      const sid = sessionIdRef.current;
      if (!sid || !api?.ensureVirtualDisplay || !virtualDisplaySourceIdRef.current) return;
      if (virtualDisplayBusy) return;
      setVirtualDisplayBusy(true);
      try {
        const { width: viewportWidth, height: viewportHeight } = measureVirtualDisplayViewport();
        const nextShape = viewportWidth > viewportHeight ? 'landscape' : 'portrait';
        const res = await api.ensureVirtualDisplay(sid, {
          viewportWidth,
          viewportHeight,
          dpr: window.devicePixelRatio || 1,
          density,
        });
        if (!mountedRef.current || sessionIdRef.current !== sid) return;
        if (!res?.ok) {
          addToast({
            type: 'error',
            title: t('Dedicated virtual screen'),
            description: res?.error,
          });
          return;
        }
        virtualDisplayShapeRef.current = nextShape;
        setVirtualDisplaySourceId(res.sourceId);
        setActiveSourceId(res.sourceId);
        setFrameSize({ width: res.width, height: res.height });
        setTransform({ scaleMode: 'fit', zoom: 1, panX: 0, panY: 0 });
        const q = qualityOptsRef.current;
        const budget = planStreamSize(
          q,
          { width: res.width, height: res.height },
          { scaleMode: 'fit', zoom: 1 }
        );
        if (
          budget.maxWidth !== lastNegotiatedSizeRef.current.maxWidth ||
          budget.maxHeight !== lastNegotiatedSizeRef.current.maxHeight
        ) {
          lastNegotiatedSizeRef.current = budget;
          void updateStream(sid, { ...q, ...budget });
        }
        void refreshSources();
      } catch (err) {
        if (mountedRef.current) {
          addToast({
            type: 'error',
            title: t('Dedicated virtual screen'),
            description: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        if (mountedRef.current) setVirtualDisplayBusy(false);
      }
    },
    [
      api,
      measureVirtualDisplayViewport,
      planStreamSize,
      refreshSources,
      t,
      updateStream,
      virtualDisplayBusy,
    ]
  );

  // 专属虚拟屏启用时，横竖屏旋转后自动按新安全区尺寸热重塑虚拟屏，消除黑边
  useEffect(() => {
    if (!virtualDisplaySourceId) {
      virtualDisplayShapeRef.current = null;
      return;
    }
    if (!fullScreenShape) return;
    if (virtualDisplayShapeRef.current === null) {
      virtualDisplayShapeRef.current = fullScreenShape;
      return;
    }
    if (
      phase !== 'live' ||
      minimized ||
      !api?.ensureVirtualDisplay ||
      virtualDisplayBusy ||
      virtualDisplayShapeRef.current === fullScreenShape
    ) {
      return;
    }
    const timer = setTimeout(() => {
      const sid = sessionIdRef.current;
      const size = edgeToEdgeSizeRef.current ?? fullScreenSizeRef.current;
      if (!mountedRef.current || !sid || !size || size.width <= 0 || size.height <= 0) return;
      if (virtualDisplaySourceIdRef.current !== virtualDisplaySourceId) return;
      const shape = size.width > size.height ? 'landscape' : 'portrait';
      if (virtualDisplayShapeRef.current === shape) return;
      virtualDisplayShapeRef.current = shape;
      setVirtualDisplayBusy(true);
      void api
        .ensureVirtualDisplay?.(sid, {
          viewportWidth: size.width,
          viewportHeight: size.height,
          dpr: window.devicePixelRatio || 1,
          density: virtualDisplayDensityRef.current,
        })
        .then((res) => {
          if (!mountedRef.current || sessionIdRef.current !== sid) return;
          if (res?.ok) {
            setVirtualDisplaySourceId(res.sourceId);
            setActiveSourceId(res.sourceId);
            setFrameSize({ width: res.width, height: res.height });
            setTransform({ scaleMode: 'fit', zoom: 1, panX: 0, panY: 0 });
            void refreshSources();
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (mountedRef.current) setVirtualDisplayBusy(false);
        });
    }, ADAPTIVE_RESIZE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [
    api,
    fullScreenShape,
    minimized,
    phase,
    refreshSources,
    virtualDisplayBusy,
    virtualDisplaySourceId,
  ]);

  const handleMoveWindowToVirtual = useCallback(
    async (windowId: string) => {
      const sid = sessionIdRef.current;
      if (!sid || !api?.moveWindowToVirtualDisplay) return;
      const res = await api
        .moveWindowToVirtualDisplay(sid, windowId)
        .catch((err) => ({ ok: false as const, error: String(err), reason: undefined }));
      if (!mountedRef.current) return;
      if (!res.ok) {
        addToast({
          type: 'error',
          title: t('Move to this screen'),
          description: moveWindowFailureText(t, res.reason),
        });
      } else {
        if (refitOnReconnectRef.current === windowId) {
          refitOnReconnectRef.current = null;
          refitNativeCropRef.current = false;
          pendingNativeRefitRef.current = null;
        }
        setFittedWindowId((prev) => (prev === windowId ? null : prev));
      }
      setOpenPanel((open) => (open === 'source' ? null : open));
      void refreshSources();
    },
    [api, refreshSources, t]
  );

  const handleManualRefresh = useCallback(() => {
    const sid = sessionIdRef.current;
    if (!sid || !api) {
      void connect();
      return;
    }
    freezeWatchRef.current.resume(Date.now());
    setFreezeStatus('healthy');
    if (modeRef.current === 'webrtc') {
      teardownPeer(true, 'manual-refresh');
      requestWebRtcUpgrade(sid);
    } else {
      retryVideoSoon();
    }
    void api.nudge?.(sid).catch(() => undefined);
  }, [api, connect, requestWebRtcUpgrade, retryVideoSoon, teardownPeer]);

  const mapPointer = useCallback(
    (clientX: number, clientY: number) => {
      const rect = stageRef.current?.getBoundingClientRect();
      if (!rect) return { fx: 0.5, fy: 0.5, inside: false };
      const mapped = clientPointToNormalizedTransformed(
        clientX,
        clientY,
        { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        contentDims.width,
        contentDims.height,
        transformRef.current
      );
      // 放大后画面会铺到安全区以外，那里也能点
      const picture = computeStageRenderedRect(
        rect.width,
        rect.height,
        contentDims.width,
        contentDims.height,
        transformRef.current
      );
      const x = clientX - rect.left - picture.left;
      const y = clientY - rect.top - picture.top;
      return {
        ...mapped,
        inside: x >= 0 && x <= picture.width && y >= 0 && y <= picture.height,
      };
    },
    [contentDims.height, contentDims.width]
  );

  const queueScroll = useCallback(
    (scroll: ScrollDelta) => scrollSender.push(scroll),
    [scrollSender]
  );

  /** 手一停：把还没发的位移立刻发完，并让电脑马上补一帧，别等下一拍采集 */
  const endScrollBurst = useCallback(() => {
    scrollSender.flush();
    const sid = sessionIdRef.current;
    // 中继按额度发帧，插一帧就超预算；直连的图片随手一拍即可
    if (sid && !relayLimitRef.current.active) void api?.nudge?.(sid).catch(() => undefined);
  }, [api, scrollSender]);

  /** 手指没落在画面上时往哪滚 */
  const offPictureSpot = useCallback(
    () => (trackpadMode ? cursorRef.current : (lastSpotRef.current ?? PICTURE_CENTER)),
    [trackpadMode]
  );

  const stopInertiaLoop = useCallback(() => {
    scrollSender.cancel();
    if (inertiaRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(inertiaRafRef.current);
      inertiaRafRef.current = null;
    }
  }, [scrollSender.cancel]);

  const dispatchGestureEmissions = useCallback(
    (emissions: readonly TouchGestureEmit[]) => {
      for (const item of emissions) {
        switch (item.kind) {
          case 'tap':
            sendInput({
              kind: 'tap',
              fx: item.fx,
              fy: item.fy,
              ...(modifiers.length > 0 ? { modifiers } : {}),
            });
            showRipple(item.fx, item.fy, 'tap');
            if (modifiers.length > 0) consumeModifiers();
            break;
          case 'doubleTap':
            if (isStageTransformed()) {
              handleResetZoom();
              showRipple(item.fx, item.fy, 'tap');
              break;
            }
            sendInput({
              kind: 'doubleTap',
              fx: item.fx,
              fy: item.fy,
              ...(modifiers.length > 0 ? { modifiers } : {}),
            });
            showRipple(item.fx, item.fy, 'tap');
            if (modifiers.length > 0) consumeModifiers();
            break;
          case 'rightClick':
            sendInput({
              kind: 'rightClick',
              fx: item.fx,
              fy: item.fy,
              ...(modifiers.length > 0 ? { modifiers } : {}),
            });
            showRipple(item.fx, item.fy, 'rightClick');
            if (modifiers.length > 0) consumeModifiers();
            break;
          case 'scroll':
            queueScroll({ fx: item.fx, fy: item.fy, dx: item.dx, dy: item.dy });
            break;
          case 'dragStart':
            dragSender.start(item);
            break;
          case 'dragMove':
            dragSender.move(item);
            break;
          case 'dragEnd':
            dragSender.end(item);
            break;
        }
      }
    },
    [
      consumeModifiers,
      dragSender,
      handleResetZoom,
      isStageTransformed,
      modifiers,
      queueScroll,
      sendInput,
      showRipple,
    ]
  );

  const startInertiaLoop = useCallback(() => {
    if (typeof requestAnimationFrame !== 'function') return;
    const step = (ts: number) => {
      if (!mountedRef.current) {
        inertiaRafRef.current = null;
        return;
      }
      const res = touchGestureRef.current.stepInertia(ts);
      if (res.emitted.length > 0) {
        dispatchGestureEmissions(res.emitted);
      }
      if (res.active) {
        inertiaRafRef.current = requestAnimationFrame(step);
      } else {
        inertiaRafRef.current = null;
        endScrollBurst();
      }
    };
    inertiaRafRef.current = requestAnimationFrame(step);
  }, [dispatchGestureEmissions, endScrollBurst]);

  // 每次触摸移动都重渲染整个控屏界面会让光标晚一帧，所以直接改它的位置
  const placeCursor = useCallback(() => {
    const dot = cursorDotRef.current;
    if (!dot) return;
    const { x, y } = normalizedToTransformedPosition(
      cursorRef.current.fx,
      cursorRef.current.fy,
      stageSizeRef.current.width,
      stageSizeRef.current.height,
      contentDimsRef.current.width,
      contentDimsRef.current.height,
      transformRef.current
    );
    dot.style.left = `${x}px`;
    dot.style.top = `${y}px`;
  }, []);
  useLayoutEffect(placeCursor);

  const moveCursor = useCallback(
    (point: CursorPoint) => {
      cursorRef.current = point;
      placeCursor();
    },
    [placeCursor]
  );
  moveCursorRef.current = moveCursor;

  /** 画面朝光标移一步，返回是否还差一段。每轴走 reach 像素，或 elapsedMs 里该滑的那么多，取大的 */
  const stepTowardCursor = useCallback(
    (elapsedMs: number, reachX = 0, reachY = 0) => {
      const stage = stageSizeRef.current;
      const content = contentDimsRef.current;
      const size = [stage.width, stage.height, content.width, content.height] as const;
      const { dx, dy } = cursorFollowGap(
        cursorRef.current,
        CURSOR_FOLLOW_MARGIN_PX,
        ...size,
        transformRef.current
      );
      if (dx === 0 && dy === 0) return false;
      const step = (gap: number, reach: number) => {
        const far = Math.abs(gap);
        if (far <= 0.5) return gap;
        const slid = Math.min(
          far * (1 - Math.exp(-elapsedMs / CURSOR_FOLLOW_GLIDE_MS)),
          elapsedMs * CURSOR_FOLLOW_MAX_PX_PER_MS
        );
        return Math.sign(gap) * Math.min(far, Math.max(reach, slid));
      };
      const stepX = step(dx, reachX);
      const stepY = step(dy, reachY);
      if (stepX !== 0 || stepY !== 0) {
        const next = applyPanDelta(transformRef.current, stepX, stepY, ...size);
        transformRef.current = next;
        // 和光标在同一帧里动；等 React 重渲染会晚一帧，光标看着就在抖
        const { left, top } = computeStageRenderedRect(...size, next);
        for (const layer of [imgRef.current, videoRef.current]) {
          if (!layer) continue;
          layer.style.left = `${left}px`;
          layer.style.top = `${top}px`;
        }
        placeCursor();
        setTransform((prev) => ({ ...prev, panX: next.panX, panY: next.panY }));
      }
      return stepX !== dx || stepY !== dy;
    },
    [placeCursor]
  );

  /** 光标刚走了这么多像素：画面跟着走同样多，还不够的（光标本来就在外面）再滑过去 */
  const followCursor = useCallback(
    (movedX = 0, movedY = 0) => {
      const short = stepTowardCursor(0, Math.abs(movedX), Math.abs(movedY));
      if (!short || followRafRef.current !== null) return;
      let last = performance.now();
      const glide = (now: number) => {
        const elapsedMs = Math.max(0, now - last);
        last = now;
        followRafRef.current = stepTowardCursor(elapsedMs) ? requestAnimationFrame(glide) : null;
      };
      followRafRef.current = requestAnimationFrame(glide);
    },
    [stepTowardCursor]
  );

  const forgetPress = useCallback(() => {
    const cur = pointerDownRef.current;
    if (cur?.cursorBefore) moveCursor(cur.cursorBefore);
    if (cur?.timer) clearTimeout(cur.timer);
    if (cur?.holdTimer) clearTimeout(cur.holdTimer);
    pointerDownRef.current = null;
    setLongPressDragReady(false);
  }, [moveCursor]);

  /** 这次按下作废：电脑上按着的键也一起松开 */
  const clearPointerState = useCallback(() => {
    dragSender.cancel();
    forgetPress();
  }, [dragSender, forgetPress]);

  const isPictureOverflowing = useCallback(() => {
    const rect = stageRef.current?.getBoundingClientRect();
    return (
      rect !== undefined &&
      canPanStage(
        rect.width,
        rect.height,
        contentDims.width,
        contentDims.height,
        transformRef.current
      )
    );
  }, [contentDims.height, contentDims.width]);

  const currentPair = useCallback((): FingerPair | null => {
    const [first, second] = activePointersRef.current.values();
    return first && second ? [{ ...first }, { ...second }] : null;
  }, []);

  const startPairScroll = useCallback(() => {
    const pair = pairRef.current;
    if (!pair) return;
    const middle = fingerMiddle(pair.start);
    const mapped = mapPointer(middle.x, middle.y);
    const { fx, fy } = trackpadMode || !mapped.inside ? offPictureSpot() : mapped;
    touchGestureRef.current.pointerDown({
      pointerId: PAIR_POINTER_ID,
      ...middle,
      fx,
      fy,
      mode: 'touch',
      now: performance.now(),
      scrollOnly: true,
    });
  }, [mapPointer, offPictureSpot, trackpadMode]);

  const beginPair = useCallback(() => {
    const start = currentPair();
    if (!start) return;
    pairRef.current = { start, startTransform: transformRef.current };
    if (twoFingerRef.current?.kind === 'scroll') startPairScroll();
  }, [currentPair, startPairScroll]);

  const applyPairMove = useCallback(() => {
    const gesture = twoFingerRef.current;
    const pair = pairRef.current;
    const now = currentPair();
    const rect = stageRef.current?.getBoundingClientRect();
    if (!gesture || !pair || !now || !rect) return;
    const middle = fingerMiddle(now);

    if (gesture.kind === 'undecided') {
      gesture.moved.clear();
      if (isPictureOverflowing()) {
        if (gesture.travelPx < TWO_FINGER_SLOP_PX) return;
        gesture.kind = 'local';
      } else {
        const verdict = judgeTwoFingers(pair.start, now);
        if (!verdict) return;
        gesture.kind = verdict === 'slide' ? 'scroll' : 'local';
        if (gesture.kind === 'scroll') startPairScroll();
      }
    }

    if (gesture.kind === 'scroll') {
      const { emitted } = touchGestureRef.current.pointerMove({
        pointerId: PAIR_POINTER_ID,
        ...middle,
        fx: 0,
        fy: 0,
        now: performance.now(),
      });
      dispatchGestureEmissions(emitted);
      return;
    }

    const startMiddle = fingerMiddle(pair.start);
    const next = applyPinchGesture({
      startTransform: pair.startTransform,
      container: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      contentW: contentDims.width,
      contentH: contentDims.height,
      startDistance: Math.max(1, fingerDistance(pair.start)),
      currentDistance: Math.max(1, fingerDistance(now)),
      startMidX: startMiddle.x,
      startMidY: startMiddle.y,
      currentMidX: middle.x,
      currentMidY: middle.y,
    });
    hideKeyboardHint();
    transformRef.current = next;
    setTransform(next);
  }, [
    contentDims.height,
    contentDims.width,
    currentPair,
    dispatchGestureEmissions,
    hideKeyboardHint,
    isPictureOverflowing,
    startPairScroll,
  ]);

  const moveFinger = useCallback(
    (pointerId: number, x: number, y: number) => {
      const finger = activePointersRef.current.get(pointerId);
      if (!finger) return;
      const gesture = twoFingerRef.current;
      // 浏览器逐根手指报移动，只到了一根时间距是假的。等两根都报过再判定；
      // 同一根又报一次，说明另一根这一轮没动
      if (gesture?.kind === 'undecided' && gesture.moved.has(pointerId)) applyPairMove();
      finger.x = x;
      finger.y = y;
      finger.travelPx = Math.max(finger.travelPx, Math.hypot(x - finger.downX, y - finger.downY));
      if (!gesture) return;
      gesture.travelPx = Math.max(gesture.travelPx, finger.travelPx);
      gesture.moved.add(pointerId);
      if (gesture.kind !== 'undecided' || gesture.moved.size >= 2) applyPairMove();
    },
    [applyPairMove]
  );

  const tapWithTwoFingers = useCallback(
    ({ tap, travelPx }: TwoFingerGesture) => {
      if (!tap || !isTwoFingerTap({ travelPx, heldMs: performance.now() - tap.at })) return;
      const at = trackpadMode ? { ...cursorRef.current, inside: true } : mapPointer(tap.x, tap.y);
      if (at.inside) dispatchGestureEmissions([{ kind: 'rightClick', fx: at.fx, fy: at.fy }]);
    },
    [dispatchGestureEmissions, mapPointer, trackpadMode]
  );

  const liftFinger = useCallback(
    (pointerId: number, cancelled = false) => {
      staleFingersRef.current.delete(pointerId);
      const pair = currentPair();
      if (!activePointersRef.current.delete(pointerId)) return;
      const left = activePointersRef.current.size;
      const gesture = twoFingerRef.current;
      if (!gesture) return;
      if (cancelled) gesture.tap = null;
      if (gesture.kind === 'scroll' && pair && left < 2 && !cancelled) {
        const wasScrolling = touchGestureRef.current.getSnapshot().phase === 'scrolling';
        const { snapshot } = touchGestureRef.current.pointerUp({
          pointerId: PAIR_POINTER_ID,
          ...fingerMiddle(pair),
          fx: 0,
          fy: 0,
          now: performance.now(),
        });
        if (snapshot.inertiaActive) startInertiaLoop();
        else if (wasScrolling) endScrollBurst();
      }
      if (left >= 2) beginPair();
      else pairRef.current = null;
      if (left > 0) return;
      twoFingerRef.current = null;
      if (gesture.kind === 'undecided') tapWithTwoFingers(gesture);
    },
    [beginPair, currentPair, endScrollBurst, startInertiaLoop, tapWithTwoFingers]
  );

  const applySinglePointerMove = useCallback(
    (cur: NonNullable<typeof pointerDownRef.current>, { x, y, at }: PointerSample) => {
      const dist = Math.hypot(x - cur.startX, y - cur.startY);
      const threshold = cur.mouse ? MOUSE_DRAG_THRESHOLD_PX : DRAG_THRESHOLD_PX;
      const firstMove = !cur.moved && dist >= threshold;
      if (firstMove) {
        cur.moved = true;
        hideKeyboardHint();
        if (cur.timer) {
          clearTimeout(cur.timer);
          cur.timer = null;
        }
        // 鼠标没有第二根手指，放大后仍靠按住拖来平移
        if (
          cur.mouse &&
          cur.pointerMode !== 'trackpad' &&
          !touchGestureRef.current.getSnapshot().longPressActive &&
          isPictureOverflowing()
        ) {
          cur.panning = true;
          touchGestureRef.current.cancel();
        }
      }
      if (cur.pointerMode === 'touch' && !cur.panning) {
        const pointerId = Number.isFinite(cur.pointerId) ? cur.pointerId : 0;
        const mapped = mapPointer(x, y);
        cur.lastX = x;
        cur.lastY = y;
        const res = touchGestureRef.current.pointerMove({
          pointerId,
          x,
          y,
          fx: mapped.fx,
          fy: mapped.fy,
          now: at,
        });
        setLongPressDragReady(res.snapshot.longPressActive);
        if (res.emitted.length > 0) {
          dispatchGestureEmissions(res.emitted);
        }
        return;
      }
      if (!cur.moved || cur.longPressed) return;

      if (cur.panning) {
        const rect = stageRef.current?.getBoundingClientRect();
        if (!rect) return;
        const dx = x - cur.lastX;
        const dy = y - cur.lastY;
        cur.lastX = x;
        cur.lastY = y;
        const next = applyPanDelta(
          transformRef.current,
          dx,
          dy,
          rect.width,
          rect.height,
          contentDims.width,
          contentDims.height
        );
        transformRef.current = next;
        setTransform(next);
        return;
      }

      if (cur.pointerMode === 'trackpad') {
        const rect = stageRef.current?.getBoundingClientRect();
        // 按画面在手机上的实际大小换算：横竖一样快，放大后也不会更快
        const picture = computeStageRenderedRect(
          Math.max(1, rect?.width ?? 320),
          Math.max(1, rect?.height ?? 240),
          contentDims.width,
          contentDims.height,
          transformRef.current
        );
        const dx = ((x - cur.lastX) * TRACKPAD_GAIN) / Math.max(1, picture.width);
        const dy = ((y - cur.lastY) * TRACKPAD_GAIN) / Math.max(1, picture.height);
        cur.lastX = x;
        cur.lastY = y;
        const next = {
          fx: clamp01(cursorRef.current.fx + dx),
          fy: clamp01(cursorRef.current.fy + dy),
        };
        const { fx: fromFx, fy: fromFy } = cursorRef.current;
        moveCursor(next);
        // 还在等第二根手指时画面先不动，免得和双指手势抢
        if (!cur.cursorBefore) {
          moveSender.push(next);
          followCursor((next.fx - fromFx) * picture.width, (next.fy - fromFy) * picture.height);
        }
      } else {
        const mapped = mapPointer(x, y);
        cur.lastX = x;
        cur.lastY = y;
        if (firstMove) dragSender.start({ fx: cur.startFx, fy: cur.startFy });
        dragSender.move(mapped);
      }
    },
    [
      contentDims.height,
      contentDims.width,
      dispatchGestureEmissions,
      dragSender,
      followCursor,
      hideKeyboardHint,
      isPictureOverflowing,
      mapPointer,
      moveCursor,
      moveSender,
    ]
  );

  const releaseHeldMoves = useCallback(
    (cur: NonNullable<typeof pointerDownRef.current>) => {
      const held = cur.heldMoves;
      cur.heldMoves = null;
      if (cur.holdTimer) clearTimeout(cur.holdTimer);
      cur.holdTimer = null;
      for (const sample of held ?? []) applySinglePointerMove(cur, sample);
      const cursorHeld = cur.cursorBefore !== null;
      cur.cursorBefore = null;
      if (cursorHeld && cur.moved) {
        moveSender.push(cursorRef.current);
        followCursor();
      }
    },
    [applySinglePointerMove, followCursor, moveSender]
  );

  const handleStagePointerDown = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      // 用户交互时自动解锁可能被浏览器 autoplay 拦截的远端音频播放
      const audio = audioRef.current;
      if (remoteAudioRef.current && audio?.srcObject && (audio.paused || audio.muted)) {
        audio.muted = false;
        audio.volume = 1;
        void audio.play().catch(() => undefined);
      }
      if (ev.isPrimary !== false) staleFingersRef.current.clear();
      if (phase !== 'live' || openPanel !== null || staleFingersRef.current.size > 0) {
        staleFingersRef.current.add(ev.pointerId);
        return;
      }
      const mouse = ev.pointerType === 'mouse';
      // 放大后的画面要靠鼠标按住拖来平移，那时仍按所选的触控方式
      const pressMode = mouse && !isPictureOverflowing() ? 'pointer' : pointerMode;
      if (pressMode === 'trackpad') cursorDot.touch(ev.clientX, ev.clientY);
      const stoppedInertia = inertiaRafRef.current !== null;
      stopInertiaLoop();
      if (ev.button === 2) {
        const mapped = mapPointer(ev.clientX, ev.clientY);
        if (mapped.inside) {
          sendInput({
            kind: 'rightClick',
            fx: mapped.fx,
            fy: mapped.fy,
            ...(modifiers.length > 0 ? { modifiers } : {}),
          });
          showRipple(mapped.fx, mapped.fy, 'rightClick');
        }
        return;
      }
      try {
        ev.currentTarget.setPointerCapture?.(ev.pointerId);
      } catch {}

      const at = performance.now();
      const fingers = activePointersRef.current;
      if (fingers.size === 0) firstTouchRef.current = { at, stoppedInertia };
      fingers.set(ev.pointerId, {
        x: ev.clientX,
        y: ev.clientY,
        downX: ev.clientX,
        downY: ev.clientY,
        travelPx: 0,
      });
      const gesture = twoFingerRef.current;
      if (gesture) {
        // 第三根手指，或抬起后又落下的：手势不变，但不会是双指轻点了
        gesture.tap = null;
        if (fingers.size === 2) beginPair();
        return;
      }
      if (fingers.size === 2) {
        stopFollowing();
        clearPointerState();
        touchGestureRef.current.cancel();
        lastTapRef.current = null;
        const [first] = fingers.values();
        const { at: startedAt, stoppedInertia: stopped } = firstTouchRef.current;
        twoFingerRef.current = {
          kind: 'undecided',
          travelPx: first.travelPx,
          moved: new Set(),
          tap: stopped ? null : { x: first.downX, y: first.downY, at: startedAt },
        };
        beginPair();
        return;
      }

      const mapped = mapPointer(ev.clientX, ev.clientY);
      const onBorder = pressMode !== 'trackpad' && !mapped.inside;
      if (onBorder && pressMode !== 'touch') return;

      const { fx: startFx, fy: startFy } =
        pressMode === 'trackpad' || onBorder ? offPictureSpot() : mapped;

      const pointerId = Number.isFinite(ev.pointerId) ? ev.pointerId : 0;
      clearPointerState();
      const now = performance.now();
      if (pressMode === 'touch') {
        touchGestureRef.current.pointerDown({
          pointerId,
          x: ev.clientX,
          y: ev.clientY,
          fx: startFx,
          fy: startFy,
          mode: 'touch',
          now,
          scrollOnly: onBorder,
        });
      }

      const timer = setTimeout(
        () => {
          const cur = pointerDownRef.current;
          if (!cur || cur.pointerId !== ev.pointerId || cur.moved) return;
          // 鼠标有右键，按久了只是还没开始拖
          if (mouse && pressMode === 'pointer') return;
          if (pressMode === 'touch') {
            const res = touchGestureRef.current.onLongPressElapsed(pointerId, performance.now());
            setLongPressDragReady(res.snapshot.longPressActive);
            if (res.emitted.length > 0) {
              dispatchGestureEmissions(res.emitted);
            }
            return;
          }
          cur.longPressed = true;
          sendInput({
            kind: 'rightClick',
            fx: cur.startFx,
            fy: cur.startFy,
            ...(modifiers.length > 0 ? { modifiers } : {}),
          });
          showRipple(cur.startFx, cur.startFy, 'rightClick');
          if (modifiers.length > 0) consumeModifiers();
        },
        pressMode === 'touch' ? DEFAULT_TOUCH_GESTURE_CONFIG.longPressMs : LONG_PRESS_MS
      );

      // 拖拽方式一动就会让电脑按下左键，也要先等等看是不是双指
      const hold = !mouse && (pressMode === 'pointer' || isPictureOverflowing());
      const press: NonNullable<typeof pointerDownRef.current> = {
        pointerId: ev.pointerId,
        mouse,
        pointerMode: pressMode,
        startX: ev.clientX,
        startY: ev.clientY,
        lastX: ev.clientX,
        lastY: ev.clientY,
        startFx,
        startFy,
        moved: false,
        panning: false,
        longPressed: false,
        timer,
        heldMoves: hold && pressMode !== 'trackpad' ? [] : null,
        cursorBefore: hold && pressMode === 'trackpad' ? cursorRef.current : null,
        holdTimer: hold ? setTimeout(() => releaseHeldMoves(press), SECOND_FINGER_WAIT_MS) : null,
      };
      pointerDownRef.current = press;
    },
    [
      beginPair,
      clearPointerState,
      consumeModifiers,
      cursorDot,
      dispatchGestureEmissions,
      isPictureOverflowing,
      mapPointer,
      modifiers,
      offPictureSpot,
      openPanel,
      phase,
      pointerMode,
      releaseHeldMoves,
      sendInput,
      showRipple,
      stopFollowing,
      stopInertiaLoop,
    ]
  );

  const handleStagePointerUp = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      const twoFingers = twoFingerRef.current !== null;
      liftFinger(ev.pointerId);
      if (twoFingers) return;

      const cur = pointerDownRef.current;
      if (!cur || cur.pointerId !== ev.pointerId) return;
      releaseHeldMoves(cur);
      forgetPress();
      if (cur.longPressed || cur.panning) return;

      if (cur.pointerMode === 'touch') {
        const pointerId = Number.isFinite(ev.pointerId) ? ev.pointerId : 0;
        const mapped = mapPointer(ev.clientX, ev.clientY);
        const wasScrolling = touchGestureRef.current.getSnapshot().phase === 'scrolling';
        const res = touchGestureRef.current.pointerUp({
          pointerId,
          x: ev.clientX,
          y: ev.clientY,
          fx: mapped.fx,
          fy: mapped.fy,
          now: performance.now(),
        });
        if (res.emitted.length > 0) {
          dispatchGestureEmissions(res.emitted);
        }
        if (res.snapshot.inertiaActive) {
          startInertiaLoop();
        } else if (wasScrolling) {
          endScrollBurst();
        }
        return;
      }

      if (cur.moved) {
        if (cur.pointerMode === 'trackpad') moveSender.flush();
        else dragSender.end(mapPointer(ev.clientX, ev.clientY));
        return;
      }

      if (firstTouchRef.current.stoppedInertia) return;
      const fx = cur.pointerMode === 'trackpad' ? cursorRef.current.fx : cur.startFx;
      const fy = cur.pointerMode === 'trackpad' ? cursorRef.current.fy : cur.startFy;
      const now = Date.now();
      const prevTap = lastTapRef.current;
      const isDouble =
        prevTap !== null &&
        now - prevTap.at <= DOUBLE_TAP_MS &&
        Math.hypot(ev.clientX - prevTap.x, ev.clientY - prevTap.y) <= 24;

      if (isDouble) {
        lastTapRef.current = null;
        if (isStageTransformed()) {
          handleResetZoom();
          showRipple(fx, fy, 'tap');
          if (modifiers.length > 0) consumeModifiers();
          return;
        }
        sendInput({
          kind: 'doubleTap',
          fx,
          fy,
          ...(modifiers.length > 0 ? { modifiers } : {}),
        });
      } else {
        lastTapRef.current = { at: now, x: ev.clientX, y: ev.clientY };
        sendInput({
          kind: 'tap',
          fx,
          fy,
          ...(modifiers.length > 0 ? { modifiers } : {}),
        });
      }
      showRipple(fx, fy, 'tap');
      if (modifiers.length > 0) consumeModifiers();
    },
    [
      consumeModifiers,
      dispatchGestureEmissions,
      dragSender,
      endScrollBurst,
      forgetPress,
      handleResetZoom,
      isStageTransformed,
      liftFinger,
      mapPointer,
      modifiers,
      moveSender,
      releaseHeldMoves,
      sendInput,
      showRipple,
      startInertiaLoop,
    ]
  );

  const handleStagePointerMove = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      moveFinger(ev.pointerId, ev.clientX, ev.clientY);
      if (trackpadMode && twoFingerRef.current) cursorDot.busy();
      const cur = pointerDownRef.current;
      const mouseUp = ev.pointerType === 'mouse' && ev.buttons === 0;
      if (!cur) {
        if (!mouseUp || phase !== 'live' || openPanel !== null) return;
        const { inside, fx, fy } = mapPointer(ev.clientX, ev.clientY);
        if (!inside) return;
        if (trackpadMode) moveCursor({ fx, fy });
        moveSender.push({ fx, fy });
        return;
      }
      if (cur.pointerId !== ev.pointerId) return;
      if (mouseUp) {
        // 松开时浏览器没告诉我们（如被系统弹窗截走）
        handleStagePointerUp(ev);
        return;
      }
      const sample = { x: ev.clientX, y: ev.clientY, at: performance.now() };
      if (cur.heldMoves) cur.heldMoves.push(sample);
      else applySinglePointerMove(cur, sample);
      if (cur.pointerMode === 'trackpad') cursorDot.move(sample.x, sample.y);
    },
    [
      applySinglePointerMove,
      cursorDot,
      handleStagePointerUp,
      mapPointer,
      moveCursor,
      moveFinger,
      moveSender,
      openPanel,
      phase,
      trackpadMode,
    ]
  );

  const handleStagePointerCancel = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      liftFinger(ev.pointerId, true);
      touchGestureRef.current.cancel();
      clearPointerState();
    },
    [clearPointerState, liftFinger]
  );

  const handleStageWheel = useCallback(
    (ev: ReactWheelEvent<HTMLDivElement>) => {
      if (phase !== 'live' || minimized || openPanel !== null) return;
      const rect = stageRef.current?.getBoundingClientRect();
      if (!rect) return;
      if (ev.ctrlKey || ev.metaKey) {
        stopFollowing();
        const factor = Math.exp(-ev.deltaY * 0.004);
        const next = applyPinchGesture({
          startTransform: transformRef.current,
          container: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
          contentW: contentDims.width,
          contentH: contentDims.height,
          startDistance: 100,
          currentDistance: 100 * factor,
          startMidX: ev.clientX,
          startMidY: ev.clientY,
          currentMidX: ev.clientX,
          currentMidY: ev.clientY,
        });
        transformRef.current = next;
        setTransform(next);
        return;
      }
      const mapped = mapPointer(ev.clientX, ev.clientY);
      if (!mapped.inside) return;
      // 滚轮一停就发完；连转时按帧合并，位移一格都不丢
      queueScroll({
        fx: mapped.fx,
        fy: mapped.fy,
        dx: Math.round(-ev.deltaX),
        dy: Math.round(-ev.deltaY),
      });
    },
    [
      contentDims.height,
      contentDims.width,
      mapPointer,
      minimized,
      openPanel,
      phase,
      queueScroll,
      stopFollowing,
    ]
  );

  const readNetwork = async () => {
    const sid = sessionIdRef.current;
    if (phase !== 'live' || !sid) return null;
    if (mode === 'native' && nativeClientRef.current) {
      const nativePeer = nativeClientRef.current.getPeer();
      const stats = nativeClientRef.current.getStatsSnapshot();
      const base = nativePeer ? await readPeerSnapshot(nativePeer) : null;
      return {
        line: nativePeer ?? sid,
        snapshot: {
          counters: {
            stream: 'webrtc' as const,
            at: Date.now(),
            bytes: stats.bytes,
            frames: stats.frames,
            processingSeconds: stats.totalDecodeSeconds,
            packetsReceived: null,
            packetsLost: null,
          },
          rttMs: base?.rttMs ?? null,
          frameSize: stats.size ?? videoSize,
          codec: stats.codec ? `${stats.codec} · Native` : 'Native',
          path: base?.path ?? null,
        },
      };
    }
    const pc = mode === 'webrtc' ? pcRef.current : null;
    if (pc) return { line: pc, snapshot: await readPeerSnapshot(pc) };
    return {
      line: sid,
      snapshot: jpegSnapshot({
        frames: jpegReceivedRef.current.frames,
        // 切源后手里可能还是旧源的画面；中继上静止时新画面只来一次，不能靠清空再等
        frameSize:
          jpegReceivedRef.current.sourceId === activeSourceIdRef.current
            ? jpegReceivedRef.current.size
            : null,
        link: remoteLink,
      }),
    };
  };

  const activeSourceLabel = useMemo(() => {
    if (!sources || !activeSourceId) return t('Desktop');
    if (virtualDisplaySourceId && activeSourceId === virtualDisplaySourceId) {
      return t('Virtual screen');
    }
    return activeSource ? screenSourceLabel(activeSource, t) : t('Desktop');
  }, [activeSource, activeSourceId, sources, t, virtualDisplaySourceId]);

  const renderedRect = useMemo(
    () =>
      computeStageRenderedRect(
        stageSize.width,
        stageSize.height,
        contentDims.width,
        contentDims.height,
        transform
      ),
    [contentDims.height, contentDims.width, stageSize.height, stageSize.width, transform]
  );

  const mediaStyle = useMemo(
    () =>
      !minimized && renderedRect.width > 0 && renderedRect.height > 0
        ? {
            left: renderedRect.left,
            top: renderedRect.top,
            width: renderedRect.width,
            height: renderedRect.height,
            // Tailwind preflight 给 img/video 定了 max-width: 100%，不解除就放不大
            maxWidth: 'none',
            objectFit: 'fill' as const,
          }
        : undefined,
    [minimized, renderedRect.height, renderedRect.left, renderedRect.top, renderedRect.width]
  );

  const ripplePos = useMemo(
    () =>
      tapFeedback
        ? normalizedToTransformedPosition(
            tapFeedback.fx,
            tapFeedback.fy,
            stageSize.width,
            stageSize.height,
            contentDims.width,
            contentDims.height,
            transform
          )
        : null,
    [
      contentDims.height,
      contentDims.width,
      stageSize.height,
      stageSize.width,
      tapFeedback,
      transform,
    ]
  );

  const hintY = keyboardHint.at && renderedRect.top + keyboardHint.at.fy * renderedRect.height;

  const secureOverlayVisible = secureDesktopActive && secureDesktopFrameReady && frameSrc !== null;
  const videoVisible = mode === 'webrtc' && !secureOverlayVisible;
  const nativeVisible = mode === 'native' && !secureOverlayVisible;
  const liveStreamVisible = videoVisible || nativeVisible;
  // WebRTC / Native 视频自己连，和手机隧道各走各的；只有 JPEG 才跟着隧道走
  const tunnelRoute = remoteLink?.state === 'online' ? remoteLink.transport : null;
  const route = videoVisible ? videoRoute : nativeVisible ? (videoRoute ?? 'direct') : tunnelRoute;
  // 画面正经中继的 JPEG 才受限；直连视频流时隧道走哪条都不影响
  const relayed = route === 'relay' && !liveStreamVisible ? relayLimit.active : undefined;
  const relayRaised = relayed !== undefined && relayed.kbps > REMOTE_SCREEN_RELAY_LIMIT.kbps;
  const protocolLabel = nativeVisible ? 'Native' : videoVisible ? 'WebRTC' : 'JPEG';
  const routeLabel = route && (route === 'direct' ? t('Direct link') : t('Via relay'));
  const relayNote =
    relayed &&
    t(
      relayRaised
        ? 'Going through the relay. Raised to at most {{resolution}}, {{fps}} fps and {{mbps}} Mbps on average, for this connection only.'
        : 'Going through the relay. To save data it is held to {{resolution}}, {{fps}} fps and {{mbps}} Mbps on average. Your own choice comes back on a direct link.',
      {
        resolution: resolutionShortLabel(Math.min(qualityOpts.maxWidth, relayed.maxWidth)),
        fps: Math.min(qualityOpts.fps, relayed.fps),
        mbps: relayed.kbps / 1000,
      }
    );
  const linkLabel = relayed
    ? t(relayRaised ? 'Relay · High' : 'Relay · Saver')
    : routeLabel
      ? `${protocolLabel} · ${routeLabel}`
      : protocolLabel;
  const routeHint =
    route &&
    (route === 'direct'
      ? t('Picture goes straight from the remote computer to this device')
      : t('Picture passes through the relay server'));
  // 时长要短于 ADAPTIVE_RESIZE_DEBOUNCE_MS，停稳后才换流尺寸
  const toolbarMotion =
    'transition-[translate,opacity,visibility] duration-200 ease-out motion-reduce:transition-none';
  const keysReachDesktop = phase === 'live' && !linkDown && !hostLocked;
  const stuck = phase === 'live' && freezeStatus === 'frozen';
  const compactLink: ScreenLinkState =
    !keysReachDesktop || stuck ? 'trouble' : (route ?? 'unknown');
  const compactLinkLabel =
    phase === 'connecting'
      ? t('Connecting…')
      : phase === 'live' && hostLocked
        ? t(HOST_LOCKED_TEXT)
        : !keysReachDesktop
          ? t('Disconnected')
          : stuck
            ? t('Recovering stream…')
            : linkLabel;
  const qualityLabel = `${resolutionShortLabel(qualityOpts.maxWidth)}·${qualityOpts.fps}`;
  const scaleLabel = { fit: t('Fit'), fill: t('Fill'), original: '1:1' }[transform.scaleMode];
  const openSourcePanel = (toggle: () => void) => {
    void refreshSources();
    void refreshApps();
    toggle();
  };
  /** 小菜单里的一项：先收菜单，再做事 */
  const fromMenu = (run: () => void) => () => {
    closePanels();
    run();
  };
  const openKeyboard = () => {
    setKeyboardOpen(true);
    // 键盘条已经在，只是软键盘被系统收掉了：iOS 只认手指抬起时的聚焦
    document
      .querySelector<HTMLInputElement>('[data-enso="screen-live-input"]')
      ?.focus({ preventScroll: true });
  };
  const scrollStripAvailable = phase === 'live' && !hostLocked;
  const chooseScrollStrip = (next: boolean) => {
    setScrollStripOn(next);
    writeScreenPref('scroll-strip', String(next));
  };
  const chooseLowLatency = (next: boolean) => {
    setLowLatency(next);
    writeScreenPref('low-latency', String(next));
  };
  const stutter = useStutterHint({
    videoRef,
    peerRef: pcRef,
    watching:
      lowLatency &&
      mode === 'webrtc' &&
      phase === 'live' &&
      !minimized &&
      !pageHidden &&
      !linkDown &&
      !hostLocked,
    blocked: openPanel !== null || longPressDragReady || freezeNotify,
    stream: JSON.stringify([qualityOpts, activeSourceId, videoSize]),
  });
  const zoomAdjusted = transform.zoom > 1.01 || transform.zoom < 0.99;
  const showZoomBadge = !minimized && phase === 'live' && !hostLocked && zoomAdjusted;
  useEffect(() => {
    if (!showZoomBadge || Math.abs(transform.zoom - 1) <= 0.01) {
      setZoomBadgePhase('shown');
      return;
    }
    setZoomBadgePhase('shown');
    const fade = setTimeout(() => setZoomBadgePhase('fading'), ZOOM_BADGE_VISIBLE_MS);
    const hide = setTimeout(
      () => setZoomBadgePhase('hidden'),
      ZOOM_BADGE_VISIBLE_MS + ZOOM_BADGE_FADE_MS
    );
    return () => {
      clearTimeout(fade);
      clearTimeout(hide);
    };
  }, [showZoomBadge, transform.zoom]);
  const PointerModeIcon = TOUCH_MODES[pointerMode].icon;
  const systemPipSupported = isSystemPipSupported();
  const systemPipActive = systemPipState === 'active';
  const systemPipPreparing = phase === 'live' && systemPipState === 'preparing';
  const systemPipLabel = systemPipActive
    ? t('Exit system picture-in-picture')
    : systemPipPreparing
      ? t('Preparing picture-in-picture…')
      : t('System picture-in-picture');
  const FullscreenIcon = fullscreen.on ? Shrink : Expand;
  const fullscreenLabel = fullscreen.on ? t('Exit fullscreen') : t('Enter fullscreen');
  const fullscreenRow = fullscreen.available && (
    <ScreenMenuRow
      name="screen-fullscreen"
      icon={FullscreenIcon}
      label={fullscreenLabel}
      onSelect={fromMenu(fullscreen.toggle)}
    />
  );
  const lockLimitedRemainingMs =
    lockNotice?.kind === 'limited' ? Math.max(0, lockNotice.until - lockNow) : 0;
  const lockLimitedTimeText =
    lockLimitedRemainingMs >= 60_000
      ? t('{{minutes}} min', { minutes: Math.ceil(lockLimitedRemainingMs / 60_000) })
      : t('{{seconds}} s', { seconds: Math.max(1, Math.ceil(lockLimitedRemainingMs / 1_000)) });

  const sourcePicker = (
    <div
      data-enso="screen-source-picker"
      onPointerDown={(ev) => ev.stopPropagation()}
      className={cn(
        'flex flex-col',
        compact
          ? 'min-h-0 [&_button]:min-h-[40px] [&_button]:min-w-[40px]'
          : 'no-drag absolute top-2 left-2 z-20 max-h-[75%] w-[min(22rem,calc(100%-1rem))] sm:w-[min(32rem,calc(100%-1rem))]'
      )}
    >
      <ScreenAppLibrary
        displays={sources?.displays ?? []}
        windows={sources?.windows ?? []}
        apps={installedApps}
        activeSourceId={activeSourceId}
        fittedWindowId={fittedWindowId}
        windowFitBusy={windowFitBusy?.kind ?? null}
        fittingWindowId={windowFitBusy?.windowId ?? null}
        isPortrait={isPortrait}
        onSelectSource={(source) => void handleSwitchSource(source)}
        onFitWindow={
          canManageWindows && typeof api?.fitWindow === 'function'
            ? (win) => void handleFitWindow(win)
            : undefined
        }
        onRestoreWindows={
          typeof api?.restoreWindows === 'function' ? () => void handleRestoreWindows() : undefined
        }
        onCloseWindow={
          canManageWindows && typeof api?.closeWindow === 'function'
            ? (win) => void handleCloseWindow(win)
            : undefined
        }
        onLaunchApp={
          typeof api?.launchApp === 'function'
            ? (appName) => void handleLaunchApp(appName)
            : undefined
        }
        onMoveWindowToVirtual={
          virtualDisplaySourceId ? (win) => void handleMoveWindowToVirtual(win.id) : undefined
        }
        virtualDisplaySourceId={virtualDisplaySourceId}
        virtualDisplaySupported={sources?.virtualDisplaySupported === true}
        virtualDisplaySetup={sources?.virtualDisplaySetup}
        virtualDisplayBusy={virtualDisplayBusy}
        onToggleVirtualDisplay={handleToggleVirtualDisplay}
        onRefresh={() => {
          void refreshSources();
          void refreshApps();
        }}
        onClose={closePanels}
      />
    </div>
  );
  const networkDetails = (
    <ScreenNetworkDetails
      className={compact ? 'min-h-0 w-full sm:w-full' : 'no-drag absolute top-2 left-2 z-20'}
      read={readNetwork}
      targetFps={relayed ? Math.min(qualityOpts.fps, relayed.fps) : qualityOpts.fps}
      connectedAt={phase === 'live' ? connectedAt : null}
      h264Offered={h264Offered}
    />
  );

  return (
    <div
      {...panelDismiss}
      ref={pipWindowRef}
      data-enso="remote-screen-live"
      data-mode={mode}
      data-scale-mode={transform.scaleMode}
      data-minimized={minimized ? 'true' : 'false'}
      data-toolbars={toolbarsCollapsed ? 'collapsed' : 'expanded'}
      className={cn(
        minimized
          ? // 拖过就按记住的位置摆，没拖过才贴在右下角让开输入框
            cn(
              'fixed w-48 overflow-hidden rounded-xl border border-white/15 bg-black shadow-2xl',
              !pipBox && 'right-3 bottom-20'
            )
          : cn(
              'fixed inset-0 overflow-hidden bg-black text-white select-none',
              // 内嵌时整层盖在主窗口上：不写 no-drag 的话，落在主窗口标题栏那条矩形里的
              // 拖动会拖主窗口。独立窗口反过来不能写：Electron 44+ 的 app-region 按矩形相减，
              // 一个铺满窗口的 no-drag 会把顶栏的 drag 区域整个抹掉（顶栏就拖不动了）。
              // 独立窗口里叠在顶栏上的浮层自己挂 no-drag（见下面的面板）。
              !inWindow && 'no-drag'
            )
      )}
      style={{ zIndex: Z_INDEX.MODAL_CONTENT, ...pipBox }}
    >
      {/* 独立窗口收起工具栏后没有标题栏可拖：顶上留一条隐形拖拽带，双击仍能最大化 */}
      {inWindow && !minimized && toolbarsCollapsed && (
        <div aria-hidden className="drag-region absolute inset-x-0 top-0 z-20 h-1.5" />
      )}
      {/* Top bar (full view) or compact PiP header */}
      {minimized ? (
        <div
          data-enso="screen-pip-header"
          onPointerDown={handlePipPointerDown}
          onPointerMove={handlePipPointerMove}
          onPointerUp={endPipDrag}
          onPointerCancel={endPipDrag}
          onMouseDown={(ev) => ev.preventDefault()}
          onContextMenu={(ev) => ev.preventDefault()}
          className="flex touch-none cursor-grab select-none items-center justify-between gap-1 bg-neutral-950/90 px-2 py-1 text-[11px] text-white active:cursor-grabbing"
        >
          <button
            type="button"
            data-enso="screen-pip-title"
            onClick={() => {
              if (pipDraggedRef.current) {
                pipDraggedRef.current = false;
                return;
              }
              onExpand();
            }}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            aria-label={t('Expand screen preview')}
          >
            <span
              className={cn(
                'h-2 w-2 shrink-0 rounded-full',
                hostLocked ? 'bg-amber-400' : 'bg-emerald-400'
              )}
            />
            <span className="truncate font-medium">
              {hostLocked ? t(HOST_LOCKED_TEXT) : activeSourceLabel}
            </span>
          </button>
          <button
            type="button"
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={onExpand}
            className="rounded p-1 text-white/75 hover:bg-white/10 hover:text-white"
            aria-label={t('Expand screen preview')}
            title={t('Expand screen preview')}
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            data-enso="screen-pip-close"
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={handleClose}
            className="rounded p-1 text-white/75 hover:bg-white/10 hover:text-white"
            aria-label={t('Disconnect remote screen')}
            title={t('Disconnect remote screen')}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : (
        <div
          ref={topBarRef}
          data-enso="screen-top-bar"
          inert={topBarHidden}
          style={{
            paddingTop: safeInsets.top,
            // 独立窗口在 macOS 上保留原生红绿灯：按 trafficLightPosition 同源的 inset 让位
            paddingLeft:
              inWindow && chromeKind === 'mac' && !windowFullscreen.on
                ? REMOTE_SCREEN_TRAFFIC_LIGHT_INSET
                : safeInsets.left,
            paddingRight: caption?.width ?? safeInsets.right,
          }}
          className={cn(
            'absolute inset-x-0 top-0 z-10 bg-black',
            toolbarMotion,
            toolbarsMoving && 'pointer-events-none',
            topBarHidden && 'invisible -translate-y-full opacity-0'
          )}
        >
          {compact ? (
            <ScreenCompactToolbar
              sourceLabel={activeSourceLabel}
              link={compactLink}
              linkLabel={compactLinkLabel}
              modeIcon={PointerModeIcon}
              open={
                openPanel === null
                  ? null
                  : SOURCE_PANELS.includes(openPanel)
                    ? 'source'
                    : MORE_PANELS.includes(openPanel)
                      ? 'more'
                      : openPanel === 'touch'
                        ? 'touch'
                        : null
              }
              keyboardOpen={keyboardOpen}
              orientation={nativeOrientationAvailable ? nativeOrientation : undefined}
              onOrientation={nativeOrientationAvailable ? handleCycleOrientation : undefined}
              onSource={() => openSourcePanel(() => toggleGroup(SOURCE_PANELS))}
              onTouch={() => togglePanel('touch')}
              onKeyboard={() => setKeyboardOpen((v) => !v)}
              onMore={() => toggleGroup(MORE_PANELS)}
              onHide={() => setToolbars(true)}
              onDisconnect={handleClose}
            />
          ) : (
            <div
              data-enso="screen-toolbar"
              className={cn(
                'flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-neutral-950/95 px-2.5 py-2 sm:flex-nowrap',
                // 顶栏就是标题栏：整行可拖，行内按钮由 globals.css 的 .drag-region 规则统一豁免
                inWindow && 'drag-region',
                toolbarsCollapsed && imeAtTop && 'hidden'
              )}
            >
              <div className="flex min-w-0 items-center gap-1.5">
                {/* Source switcher orb */}
                <button
                  type="button"
                  data-enso="screen-source-orb"
                  onClick={() => openSourcePanel(() => togglePanel('source'))}
                  className="flex min-w-0 items-center gap-1.5 rounded-full border border-white/15 bg-white/10 px-2.5 py-1 text-xs font-medium text-white hover:bg-white/15"
                >
                  <span
                    className={cn(
                      'h-2 w-2 shrink-0 rounded-full',
                      phase === 'live'
                        ? freezeStatus === 'frozen'
                          ? 'bg-red-400'
                          : freezeStatus === 'suspected'
                            ? 'bg-amber-400'
                            : liveStreamVisible
                              ? 'bg-emerald-400'
                              : 'bg-sky-400'
                        : 'bg-amber-400'
                    )}
                  />
                  <span className="min-w-0 max-w-[120px] truncate">{activeSourceLabel}</span>
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-white/70" />
                </button>
                {/* 触摸区要满 44px：根字号是 14px，rem 类算出来不够；负边距让它伸进上下留白 */}
                <button
                  type="button"
                  data-enso="screen-link-badge"
                  data-route={route ?? undefined}
                  onClick={() => togglePanel('network')}
                  aria-expanded={openPanel === 'network'}
                  aria-label={`${t('Network details')} · ${linkLabel}`}
                  title={routeHint ?? undefined}
                  className="-my-[6px] flex h-[44px] min-w-[44px] shrink-0 touch-manipulation items-center justify-center"
                >
                  <span
                    className={cn(
                      'whitespace-nowrap rounded px-1.5 py-1 font-mono text-[10px] transition-colors',
                      openPanel === 'network'
                        ? 'bg-sky-500 text-white'
                        : route === 'direct'
                          ? 'bg-emerald-400/15 text-emerald-300'
                          : 'bg-white/10 text-white/80'
                    )}
                  >
                    {linkLabel}
                  </span>
                </button>
              </div>

              {/* Controls: own row on phones, inline from sm up */}
              <div className="order-last flex w-full flex-wrap items-center gap-1 sm:order-none sm:ml-auto sm:w-auto sm:shrink-0 sm:flex-nowrap">
                <button
                  type="button"
                  data-enso="screen-scale-toggle"
                  onClick={() => togglePanel('scale')}
                  className={cn(
                    'flex h-8 items-center gap-1 rounded-md px-2 text-xs transition-colors',
                    openPanel === 'scale' || zoomAdjusted || transform.scaleMode !== 'fit'
                      ? 'bg-sky-500 text-white'
                      : 'bg-white/10 text-white/85 hover:bg-white/15'
                  )}
                  aria-label={t('Display scale')}
                  title={t('Display scale')}
                >
                  <Scan className="h-3.5 w-3.5" />
                  {zoomAdjusted && (
                    <span className="font-mono text-[10px]">{transform.zoom.toFixed(1)}×</span>
                  )}
                </button>
                <button
                  type="button"
                  data-enso="screen-quality-toggle"
                  onClick={() => togglePanel('quality')}
                  className={cn(
                    'flex h-8 items-center gap-1 rounded-md px-2 font-mono text-[11px] transition-colors',
                    openPanel === 'quality'
                      ? 'bg-sky-500 text-white'
                      : 'bg-white/10 text-white/85 hover:bg-white/15'
                  )}
                  aria-label={t('Stream quality')}
                  title={t('Stream quality')}
                >
                  {qualityLabel}
                </button>
                <button
                  type="button"
                  data-enso="screen-touch-toggle"
                  onClick={() => togglePanel('touch')}
                  aria-expanded={openPanel === 'touch'}
                  className={cn(
                    'flex h-8 w-8 items-center justify-center rounded-md transition-colors',
                    openPanel === 'touch'
                      ? 'bg-sky-500 text-white'
                      : 'bg-white/10 text-white/80 hover:bg-white/15'
                  )}
                  aria-label={t('Touch controls')}
                  title={t('Touch controls')}
                >
                  <PointerModeIcon className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  data-enso="screen-keyboard-toggle"
                  onClick={() => setKeyboardOpen((v) => !v)}
                  className={cn(
                    'flex h-8 w-8 items-center justify-center rounded-md transition-colors',
                    keyboardOpen
                      ? 'bg-sky-500 text-white'
                      : 'bg-white/10 text-white/80 hover:bg-white/15'
                  )}
                  aria-label={t('Toggle virtual keyboard')}
                  title={t('Toggle virtual keyboard')}
                >
                  <Keyboard className="h-4 w-4" />
                </button>
                {systemPipSupported && (
                  <button
                    type="button"
                    data-enso="screen-system-pip"
                    disabled={phase !== 'live' && !systemPipActive}
                    onClick={() => void handleToggleSystemPip()}
                    className={cn(
                      'flex h-8 w-8 items-center justify-center rounded-md transition-colors disabled:opacity-40',
                      systemPipActive
                        ? 'bg-sky-500 text-white'
                        : 'bg-white/10 text-white/80 hover:bg-white/15'
                    )}
                    aria-busy={systemPipPreparing}
                    aria-label={systemPipLabel}
                    title={systemPipLabel}
                  >
                    {systemPipPreparing ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <PictureInPicture2 className="h-4 w-4" />
                    )}
                  </button>
                )}
                {fullscreen.available && (
                  <button
                    type="button"
                    data-enso="screen-fullscreen"
                    onClick={fullscreen.toggle}
                    className={cn(
                      'flex h-8 w-8 items-center justify-center rounded-md transition-colors',
                      fullscreen.on
                        ? 'bg-sky-500 text-white'
                        : 'bg-white/10 text-white/80 hover:bg-white/15'
                    )}
                    aria-label={fullscreenLabel}
                    title={fullscreenLabel}
                  >
                    <FullscreenIcon className="h-4 w-4" />
                  </button>
                )}
                <button
                  type="button"
                  data-enso="screen-toolbars-hide"
                  // 不抢焦点，键盘开着时不会被收掉
                  onMouseDown={(ev) => ev.preventDefault()}
                  onClick={() => setToolbars(true)}
                  className="ml-auto flex h-8 w-8 items-center justify-center rounded-md bg-white/10 text-white/80 transition-colors hover:bg-white/15"
                  aria-label={t('Hide toolbars')}
                  title={t('Hide toolbars')}
                >
                  <ChevronsUp className="h-4 w-4" />
                </button>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {/* macOS 的红绿灯在左上角，这几个窗口按钮只在自绘的平台出现；退出按钮就是关窗 */}
                {inWindow && chromeKind !== 'mac' && (
                  <>
                    <button
                      type="button"
                      data-enso="screen-window-minimize"
                      onClick={onMinimize}
                      className="flex h-8 w-8 items-center justify-center rounded-md bg-white/10 text-white/80 hover:bg-white/15"
                      aria-label={t('Minimize window')}
                      title={t('Minimize window')}
                    >
                      <Minus className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      data-enso="screen-window-maximize"
                      onClick={() => void window.electronAPI?.window.maximize().catch(() => {})}
                      className="flex h-8 w-8 items-center justify-center rounded-md bg-white/10 text-white/80 hover:bg-white/15"
                      aria-label={maximized ? t('Restore window') : t('Maximize window')}
                      title={maximized ? t('Restore window') : t('Maximize window')}
                    >
                      {maximized ? (
                        <Copy className="h-3.5 w-3.5" />
                      ) : (
                        <Square className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </>
                )}
                {!inWindow && (
                  <button
                    type="button"
                    data-enso="screen-minimize"
                    onClick={onMinimize}
                    className="flex h-8 w-8 items-center justify-center rounded-md bg-white/10 text-white/80 hover:bg-white/15"
                    aria-label={t('Minimize to floating preview')}
                    title={t('Minimize to floating preview')}
                  >
                    <Minimize2 className="h-4 w-4" />
                  </button>
                )}
                <button
                  type="button"
                  data-enso="screen-disconnect"
                  onClick={handleClose}
                  className="flex h-8 w-8 items-center justify-center rounded-md bg-red-500/85 text-white hover:bg-red-500"
                  aria-label={t('Disconnect remote screen')}
                  title={t('Disconnect remote screen')}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}
          {imeAtTop && (
            <>
              <ScreenKeyboardTabs
                mode={keyboardMode}
                onModeChange={handleKeyboardMode}
                onClose={() => setKeyboardOpen(false)}
                position="top"
                onTogglePosition={toggleLiveInputPosition}
              />
              <ScreenLiveKeyboard
                platform={hostPlatform}
                sticky={sticky}
                onSendInput={sendInput}
                onSendSpecialKey={sendSpecialKey}
                position="top"
                lockMode={hostLockState === 'locked-preview' && lockInputEnabled}
              />
            </>
          )}
        </div>
      )}

      {/* Video / JPEG surface: always edge to edge, so a zoomed picture can run behind the notch */}
      <div
        ref={surfaceRef}
        data-enso="screen-surface"
        className={cn(
          'isolate overflow-hidden bg-black',
          minimized ? 'relative aspect-video' : 'absolute inset-0 touch-none',
          toolbarsMoving && 'pointer-events-none'
        )}
        onContextMenu={(ev) => ev.preventDefault()}
        onPointerDown={minimized || hostLocked ? undefined : handleStagePointerDown}
        onPointerMove={minimized ? undefined : handleStagePointerMove}
        onPointerUp={minimized ? undefined : handleStagePointerUp}
        onPointerCancel={minimized ? undefined : handleStagePointerCancel}
        onWheel={minimized ? undefined : handleStageWheel}
      >
        {/* Stage: the area no toolbar, notch or home bar covers; the picture is laid out in here */}
        <div
          ref={stageRef}
          data-enso="screen-stage"
          style={{
            ...stageInsets,
            cursor:
              !trackpadMode && phase === 'live' && !hostLocked ? remoteCursorShape : undefined,
          }}
          className={cn(
            'absolute',
            toolbarsMoving &&
              'transition-[top,right,bottom,left] duration-200 ease-out motion-reduce:transition-none'
          )}
        >
          {minimized && (
            <button
              type="button"
              onClick={onExpand}
              className="absolute inset-0 z-10 cursor-pointer bg-transparent"
              aria-label={t('Expand screen preview')}
            />
          )}
          {/* Base JPEG layer (instant first frame + guaranteed relay fallback) */}
          {frameSrc && (
            <img
              ref={imgRef}
              data-enso="screen-jpeg-layer"
              data-frame-seq={latestSeq}
              src={frameSrc}
              alt={t('Remote desktop screen')}
              draggable={false}
              onLoad={handleImageLoaded}
              style={mediaStyle}
              className={cn(
                'pointer-events-none absolute',
                !mediaStyle && 'inset-0 h-full w-full object-contain',
                liveStreamVisible && 'opacity-0'
              )}
            />
          )}

          {/* Upgrade Native WebCodecs + WebGL2 crisp canvas layer */}
          <canvas
            ref={nativeCanvasRef}
            data-enso="screen-native-canvas"
            style={mediaStyle}
            className={cn(
              'pointer-events-none absolute',
              !mediaStyle && 'inset-0 h-full w-full object-contain',
              mode !== 'native' ? 'hidden' : !nativeVisible && 'opacity-0'
            )}
          />

          {/* Upgrade WebRTC video layer (always muted so autoplay never blocks video) */}
          <video
            ref={videoRef}
            data-enso="screen-video-layer"
            autoPlay
            muted
            playsInline
            style={mediaStyle}
            className={cn(
              'pointer-events-none absolute',
              !mediaStyle && 'inset-0 h-full w-full object-contain',
              // display:none 时浏览器不派发 playing，WebRTC 永远换不上去
              !videoVisible && 'opacity-0'
            )}
          />

          {/* Dedicated WebRTC audio layer */}
          <audio
            ref={audioRef}
            data-enso="screen-audio-layer"
            autoPlay
            playsInline
            muted={!remoteAudio}
            className="pointer-events-none absolute h-0 w-0 opacity-0"
          />

          {/* Trackpad virtual cursor */}
          {!minimized && trackpadMode && phase === 'live' && !hostLocked && (
            <div
              ref={cursorDotRef}
              data-enso="screen-virtual-cursor"
              data-look={cursorLook}
              className={cn(
                'pointer-events-none absolute h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-sky-500/80 shadow motion-reduce:transition-none',
                // 出现不等过渡，只有淡出和放大缩回是慢慢变的
                cursorLook === 'hidden'
                  ? 'opacity-0 transition-opacity duration-500'
                  : 'transition-[scale] duration-200 ease-out',
                cursorLook === 'big' && 'scale-175 motion-reduce:scale-100'
              )}
            />
          )}

          {/* Touch feedback ripple */}
          {!minimized && ripplePos && tapFeedback && (
            <div
              key={tapFeedback.id}
              className={cn(
                'pointer-events-none absolute h-8 w-8 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 animate-ping',
                tapFeedback.kind === 'rightClick' ? 'border-amber-400' : 'border-sky-400'
              )}
              style={{ left: ripplePos.x, top: ripplePos.y }}
            />
          )}

          {/* Tap-to-reset zoom pill */}
          {showZoomBadge && zoomBadgePhase !== 'hidden' && (
            <button
              type="button"
              data-enso="screen-zoom-badge"
              onPointerDown={(ev) => ev.stopPropagation()}
              onClick={handleResetZoom}
              aria-label={t('Reset zoom')}
              title={t('Double-tap to reset zoom')}
              className={cn(
                'no-drag absolute top-2 left-2 z-10 rounded-full border border-white/15 bg-neutral-950/85 px-2.5 py-1 font-mono text-[11px] font-medium text-white shadow backdrop-blur transition-opacity duration-300 hover:bg-neutral-900 motion-reduce:transition-none',
                zoomBadgePhase === 'fading' ? 'pointer-events-none opacity-0' : 'opacity-100'
              )}
            >
              {transform.zoom.toFixed(1)}×
            </button>
          )}

          {/* Long-press drag-to-select indicator */}
          {!minimized && longPressDragReady && (
            <div
              data-enso="screen-longpress-drag-badge"
              className="pointer-events-none absolute top-2 left-1/2 z-20 -translate-x-1/2 whitespace-nowrap rounded-full border border-sky-400/40 bg-sky-500/25 px-3 py-1 text-xs font-medium text-sky-100 shadow backdrop-blur"
            >
              {t('Lift to right-click, slide to drag')}
            </div>
          )}

          {hintY !== null && (
            <ScreenKeyboardHint tapY={hintY} stageHeight={stageSize.height} onOpen={openKeyboard} />
          )}

          {stutter.shown && (
            <ScreenStutterHint
              style={captionTop}
              onTurnOff={() => chooseLowLatency(false)}
              onDismiss={stutter.dismiss}
            />
          )}

          {/* Freeze warning & manual refresh pill */}
          {!minimized && phase === 'live' && freezeStatus === 'frozen' && freezeNotify && (
            <div
              data-enso="screen-freeze-banner"
              onPointerDown={(ev) => ev.stopPropagation()}
              style={captionTop}
              className="no-drag absolute top-2 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-amber-400/35 bg-neutral-950/90 px-3 py-1 text-xs text-amber-200 shadow-lg backdrop-blur"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
              <span className="whitespace-nowrap">{t('Recovering stream…')}</span>
              <button
                type="button"
                data-enso="screen-freeze-refresh"
                onClick={handleManualRefresh}
                className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-amber-500/25 px-2 py-0.5 text-[11px] font-medium text-amber-100 hover:bg-amber-500/40"
              >
                <RefreshCw className="h-3 w-3" />
                <span>{t('Refresh')}</span>
              </button>
            </div>
          )}

          {!minimized && lockPreviewVisible && (lockNotice || lockInputEnabled || lockInputOff) && (
            <div className="pointer-events-none absolute inset-x-0 top-2 z-20 flex flex-col items-center gap-2 px-3">
              {lockNotice?.kind === 'limited' ? (
                <div
                  data-enso="screen-lock-input-limited"
                  role="alert"
                  className="flex max-w-[94%] items-center gap-2 rounded-full border border-amber-400/40 bg-neutral-950/92 px-3 py-1.5 text-xs font-medium text-amber-200 shadow-lg backdrop-blur"
                >
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                  <span>
                    {t(
                      'Too many password attempts. Unlock on the computer, or wait {{time}} before trying again',
                      { time: lockLimitedTimeText }
                    )}
                  </span>
                </div>
              ) : lockNotice?.kind === 'wrong' ? (
                <div
                  data-enso="screen-lock-input-wrong"
                  role="status"
                  className="rounded-full border border-amber-400/35 bg-neutral-950/90 px-3 py-1 text-xs text-amber-200 shadow backdrop-blur"
                >
                  {t('Still locked. Enter can be pressed {{count}} more times', {
                    count: lockNotice.remaining,
                  })}
                </div>
              ) : lockInputEnabled ? (
                <div
                  data-enso="screen-lock-input-hint"
                  role="status"
                  className="rounded-full border border-white/15 bg-neutral-950/80 px-3 py-1 text-xs text-white/85 shadow backdrop-blur"
                >
                  {t('Locked. Type the password with the keyboard, then press Enter')}
                </div>
              ) : (
                <div
                  data-enso="screen-lock-input-off"
                  role="status"
                  className="max-w-[94%] text-balance rounded-xl border border-white/15 bg-neutral-950/80 px-3 py-1.5 text-center text-xs text-white/85 shadow backdrop-blur"
                >
                  {t(
                    'To type the password here, turn on “{{input}}” under {{place}} on the remote computer',
                    {
                      input: t('Allow typing the lock screen password on paired devices'),
                      place: settingsPlace(t),
                    }
                  )}
                </div>
              )}
            </div>
          )}

          {/* Status overlays */}
          {!minimized && (phase !== 'live' || (hostLocked && !lockPreviewVisible)) && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/80 px-6 text-center shadow-[0_0_0_100vmax_rgb(0_0_0/0.8)]">
              {phase === 'live' && (
                <div
                  data-enso="screen-locked-hint"
                  role="status"
                  className="flex flex-col items-center gap-3"
                >
                  <Lock className="h-7 w-7 text-white/60" />
                  <p className="text-sm font-medium">{t(HOST_LOCKED_TEXT)}</p>
                  {lockSetupLine && (
                    <p
                      data-enso="screen-lock-setup"
                      className="max-w-md text-balance text-xs leading-5 text-white/70"
                    >
                      {lockSetupLine}
                    </p>
                  )}
                </div>
              )}
              {phase === 'connecting' && (
                <>
                  <Loader2 className="h-7 w-7 animate-spin text-sky-400" />
                  <p className="text-sm font-medium">{t('Connecting to remote screen…')}</p>
                </>
              )}
              {phase === 'disabled' && (
                <>
                  <Monitor className="h-8 w-8 text-white/60" />
                  <p className="text-sm font-semibold">{t('Remote screen control is off')}</p>
                  <p className="max-w-xs text-xs text-white/70">
                    {t(
                      'Enable "Allow remote screen control" in EnsoCode Settings → Devices on the remote computer first.'
                    )}
                  </p>
                  <button
                    type="button"
                    onClick={() => void connect()}
                    className="mt-1 rounded-md bg-white/15 px-3 py-1.5 text-xs font-medium hover:bg-white/25"
                  >
                    {t('Retry')}
                  </button>
                </>
              )}
              {phase === 'permission-denied' && (
                <>
                  <Monitor className="h-8 w-8 text-amber-400" />
                  <p className="text-sm font-semibold">{t('Screen Recording permission needed')}</p>
                  <p className="max-w-xs text-xs text-white/70">
                    {t(
                      'On the Mac, allow EnsoCode in System Settings → Privacy & Security → Screen Recording, then restart EnsoCode.'
                    )}
                  </p>
                  <button
                    type="button"
                    onClick={() => void connect()}
                    className="mt-1 rounded-md bg-white/15 px-3 py-1.5 text-xs font-medium hover:bg-white/25"
                  >
                    {t('Retry')}
                  </button>
                </>
              )}
              {(phase === 'error' || phase === 'stopped') && (
                <>
                  <Wifi className="h-7 w-7 text-white/60" />
                  <p className="text-sm font-medium">
                    {errorMessage ?? t('Remote screen session ended.')}
                  </p>
                  <button
                    type="button"
                    onClick={() => void connect()}
                    className="mt-1 rounded-md bg-sky-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-600"
                  >
                    {t('Reconnect')}
                  </button>
                </>
              )}
              {/* 工具栏收起时，断线页自带退出按钮，位置和工具栏里的一样 */}
              {toolbarsCollapsed && (
                <button
                  type="button"
                  data-enso="screen-overlay-disconnect"
                  onClick={handleClose}
                  style={caption && { right: caption.width + PANEL_GAP }}
                  className="absolute top-2 right-2 flex h-11 w-11 items-center justify-center rounded-md bg-red-500/85 text-white hover:bg-red-500"
                  aria-label={t('Disconnect remote screen')}
                  title={t('Disconnect remote screen')}
                >
                  <X className="h-5 w-5" />
                </button>
              )}
            </div>
          )}

          {!minimized && compact && openPanel !== null && SOURCE_PANELS.includes(openPanel) && (
            <div
              data-enso="screen-source-sheet"
              onPointerDown={(ev) => ev.stopPropagation()}
              className="no-drag absolute top-2 left-2 z-20 flex max-h-[calc(100%-1rem)] w-[min(22rem,calc(100%-1rem))] flex-col gap-1.5"
            >
              <div className="flex shrink-0 rounded-xl border border-white/15 bg-neutral-950/95 p-1 shadow-2xl">
                <button
                  type="button"
                  data-enso="screen-source-tab"
                  aria-pressed={openPanel === 'source'}
                  onClick={() => setOpenPanel('source')}
                  className={cn(
                    'h-[40px] min-w-0 flex-1 touch-manipulation truncate rounded-lg px-2 text-xs font-medium',
                    openPanel === 'source' ? 'bg-white/15 text-white' : 'text-white/70'
                  )}
                >
                  {t('Displays & Windows')}
                </button>
                <button
                  type="button"
                  data-enso="screen-link-badge"
                  data-route={route ?? undefined}
                  aria-pressed={openPanel === 'network'}
                  aria-label={`${t('Network details')} · ${compactLinkLabel}`}
                  title={routeHint ?? undefined}
                  onClick={() => setOpenPanel('network')}
                  className={cn(
                    'flex h-[40px] min-w-0 flex-1 touch-manipulation items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium',
                    openPanel === 'network' ? 'bg-white/15 text-white' : 'text-white/70'
                  )}
                >
                  <ScreenLinkMark link={compactLink} />
                  <span className="truncate">{compactLinkLabel}</span>
                </button>
              </div>
              {openPanel === 'source' ? sourcePicker : networkDetails}
            </div>
          )}

          {!minimized && !compact && openPanel === 'network' && networkDetails}

          {!minimized && compact && openPanel === 'more' && (
            <div
              data-enso="screen-more-menu"
              onPointerDown={(ev) => ev.stopPropagation()}
              onWheel={(ev) => ev.stopPropagation()}
              style={captionPanel}
              className="no-drag absolute top-2 right-2 z-20 max-h-[calc(100%-1rem)] w-[248px] touch-pan-y overflow-y-auto overscroll-contain rounded-xl border border-white/15 bg-neutral-950/95 p-1 text-white shadow-2xl backdrop-blur select-none"
            >
              <ScreenMenuRow
                name="screen-scale-toggle"
                icon={Scan}
                label={t('Display scale')}
                value={zoomAdjusted ? `${scaleLabel} ${transform.zoom.toFixed(1)}×` : scaleLabel}
                onSelect={() => setOpenPanel('scale')}
              />
              <ScreenMenuRow
                name="screen-quality-toggle"
                icon={Gauge}
                label={t('Stream quality')}
                value={qualityLabel}
                onSelect={() => setOpenPanel('quality')}
              />
              {systemPipSupported && (
                <ScreenMenuRow
                  name="screen-system-pip"
                  icon={systemPipPreparing ? Loader2 : PictureInPicture2}
                  iconClassName={cn(systemPipPreparing && 'animate-spin')}
                  label={systemPipLabel}
                  disabled={phase !== 'live' && !systemPipActive}
                  onSelect={fromMenu(() => void handleToggleSystemPip())}
                />
              )}
              {fullscreenRow}
              <ScreenMenuRow
                name="screen-minimize"
                icon={Minimize2}
                label={t('Minimize to floating preview')}
                onSelect={fromMenu(onMinimize)}
              />
            </div>
          )}

          {windowFitBusy && !minimized && (
            <div
              data-enso="screen-window-fit-loading"
              role="status"
              aria-live="polite"
              className="pointer-events-none absolute top-14 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full border border-white/15 bg-neutral-950/85 px-3.5 py-1.5 text-xs font-medium text-white shadow-lg backdrop-blur-md"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />
              <span>
                {windowFitBusy.kind === 'restoring'
                  ? t('Restoring window…')
                  : t('Fitting window to screen…')}
              </span>
            </div>
          )}

          {/* Scale / zoom / adaptive viewport / portrait focus menu */}
          {!minimized && openPanel === 'scale' && (
            <ScreenScaleMenu
              style={captionPanel}
              className={cn(
                'no-drag absolute top-2 right-2 z-20 max-h-[calc(100%-1rem)] touch-pan-y overflow-y-auto overscroll-contain',
                compact && COMPACT_PANEL
              )}
              scaleMode={transform.scaleMode}
              zoom={transform.zoom}
              autoViewport={autoViewport}
              isPortrait={isPortrait}
              isWindowSource={isWindowSource}
              hasFocusWindow={portraitTargetWindow !== null}
              virtualDisplaySupported={sources?.virtualDisplaySupported === true}
              virtualDisplaySetup={sources?.virtualDisplaySetup}
              virtualDisplayActive={virtualDisplaySourceId !== null}
              virtualDisplayBusy={virtualDisplayBusy}
              virtualDisplayDensity={virtualDisplayDensity}
              virtualDisplayResolution={
                virtualDisplaySourceId && activeSourceId === virtualDisplaySourceId
                  ? contentDims
                  : null
              }
              onScaleModeChange={handleScaleModeChange}
              onResetZoom={handleResetZoom}
              onToggleAutoViewport={handleToggleAutoViewport}
              onTogglePortraitFocus={() => void handleTogglePortraitFocus()}
              onToggleVirtualDisplay={() => void handleToggleVirtualDisplay()}
              onVirtualDisplayDensityChange={(density) =>
                void handleChangeVirtualDisplayDensity(density)
              }
            />
          )}

          {!minimized && openPanel === 'touch' && (
            <ScreenTouchGuide
              style={captionPanel}
              className={cn('no-drag absolute top-2 right-2 z-20', compact && COMPACT_PANEL)}
              toolbarsHidden={toolbarsCollapsed}
              mode={pointerMode}
              onModeChange={choosePointerMode}
              scrollStrip={scrollStripOn}
              onScrollStripChange={scrollStripAvailable ? chooseScrollStrip : undefined}
              onClose={closePanels}
            />
          )}

          {/* Quality & FPS picker sheet */}
          {!minimized && openPanel === 'quality' && (
            <div
              data-enso="screen-quality-picker"
              onPointerDown={(ev) => ev.stopPropagation()}
              onWheel={(ev) => ev.stopPropagation()}
              style={captionPanel}
              className={cn(
                'no-drag absolute top-2 right-2 z-20 max-h-[calc(100%-1rem)] w-72 touch-pan-y overflow-y-auto overscroll-contain rounded-xl border border-white/15 bg-neutral-950/95 p-3 shadow-2xl backdrop-blur',
                compact && COMPACT_PANEL
              )}
            >
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-semibold text-white/85">{t('Stream quality')}</span>
                <span className="font-mono text-[10px] text-white/50">
                  {qualityOpts.maxWidth}×{qualityOpts.maxHeight} · {qualityOpts.fps}fps ·{' '}
                  {qualityOpts.quality}%
                </span>
              </div>
              {relayNote && (
                <p
                  data-enso="screen-relay-note"
                  className="mb-2 text-[11px] leading-snug text-white/70"
                >
                  {relayNote}
                </p>
              )}
              <div className="mb-2.5 grid grid-cols-4 gap-1">
                {REMOTE_SCREEN_QUALITY_PRESETS.map((preset) => {
                  const active =
                    qualityOpts.maxWidth === preset.maxWidth &&
                    qualityOpts.fps === preset.fps &&
                    qualityOpts.quality === preset.quality;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      data-enso={`screen-preset-${preset.id}`}
                      onClick={() =>
                        void handleApplyQuality({
                          maxWidth: preset.maxWidth,
                          maxHeight: preset.maxHeight,
                          fps: preset.fps,
                          quality: preset.quality,
                        })
                      }
                      className={cn(
                        'rounded-md px-1.5 py-1.5 text-center text-[11px] font-medium transition-colors',
                        active
                          ? 'bg-sky-500 text-white'
                          : 'bg-white/10 text-white/80 hover:bg-white/15'
                      )}
                    >
                      {t(preset.label)}
                    </button>
                  );
                })}
              </div>
              <div className="space-y-2 border-t border-white/10 pt-2">
                <div>
                  <p className="mb-1 text-[10px] font-medium text-white/55">{t('Resolution')}</p>
                  <div className="grid grid-cols-4 gap-1">
                    {RESOLUTION_CHOICES.map((res) => {
                      const active = qualityOpts.maxWidth === res.maxWidth;
                      return (
                        <button
                          key={res.label}
                          type="button"
                          onClick={() =>
                            void handleApplyQuality({
                              maxWidth: res.maxWidth,
                              maxHeight: res.maxHeight,
                            })
                          }
                          className={cn(
                            'rounded py-1 font-mono text-[11px] transition-colors',
                            active
                              ? 'bg-sky-500/80 text-white'
                              : 'bg-white/10 text-white/80 hover:bg-white/15'
                          )}
                        >
                          {res.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div>
                  <p className="mb-1 text-[10px] font-medium text-white/55">{t('Frame rate')}</p>
                  <div className="grid grid-cols-6 gap-1">
                    {FPS_CHOICES.map((fps) => {
                      const active = qualityOpts.fps === fps;
                      return (
                        <button
                          key={fps}
                          type="button"
                          onClick={() => void handleApplyQuality({ fps })}
                          className={cn(
                            'rounded py-1 font-mono text-[11px] transition-colors',
                            active
                              ? 'bg-sky-500/80 text-white'
                              : 'bg-white/10 text-white/80 hover:bg-white/15'
                          )}
                        >
                          {fps}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div>
                  <p className="mb-1 text-[10px] font-medium text-white/55">{t('JPEG quality')}</p>
                  <div className="grid grid-cols-3 gap-1">
                    {JPEG_QUALITY_CHOICES.map((q) => {
                      const active = qualityOpts.quality === q;
                      return (
                        <button
                          key={q}
                          type="button"
                          onClick={() => void handleApplyQuality({ quality: q })}
                          className={cn(
                            'rounded py-1 font-mono text-[11px] transition-colors',
                            active
                              ? 'bg-sky-500/80 text-white'
                              : 'bg-white/10 text-white/80 hover:bg-white/15'
                          )}
                        >
                          {q}%
                        </button>
                      );
                    })}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={lowLatency}
                  data-enso="screen-low-latency"
                  onClick={() => {
                    chooseLowLatency(!lowLatency);
                  }}
                  className="flex w-full touch-manipulation items-center justify-between gap-3 border-t border-white/10 pt-2 text-left"
                >
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-white/90">
                      {t('Low latency')}
                    </span>
                    <span className="block text-[10px] leading-snug text-white/55">
                      {t('Shows frames on arrival, may stutter on a shaky network')}
                    </span>
                  </span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
                      lowLatency ? 'bg-sky-500' : 'bg-white/20'
                    )}
                  >
                    <span
                      className={cn(
                        'inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform',
                        lowLatency ? 'translate-x-4.5' : 'translate-x-1'
                      )}
                    />
                  </span>
                </button>
                <div className="border-t border-white/10 pt-2">
                  <div className="mb-1 text-[11px] font-medium text-white/70">
                    {t('Modifier mapping')}
                  </div>
                  <div className="grid grid-cols-3 gap-1" data-enso="screen-modifier-map">
                    {(
                      [
                        { id: 'smart', label: t('Smart') },
                        { id: 'direct', label: t('Direct') },
                        { id: 'swap', label: t('Swap') },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={modifierMapMode === opt.id}
                        onClick={() => {
                          setModifierMapMode(opt.id);
                          writeScreenPref('modifier-map', opt.id);
                        }}
                        className={cn(
                          'rounded py-1 text-[11px] transition-colors',
                          modifierMapMode === opt.id
                            ? 'bg-sky-500/80 text-white'
                            : 'bg-white/10 text-white/80 hover:bg-white/15'
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={captureSystemKeys}
                  data-enso="screen-capture-system-keys"
                  onClick={() => {
                    const next = !captureSystemKeys;
                    setCaptureSystemKeys(next);
                    writeScreenPref('capture-system-keys', String(next));
                  }}
                  className="flex w-full touch-manipulation items-center justify-between gap-3 border-t border-white/10 pt-2 text-left"
                >
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-white/90">
                      {t('Capture system shortcuts')}
                    </span>
                    <span className="block text-[10px] leading-snug text-white/55">
                      {t('Forward Alt+Tab, Cmd+Tab and Win key to remote')}
                    </span>
                  </span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
                      captureSystemKeys ? 'bg-sky-500' : 'bg-white/20'
                    )}
                  >
                    <span
                      className={cn(
                        'inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform',
                        captureSystemKeys ? 'translate-x-4.5' : 'translate-x-1'
                      )}
                    />
                  </span>
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={remoteAudio}
                  data-enso="screen-remote-audio"
                  onClick={() => {
                    const next = !remoteAudio;
                    setRemoteAudio(next);
                    writeScreenPref('remote-audio', String(next));
                    // 同步用户手势内解锁 iOS Safari / Chrome 音频播放
                    const audio = audioRef.current;
                    if (audio) {
                      audio.muted = !next;
                      audio.volume = 1;
                      if (next) void audio.play().catch(() => undefined);
                    }
                  }}
                  className="flex w-full touch-manipulation items-center justify-between gap-3 border-t border-white/10 pt-2 text-left"
                >
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-white/90">
                      {t('Remote audio')}
                    </span>
                    <span className="block text-[10px] leading-snug text-white/55">
                      {t('Play sound from the remote computer')}
                    </span>
                  </span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
                      remoteAudio ? 'bg-sky-500' : 'bg-white/20'
                    )}
                  >
                    <span
                      className={cn(
                        'inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform',
                        remoteAudio ? 'translate-x-4.5' : 'translate-x-1'
                      )}
                    />
                  </span>
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={autoClipboard}
                  data-enso="screen-auto-clipboard"
                  onClick={() => {
                    const next = !autoClipboard;
                    setAutoClipboard(next);
                    writeScreenPref('auto-clipboard', String(next));
                  }}
                  className="flex w-full touch-manipulation items-center justify-between gap-3 border-t border-white/10 pt-2 text-left"
                >
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-white/90">
                      {t('Auto-sync clipboard')}
                    </span>
                    <span className="block text-[10px] leading-snug text-white/55">
                      {t('Sync copied text and images both ways')}
                    </span>
                  </span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
                      autoClipboard ? 'bg-sky-500' : 'bg-white/20'
                    )}
                  >
                    <span
                      className={cn(
                        'inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform',
                        autoClipboard ? 'translate-x-4.5' : 'translate-x-1'
                      )}
                    />
                  </span>
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={autoLinkQuality}
                  data-enso="screen-auto-link-quality"
                  onClick={() => {
                    const next = !autoLinkQuality;
                    setAutoLinkQuality(next);
                    writeScreenPref('auto-link-quality', String(next));
                  }}
                  className="flex w-full touch-manipulation items-center justify-between gap-3 border-t border-white/10 pt-2 text-left"
                >
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-white/90">
                      {t('Auto quality by link')}
                    </span>
                    <span className="block text-[10px] leading-snug text-white/55">
                      {t('Pick 4K on LAN, 2K on P2P, and 1080p via relay')}
                    </span>
                  </span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
                      autoLinkQuality ? 'bg-sky-500' : 'bg-white/20'
                    )}
                  >
                    <span
                      className={cn(
                        'inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform',
                        autoLinkQuality ? 'translate-x-4.5' : 'translate-x-1'
                      )}
                    />
                  </span>
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={privacyScreen}
                  data-enso="screen-privacy-screen"
                  onClick={() => {
                    const next = !privacyScreen;
                    setPrivacyScreen(next);
                    writeScreenPref('privacy-screen', String(next));
                  }}
                  className="flex w-full touch-manipulation items-center justify-between gap-3 border-t border-white/10 pt-2 text-left"
                >
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-white/90">
                      {t('Privacy screen')}
                    </span>
                    <span className="block text-[10px] leading-snug text-white/55">
                      {t('Black out the remote monitor while staying visible here')}
                    </span>
                  </span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
                      privacyScreen ? 'bg-sky-500' : 'bg-white/20'
                    )}
                  >
                    <span
                      className={cn(
                        'inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform',
                        privacyScreen ? 'translate-x-4.5' : 'translate-x-1'
                      )}
                    />
                  </span>
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={autoLockDisconnect}
                  data-enso="screen-auto-lock-disconnect"
                  onClick={() => {
                    const next = !autoLockDisconnect;
                    setAutoLockDisconnect(next);
                    writeScreenPref('auto-lock-disconnect', String(next));
                  }}
                  className="flex w-full touch-manipulation items-center justify-between gap-3 border-t border-white/10 pt-2 text-left"
                >
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-white/90">
                      {t('Auto-lock on disconnect')}
                    </span>
                    <span className="block text-[10px] leading-snug text-white/55">
                      {t('Lock the remote computer when this session ends')}
                    </span>
                  </span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
                      autoLockDisconnect ? 'bg-sky-500' : 'bg-white/20'
                    )}
                  >
                    <span
                      className={cn(
                        'inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform',
                        autoLockDisconnect ? 'translate-x-4.5' : 'translate-x-1'
                      )}
                    />
                  </span>
                </button>
                <div className="border-t border-white/10 pt-2">
                  <div className="mb-1 text-[11px] font-medium text-white/70">
                    {t('Host display & power')}
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    <button
                      type="button"
                      data-enso="screen-host-lock"
                      onClick={() => {
                        const sid = sessionIdRef.current;
                        if (sid) {
                          void api
                            ?.signal({ kind: 'power-action', sessionId: sid, action: 'lock' })
                            .catch(() => undefined);
                        }
                      }}
                      className="rounded bg-white/10 py-1 text-[11px] text-white/85 hover:bg-white/15"
                    >
                      {t('Lock remote')}
                    </button>
                    <button
                      type="button"
                      data-enso="screen-host-sleep"
                      onClick={() => {
                        const sid = sessionIdRef.current;
                        if (sid) {
                          void api
                            ?.signal({ kind: 'power-action', sessionId: sid, action: 'sleep' })
                            .catch(() => undefined);
                        }
                      }}
                      className="rounded bg-white/10 py-1 text-[11px] text-white/85 hover:bg-white/15"
                    >
                      {t('Sleep remote')}
                    </button>
                    <button
                      type="button"
                      data-enso="screen-host-res-viewport"
                      onClick={() => {
                        const sid = sessionIdRef.current;
                        if (!sid) return;
                        const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
                        const stageEl = stageRef.current;
                        const rawW = (stageEl?.clientWidth || window.innerWidth || 1280) * dpr;
                        const rawH = (stageEl?.clientHeight || window.innerHeight || 720) * dpr;
                        const width = Math.min(3840, Math.max(640, Math.round(rawW / 2) * 2));
                        const height = Math.min(2160, Math.max(480, Math.round(rawH / 2) * 2));
                        void api
                          ?.signal({
                            kind: 'set-display-mode',
                            sessionId: sid,
                            width,
                            height,
                          })
                          .then(() => refreshSources())
                          .catch(() => undefined);
                      }}
                      className="rounded bg-white/10 py-1 text-[11px] text-white/85 hover:bg-white/15"
                    >
                      {t('Match viewport')}
                    </button>
                    <button
                      type="button"
                      data-enso="screen-host-res-1080p"
                      onClick={() => {
                        const sid = sessionIdRef.current;
                        if (sid) {
                          void api
                            ?.signal({
                              kind: 'set-display-mode',
                              sessionId: sid,
                              width: 1920,
                              height: 1080,
                            })
                            .then(() => refreshSources())
                            .catch(() => undefined);
                        }
                      }}
                      className="rounded bg-white/10 py-1 text-[11px] text-white/85 hover:bg-white/15"
                    >
                      {t('Host 1080p')}
                    </button>
                    <button
                      type="button"
                      data-enso="screen-host-res-restore"
                      onClick={() => {
                        const sid = sessionIdRef.current;
                        if (sid) {
                          void api
                            ?.signal({ kind: 'restore-display-mode', sessionId: sid })
                            .then(() => refreshSources())
                            .catch(() => undefined);
                        }
                      }}
                      className="col-span-2 rounded bg-white/10 py-1 text-[11px] text-white/85 hover:bg-white/15"
                    >
                      {t('Restore resolution')}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Snug-style App Library & source switcher sheet */}
          {!minimized && !compact && openPanel === 'source' && sourcePicker}
        </div>
      </div>

      {!minimized && (
        <div
          ref={bottomBarRef}
          data-enso="screen-bottom-bar"
          inert={bottomBarHidden}
          style={{
            paddingBottom: bottomEdge,
            paddingLeft: safeInsets.left,
            paddingRight: safeInsets.right,
          }}
          className={cn(
            'absolute inset-x-0 bottom-0 z-10 bg-black',
            // 收起时打开键盘要立刻露出来：过渡的第一帧仍算隐藏，输入框拿不到焦点，软键盘就弹不出
            (toolbarsMoving || !compact) && toolbarMotion,
            toolbarsMoving && 'pointer-events-none',
            bottomBarHidden && 'invisible translate-y-full opacity-0'
          )}
        >
          {/* Quick shortcut bar & bidirectional clipboard transfer */}
          {/* 横屏时和键盘切换排成一行，少占一行高度 */}
          <div
            data-enso={compact && keyboardOpen ? 'screen-accessory-bar' : undefined}
            className={cn(!compact && wideKeyboard && !imeAtTop && 'flex flex-row-reverse')}
          >
            {(phase === 'live' || (compact && keyboardOpen)) && (
              <div
                className={cn(
                  'min-w-0 flex-1',
                  !compact && toolbarsCollapsed && keyboardOpen && !imeAtTop && 'hidden'
                )}
              >
                <ScreenQuickRow
                  platform={hostPlatform}
                  onSendKey={sendQuickKey}
                  onClipboardPaste={handleClipboardPaste}
                  onClipboardRead={handleClipboardRead}
                  compact={compact}
                  keyboard={
                    compact && keyboardOpen
                      ? {
                          start: (
                            <ScreenKeyboardSwitch
                              compact
                              mode={keyboardMode}
                              onModeChange={handleKeyboardMode}
                            />
                          ),
                          // 横屏的电脑键盘上方向键也有了，一个都不用补
                          keys: !(keyboardMode === 'computer' && wideKeyboard) && (
                            <ScreenAccessoryKeys
                              compact
                              arrowsOnly={keyboardMode === 'computer'}
                              platform={hostPlatform}
                              sticky={sticky}
                              onSendSpecialKey={sendSpecialKey}
                            />
                          ),
                          end: (
                            <ScreenKeyboardClose compact onClose={() => setKeyboardOpen(false)} />
                          ),
                        }
                      : undefined
                  }
                />
              </div>
            )}
            {keyboardOpen && !compact && !imeAtTop && (
              <ScreenKeyboardTabs
                mode={keyboardMode}
                onModeChange={handleKeyboardMode}
                onClose={() => setKeyboardOpen(false)}
                position="bottom"
                onTogglePosition={toggleLiveInputPosition}
                className={cn(toolbarsCollapsed && 'flex-1')}
              />
            )}
          </div>

          {/* Real-time live keyboard accessory bar (mobile soft keyboard sentinel + modifier strip) */}
          {keyboardOpen && keyboardMode === 'ime' && !imeAtTop && (
            <ScreenLiveKeyboard
              platform={hostPlatform}
              sticky={sticky}
              onSendInput={sendInput}
              onSendSpecialKey={sendSpecialKey}
              compact={compact}
              position="bottom"
              lockMode={hostLockState === 'locked-preview' && lockInputEnabled}
            />
          )}
          {compact && keyboardOpen && !keysReachDesktop && !hostLocked && (
            <div
              data-enso="screen-keyboard-offline"
              role="status"
              className="pointer-events-none absolute inset-x-3 bottom-full mb-2 flex justify-center"
            >
              <span className="flex min-h-[40px] items-center gap-2 rounded-full border border-amber-400/35 bg-neutral-950 px-4 text-amber-200 text-xs shadow-lg">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                {t('Not connected. Keys are not reaching the computer')}
              </span>
            </div>
          )}
          {keyboardOpen && keyboardMode === 'computer' && phase === 'live' && !linkDown && (
            <ScreenComputerKeyboard
              platform={hostPlatform}
              wide={wideKeyboard}
              rowHeight={computerKeyRowHeight(wideKeyboard, safeArea.screen.height)}
              sticky={sticky}
              onSendInput={sendInput}
            />
          )}
        </div>
      )}

      {!minimized && !nativeScreenPipActive && toolbarsCollapsed && (
        <ScreenToolbarHandle
          insets={controlInsets}
          topClear={caption?.height}
          scrollBall={scrollBallBounds}
          screen={safeArea.screen}
          onShow={() => setToolbars(false)}
          onToastClearance={setToastClearance}
          quickMenu={
            compact
              ? {
                  mode: pointerMode,
                  open: openPanel === 'menu',
                  onToggle: () => togglePanel('menu'),
                  onClose: closePanels,
                  onHold: fromMenu(openKeyboard),
                  rows: fullscreen.available ? 7 : 6,
                  children: (
                    <>
                      <ScreenMenuRow
                        name="screen-quick-keyboard"
                        icon={Keyboard}
                        label={t('Keyboard')}
                        checked={keyboardOpen}
                        onSelect={fromMenu(() => setKeyboardOpen((v) => !v))}
                      />
                      {TOUCH_MODE_ORDER.map((id) => (
                        <ScreenMenuRow
                          key={id}
                          name={`screen-quick-mode-${id}`}
                          icon={TOUCH_MODES[id].icon}
                          label={t(TOUCH_MODES[id].label)}
                          checked={id === pointerMode}
                          onSelect={fromMenu(() => choosePointerMode(id))}
                        />
                      ))}
                      {fullscreenRow}
                      <ScreenMenuRow
                        name="screen-toolbars-show"
                        icon={ChevronsUpDown}
                        label={t('Show toolbars')}
                        onSelect={() => setToolbars(false)}
                      />
                      <ScreenMenuRow
                        name="screen-quick-disconnect"
                        icon={X}
                        label={t('Disconnect')}
                        danger
                        onSelect={fromMenu(handleClose)}
                      />
                    </>
                  ),
                }
              : undefined
          }
        />
      )}
      {!minimized && !nativeScreenPipActive && scrollStripAvailable && scrollStripOn && (
        <ScreenScrollBall
          insets={controlInsets}
          screen={safeArea.screen}
          gestureEpoch={scrollGestureEpoch}
          onScrollDelta={(dx, dy) => queueScroll({ ...offPictureSpot(), dx, dy })}
          onScrollEnd={endScrollBurst}
          onScrollCancel={() => scrollSender.cancel()}
          onBoundsChange={setScrollBallBounds}
        />
      )}
      {/* 系统画中画专用。必须留在屏幕范围内：移到屏幕外时 iOS 不给它画面，小窗是黑的 */}
      <video
        ref={pipVideoRef}
        data-enso="screen-pip-video"
        autoPlay
        muted
        playsInline
        className="pointer-events-none fixed top-0 left-0 h-px w-px opacity-0"
      />
    </div>
  );
}
