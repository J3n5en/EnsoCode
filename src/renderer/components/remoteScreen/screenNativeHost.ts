import {
  clamp01,
  REMOTE_SCREEN_LIMITS,
  type RemoteScreenInputCommand,
  type RemoteScreenModifier,
} from '@shared/computer/remoteScreen';
import type { CursorPoint } from './screenMoveSender';

export type NativeScreenOrientation = 'auto' | 'landscape' | 'portrait';

export interface NativeRemoteScreenActiveOptions {
  keepScreenOn?: boolean;
  immersive?: boolean;
  highRefreshRate?: boolean;
  capturePointer?: boolean;
  excludeEdgeGestures?: boolean;
}

export interface NativePipAspectRatio {
  width: number;
  height: number;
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

export interface EnsoNativeRemoteScreenBridge {
  readonly platform?: string;
  readonly remoteScreen?: boolean;
  setScreenOrientation?(mode: NativeScreenOrientation): void;
  setRemoteScreenActive?(active: boolean, opts?: NativeRemoteScreenActiveOptions): void;
  enterScreenPip?(aspect?: NativePipAspectRatio): Promise<boolean>;
  exitScreenPip?(): void;
  onScreenPipState?(cb: (active: boolean) => void): void;
  readClipboard?(): Promise<NativeClipboardPayload | null>;
  writeClipboard?(payload: NativeClipboardPayload): Promise<boolean>;
  onNativePointer?(cb: (ev: NativePointerEvent) => void): void;
  onNativeKey?(cb: (ev: NativeKeyEvent) => void): void;
  setPipAuto?(enabled: boolean): void;
}

interface BridgeMuxState {
  pipWired: boolean;
  pipActive: boolean;
  pipListeners: Set<(active: boolean) => void>;
  pointerWired: boolean;
  pointerListeners: Set<(ev: NativePointerEvent) => void>;
  keyWired: boolean;
  keyListeners: Set<(ev: NativeKeyEvent) => void>;
}

const bridgeStates = new WeakMap<EnsoNativeRemoteScreenBridge, BridgeMuxState>();

function muxStateFor(bridge: EnsoNativeRemoteScreenBridge): BridgeMuxState {
  let state = bridgeStates.get(bridge);
  if (!state) {
    state = {
      pipWired: false,
      pipActive: false,
      pipListeners: new Set(),
      pointerWired: false,
      pointerListeners: new Set(),
      keyWired: false,
      keyListeners: new Set(),
    };
    bridgeStates.set(bridge, state);
  }
  return state;
}

/** 安全读取原生壳注入在当前窗口或顶层宿主窗口的 `window.__ensoNative` 桥接对象 */
export function getRemoteScreenNativeHost(): EnsoNativeRemoteScreenBridge | null {
  if (typeof window === 'undefined') return null;
  const direct = (window as unknown as { __ensoNative?: unknown }).__ensoNative;
  if (direct && typeof direct === 'object') {
    return direct as EnsoNativeRemoteScreenBridge;
  }
  try {
    if (window.top && window.top !== window) {
      const topHost = (window.top as unknown as { __ensoNative?: unknown }).__ensoNative;
      if (topHost && typeof topHost === 'object') {
        return topHost as EnsoNativeRemoteScreenBridge;
      }
    }
  } catch {}
  return null;
}

export function hasNativeRemoteScreen(): boolean {
  return Boolean(getRemoteScreenNativeHost()?.remoteScreen);
}

export function hasNativeOrientationLock(): boolean {
  const host = getRemoteScreenNativeHost();
  return Boolean(host?.remoteScreen && typeof host.setScreenOrientation === 'function');
}

export function hasNativeScreenPip(): boolean {
  const host = getRemoteScreenNativeHost();
  return typeof host?.enterScreenPip === 'function';
}

export function hasNativeClipboardRead(): boolean {
  return typeof getRemoteScreenNativeHost()?.readClipboard === 'function';
}

export function hasNativeClipboardWrite(): boolean {
  return typeof getRemoteScreenNativeHost()?.writeClipboard === 'function';
}

export function hasNativePointer(): boolean {
  return typeof getRemoteScreenNativeHost()?.onNativePointer === 'function';
}

export function hasNativeKey(): boolean {
  return typeof getRemoteScreenNativeHost()?.onNativeKey === 'function';
}

export function setNativeRemoteScreenActive(
  active: boolean,
  opts?: NativeRemoteScreenActiveOptions
): void {
  const host = getRemoteScreenNativeHost();
  if (!host?.remoteScreen || typeof host.setRemoteScreenActive !== 'function') return;
  try {
    if (active) host.setRemoteScreenActive(true, opts);
    else host.setRemoteScreenActive(false);
  } catch {}
}

export function setNativeScreenOrientation(mode: NativeScreenOrientation): void {
  const host = getRemoteScreenNativeHost();
  if (!host?.remoteScreen || typeof host.setScreenOrientation !== 'function') return;
  try {
    host.setScreenOrientation(mode);
  } catch {}
}

export function nextOrientationMode(mode: NativeScreenOrientation): NativeScreenOrientation {
  if (mode === 'auto') return 'landscape';
  if (mode === 'landscape') return 'portrait';
  return 'auto';
}

/** Android PictureInPictureParams 限制宽高比在 1:2.39 到 2.39:1 之间，越界会抛 IllegalArgumentException */
const MIN_PIP_RATIO = 0.42;
const MAX_PIP_RATIO = 2.39;

export function normalizePipAspect(
  width: number,
  height: number
): NativePipAspectRatio | undefined {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return undefined;
  }
  const ratio = width / height;
  if (ratio > MAX_PIP_RATIO) {
    return { width: 239, height: 100 };
  }
  if (ratio < MIN_PIP_RATIO) {
    return { width: 100, height: 238 };
  }
  return {
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
  };
}

