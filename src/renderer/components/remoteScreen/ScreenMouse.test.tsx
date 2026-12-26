// @vitest-environment jsdom

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key, locale: 'en' }) }));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, openComputer, skipTouchGuides } from './screenLive.testUtils';

type Mode = 'touch' | 'pointer' | 'trackpad';
type At = readonly [number, number];
const MODES: Mode[] = ['pointer', 'touch', 'trackpad'];

/** 浏览器窗口 1600×900，电脑画面同样大：窗口里的 (x, y) 就是画面的 (x / 1600, y / 900) */
const spot = ([x, y]: At) => ({ fx: expect.closeTo(x / 1600, 5), fy: expect.closeTo(y / 900, 5) });

let page: ReturnType<typeof createScreenHarness>;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  skipTouchGuides();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(0, 0, 1600, 900)
  );
  page = createScreenHarness();
  page.sources.platform = 'win32';
});
afterEach(() => {
  page.leave();
  openComputer(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const pointer = (
  type: 'down' | 'move' | 'up' | 'cancel',
  [x, y]: At,
  init: PointerEventInit = {}
) =>
  act(() => {
    page.get('screen-stage').dispatchEvent(
      new PointerEvent(`pointer${type}`, {
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        buttons: type === 'down' || type === 'move' ? 1 : 0,
        clientX: x,
        clientY: y,
        bubbles: true,
        cancelable: true,
        ...init,
      })
    );
  });
const hover = (at: At) => pointer('move', at, { buttons: 0 });

async function enter(mode: Mode) {
  localStorage.setItem('enso-remote-screen-trackpad', String(mode === 'trackpad'));
  localStorage.setItem('enso-remote-screen-touch-scroll', String(mode === 'touch'));
  await page.enter();
  page.frame({
    sessionId: 's1',
    seq: 1,
    sourceId: 'display:1',
    mimeType: 'image/jpeg',
    data: 'AAAA',
    width: 1600,
    height: 900,
    ts: 1,
  });
  await wait(100);
  page.inputs.length = 0;
}

/** 按住选字：每 20ms 往右 40 像素，停在 (600, 450)，还没松开 */
async function selectText() {
  pointer('down', [400, 450]);
  for (let x = 440; x <= 600; x += 40) {
    await wait(20);
    pointer('move', [x, 450]);
  }
  await wait(20);
}

describe.each(MODES)('a real mouse in %s mode', (mode) => {
  it('presses and moves on the computer while the button is still down', async () => {
    await enter(mode);
    await selectText();
    expect(page.inputs[0]).toEqual({ kind: 'dragStart', ...spot([400, 450]) });
    expect(page.inputs.slice(1)).toEqual(
      [440, 480, 520, 560, 600].map((x) => ({ kind: 'dragMove', ...spot([x, 450]) }))
    );
    pointer('up', [610, 455]);
    expect(page.inputs.at(-1)).toEqual({ kind: 'dragEnd', ...spot([610, 455]) });
    expect(page.inputs.filter((c) => c.kind === 'dragEnd')).toHaveLength(1);
  });

  it('moves the computer cursor when no button is down', async () => {
    await enter(mode);
    hover([400, 450]);
    await wait(20);
    hover([800, 90]);
    await wait(20);
    expect(page.inputs).toEqual([
      { kind: 'move', ...spot([400, 450]) },
      { kind: 'move', ...spot([800, 90]) },
    ]);
  });

  it('still clicks, double-clicks and right-clicks', async () => {
    await enter(mode);
    const click = async () => {
      pointer('down', [400, 450]);
      await wait(60);
      pointer('up', [401, 450]);
      await wait(60);
    };
    await click();
    await click();
    pointer('down', [400, 450], { button: 2, buttons: 2 });
    pointer('up', [400, 450], { button: 2 });
    expect(page.inputs).toEqual([
      { kind: 'tap', ...spot([400, 450]) },
      { kind: 'doubleTap', ...spot([400, 450]) },
      { kind: 'rightClick', ...spot([400, 450]) },
    ]);
  });

  it('selects after a pause instead of right-clicking', async () => {
    await enter(mode);
    pointer('down', [400, 450]);
    await wait(900);
    pointer('move', [420, 450]);
    pointer('up', [420, 450]);
    expect(page.inputs.map((c) => c.kind)).toEqual(['dragStart', 'dragMove', 'dragEnd']);
  });
});

describe('letting go of the computer mouse button', () => {
  const ends = () => page.inputs.filter((c) => c.kind === 'dragEnd');

  it('releases at the edge when the button comes up outside the window', async () => {
    await enter('pointer');
    await selectText();
    pointer('move', [1900, 450]);
    pointer('up', [1900, -50]);
    expect(ends()).toEqual([{ kind: 'dragEnd', ...spot([1600, 0]) }]);
  });

  it('releases when the browser never reported the button coming up', async () => {
    await enter('pointer');
    await selectText();
    hover([700, 450]);
    expect(ends()).toHaveLength(1);
  });

  it.each([
    ['the browser cancels the gesture', () => pointer('cancel', [600, 450])],
    [
      'the page goes to the background',
      () => {
        vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        act(() => void document.dispatchEvent(new Event('visibilitychange')));
      },
    ],
    ['the window shrinks to the corner', () => page.minimize()],
  ])('releases where it last was when %s', async (_name, interrupt) => {
    await enter('pointer');
    await selectText();
    await interrupt();
    await wait(0);
    expect(ends()).toEqual([{ kind: 'dragEnd', ...spot([600, 450]) }]);
    const sent = page.inputs.length;
    await wait(5_000);
    expect(page.inputs).toHaveLength(sent);
  });

  it('releases before switching how touches work', async () => {
    await enter('pointer');
    await selectText();
    await page.click('screen-touch-toggle');
    await page.click('screen-touch-mode-trackpad');
    expect(ends()).toHaveLength(1);
  });

  it('keeps telling the computer the button is still held while the mouse rests', async () => {
    await enter('pointer');
    await selectText();
    page.inputs.length = 0;
    await wait(3_000);
    expect(page.inputs.length).toBeGreaterThanOrEqual(2);
    expect(new Set(page.inputs.map((c) => c.kind))).toEqual(new Set(['dragMove']));
  });
});

it('does not pile up moves when the computer stops answering, and still releases', async () => {
  await enter('pointer');
  page.api.input.mockImplementation((_sid, command) => {
    page.inputs.push(command);
    return new Promise(() => {});
  });
  pointer('down', [100, 450]);
  for (let i = 1; i <= 400; i += 1) {
    pointer('move', [100 + i * 3, 450]);
    await wait(16);
  }
  expect(page.inputs.length).toBeLessThan(40);
  pointer('up', [1400, 450]);
  expect(page.inputs.at(-1)).toEqual({ kind: 'dragEnd', ...spot([1400, 450]) });
});
