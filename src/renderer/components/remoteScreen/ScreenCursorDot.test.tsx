// @vitest-environment jsdom

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, skipTouchGuides } from './screenLive.testUtils';

describe('the trackpad cursor dot', () => {
  let phone: ReturnType<typeof createScreenHarness>;

  beforeEach(async () => {
    vi.useFakeTimers();
    localStorage.clear();
    skipTouchGuides();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, 400, 800)
    );
    localStorage.setItem('enso-remote-screen-trackpad', 'true');
    phone = createScreenHarness();
    await phone.enter();
  });
  afterEach(() => {
    phone.leave();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const wait = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const finger = (type: 'down' | 'move' | 'up', x = 200, y = 400, id = 1) =>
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
  /** hidden 看不见，shown 平常大小，big 放大了 */
  const look = () => phone.get('screen-virtual-cursor').dataset.look;
  async function tap() {
    finger('down');
    await wait(30);
    finger('up');
  }
  /** 沿一个方向来回晃，每一趟 dist 像素、用时 ms */
  async function shake(strokes: number, dist: number, ms: number, axis: 'x' | 'y' = 'x') {
    finger('down');
    for (let stroke = 0; stroke < strokes; stroke += 1) {
      for (let i = 1; i <= 4; i += 1) {
        await wait(ms / 4);
        const at = (stroke % 2 ? 1 - i / 4 : i / 4) * dist;
        finger('move', 200 + (axis === 'x' ? at : 0), 400 + (axis === 'y' ? at : 0));
      }
    }
  }
  /** 用过一下，圆点已经淡出，但还没停够 */
  async function fadeOut() {
    await tap();
    await wait(1500);
    await tap();
    await wait(600);
    expect(look()).toBe('hidden');
  }

  it('shows at the first touch and fades about two seconds later', async () => {
    expect(look()).toBe('hidden');
    finger('down');
    expect(look()).toBe('shown');
    await wait(1800);
    expect(look()).toBe('shown');
    await wait(400);
    expect(look()).toBe('hidden');
  });

  it('does not start over while the finger keeps sliding or lifts for a moment', async () => {
    for (let slide = 0; slide < 5; slide += 1) {
      finger('down', 100);
      for (let i = 1; i <= 50; i += 1) {
        await wait(20);
        finger('move', 100 + i * 4);
      }
      finger('up', 300);
      await wait(500);
      if (slide > 0) expect(look()).toBe('hidden');
    }
    // 光标照样在走
    expect(phone.inputs.filter((input) => input.kind === 'move').at(-1)).toMatchObject({ fx: 1 });
  });

  it('shows again after the hand has rested for three seconds', async () => {
    await fadeOut();
    await wait(2200);
    finger('down');
    expect(look()).toBe('hidden');
    finger('up');
    await wait(3100);
    expect(look()).toBe('hidden');
    finger('down');
    expect(look()).toBe('shown');
  });

  it('counts scrolling with two fingers as still being busy', async () => {
    await fadeOut();
    finger('down', 150, 400, 1);
    finger('down', 250, 400, 2);
    for (let i = 1; i <= 40; i += 1) {
      await wait(100);
      finger('move', 150, 400 + i * 3, 1);
      finger('move', 250, 400 + i * 3, 2);
    }
    finger('up', 150, 520, 1);
    finger('up', 250, 520, 2);
    await wait(500);
    finger('down');
    expect(look()).toBe('hidden');
  });

  it.each(['x', 'y'] as const)(
    'comes back enlarged when shaken along %s, then fades',
    async (axis) => {
      await fadeOut();
      await shake(6, 60, 80, axis);
      expect(look()).toBe('big');
      await wait(500);
      expect(look()).toBe('shown');
      await wait(1500);
      expect(look()).toBe('hidden');
      finger('up');
    }
  );

  it('stays while the shaking goes on', async () => {
    await fadeOut();
    await shake(50, 60, 80);
    expect(look()).toBe('big');
  });

  it('never fades sooner because of a shake', async () => {
    await shake(5, 60, 60);
    await wait(1500);
    expect(look()).toBe('shown');
  });

  it.each([
    ['a fast one-way swipe', () => shake(1, 190, 60)],
    ['one quick correction', () => shake(2, 80, 80)],
    ['slowly going back and forth', () => shake(6, 100, 500)],
    ['a trembling finger', () => shake(20, 6, 40)],
  ])('is not brought back by %s', async (_name, play) => {
    await fadeOut();
    await play();
    expect(look()).toBe('hidden');
  });

  it('is not brought back by several quick swipes the same way', async () => {
    await fadeOut();
    for (let i = 0; i < 6; i += 1) {
      await shake(1, 150, 60);
      finger('up', 350);
      await wait(40);
    }
    expect(look()).toBe('hidden');
  });

  it('clicks where the cursor is although the dot has faded', async () => {
    finger('down', 200);
    finger('move', 250);
    await wait(2300);
    finger('up', 250);
    expect(look()).toBe('hidden');
    phone.inputs.length = 0;
    await tap();
    expect(phone.inputs).toEqual([
      { kind: 'tap', fx: expect.closeTo(0.5 + 70 / 400, 5), fy: expect.closeTo(0.5, 5) },
    ]);
  });

  it('leaves nothing behind after switching the touch mode', async () => {
    finger('down');
    finger('up');
    expect(look()).toBe('shown');
    await phone.touchMode('touch');
    expect(phone.find('screen-virtual-cursor')).toBeNull();
    finger('down');
    finger('up');
    await phone.touchMode('trackpad');
    expect(look()).toBe('hidden');
    finger('down');
    expect(look()).toBe('shown');
    // 换模式前的计时不会提前收走这一次的
    await wait(1800);
    expect(look()).toBe('shown');
  });

  it.each(['the app is left', 'the connection drops', 'the session ends'])(
    'hides at once when %s, and shows at the next touch',
    async (how) => {
      let hidden = false;
      vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
      const setHidden = (next: boolean) => {
        hidden = next;
        act(() => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
      };
      finger('down');
      await wait(1000);
      if (how === 'the app is left') setHidden(true);
      else if (how === 'the connection drops') phone.link({ state: 'connecting' });
      else phone.event({ kind: 'stopped', sessionId: 's1', reason: 'idle' });
      expect(phone.find('screen-virtual-cursor')?.dataset.look ?? 'hidden').toBe('hidden');
      finger('up');
      if (how === 'the app is left') setHidden(false);
      else if (how === 'the connection drops') phone.link({ state: 'online' });
      await wait(100);
      if (how === 'the session ends') await phone.enter();
      expect(look()).toBe('hidden');
      finger('down');
      expect(look()).toBe('shown');
      await wait(1800);
      expect(look()).toBe('shown');
      finger('up');
      await wait(400);
      expect(look()).toBe('hidden');
    }
  );

  it('has no timer left after leaving', async () => {
    phone.leave();
    const idle = vi.getTimerCount();
    await phone.enter();
    await shake(5, 60, 60);
    finger('up');
    phone.leave();
    expect(vi.getTimerCount()).toBeLessThanOrEqual(idle);
  });
});
