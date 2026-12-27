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
const HOLD_MS = 400;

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
const scrolled = () =>
  onScrollDelta.mock.calls.reduce((acc, [dx, dy]) => ({ dx: acc.dx + dx, dy: acc.dy + dy }), {
    dx: 0,
    dy: 0,
  });

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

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

function click(el: Element) {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true, cancelable: true }));
  });
}

/** 按下后立刻拖。位移从按下点算，用来走滚动。 */
function flick(el: Element, dx: number, dy: number, up = true) {
  point(el, 'pointerdown', 0, 0);
  point(el, 'pointermove', dx, dy);
  if (up) point(el, 'pointerup', dx, dy);
}

/** 按住超过长按时间再拖。用来挪球。 */
function holdDrag(dx: number, dy: number, up = true) {
  const el = ball() as HTMLElement;
  point(el, 'pointerdown', 0, 0);
  advance(HOLD_MS);
  point(el, 'pointermove', dx, dy);
  if (up) point(el, 'pointerup', dx, dy);
  return el;
}

beforeEach(() => {
  vi.useFakeTimers();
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
  vi.useRealTimers();
});

describe('scroll ball', () => {
  it('starts as a 44px circle on the right, centered', () => {
    const el = ball() as HTMLElement;
    expect(el).not.toBeNull();
    expect(strip()).toBeNull();
    expect(el.dataset.phase).toBe('idle');
    expect(el.getAttribute('aria-label')).toBe('Scroll the remote screen');
    expect(el.getAttribute('title')).toBe('Drag to scroll, hold to move');
    expect(el.className).toContain('rounded-full');
    expect(px(el)).toEqual({ left: 356, top: 378, width: 44, height: 44 });
    expect(bounds).toEqual({ left: 356, top: 378, width: 44, height: 44 });
  });

  it('scrolls a short drag in any direction and leaves the ball put', () => {
    const el = ball() as HTMLElement;
    const home = px(el);

    flick(el, 100, 0);
    expect(scrolled()).toEqual({ dx: 300, dy: 0 });
    expect(onScrollEnd).toHaveBeenCalledTimes(1);
    expect(px(el)).toEqual(home);
    expect(el.dataset.phase).toBe('idle');
    expect(el.className).not.toContain('scale-110');
    advance(HOLD_MS);
    expect(el.dataset.phase).toBe('idle');
    expect(px(el)).toEqual(home);
    expect(onScrollDelta).toHaveBeenCalledTimes(1);

    onScrollDelta.mockClear();
    onScrollEnd.mockClear();
    flick(el, 0, 100);
    expect(scrolled()).toEqual({ dx: 0, dy: 300 });
    expect(onScrollEnd).toHaveBeenCalledTimes(1);
    expect(px(el)).toEqual(home);

    onScrollDelta.mockClear();
    onScrollEnd.mockClear();
    flick(el, 40, 20);
    expect(onScrollDelta.mock.calls).toEqual([[120, 60]]);
    expect(onScrollEnd).toHaveBeenCalledTimes(1);
    expect(px(el)).toEqual(home);
    expect(strip()).toBeNull();
  });

  it('moves only after a 400ms hold, then snaps and remembers the place', () => {
    const el = ball() as HTMLElement;
    point(el, 'pointerdown', 10, 20);
    advance(HOLD_MS);
    expect(el.dataset.phase).toBe('hold');
    expect(el.className).toContain('scale-110');
    expect(el.className).toContain('border-sky-300');
    expect(onScrollDelta).not.toHaveBeenCalled();

    point(el, 'pointermove', 10 - 80, 20 + 40);
    expect(el.dataset.phase).toBe('move');
    expect(el.className).toContain('scale-110');
    expect(px(el)).toEqual({ left: 276, top: 418, width: 44, height: 44 });
    expect(bounds).toEqual({ left: 276, top: 418, width: 44, height: 44 });
    expect(onScrollDelta).not.toHaveBeenCalled();
    expect(localStorage.getItem(PREF)).toBeNull();

    point(el, 'pointerup', 10 - 80, 20 + 40);
    expect(el.dataset.phase).toBe('idle');
    expect(px(el)).toMatchObject({ left: 276, top: 418 });
    expect(JSON.parse(localStorage.getItem(PREF) ?? 'null')).toEqual({
      x: 276 / 356,
      y: 418 / 756,
    });
    expect(strip()).toBeNull();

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

  it('keeps the place when a long press lifts without moving', () => {
    const el = ball() as HTMLElement;
    const home = px(el);
    point(el, 'pointerdown', 4, 8);
    advance(HOLD_MS);
    expect(el.dataset.phase).toBe('hold');
    point(el, 'pointerup', 4, 8);
    expect(el.dataset.phase).toBe('idle');
    expect(px(el)).toEqual(home);
    expect(localStorage.getItem(PREF)).toBeNull();
    expect(onScrollDelta).not.toHaveBeenCalled();
    expect(onScrollEnd).not.toHaveBeenCalled();
  });

  it('brings the ball back when a held drag returns to the start', () => {
    const el = ball() as HTMLElement;
    const home = px(el);
    point(el, 'pointerdown', 0, 0);
    advance(HOLD_MS);
    point(el, 'pointermove', -80, 40);
    expect(px(el)).toMatchObject({ left: 276, top: 418 });
    point(el, 'pointermove', 0, 0);
    expect(px(el)).toMatchObject(home);
    point(el, 'pointerup', 0, 0);
    expect(px(el)).toMatchObject(home);
    expect(JSON.parse(localStorage.getItem(PREF) ?? 'null')).toEqual({ x: 1, y: 0.5 });
    expect(onScrollDelta).not.toHaveBeenCalled();
  });

  it('ignores a tap', () => {
    const el = ball() as HTMLElement;
    const home = px(el);
    point(el, 'pointerdown', 12, 12);
    advance(HOLD_MS - 1);
    point(el, 'pointerup', 14, 13);
    click(el);
    advance(HOLD_MS);
    expect(el.dataset.phase).toBe('idle');
    expect(px(el)).toEqual(home);
    expect(strip()).toBeNull();
    expect(onScrollDelta).not.toHaveBeenCalled();
    expect(onScrollEnd).not.toHaveBeenCalled();
    expect(onScrollCancel).not.toHaveBeenCalled();
    expect(localStorage.getItem(PREF)).toBeNull();
  });

  it('enters move at 2px held for 400ms, and scroll at 4px before that', () => {
    const el = ball() as HTMLElement;
    const home = px(el);
    point(el, 'pointerdown', 0, 0);
    point(el, 'pointermove', 2, 0);
    expect(onScrollDelta).not.toHaveBeenCalled();
    expect(el.dataset.phase).toBe('idle');
    advance(HOLD_MS);
    expect(el.dataset.phase).toBe('hold');
    expect(el.className).toContain('scale-110');
    expect(px(el)).toEqual(home);
    point(el, 'pointerup', 2, 0);
    expect(px(el)).toEqual(home);
    expect(onScrollDelta).not.toHaveBeenCalled();

    point(el, 'pointerdown', 0, 0);
    point(el, 'pointermove', 4, 0);
    expect(el.dataset.phase).toBe('scroll');
    expect(el.className).not.toContain('scale-110');
    expect(scrolled()).toEqual({ dx: 12, dy: 0 });
    advance(HOLD_MS);
    expect(el.dataset.phase).toBe('scroll');
    expect(el.className).not.toContain('scale-110');
    point(el, 'pointerup', 4, 0);
    expect(onScrollEnd).toHaveBeenCalledTimes(1);
    expect(el.dataset.phase).toBe('idle');
    expect(px(el)).toEqual(home);
  });

  it('clamps an overshoot and snaps only when an edge is within 8px', () => {
    point(ball() as HTMLElement, 'pointerdown', 0, 0);
    advance(HOLD_MS);
    point(ball() as HTMLElement, 'pointermove', -5000, -5000);
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 0, top: 0 });
    point(ball() as HTMLElement, 'pointerup', -5000, -5000);

    holdDrag(8, 8);
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 0, top: 0 });
    holdDrag(9, 9);
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 9, top: 9 });
    holdDrag(348 - 9, 748 - 9);
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 356, top: 756 });
    holdDrag(-9, -9);
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 347, top: 747 });
    expect(onScrollDelta).not.toHaveBeenCalled();

    render({ insets: { top: 20, right: 10, bottom: 30, left: 15 } });
    const placed = px(ball() as HTMLElement);
    expect(placed.left).toBeGreaterThanOrEqual(15);
    expect(placed.top).toBeGreaterThanOrEqual(20);
    expect(placed.left + placed.width).toBeLessThanOrEqual(400 - 10);
    expect(placed.top + placed.height).toBeLessThanOrEqual(800 - 30);
    expect(bounds?.width).toBe(44);
    expect(bounds?.height).toBe(44);
    expect(bounds?.left).toBeCloseTo(placed.left, 3);
    expect(bounds?.top).toBeCloseTo(placed.top, 3);
    holdDrag(5000, 5000);
    const pinned = px(ball() as HTMLElement);
    expect(pinned.left + pinned.width).toBe(400 - 10);
    expect(pinned.top + pinned.height).toBe(800 - 30);
  });

  it('keeps the same normalized place when the screen and insets change', () => {
    holdDrag(-356, 756 - 378);
    expect(px(ball() as HTMLElement)).toMatchObject({ left: 0, top: 756 });
    render({
      screen: { width: 220, height: 300 },
      insets: { top: 40, right: 16, bottom: 80, left: 12 },
    });
    const el = px(ball() as HTMLElement);
    expect(el).toEqual({ left: 12, top: 176, width: 44, height: 44 });
    expect(el.left).toBeGreaterThanOrEqual(12);
    expect(el.top + el.height).toBeLessThanOrEqual(300 - 80);
  });

  it('cancels a pending hold and reverts an unsaved move when the gesture epoch changes', () => {
    const el = ball() as HTMLElement;
    point(el, 'pointerdown', 0, 0);
    advance(200);
    render({ gestureEpoch: 1 });
    advance(HOLD_MS);
    expect(el.dataset.phase).toBe('idle');
    expect(el.className).not.toContain('scale-110');
    expect(px(el)).toMatchObject({ left: 356, top: 378 });
    point(el, 'pointerup', 30, 0);
    expect(onScrollDelta).not.toHaveBeenCalled();
    expect(px(el)).toMatchObject({ left: 356, top: 378 });

    point(el, 'pointerdown', 0, 0);
    advance(HOLD_MS);
    point(el, 'pointermove', -80, 40);
    expect(px(el)).toMatchObject({ left: 276, top: 418 });
    expect(localStorage.getItem(PREF)).toBeNull();
    render({ gestureEpoch: 2 });
    expect(el.dataset.phase).toBe('idle');
    expect(px(el)).toMatchObject({ left: 356, top: 378 });
    expect(localStorage.getItem(PREF)).toBeNull();
    point(el, 'pointerup', -80, 40);
    expect(px(el)).toMatchObject({ left: 356, top: 378 });
    expect(localStorage.getItem(PREF)).toBeNull();
    expect(onScrollDelta).not.toHaveBeenCalled();
  });

  it('cancels a scroll when the pointer is taken away', () => {
    const el = ball() as HTMLElement;
    const home = px(el);
    point(el, 'pointerdown', 0, 0);
    point(el, 'pointermove', 0, 40);
    expect(scrolled()).toEqual({ dx: 0, dy: 120 });
    point(el, 'pointercancel', 0, 80);
    expect(onScrollCancel).toHaveBeenCalledTimes(1);
    expect(onScrollEnd).not.toHaveBeenCalled();
    expect(el.dataset.phase).toBe('idle');
    expect(px(el)).toEqual(home);
    point(el, 'pointermove', 0, 120);
    expect(onScrollDelta).toHaveBeenCalledTimes(1);
  });
});
