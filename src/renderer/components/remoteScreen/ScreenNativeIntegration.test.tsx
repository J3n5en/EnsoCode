// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
const addToast = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/toast', () => ({ addToast }));

import { createScreenHarness, skipTouchGuides } from './screenLive.testUtils';
import type {
  EnsoNativeRemoteScreenBridge,
  NativeKeyEvent,
  NativePointerEvent,
} from './screenNativeHost';

function installAndroidBridge() {
  let emitPipState: ((active: boolean) => void) | null = null;
  let emitPointer: ((ev: NativePointerEvent) => void) | null = null;
  let emitKey: ((ev: NativeKeyEvent) => void) | null = null;

  const setScreenOrientation = vi.fn();
  const setRemoteScreenActive = vi.fn();
  const enterScreenPip = vi.fn(async () => true);
  const exitScreenPip = vi.fn();
  const readClipboard = vi.fn(async () => null);
  const writeClipboard = vi.fn(async () => true);

  const bridge: EnsoNativeRemoteScreenBridge = {
    platform: 'android',
    remoteScreen: true,
    setScreenOrientation,
    setRemoteScreenActive,
    enterScreenPip,
    exitScreenPip,
    onScreenPipState: (cb) => {
      emitPipState = cb;
    },
    readClipboard,
    writeClipboard,
    onNativePointer: (cb) => {
      emitPointer = cb;
    },
    onNativeKey: (cb) => {
      emitKey = cb;
    },
  };
  (window as unknown as { __ensoNative?: EnsoNativeRemoteScreenBridge }).__ensoNative = bridge;

  return {
    setScreenOrientation,
    setRemoteScreenActive,
    enterScreenPip,
    exitScreenPip,
    readClipboard,
    writeClipboard,
    emitPipState: (active: boolean) => act(() => emitPipState?.(active)),
    emitPointer: (ev: NativePointerEvent) => act(() => emitPointer?.(ev)),
    emitKey: (ev: NativeKeyEvent) => act(() => emitKey?.(ev)),
  };
}

