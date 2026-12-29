/** win 只在 Windows 主机上用；那边 cmd 按 Ctrl 处理，和 macOS 习惯的快捷键一致 */
export const REMOTE_SCREEN_MODIFIERS = ['cmd', 'ctrl', 'alt', 'shift', 'win'] as const;
export type RemoteScreenModifier = (typeof REMOTE_SCREEN_MODIFIERS)[number];

const MODIFIER_SET: ReadonlySet<string> = new Set(REMOTE_SCREEN_MODIFIERS);

export const REMOTE_SCREEN_DEFAULTS = {
  maxWidth: 1920,
  maxHeight: 1200,
  fps: 15,
  quality: 82,
  idleTimeoutMs: 5 * 60_000,
} as const;

export const REMOTE_SCREEN_LIMITS = {
  minWidth: 320,
  maxWidth: 3840,
  minHeight: 240,
  maxHeight: 3840,
  minFps: 1,
  maxFps: 90,
  minQuality: 20,
  maxQuality: 95,
  maxTextChars: 2000,
  maxClipboardChars: 65_536,
  /** PNG 图片剪贴板上限（base64 约 4MB，对应原始 PNG 约 3MB） */
  maxClipboardImageBase64Chars: 4 * 1024 * 1024,
  maxKeyChars: 32,
  maxDragPoints: 64,
  maxSourceIdChars: 256,
  maxSessionIdChars: 128,
  maxAppNameChars: 256,
  minZoomSteps: 0,
  maxZoomSteps: 4,
  maxSdpChars: 64 * 1024,
  maxIceCandidateChars: 4096,
  maxIceServers: 8,
} as const;

/** 锁屏密码每轮最多先给几次提交；之后每次提交都要等冷却，计数只在电脑真正解锁时清零 */
export const REMOTE_SCREEN_LOCK_INPUT_MAX_ATTEMPTS = 3;
export const REMOTE_SCREEN_LOCK_INPUT_COOLDOWN_MS = 5 * 60_000;

export interface RemoteScreenQualityOptions {
  maxWidth: number;
  maxHeight: number;
  fps: number;
  quality: number;
}

/**
 * 画面经中继转发时 JPEG 的上限，只由手机在走中继时附带；没有它就按用户所选原样发。
 * 画面走 WebRTC 时不看它。
 */
export interface RemoteScreenRelayLimit extends RemoteScreenQualityOptions {
  /** 平均码率上限 */
  kbps: number;
}

export interface RemoteScreenStreamOptions extends RemoteScreenQualityOptions {
  relayLimit?: RemoteScreenRelayLimit;
}

export const REMOTE_SCREEN_RELAY_LIMIT: Readonly<RemoteScreenRelayLimit> = Object.freeze({
  maxWidth: 1920,
  maxHeight: 1200,
  fps: 10,
  quality: 82,
  kbps: 4_000,
});
const RELAY_RAISED_KBPS = 8_000;
const RELAY_MIN_KBPS = 500;

/** 用户在中继上改了画质：只放开他亲手调高的那几项，调回去就收回 */
export function raiseRelayLimit(
  limit: RemoteScreenRelayLimit,
  picked: Partial<RemoteScreenQualityOptions>
): RemoteScreenRelayLimit {
  const next = { ...limit };
  let raised = false;
  for (const key of ['maxWidth', 'maxHeight', 'fps', 'quality'] as const) {
    const base = REMOTE_SCREEN_RELAY_LIMIT[key];
    next[key] = Math.max(base, picked[key] ?? limit[key]);
    raised ||= next[key] > base;
  }
  next.kbps = raised ? RELAY_RAISED_KBPS : REMOTE_SCREEN_RELAY_LIMIT.kbps;
  return next;
}

export interface RemoteScreenQualityPreset extends RemoteScreenQualityOptions {
  id: 'eco' | 'balanced' | 'hd' | 'ultra';
  label: string;
}

export const REMOTE_SCREEN_QUALITY_PRESETS: readonly RemoteScreenQualityPreset[] = [
  { id: 'eco', label: 'Eco', maxWidth: 1280, maxHeight: 800, fps: 10, quality: 70 },
  { id: 'balanced', label: 'Balanced', maxWidth: 1920, maxHeight: 1200, fps: 15, quality: 82 },
  { id: 'hd', label: 'HD', maxWidth: 2560, maxHeight: 1600, fps: 24, quality: 90 },
  { id: 'ultra', label: 'Ultra', maxWidth: 3840, maxHeight: 2160, fps: 30, quality: 94 },
] as const;

export interface RemoteScreenDisplay {
  kind: 'display';
  id: string;
  name: string;
  width: number;
  height: number;
  x: number;
  y: number;
  scaleFactor: number;
  primary: boolean;
  mediaSourceId?: string;
}

export interface RemoteScreenWindow {
  kind: 'window';
  id: string;
  app: string;
  name: string;
  width: number;
  height: number;
  x: number;
  y: number;
  primary: false;
  focused?: boolean;
  mediaSourceId?: string;
}

export type RemoteScreenSource = RemoteScreenDisplay | RemoteScreenWindow;

export interface RemoteScreenSourceList {
  supported?: boolean;
  enabled: boolean;
  platform: string;
  permissionGranted: boolean;
  inputEnabled: boolean;
  virtualDisplaySupported?: boolean;
  /** Windows 未安装 SudoVDA 驱动时为 'install-driver'，前端展示入口并引导至电脑端一键安装 */
  virtualDisplaySetup?: 'install-driver';
  virtualDisplaySourceId?: string | null;
  displays: RemoteScreenDisplay[];
  windows: RemoteScreenWindow[];
}

export interface RemoteScreenStartOptions {
  sourceId: string;
  maxWidth?: number;
  maxHeight?: number;
  fps?: number;
  quality?: number;
  preferWebRtc?: boolean;
  relayLimit?: RemoteScreenRelayLimit;
}

export interface NormalizedStartOptions {
  sourceId: string;
  maxWidth: number;
  maxHeight: number;
  fps: number;
  quality: number;
  preferWebRtc: boolean;
  relayLimit?: RemoteScreenRelayLimit;
}

