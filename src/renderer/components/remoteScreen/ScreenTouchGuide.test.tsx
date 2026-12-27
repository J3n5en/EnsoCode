// @vitest-environment jsdom

import { translate } from '@shared/i18n';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => translate('zh', key), locale: 'zh' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, openComputer, skipTouchGuides } from './screenLive.testUtils';

type Mode = 'touch' | 'pointer' | 'trackpad';
type At = readonly [number, number];

/** 画面 1600×900 放进 400×800 的手机：上下各有 287.5 的黑边 */
const MIDDLE: At = [200, 400];
const BORDER: At = [200, 100];
/** 画面里 (0.25, 0.8) 处 */
const SPOT: At = [100, 467.5];
const AT_SPOT = { fx: expect.closeTo(0.25, 5), fy: expect.closeTo(0.8, 5) };
const AT_CENTER = { fx: 0.5, fy: 0.5 };

let phone: ReturnType<typeof createScreenHarness>;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(0, 0, 400, 800)
  );
  phone = createScreenHarness();
});
afterEach(() => {
  phone.leave();
  openComputer(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const finger = (type: 'down' | 'move' | 'up' | 'cancel', [x, y]: At, on = 'screen-stage', id = 1) =>
  act(() => {
    phone.get(on).dispatchEvent(
      new PointerEvent(`pointer${type}`, {
        pointerId: id,
        pointerType: 'touch',
        isPrimary: id === 1,
        clientX: x,
        clientY: y,
        bubbles: true,
        cancelable: true,
      })
    );
  });
const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
async function tap(at: At, on?: string) {
  finger('down', at, on);
  await wait(30);
  finger('up', at, on);
  act(() => {
    phone
      .get(on ?? 'screen-stage')
      .dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true, cancelable: true }));
  });
  await wait(600);
}
/** 每 16ms 一步，松手前停一下，不带惯性 */
async function slide([x, y]: At, dx: number, dy: number, on?: string) {
  finger('down', [x, y], on);
  for (let i = 1; i <= 5; i += 1) {
    await wait(16);
    finger('move', [x + (dx * i) / 5, y + (dy * i) / 5], on);
  }
  await wait(200);
  finger('up', [x + dx, y + dy], on);
  await wait(600);
}
const picture = (sessionId = 's1', sourceId = 'display:1') =>
  phone.frame({
    sessionId,
    seq: 1,
    sourceId,
    mimeType: 'image/jpeg',
    data: 'AAAA',
    width: 1600,
    height: 900,
    ts: 1,
  });
function storeMode(mode: Mode) {
  localStorage.setItem('enso-remote-screen-trackpad', String(mode === 'trackpad'));
  localStorage.setItem('enso-remote-screen-touch-scroll', String(mode === 'touch'));
}
async function enter(mode: Mode) {
  skipTouchGuides();
  storeMode(mode);
  await phone.enter();
  picture();
}
const kinds = () => phone.inputs.map((input) => input.kind);
const scrolled = () =>
  phone.inputs.reduce((sum, input) => sum + (input.kind === 'scroll' ? input.dy : 0), 0);
const guide = () => phone.find('screen-touch-guide');

