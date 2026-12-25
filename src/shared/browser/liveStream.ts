/** 远端实时浏览器流协议类型与纯函数边界校验（不依赖 electron / react / node:*） */

export interface BrowserLiveSubscribeOptions {
  /** JPEG 质量 10..100（默认 70） */
  quality?: number;
  /** 输出画面最大宽度 px（默认 1280，范围 160..2560） */
  maxWidth?: number;
  /** 输出画面最大高度 px（默认 900，范围 160..2560） */
  maxHeight?: number;
  /** 每 N 个合成帧采样 1 帧（默认 1，范围 1..10） */
  everyNthFrame?: number;
}

export interface ResolvedBrowserLiveOptions {
  quality: number;
  maxWidth: number;
  maxHeight: number;
  everyNthFrame: number;
}

export interface BrowserLiveSubscribeRequest {
  tabId: string;
  conversationId?: string;
  options?: BrowserLiveSubscribeOptions;
}

export interface BrowserLiveTabClaim {
  conversationId: string;
  name: string;
}

export interface BrowserLiveTabSummary {
  tabId: string;
  conversationId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  locked: boolean;
  devtoolsOpen: boolean;
  claimedBy: BrowserLiveTabClaim | null;
  active: boolean;
  /** 用户已接管。占用者还在，但横幅应收起，直到对方下一次操作重新占用。 */
  tookOver?: boolean;
}

export type BrowserLiveSubscribeErrorCode =
  | 'devtools-open'
  | 'tab-not-found'
  | 'attach-failed'
  | 'invalid-request';

export type BrowserLiveSubscribeResult =
  | {
      ok: true;
      tabId: string;
      state: BrowserLiveTabSummary;
    }
  | {
      ok: false;
      code: BrowserLiveSubscribeErrorCode;
      error: string;
    };

export interface BrowserLiveFrame {
  tabId: string;
  seq: number;
  /** CDP Page.screencastFrame 的 sessionId，用于 Page.screencastFrameAck */
  sessionId: number;
  width: number;
  height: number;
  mime: 'image/jpeg';
  dataBase64: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  locked: boolean;
  claimedBy: BrowserLiveTabClaim | null;
  tookOver?: boolean;
  timestamp: number;
}

export type BrowserLiveStopReason = 'tab-closed' | 'devtools-open' | 'detached' | 'unsubscribed';

export type BrowserLiveStatusEvent =
  | {
      tabId: string;
      kind: 'stopped';
      reason: BrowserLiveStopReason;
      error?: string;
    }
  | {
      tabId: string;
      kind: 'state';
      state: BrowserLiveTabSummary;
    };

export interface BrowserLiveAckRequest {
  tabId: string;
  seq: number;
  sessionId?: number;
}

export interface BrowserLiveModifiers {
  shift?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  meta?: boolean;
}

export type BrowserLiveInputAction =
  | { kind: 'tap'; fx: number; fy: number }
  | { kind: 'doubleTap'; fx: number; fy: number }
  | { kind: 'scroll'; fx: number; fy: number; dx: number; dy: number }
  | { kind: 'type'; text: string }
  | { kind: 'key'; key: string; modifiers?: BrowserLiveModifiers }
  | { kind: 'navigate'; url: string }
  | { kind: 'back' }
  | { kind: 'forward' }
  | { kind: 'reload' }
  | { kind: 'takeover' }
  | { kind: 'release' };

export interface BrowserLiveInputRequest {
  tabId: string;
  conversationId?: string;
  action: BrowserLiveInputAction;
}

export type BrowserLiveInputResult =
  | { ok: true; state?: BrowserLiveTabSummary }
  | { ok: false; error: string };

export const DEFAULT_LIVE_STREAM_OPTIONS: Readonly<ResolvedBrowserLiveOptions> = {
  quality: 70,
  maxWidth: 1280,
  maxHeight: 900,
  everyNthFrame: 1,
};

const MAX_TYPE_CHARS = 4096;
const MAX_KEY_LENGTH = 64;
const MAX_URL_LENGTH = 8192;
const MAX_SCROLL_DELTA = 10_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