export type RemoteScreenMode = 'idle' | 'jpeg' | 'webrtc' | 'native';

export type RemoteScreenNativeCodec = 'hevc' | 'h264' | 'h264_yuv444';

export type RemoteScreenStartResult =
  | {
      ok: true;
      sessionId: string;
      sourceId: string;
      width: number;
      height: number;
    }
  | {
      ok: false;
      code:
        | 'disabled'
        | 'permission-denied'
        | 'source-not-found'
        | 'busy'
        | 'invalid'
        | 'unsupported'
        | 'error';
      error: string;
    };

export type RemoteScreenSwitchResult =
  | {
      ok: true;
      sourceId: string;
      width: number;
      height: number;
    }
  | {
      ok: false;
      error: string;
    };

export type RemoteScreenUpdateOptionsResult =
  | {
      ok: true;
      width: number;
      height: number;
      fps: number;
      quality: number;
    }
  | {
      ok: false;
      error: string;
    };

export const REMOTE_SCREEN_CURSOR_SHAPES = [
  'default',
  'pointer',
  'text',
  'crosshair',
  'grab',
  'grabbing',
  'ew-resize',
  'ns-resize',
  'nwse-resize',
  'nesw-resize',
  'not-allowed',
  'wait',
  'progress',
  'none',
] as const;
export type RemoteScreenCursorShape = (typeof REMOTE_SCREEN_CURSOR_SHAPES)[number];

export type RemoteScreenModifierMapMode = 'smart' | 'direct' | 'swap';

export type RemoteScreenScaleMode = 'fit' | 'fill' | 'original';

export type RemoteScreenClipboardReadResult =
  | { ok: true; text: string; imagePngBase64?: string }
  | { ok: false; error: string };

export interface RemoteScreenAppEntry {
  name: string;
  path: string;
  running?: boolean;
}

export interface RemoteScreenFitWindowOptions {
  sourceId: string;
  aspectWidth: number;
  aspectHeight: number;
  zoomSteps?: number;
}

export interface NormalizedFitWindowOptions {
  sourceId: string;
  aspectWidth: number;
  aspectHeight: number;
  zoomSteps: number;
}

export type RemoteScreenFitWindowResult =
  | {
      ok: true;
      sourceId: string;
      width: number;
      height: number;
      zoomSteps: number;
      restoredPrevious?: boolean;
      /** 宿主机在 Native 整屏流上原地启用了窗口裁剪，观看端无需切源或降级 WebRTC */
      nativeCropped?: boolean;
    }
  | { ok: false; error: string; reason?: RemoteScreenWindowFailure };

export type RemoteScreenAppListResult =
  | { ok: true; apps: RemoteScreenAppEntry[] }
  | { ok: false; error: string };

/** 窗口移不动的原因；界面据此给出说明，error 只供日志与旧版客户端 */
export type RemoteScreenWindowFailure =
  | 'accessibility'
  | 'closed'
  | 'unreachable'
  | 'fullscreen'
  | 'minimized'
  | 'fixed-position'
  | 'fixed-size'
  | 'refused'
  | 'failed'
  | 'unresponsive'
  | 'protected'
  | 'no-virtual-display';

export type RemoteScreenRestoreResult =
  /** incomplete：眼前的窗口已复原，但之前适配过的别的窗口没有 */
  | { ok: true; incomplete?: RemoteScreenWindowFailure }
  | { ok: false; error: string; reason?: RemoteScreenWindowFailure };

export type RemoteScreenSimpleResult =
  | { ok: true }
  | { ok: false; error: string; reason?: RemoteScreenWindowFailure };

/**
 * 操作失败的原因，都是电脑端实际查到的；查不出就不带 code。
 * sensitive-target：落点或焦点属于密码管理器、钥匙串或系统密码框
 */
export type RemoteScreenInputErrorCode =
  | 'sensitive-target'
  | 'accessibility'
  | 'screen-locked'
  | 'disabled';

export type RemoteScreenInputResult =
  | { ok: true }
  | { ok: false; error: string; code?: RemoteScreenInputErrorCode };

/** 手机点完问一句。只有是不是，不带内容、标题和应用名 */
export interface RemoteScreenTappedInput {
  editable: boolean;
}
export type RemoteScreenLockInputErrorCode =
  | 'disabled'
  | 'lock-input-limited'
  /** 没发出去就作废，不重发 */
  | 'lock-input-dropped';

export type RemoteScreenLockInputResult =
  | {
      ok: true;
      attemptsRemaining: number;
      retryAfterMs?: number;
    }
  | {
      ok: false;
      error: string;
      code?: RemoteScreenLockInputErrorCode;
      attemptsRemaining?: number;
      retryAfterMs?: number;
    };

/**
 * Windows 锁屏组件的状态：busy 是另一个程序连着它，refused 是它登记的不是这个用户或这个 EnsoCode，
 * untrusted 是管道对面不是已安装的服务，什么都没发给它；
 * away 是屏幕前的不是这个会话（如正用远程桌面）。
 */
export type LockServiceState =
  | 'ready'
  | 'missing'
  | 'outdated'
  | 'refused'
  | 'busy'
  | 'away'
  | 'untrusted';

/** 只有 Windows 安装包带锁屏组件；unsupported 时界面不显示开关 */
export type LockServiceStatus = LockServiceState | 'unsupported';

export type LockServiceChangeResult =
  | { ok: true }
  | {
      ok: false;
      /** cancelled：用户在 UAC 里点了否；blocked：系统不让这个程序运行；tampered：组件文件被改过 */
      reason: 'cancelled' | 'blocked' | 'tampered' | 'failed';
    };

/** Windows x64 专属虚拟屏驱动（SudoVDA）状态；其他平台为 unsupported */
export type VirtualDisplayDriverStatus = 'unsupported' | 'missing' | 'installed';

