// @vitest-environment jsdom
import type { RemoteScreenFrame } from '@shared/computer/remoteScreen';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { translate } from '../../../shared/i18n';

const { addToast } = vi.hoisted(() => ({ addToast: vi.fn() }));
vi.mock('@/components/ui/toast', () => ({ addToast }));
vi.mock('@/i18n', () => {
  const t = (key: string, params?: Record<string, string | number>) => translate('zh', key, params);
  return { useI18n: () => ({ t, locale: 'zh' }) };
});

import { createScreenHarness, skipTouchGuides } from './screenLive.testUtils';

let h: ReturnType<typeof createScreenHarness>;
const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const locked = (value: boolean, sessionId = 's1') =>
  h.event({ kind: 'screen-lock', sessionId, locked: value });
const preview = (active: boolean, sessionId = 's1') =>
  h.event({ kind: 'screen-lock-preview', sessionId, active });
const lockInputAvailable = (
  options: {
    enabled?: boolean;
    attemptsRemaining?: number;
    retryAfterMs?: number;
    sessionId?: string;
  } = {}
) =>
  h.event({
    kind: 'screen-lock-input',
    sessionId: options.sessionId ?? 's1',
    enabled: options.enabled ?? true,
    attemptsRemaining: options.attemptsRemaining ?? 3,
    ...(options.retryAfterMs ? { retryAfterMs: options.retryAfterMs } : {}),
  });
const picture = (seq: number, data = `AAA${seq}`, sessionId = 's1'): void =>
  h.frame({
    sessionId,
    seq,
    sourceId: 'display:1',
    mimeType: 'image/jpeg',
    data,
    width: 1600,
    height: 900,
    ts: 0,
  } satisfies RemoteScreenFrame);
const setInputValue = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
};
const liveInput = () => document.querySelector<HTMLInputElement>('[data-enso="screen-live-input"]');

async function lockedWithInput(event: Parameters<typeof lockInputAvailable>[0] | null = {}) {
  await h.enter();
  locked(true);
  preview(true);
  picture(1, 'LOCK');
  if (event !== null) lockInputAvailable(event);
  await h.settle();
}

