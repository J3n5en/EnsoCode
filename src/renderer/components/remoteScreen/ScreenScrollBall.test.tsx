// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScreenScrollBall, type ScrollBallRect } from './ScreenScrollBall';
import type { ScreenInsets } from './screenSafeArea';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SCREEN = { width: 400, height: 800 };
const INSETS: ScreenInsets = { top: 0, right: 0, bottom: 0, left: 0 };
const PREF = 'enso-remote-screen-scroll-ball';

let container: HTMLDivElement;
let root: Root;
let bounds: ScrollBallRect | null;
const onScrollDelta = vi.fn<(dx: number, dy: number) => void>();
const onScrollEnd = vi.fn<() => void>();
const onScrollCancel = vi.fn<() => void>();

function render(
  props: Partial<{
    insets: ScreenInsets;
    screen: { width: number; height: number };
    gestureEpoch: number;
  }> = {}
) {
  act(() => {
    root.render(
      <ScreenScrollBall
        insets={props.insets ?? INSETS}
        screen={props.screen ?? SCREEN}
        gestureEpoch={props.gestureEpoch}
        onScrollDelta={onScrollDelta}
        onScrollEnd={onScrollEnd}
        onScrollCancel={onScrollCancel}
        onBoundsChange={(rect) => {
          bounds = rect;
        }}
      />
    );
  });
}

const ball = () => container.querySelector<HTMLElement>('[data-enso="screen-scroll-ball"]');
const strip = () => container.querySelector<HTMLElement>('[data-enso="screen-scroll-strip"]');
const px = (el: HTMLElement) => ({
  left: Number.parseFloat(el.style.left),
  top: Number.parseFloat(el.style.top),
  width: Number.parseFloat(el.style.width),
  height: Number.parseFloat(el.style.height),
});