export type VirtualDisplayDriverChangeResult =
  | { ok: true }
  | {
      ok: false;
      /**
       * cancelled：用户在 UAC 里点了否；download-failed：下载失败；tampered：校验不一致；
       * extract-failed：解压安装程序失败；reboot-required：驱动已安装但设备未出现，需要重启
       */
      reason:
        | 'cancelled'
        | 'download-failed'
        | 'tampered'
        | 'extract-failed'
        | 'reboot-required'
        | 'failed';
    };

export interface RemoteScreenVirtualDisplayEnsureOptions {
  viewportWidth: number;
  viewportHeight: number;
  dpr?: number;
  deviceKind?: 'phone' | 'tablet' | 'desktop';
  density?: 'large' | 'balanced' | 'compact' | 'wide';
  name?: string;
}

export type RemoteScreenVirtualDisplayEnsureResult =
  | {
      ok: true;
      displayId: number;
      sourceId: string;
      width: number;
      height: number;
    }
  | { ok: false; error: string };

export interface RemoteScreenFrame {
  sessionId: string;
  seq: number;
  sourceId: string;
  mimeType: 'image/jpeg';
  /** Base64-encoded JPEG bytes (without data URL prefix) */
  data: string;
  width: number;
  height: number;
  ts: number;
}

export type RemoteScreenStopReason =
  | 'client-stopped'
  | 'host-disconnected'
  | 'disabled'
  | 'replaced'
  | 'idle'
  /** 解锁后没能恢复画面；detail 是 RemoteScreenResumeFailure */
  | 'resume-failed'
  | 'error';

export type RemoteScreenResumeFailure = 'permission-denied' | 'source-not-found' | 'error';

/**
 * 锁屏时手机看不到画面，而用户去电脑的设置里能解决：
 * turn-on 是开关没开，turn-on-approve 是没开且打开时要在电脑上授权，reinstall 是要重装锁屏组件。
 */
export type RemoteScreenLockSetup = 'turn-on' | 'turn-on-approve' | 'reinstall';

export type RemoteScreenEvent =
  | {
      kind: 'started';
      sessionId: string;
      sourceId: string;
      width: number;
      height: number;
      mode: 'jpeg' | 'webrtc';
    }
  | {
      kind: 'stopped';
      sessionId: string;
      reason: RemoteScreenStopReason;
      detail?: string;
    }
  | {
      kind: 'source-changed';
      sessionId: string;
      sourceId: string;
      width: number;
      height: number;
    }
  | {
      /** locked=false 在画面恢复后才发，不是解锁那一刻 */
      kind: 'screen-lock';
      sessionId: string;
      locked: boolean;
      /** 没有就只显示锁屏提示；锁屏期间情况变了会再发一次 */
      setup?: RemoteScreenLockSetup;
    }
  | {
      /** 锁屏期间的 JPEG 预览；active=false 后手机回到锁屏提示，锁屏帧走现有 frame 通道 */
      kind: 'screen-lock-preview';
      sessionId: string;
      active: boolean;
    }
  | {
      /** Windows 解锁状态切入/退出 UAC 安全桌面（Winlogon）；期间改走服务 JPEG 帧并放行鼠键 */
      kind: 'secure-desktop';
      sessionId: string;
      active: boolean;
    }
  | {
      /** 锁屏期间的密码输入是否可用，以及主进程记着的剩余次数/冷却 */
      kind: 'screen-lock-input';
      sessionId: string;
      enabled: boolean;
      attemptsRemaining: number;
      retryAfterMs?: number;
    }
  | {
      kind: 'error';
      sessionId?: string;
      code: string;
      message: string;
    }
  | {
      kind: 'webrtc-offer';
      sessionId: string;
      sdp: string;
    }
  | {
      kind: 'webrtc-ice';
      sessionId: string;
      candidate: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
    }
  | {
      kind: 'webrtc-downgrade';
      sessionId: string;
      reason: string;
    }
  | {
      kind: 'pulse';
      sessionId: string;
      mode: 'jpeg' | 'webrtc' | 'native';
      jpegSeq: number;
      videoFrames: number;
      ts: number;
    }
  | {
      /** 远端鼠标指针形状变化推送 */
      kind: 'cursor-shape';
      sessionId: string;
      shape: RemoteScreenCursorShape;
    }
  | {
      kind: 'native-offer';
      sessionId: string;
      sdp: string;
      codecs: RemoteScreenNativeCodec[];
    }
  | {
      kind: 'native-ice';
      sessionId: string;
      candidate: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
    }
  | {
      kind: 'native-downgrade';
      sessionId: string;
      reason: string;
    }
  | {
      kind: 'audio-offer';
      sessionId: string;
      sdp: string;
    }
  | {
      kind: 'audio-ice';
      sessionId: string;
      candidate: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
    }
  | {
      kind: 'audio-stopped';
      sessionId: string;
      reason?: string;
    }
  | {
      /** 宿主剪贴板变更推送（开启双向同步且未锁屏时） */
      kind: 'clipboard-sync';
      sessionId: string;
      seq: number;
      text?: string;
      imagePngBase64?: string;
    };