export function isNativeScreenPipActive(): boolean {
  const host = getRemoteScreenNativeHost();
  if (!host) return false;
  return bridgeStates.get(host)?.pipActive === true;
}

export async function enterNativeScreenPip(aspect?: NativePipAspectRatio): Promise<boolean> {
  const host = getRemoteScreenNativeHost();
  if (typeof host?.enterScreenPip !== 'function') return false;
  const ok = Boolean(await host.enterScreenPip(aspect));
  if (ok) {
    muxStateFor(host).pipActive = true;
  }
  return ok;
}

export function exitNativeScreenPip(): void {
  const host = getRemoteScreenNativeHost();
  if (!host) return;
  const state = bridgeStates.get(host);
  if (state) state.pipActive = false;
  if (typeof host.exitScreenPip !== 'function') return;
  try {
    host.exitScreenPip();
  } catch {}
}

export function subscribeNativeScreenPipState(cb: (active: boolean) => void): () => void {
  const host = getRemoteScreenNativeHost();
  if (!host || typeof host.onScreenPipState !== 'function') return () => {};
  const state = muxStateFor(host);
  if (!state.pipWired) {
    state.pipWired = true;
    try {
      host.onScreenPipState((rawActive) => {
        const active = rawActive === true;
        state.pipActive = active;
        for (const listener of [...state.pipListeners]) {
          try {
            listener(active);
          } catch {}
        }
      });
    } catch {
      state.pipWired = false;
    }
  }
  state.pipListeners.add(cb);
  return () => {
    state.pipListeners.delete(cb);
  };
}

export type NativeClipboardReadOutcome =
  | { handled: true; payload: NativeClipboardPayload | null }
  | { handled: false };

export async function tryReadNativeClipboard(): Promise<NativeClipboardReadOutcome> {
  const host = getRemoteScreenNativeHost();
  if (typeof host?.readClipboard !== 'function') return { handled: false };
  try {
    const raw = await host.readClipboard();
    if (!raw || typeof raw !== 'object') {
      return { handled: true, payload: null };
    }
    const image =
      typeof raw.imagePngBase64 === 'string' &&
      raw.imagePngBase64.length > 0 &&
      raw.imagePngBase64.length <= REMOTE_SCREEN_LIMITS.maxClipboardImageBase64Chars
        ? raw.imagePngBase64
        : undefined;
    if (image) {
      return { handled: true, payload: { imagePngBase64: image } };
    }
    const text =
      typeof raw.text === 'string' && raw.text.length > 0
        ? raw.text.length > REMOTE_SCREEN_LIMITS.maxClipboardChars
          ? raw.text.slice(0, REMOTE_SCREEN_LIMITS.maxClipboardChars)
          : raw.text
        : undefined;
    if (text) {
      return { handled: true, payload: { text } };
    }
    return { handled: true, payload: null };
  } catch {
    return { handled: false };
  }
}

export async function tryWriteNativeClipboard(payload: NativeClipboardPayload): Promise<boolean> {
  const host = getRemoteScreenNativeHost();
  if (typeof host?.writeClipboard !== 'function') return false;
  if (!payload.text && !payload.imagePngBase64) return false;
  try {
    return Boolean(await host.writeClipboard(payload));
  } catch {
    return false;
  }
}