describe('touch controls guide', () => {
  it('opens by itself once the picture is there, for a mode not seen before', async () => {
    storeMode('touch');
    await phone.enter();
    expect(guide()).toBeNull();
    picture();
    expect(guide()?.dataset.mode).toBe('touch');
    expect(guide()?.textContent).toContain('双指轻点，或按住约半秒，出现提示后松手');
    await tap(MIDDLE, 'screen-touch-guide-done');
    expect(guide()).toBeNull();
    expect(phone.inputs).toEqual([]);

    await phone.enter();
    picture('s2');
    expect(guide()).toBeNull();
  });

  it('closes on a touch outside without that touch reaching the computer', async () => {
    storeMode('pointer');
    await phone.enter();
    picture();
    await slide(MIDDLE, 0, 80);
    expect(guide()).toBeNull();
    expect(phone.inputs).toEqual([]);
    await tap(MIDDLE);
    expect(kinds()).toEqual(['tap']);
  });

  it('does not click with a finger that was down when it opened', async () => {
    storeMode('touch');
    await phone.enter();
    finger('down', MIDDLE);
    picture();
    expect(guide()).not.toBeNull();
    finger('up', MIDDLE);
    await wait(1000);
    expect(phone.inputs).toEqual([]);
  });

  it('explains the mode chosen in the panel, and never shows that one again', async () => {
    storeMode('touch');
    await phone.enter();
    picture();
    await phone.click('screen-touch-mode-trackpad');
    expect(guide()?.dataset.mode).toBe('trackpad');
    expect(guide()?.textContent).toContain('在任意位置轻点，点的是光标处');
    expect(guide()?.textContent).not.toContain('出现提示后松手');
    expect(phone.find('screen-virtual-cursor')).not.toBeNull();
    await phone.click('screen-touch-guide-done');

    await phone.enter();
    picture('s2');
    expect(phone.find('screen-virtual-cursor')).not.toBeNull();
    expect(guide()).toBeNull();
    await phone.click('screen-touch-toggle');
    await phone.click('screen-touch-mode-pointer');
    expect(guide()?.textContent).toContain('不用松手就会弹出');
  });

  it('is seen once for the whole phone, not per computer', async () => {
    openComputer('mac-a');
    storeMode('touch');
    await phone.enter();
    picture();
    await phone.click('screen-touch-guide-done');
    openComputer('mac-b');
    await phone.enter();
    picture('s2');
    expect(guide()).toBeNull();
  });

  it('does not come back on every reconnect when the phone storage is full', async () => {
    storeMode('pointer');
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    await phone.enter();
    picture();
    await phone.click('screen-touch-guide-done');
    await phone.enter();
    picture('s2');
    expect(guide()).toBeNull();
    setItem.mockRestore();
  });

  it('waits for another open panel instead of replacing it', async () => {
    storeMode('touch');
    await phone.enter();
    await phone.click('screen-quality-toggle');
    picture();
    expect(guide()).toBeNull();
    await phone.click('screen-quality-toggle');
    expect(guide()).not.toBeNull();
  });

  it('has a Chinese line for every row in every mode', async () => {
    await enter('touch');
    await phone.click('screen-touch-toggle');
    for (const [mode, rows] of [
      ['touch', 6],
      ['trackpad', 7],
      ['pointer', 6],
    ] as const) {
      await phone.click(`screen-touch-mode-${mode}`);
      expect(guide()?.querySelectorAll('li')).toHaveLength(rows);
      expect(guide()?.textContent).not.toMatch(/[a-z]{2}/i);
    }
  });
});

describe('holding a finger in touch scroll mode', () => {
  const badge = () => phone.find('screen-longpress-drag-badge')?.textContent;

  it('says what comes next, and forgives a wobble of up to 20px after the hint', async () => {
    await enter('touch');
    finger('down', MIDDLE);
    await wait(100);
    finger('move', [208, 400]);
    await wait(400);
    expect(badge()).toBe('松手是右键，滑动是拖选');
    // 从出提示的位置（208）算起 19px
    finger('move', [227, 400]);
    expect(badge()).toBeDefined();
    finger('up', [227, 400]);
    expect(phone.inputs).toEqual([{ kind: 'rightClick', ...AT_CENTER }]);
  });

  it('drags from where the finger landed once it slides 20px past the hint', async () => {
    await enter('touch');
    finger('down', MIDDLE);
    await wait(100);
    finger('move', [192, 400]);
    await wait(400);
    finger('move', [212, 400]);
    expect(badge()).toBeUndefined();
    // 手指还按着，电脑就已经按下并跟着走
    expect(phone.inputs[0]).toEqual({ kind: 'dragStart', ...AT_CENTER });
    finger('move', [240, 400]);
    await wait(16);
    expect(phone.inputs.at(-1)).toEqual({
      kind: 'dragMove',
      fx: expect.closeTo(0.6, 5),
      fy: 0.5,
    });
    finger('up', [240, 400]);
    expect(phone.inputs.at(-1)).toMatchObject({ kind: 'dragEnd', fx: expect.closeTo(0.6, 5) });
  });
});