export function resolveBrowserLiveOptions(
  options?: BrowserLiveSubscribeOptions
): ResolvedBrowserLiveOptions {
  return {
    quality: clampInt(options?.quality, DEFAULT_LIVE_STREAM_OPTIONS.quality, 10, 100),
    maxWidth: clampInt(options?.maxWidth, DEFAULT_LIVE_STREAM_OPTIONS.maxWidth, 160, 2560),
    maxHeight: clampInt(options?.maxHeight, DEFAULT_LIVE_STREAM_OPTIONS.maxHeight, 160, 2560),
    everyNthFrame: clampInt(
      options?.everyNthFrame,
      DEFAULT_LIVE_STREAM_OPTIONS.everyNthFrame,
      1,
      10
    ),
  };
}

export function parseBrowserLiveSubscribeRequest(raw: unknown): BrowserLiveSubscribeRequest | null {
  if (!isRecord(raw) || !isNonEmptyString(raw.tabId)) return null;
  const conversationId = isNonEmptyString(raw.conversationId) ? raw.conversationId : undefined;
  let options: BrowserLiveSubscribeOptions | undefined;
  if (isRecord(raw.options)) {
    options = {
      ...(typeof raw.options.quality === 'number' ? { quality: raw.options.quality } : {}),
      ...(typeof raw.options.maxWidth === 'number' ? { maxWidth: raw.options.maxWidth } : {}),
      ...(typeof raw.options.maxHeight === 'number' ? { maxHeight: raw.options.maxHeight } : {}),
      ...(typeof raw.options.everyNthFrame === 'number'
        ? { everyNthFrame: raw.options.everyNthFrame }
        : {}),
    };
  }
  return {
    tabId: raw.tabId,
    ...(conversationId ? { conversationId } : {}),
    ...(options ? { options } : {}),
  };
}

export function parseBrowserLiveAckRequest(raw: unknown): BrowserLiveAckRequest | null {
  if (!isRecord(raw) || !isNonEmptyString(raw.tabId)) return null;
  if (typeof raw.seq !== 'number' || !Number.isInteger(raw.seq) || raw.seq < 0) return null;
  const sessionId =
    typeof raw.sessionId === 'number' && Number.isInteger(raw.sessionId) && raw.sessionId >= 0
      ? raw.sessionId
      : undefined;
  return {
    tabId: raw.tabId,
    seq: raw.seq,
    ...(sessionId !== undefined ? { sessionId } : {}),
  };
}

function parseUnitCoord(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return clampUnit(value);
}

function parseScrollDelta(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(MAX_SCROLL_DELTA, Math.max(-MAX_SCROLL_DELTA, value));
}

