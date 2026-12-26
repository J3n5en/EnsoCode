// @vitest-environment jsdom
import type { RemoteScreenFrame } from '@shared/computer/remoteScreen';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { translate } from '../../../shared/i18n';

vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));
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
const offersAsked = () =>
  h.api.signal.mock.calls.filter(([signal]) => signal.kind === 'request-offer').length;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('RTCPeerConnection', class {});
  localStorage.clear();
  h = createScreenHarness();
  skipTouchGuides();
});
afterEach(() => {
  h.leave();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('lock screen picture on the phone while the computer is locked', () => {
  it('shows the lock screen frames instead of the locked notice, without wakeup/freeze noise or input', async () => {
    await h.enter();
    picture(1);
    h.event({ kind: 'pulse', sessionId: 's1', mode: 'jpeg', jpegSeq: 1, videoFrames: 1, ts: 0 });
    const offersBefore = offersAsked();
    locked(true);
    preview(true);
    expect(h.find('screen-locked-hint')).not.toBeNull();
    picture(1, 'LOCK1');
    expect(h.find('screen-locked-hint')).toBeNull();
    expect(h.find('screen-jpeg-layer')?.getAttribute('src')).toBe('data:image/jpeg;base64,LOCK1');
    expect(h.find('screen-jpeg-layer')?.getAttribute('data-frame-seq')).toBe('1');

    if (!h.find('screen-quick-key-esc')) await h.click('screen-keyboard-toggle');
    await h.click('screen-quick-key-esc');
    expect(h.inputs).toEqual([]);

    await wait(120_000);
    expect(h.find('screen-freeze-banner')).toBeNull();
    expect(h.find('screen-stutter-hint')).toBeNull();
    expect(h.api.nudge).not.toHaveBeenCalled();
    expect(offersAsked()).toBe(offersBefore);
  });

  it('returns to the locked notice when the lock picture stops, and restores normal streaming after unlock', async () => {
    await h.enter();
    const offersBefore = offersAsked();
    locked(true);
    preview(true);
    picture(1, 'LOCK1');
    preview(false);
    expect(h.find('screen-jpeg-layer')).toBeNull();
    expect(h.find('screen-locked-hint')).not.toBeNull();

    preview(true);
    picture(1, 'LOCK2');
    preview(false);
    locked(false);
    await h.settle();
    expect(h.find('screen-locked-hint')).toBeNull();
    expect(offersAsked()).toBe(offersBefore + 1);

    picture(1, 'DESKTOP');
    await wait(300);
    expect(h.find('screen-jpeg-layer')?.getAttribute('src')).toBe('data:image/jpeg;base64,DESKTOP');
    expect(h.api.ack).toHaveBeenCalled();
  });

  it('does not show the lock picture when the computer only sends the plain locked notice', async () => {
    await h.enter();
    locked(true);
    picture(1, 'STALE');
    expect(h.get('screen-locked-hint').textContent).toContain('电脑已锁屏');
  });
});