function point(el: Element, type: string, x: number, y: number) {
  act(() => {
    el.dispatchEvent(
      new PointerEvent(type, {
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
}

function click(el: Element, detail = 1) {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { detail, bubbles: true, cancelable: true }));
  });
}

/** 从当前像素位置拖一段。按下点任意，位移才算数。 */
function drag(el: Element, dx: number, dy: number, up = true) {
  point(el, 'pointerdown', 0, 0);
  point(el, 'pointermove', dx, dy);
  if (up) {
    point(el, 'pointerup', dx, dy);
    click(el);
  }
}

beforeEach(() => {
  localStorage.clear();
  bounds = null;
  onScrollDelta.mockClear();
  onScrollEnd.mockClear();
  onScrollCancel.mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  render();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('scroll ball', () => {
  it('starts as a 44px circle on the right, centered, and remembers a free drag', () => {
    const el = ball() as HTMLElement;
    expect(el).not.toBeNull();
    expect(strip()).toBeNull();
    expect(el.className).toContain('rounded-full');
    expect(px(el)).toEqual({ left: 356, top: 378, width: 44, height: 44 });
    expect(bounds).toEqual({ left: 356, top: 378, width: 44, height: 44 });

    point(el, 'pointerdown', 10, 20);
    point(el, 'pointermove', 10 - 80, 20 + 40);
    expect(el.className).toContain('border-sky-300');
    expect(px(el)).toEqual({ left: 276, top: 418, width: 44, height: 44 });
    expect(onScrollDelta).not.toHaveBeenCalled();
    point(el, 'pointerup', 10 - 80, 20 + 40);
    click(el);
    expect(strip()).toBeNull();
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 276, top: 418 });
    expect(JSON.parse(localStorage.getItem(PREF) ?? 'null')).toEqual({
      x: 276 / 356,
      y: 418 / 756,
    });

    act(() => root.unmount());
    root = createRoot(container);
    render();
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 276, top: 418 });

    localStorage.setItem(PREF, '{');
    act(() => root.unmount());
    root = createRoot(container);
    render();
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 356, top: 378 });

    localStorage.setItem(PREF, JSON.stringify({ x: Number.NaN, y: 0.2 }));
    act(() => root.unmount());
    root = createRoot(container);
    render();
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 356, top: 378 });

    localStorage.setItem(PREF, JSON.stringify({ x: 2, y: -0.4 }));
    act(() => root.unmount());
    root = createRoot(container);
    render();
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 356, top: 0 });
  });

  it('clamps an overshoot and snaps only when an edge is within 8px', () => {
    const el = ball() as HTMLElement;
    point(el, 'pointerdown', 0, 0);
    point(el, 'pointermove', -5000, -5000);
    expect(px(el)).toMatchObject({ left: 0, top: 0 });
    point(el, 'pointerup', -5000, -5000);

    // 落在距边 8px 内就贴上；9px 留在原地。右边下边同一条规则。
    drag(ball() as HTMLElement, 8, 8);
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 0, top: 0 });
    drag(ball() as HTMLElement, 9, 9);
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 9, top: 9 });
    drag(ball() as HTMLElement, 348 - 9, 748 - 9);
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 356, top: 756 });
    drag(ball() as HTMLElement, -9, -9);
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 347, top: 747 });
    expect(onScrollDelta).not.toHaveBeenCalled();
  });

  it('treats a move under 8px as a tap and 8px as a drag', () => {
    // 先离开右缘，后面的 8px 才不会被贴边吸回去
    drag(ball() as HTMLElement, -100, 0);
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 256, top: 378 });

    drag(ball() as HTMLElement, 7, 0);
    expect(strip()).not.toBeNull();
    expect(ball()).toBeNull();
    // 球心在 (278, 400)，92 的面板以它为中心
    expect(px(strip() as HTMLElement)).toEqual({ left: 232, top: 354, width: 92, height: 92 });

    point(strip() as HTMLElement, 'pointerdown', 0, 0);
    point(strip() as HTMLElement, 'pointerup', 0, 0);
    // 抬手后浏览器把 click 补在刚冒出来的圆球上，不能马上又展开
    click(ball() as HTMLElement);
    expect(ball()).not.toBeNull();
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 256, top: 378 });

    drag(ball() as HTMLElement, 8, 0);
    expect(strip()).toBeNull();
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 264, top: 378 });

    click(ball() as HTMLElement, 0);
    expect(strip()).not.toBeNull();
  });

  it('scrolls from the strip without moving the ball, and stays inside the insets', () => {
    click(ball() as HTMLElement, 0);
    const el = strip() as HTMLElement;
    expect(el.getAttribute('aria-label')).toBe('Scroll the remote screen');
    expect(px(el)).toMatchObject({ width: 92, height: 92 });
    const before = px(el);
    point(el, 'pointerdown', 20, 100);
    point(el, 'pointermove', 20, 200);
    expect(el.className).toContain('border-sky-300');
    expect(onScrollDelta.mock.calls.reduce((sum, [dx]) => sum + dx, 0)).toBe(0);
    expect(onScrollDelta.mock.calls.reduce((sum, [, dy]) => sum + dy, 0)).toBe(300);
    point(el, 'pointerup', 20, 200);
    expect(onScrollEnd).toHaveBeenCalledTimes(1);
    expect(px(strip() as HTMLElement)).toMatchObject({ left: before.left, top: before.top });

    onScrollDelta.mockClear();
    onScrollEnd.mockClear();
    point(el, 'pointerdown', 0, 0);
    point(el, 'pointermove', 100, 0);
    expect(onScrollDelta.mock.calls.reduce((sum, [dx]) => sum + dx, 0)).toBe(300);
    expect(onScrollDelta.mock.calls.reduce((sum, [, dy]) => sum + dy, 0)).toBe(0);
    point(el, 'pointerup', 100, 0);
    expect(onScrollEnd).toHaveBeenCalledTimes(1);

    onScrollDelta.mockClear();
    point(el, 'pointerdown', 0, 0);
    point(el, 'pointermove', 40, 20);
    expect(onScrollDelta.mock.calls).toEqual([[120, 60]]);
    point(el, 'pointerup', 40, 20);

    point(strip() as HTMLElement, 'pointerdown', 0, 0);
    point(strip() as HTMLElement, 'pointermove', 0, 40);
    onScrollCancel.mockClear();
    point(strip() as HTMLElement, 'pointercancel', 0, 80);
    expect(onScrollCancel).toHaveBeenCalledTimes(1);
    expect(strip()).not.toBeNull();

    point(strip() as HTMLElement, 'pointerdown', 0, 0);
    point(strip() as HTMLElement, 'pointerup', 2, 0);
    expect(ball()).not.toBeNull();
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 356, top: 378 });

    act(() => root.unmount());
    root = createRoot(container);
    render({ insets: { top: 20, right: 10, bottom: 30, left: 15 } });
    click(ball() as HTMLElement, 0);
    const placed = px(strip() as HTMLElement);
    // 球在右缘 left 346、中心 (368, 395)。92 的面板居中后被右内边距夹住，右缘仍贴 390
    expect(placed).toEqual({ left: 298, top: 349, width: 92, height: 92 });
    expect(placed.left).toBeGreaterThanOrEqual(15);
    expect(placed.top).toBeGreaterThanOrEqual(20);
    expect(placed.left + placed.width).toBeLessThanOrEqual(400 - 10);
    expect(placed.top + placed.height).toBeLessThanOrEqual(800 - 30);
    expect(bounds).toEqual({ left: 298, top: 349, width: 92, height: 92 });
  });

  it('keeps the same normalized place when the screen and insets change', () => {
    drag(ball() as HTMLElement, -356, 756 - 378);
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 0, top: 756 });
    render({
      screen: { width: 220, height: 300 },
      insets: { top: 40, right: 16, bottom: 80, left: 12 },
    });
    // 新可用区：left 12..160，top 40..176。贴左下角仍落在里面。
    const el = px(ball() as HTMLElement);
    expect(el).toEqual({ left: 12, top: 176, width: 44, height: 44 });
    expect(el.left).toBeGreaterThanOrEqual(12);
    expect(el.top + el.height).toBeLessThanOrEqual(300 - 80);
  });
});