describe('ScreenLiveView Android native shell integration', () => {
  let phone: ReturnType<typeof createScreenHarness>;
  let android: ReturnType<typeof installAndroidBridge>;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    skipTouchGuides();
    addToast.mockClear();
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(440);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(956);
    vi.spyOn(window.screen, 'width', 'get').mockReturnValue(440);
    vi.spyOn(window.screen, 'height', 'get').mockReturnValue(956);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, 1000, 500)
    );
    Object.defineProperty(document, 'pictureInPictureEnabled', {
      configurable: true,
      value: false,
    });
    android = installAndroidBridge();
    phone = createScreenHarness();
  });

  afterEach(() => {
    phone.leave();
    delete (window as { __ensoNative?: unknown }).__ensoNative;
    Object.defineProperty(document, 'pictureInPictureEnabled', {
      configurable: true,
      value: undefined,
    });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const dispatchBack = () => {
    const ev = new CustomEvent('enso:back-pressed', { cancelable: true });
    act(() => {
      window.dispatchEvent(ev);
    });
    return ev;
  };

  it('activates keep-awake, high refresh rate, edge exclusion, immersive fullscreen, and resets cleanly on leave/pagehide', async () => {
    await phone.enter();
    expect(android.setRemoteScreenActive).toHaveBeenLastCalledWith(true, {
      keepScreenOn: true,
      immersive: false,
      highRefreshRate: true,
      capturePointer: true,
      excludeEdgeGestures: true,
    });

    // Opening a panel releases pointer capture without deactivating remote screen
    await phone.click('screen-more-toggle');
    expect(android.setRemoteScreenActive).toHaveBeenLastCalledWith(true, {
      keepScreenOn: true,
      immersive: false,
      highRefreshRate: true,
      capturePointer: false,
      excludeEdgeGestures: true,
    });

    // Native fullscreen works via More menu even when browser Fullscreen API is unavailable
    await phone.click('screen-fullscreen');
    expect(android.setRemoteScreenActive).toHaveBeenLastCalledWith(true, {
      keepScreenOn: true,
      immersive: true,
      highRefreshRate: true,
      capturePointer: true,
      excludeEdgeGestures: true,
    });

    // Exit fullscreen, then collapsing toolbars also enters native immersive mode
    await phone.click('screen-more-toggle');
    await phone.click('screen-fullscreen');
    expect(android.setRemoteScreenActive).toHaveBeenLastCalledWith(
      true,
      expect.objectContaining({ immersive: false })
    );
    await phone.click('screen-toolbars-hide');
    expect(android.setRemoteScreenActive).toHaveBeenLastCalledWith(
      true,
      expect.objectContaining({ immersive: true })
    );

    // pagehide resets active state and orientation
    act(() => window.dispatchEvent(new Event('pagehide')));
    expect(android.setRemoteScreenActive).toHaveBeenCalledWith(false);
    expect(android.setScreenOrientation).toHaveBeenCalledWith('auto');
  });

  it('cycles orientation on compact toolbar and resets to auto on leave', async () => {
    await phone.enter();
    const btn = () => phone.get('screen-orientation-toggle');
    expect(btn().dataset.orientation).toBe('auto');

    await phone.click('screen-orientation-toggle');
    expect(btn().dataset.orientation).toBe('landscape');
    expect(android.setScreenOrientation).toHaveBeenLastCalledWith('landscape');

    await phone.click('screen-orientation-toggle');
    expect(btn().dataset.orientation).toBe('portrait');
    expect(android.setScreenOrientation).toHaveBeenLastCalledWith('portrait');

    await phone.click('screen-orientation-toggle');
    expect(btn().dataset.orientation).toBe('auto');
    expect(android.setScreenOrientation).toHaveBeenLastCalledWith('auto');

    await phone.click('screen-orientation-toggle');
    expect(android.setScreenOrientation).toHaveBeenLastCalledWith('landscape');
    phone.leave();
    expect(android.setScreenOrientation).toHaveBeenLastCalledWith('auto');
  });

  it('handles enso:back-pressed in priority order: close panel -> exit fullscreen -> forward Escape', async () => {
    await phone.enter();

    // 1. Enter fullscreen, then open panel
    await phone.click('screen-more-toggle');
    await phone.click('screen-fullscreen');
    await phone.click('screen-touch-toggle');
    expect(phone.find('screen-touch-guide')).not.toBeNull();

    // First back closes sub-panel only
    const evPanel = dispatchBack();
    expect(evPanel.defaultPrevented).toBe(true);
    expect(phone.find('screen-touch-guide')).toBeNull();
    expect(android.setRemoteScreenActive).toHaveBeenLastCalledWith(
      true,
      expect.objectContaining({ immersive: true })
    );

    // Second back exits immersive fullscreen
    const evFullscreen = dispatchBack();
    expect(evFullscreen.defaultPrevented).toBe(true);
    expect(android.setRemoteScreenActive).toHaveBeenLastCalledWith(
      true,
      expect.objectContaining({ immersive: false })
    );

    // Third back forwards Escape when keyboard capture is enabled
    const evEsc = dispatchBack();
    expect(evEsc.defaultPrevented).toBe(true);
    expect(phone.inputs).toEqual([{ kind: 'key', key: 'Escape' }]);

    // When captureSystemKeys is off and no panel/fullscreen is open, do not preventDefault
    await phone.click('screen-more-toggle');
    await phone.click('screen-quality-toggle');
    await phone.click('screen-capture-system-keys');
    await phone.click('screen-more-toggle');
    phone.inputs.length = 0;

    const evPass = dispatchBack();
    expect(evPass.defaultPrevented).toBe(false);
    expect(phone.inputs).toEqual([]);
  });

  it('supports native Android Activity PiP from More menu without HTML5 video PiP', async () => {
    await phone.enter();
    await phone.click('screen-more-toggle');
    const pipBtn = phone.get('screen-system-pip');
    expect(pipBtn.textContent).toContain('System picture-in-picture');

    await phone.click('screen-system-pip');
    expect(android.enterScreenPip).toHaveBeenCalledWith({ width: 1600, height: 900 });

    android.emitPipState(true);
    await phone.click('screen-more-toggle');
    expect(phone.get('screen-system-pip').textContent).toContain('Exit system picture-in-picture');

    await phone.click('screen-system-pip');
    expect(android.exitScreenPip).toHaveBeenCalledTimes(1);
  });

  it('forwards native captured pointer moves, clicks, live drags, wheels, and hardware keys', async () => {
    await phone.enter();
    phone.inputs.length = 0;

    // Move + click + right-click + wheel
    android.emitPointer({ kind: 'move', dx: 100, dy: 50 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    android.emitPointer({ kind: 'down', button: 0 });
    android.emitPointer({ kind: 'up', button: 0 });
    android.emitPointer({ kind: 'down', button: 2 });
    android.emitPointer({ kind: 'wheel', deltaX: 0, deltaY: 30 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });

    expect(phone.inputs.map((i) => i.kind)).toEqual(['move', 'tap', 'rightClick', 'scroll']);

    // Live drag canceled when a panel opens (PR-1079 invariant)
    phone.inputs.length = 0;
    android.emitPointer({ kind: 'down', button: 0 });
    android.emitPointer({ kind: 'move', dx: 40, dy: 0 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(phone.inputs.map((i) => i.kind)).toEqual(['dragStart', 'dragMove']);

    await phone.click('screen-more-toggle');
    expect(phone.inputs.at(-1)?.kind).toBe('dragEnd');

    // Close panel and verify native hardware key forwarding
    await phone.click('screen-more-toggle');
    phone.inputs.length = 0;
    android.emitKey({
      type: 'down',
      code: 'F5',
      key: 'F5',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    expect(phone.inputs).toEqual([{ kind: 'key', key: 'F5' }]);
  });
});
