// @vitest-environment jsdom

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, skipTouchGuides } from './screenLive.testUtils';

type Mode = 'touch' | 'pointer' | 'trackpad';
type Size = { width: number; height: number };
const PORTRAIT: Size = { width: 400, height: 800 };
const LANDSCAPE: Size = { width: 800, height: 400 };
const TOP_BAR = 50;
const BOTTOM_BAR = 60;
/** 光标圆点的半径：离边比这近就露不全 */
const DOT = 8;

describe('the picture follows the trackpad cursor', () => {
  let phone: ReturnType<typeof createScreenHarness>;
  let screen: Size;
  let keyboard: number;
  let resized: Set<() => void>;

  /** 画面区：屏幕减去组件自己留出的四边 */
  function stageBox() {
    const { top, right, bottom, left } = phone.get('screen-stage').style;
    const [t, r, b, l] = [top, right, bottom, left].map((v) => Number.parseFloat(v) || 0);
    return new DOMRect(l, t, screen.width - l - r, screen.height - t - b);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    skipTouchGuides();
    screen = PORTRAIT;
    keyboard = 0;
    resized = new Set();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly notify: () => void) {}
        observe() {
          resized.add(this.notify);
        }
        unobserve() {}
        disconnect() {
          resized.delete(this.notify);
        }
      }
    );
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.dataset.enso === 'screen-stage'
        ? stageBox()
        : new DOMRect(0, 0, screen.width, screen.height);
    });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.dataset.enso === 'screen-top-bar') return TOP_BAR;
      if (this.dataset.enso === 'screen-bottom-bar') return BOTTOM_BAR + keyboard;
      return 0;
    });
    phone = createScreenHarness();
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
  /** 工具条、键盘或屏幕方向变了：先量工具条，画面区再跟着变 */
  async function relayout() {
    for (let i = 0; i < 2; i += 1) {
      act(() => {
        for (const notify of [...resized]) notify();
      });
    }
    await wait(0);
  }
  async function enter(mode: Mode = 'trackpad') {
    localStorage.setItem('enso-remote-screen-trackpad', String(mode === 'trackpad'));
    localStorage.setItem('enso-remote-screen-touch-scroll', String(mode === 'touch'));
    await phone.enter();
    phone.frame({
      sessionId: 's1',
      seq: 1,
      sourceId: 'display:1',
      mimeType: 'image/jpeg',
      data: 'AAAA',
      width: 1600,
      height: 900,
      ts: 1,
    });
    await relayout();
  }
  const finger = (type: 'down' | 'move' | 'up', id: number, x: number, y: number) =>
    act(() => {
      phone.get('screen-stage').dispatchEvent(
        new PointerEvent(`pointer${type}`, {
          pointerId: id,
          pointerType: 'touch',
          isPrimary: id === 1,
          clientX: x,
          clientY: y,
          bubbles: true,
        })
      );
    });
  const center = () => {
    const s = stageBox();
    return { x: s.left + s.width / 2, y: s.top + s.height / 2 };
  };
  async function pinch(from: number, to: number) {
    const { x, y } = center();
    finger('down', 1, x - from / 2, y);
    finger('down', 2, x + from / 2, y);
    finger('move', 1, x - to / 2, y);
    finger('move', 2, x + to / 2, y);
    finger('up', 1, x - to / 2, y);
    finger('up', 2, x + to / 2, y);
    await wait(600);
    phone.inputs.length = 0;
  }
  async function panWithTwoFingers(dx: number, dy: number) {
    const { x, y } = center();
    finger('down', 1, x - 50, y);
    finger('down', 2, x + 50, y);
    for (let i = 1; i <= 4; i += 1) {
      finger('move', 1, x - 50 + (dx * i) / 4, y + (dy * i) / 4);
      finger('move', 2, x + 50 + (dx * i) / 4, y + (dy * i) / 4);
      await wait(16);
    }
    finger('up', 1, x - 50 + dx, y + dy);
    finger('up', 2, x + 50 + dx, y + dy);
  }
  /** 画面在画面区里的位置 */
  const picture = () => {
    const { left, top, width, height } = phone.get('screen-jpeg-layer').style;
    const [x, y, w, h] = [left, top, width, height].map(Number.parseFloat);
    return { x, y, w, h };
  };
  /** 光标在画面区里的位置 */
  const cursor = () => {
    const { left, top } = phone.get('screen-virtual-cursor').style;
    return { x: Number.parseFloat(left), y: Number.parseFloat(top) };
  };
  const cursorInView = () => {
    const { x, y } = cursor();
    const { width, height } = stageBox();
    return x >= DOT && x <= width - DOT && y >= DOT && y <= height - DOT;
  };
  /** 画面在这个方向已经到头，光标可以一直走到边上 */
  const pictureAtEnd = (dirX: number, dirY: number) => {
    const { x, y, w, h } = picture();
    const { width, height } = stageBox();
    const end = dirX > 0 ? x + w - width : dirX < 0 ? x : dirY > 0 ? y + h - height : y;
    return Math.abs(end) < 0.01;
  };
  const lastSent = () => {
    const last = phone.inputs.filter((input) => input.kind === 'move').at(-1);
    if (last?.kind !== 'move') throw new Error('No cursor move reached the computer');
    return last;
  };
  /** 一根手指匀速滑；过了等第二根手指的那一下，再逐帧看 */
  async function slide(dx: number, dy: number, steps: number, each: () => void = () => {}) {
    const { x, y } = center();
    finger('down', 1, x, y);
    finger('move', 1, x + dx, y + dy);
    await wait(120);
    for (let i = 2; i <= steps; i += 1) {
      finger('move', 1, x + dx * i, y + dy * i);
      await wait(16);
      each();
    }
    finger('up', 1, x + dx * steps, y + dy * steps);
  }

  const SCREENS = { portrait: PORTRAIT, landscape: LANDSCAPE };
  const EDGES = [
    ['right', 1, 0],
    ['left', -1, 0],
    ['bottom', 0, 1],
    ['top', 0, -1],
  ] as const;
  describe.each(['portrait', 'landscape'] as const)('%s', (orientation) => {
    it.each(EDGES)(
      'keeps the cursor in view all the way to the %s edge, then stops',
      async (_edge, dirX, dirY) => {
        screen = SCREENS[orientation];
        await enter();
        await pinch(80, 320);
        const start = picture();
        const seen: number[] = [];
        await slide(dirX * 12, dirY * 12, 120, () => {
          expect(cursorInView() || pictureAtEnd(dirX, dirY)).toBe(true);
          expect(cursor().x).toBeGreaterThanOrEqual(0);
          expect(cursor().x).toBeLessThanOrEqual(stageBox().width);
          expect(cursor().y).toBeGreaterThanOrEqual(0);
          expect(cursor().y).toBeLessThanOrEqual(stageBox().height);
          seen.push(dirX ? picture().x * -dirX : picture().y * -dirY);
        });
        await wait(600);
        // 一直朝一个方向走：不往回抖，也不会一下跳过去
        for (let i = 1; i < seen.length; i += 1) {
          expect(seen[i] - seen[i - 1]).toBeGreaterThanOrEqual(-1e-6);
          expect(seen[i] - seen[i - 1]).toBeLessThan(40);
        }
        const end = picture();
        const { width, height } = stageBox();
        expect(end).toMatchObject({ w: start.w, h: start.h });
        if (dirX > 0) expect(end.x).toBeCloseTo(width - end.w, 3);
        if (dirX < 0) expect(end.x).toBeCloseTo(0, 3);
        if (dirY > 0) expect(end.y).toBeCloseTo(height - end.h, 3);
        if (dirY < 0) expect(end.y).toBeCloseTo(0, 3);
        // 到边界后光标还能走到电脑屏幕的尽头
        expect(lastSent().fx).toBeCloseTo(dirX > 0 ? 1 : dirX < 0 ? 0 : 0.5, 5);
        expect(lastSent().fy).toBeCloseTo(dirY > 0 ? 1 : dirY < 0 ? 0 : 0.5, 5);
      }
    );
  });

  it('leaves the picture alone while the cursor is in the middle', async () => {
    await enter();
    await pinch(80, 320);
    const before = picture();
    await slide(5, 5, 10);
    await slide(-5, -5, 10);
    await wait(600);
    expect(phone.inputs).not.toEqual([]);
    expect(picture()).toEqual(before);
  });

  it('moves the desktop cursor exactly as far as the finger, however far the picture moves', async () => {
    await enter();
    await pinch(80, 320);
    const before = picture();
    await slide(8, 0, 50);
    await wait(600);
    const now = picture();
    expect(now.x).toBeLessThan(before.x - 100);
    // 1.4 是触摸板的速度
    expect(lastSent().fx).toBeCloseTo(0.5 + (8 * 50 * 1.4) / now.w, 5);
    expect(lastSent().fy).toBeCloseTo(0.5, 5);
    expect((cursor().x - now.x) / now.w).toBeCloseTo(lastSent().fx, 5);
    // 接着轻点，点的就是光标那里
    phone.inputs.length = 0;
    const { x, y } = center();
    finger('down', 1, x, y);
    finger('up', 1, x, y);
    expect(phone.inputs).toEqual([
      {
        kind: 'tap',
        fx: expect.closeTo((cursor().x - now.x) / now.w, 5),
        fy: expect.closeTo((cursor().y - now.y) / now.h, 5),
      },
    ]);
  });

  it('does not move the picture at 1×', async () => {
    await enter();
    const before = picture();
    await slide(12, 0, 40);
    await slide(0, 12, 40);
    await wait(600);
    expect(lastSent()).toMatchObject({ fx: 1, fy: 1 });
    expect(picture()).toEqual(before);
  });

  it.each(['touch', 'pointer'] as const)('does not move the picture in %s mode', async (mode) => {
    await enter(mode);
    await pinch(80, 320);
    const before = picture();
    await slide(9, 0, 20);
    await slide(0, 15, 20);
    await wait(600);
    expect(phone.inputs).not.toEqual([]);
    expect(picture()).toEqual(before);
  });

  it('leaves the picture where two fingers put it until the cursor moves again', async () => {
    await enter();
    await pinch(80, 320);
    await panWithTwoFingers(-400, 0);
    const parked = picture();
    expect(cursorInView()).toBe(false);
    await wait(1500);
    expect(picture()).toEqual(parked);

    // 点一下没有移动光标，画面也不动
    const { x, y } = center();
    finger('down', 1, x, y);
    finger('up', 1, x, y);
    await wait(600);
    expect(picture()).toEqual(parked);

    finger('down', 1, x, y);
    finger('move', 1, x, y + 12);
    await wait(100);
    const path = [picture().x];
    for (let i = 0; i < 60; i += 1) {
      await wait(16);
      path.push(picture().x);
    }
    finger('up', 1, x, y + 12);
    expect(cursorInView()).toBe(true);
    const total = path[path.length - 1] - parked.x;
    expect(total).toBeGreaterThan(50);
    // 是滑过来的，不是一下跳过来
    const steps = path.map((at, i) => at - (i ? path[i - 1] : parked.x));
    expect(Math.max(...steps)).toBeLessThanOrEqual(60);
    expect(Math.min(...steps)).toBeGreaterThanOrEqual(-1e-6);
  });

  it('gives way as soon as a second finger lands', async () => {
    await enter();
    await pinch(80, 320);
    await panWithTwoFingers(-400, 0);
    const { x, y } = center();
    finger('down', 1, x, y);
    finger('move', 1, x, y + 12);
    await wait(130);
    const moving = picture().x;
    await wait(16);
    expect(picture().x).toBeGreaterThan(moving);
    finger('down', 2, x + 100, y + 12);
    const taken = picture();
    await wait(300);
    expect(picture()).toEqual(taken);
    for (let i = 1; i <= 3; i += 1) {
      finger('move', 1, x - i * 10, y + 12);
      finger('move', 2, x + 100 - i * 10, y + 12);
      await wait(16);
    }
    expect(picture().x).toBeCloseTo(taken.x - 30, 3);
    finger('up', 1, x - 30, y + 12);
    finger('up', 2, x + 70, y + 12);
    await wait(1000);
    expect(picture().x).toBeCloseTo(taken.x - 30, 3);
  });

  it.each(['portrait', 'landscape'] as const)(
    'keeps the cursor above an open keyboard in %s',
    async (orientation) => {
      screen = SCREENS[orientation];
      await enter();
      await pinch(80, 320);
      await slide(0, 12, orientation === 'portrait' ? 18 : 8);
      await wait(600);
      await phone.click('screen-keyboard-toggle');
      keyboard = orientation === 'portrait' ? 330 : 150;
      await relayout();
      expect(stageBox().height).toBe(screen.height - TOP_BAR - BOTTOM_BAR - keyboard);
      // 横屏时画面跟着键盘变矮，光标可能还在里面；竖屏一定被键盘挡住
      if (orientation === 'portrait') expect(cursorInView()).toBe(false);
      await slide(0, 3, 6);
      await wait(600);
      expect(cursorInView()).toBe(true);
      const before = picture().y;
      await slide(0, 4, 20, () => expect(cursorInView()).toBe(true));
      expect(picture().y).toBeLessThan(before);
    }
  );

  it('stays inside the notch and home bar with toolbars open, then goes edge-to-edge immersive when toolbars hide', async () => {
    screen = LANDSCAPE;
    // 手机壳里：外层 #frames 避开刘海和横条，界面所在的 iframe 铺满屏幕
    const frames = document.createElement('div');
    frames.id = 'frames';
    const frame = frames.appendChild(document.createElement('iframe'));
    frames.getBoundingClientRect = () => new DOMRect(60, 0, 680, 380);
    frame.getBoundingClientRect = () => new DOMRect(0, 0, 800, 400);
    vi.spyOn(window, 'frameElement', 'get').mockReturnValue(frame);
    await enter();
    await relayout();
    // 工具栏展开时仍避开左右刘海
    expect(stageBox()).toMatchObject({ left: 60, right: 740 });
    await pinch(80, 320);
    await slide(-10, 8, 25, () => expect(cursorInView()).toBe(true));
    expect(stageBox().left + cursor().x).toBeGreaterThan(60 + DOT);

    // 隐藏工具栏后画布直接铺满整屏沉浸（无上下/左右黑边）
    await phone.click('screen-toolbars-hide');
    await wait(600);
    await relayout();
    expect(stageBox()).toMatchObject({ top: 0, left: 0, right: 800, bottom: 400 });
  });

  it('uses the room the hidden toolbars leave', async () => {
    await enter();
    await pinch(80, 320);
    const lowest = async (steps: number) => {
      await slide(0, 12, steps);
      await wait(600);
      return stageBox().top + cursor().y;
    };
    const withBars = await lowest(20);
    expect(withBars).toBeLessThan(screen.height - BOTTOM_BAR - DOT);
    await phone.click('screen-toolbars-hide');
    await wait(600);
    await relayout();
    expect(stageBox().height).toBe(screen.height);
    const withoutBars = await lowest(5);
    expect(withoutBars).toBeGreaterThan(withBars + 30);
    expect(cursorInView()).toBe(true);
  });
});
