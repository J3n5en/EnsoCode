// @vitest-environment jsdom
import type { RemoteScreenInputCommand } from '@shared/computer/remoteScreen';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createNativePointerController,
  type EnsoNativeRemoteScreenBridge,
  enterNativeScreenPip,
  exitNativeScreenPip,
  getRemoteScreenNativeHost,
  hasNativeClipboardRead,
  hasNativeClipboardWrite,
  hasNativeKey,
  hasNativeOrientationLock,
  hasNativePointer,
  hasNativeRemoteScreen,
  hasNativeScreenPip,
  isNativeScreenPipActive,
  type NativeKeyEvent,
  type NativePointerEvent,
  nextOrientationMode,
  normalizePipAspect,
  setNativeRemoteScreenActive,
  setNativeScreenOrientation,
  subscribeNativeBackPressed,
  subscribeNativeKey,
  subscribeNativePointer,
  subscribeNativeScreenPipState,
  tryReadNativeClipboard,
  tryWriteNativeClipboard,
} from './screenNativeHost';

function setBridge(bridge: EnsoNativeRemoteScreenBridge | undefined) {
  const win = window as unknown as { __ensoNative?: EnsoNativeRemoteScreenBridge };
  if (bridge === undefined) delete win.__ensoNative;
  else win.__ensoNative = bridge;
}