export interface RemoteScreenIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export type RemoteScreenSignalToHost =
  | {
      kind: 'request-offer';
      /** 手机收到画面就显示，不攒缓冲；缺省为关 */
      lowLatency?: boolean;
      /** 是否请求远端桌面音频回传；缺省为关 */
      audio?: boolean;
      sessionId: string;
      iceServers?: RemoteScreenIceServer[];
    }
  | {
      kind: 'answer';
      sessionId: string;
      sdp: string;
    }
  | {
      kind: 'ice';
      sessionId: string;
      candidate: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
    }
  | {
      kind: 'downgrade';
      sessionId: string;
      reason?: string;
    }
  /** 手机已经看到视频首帧，电脑可以停发 JPEG */
  | { kind: 'video-playing'; sessionId: string }
  | {
      kind: 'request-native-offer';
      sessionId: string;
      codecs: RemoteScreenNativeCodec[];
      yuv444?: boolean;
      hybridTiles?: boolean;
      iceServers?: RemoteScreenIceServer[];
    }
  | { kind: 'native-answer'; sessionId: string; sdp: string }
  | {
      kind: 'native-ice';
      sessionId: string;
      candidate: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
    }
  | { kind: 'native-downgrade'; sessionId: string; reason?: string }
  | { kind: 'native-keyframe'; sessionId: string }
  | {
      kind: 'request-audio-offer';
      sessionId: string;
      iceServers?: RemoteScreenIceServer[];
    }
  | { kind: 'audio-answer'; sessionId: string; sdp: string }
  | {
      kind: 'audio-ice';
      sessionId: string;
      candidate: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
    }
  | { kind: 'audio-stop'; sessionId: string }
  /** 开关宿主剪贴板自动推送 */
  | { kind: 'clipboard-sync-toggle'; sessionId: string; enabled: boolean }
  /** 开关被控端物理屏幕隐私防窥黑屏 */
  | { kind: 'privacy-mode'; sessionId: string; enabled: boolean }
  /** 开关断开远控后自动锁屏 */
  | { kind: 'auto-lock-on-disconnect'; sessionId: string; enabled: boolean }
  /** 手机回到前台/链路恢复时重新核对当前是否仍锁屏 */
  | { kind: 'request-screen-state'; sessionId: string }
  /** 远程锁屏或休眠 */
  | { kind: 'power-action'; sessionId: string; action: 'lock' | 'sleep' }
  /** 临时修改被控端物理显示器分辨率（断开时自动还原） */
  | { kind: 'set-display-mode'; sessionId: string; width: number; height: number }
  | { kind: 'restore-display-mode'; sessionId: string };

/** 按着左键没动时，隔这么久也要报一次平安 */
export const REMOTE_SCREEN_DRAG_HEARTBEAT_MS = 1_000;
/** 电脑这么久没收到拖动的消息，就当对方断线，自己松开左键 */
export const REMOTE_SCREEN_DRAG_SILENCE_MS = 3_000;

export type RemoteScreenInputCommand =
  | { kind: 'move'; fx: number; fy: number }
  | { kind: 'tap'; fx: number; fy: number; modifiers?: RemoteScreenModifier[] }
  | { kind: 'doubleTap'; fx: number; fy: number; modifiers?: RemoteScreenModifier[] }
  | { kind: 'rightClick'; fx: number; fy: number; modifiers?: RemoteScreenModifier[] }
  | {
      kind: 'drag';
      fromFx: number;
      fromFy: number;
      toFx: number;
      toFy: number;
      points?: Array<{ fx: number; fy: number }>;
    }
  /** 实时拖动：按下左键、按着走、松开。`drag` 是松手后才发来的整段，只有旧页面还在用 */
  | { kind: 'dragStart' | 'dragMove' | 'dragEnd'; fx: number; fy: number }
  | { kind: 'scroll'; fx: number; fy: number; dx: number; dy: number }
  /** typed：在键盘上逐个打出的字符，电脑按真实按键处理；其余文字原样上屏 */
  | { kind: 'text'; text: string; typed?: true }
  | { kind: 'key'; key: string; modifiers?: RemoteScreenModifier[] }
  | { kind: 'clipboardPaste'; text: string; paste?: boolean }
  | { kind: 'clipboardImage'; imagePngBase64: string; paste?: boolean };

export type RemoteScreenLockInputCommand = Extract<
  RemoteScreenInputCommand,
  { kind: 'text' | 'key' }
>;

export interface SourceRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ContainerRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return clampNumber(value, 0, 1);
}

function parseNormalizedCoord(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return clamp01(value);
}

function parseModifiers(value: unknown): RemoteScreenModifier[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  const out: RemoteScreenModifier[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !MODIFIER_SET.has(item)) return null;
    const mod = item as RemoteScreenModifier;
    if (!out.includes(mod)) out.push(mod);
  }
  return out;
}

export function parseSessionId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > REMOTE_SCREEN_LIMITS.maxSessionIdChars) return null;
  return trimmed;
}

