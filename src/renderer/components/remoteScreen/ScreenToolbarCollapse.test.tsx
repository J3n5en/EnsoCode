// @vitest-environment jsdom
import type {
  RemoteScreenEvent,
  RemoteScreenFrame,
  RemoteScreenInputCommand,
  RemoteScreenSourceList,
} from '@shared/computer/remoteScreen';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { addToast } = vi.hoisted(() => ({ addToast: vi.fn() }));
vi.mock('@/components/ui/toast', () => ({ addToast }));

import { ScreenLiveView } from './ScreenLiveView';

const SOURCES: RemoteScreenSourceList = {
  enabled: true,
  platform: 'darwin',
  permissionGranted: true,
  inputEnabled: true,
  displays: [
    {
      kind: 'display',
      id: 'display:1',
      name: 'Display 1',
      width: 1600,
      height: 900,
      x: 0,
      y: 0,
      scaleFactor: 2,
      primary: true,
    },
  ],
  windows: [
    {
      kind: 'window',
      id: 'window:42',
      app: 'Terminal',
      name: 'zsh',
      width: 1000,
      height: 700,
      x: 50,
      y: 50,
      primary: false,
    },
  ],
};

describe('collapsible remote screen toolbars', () => {
  let container: HTMLDivElement;
  let root: Root;
  let inputs: RemoteScreenInputCommand[];
  let emitEvent: (event: RemoteScreenEvent) => void;
  let emitFrame: (frame: RemoteScreenFrame) => void;
  let onClose: ReturnType<typeof vi.fn<() => void>>;
  let api: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(async () => {
    vi.useFakeTimers();
    localStorage.clear();
    addToast.mockClear();
    inputs = [];
    onClose = vi.fn();
    const ok = { ok: true };
    api = {
      listSources: vi.fn(async () => SOURCES),
      start: vi.fn(async () => ({
        ok: true,
        sessionId: 's1',
        sourceId: 'display:1',
        width: 1280,
        height: 720,
      })),
      stop: vi.fn(async () => ok),
      switchSource: vi.fn(async (_sid: string, sourceId: string) => ({
        ok: true,
        sourceId,
        width: 1000,
        height: 700,
      })),
      updateOptions: vi.fn(async () => ({ ok: true, width: 1280, height: 720 })),
      nudge: vi.fn(async () => ok),
      fitWindow: vi.fn(async (_sid: string, opts: { sourceId: string }) => ({
        ok: true,
        sourceId: opts.sourceId,
        width: 480,
        height: 820,
        zoomSteps: 2,
      })),
      restoreWindows: vi.fn(async () => ok),
      listApps: vi.fn(async () => ({ ok: true, apps: [] })),
      closeWindow: vi.fn(async () => ok),
      ack: vi.fn(),
      signal: vi.fn(async () => ok),
      input: vi.fn(async (_sid: string, command: RemoteScreenInputCommand) => {
        inputs.push(command);
        return ok;
      }),
      onFrame: vi.fn((cb: typeof emitFrame) => {
        emitFrame = cb;
        return () => {};
      }),
      onEvent: vi.fn((cb: typeof emitEvent) => {
        emitEvent = cb;
        return () => {};
      }),
    };
    window.electronAPI = { remoteScreen: api } as unknown as Window['electronAPI'];
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    // 440×956 的手机；展开时上栏 100、下栏 50
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(440);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(956);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.dataset.enso === 'screen-top-bar') return 100;
      if (this.dataset.enso === 'screen-bottom-bar') return 50;
      return 0;
    });
    const px = (value: string) => Number.parseFloat(value) || 0;
    const width = (el: HTMLElement) => 440 - px(el.style.left) - px(el.style.right);
    const height = (el: HTMLElement) => 956 - px(el.style.top) - px(el.style.bottom);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      return width(this);
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      return height(this);
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      return new DOMRect(px(this.style.left), px(this.style.top), width(this), height(this));
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await mount();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function mount() {
    act(() => {
      root.render(
        <ScreenLiveView
          minimized={false}
          onMinimize={() => {}}
          onExpand={() => {}}
          onClose={onClose}
        />
      );
    });
    await settle();
  }

  async function settle(ms = 0) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  const find = (name: string) => container.querySelector<HTMLElement>(`[data-enso="${name}"]`);
  const press = async (name: string) => {
    const el = find(name);
    if (!el) throw new Error(`missing ${name}`);
    await act(async () => {
      el.click();
      await vi.advanceTimersByTimeAsync(0);
    });
  };
  const fire = (el: HTMLElement | null, type: string, clientX: number, clientY: number) =>
    act(() => {
      el?.dispatchEvent(
        new MouseEvent(type, { clientX, clientY, bubbles: true, cancelable: true, detail: 1 })
      );
    });
  const stageBox = () => {
    const { top, right, bottom, left } = (find('screen-stage') as HTMLElement).style;
    return [top, right, bottom, left].map((v) => Number.parseFloat(v));
  };
  const collapsed = () => find('remote-screen-live')?.dataset.toolbars === 'collapsed';

  it('hands the whole screen to the picture and comes back with one tap', async () => {
    expect(stageBox()).toEqual([100, 0, 50, 0]);
    expect(find('screen-toolbars-show')).toBeNull();

    await press('screen-toolbars-hide');
    expect(stageBox()).toEqual([0, 0, 0, 0]);
    expect(find('screen-top-bar')?.hasAttribute('inert')).toBe(true);
    expect(find('screen-bottom-bar')?.hasAttribute('inert')).toBe(true);

    await press('screen-toolbars-show');
    expect(stageBox()).toEqual([100, 0, 50, 0]);
    expect(find('screen-top-bar')?.hasAttribute('inert')).toBe(false);
    expect(find('screen-bottom-bar')?.hasAttribute('inert')).toBe(false);
  });

  it('remembers the choice for the next visit', async () => {
    await press('screen-toolbars-hide');
    act(() => root.unmount());
    root = createRoot(container);
    await mount();
    expect(collapsed()).toBe(true);
    await press('screen-toolbars-show');
    act(() => root.unmount());
    root = createRoot(container);
    await mount();
    expect(collapsed()).toBe(false);
  });

  it('maps taps to the same desktop point in both states', async () => {
    const tapCentreOfPicture = async () => {
      inputs.length = 0;
      const [top, , bottom] = stageBox();
      const y = top + (956 - top - bottom) / 2;
      fire(find('screen-stage'), 'pointerdown', 110, y);
      fire(find('screen-stage'), 'pointerup', 110, y);
      await settle(400);
      return inputs.find((c) => c.kind === 'tap');
    };
    const point = { kind: 'tap', fx: expect.closeTo(0.25, 3), fy: expect.closeTo(0.5, 3) };
    expect(await tapCentreOfPicture()).toEqual(point);
    await press('screen-toolbars-hide');
    expect(await tapCentreOfPicture()).toEqual(point);
  });

  it('drags the button away without opening the toolbars or touching the desktop', async () => {
    await press('screen-toolbars-hide');
    const button = find('screen-toolbars-show') as HTMLElement;
    const before = button.style.cssText;
    fire(button, 'pointerdown', 400, 900);
    fire(button, 'pointermove', 250, 500);
    fire(button, 'pointerup', 250, 500);
    fire(button, 'click', 250, 500);
    expect(collapsed()).toBe(true);
    const moved = button.style.cssText;
    expect(moved).not.toBe(before);
    expect(inputs).toEqual([]);

    act(() => root.unmount());
    root = createRoot(container);
    await mount();
    expect(find('screen-toolbars-show')?.style.cssText).toBe(moved);

    // 手指按下总会抖几个像素，仍然算点一下
    const again = find('screen-toolbars-show');
    fire(again, 'pointerdown', 250, 500);
    fire(again, 'pointermove', 253, 502);
    fire(again, 'pointerup', 253, 502);
    fire(again, 'click', 253, 502);
    expect(collapsed()).toBe(false);
  });

  it('hides the scroll strip only when a finger can scroll without it', async () => {
    if (find('screen-touch-scroll-toggle')?.getAttribute('aria-label') === 'Classic drag mode') {
      await press('screen-touch-scroll-toggle');
    }
    expect(find('screen-scroll-strip')).not.toBeNull();
    await press('screen-toolbars-hide');
    expect(find('screen-scroll-strip')).toBeNull();
    await press('screen-toolbars-show');
    await press('screen-trackpad-toggle');
    await press('screen-toolbars-hide');
    expect(find('screen-scroll-strip')).not.toBeNull();
  });

  it('keeps the keyboard open and focused when the toolbars go away', async () => {
    await press('screen-keyboard-toggle');
    expect(document.activeElement).toBe(find('screen-live-input'));
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    find('screen-toolbars-hide')?.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    await press('screen-toolbars-hide');
    expect(document.activeElement).toBe(find('screen-live-input'));
    expect(find('screen-bottom-bar')?.hasAttribute('inert')).toBe(false);
    expect(find('screen-live-input')).not.toBeNull();
    expect(stageBox()).toEqual([0, 0, 50, 0]);
  });

  it('drops the keyboard bar on collapse when the keyboard is already gone', async () => {
    await press('screen-keyboard-toggle');
    act(() => find('screen-live-input')?.blur());
    await press('screen-toolbars-hide');
    expect(find('screen-live-input')).toBeNull();
    expect(stageBox()).toEqual([0, 0, 0, 0]);
  });

  it('still offers reconnect and exit when the session drops while collapsed', async () => {
    await press('screen-toolbars-hide');
    act(() => emitEvent({ kind: 'stopped', sessionId: 's1', reason: 'host-disconnected' }));
    const reconnect = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Reconnect'
    );
    expect(reconnect).toBeDefined();
    await press('screen-overlay-disconnect');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the disconnected page when a frame was still waiting to be drawn', async () => {
    await press('screen-toolbars-hide');
    act(() => {
      for (const seq of [1, 2]) {
        emitFrame({
          sessionId: 's1',
          seq,
          sourceId: 'display:1',
          mimeType: 'image/jpeg',
          data: 'AAAA',
          width: 1280,
          height: 720,
          ts: seq,
        });
      }
      emitEvent({ kind: 'stopped', sessionId: 's1', reason: 'host-disconnected' });
    });
    await settle(1000);
    expect(find('screen-overlay-disconnect')).not.toBeNull();
  });

  async function fitWindow42() {
    await press('screen-source-orb');
    await press('app-library-fit-window:42');
  }

  it('refits a fitted window to the full screen once, and never on expand', async () => {
    await fitWindow42();
    expect(api.fitWindow).toHaveBeenCalledTimes(1);
    expect(api.fitWindow).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ aspectWidth: 440, aspectHeight: 806, zoomSteps: 2 })
    );
    await press('screen-toolbars-hide');
    expect(api.fitWindow).toHaveBeenCalledTimes(1);
    await settle(500);
    expect(api.fitWindow).toHaveBeenCalledTimes(2);
    expect(api.fitWindow).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({
        sourceId: 'window:42',
        aspectWidth: 440,
        aspectHeight: 956,
        zoomSteps: 2,
      })
    );
    await press('screen-toolbars-show');
    await settle(500);
    await press('screen-toolbars-hide');
    await settle(500);
    expect(api.fitWindow).toHaveBeenCalledTimes(2);
  });

  it('refits once after the phone is turned while the toolbars are away', async () => {
    const turn = async (width: number, height: number) => {
      vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width);
      vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(height);
      act(() => void window.dispatchEvent(new Event('resize')));
      await settle(500);
    };
    await fitWindow42();
    await turn(956, 440);
    expect(api.fitWindow).toHaveBeenCalledTimes(1);
    await turn(440, 956);
    await press('screen-toolbars-hide');
    await settle(500);
    expect(api.fitWindow).toHaveBeenCalledTimes(2);
    await turn(956, 440);
    expect(api.fitWindow).toHaveBeenCalledTimes(3);
    expect(api.fitWindow).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ aspectWidth: 956, aspectHeight: 440, zoomSteps: 0 })
    );
    await turn(956, 400);
    expect(api.fitWindow).toHaveBeenCalledTimes(3);
  });

  it('leaves windows alone when nothing was fitted', async () => {
    await press('screen-toolbars-hide');
    await settle(500);
    expect(api.fitWindow).not.toHaveBeenCalled();
  });

  it('asks for a new stream size once per toggle, after the bars have settled', async () => {
    const observers = new Set<() => void>();
    const reportSizes = () =>
      act(() => {
        for (const notify of observers) notify();
      });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly notify: () => void) {}
        observe() {
          observers.add(this.notify);
        }
        disconnect() {
          observers.delete(this.notify);
        }
      }
    );
    localStorage.setItem('enso-remote-screen-scale-mode', 'fill');
    localStorage.setItem(
      'enso-remote-screen-quality',
      JSON.stringify({ maxWidth: 3840, maxHeight: 2160, fps: 30, quality: 82 })
    );
    act(() => root.unmount());
    root = createRoot(container);
    await mount();
    reportSizes();
    await settle(1000);
    api.updateOptions.mockClear();
    await press('screen-toolbars-hide');
    // 真实浏览器里动画每一帧都会报一次新尺寸
    for (let frame = 0; frame < 12; frame++) {
      reportSizes();
      await settle(16);
    }
    expect(api.updateOptions).not.toHaveBeenCalled();
    await settle(1000);
    expect(api.updateOptions).toHaveBeenCalledTimes(1);

    // 来回收放：每次都停稳了，但人还没停手
    api.updateOptions.mockClear();
    for (let i = 0; i < 8; i++) {
      await press(collapsed() ? 'screen-toolbars-show' : 'screen-toolbars-hide');
      reportSizes();
      await settle(450);
    }
    expect(api.updateOptions).not.toHaveBeenCalled();
    await press('screen-toolbars-show');
    reportSizes();
    await settle(1000);
    expect(api.updateOptions).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('says which reason kept another window from being restored', async () => {
    await fitWindow42();
    addToast.mockClear();
    api.restoreWindows.mockResolvedValueOnce({ ok: true, incomplete: 'unresponsive' });
    await fitWindow42();
    expect(addToast).toHaveBeenLastCalledWith({
      type: 'error',
      title: 'Restore windows',
      description: 'The app is not responding. Wait a moment and retry.',
    });
    expect(find('app-library-fit-window:42')?.textContent).toBe('Fit');
  });

  it('explains why a window could not be fitted or restored', async () => {
    api.fitWindow.mockResolvedValueOnce({ ok: false, error: 'x', reason: 'fullscreen' });
    await fitWindow42();
    expect(addToast).toHaveBeenLastCalledWith({
      type: 'error',
      title: 'Fit to screen',
      description: 'This window is in full screen. Exit full screen, then move it.',
    });

    api.fitWindow.mockRejectedValueOnce(new Error('ipc'));
    await fitWindow42();
    expect(addToast).toHaveBeenLastCalledWith({
      type: 'error',
      title: 'Fit to screen',
      description: 'The window could not be moved. Refresh the list and retry.',
    });

    await fitWindow42();
    addToast.mockClear();
    api.restoreWindows.mockResolvedValueOnce({ ok: false, error: 'x', reason: 'unresponsive' });
    await fitWindow42();
    expect(addToast).toHaveBeenLastCalledWith({
      type: 'error',
      title: 'Restore windows',
      description: 'The app is not responding. Wait a moment and retry.',
    });
  });
});