describe('screenNativeHost', () => {
  afterEach(() => {
    setBridge(undefined);
    vi.restoreAllMocks();
  });

  it('returns null and false capabilities when window.__ensoNative is absent', () => {
    expect(getRemoteScreenNativeHost()).toBeNull();
    expect(hasNativeRemoteScreen()).toBe(false);
    expect(hasNativeOrientationLock()).toBe(false);
    expect(hasNativeScreenPip()).toBe(false);
    expect(hasNativeClipboardRead()).toBe(false);
    expect(hasNativeClipboardWrite()).toBe(false);
    expect(hasNativePointer()).toBe(false);
    expect(hasNativeKey()).toBe(false);
    expect(isNativeScreenPipActive()).toBe(false);
  });

  it('reads bridge from window.top when embedded in an iframe and survives cross-origin errors', () => {
    const topBridge: EnsoNativeRemoteScreenBridge = {
      platform: 'android',
      remoteScreen: true,
      setScreenOrientation: vi.fn(),
    };
    const fakeTop = { __ensoNative: topBridge } as unknown as Window;
    vi.spyOn(window, 'top', 'get').mockReturnValue(fakeTop);
    expect(getRemoteScreenNativeHost()).toBe(topBridge);
    expect(hasNativeRemoteScreen()).toBe(true);
    expect(hasNativeOrientationLock()).toBe(true);

    vi.spyOn(window, 'top', 'get').mockImplementation(() => {
      throw new DOMException('Blocked a frame', 'SecurityError');
    });
    expect(getRemoteScreenNativeHost()).toBeNull();
  });

  it('invokes setRemoteScreenActive and setScreenOrientation safely and cycles orientation modes', () => {
    const setRemoteScreenActive = vi.fn();
    const setScreenOrientation = vi.fn();
    setBridge({
      platform: 'android',
      remoteScreen: true,
      setRemoteScreenActive,
      setScreenOrientation,
    });

    setNativeRemoteScreenActive(true, {
      keepScreenOn: true,
      immersive: true,
      highRefreshRate: true,
      capturePointer: true,
      excludeEdgeGestures: true,
    });
    setNativeRemoteScreenActive(false);
    setNativeScreenOrientation('landscape');

    expect(setRemoteScreenActive).toHaveBeenNthCalledWith(1, true, {
      keepScreenOn: true,
      immersive: true,
      highRefreshRate: true,
      capturePointer: true,
      excludeEdgeGestures: true,
    });
    expect(setRemoteScreenActive).toHaveBeenNthCalledWith(2, false);
    expect(setScreenOrientation).toHaveBeenCalledWith('landscape');

    expect(nextOrientationMode('auto')).toBe('landscape');
    expect(nextOrientationMode('landscape')).toBe('portrait');
    expect(nextOrientationMode('portrait')).toBe('auto');
  });

  it('normalizes PiP aspect ratios within Android safe bounds', () => {
    expect(normalizePipAspect(1920, 1080)).toEqual({ width: 1920, height: 1080 });
    expect(normalizePipAspect(5120, 1440)).toEqual({ width: 239, height: 100 });
    expect(normalizePipAspect(300, 1200)).toEqual({ width: 100, height: 238 });
    expect(normalizePipAspect(0, 1080)).toBeUndefined();
    expect(normalizePipAspect(Number.NaN, 100)).toBeUndefined();
  });

  it('multiplexes onScreenPipState, enterScreenPip, and exitScreenPip cleanly', async () => {
    const pipEmitter: { fn: ((active: boolean) => void) | null } = { fn: null };
    const enterScreenPip = vi.fn(async () => true);
    const exitScreenPip = vi.fn();
    const onScreenPipState = vi.fn((cb: (active: boolean) => void) => {
      pipEmitter.fn = cb;
    });
    setBridge({
      platform: 'android',
      remoteScreen: true,
      enterScreenPip,
      exitScreenPip,
      onScreenPipState,
    });

    const a = vi.fn();
    const b = vi.fn();
    const offA = subscribeNativeScreenPipState(a);
    const offB = subscribeNativeScreenPipState(b);
    expect(onScreenPipState).toHaveBeenCalledTimes(1);

    expect(await enterNativeScreenPip({ width: 16, height: 9 })).toBe(true);
    expect(enterScreenPip).toHaveBeenCalledWith({ width: 16, height: 9 });
    expect(isNativeScreenPipActive()).toBe(true);

    pipEmitter.fn?.(true);
    expect(a).toHaveBeenCalledWith(true);
    expect(b).toHaveBeenCalledWith(true);

    offA();
    pipEmitter.fn?.(false);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenLastCalledWith(false);
    expect(isNativeScreenPipActive()).toBe(false);

    exitNativeScreenPip();
    expect(exitScreenPip).toHaveBeenCalledTimes(1);
    offB();
  });

  it('reads and writes native clipboard with validation and fallback signals on failure', async () => {
    expect(await tryReadNativeClipboard()).toEqual({ handled: false });
    expect(await tryWriteNativeClipboard({ text: 'hi' })).toBe(false);

    const readClipboard = vi
      .fn<() => Promise<{ text?: string; imagePngBase64?: string } | null>>()
      .mockResolvedValueOnce({ text: 'hello' })
      .mockResolvedValueOnce({ imagePngBase64: 'iVBORw0KGgo=' })
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('bridge error'));
    const writeClipboard = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('write error'));

    setBridge({ readClipboard, writeClipboard });

    expect(await tryReadNativeClipboard()).toEqual({ handled: true, payload: { text: 'hello' } });
    expect(await tryReadNativeClipboard()).toEqual({
      handled: true,
      payload: { imagePngBase64: 'iVBORw0KGgo=' },
    });
    expect(await tryReadNativeClipboard()).toEqual({ handled: true, payload: null });
    expect(await tryReadNativeClipboard()).toEqual({ handled: false });

    expect(await tryWriteNativeClipboard({ text: 'abc' })).toBe(true);
    expect(await tryWriteNativeClipboard({ text: 'abc' })).toBe(false);
  });

  it('validates and fans out onNativePointer and onNativeKey events', () => {
    const emitters: {
      ptr: ((ev: unknown) => void) | null;
      key: ((ev: unknown) => void) | null;
    } = { ptr: null, key: null };
    setBridge({
      onNativePointer: (cb) => {
        emitters.ptr = cb as (ev: unknown) => void;
      },
      onNativeKey: (cb) => {
        emitters.key = cb as (ev: unknown) => void;
      },
    });

    const ptrs: NativePointerEvent[] = [];
    const keys: NativeKeyEvent[] = [];
    const offPtr = subscribeNativePointer((ev) => ptrs.push(ev));
    const offKey = subscribeNativeKey((ev) => keys.push(ev));

    emitters.ptr?.({ kind: 'bogus' });
    emitters.ptr?.({ kind: 'move', dx: 12, dy: -4 });
    emitters.key?.({ type: 'bad', code: 'Escape', key: 'Escape' });
    emitters.key?.({
      type: 'down',
      code: 'F5',
      key: 'F5',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });

    expect(ptrs).toEqual([
      { kind: 'move', dx: 12, dy: -4, button: undefined, deltaX: undefined, deltaY: undefined },
    ]);
    expect(keys).toEqual([
      { type: 'down', code: 'F5', key: 'F5', ctrl: false, alt: false, shift: false, meta: false },
    ]);

    offPtr();
    offKey();
    emitters.ptr?.({ kind: 'move', dx: 5, dy: 5 });
    emitters.key?.({
      type: 'down',
      code: 'Escape',
      key: 'Escape',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    expect(ptrs).toHaveLength(1);
    expect(keys).toHaveLength(1);
  });

  it('subscribes to enso:back-pressed on both window and accessible window.top without duplicate handling', () => {
    const topTarget = new EventTarget() as unknown as Window;
    vi.spyOn(window, 'top', 'get').mockReturnValue(topTarget);

    const seen: Event[] = [];
    const off = subscribeNativeBackPressed((ev) => {
      seen.push(ev);
      ev.preventDefault();
    });

    const ev1 = new CustomEvent('enso:back-pressed', { cancelable: true });
    window.dispatchEvent(ev1);
    expect(ev1.defaultPrevented).toBe(true);
    expect(seen).toHaveLength(1);

    const ev2 = new CustomEvent('enso:back-pressed', { cancelable: true });
    topTarget.dispatchEvent(ev2);
    expect(ev2.defaultPrevented).toBe(true);
    expect(seen).toHaveLength(2);

    // 已被拦截的事件不再重复处理
    const ev3 = new CustomEvent('enso:back-pressed', { cancelable: true });
    ev3.preventDefault();
    window.dispatchEvent(ev3);
    expect(seen).toHaveLength(2);

    off();
  });

  describe('createNativePointerController', () => {
    it('translates relative moves, clicks, double-clicks, live drags, right/middle clicks, and wheels', () => {
      let cursor = { fx: 0.5, fy: 0.5 };
      let now = 1_000;
      let platform = 'darwin';
      const sent: RemoteScreenInputCommand[] = [];
      const moves: Array<{ fx: number; fy: number }> = [];
      const drags: Array<{ op: string; fx?: number; fy?: number }> = [];
      const scrolls: Array<{ fx: number; fy: number; dx: number; dy: number }> = [];

      const ctrl = createNativePointerController({
        getCursor: () => cursor,
        setCursor: (pt) => {
          cursor = pt;
        },
        getViewportSize: () => ({ width: 1000, height: 500 }),
        getModifiers: () => [],
        consumeModifiers: () => {},
        getRemotePlatform: () => platform,
        pushMove: (pt) => moves.push(pt),
        startDrag: (pt) => drags.push({ op: 'start', ...pt }),
        moveDrag: (pt) => drags.push({ op: 'move', ...pt }),
        endDrag: (pt) => drags.push({ op: 'end', ...pt }),
        cancelDrag: () => drags.push({ op: 'cancel' }),
        pushScroll: (d) => scrolls.push(d),
        sendInput: (cmd) => sent.push(cmd),
        now: () => now,
      });

      // Relative hover move + clamping
      ctrl.handleEvent({ kind: 'move', dx: 100, dy: -50 });
      expect(cursor).toEqual({ fx: 0.6, fy: 0.4 });
      expect(moves).toEqual([{ fx: 0.6, fy: 0.4 }]);

      // Left click + double-click
      ctrl.handleEvent({ kind: 'down', button: 0 });
      ctrl.handleEvent({ kind: 'up', button: 0 });
      now += 150;
      ctrl.handleEvent({ kind: 'down', button: 0 });
      ctrl.handleEvent({ kind: 'up', button: 0 });
      expect(sent).toEqual([
        { kind: 'tap', fx: 0.6, fy: 0.4 },
        { kind: 'doubleTap', fx: 0.6, fy: 0.4 },
      ]);

      // Right-click and middle-click (cmd+tap on macOS, ctrl+tap on Windows)
      ctrl.handleEvent({ kind: 'down', button: 2 });
      ctrl.handleEvent({ kind: 'down', button: 1 });
      platform = 'win32';
      ctrl.handleEvent({ kind: 'down', button: 1 });
      expect(sent.slice(2)).toEqual([
        { kind: 'rightClick', fx: 0.6, fy: 0.4 },
        { kind: 'tap', fx: 0.6, fy: 0.4, modifiers: ['cmd'] },
        { kind: 'tap', fx: 0.6, fy: 0.4, modifiers: ['ctrl'] },
      ]);

      // Live left drag (PR-1079 streaming)
      ctrl.handleEvent({ kind: 'down', button: 0 });
      ctrl.handleEvent({ kind: 'move', dx: 20, dy: 0 });
      ctrl.handleEvent({ kind: 'move', dx: 30, dy: 10 });
      ctrl.handleEvent({ kind: 'up', button: 0 });
      expect(drags).toEqual([
        { op: 'start', fx: expect.closeTo(0.6, 6), fy: expect.closeTo(0.4, 6) },
        { op: 'move', fx: expect.closeTo(0.62, 6), fy: expect.closeTo(0.4, 6) },
        { op: 'move', fx: expect.closeTo(0.65, 6), fy: expect.closeTo(0.42, 6) },
        { op: 'end', fx: expect.closeTo(0.65, 6), fy: expect.closeTo(0.42, 6) },
      ]);

      // Interruption releases active drag
      drags.length = 0;
      ctrl.handleEvent({ kind: 'down', button: 0 });
      ctrl.handleEvent({ kind: 'move', dx: 10, dy: 0 });
      ctrl.cancel();
      expect(drags.at(-1)).toEqual({ op: 'cancel' });

      // Wheel scroll
      ctrl.handleEvent({ kind: 'wheel', deltaX: -12, deltaY: 48 });
      expect(scrolls).toEqual([{ fx: cursor.fx, fy: cursor.fy, dx: 12, dy: -48 }]);
    });
  });
});