async function openKeyboard() {
  await h.click('screen-keyboard-toggle');
  const input = liveInput();
  expect(input).not.toBeNull();
  return input as HTMLInputElement;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('RTCPeerConnection', class {});
  addToast.mockClear();
  localStorage.clear();
  h = createScreenHarness();
  skipTouchGuides();
});
afterEach(() => {
  h.leave();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('typing the computer password on the phone while it is locked', () => {
  it('sends single characters, Backspace and Enter through the lock input channel, without echoing them', async () => {
    await lockedWithInput();
    const input = await openKeyboard();
    expect(input.getAttribute('autocomplete')).toBe('off');
    expect(input.getAttribute('autocorrect')).toBe('off');
    expect(input.getAttribute('autocapitalize')).toBe('off');
    expect(input.getAttribute('spellcheck')).toBe('false');
    // 密码框：系统不联想、不组字、不回显
    expect(input.type).toBe('password');

    act(() => setInputValue(input, ' a'));
    await h.settle();
    expect(h.api.lockInput).toHaveBeenLastCalledWith('s1', { kind: 'text', text: 'a' });
    expect(h.api.input).not.toHaveBeenCalled();
    expect(input.value).toBe(' ');

    act(() => setInputValue(input, ''));
    await h.settle();
    expect(h.api.lockInput).toHaveBeenLastCalledWith('s1', { kind: 'key', key: 'Backspace' });
    expect(input.value).toBe(' ');

    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await h.settle();
    expect(h.api.lockInput).toHaveBeenLastCalledWith('s1', { kind: 'key', key: 'Enter' });
    expect(h.lockInputs).toEqual([
      { kind: 'text', text: 'a' },
      { kind: 'key', key: 'Backspace' },
      { kind: 'key', key: 'Enter' },
    ]);
  });

  it('does not echo or keep composing text, and never sends a multi-character commit from autocorrect or paste', async () => {
    await lockedWithInput();
    const input = await openKeyboard();
    const secret = 'QzX9!';
    act(() => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setInputValue(input, ` ${secret}`);
    });
    expect(document.body.textContent).not.toContain(secret);
    expect(input.value).toBe(' ');
    act(() => {
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: secret }));
    });
    expect(document.body.textContent).not.toContain(secret);
    expect(h.api.lockInput).not.toHaveBeenCalled();
    expect(input.value).toBe(' ');
  });

  it('does nothing while the computer has the lock input switch off or has not enabled it', async () => {
    await lockedWithInput(null);
    const input = await openKeyboard();
    act(() => setInputValue(input, ' a'));
    expect(h.api.lockInput).not.toHaveBeenCalled();
    expect(h.api.input).not.toHaveBeenCalled();

    lockInputAvailable({ enabled: false });
    await h.settle();
    act(() => setInputValue(input, ' b'));
    expect(h.api.lockInput).not.toHaveBeenCalled();
    expect(h.api.input).not.toHaveBeenCalled();
  });

  it('says so when a key did not get through, without naming the key', async () => {
    await lockedWithInput();
    const input = await openKeyboard();
    h.api.lockInput.mockResolvedValueOnce({ ok: false, code: 'lock-input-dropped', error: '' });
    act(() => setInputValue(input, ' §'));
    await h.settle();
    expect(addToast).toHaveBeenCalledTimes(1);
    expect(addToast.mock.calls[0][0].title).toContain('没有送达');
    expect(JSON.stringify(addToast.mock.calls)).not.toContain('§');
  });

  it.each(['touch', 'mouse'])(
    'does not send %s gestures while the lock keyboard is usable',
    async (pointerType) => {
      await lockedWithInput();
      await openKeyboard();
      const surface = h.get('screen-surface');
      act(() => {
        for (const [type, x, buttons] of [
          ['pointermove', 90, 0],
          ['pointerdown', 100, 1],
          ['pointermove', 200, 1],
          ['pointerup', 200, 0],
        ] as const) {
          surface.dispatchEvent(
            new PointerEvent(type, {
              bubbles: true,
              pointerId: 1,
              pointerType,
              buttons,
              clientX: x,
              clientY: 100,
            })
          );
        }
      });
      await wait(200);
      expect(h.inputs).toEqual([]);
      expect(
        h.lockInputs.some((command) => command.kind !== 'text' && command.kind !== 'key')
      ).toBe(false);
    }
  );

  it('says it is still locked after Enter, how many tries remain, and clears the hint after unlock', async () => {
    await lockedWithInput();
    const input = await openKeyboard();
    h.api.lockInput.mockResolvedValueOnce({ ok: true, attemptsRemaining: 2 });
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await wait(1_600);
    expect(h.get('screen-lock-input-wrong').textContent).toContain('2');
    locked(false);
    await h.settle();
    expect(h.find('screen-lock-input-wrong')).toBeNull();
  });

  it('shows a clear limit prompt, blocks further keys during the cooldown, and lets typing resume after it', async () => {
    await lockedWithInput();
    const input = await openKeyboard();
    h.api.lockInput.mockResolvedValueOnce({
      ok: false,
      code: 'lock-input-limited',
      error: 'Too many attempts',
      attemptsRemaining: 0,
      retryAfterMs: 300_000,
    });
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await h.settle();
    expect(h.get('screen-lock-input-limited').textContent).toContain('尝试次数已用完');
    expect(h.get('screen-lock-input-limited').textContent).toContain('5');
    const calls = h.api.lockInput.mock.calls.length;
    act(() => setInputValue(input, ' x'));
    expect(h.api.lockInput).toHaveBeenCalledTimes(calls);
    await wait(300_001);
    expect(h.find('screen-lock-input-limited')).toBeNull();
    act(() => setInputValue(input, ' y'));
    await h.settle();
    expect(h.api.lockInput).toHaveBeenCalledTimes(calls + 1);
  });

  it('shows the limit prompt immediately when a refreshed page learns the computer is in cooldown', async () => {
    await lockedWithInput({ attemptsRemaining: 0, retryAfterMs: 240_000 });
    expect(h.get('screen-lock-input-limited').textContent).toContain('尝试次数已用完');
    expect(h.get('screen-lock-input-limited').textContent).toContain('4');
  });
});