function parseNativePointerEvent(raw: unknown): NativePointerEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const kind = value.kind;
  if (kind !== 'move' && kind !== 'down' && kind !== 'up' && kind !== 'wheel') return null;
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  return {
    kind,
    dx: num(value.dx),
    dy: num(value.dy),
    button: num(value.button),
    deltaX: num(value.deltaX),
    deltaY: num(value.deltaY),
  };
}

export function subscribeNativePointer(cb: (ev: NativePointerEvent) => void): () => void {
  const host = getRemoteScreenNativeHost();
  if (!host || typeof host.onNativePointer !== 'function') return () => {};
  const state = muxStateFor(host);
  if (!state.pointerWired) {
    state.pointerWired = true;
    try {
      host.onNativePointer((raw) => {
        const parsed = parseNativePointerEvent(raw);
        if (!parsed) return;
        for (const listener of [...state.pointerListeners]) {
          try {
            listener(parsed);
          } catch {}
        }
      });
    } catch {
      state.pointerWired = false;
    }
  }
  state.pointerListeners.add(cb);
  return () => {
    state.pointerListeners.delete(cb);
  };
}

function parseNativeKeyEvent(raw: unknown): NativeKeyEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (value.type !== 'down' && value.type !== 'up') return null;
  if (typeof value.code !== 'string' || typeof value.key !== 'string') return null;
  return {
    type: value.type,
    code: value.code,
    key: value.key,
    ctrl: value.ctrl === true,
    alt: value.alt === true,
    shift: value.shift === true,
    meta: value.meta === true,
  };
}

export function subscribeNativeKey(cb: (ev: NativeKeyEvent) => void): () => void {
  const host = getRemoteScreenNativeHost();
  if (!host || typeof host.onNativeKey !== 'function') return () => {};
  const state = muxStateFor(host);
  if (!state.keyWired) {
    state.keyWired = true;
    try {
      host.onNativeKey((raw) => {
        const parsed = parseNativeKeyEvent(raw);
        if (!parsed) return;
        for (const listener of [...state.keyListeners]) {
          try {
            listener(parsed);
          } catch {}
        }
      });
    } catch {
      state.keyWired = false;
    }
  }
  state.keyListeners.add(cb);
  return () => {
    state.keyListeners.delete(cb);
  };
}

/**
 * 监听原生返回手势事件 `enso:back-pressed`。
 * Desk 页面可能运行在手机壳的 iframe 内，因此同时监听当前 window 与可访问的顶层 window，
 * 已调用 preventDefault() 的事件不重复处理。
 */
export function subscribeNativeBackPressed(cb: (event: Event) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const targets: Window[] = [window];
  try {
    if (window.top && window.top !== window) {
      targets.push(window.top);
    }
  } catch {}
  const handler = (event: Event) => {
    if (event.defaultPrevented) return;
    cb(event);
  };
  for (const target of targets) {
    target.addEventListener('enso:back-pressed', handler);
  }
  return () => {
    for (const target of targets) {
      target.removeEventListener('enso:back-pressed', handler);
    }
  };
}

const NATIVE_DRAG_THRESHOLD_PX = 3;
const NATIVE_DOUBLE_CLICK_MS = 350;
const NATIVE_DOUBLE_CLICK_DIST = 0.03;

export interface NativePointerControllerDeps {
  getCursor: () => CursorPoint;
  setCursor: (point: CursorPoint) => void;
  getViewportSize: () => { width: number; height: number };
  getModifiers: () => readonly RemoteScreenModifier[];
  consumeModifiers: () => void;
  getRemotePlatform: () => string;
  pushMove: (point: CursorPoint) => void;
  startDrag: (point: CursorPoint) => void;
  moveDrag: (point: CursorPoint) => void;
  endDrag: (point: CursorPoint) => void;
  cancelDrag: () => void;
  pushScroll: (delta: { fx: number; fy: number; dx: number; dy: number }) => void;
  sendInput: (command: RemoteScreenInputCommand) => void;
  now?: () => number;
}

export interface NativePointerController {
  handleEvent(ev: NativePointerEvent): void;
  cancel(): void;
}

/**
 * 将 Android `requestPointerCapture` 捕获到的相对鼠标移动、左/中/右键和滚轮事件
 * 转换为现有远程控屏输入指令，保持实时拖拽流式发送与中断释放不变量（PR-1079）。
 */