function parseModifiers(raw: unknown): BrowserLiveModifiers | undefined {
  if (!isRecord(raw)) return undefined;
  const out: BrowserLiveModifiers = {};
  if (raw.shift === true) out.shift = true;
  if (raw.ctrl === true) out.ctrl = true;
  if (raw.alt === true) out.alt = true;
  if (raw.meta === true) out.meta = true;
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseInputAction(raw: unknown): BrowserLiveInputAction | null {
  if (!isRecord(raw) || typeof raw.kind !== 'string') return null;
  switch (raw.kind) {
    case 'tap':
    case 'doubleTap': {
      const fx = parseUnitCoord(raw.fx);
      const fy = parseUnitCoord(raw.fy);
      if (fx === null || fy === null) return null;
      return { kind: raw.kind, fx, fy };
    }
    case 'scroll': {
      const fx = parseUnitCoord(raw.fx);
      const fy = parseUnitCoord(raw.fy);
      const dx = parseScrollDelta(raw.dx);
      const dy = parseScrollDelta(raw.dy);
      if (fx === null || fy === null || dx === null || dy === null) return null;
      return { kind: 'scroll', fx, fy, dx, dy };
    }
    case 'type': {
      if (typeof raw.text !== 'string' || raw.text.length === 0 || raw.text.length > MAX_TYPE_CHARS)
        return null;
      return { kind: 'type', text: raw.text };
    }
    case 'key': {
      if (typeof raw.key !== 'string' || raw.key.length === 0 || raw.key.length > MAX_KEY_LENGTH)
        return null;
      const modifiers = parseModifiers(raw.modifiers);
      return modifiers ? { kind: 'key', key: raw.key, modifiers } : { kind: 'key', key: raw.key };
    }
    case 'navigate': {
      if (typeof raw.url !== 'string' || !raw.url.trim() || raw.url.length > MAX_URL_LENGTH)
        return null;
      return { kind: 'navigate', url: raw.url.trim() };
    }
    case 'back':
    case 'forward':
    case 'reload':
    case 'takeover':
    case 'release':
      return { kind: raw.kind };
    default:
      return null;
  }
}

export function parseBrowserLiveInputRequest(raw: unknown): BrowserLiveInputRequest | null {
  if (!isRecord(raw) || !isNonEmptyString(raw.tabId)) return null;
  const action = parseInputAction(raw.action);
  if (!action) return null;
  const conversationId = isNonEmptyString(raw.conversationId) ? raw.conversationId : undefined;
  return {
    tabId: raw.tabId,
    ...(conversationId ? { conversationId } : {}),
    action,
  };
}

/** 将归一化坐标 [0, 1] 映射到页面视口像素坐标 */
export function normalizedToViewportPoint(
  fx: number,
  fy: number,
  width: number,
  height: number
): { x: number; y: number } {
  const safeW = Number.isFinite(width) && width > 0 ? width : 1;
  const safeH = Number.isFinite(height) && height > 0 ? height : 1;
  const x = Math.min(Math.max(0, safeW - 1), Math.round(clampUnit(fx) * safeW));
  const y = Math.min(Math.max(0, safeH - 1), Math.round(clampUnit(fy) * safeH));
  return { x, y };
}

export interface LiveContainRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * 将容器内的指针坐标映射到 object-fit: contain 画面上的归一化坐标 [0, 1]。
 * 落在黑边（letterbox/pillarbox）区域时返回 null。
 */
export function clientPointToNormalized(
  clientX: number,
  clientY: number,
  containerRect: LiveContainRect,
  frameWidth: number,
  frameHeight: number
): { fx: number; fy: number } | null {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    containerRect.width <= 0 ||
    containerRect.height <= 0 ||
    frameWidth <= 0 ||
    frameHeight <= 0
  ) {
    return null;
  }
  const scale = Math.min(containerRect.width / frameWidth, containerRect.height / frameHeight);
  const renderedWidth = frameWidth * scale;
  const renderedHeight = frameHeight * scale;
  const offsetX = (containerRect.width - renderedWidth) / 2;
  const offsetY = (containerRect.height - renderedHeight) / 2;
  const relX = clientX - containerRect.left - offsetX;
  const relY = clientY - containerRect.top - offsetY;
  if (relX < 0 || relX > renderedWidth || relY < 0 || relY > renderedHeight) {
    return null;
  }
  return {
    fx: clampUnit(relX / renderedWidth),
    fy: clampUnit(relY / renderedHeight),
  };
}

export type ElectronInputModifier = 'shift' | 'control' | 'alt' | 'meta';

export function toElectronModifiers(modifiers?: BrowserLiveModifiers): ElectronInputModifier[] {
  if (!modifiers) return [];
  const out: ElectronInputModifier[] = [];
  if (modifiers.shift) out.push('shift');
  if (modifiers.ctrl) out.push('control');
  if (modifiers.alt) out.push('alt');
  if (modifiers.meta) out.push('meta');
  return out;
}

const DOM_KEY_TO_ELECTRON: Readonly<Record<string, string>> = {
  Enter: 'Return',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ' ': 'Space',
  Esc: 'Escape',
};

export function mapDomKeyToElectronKeyCode(key: string): string {
  return DOM_KEY_TO_ELECTRON[key] ?? key;
}
