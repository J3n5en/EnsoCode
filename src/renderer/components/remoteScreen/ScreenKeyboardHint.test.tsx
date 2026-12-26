// @vitest-environment jsdom

import type { RemoteScreenTappedInput } from '@shared/computer/remoteScreen';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, skipTouchGuides } from './screenLive.testUtils';

const MODES = ['touch', 'pointer', 'trackpad'] as const;
type Mode = (typeof MODES)[number];

/** 画面 1600×900 放进 400×800 的手机：y 在 287.5 到 512.5 之间是画面 */
describe('open keyboard hint', () => {
  let phone: ReturnType<typeof createScreenHarness>;
  let tappedInput: ReturnType<typeof vi.fn<(sid: string) => Promise<RemoteScreenTappedInput>>>;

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
    tappedInput = vi.fn(async () => ({ editable: true }));
    Object.assign(phone.api, { tappedInput });
  });
  afterEach(() => {
    phone.leave();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function enter(mode: Mode = 'touch') {
    localStorage.setItem('enso-remote-screen-trackpad', String(mode === 'trackpad'));
    localStorage.setItem('enso-remote-screen-touch-scroll', String(mode === 'touch'));
    localStorage.setItem('enso-remote-screen-scale-mode', 'fit');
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
  const finger = (type: 'down' | 'move' | 'up', x: number, y: number, id = 1) =>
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
  async function tap(x = 150, y = 400) {
    finger('down', x, y);
    await wait(60);
    finger('up', x, y);
  }
  const hint = () => phone.find('screen-keyboard-hint');

  describe.each(MODES)('%s mode', (mode) => {
    it('offers the keyboard after a tap lands in an input box', async () => {
      await enter(mode);
      expect(hint()).toBeNull();
      await tap();
      expect(phone.inputs.map((input) => input.kind)).toEqual(['tap']);
      await wait(400);
      expect(hint()?.textContent).toBe('Open keyboard');
      expect(tappedInput).toHaveBeenCalledWith('s1');
    });

    it('goes away when the finger starts dragging or scrolling', async () => {
      await enter(mode);
      await tap();
      await wait(400);
      expect(hint()).not.toBeNull();
      finger('down', 150, 400);
      for (const y of [410, 430, 460]) {
        await wait(40);
        finger('move', 150, y);
      }
      await wait(60);
      expect(hint()).toBeNull();
      finger('up', 150, 460);
      await wait(1_500);
      expect(hint()).toBeNull();
    });
  });

  it('goes away when two fingers start zooming the picture', async () => {
    await enter();
    await tap();
    await wait(400);
    expect(hint()).not.toBeNull();
    finger('down', 150, 400);
    finger('down', 250, 400, 2);
    finger('move', 100, 400);
    finger('move', 300, 400, 2);
    expect(hint()).toBeNull();
  });

  it('survives the picture gliding after the cursor when tapped right after a move', async () => {
    await enter('trackpad');
    finger('down', 150, 400);
    finger('down', 250, 400, 2);
    finger('move', 50, 400);
    finger('move', 350, 400, 2);
    finger('up', 50, 400);
    finger('up', 350, 400, 2);
    await wait(600);
    finger('down', 100, 300);
    for (let x = 120; x <= 380; x += 40) {
      await wait(16);
      finger('move', x, 300);
    }
    finger('up', 380, 300);
    phone.inputs.length = 0;
    await tap(150, 600);
    expect(phone.inputs.map((input) => input.kind)).toEqual(['tap']);
    await wait(700);
    expect(hint()).not.toBeNull();
  });

  it('opens the existing keyboard inside the tap itself, then hides', async () => {
    await enter();
    await tap();
    await wait(400);
    act(() => hint()?.click());
    expect(document.activeElement).toBe(phone.get('screen-live-input'));
    expect(hint()).toBeNull();
    phone.inputs.length = 0;
    tappedInput.mockClear();
    await tap();
    await wait(1_500);
    expect(phone.inputs.map((input) => input.kind)).toEqual(['tap']);
    expect(hint()).toBeNull();
    expect(tappedInput).not.toHaveBeenCalled();
  });

  it('never asks before the first tap, nor after a right click', async () => {
    await enter();
    await wait(5_000);
    finger('down', 150, 400);
    await wait(900);
    finger('up', 150, 400);
    await wait(1_500);
    expect(phone.inputs.map((input) => input.kind)).toEqual(['rightClick']);
    expect(tappedInput).not.toHaveBeenCalled();
    expect(hint()).toBeNull();
  });

  it('sends the tap first and does not hold back the next one', async () => {
    tappedInput.mockImplementation(() => new Promise(() => {}));
    await enter();
    await tap();
    expect(phone.inputs).toHaveLength(1);
    expect(tappedInput).not.toHaveBeenCalled();
    await wait(400);
    await tap(200, 420);
    expect(phone.inputs).toHaveLength(2);
    await wait(5_000);
    expect(hint()).toBeNull();
  });

  it('asks a second time for boxes that take focus late, then stops', async () => {
    tappedInput.mockResolvedValueOnce({ editable: false });
    await enter();
    await tap();
    await wait(1_000);
    expect(hint()).not.toBeNull();

    tappedInput.mockReset();
    tappedInput.mockResolvedValue({ editable: false });
    await wait(6_000);
    tappedInput.mockClear();
    await tap();
    await wait(10_000);
    expect(hint()).toBeNull();
    expect(tappedInput).toHaveBeenCalledTimes(2);
  });

  it('keeps the same hint on screen while the same box is tapped again', async () => {
    await enter();
    await tap();
    await wait(400);
    const first = hint();
    for (let i = 0; i < 3; i += 1) {
      await tap();
      expect(hint()).toBe(first);
      await wait(200);
      expect(hint()).toBe(first);
      await wait(1_400);
      expect(hint()).toBe(first);
    }
  });

  it('disappears after a few seconds, and can come back on the next tap', async () => {
    await enter();
    await tap();
    await wait(400);
    expect(hint()).not.toBeNull();
    await wait(6_000);
    expect(hint()).toBeNull();
    const asked = tappedInput.mock.calls.length;
    await wait(10_000);
    expect(tappedInput).toHaveBeenCalledTimes(asked);
    await tap();
    await wait(400);
    expect(hint()).not.toBeNull();
  });

  it('disappears when focus leaves the box', async () => {
    await enter();
    await tap();
    await wait(400);
    tappedInput.mockResolvedValue({ editable: false });
    await wait(2_000);
    expect(hint()).toBeNull();
    await tap();
    await wait(1_500);
    expect(hint()).toBeNull();
  });

  it.each([
    ['is refused', async () => ({ ok: false as const, error: 'refused' })],
    ['never got through', async () => Promise.reject(new Error('offline'))],
    ['gets no reply', () => new Promise<never>(() => {})],
  ])('does not linger when the next tap %s', async (_name, input) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await enter();
    await tap();
    await wait(400);
    expect(hint()).not.toBeNull();
    phone.api.input.mockImplementation(input as never);
    await tap();
    await wait(6_000);
    expect(hint()).toBeNull();
  });

  it('goes away when the computer locks, and neither asks nor returns by itself', async () => {
    const lock = (locked: boolean) => phone.event({ kind: 'screen-lock', sessionId: 's1', locked });
    await enter();
    await tap();
    await wait(400);
    expect(hint()).not.toBeNull();
    lock(true);
    expect(hint()).toBeNull();
    tappedInput.mockClear();
    await tap();
    await wait(2_000);
    lock(false);
    await wait(2_000);
    expect(hint()).toBeNull();
    expect(tappedInput).not.toHaveBeenCalled();
    await tap();
    await wait(700);
    expect(hint()).not.toBeNull();
  });

  it('drops an answer that arrives after the computer locked', async () => {
    let answer: (value: RemoteScreenTappedInput) => void = () => {};
    tappedInput.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await enter();
    await tap();
    await wait(200);
    expect(tappedInput).toHaveBeenCalledTimes(1);
    phone.event({ kind: 'screen-lock', sessionId: 's1', locked: true });
    answer({ editable: true });
    await wait(100);
    phone.event({ kind: 'screen-lock', sessionId: 's1', locked: false });
    await wait(2_000);
    expect(hint()).toBeNull();
  });

  it('stays away while a panel is open or the computer is locked', async () => {
    await enter();
    await tap();
    await wait(400);
    await phone.click('screen-touch-toggle');
    expect(hint()).toBeNull();
    await phone.click('screen-touch-toggle');
    phone.event({ kind: 'screen-lock', sessionId: 's1', locked: true });
    await tap();
    await wait(1_500);
    expect(hint()).toBeNull();
  });

  it('works with a computer that cannot answer', async () => {
    Object.assign(phone.api, { tappedInput: undefined });
    await enter();
    await tap();
    await wait(1_500);
    expect(phone.inputs).toHaveLength(1);
    expect(hint()).toBeNull();
  });

  it('stops asking an older computer after it says it has no such feature', async () => {
    tappedInput.mockRejectedValue(
      new Error("No handler registered for 'remote-screen:tapped-input'")
    );
    await enter();
    await tap();
    await wait(1_500);
    await tap();
    await wait(1_500);
    expect(phone.inputs).toHaveLength(2);
    expect(hint()).toBeNull();
    expect(tappedInput).toHaveBeenCalledTimes(1);
  });

  it('sits at the bottom, and moves above the finger when the box is down there', async () => {
    localStorage.setItem('enso-remote-screen-toolbars', 'collapsed');
    await enter();
    await tap(150, 400);
    await wait(400);
    expect(phone.get('screen-keyboard-hint-place').style.bottom).toBe('8px');

    await wait(6_000);
    localStorage.setItem('enso-remote-screen-scale-mode', 'fill');
    await enterFill();
    await tap(150, 780);
    await wait(400);
    // 落点在离底边 20 的地方，提示要在它上方，不能压住刚点的输入框
    expect(Number.parseFloat(phone.get('screen-keyboard-hint-place').style.bottom)).toBeGreaterThan(
      20
    );
  });

  async function enterFill() {
    await phone.enter();
    phone.frame({
      sessionId: 's2',
      seq: 1,
      sourceId: 'display:1',
      mimeType: 'image/jpeg',
      data: 'AAAA',
      width: 1600,
      height: 900,
      ts: 1,
    });
  }
});