export function parseSourceId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > REMOTE_SCREEN_LIMITS.maxSourceIdChars) return null;
  return trimmed;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control characters in app names
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function parseAppName(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > REMOTE_SCREEN_LIMITS.maxAppNameChars) return null;
  if (trimmed.includes('..') || /[/\\]/.test(trimmed) || CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function parseRemoteScreenFitWindowOptions(
  input: unknown
): NormalizedFitWindowOptions | null {
  if (!isRecord(input)) return null;
  const sourceId = parseSourceId(input.sourceId);
  if (!sourceId) return null;
  if (
    typeof input.aspectWidth !== 'number' ||
    !Number.isFinite(input.aspectWidth) ||
    input.aspectWidth <= 0
  ) {
    return null;
  }
  if (
    typeof input.aspectHeight !== 'number' ||
    !Number.isFinite(input.aspectHeight) ||
    input.aspectHeight <= 0
  ) {
    return null;
  }
  let zoomSteps = 0;
  if (input.zoomSteps !== undefined) {
    if (typeof input.zoomSteps !== 'number' || !Number.isFinite(input.zoomSteps)) return null;
    zoomSteps = Math.round(
      clampNumber(
        input.zoomSteps,
        REMOTE_SCREEN_LIMITS.minZoomSteps,
        REMOTE_SCREEN_LIMITS.maxZoomSteps
      )
    );
  }
  return {
    sourceId,
    aspectWidth: input.aspectWidth,
    aspectHeight: input.aspectHeight,
    zoomSteps,
  };
}

export function parseVirtualDisplayEnsureOptions(
  input: unknown
): RemoteScreenVirtualDisplayEnsureOptions | null {
  if (!isRecord(input)) return null;
  if (
    typeof input.viewportWidth !== 'number' ||
    !Number.isFinite(input.viewportWidth) ||
    input.viewportWidth < 160 ||
    input.viewportWidth > 7680
  ) {
    return null;
  }
  if (
    typeof input.viewportHeight !== 'number' ||
    !Number.isFinite(input.viewportHeight) ||
    input.viewportHeight < 160 ||
    input.viewportHeight > 7680
  ) {
    return null;
  }
  let dpr: number | undefined;
  if (input.dpr !== undefined) {
    if (typeof input.dpr !== 'number' || !Number.isFinite(input.dpr)) return null;
    dpr = clampNumber(input.dpr, 1, 4);
  }
  let deviceKind: 'phone' | 'tablet' | 'desktop' | undefined;
  if (input.deviceKind !== undefined) {
    if (
      input.deviceKind !== 'phone' &&
      input.deviceKind !== 'tablet' &&
      input.deviceKind !== 'desktop'
    ) {
      return null;
    }
    deviceKind = input.deviceKind;
  }
  let density: 'large' | 'balanced' | 'compact' | 'wide' | undefined;
  if (input.density !== undefined) {
    if (
      input.density !== 'large' &&
      input.density !== 'balanced' &&
      input.density !== 'compact' &&
      input.density !== 'wide'
    ) {
      return null;
    }
    density = input.density;
  }
  let name: string | undefined;
  if (input.name !== undefined) {
    if (typeof input.name !== 'string') return null;
    const trimmed = input.name.trim();
    if (trimmed.length > 64) return null;
    if (trimmed.length > 0) name = trimmed;
  }
  return {
    viewportWidth: Math.round(input.viewportWidth),
    viewportHeight: Math.round(input.viewportHeight),
    ...(dpr !== undefined ? { dpr } : {}),
    ...(deviceKind !== undefined ? { deviceKind } : {}),
    ...(density !== undefined ? { density } : {}),
    ...(name !== undefined ? { name } : {}),
  };
}

export function parseRemoteScreenStartOptions(input: unknown): NormalizedStartOptions | null {
  if (!isRecord(input)) return null;
  const sourceId = input.sourceId === undefined ? 'primary' : parseSourceId(input.sourceId);
  if (!sourceId) return null;

  const parseBoundedInt = (
    raw: unknown,
    fallback: number,
    min: number,
    max: number
  ): number | null => {
    if (raw === undefined) return fallback;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
    return Math.round(clampNumber(raw, min, max));
  };

  const maxWidth = parseBoundedInt(
    input.maxWidth,
    REMOTE_SCREEN_DEFAULTS.maxWidth,
    REMOTE_SCREEN_LIMITS.minWidth,
    REMOTE_SCREEN_LIMITS.maxWidth
  );
  const maxHeight = parseBoundedInt(
    input.maxHeight,
    REMOTE_SCREEN_DEFAULTS.maxHeight,
    REMOTE_SCREEN_LIMITS.minHeight,
    REMOTE_SCREEN_LIMITS.maxHeight
  );
  const fps = parseBoundedInt(
    input.fps,
    REMOTE_SCREEN_DEFAULTS.fps,
    REMOTE_SCREEN_LIMITS.minFps,
    REMOTE_SCREEN_LIMITS.maxFps
  );
  const quality = parseBoundedInt(
    input.quality,
    REMOTE_SCREEN_DEFAULTS.quality,
    REMOTE_SCREEN_LIMITS.minQuality,
    REMOTE_SCREEN_LIMITS.maxQuality
  );
  if (maxWidth === null || maxHeight === null || fps === null || quality === null) return null;
  if (input.preferWebRtc !== undefined && typeof input.preferWebRtc !== 'boolean') return null;
  const relayLimit = parseRelayLimit(input.relayLimit);
  if (relayLimit === null) return null;

  return {
    sourceId,
    maxWidth,
    maxHeight,
    fps,
    quality,
    preferWebRtc: input.preferWebRtc ?? true,
    ...(relayLimit ? { relayLimit } : {}),
  };
}

export function parseRemoteScreenQualityOptions(
  input: unknown,
  fallback: RemoteScreenQualityOptions = REMOTE_SCREEN_DEFAULTS
): RemoteScreenQualityOptions | null {
  if (!isRecord(input)) return null;
  const parseBoundedInt = (raw: unknown, def: number, min: number, max: number): number | null => {
    if (raw === undefined) return def;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
    return Math.round(clampNumber(raw, min, max));
  };
  const maxWidth = parseBoundedInt(
    input.maxWidth,
    fallback.maxWidth,
    REMOTE_SCREEN_LIMITS.minWidth,
    REMOTE_SCREEN_LIMITS.maxWidth
  );
  const maxHeight = parseBoundedInt(
    input.maxHeight,
    fallback.maxHeight,
    REMOTE_SCREEN_LIMITS.minHeight,
    REMOTE_SCREEN_LIMITS.maxHeight
  );
  const fps = parseBoundedInt(
    input.fps,
    fallback.fps,
    REMOTE_SCREEN_LIMITS.minFps,
    REMOTE_SCREEN_LIMITS.maxFps
  );
  const quality = parseBoundedInt(
    input.quality,
    fallback.quality,
    REMOTE_SCREEN_LIMITS.minQuality,
    REMOTE_SCREEN_LIMITS.maxQuality
  );
  if (maxWidth === null || maxHeight === null || fps === null || quality === null) return null;
  return { maxWidth, maxHeight, fps, quality };
}

/** undefined：手机没带（旧版，或没走中继）；null：格式不对 */
function parseRelayLimit(value: unknown): RemoteScreenRelayLimit | undefined | null {
  if (value === undefined) return undefined;
  const opts = parseRemoteScreenQualityOptions(value, REMOTE_SCREEN_RELAY_LIMIT);
  if (!opts || !isRecord(value)) return null;
  const { kbps = REMOTE_SCREEN_RELAY_LIMIT.kbps } = value;
  if (typeof kbps !== 'number' || !Number.isFinite(kbps)) return null;
  return { ...opts, kbps: Math.round(clampNumber(kbps, RELAY_MIN_KBPS, RELAY_RAISED_KBPS)) };
}

export function parseRemoteScreenStreamOptions(input: unknown): RemoteScreenStreamOptions | null {
  const opts = parseRemoteScreenQualityOptions(input);
  if (!opts || !isRecord(input)) return null;
  const relayLimit = parseRelayLimit(input.relayLimit);
  if (relayLimit === null) return null;
  return relayLimit ? { ...opts, relayLimit } : opts;
}

/** 对端根本没有这个 IPC（旧版或无界面宿主）；断线、超时等一时失败不算 */
export function isMissingHandlerError(error: unknown): boolean {
  return /no handler registered/i.test(error instanceof Error ? error.message : String(error));
}

export function parseRemoteScreenAck(
  sessionId: unknown,
  seq: unknown
): { sessionId: string; seq: number } | null {
  const id = parseSessionId(sessionId);
  if (!id) return null;
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) return null;
  return { sessionId: id, seq };
}

