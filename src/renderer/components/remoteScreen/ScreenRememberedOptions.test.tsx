// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, display, openComputer } from './screenLive.testUtils';

const DEFAULTS = {
  sourceId: 'primary',
  maxWidth: 1920,
  maxHeight: 1200,
  fps: 15,
  quality: 82,
  preferWebRtc: true,
};

describe('remembered remote screen options', () => {
  let phone: ReturnType<typeof createScreenHarness>;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    openComputer('mac-a');
    phone = createScreenHarness();
    phone.link({ transport: 'direct' });
  });
  afterEach(() => {
    phone.leave();
    openComputer(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function pickFps(fps: number) {
    await phone.click('screen-quality-toggle');
    await phone.clickText('screen-quality-picker', String(fps));
    await phone.click('screen-quality-toggle');
  }
  async function pickDisplay(id: string) {
    await phone.click('screen-source-orb');
    await phone.click(`app-library-display-${id}`);
  }
  const lost = (sessionId: string) =>
    phone.event({ kind: 'stopped', sessionId, reason: 'host-disconnected' });
  const scaleMode = () => phone.get('remote-screen-live').dataset.scaleMode;

  it('uses the defaults the first time', async () => {
    await phone.enter();
    expect(phone.lastStart()).toEqual(DEFAULTS);
    expect(phone.find('screen-virtual-cursor')).toBeNull();
    expect(scaleMode()).toBe('fit');
  });

  it('asks the computer for the chosen stream again after leaving and coming back', async () => {
    await phone.enter();
    await phone.click('screen-quality-toggle');
    await phone.clickText('screen-quality-picker', '4K');
    await phone.clickText('screen-quality-picker', '60');
    await phone.clickText('screen-quality-picker', '92%');
    await phone.enter();
    expect(phone.lastStart()).toMatchObject({
      maxWidth: 3840,
      maxHeight: 2160,
      fps: 60,
      quality: 92,
    });
    expect(phone.get('screen-quality-toggle').textContent).toBe('4K·60');
  });

  it('applies a frame rate picked while the computer is still opening the stream', async () => {
    let open = () => {};
    phone.api.start.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        open = resolve;
      });
      return { ok: true, sessionId: 's1', sourceId: 'display:1', width: 1600, height: 900 };
    });
    await phone.enter();
    await pickFps(60);
    expect(phone.lastStart().fps).toBe(15);
    open();
    await phone.settle();
    expect(phone.api.updateOptions).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ fps: 60 })
    );
  });

  it('comes back in trackpad mode, and in direct touch once that is chosen again', async () => {
    await phone.enter();
    await phone.touchMode('trackpad');
    await phone.enter();
    expect(phone.find('screen-virtual-cursor')).not.toBeNull();
    await phone.touchMode('touch');
    await phone.enter();
    expect(phone.find('screen-virtual-cursor')).toBeNull();
  });

  it('reopens the chosen display after leaving, and after the connection drops', async () => {
    await phone.enter();
    await pickDisplay('display:2');
    await phone.enter();
    expect(phone.lastStart().sourceId).toBe('display:2');

    lost('s2');
    await phone.clickText('remote-screen-live', 'Reconnect');
    expect(phone.api.start).toHaveBeenCalledTimes(3);
    expect(phone.lastStart().sourceId).toBe('display:2');
  });

  it('uses the main display while the chosen one is unplugged, then goes back to it', async () => {
    await phone.enter();
    await pickDisplay('display:2');
    phone.sources.displays = [display(1)];
    await phone.enter();
    expect(phone.lastStart().sourceId).toBe('primary');
    await pickFps(30);
    phone.sources.displays = [display(1), display(2)];
    await phone.enter();
    expect(phone.lastStart()).toMatchObject({ sourceId: 'display:2', fps: 30 });
  });

  it('still opens the main display when the remembered one cannot be captured', async () => {
    await phone.enter();
    await pickDisplay('display:2');
    phone.api.start.mockResolvedValueOnce({
      ok: false,
      code: 'source-not-found',
      error: 'Unable to resolve capture stream',
    });
    await phone.enter();
    expect(phone.lastStart().sourceId).toBe('primary');
    expect(phone.get('remote-screen-live').textContent).not.toContain('Unable to resolve');
    await phone.enter();
    expect(phone.lastStart().sourceId).toBe('display:2');
  });

  it('returns to the window being watched when the connection drops, unless it was closed', async () => {
    await phone.enter();
    await phone.click('screen-source-orb');
    await phone.click('app-library-window-window:42');
    lost('s1');
    await phone.clickText('remote-screen-live', 'Reconnect');
    expect(phone.lastStart().sourceId).toBe('window:42');
    lost('s2');
    phone.sources.windows = [];
    await phone.clickText('remote-screen-live', 'Reconnect');
    expect(phone.lastStart().sourceId).toBe('primary');
  });

  it('never remembers a virtual display as the chosen display', async () => {
    await phone.enter();
    await phone.click('screen-scale-toggle');
    phone.sources.displays = [display(1), display(2), display(99)];
    phone.sources.virtualDisplaySourceId = 'display:99';
    await phone.click('screen-virtual-display-toggle');
    await pickDisplay('display:1');
    await pickDisplay('display:99');
    phone.sources.virtualDisplaySourceId = null;
    await phone.enter();
    expect(phone.lastStart().sourceId).toBe('display:1');
  });

  it('puts the chosen scale back on reconnect after fitting a window changed it for a while', async () => {
    await phone.enter();
    await phone.click('screen-scale-toggle');
    await phone.click('screen-scale-mode-fill');
    await phone.click('screen-source-orb');
    await phone.click('app-library-fit-window:42');
    expect(scaleMode()).toBe('fit');
    lost('s1');
    await phone.clickText('remote-screen-live', 'Reconnect');
    expect(scaleMode()).toBe('fill');
  });

  it('keeps every computer its own options', async () => {
    await phone.enter();
    await pickFps(60);
    await phone.touchMode('trackpad');
    await pickDisplay('display:2');

    openComputer('mac-b');
    await phone.enter();
    expect(phone.lastStart()).toEqual(DEFAULTS);
    expect(phone.find('screen-virtual-cursor')).toBeNull();
    await pickFps(24);
    await phone.click('screen-toolbars-hide');

    openComputer('mac-a');
    await phone.enter();
    expect(phone.lastStart()).toMatchObject({ sourceId: 'display:2', fps: 60 });
    expect(phone.find('screen-virtual-cursor')).not.toBeNull();
    expect(phone.get('remote-screen-live').dataset.toolbars).toBe('expanded');
  });

  it('starts from what was saved before options were kept per computer', async () => {
    localStorage.setItem(
      'enso-remote-screen-quality',
      JSON.stringify({ maxWidth: 2560, maxHeight: 1600, fps: 60, quality: 92 })
    );
    localStorage.setItem('enso-remote-screen-scale-mode', 'fill');
    await phone.enter();
    expect(phone.lastStart()).toMatchObject({ maxWidth: 2560, fps: 60 });
    expect(scaleMode()).toBe('fill');
  });

  it('runs an unsupported frame rate at the nearest usable one without losing the choice', async () => {
    const key = 'enso-remote-screen-quality:mac-a';
    localStorage.setItem(
      key,
      JSON.stringify({ maxWidth: 2560, maxHeight: 1600, fps: 120, quality: 'best' })
    );
    await phone.enter();
    expect(phone.lastStart()).toMatchObject({ maxWidth: 2560, fps: 90, quality: 82 });
    await phone.click('screen-quality-toggle');
    await phone.clickText('screen-quality-picker', '4K');
    expect(JSON.parse(localStorage.getItem(key) ?? '')).toMatchObject({ maxWidth: 3840, fps: 120 });
  });

  it('offers 90 and asks for it again after leaving and coming back', async () => {
    await phone.enter();
    await pickFps(90);
    expect(
      JSON.parse(localStorage.getItem('enso-remote-screen-quality:mac-a') ?? '')
    ).toMatchObject({
      fps: 90,
    });
    await phone.enter();
    expect(phone.lastStart().fps).toBe(90);
    expect(phone.get('screen-quality-toggle').textContent).toContain('90');
  });

  it.each(['{oops', 'null', '[]', '"60"', ''])('ignores damaged storage: %s', async (raw) => {
    for (const name of ['quality', 'scale-mode', 'trackpad', 'display', 'toolbars', 'keyboard']) {
      localStorage.setItem(`enso-remote-screen-${name}:mac-a`, raw);
    }
    await phone.enter();
    expect(phone.lastStart()).toEqual(DEFAULTS);
    await pickFps(60);
    await phone.enter();
    expect(phone.lastStart().fps).toBe(60);
  });

  it('remembers until the app is closed when the phone storage is full or blocked', async () => {
    const full = () => {
      throw new DOMException('full', 'QuotaExceededError');
    };
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(full);
    openComputer('mac-full');
    await phone.enter();
    await pickFps(60);
    await phone.touchMode('trackpad');
    await phone.enter();
    expect(phone.lastStart().fps).toBe(60);
    expect(phone.find('screen-virtual-cursor')).not.toBeNull();

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(full);
    await phone.enter();
    expect(phone.lastStart().fps).toBe(60);
    setItem.mockRestore();
  });

  it('does not save what the app lowered by itself', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 400, 300)
    );
    await phone.enter();
    await pickFps(60);
    const saved = JSON.stringify({ ...localStorage });
    expect(saved).toContain('60');
    phone.api.updateOptions.mockClear();
    await phone.click('screen-source-orb');
    await phone.click('app-library-window-window:42');
    phone.event({ kind: 'webrtc-downgrade', sessionId: 's1', reason: 'ice-failed' });
    phone.event({
      kind: 'source-changed',
      sessionId: 's1',
      sourceId: 'window:42',
      width: 160,
      height: 112,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(JSON.stringify({ ...localStorage })).toBe(saved);
    await phone.enter();
    // The stream itself is sized to this small screen, the choice behind it is not
    expect(phone.lastStart()).toMatchObject({ maxWidth: 400, fps: 60 });
    expect(phone.get('screen-quality-toggle').textContent).toBe('1080p·60');
  });

  it('does not bring back zoom, held modifiers or an open keyboard', async () => {
    await phone.enter();
    await phone.click('screen-keyboard-toggle');
    await phone.click('screen-modifier-cmd');
    await phone.enter();
    expect(phone.find('screen-zoom-badge')).toBeNull();
    expect(phone.find('screen-keyboard-bar')).toBeNull();
    await phone.click('screen-keyboard-toggle');
    await phone.click('screen-quick-key-esc');
    expect(phone.inputs.at(-1)).toEqual({ kind: 'key', key: 'Escape' });
  });

  it('switches live input between bottom and top and remembers the chosen edge', async () => {
    await phone.enter();
    await phone.click('screen-keyboard-toggle');
    expect(phone.get('screen-bottom-bar').contains(phone.get('screen-keyboard-bar'))).toBe(true);
    expect(phone.get('screen-keyboard-bar').dataset.position).toBe('bottom');

    await phone.click('screen-keyboard-position');
    expect(phone.get('screen-top-bar').contains(phone.get('screen-keyboard-bar'))).toBe(true);
    expect(phone.get('screen-top-bar').contains(phone.get('screen-keyboard-tabs'))).toBe(true);
    expect(phone.get('screen-keyboard-bar').dataset.position).toBe('top');

    // 重新进入控屏并再次打开键盘，仍停靠在顶部
    await phone.enter();
    await phone.click('screen-keyboard-toggle');
    expect(phone.get('screen-top-bar').contains(phone.get('screen-keyboard-bar'))).toBe(true);

    // 切回底部
    await phone.click('screen-keyboard-position');
    expect(phone.get('screen-bottom-bar').contains(phone.get('screen-keyboard-bar'))).toBe(true);
  });
});