export function createNativePointerController(
  deps: NativePointerControllerDeps
): NativePointerController {
  const now = deps.now ?? Date.now;
  let leftDown = false;
  let dragging = false;
  let travelPx = 0;
  let pressPoint: CursorPoint | null = null;
  let lastClick: { at: number; fx: number; fy: number } | null = null;

  const mergeModifiers = (
    base: readonly RemoteScreenModifier[],
    extra?: RemoteScreenModifier
  ): RemoteScreenModifier[] => {
    const out: RemoteScreenModifier[] = [...base];
    if (extra && !out.includes(extra)) out.push(extra);
    return out;
  };

  return {
    handleEvent(ev) {
      if (ev.kind === 'move') {
        const dx = ev.dx ?? 0;
        const dy = ev.dy ?? 0;
        if (dx === 0 && dy === 0) return;
        const { width, height } = deps.getViewportSize();
        const cur = deps.getCursor();
        const next: CursorPoint = {
          fx: clamp01(cur.fx + dx / Math.max(1, width)),
          fy: clamp01(cur.fy + dy / Math.max(1, height)),
        };
        deps.setCursor(next);
        if (leftDown && pressPoint) {
          travelPx += Math.hypot(dx, dy);
          if (!dragging && travelPx >= NATIVE_DRAG_THRESHOLD_PX) {
            dragging = true;
            deps.startDrag(pressPoint);
          }
          if (dragging) {
            deps.moveDrag(next);
          } else {
            deps.pushMove(next);
          }
        } else {
          deps.pushMove(next);
        }
        return;
      }

      if (ev.kind === 'down') {
        const button = ev.button ?? 0;
        const at = deps.getCursor();
        if (button === 0) {
          if (dragging) deps.cancelDrag();
          leftDown = true;
          dragging = false;
          travelPx = 0;
          pressPoint = { ...at };
          return;
        }
        if (button === 2) {
          const mods = deps.getModifiers();
          deps.sendInput({
            kind: 'rightClick',
            fx: at.fx,
            fy: at.fy,
            ...(mods.length > 0 ? { modifiers: [...mods] } : {}),
          });
          if (mods.length > 0) deps.consumeModifiers();
          return;
        }
        if (button === 1) {
          // 协议层暂无独立 middleClick 指令，用目标平台主修饰键 + 单击映射常见中键（新标签页打开）
          const mods = deps.getModifiers();
          const primaryMod: RemoteScreenModifier =
            deps.getRemotePlatform() === 'darwin' ? 'cmd' : 'ctrl';
          deps.sendInput({
            kind: 'tap',
            fx: at.fx,
            fy: at.fy,
            modifiers: mergeModifiers(mods, primaryMod),
          });
          if (mods.length > 0) deps.consumeModifiers();
        }
        return;
      }

      if (ev.kind === 'up') {
        const button = ev.button ?? 0;
        if (button !== 0 || !leftDown) return;
        leftDown = false;
        const at = deps.getCursor();
        if (dragging) {
          dragging = false;
          pressPoint = null;
          deps.endDrag(at);
          return;
        }
        pressPoint = null;
        const ts = now();
        const isDouble =
          lastClick !== null &&
          ts - lastClick.at <= NATIVE_DOUBLE_CLICK_MS &&
          Math.hypot(at.fx - lastClick.fx, at.fy - lastClick.fy) <= NATIVE_DOUBLE_CLICK_DIST;
        const mods = deps.getModifiers();
        if (isDouble) {
          lastClick = null;
          deps.sendInput({
            kind: 'doubleTap',
            fx: at.fx,
            fy: at.fy,
            ...(mods.length > 0 ? { modifiers: [...mods] } : {}),
          });
        } else {
          lastClick = { at: ts, fx: at.fx, fy: at.fy };
          deps.sendInput({
            kind: 'tap',
            fx: at.fx,
            fy: at.fy,
            ...(mods.length > 0 ? { modifiers: [...mods] } : {}),
          });
        }
        if (mods.length > 0) deps.consumeModifiers();
        return;
      }

      if (ev.kind === 'wheel') {
        const dx = Math.round(-(ev.deltaX ?? 0));
        const dy = Math.round(-(ev.deltaY ?? 0));
        if (dx === 0 && dy === 0) return;
        const at = deps.getCursor();
        deps.pushScroll({ fx: at.fx, fy: at.fy, dx, dy });
      }
    },
    cancel() {
      if (dragging) deps.cancelDrag();
      leftDown = false;
      dragging = false;
      travelPx = 0;
      pressPoint = null;
    },
  };
}