describe('scroll strip', () => {
  const STRIP = 'screen-scroll-strip';
  const expand = () => tap([0, 0], 'screen-scroll-ball');
  const flick = async (dy = 100, dx = 0) => {
    phone.inputs.length = 0;
    if (!phone.find(STRIP)) await expand();
    finger('down', [390, 300], STRIP);
    await wait(16);
    finger('move', [390 + dx * 0.2, 300 + dy * 0.2], STRIP);
    await wait(16);
    finger('move', [390 + dx, 300 + dy], STRIP);
    finger('up', [390 + dx, 300 + dy], STRIP);
    await wait(500);
  };

  it.each([100, -100, 7])('sends all of a fast %ipx flick', async (dy) => {
    await enter('touch');
    await flick(dy);
    expect(scrolled()).toBe(dy * 3);
    expect(new Set(kinds())).toEqual(new Set(['scroll']));
  });

  it('sends a sideways flick as horizontal scroll only', async () => {
    await enter('touch');
    await flick(0, 100);
    const sum = phone.inputs.reduce(
      (acc, input) =>
        input.kind === 'scroll' ? { dx: acc.dx + input.dx, dy: acc.dy + input.dy } : acc,
      { dx: 0, dy: 0 }
    );
    expect(sum).toEqual({ dx: 300, dy: 0 });
    expect(new Set(kinds())).toEqual(new Set(['scroll']));
  });

  it('ignores a tap that wobbles and a flick the system took over', async () => {
    await enter('touch');
    await flick(2);
    expect(phone.inputs).toEqual([]);
    await expand();
    finger('down', [390, 300], STRIP);
    finger('move', [390, 320], STRIP);
    phone.inputs.length = 0;
    finger('move', [390, 420], STRIP);
    finger('cancel', [390, 420], STRIP);
    await wait(500);
    expect(phone.inputs).toEqual([]);
  });

  it.each(['touch', 'pointer'] as const)(
    'scrolls where the picture was last touched in %s mode, else its middle',
    async (mode) => {
      await enter(mode);
      await flick();
      expect(phone.inputs[0]).toMatchObject(AT_CENTER);

      await tap(SPOT);
      await flick();
      expect(phone.inputs[0]).toMatchObject(AT_SPOT);

      // 滑动：触屏滚动落在起点；拖拽落在放下的地方
      await slide([300, 400], 0, 45);
      await flick();
      expect(phone.inputs[0]).toMatchObject({
        fx: expect.closeTo(0.75, 5),
        fy: expect.closeTo(mode === 'touch' ? 0.5 : 0.7, 5),
      });
    }
  );

  it('goes back to the middle for another screen', async () => {
    await enter('pointer');
    await tap(SPOT);
    await phone.click('screen-source-orb');
    await phone.click('app-library-display-display:2');
    if (phone.find('screen-source-picker')) await phone.click('screen-source-orb');
    await flick();
    expect(phone.inputs[0]).toMatchObject(AT_CENTER);
  });

  it('scrolls at the cursor in trackpad mode', async () => {
    await enter('trackpad');
    await slide(MIDDLE, 40, 0);
    const moved = phone.inputs.findLast((input) => input.kind === 'move');
    await flick();
    expect(phone.inputs[0]).toMatchObject({ fx: (moved as { fx: number }).fx, fy: 0.5 });
  });
});