export function parseRemoteScreenInputCommand(input: unknown): RemoteScreenInputCommand | null {
  if (!isRecord(input) || typeof input.kind !== 'string') return null;
  switch (input.kind) {
    case 'move':
    case 'dragStart':
    case 'dragMove':
    case 'dragEnd': {
      const fx = parseNormalizedCoord(input.fx);
      const fy = parseNormalizedCoord(input.fy);
      if (fx === null || fy === null) return null;
      return { kind: input.kind, fx, fy };
    }
    case 'tap':
    case 'doubleTap':
    case 'rightClick': {
      const fx = parseNormalizedCoord(input.fx);
      const fy = parseNormalizedCoord(input.fy);
      const modifiers = parseModifiers(input.modifiers);
      if (fx === null || fy === null || modifiers === null) return null;
      return modifiers ? { kind: input.kind, fx, fy, modifiers } : { kind: input.kind, fx, fy };
    }
    case 'drag': {
      const fromFx = parseNormalizedCoord(input.fromFx);
      const fromFy = parseNormalizedCoord(input.fromFy);
      const toFx = parseNormalizedCoord(input.toFx);
      const toFy = parseNormalizedCoord(input.toFy);
      if (fromFx === null || fromFy === null || toFx === null || toFy === null) return null;
      if (input.points !== undefined) {
        if (
          !Array.isArray(input.points) ||
          input.points.length > REMOTE_SCREEN_LIMITS.maxDragPoints
        ) {
          return null;
        }
        const points: Array<{ fx: number; fy: number }> = [];
        for (const pt of input.points) {
          if (!isRecord(pt)) return null;
          const fx = parseNormalizedCoord(pt.fx);
          const fy = parseNormalizedCoord(pt.fy);
          if (fx === null || fy === null) return null;
          points.push({ fx, fy });
        }
        return { kind: 'drag', fromFx, fromFy, toFx, toFy, points };
      }
      return { kind: 'drag', fromFx, fromFy, toFx, toFy };
    }
    case 'scroll': {
      const fx = parseNormalizedCoord(input.fx);
      const fy = parseNormalizedCoord(input.fy);
      if (
        fx === null ||
        fy === null ||
        typeof input.dx !== 'number' ||
        !Number.isFinite(input.dx) ||
        typeof input.dy !== 'number' ||
        !Number.isFinite(input.dy)
      ) {
        return null;
      }
      return {
        kind: 'scroll',
        fx,
        fy,
        dx: clampNumber(input.dx, -2000, 2000),
        dy: clampNumber(input.dy, -2000, 2000),
      };
    }
    case 'text': {
      if (
        typeof input.text !== 'string' ||
        input.text.length === 0 ||
        input.text.length > REMOTE_SCREEN_LIMITS.maxTextChars
      ) {
        return null;
      }
      return input.typed === true && isTypedCharacter(input.text)
        ? { kind: 'text', text: input.text, typed: true }
        : { kind: 'text', text: input.text };
    }
    case 'key': {
      if (typeof input.key !== 'string') return null;
      const key = input.key.trim();
      if (!key || key.length > REMOTE_SCREEN_LIMITS.maxKeyChars) return null;
      const modifiers = parseModifiers(input.modifiers);
      if (modifiers === null) return null;
      return modifiers ? { kind: 'key', key, modifiers } : { kind: 'key', key };
    }
    case 'clipboardPaste': {
      if (
        typeof input.text !== 'string' ||
        input.text.length === 0 ||
        input.text.length > REMOTE_SCREEN_LIMITS.maxClipboardChars
      ) {
        return null;
      }
      if (input.paste !== undefined && typeof input.paste !== 'boolean') return null;
      return input.paste !== undefined
        ? { kind: 'clipboardPaste', text: input.text, paste: input.paste }
        : { kind: 'clipboardPaste', text: input.text };
    }
    case 'clipboardImage': {
      if (
        typeof input.imagePngBase64 !== 'string' ||
        input.imagePngBase64.length === 0 ||
        input.imagePngBase64.length > REMOTE_SCREEN_LIMITS.maxClipboardImageBase64Chars
      ) {
        return null;
      }
      if (input.paste !== undefined && typeof input.paste !== 'boolean') return null;
      return input.paste !== undefined
        ? { kind: 'clipboardImage', imagePngBase64: input.imagePngBase64, paste: input.paste }
        : { kind: 'clipboardImage', imagePngBase64: input.imagePngBase64 };
    }
    default:
      return null;
  }
}

/** 键盘上一个键能打出的可见字符（含空格） */
export function isTypedCharacter(text: string): boolean {
  return /^[ -~]$/.test(text);
}

/** 锁屏时只转发键盘：一次一个字符或一个按键。鼠标、粘贴和整段文字不收 */
export function parseRemoteScreenLockInputCommand(
  input: unknown
): RemoteScreenLockInputCommand | null {
  const command = parseRemoteScreenInputCommand(input);
  if (command?.kind === 'key') return command;
  if (command?.kind !== 'text') return null;
  const [char, ...rest] = command.text;
  return rest.length === 0 && char >= ' ' && char !== '\u007f'
    ? { kind: 'text', text: char }
    : null;
}

/** 会提交密码的按键：回车的各种写法，以及等同回车的 Ctrl+M、Ctrl+J */
export function isLockInputSubmit(command: RemoteScreenLockInputCommand): boolean {
  if (command.kind !== 'key') return false;
  const key = command.key.trim().toLowerCase();
  if (key === 'enter' || key === 'return') return true;
  return (key === 'm' || key === 'j') && command.modifiers?.includes('ctrl') === true;
}

