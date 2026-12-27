// @vitest-environment jsdom

import { translate } from '@shared/i18n';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => translate('zh', key), locale: 'zh' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, openComputer, skipTouchGuides } from './screenLive.testUtils';

const MODES = ['touch', 'trackpad', 'pointer'] as const;
type Mode = (typeof MODES)[number];

let phone: ReturnType<typeof createScreenHarness>;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(0, 0, 400, 800)
  );
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(400);
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(800);
  skipTouchGuides();
  openComputer('mac-a');
  phone = createScreenHarness();
});
afterEach(() => {
  phone.leave();
  openComputer(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const store = (name: string, value: string) =>
  localStorage.setItem(`enso-remote-screen-${name}:mac-a`, value);
const picture = (sessionId = 's1') =>
  phone.frame({
    sessionId,
    seq: 1,
    sourceId: 'display:1',
    mimeType: 'image/jpeg',
    data: 'AAAA',
    width: 1600,
    height: 900,
    ts: 1,
  });
async function enter(mode: Mode = 'touch', sessionId?: string) {
  store('trackpad', String(mode === 'trackpad'));
  store('touch-scroll', String(mode === 'touch'));
  await phone.enter();
  picture(sessionId);
}
const strip = () => phone.find('screen-scroll-ball');
const toggle = () => phone.find('screen-scroll-strip-toggle');
const isOn = () => toggle()?.getAttribute('aria-checked');
const flip = async () => {
  await phone.click('screen-touch-toggle');
  await phone.click('screen-scroll-strip-toggle');
};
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
        cancelable: true,
      })
    );
  });
const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

describe('scroll strip switch', () => {
  it.each(MODES)('is on for someone who never touched it, in %s mode', async (mode) => {
    await enter(mode);
    expect(strip()).not.toBeNull();
    await phone.click('screen-touch-toggle');
    expect(isOn()).toBe('true');
    expect(localStorage.getItem('enso-remote-screen-scroll-strip:mac-a')).toBeNull();
  });

  it('hides and brings back the strip at once, on the same connection', async () => {
    await enter();
    await flip();
    expect(isOn()).toBe('false');
    expect(strip()).toBeNull();
    await phone.click('screen-scroll-strip-toggle');
    expect(isOn()).toBe('true');
    expect(strip()).not.toBeNull();
    expect(phone.api.start).toHaveBeenCalledTimes(1);
    expect(phone.inputs).toEqual([]);
  });

  it.each(MODES)('stays off in %s mode after coming back, for this computer only', async (mode) => {
    await enter();
    await flip();
    await enter(mode, 's2');
    expect(strip()).toBeNull();
    phone.link({ state: 'connecting' });
    phone.link({ state: 'online' });
    await phone.settle();
    expect(strip()).toBeNull();
    openComputer('mac-b');
    await phone.enter();
    expect(strip()).not.toBeNull();
  });

  it.each(MODES)('still scrolls with two fingers in %s mode when it is off', async (mode) => {
    store('scroll-strip', 'false');
    await enter(mode);
    finger('down', 1, 150, 400);
    finger('down', 2, 250, 400);
    for (let y = 410; y <= 480; y += 10) {
      await wait(16);
      finger('move', 1, 150, y);
      finger('move', 2, 250, y);
    }
    finger('up', 1, 150, 480);
    finger('up', 2, 250, 480);
    await wait(100);
    expect(phone.inputs.some((input) => input.kind === 'scroll' && input.dy > 0)).toBe(true);
  });

  it.each(['trackpad', 'pointer'] as const)(
    'only tells people in %s mode to open the scroll ball while it is there',
    async (mode) => {
      await enter(mode);
      await phone.click('screen-touch-toggle');
      expect(phone.get('screen-touch-guide').textContent).toContain('或点开滚动球拖动滚动');
      await phone.click('screen-scroll-strip-toggle');
      const text = phone.get('screen-touch-guide').textContent;
      expect(text).not.toContain('或点开滚动球拖动滚动');
      expect(text).toContain('没放大时双指一起滑动');
    }
  );

  it('is not offered while the computer is locked and there is no strip anyway', async () => {
    await enter();
    await phone.click('screen-touch-toggle');
    expect(toggle()).not.toBeNull();
    phone.event({ kind: 'screen-lock', sessionId: 's1', locked: true });
    await phone.settle();
    if (!phone.find('screen-touch-guide')) await phone.click('screen-touch-toggle');
    expect(strip()).toBeNull();
    expect(toggle()).toBeNull();
  });

  it('lets the round button rest on the right edge where the strip was', async () => {
    const left = () => Number.parseFloat(phone.get('screen-quick-handle').style.left);
    store('toolbars', 'collapsed');
    store('toolbar-handle', JSON.stringify({ x: 1, y: 0.5 }));
    await enter();
    // 400 宽：让开 44 的滚动条和 8 的空隙
    expect(left()).toBe(304);
    store('scroll-strip', 'false');
    await enter('touch', 's2');
    expect(left()).toBe(344);
  });
});
