// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key, locale: 'en' }) }));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, skipTouchGuides } from './screenLive.testUtils';
import { PIP_EDGE_GAP, PIP_FALLBACK_HEIGHT, PIP_WIDTH } from './screenPipPlacement';

/** 收起来的小窗：只在标题栏起拖，松手停在原处，位置按比例记住 */
describe('floating screen preview position', () => {
  let phone: ReturnType<typeof createScreenHarness>;
  let size = { width: 440, height: 956 };

  beforeEach(async () => {
    vi.useFakeTimers();
    localStorage.clear();
    skipTouchGuides();
    size = { width: 440, height: 956 };
    vi.spyOn(window, 'innerWidth', 'get').mockImplementation(() => size.width);
    vi.spyOn(window, 'innerHeight', 'get').mockImplementation(() => size.height);
    vi.spyOn(window.screen, 'width', 'get').mockReturnValue(440);
    vi.spyOn(window.screen, 'height', 'get').mockReturnValue(956);
    phone = createScreenHarness();
    await phone.enter();
    await phone.minimize();
  });

  afterEach(() => {
    phone.leave();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const win = () => phone.get('remote-screen-live');
  const header = () => phone.get('screen-pip-header');
  const px = (value: string) => Number.parseFloat(value);
  const pointer = (type: 'down' | 'move' | 'up', x: number, y: number) =>
    act(() => {
      header().dispatchEvent(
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
  /** 浏览器在抬手后补的 click；拖完不该被当成点标题 */
  const compatClick = () =>
    act(() => {
      phone
        .get('screen-pip-title')
        .dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true, cancelable: true }));
    });
  const drag = (fromX: number, fromY: number, toX: number, toY: number) => {
    pointer('down', fromX, fromY);
    pointer('move', toX, toY);
    pointer('up', toX, toY);
    compatClick();
  };

  it('drags by the title bar and stays where the finger left it', async () => {
    expect(win().style.left).toBe('');
    drag(380, 700, 120, 300);
    await phone.settle();

    const left = px(win().style.left);
    const top = px(win().style.top);
    expect(Number.isFinite(left)).toBe(true);
    expect(Number.isFinite(top)).toBe(true);
    // 跟着手指走了 260：从左下角拖到左上
    expect(left).toBeLessThan(size.width / 2);
    expect(top).toBeLessThan(size.height / 2);
    // 拖动不是点标题，不该展开
    expect(phone.onExpand).not.toHaveBeenCalled();
  });

  it('keeps the preview inside the visible screen', async () => {
    drag(200, 400, 5_000, 5_000);
    await phone.settle();

    expect(px(win().style.left)).toBeLessThanOrEqual(size.width - PIP_WIDTH - PIP_EDGE_GAP);
    expect(px(win().style.top)).toBeLessThanOrEqual(
      size.height - PIP_FALLBACK_HEIGHT - PIP_EDGE_GAP
    );
    expect(px(win().style.left)).toBeGreaterThanOrEqual(PIP_EDGE_GAP);
    expect(px(win().style.top)).toBeGreaterThanOrEqual(PIP_EDGE_GAP);
  });

  it('remembers the position for the next visit without offsetting the expanded full screen', async () => {
    drag(380, 700, 120, 300);
    await phone.settle();
    const placed = `${win().style.left}|${win().style.top}`;

    // 从小窗直接展开时不能把小窗坐标带到全屏容器上
    await phone.expand();
    expect(win().style.left).toBe('');
    expect(win().style.top).toBe('');

    // 重新进入控屏时（已持久化 pip-position），展开态仍应铺满全屏，收起后才恢复记忆位置
    await phone.enter();
    expect(win().style.left).toBe('');
    expect(win().style.top).toBe('');

    await phone.minimize();
    expect(`${win().style.left}|${win().style.top}`).toBe(placed);
  });

  it('pulls the remembered position back after the screen gets smaller', async () => {
    drag(380, 700, 400, 900);
    await phone.settle();

    size = { width: 300, height: 500 };
    act(() => window.dispatchEvent(new Event('resize')));
    await phone.settle();

    expect(px(win().style.left) + PIP_WIDTH).toBeLessThanOrEqual(size.width - PIP_EDGE_GAP + 0.5);
    expect(px(win().style.top) + PIP_FALLBACK_HEIGHT).toBeLessThanOrEqual(
      size.height - PIP_EDGE_GAP + 0.5
    );
  });

  it('still expands on a tap and closes from its own button', async () => {
    pointer('down', 380, 700);
    pointer('move', 382, 702);
    pointer('up', 382, 702);
    compatClick();
    await phone.settle();

    expect(phone.onExpand).toHaveBeenCalledTimes(1);
    await phone.click('screen-pip-close');
    expect(phone.onClose).toHaveBeenCalledTimes(1);
  });
});