function parseIceServers(value: unknown): RemoteScreenIceServer[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > REMOTE_SCREEN_LIMITS.maxIceServers) return null;
  const out: RemoteScreenIceServer[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    const urls = item.urls;
    const validUrls =
      (typeof urls === 'string' && urls.length > 0 && urls.length <= 512) ||
      (Array.isArray(urls) &&
        urls.length > 0 &&
        urls.length <= 4 &&
        urls.every((u) => typeof u === 'string' && u.length > 0 && u.length <= 512));
    if (!validUrls) return null;
    if (item.username !== undefined && typeof item.username !== 'string') return null;
    if (item.credential !== undefined && typeof item.credential !== 'string') return null;
    out.push({
      urls: urls as string | string[],
      ...(item.username !== undefined ? { username: item.username } : {}),
      ...(item.credential !== undefined ? { credential: item.credential } : {}),
    });
  }
  return out;
}

export function parseRemoteScreenSignal(input: unknown): RemoteScreenSignalToHost | null {
  if (!isRecord(input) || typeof input.kind !== 'string') return null;
  const sessionId = parseSessionId(input.sessionId);
  if (!sessionId) return null;
  switch (input.kind) {
    case 'request-offer': {
      const iceServers = parseIceServers(input.iceServers);
      if (iceServers === null) return null;
      return {
        kind: 'request-offer',
        sessionId,
        ...(iceServers ? { iceServers } : {}),
        ...(input.lowLatency === true ? { lowLatency: true } : {}),
        ...(input.audio === true ? { audio: true } : {}),
      };
    }
    case 'answer': {
      if (
        typeof input.sdp !== 'string' ||
        input.sdp.length === 0 ||
        input.sdp.length > REMOTE_SCREEN_LIMITS.maxSdpChars
      ) {
        return null;
      }
      return { kind: 'answer', sessionId, sdp: input.sdp };
    }
    case 'ice': {
      if (
        typeof input.candidate !== 'string' ||
        input.candidate.length > REMOTE_SCREEN_LIMITS.maxIceCandidateChars
      ) {
        return null;
      }
      if (input.sdpMid !== undefined && input.sdpMid !== null && typeof input.sdpMid !== 'string') {
        return null;
      }
      if (
        input.sdpMLineIndex !== undefined &&
        input.sdpMLineIndex !== null &&
        (typeof input.sdpMLineIndex !== 'number' || !Number.isInteger(input.sdpMLineIndex))
      ) {
        return null;
      }
      return {
        kind: 'ice',
        sessionId,
        candidate: input.candidate,
        ...(input.sdpMid !== undefined ? { sdpMid: input.sdpMid } : {}),
        ...(input.sdpMLineIndex !== undefined ? { sdpMLineIndex: input.sdpMLineIndex } : {}),
      };
    }
    case 'downgrade': {
      if (input.reason !== undefined && typeof input.reason !== 'string') return null;
      return input.reason !== undefined
        ? { kind: 'downgrade', sessionId, reason: input.reason.slice(0, 200) }
        : { kind: 'downgrade', sessionId };
    }
    case 'video-playing':
      return { kind: 'video-playing', sessionId };
    case 'request-screen-state':
      return { kind: 'request-screen-state', sessionId };
    case 'request-native-offer': {
      const iceServers = parseIceServers(input.iceServers);
      if (iceServers === null) return null;
      if (!Array.isArray(input.codecs) || input.codecs.length === 0 || input.codecs.length > 4) {
        return null;
      }
      const codecs: RemoteScreenNativeCodec[] = [];
      for (const item of input.codecs) {
        if (item !== 'hevc' && item !== 'h264' && item !== 'h264_yuv444') return null;
        if (!codecs.includes(item)) codecs.push(item);
      }
      return {
        kind: 'request-native-offer',
        sessionId,
        codecs,
        ...(input.yuv444 === true ? { yuv444: true } : {}),
        ...(input.hybridTiles === true ? { hybridTiles: true } : {}),
        ...(iceServers ? { iceServers } : {}),
      };
    }
    case 'native-answer': {
      if (
        typeof input.sdp !== 'string' ||
        input.sdp.length === 0 ||
        input.sdp.length > REMOTE_SCREEN_LIMITS.maxSdpChars
      ) {
        return null;
      }
      return { kind: 'native-answer', sessionId, sdp: input.sdp };
    }
    case 'native-ice': {
      if (
        typeof input.candidate !== 'string' ||
        input.candidate.length > REMOTE_SCREEN_LIMITS.maxIceCandidateChars
      ) {
        return null;
      }
      if (input.sdpMid !== undefined && input.sdpMid !== null && typeof input.sdpMid !== 'string') {
        return null;
      }
      if (
        input.sdpMLineIndex !== undefined &&
        input.sdpMLineIndex !== null &&
        (typeof input.sdpMLineIndex !== 'number' || !Number.isInteger(input.sdpMLineIndex))
      ) {
        return null;
      }
      return {
        kind: 'native-ice',
        sessionId,
        candidate: input.candidate,
        ...(input.sdpMid !== undefined ? { sdpMid: input.sdpMid } : {}),
        ...(input.sdpMLineIndex !== undefined ? { sdpMLineIndex: input.sdpMLineIndex } : {}),
      };
    }
    case 'native-downgrade': {
      if (input.reason !== undefined && typeof input.reason !== 'string') return null;
      return input.reason !== undefined
        ? { kind: 'native-downgrade', sessionId, reason: input.reason.slice(0, 200) }
        : { kind: 'native-downgrade', sessionId };
    }
    case 'native-keyframe':
      return { kind: 'native-keyframe', sessionId };
    case 'request-audio-offer': {
      const iceServers = parseIceServers(input.iceServers);
      if (iceServers === null) return null;
      return {
        kind: 'request-audio-offer',
        sessionId,
        ...(iceServers ? { iceServers } : {}),
      };
    }
    case 'audio-answer': {
      if (
        typeof input.sdp !== 'string' ||
        input.sdp.length === 0 ||
        input.sdp.length > REMOTE_SCREEN_LIMITS.maxSdpChars
      ) {
        return null;
      }
      return { kind: 'audio-answer', sessionId, sdp: input.sdp };
    }
    case 'audio-ice': {
      if (
        typeof input.candidate !== 'string' ||
        input.candidate.length > REMOTE_SCREEN_LIMITS.maxIceCandidateChars
      ) {
        return null;
      }
      if (input.sdpMid !== undefined && input.sdpMid !== null && typeof input.sdpMid !== 'string') {
        return null;
      }
      if (
        input.sdpMLineIndex !== undefined &&
        input.sdpMLineIndex !== null &&
        (typeof input.sdpMLineIndex !== 'number' || !Number.isInteger(input.sdpMLineIndex))
      ) {
        return null;
      }
      return {
        kind: 'audio-ice',
        sessionId,
        candidate: input.candidate,
        ...(input.sdpMid !== undefined ? { sdpMid: input.sdpMid } : {}),
        ...(input.sdpMLineIndex !== undefined ? { sdpMLineIndex: input.sdpMLineIndex } : {}),
      };
    }
    case 'audio-stop':
      return { kind: 'audio-stop', sessionId };
    case 'clipboard-sync-toggle':
      if (typeof input.enabled !== 'boolean') return null;
      return { kind: 'clipboard-sync-toggle', sessionId, enabled: input.enabled };
    case 'privacy-mode':
      if (typeof input.enabled !== 'boolean') return null;
      return { kind: 'privacy-mode', sessionId, enabled: input.enabled };
    case 'auto-lock-on-disconnect':
      if (typeof input.enabled !== 'boolean') return null;
      return { kind: 'auto-lock-on-disconnect', sessionId, enabled: input.enabled };
    case 'power-action':
      if (input.action !== 'lock' && input.action !== 'sleep') return null;
      return { kind: 'power-action', sessionId, action: input.action };
    case 'set-display-mode': {
      const width =
        typeof input.width === 'number' && Number.isInteger(input.width) ? input.width : 0;
      const height =
        typeof input.height === 'number' && Number.isInteger(input.height) ? input.height : 0;
      if (
        width < REMOTE_SCREEN_LIMITS.minWidth ||
        width > 7680 ||
        height < REMOTE_SCREEN_LIMITS.minHeight ||
        height > 4320
      ) {
        return null;
      }
      return { kind: 'set-display-mode', sessionId, width, height };
    }
    case 'restore-display-mode':
      return { kind: 'restore-display-mode', sessionId };
    default:
      return null;
  }
}

