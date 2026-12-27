// @vitest-environment jsdom

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, skipTouchGuides } from './screenLive.testUtils';

const MODES = ['touch', 'pointer', 'trackpad'] as const;
type Mode = (typeof MODES)[number];
type Finger = 1 | 2 | 3;

/** 画面 1600×900 放进 400×800 的手机：y 在 287.5 到 512.5 之间是画面，其余是黑边 */
describe('two fingers on the remote screen', () => {
  let phone: ReturnType<typeof createScreenHarness>;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    skipTouchGuides();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, 400, 800)
    );
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
    phone = createScreenHarness();
  });
  afterEach(() => {
    phone.leave();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function enter(mode: Mode, scaleMode = 'fit') {
    localStorage.setItem('enso-remote-screen-trackpad', String(mode === 'trackpad'));
    localStorage.setItem('enso-remote-screen-touch-scroll', String(mode === 'touch'));
    localStorage.setItem('enso-remote-screen-scale-mode', scaleMode);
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
  }
  const finger = (type: 'down' | 'move' | 'up' | 'cancel', id: Finger, x: number, y: number) =>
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
  const wait = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  /** 停一下再抬手，不带惯性 */
  async function slide(dx: number, dy: number, y = 400) {
    finger('down', 1, 150, y);
    finger('down', 2, 250, y);
    for (let i = 1; i <= 5; i += 1) {
      await wait(16);
      finger('move', 1, 150 + (dx * i) / 5, y + (dy * i) / 5);
      finger('move', 2, 250 + (dx * i) / 5, y + (dy * i) / 5);
    }
    await wait(200);
    finger('up', 1, 150 + dx, y + dy);
    finger('up', 2, 250 + dx, y + dy);
    await wait(600);
  }
  async function tapBoth({ x = 150, y = 400, gap = 20, hold = 80, lag = 20 } = {}) {
    finger('down', 1, x, y);
    await wait(gap);
    finger('down', 2, x + 100, y);
    await wait(hold);
    finger('up', 1, x, y);
    await wait(lag);
    finger('up', 2, x + 100, y);
    await wait(700);
  }
  async function zoomIn() {
    finger('down', 1, 150, 400);
    finger('down', 2, 250, 400);
    finger('move', 1, 100, 400);
    finger('move', 2, 300, 400);
    finger('up', 1, 100, 400);
    finger('up', 2, 300, 400);
    await wait(600);
    expect(phone.get('screen-zoom-badge').textContent).toBe('2.0×');
    phone.inputs.length = 0;
  }
  const kinds = () => [...new Set(phone.inputs.map((input) => input.kind))];
  const total = () =>
    phone.inputs.reduce(
      ([dx, dy], input) => (input.kind === 'scroll' ? [dx + input.dx, dy + input.dy] : [dx, dy]),
      [0, 0]
    );
  const picture = () => {
    const { left, top, width, height } = phone.get('screen-jpeg-layer').style;
    return [left, top, width, height].map(Number.parseFloat);
  };
  const near = (fx: number, fy: number) => ({
    fx: expect.closeTo(fx, 5),
    fy: expect.closeTo(fy, 5),
  });
  const RIGHT_CLICK_AT = {
    touch: near(150 / 400, 0.5),
    pointer: near(150 / 400, 0.5),
    trackpad: near(0.5, 0.5),
  };

  describe.each(MODES)('%s mode', (mode) => {
    it('scrolls the computer while the whole picture is visible', async () => {
      await enter(mode);
      const before = picture();
      await slide(0, 50, 445);
      expect(kinds()).toEqual(['scroll']);
      expect(total()).toEqual([0, 80]);
      expect(phone.inputs[0]).toMatchObject(mode === 'trackpad' ? near(0.5, 0.5) : near(0.5, 0.7));
      phone.inputs.length = 0;
      await slide(-40, 0);
      expect(total()).toEqual([-64, 0]);
      expect(picture()).toEqual(before);
    });

    it('right-clicks with a two-finger tap', async () => {
      await enter(mode);
      await tapBoth();
      expect(phone.inputs).toEqual([{ kind: 'rightClick', ...RIGHT_CLICK_AT[mode] }]);
    });

    it('zooms by pinching and stays a zoom until every finger is up', async () => {
      await enter(mode);
      finger('down', 1, 150, 400);
      finger('down', 2, 250, 400);
      finger('move', 1, 100, 400);
      finger('move', 2, 300, 400);
      finger('move', 1, 100, 420);
      finger('move', 2, 300, 420);
      expect(picture()[2]).toBeCloseTo(800, 3);
      finger('up', 1, 100, 420);
      finger('down', 1, 100, 420);
      finger('move', 1, 100, 460);
      finger('move', 2, 300, 460);
      finger('up', 1, 100, 460);
      finger('up', 2, 300, 460);
      await wait(700);
      expect(phone.inputs).toEqual([]);
    });

    it('stays a scroll when the fingers spread afterwards', async () => {
      await enter(mode);
      finger('down', 1, 150, 400);
      finger('down', 2, 250, 400);
      finger('move', 1, 150, 420);
      finger('move', 2, 250, 420);
      finger('move', 1, 50, 420);
      finger('move', 2, 350, 420);
      finger('up', 1, 50, 420);
      finger('up', 2, 350, 420);
      await wait(700);
      expect(phone.find('screen-zoom-badge')).toBeNull();
      expect(kinds()).toEqual(['scroll']);
    });

    it.each(['zoomed', 'fill', 'original'])(
      'only moves the picture when it does not fit (%s), but still right-clicks',
      async (how) => {
        await enter(mode, how === 'zoomed' ? 'fit' : how);
        if (how === 'zoomed') await zoomIn();
        const before = picture();
        await slide(-40, 0);
        expect(phone.inputs).toEqual([]);
        expect(picture()[0]).toBeCloseTo(before[0] - 40, 3);
        const moved = picture();
        await tapBoth();
        expect(picture()).toEqual(moved);
        expect(phone.inputs).toEqual([
          {
            kind: 'rightClick',
            ...(mode === 'trackpad' ? near(0.5, 0.5) : near((150 - moved[0]) / moved[2], 0.5)),
          },
        ]);
      }
    );

    it('does nothing for a slow, a wobbly, a three-finger or an interrupted tap', async () => {
      await enter(mode);
      await tapBoth({ hold: 400 });
      await tapBoth({ hold: 80, lag: 400 });

      finger('down', 1, 150, 400);
      finger('down', 2, 250, 400);
      finger('move', 2, 250, 412);
      finger('move', 2, 250, 400);
      finger('up', 1, 150, 400);
      finger('up', 2, 250, 400);
      await wait(700);

      finger('down', 1, 150, 400);
      finger('down', 2, 250, 400);
      finger('down', 3, 350, 400);
      for (const id of [1, 2, 3] as const) finger('up', id, 50 + id * 100, 400);
      await wait(700);

      finger('down', 1, 150, 400);
      finger('down', 2, 250, 400);
      finger('cancel', 1, 150, 400);
      finger('up', 2, 250, 400);
      await wait(700);
      expect(phone.inputs).toEqual([]);
    });

    it('ignores the finger left behind, whatever it does', async () => {
      await enter(mode);
      finger('down', 1, 150, 400);
      finger('down', 2, 250, 400);
      finger('up', 1, 150, 400);
      finger('move', 2, 250, 440);
      finger('move', 2, 300, 440);
      await wait(700);
      finger('up', 2, 300, 440);
      await wait(700);
      expect(phone.inputs).toEqual([]);
    });

    it('never clicks or drags when the second finger lands late', async () => {
      await enter(mode);
      finger('down', 1, 150, 400);
      await wait(200);
      finger('down', 2, 250, 400);
      finger('move', 1, 150, 430);
      finger('move', 2, 250, 430);
      await wait(600);
      finger('up', 2, 250, 430);
      finger('move', 1, 60, 430);
      finger('up', 1, 60, 430);
      await wait(700);
      expect(kinds()).toEqual(['scroll']);
    });

    it.each(['the app is left', 'the connection drops', 'the session ends'])(
      'drops everything when %s',
      async (how) => {
        await enter(mode);
        let hidden = false;
        vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
        const setHidden = (next: boolean) => {
          hidden = next;
          act(() => {
            document.dispatchEvent(new Event('visibilitychange'));
          });
        };
        const cut = () => {
          if (how === 'the app is left') setHidden(true);
          else if (how === 'the connection drops') phone.link({ state: 'connecting' });
          else phone.event({ kind: 'stopped', sessionId: 's1', reason: 'idle' });
        };
        const back = async () => {
          if (how === 'the app is left') setHidden(false);
          else if (how === 'the connection drops') phone.link({ state: 'online' });
          await wait(100);
          phone.inputs.length = 0;
        };
        finger('down', 1, 150, 400);
        finger('down', 2, 250, 400);
        cut();
        await back();
        // 一根还按着，另一根抬起又落下：仍是没做完的旧手势
        finger('up', 2, 250, 400);
        finger('down', 2, 250, 400);
        await wait(30);
        finger('up', 2, 250, 400);
        finger('up', 1, 150, 400);
        await wait(700);
        expect(phone.inputs).toEqual([]);

        await tapBoth();
        expect(kinds()).toEqual(['rightClick']);
      }
    );
  });

  it.each(['touch', 'pointer'] as const)(
    'uses the last touched spot when the fingers are on the black border in %s mode',
    async (mode) => {
      await enter(mode);
      await tapBoth({ y: 100 });
      expect(phone.inputs).toEqual([]);
      await slide(0, 50, 100);
      expect(phone.inputs[0]).toMatchObject({ kind: 'scroll', ...near(0.5, 0.5) });
      finger('down', 1, 100, 467.5);
      finger('up', 1, 100, 467.5);
      await wait(600);
      phone.inputs.length = 0;
      await slide(0, 50, 100);
      expect(total()).toEqual([0, 80]);
      expect(phone.inputs[0]).toMatchObject(near(0.25, 0.8));
    }
  );

  it('right-clicks at the trackpad cursor even with the fingers on the black border', async () => {
    await enter('trackpad');
    await tapBoth({ y: 100 });
    expect(phone.inputs).toEqual([{ kind: 'rightClick', ...near(0.5, 0.5) }]);
  });

  it.each(MODES)(
    'keeps gliding after a flick, and a touch only stops it in %s mode',
    async (mode) => {
      await enter(mode);
      finger('down', 1, 150, 330);
      finger('down', 2, 250, 330);
      for (let i = 1; i <= 5; i += 1) {
        await wait(16);
        finger('move', 1, 150, 330 + i * 20);
        finger('move', 2, 250, 330 + i * 20);
      }
      finger('up', 1, 150, 430);
      finger('up', 2, 250, 430);
      await wait(120);
      expect(total()[1]).toBeGreaterThan(160);
      phone.inputs.length = 0;
      finger('down', 1, 200, 400);
      await wait(30);
      finger('up', 1, 200, 400);
      await wait(700);
      expect(phone.inputs).toEqual([]);
    }
  );

  it.each(MODES)('does not zoom on a fast sideways slide in %s mode', async (mode) => {
    await enter(mode);
    // 两根手指横着排、横着滑：浏览器先报第一根，此刻间距已经变了 30px
    finger('down', 1, 150, 400);
    finger('down', 2, 250, 400);
    finger('move', 1, 120, 400);
    finger('move', 2, 220, 400);
    finger('move', 1, 90, 400);
    finger('move', 2, 190, 400);
    expect(phone.find('screen-zoom-badge')).toBeNull();
    await wait(200);
    expect(total()).toEqual([-96, 0]);
  });

  it('zooms with one finger resting', async () => {
    await enter('touch');
    finger('down', 1, 150, 400);
    finger('down', 2, 250, 400);
    finger('move', 2, 300, 400);
    finger('move', 2, 350, 400);
    expect(phone.get('screen-zoom-badge').textContent).toBe('2.0×');
    finger('up', 2, 350, 400);
    finger('up', 1, 150, 400);
    await wait(700);
    expect(phone.inputs).toEqual([]);
  });

  it.each(MODES)(
    'pinches down to 0.5× centered and double-tap resets to 1:1 in %s mode',
    async (mode) => {
      await enter(mode);
      finger('down', 1, 150, 400);
      finger('down', 2, 250, 400);
      finger('move', 1, 175, 400);
      finger('move', 2, 225, 400);
      expect(picture()).toEqual([100, 343.75, 200, 112.5]);
      expect(phone.get('screen-zoom-badge').textContent).toBe('0.5×');
      finger('up', 1, 175, 400);
      finger('up', 2, 225, 400);
      await wait(600);

      phone.inputs.length = 0;
      finger('down', 1, 200, 400);
      await wait(40);
      finger('up', 1, 200, 400);
      await wait(40);
      finger('down', 1, 200, 400);
      await wait(40);
      finger('up', 1, 200, 400);
      await wait(50);

      expect(picture()).toEqual([0, 287.5, 400, 225]);
      expect(phone.find('screen-zoom-badge')).toBeNull();
      expect(phone.inputs.some((input) => input.kind === 'doubleTap')).toBe(false);
    }
  );

  it('leaves a plain wheel as scroll and does not zoom', async () => {
    await enter('touch');
    const before = picture();
    act(() => {
      phone.get('screen-stage').dispatchEvent(
        new WheelEvent('wheel', {
          clientX: 200,
          clientY: 400,
          deltaY: -100,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    await wait(100);
    expect(picture()).toEqual(before);
    expect(phone.find('screen-zoom-badge')).toBeNull();
    expect(phone.inputs).toHaveLength(1);
    expect(phone.inputs[0]).toMatchObject({ kind: 'scroll', ...near(0.5, 0.5), dy: 100 });
    expect((phone.inputs[0] as { dx: number }).dx).toBeCloseTo(0);
  });

  it('fades the zoom badge after zooming stops', async () => {
    await enter('touch');
    await zoomIn();
    expect(phone.find('screen-zoom-badge')).not.toBeNull();
    await wait(3_000);
    expect(phone.find('screen-zoom-badge')).toBeNull();
  });
});