describe('black border', () => {
  it('scrolls by sliding one finger in touch scroll mode', async () => {
    await enter('touch');
    await slide(BORDER, 0, 50);
    expect(new Set(kinds())).toEqual(new Set(['scroll']));
    expect(scrolled()).toBe(80);
    expect(phone.inputs[0]).toMatchObject(AT_CENTER);
    await tap(SPOT);
    phone.inputs.length = 0;
    await slide(BORDER, 0, -50);
    expect(scrolled()).toBe(-80);
    expect(phone.inputs[0]).toMatchObject(AT_SPOT);
  });

  it('does nothing for a tap, a long press or a slide under 10px', async () => {
    await enter('touch');
    await tap(BORDER);
    await tap(BORDER);
    await slide(BORDER, 0, 9);
    finger('down', BORDER);
    await wait(700);
    expect(phone.find('screen-longpress-drag-badge')).toBeNull();
    finger('up', BORDER);
    await wait(600);
    expect(phone.inputs).toEqual([]);
    await slide(BORDER, 0, 10);
    expect(scrolled()).toBe(16);
  });

  it('does not make the next tap on the picture a double click', async () => {
    await enter('touch');
    finger('down', [200, 285]);
    finger('up', [200, 285]);
    await wait(50);
    finger('down', [200, 290]);
    finger('up', [200, 290]);
    expect(kinds()).toEqual(['tap']);
  });

  it('still sends nothing in drag mode', async () => {
    await enter('pointer');
    await slide(BORDER, 0, 50);
    await tap(BORDER);
    expect(phone.inputs).toEqual([]);
  });

  it('stays usable on the border left by a picture enlarged past one edge', async () => {
    await enter('touch');
    finger('down', [150, 400]);
    finger('down', [250, 400], 'screen-stage', 2);
    finger('move', [100, 400]);
    finger('move', [300, 400], 'screen-stage', 2);
    finger('up', [100, 400]);
    finger('up', [300, 400], 'screen-stage', 2);
    expect(phone.get('screen-zoom-badge').textContent).toBe('2.0×');
    phone.inputs.length = 0;
    await slide(BORDER, 0, 50);
    expect(scrolled()).toBe(80);
  });
});

describe('gestures cut off half way', () => {
  it.each([
    ['the connection drops', () => phone.link({ state: 'connecting' })],
    [
      'the session ends',
      () => phone.event({ kind: 'stopped', sessionId: 's1', reason: 'host-disconnected' }),
    ],
    [
      'the app goes to the background',
      () => {
        vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        act(() => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
      },
    ],
  ])('sends nothing more when %s', async (_name, cut) => {
    await enter('touch');
    const drag = async (at: At, on?: string) => {
      finger('down', at, on);
      await wait(16);
      finger('move', [at[0], at[1] + 40], on);
    };
    await drag(BORDER);
    phone.inputs.length = 0;
    finger('move', [200, 160]);
    cut();
    finger('move', [200, 200]);
    if (phone.find('screen-stage')) finger('up', [200, 200]);
    await wait(100);
    expect(phone.inputs).toEqual([]);
  });

  it('forgets a held finger and an unfinished strip drag when the connection drops', async () => {
    await enter('touch');
    finger('down', MIDDLE);
    await wait(500);
    phone.link({ state: 'connecting' });
    expect(phone.find('screen-longpress-drag-badge')).toBeNull();
    phone.link({ state: 'online' });
    finger('up', MIDDLE);
    await tap([0, 0], 'screen-scroll-ball');
    finger('down', [390, 300], 'screen-scroll-strip');
    finger('move', [390, 330], 'screen-scroll-strip');
    phone.inputs.length = 0;
    phone.link({ state: 'connecting' });
    phone.link({ state: 'online' });
    finger('move', [390, 400], 'screen-scroll-strip');
    finger('up', [390, 400], 'screen-scroll-strip');
    await wait(500);
    expect(phone.inputs).toEqual([]);
  });
});
