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
const text = () => document.body.textContent ?? '';
const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const locked = (value: boolean, sessionId = 's1') =>
  h.event({ kind: 'screen-lock', sessionId, locked: value });
const picture = (seq: number, sessionId = 's1'): void =>
  h.frame({
    sessionId,
    seq,
    sourceId: 'display:1',
    mimeType: 'image/jpeg',
    data: `AAA${seq}`,
    width: 1600,
    height: 900,
    ts: 0,
  } satisfies RemoteScreenFrame);
const offersAsked = () =>
  h.api.signal.mock.calls.filter(([signal]) => signal.kind === 'request-offer').length;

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

describe('phone while the computer is locked', () => {
  it('says so until the picture is back, and does not treat the pause as a bad network', async () => {
    await h.enter();
    picture(1);
    h.event({ kind: 'pulse', sessionId: 's1', mode: 'jpeg', jpegSeq: 1, videoFrames: 1, ts: 0 });
    const offersBefore = offersAsked();
    locked(true);
    expect(h.get('screen-locked-hint').textContent).toContain('电脑已锁屏，解锁后自动恢复');
    expect(h.find('screen-jpeg-layer')).toBeNull();
    await wait(120_000);
    h.link({ transport: 'direct' });
    await wait(60_000);
    expect(h.find('screen-freeze-banner')).toBeNull();
    expect(h.api.nudge).not.toHaveBeenCalled();
    expect(h.api.start).toHaveBeenCalledTimes(1);
    expect(offersAsked()).toBe(offersBefore);

    locked(false);
    await h.settle();
    expect(h.find('screen-locked-hint')).toBeNull();
    expect(offersAsked()).toBe(offersBefore + 1);
  });

  it('keeps the computer from timing the session out, and confirms the restarted pictures', async () => {
    await h.enter();
    picture(500);
    await wait(300);
    locked(true);
    h.api.ack.mockClear();
    await wait(60_000);
    expect(h.api.ack).toHaveBeenCalled();
    // 重开的采集从 1 重新编号，画面可能比解锁通知先到
    picture(1);
    locked(false);
    await wait(300);
    expect(h.api.ack).toHaveBeenLastCalledWith('s1', 1);
  });

  it('sends nothing the user presses while locked, now or later', async () => {
    await h.enter();
    if (!h.find('screen-quick-key-esc')) await h.click('screen-keyboard-toggle');
    locked(true);
    await h.click('screen-quick-key-esc');
    expect(h.inputs).toEqual([]);
    expect(addToast).not.toHaveBeenCalled();
    locked(false);
    await wait(5_000);
    expect(h.inputs).toEqual([]);
    await h.click('screen-quick-key-esc');
    expect(h.inputs).toHaveLength(1);
  });

  it('shows the hint again after reconnecting to a computer that is still locked', async () => {
    await h.enter();
    locked(true);
    const offersBefore = offersAsked();
    h.api.start.mockImplementationOnce(async () => {
      queueMicrotask(() => locked(true, 's9'));
      return { ok: true, sessionId: 's9', sourceId: 'display:1', width: 1600, height: 900 };
    });
    h.event({ kind: 'stopped', sessionId: 's1', reason: 'client-stopped' });
    await wait(10);
    expect(h.get('screen-locked-hint').textContent).toContain('电脑已锁屏');
    expect(offersAsked()).toBeLessThanOrEqual(offersBefore + 1);
    locked(false, 's9');
    await h.settle();
    expect(h.find('screen-locked-hint')).toBeNull();
  });

  it.each([
    ['source-not-found', '显示器或窗口'],
    ['error', '没能恢复画面'],
  ])('explains a failed recovery (%s) and offers to reconnect', async (detail, words) => {
    await h.enter();
    locked(true);
    h.event({ kind: 'stopped', sessionId: 's1', reason: 'resume-failed', detail });
    await wait(60_000);
    expect(h.find('screen-locked-hint')).toBeNull();
    expect(text()).toContain(words);
    expect(text()).toContain('重新连接');
    expect(h.api.start).toHaveBeenCalledTimes(1);
  });

  it('shows how to allow Screen Recording when that was taken away meanwhile', async () => {
    await h.enter();
    locked(true);
    h.event({
      kind: 'stopped',
      sessionId: 's1',
      reason: 'resume-failed',
      detail: 'permission-denied',
    });
    await h.settle();
    expect(text()).toContain('屏幕录制');
  });

  it('asks the host for the current lock state when returning to the foreground', async () => {
    await h.enter();
    locked(true);
    h.api.signal.mockClear();
    act(() => {
      window.dispatchEvent(new Event('pageshow'));
    });
    await h.settle();
    expect(h.api.signal).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'request-screen-state', sessionId: 's1' })
    );
  });

  it('asks to resync when a recovered frame arrives after the unlock event was missed', async () => {
    await h.enter();
    locked(true);
    h.api.signal.mockClear();
    picture(7);
    await h.settle();
    expect(h.api.signal).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'request-screen-state', sessionId: 's1' })
    );
    locked(false);
    await h.settle();
    expect(h.find('screen-locked-hint')).toBeNull();
  });

  it('reconnects automatically if the host expired the session while locked and resync returns ok:false', async () => {
    await h.enter();
    locked(true);
    h.api.start.mockClear();
    h.api.signal.mockResolvedValueOnce({
      ok: false,
      error: 'No matching active remote screen session.',
    });
    act(() => {
      window.dispatchEvent(new Event('pageshow'));
    });
    await h.settle();
    await wait(10);
    expect(h.api.start).toHaveBeenCalledTimes(1);
    expect(h.find('screen-locked-hint')).toBeNull();
  });
});
