// @vitest-environment jsdom

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, skipTouchGuides } from './screenLive.testUtils';

const HANDLE = 'screen-quick-handle';
const MENU = 'screen-quick-menu';
const BAR_PX = 49;

describe('remote screen on a phone', () => {
  let phone: ReturnType<typeof createScreenHarness>;
  let size = { width: 440, height: 956 };
  let softKeyboard = 0;

  beforeEach(async () => {
    vi.useFakeTimers();
    localStorage.clear();
    skipTouchGuides();
    size = { width: 440, height: 956 };
    softKeyboard = 0;
    vi.spyOn(window, 'innerWidth', 'get').mockImplementation(() => size.width);
    vi.spyOn(window, 'innerHeight', 'get').mockImplementation(() => size.height);
    vi.spyOn(window.screen, 'width', 'get').mockReturnValue(440);
    vi.spyOn(window.screen, 'height', 'get').mockReturnValue(956);
    const viewport = Object.assign(new EventTarget(), { offsetTop: 0 });
    Object.defineProperty(viewport, 'height', { get: () => size.height - softKeyboard });
    vi.stubGlobal('visualViewport', viewport);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.dataset.enso === 'screen-top-bar') return BAR_PX;
      if (this.dataset.enso === 'screen-bottom-bar') return BAR_PX + softKeyboard;
      return 0;
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, size.width, size.height)
    );
    phone = createScreenHarness();
    await phone.enter();
  });
  afterEach(() => {
    phone.leave();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const wait = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const pointer = (type: 'down' | 'move' | 'up' | 'cancel', on: string, x: number, y: number) =>
    act(() => {
      phone.get(on).dispatchEvent(
        new PointerEvent(`pointer${type}`, {
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          button: 0,
          clientX: x,
          clientY: y,
          bubbles: true,
          cancelable: true,
        })
      );
    });
  const compatClick = (on: string) =>
    act(() => {
      phone
        .find(on)
        ?.dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true, cancelable: true }));
    });
  /** 真手指：按下、抬起，浏览器再补一个 click */
  const tap = async (on: string, x = 200, y = 400) => {
    pointer('down', on, x, y);
    await wait(30);
    pointer('up', on, x, y);
    compatClick(on);
    await wait(0);
  };
  const names = (inside: string) =>
    [...phone.get(inside).querySelectorAll<HTMLElement>('button')].map((el) => el.dataset.enso);
  const px = (value: string) => Number.parseFloat(value);
  const handleBox = () => {
    const { left, top, width, height } = phone.get(HANDLE).style;
    return {
      left: px(left),
      top: px(top),
      right: px(left) + px(width),
      bottom: px(top) + px(height),
    };
  };
  const collapse = () => phone.click('screen-toolbars-hide');
  const collapsed = () => phone.get('remote-screen-live').dataset.toolbars === 'collapsed';
  const resize = async (width: number, height: number, keyboard: number) => {
    size = { width, height };
    softKeyboard = keyboard;
    act(() => {
      window.dispatchEvent(new Event('resize'));
      window.visualViewport?.dispatchEvent(new Event('resize'));
    });
    await phone.enter();
  };

  describe('top bar', () => {
    it('is one row of named buttons', () => {
      expect(names('screen-toolbar')).toEqual([
        'screen-source-orb',
        'screen-touch-toggle',
        'screen-keyboard-toggle',
        'screen-more-toggle',
        'screen-toolbars-hide',
        'screen-disconnect',
      ]);
      for (const button of phone.get('screen-toolbar').querySelectorAll('button')) {
        expect(button.getAttribute('aria-label')).toBeTruthy();
      }
    });

    it.each([
      ['screens and windows', ['screen-source-orb'], 'screen-source-picker'],
      ['network details', ['screen-source-orb', 'screen-link-badge'], 'screen-network-details'],
      ['touch controls', ['screen-touch-toggle'], 'screen-touch-guide'],
      ['keyboard', ['screen-keyboard-toggle'], 'screen-live-input'],
      ['display scale', ['screen-more-toggle', 'screen-scale-toggle'], 'screen-scale-menu'],
      ['stream quality', ['screen-more-toggle', 'screen-quality-toggle'], 'screen-quality-picker'],
    ])('still leads to the %s', async (_name, path, opens) => {
      for (const step of path) await tap(step, 300, 20);
      expect(phone.find(opens)).not.toBeNull();
      expect(phone.inputs).toEqual([]);
    });

    it('still minimizes and disconnects', async () => {
      await tap('screen-more-toggle');
      await tap('screen-minimize');
      expect(phone.onMinimize).toHaveBeenCalledTimes(1);
      await tap('screen-disconnect');
      expect(phone.onClose).toHaveBeenCalledTimes(1);
    });

    it('offers picture-in-picture where the phone supports it', async () => {
      await tap('screen-more-toggle');
      expect(phone.find('screen-system-pip')).toBeNull();
      Object.assign(HTMLVideoElement.prototype, { webkitSetPresentationMode: () => {} });
      try {
        await phone.enter();
        await tap('screen-more-toggle');
        expect(phone.find('screen-system-pip')).not.toBeNull();
      } finally {
        Reflect.deleteProperty(HTMLVideoElement.prototype, 'webkitSetPresentationMode');
      }
    });

    it('closes a panel opened from More with one tap on More or outside, sending nothing', async () => {
      for (const outside of ['screen-more-toggle', 'screen-stage']) {
        await tap('screen-more-toggle', 300, 20);
        await tap('screen-quality-toggle', 300, 80);
        expect(phone.find('screen-more-menu')).toBeNull();
        await tap(outside);
        await wait(600);
        expect(phone.find('screen-quality-picker')).toBeNull();
        expect(phone.find('screen-more-menu')).toBeNull();
      }
      expect(phone.inputs).toEqual([]);
    });
  });

  describe('connection status', () => {
    const status = () => phone.get('screen-source-orb').dataset.link;
    const spoken = () => phone.get('screen-source-orb').getAttribute('aria-label');

    it('tells direct, relayed and broken links apart, in words too', async () => {
      expect([status(), spoken()]).toEqual(['relay', expect.stringContaining('Relay · Saver')]);
      phone.link({ transport: 'direct' });
      expect([status(), spoken()]).toEqual(['direct', expect.stringContaining('Direct link')]);
      phone.link({ state: 'offline' });
      expect([status(), spoken()]).toEqual(['trouble', expect.stringContaining('Disconnected')]);
      await tap('screen-source-orb');
      expect(phone.get('screen-link-badge').textContent).toContain('Disconnected');
    });

    it('warns above the keys while the link is down, and only then', async () => {
      await tap('screen-keyboard-toggle');
      expect(phone.find('screen-keyboard-offline')).toBeNull();
      phone.link({ state: 'offline' });
      expect(phone.get('screen-keyboard-offline').textContent).not.toBe('');
      await phone.click('screen-keyboard-tab-computer');
      expect(phone.find('screen-keyboard-offline')).not.toBeNull();
      phone.link({ state: 'online' });
      expect(phone.find('screen-keyboard-offline')).toBeNull();
    });
  });

  describe('keyboard row', () => {
    const labels = () =>
      [...phone.get('screen-bottom-bar').querySelectorAll('button')].map(
        (el) => el.getAttribute('aria-label') ?? el.textContent
      );

    it('holds everything once, in one row', async () => {
      await tap('screen-keyboard-toggle');
      expect(labels()).toEqual([
        'Input method',
        'Computer keyboard',
        'Esc',
        'Tab',
        'ctrl',
        'opt',
        'shift',
        'cmd',
        'ArrowLeft',
        'ArrowUp',
        'ArrowDown',
        'ArrowRight',
        'Backspace',
        'Enter',
        'Copy',
        'Paste',
        'Undo',
        'Spotlight',
        'Interrupt',
        'Back',
        'Forward',
        'Reload',
        'Paste local clipboard',
        'Pull remote clipboard',
        'Close keyboard',
      ]);
      expect(phone.get('screen-quick-row').contains(phone.get('screen-keyboard-close'))).toBe(true);
    });

    it('uses a held modifier for Esc, Tab and arrows, then lets go', async () => {
      await tap('screen-keyboard-toggle');
      await tap('screen-modifier-cmd');
      await tap('screen-accessory-Tab');
      await tap('screen-accessory-ArrowLeft');
      expect(phone.inputs).toEqual([
        { kind: 'key', key: 'Tab', modifiers: ['cmd'] },
        { kind: 'key', key: 'ArrowLeft' },
      ]);
    });

    it('stays quiet when ready and asks for a tap once the phone keyboard is gone', async () => {
      await tap('screen-keyboard-toggle');
      expect(document.activeElement).toBe(phone.get('screen-live-input'));
      expect(phone.find('screen-live-hint')).toBeNull();
      act(() => phone.get('screen-live-input').blur());
      expect(phone.get('screen-live-hint').textContent).toBe(
        'Tap here to open keyboard for live typing'
      );
    });

    it('drops the keys the computer keyboard already has', async () => {
      await tap('screen-keyboard-toggle');
      await phone.click('screen-keyboard-tab-computer');
      const panel = phone.get('screen-computer-keyboard');
      const outside = labels().slice(0, -panel.querySelectorAll('button').length);
      for (const key of ['Esc', 'Tab', 'ctrl', 'opt', 'shift', 'cmd']) {
        expect(outside).not.toContain(key);
      }
      expect(outside).toEqual(expect.arrayContaining(['ArrowLeft', 'Copy', 'Close keyboard']));
    });
  });

  describe('button left after hiding the toolbars', () => {
    beforeEach(collapse);

    it('opens the quick menu on a tap, with the current mode ticked', async () => {
      await tap(HANDLE, 410, 920);
      expect(names(MENU)).toEqual([
        'screen-quick-keyboard',
        'screen-quick-mode-touch',
        'screen-quick-mode-trackpad',
        'screen-quick-mode-pointer',
        'screen-toolbars-show',
        'screen-quick-disconnect',
      ]);
      const ticked = () =>
        names(MENU).filter((name) => phone.get(name ?? '').getAttribute('aria-pressed') === 'true');
      expect(ticked()).toEqual(['screen-quick-mode-pointer']);
      expect(phone.get(HANDLE).dataset.mode).toBe('pointer');

      await tap('screen-quick-mode-trackpad');
      expect(phone.find(MENU)).toBeNull();
      expect(phone.get(HANDLE).dataset.mode).toBe('trackpad');
      expect(phone.find('screen-virtual-cursor')).not.toBeNull();
      await tap(HANDLE, 410, 920);
      expect(ticked()).toEqual(['screen-quick-mode-trackpad']);

      await tap(HANDLE, 410, 920);
      expect(phone.find(MENU)).toBeNull();
      expect(collapsed()).toBe(true);
      expect(phone.inputs).toEqual([]);
    });

    it('shows the toolbars or disconnects from the menu', async () => {
      await tap(HANDLE, 410, 920);
      await tap('screen-toolbars-show');
      expect(collapsed()).toBe(false);
      expect(phone.find(MENU)).toBeNull();
      await wait(500);
      await collapse();
      await tap(HANDLE, 410, 920);
      await tap('screen-quick-disconnect');
      expect(phone.onClose).toHaveBeenCalledTimes(1);
    });

    it.each(['screen-stage', 'screen-scroll-ball'])(
      'closes the menu on a touch on %s and keeps that touch from the computer',
      async (outside) => {
        await tap(HANDLE, 410, 920);
        pointer('down', outside, 200, 400);
        expect(phone.find(MENU)).toBeNull();
        for (let y = 420; y <= 600; y += 20) {
          pointer('move', outside, 200, y);
          await wait(60);
        }
        pointer('up', outside, 200, 600);
        await wait(1000);
        expect(phone.inputs).toEqual([]);

        await tap('screen-stage');
        await wait(600);
        expect(phone.inputs.map((input) => input.kind)).toEqual(['tap']);
      }
    );

    it('does not press an accessory key while closing the menu', async () => {
      await tap(HANDLE, 410, 920);
      await tap('screen-quick-keyboard');
      await tap(HANDLE, 410, 700);
      await tap('screen-accessory-Escape');
      expect(phone.find(MENU)).toBeNull();
      expect(phone.inputs).toEqual([]);
      await tap('screen-accessory-Escape');
      expect(phone.inputs).toEqual([{ kind: 'key', key: 'Escape' }]);
    });

    it('opens the keyboard on a long press, leaving the toolbars hidden', async () => {
      pointer('down', HANDLE, 410, 920);
      await wait(300);
      pointer('move', HANDLE, 413, 922);
      await wait(300);
      pointer('up', HANDLE, 413, 922);
      compatClick(HANDLE);
      await wait(0);
      expect(document.activeElement).toBe(phone.get('screen-live-input'));
      expect(collapsed()).toBe(true);
      expect(phone.get('screen-top-bar').hasAttribute('inert')).toBe(true);
      expect(phone.get('screen-bottom-bar').hasAttribute('inert')).toBe(false);
      expect(phone.find(MENU)).toBeNull();

      // 键盘被系统收掉后，再长按能把它叫回来
      act(() => phone.get('screen-live-input').blur());
      pointer('down', HANDLE, 410, 700);
      await wait(600);
      pointer('up', HANDLE, 410, 700);
      expect(document.activeElement).toBe(phone.get('screen-live-input'));

      await tap('screen-keyboard-close');
      expect(phone.get('screen-bottom-bar').hasAttribute('inert')).toBe(true);
      expect(collapsed()).toBe(true);
      expect(phone.inputs).toEqual([]);
    });

    it('opens nothing when the system takes a long press away', async () => {
      pointer('down', HANDLE, 410, 920);
      await wait(600);
      pointer('cancel', HANDLE, 410, 920);
      await wait(600);
      expect(phone.find('screen-live-input')).toBeNull();
      expect(phone.find(MENU)).toBeNull();
    });

    it.each([0, 700])(
      'moves on a drag started after %i ms, and does nothing else',
      async (hold) => {
        pointer('down', HANDLE, 410, 920);
        await wait(hold);
        for (let i = 1; i <= 10; i += 1) {
          pointer('move', HANDLE, 410 - i * 30, 920 - i * 40);
          await wait(80);
        }
        pointer('up', HANDLE, 110, 520);
        compatClick(HANDLE);
        await wait(600);
        expect(phone.find(MENU)).toBeNull();
        expect(phone.find('screen-live-input')).toBeNull();
        expect(phone.inputs).toEqual([]);
        const dropped = handleBox();
        expect(dropped.left).toBe(12);
        expect(dropped.top).toBeGreaterThan(400);
        expect(dropped.top).toBeLessThan(600);

        await phone.enter();
        expect(handleBox()).toEqual(dropped);
      }
    );

    it('sticks to the right edge but clears the scroll strip', async () => {
      pointer('down', HANDLE, 410, 920);
      pointer('move', HANDLE, 300, 500);
      pointer('up', HANDLE, 300, 500);
      const ballLeft = px(phone.get('screen-scroll-ball').style.left);
      expect(handleBox().right).toBeLessThanOrEqual(ballLeft);
      expect(handleBox().right).toBeGreaterThan(ballLeft - 20);
    });

    it.each([
      ['portrait', 440, 956, 0],
      ['portrait with the keyboard', 440, 956, 336],
      ['landscape', 956, 440, 0],
      ['landscape with the keyboard', 956, 440, 200],
      ['landscape with a tall keyboard', 956, 440, 300],
    ])('stays in sight with its menu in %s', async (_name, width, height, keyboard) => {
      for (const [x, y] of [
        [20, 60],
        [20, 920],
        [420, 60],
        [420, 920],
      ]) {
        await resize(440, 956, 0);
        const from = handleBox();
        pointer('down', HANDLE, from.left, from.top);
        pointer('move', HANDLE, x, y);
        pointer('up', HANDLE, x, y);
        await resize(width, height, keyboard);
        if (keyboard) {
          await tap(HANDLE);
          await tap('screen-quick-keyboard');
          act(() => window.visualViewport?.dispatchEvent(new Event('resize')));
        }
        await tap(HANDLE);
        const floor = height - (keyboard ? keyboard + BAR_PX : 0);
        const button = handleBox();
        expect(button.left).toBeGreaterThanOrEqual(0);
        expect(button.right).toBeLessThanOrEqual(width);
        expect(button.top).toBeGreaterThanOrEqual(0);
        expect(button.bottom).toBeLessThanOrEqual(floor);
        const menu = phone.get(MENU).style;
        const menuTop = px(menu.top);
        expect(menuTop).toBeGreaterThanOrEqual(0);
        expect(menuTop + px(menu.maxHeight)).toBeLessThanOrEqual(floor);
        // 菜单在圆钮朝画面中间的那一侧
        if (menu.left) expect(px(menu.left)).toBeGreaterThanOrEqual(button.right);
        else expect(width - px(menu.right)).toBeLessThanOrEqual(button.left);
      }
    });

    it('fades when left alone and comes back when touched', async () => {
      const faded = () => phone.get(HANDLE).dataset.faded === 'true';
      expect(faded()).toBe(false);
      await wait(5000);
      expect(faded()).toBe(true);
      await tap(HANDLE, 410, 920);
      expect(faded()).toBe(false);
      await wait(5000);
      expect(faded()).toBe(false);
      await tap(HANDLE, 410, 920);
      await wait(5000);
      expect(faded()).toBe(true);
    });
  });

  it('keeps the wide layout on a tablet or desktop window', async () => {
    vi.spyOn(window.screen, 'width', 'get').mockReturnValue(1024);
    vi.spyOn(window.screen, 'height', 'get').mockReturnValue(768);
    await resize(1024, 768, 0);
    expect(phone.find('screen-more-toggle')).toBeNull();
    for (const name of ['screen-scale-toggle', 'screen-link-badge', 'screen-minimize']) {
      expect(phone.get('screen-toolbar').contains(phone.get(name))).toBe(true);
    }
    // 软键盘把平板压矮时也不能换布局，否则输入框会重建
    await resize(1024, 380, 0);
    expect(phone.find('screen-more-toggle')).toBeNull();
    await collapse();
    await tap('screen-toolbars-show', 1000, 700);
    expect(collapsed()).toBe(false);
    // 桌面宽屏下画质/设置下拉面板内容超出窗口高度时也必须可纵向滚动，不能被外层 overflow-hidden 裁切
    await tap('screen-quality-toggle');
    const picker = phone.get('screen-quality-picker');
    expect(picker.className).toContain('overflow-y-auto');
    expect(picker.className).toContain('max-h-[calc(100%-1rem)]');
  });

  it('restores zoom back to 1.0x when the system soft keyboard dismisses while the keyboard bar stays open', async () => {
    const observers: Array<() => void> = [];
    class MockResizeObserver {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe() {
        observers.push(() => this.cb([], this as unknown as ResizeObserver));
      }
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    // Portrait virtual display / fitted window where 858 -> 530 produces ~1.6x keyboard zoom
    let stageHeight = 858;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.dataset.enso === 'screen-stage') {
        return new DOMRect(0, 0, 440, stageHeight);
      }
      return new DOMRect(0, 0, size.width, size.height);
    });

    phone.leave();
    phone = createScreenHarness();
    phone.sources.displays[0] = {
      ...phone.sources.displays[0],
      width: 540,
      height: 1080,
    };
    await phone.enter();
    phone.frame({
      sessionId: 's1',
      seq: 1,
      sourceId: 'display:1',
      mimeType: 'image/jpeg',
      data: 'AA==',
      width: 540,
      height: 1080,
      ts: Date.now(),
    });
    await wait(0);
    const notifyStageResize = async (nextHeight: number, nextSoftKeyboard: number) => {
      stageHeight = nextHeight;
      softKeyboard = nextSoftKeyboard;
      act(() => {
        window.visualViewport?.dispatchEvent(new Event('resize'));
        for (const fire of observers) fire();
      });
      await wait(0);
    };

    expect(phone.find('screen-zoom-badge')).toBeNull();

    // Open keyboard and pop up iOS soft keyboard -> zooms to ~1.6x to keep text readable
    await tap('screen-keyboard-toggle');
    await notifyStageResize(530, 300);
    expect(phone.find('screen-zoom-badge')?.textContent).toBe('1.6×');

    // System soft keyboard dismisses while EnsoCode's keyboard bar remains open (keyboardOpen=true)
    await notifyStageResize(810, 0);
    expect(phone.find('screen-zoom-badge')).toBeNull();

    // Re-opening soft keyboard zooms cleanly to 1.6x again (not compounded), and closing keyboard bar mid-animation restores to 1.0x
    await notifyStageResize(530, 300);
    expect(phone.find('screen-zoom-badge')?.textContent).toBe('1.6×');
    await tap('screen-keyboard-toggle');
    expect(phone.find('screen-zoom-badge')).toBeNull();
    await notifyStageResize(858, 0);
    expect(phone.find('screen-zoom-badge')).toBeNull();
  });
});