/** Map normalized [0, 1] coordinates into display/window screen coordinates. */
export function mapNormalizedToSourcePoint(
  fx: number,
  fy: number,
  rect: SourceRect
): { x: number; y: number } {
  const maxX = rect.width > 1 ? rect.width - 1 : 0;
  const maxY = rect.height > 1 ? rect.height - 1 : 0;
  return {
    x: Math.round(rect.x + clamp01(fx) * maxX),
    y: Math.round(rect.y + clamp01(fy) * maxY),
  };
}

/**
 * Convert a client pointer coordinate inside an `object-fit: contain` stage into
 * normalized `[0, 1]` coordinates over the actual rendered content box, stripping letterbox margins.
 */
export function clientPointToNormalizedContain(
  clientX: number,
  clientY: number,
  container: ContainerRect,
  contentWidth: number,
  contentHeight: number
): { fx: number; fy: number; inside: boolean } {
  if (container.width <= 0 || container.height <= 0 || contentWidth <= 0 || contentHeight <= 0) {
    return { fx: 0, fy: 0, inside: false };
  }
  const scale = Math.min(container.width / contentWidth, container.height / contentHeight);
  const renderedWidth = contentWidth * scale;
  const renderedHeight = contentHeight * scale;
  const offsetX = (container.width - renderedWidth) / 2;
  const offsetY = (container.height - renderedHeight) / 2;
  const rawFx = (clientX - container.left - offsetX) / renderedWidth;
  const rawFy = (clientY - container.top - offsetY) / renderedHeight;
  const inside = rawFx >= 0 && rawFx <= 1 && rawFy >= 0 && rawFy <= 1;
  return {
    fx: clamp01(rawFx),
    fy: clamp01(rawFy),
    inside,
  };
}

/** Convert normalized `[0, 1]` coordinates back into stage-local pixels inside `object-fit: contain`. */
export function normalizedToContainPosition(
  fx: number,
  fy: number,
  containerWidth: number,
  containerHeight: number,
  contentWidth: number,
  contentHeight: number
): { x: number; y: number } {
  if (containerWidth <= 0 || containerHeight <= 0 || contentWidth <= 0 || contentHeight <= 0) {
    return { x: 0, y: 0 };
  }
  const scale = Math.min(containerWidth / contentWidth, containerHeight / contentHeight);
  const renderedWidth = contentWidth * scale;
  const renderedHeight = contentHeight * scale;
  const offsetX = (containerWidth - renderedWidth) / 2;
  const offsetY = (containerHeight - renderedHeight) / 2;
  return {
    x: offsetX + clamp01(fx) * renderedWidth,
    y: offsetY + clamp01(fy) * renderedHeight,
  };
}

/** Scale source dimensions to fit inside maxWidth x maxHeight preserving aspect ratio. */
export function fitAspectSize(
  sourceWidth: number,
  sourceHeight: number,
  maxWidth: number,
  maxHeight: number
): { width: number; height: number } {
  if (sourceWidth <= 0 || sourceHeight <= 0) {
    return { width: Math.max(1, Math.round(maxWidth)), height: Math.max(1, Math.round(maxHeight)) };
  }
  const scale = Math.min(1, maxWidth / sourceWidth, maxHeight / sourceHeight);
  return {
    width: Math.max(1, Math.round(sourceWidth * scale)),
    height: Math.max(1, Math.round(sourceHeight * scale)),
  };
}
