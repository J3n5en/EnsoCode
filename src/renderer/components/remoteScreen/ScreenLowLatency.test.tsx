// @vitest-environment jsdom

import type { RemoteScreenSignalToHost } from '@shared/computer/remoteScreen';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, openComputer } from './screenLive.testUtils';

class FakePeer {
  static all: FakePeer[] = [];
  iceConnectionState = 'new';
  connectionState = 'new';
  closed = false;
  ontrack: ((ev: unknown) => void) | null = null;
  constructor() {
    FakePeer.all.push(this);
  }
  setRemoteDescription = async () => {};
  createAnswer = async () => ({ type: 'answer', sdp: 'answer' });
  setLocalDescription = async () => {};
  addIceCandidate = async () => {};
  getStats = async () => new Map();
  close() {
    this.closed = true;
  }
}

describe('low latency switch', () => {
  let phone: ReturnType<typeof createScreenHarness>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('RTCPeerConnection', FakePeer);
    HTMLMediaElement.prototype.play = async () => {};
    FakePeer.all = [];
    localStorage.clear();
    openComputer('mac-a');
    phone = createScreenHarness();
    phone.link({ transport: 'direct' });
  });
  afterEach(() => {
    phone.leave();
    openComputer(null);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** 每次要视频时有没有要求低延迟 */
  const asked = () =>
    phone.api.signal.mock.calls
      .map(([signal]) => signal as RemoteScreenSignalToHost)
      .flatMap((s) => (s.kind === 'request-offer' ? [s.lowLatency === true] : []));
  const mode = () => phone.get('remote-screen-live').dataset.mode;
  const playVideo = async (sessionId = 's1') => {
    phone.event({ kind: 'webrtc-offer', sessionId, sdp: 'offer' });
    await phone.settle();
    act(() => {
      FakePeer.all.at(-1)?.ontrack?.({ streams: [{}], track: {} });
      phone.get('screen-video-layer').dispatchEvent(new Event('playing'));
    });
    await phone.settle();
  };
  const flip = async () => {
    await phone.click('screen-quality-toggle');
    await phone.click('screen-low-latency');
    const on = phone.get('screen-low-latency').getAttribute('aria-checked');
    await phone.click('screen-quality-toggle');
    return on;
  };

  it('is off until the user turns it on', async () => {
    await phone.enter();
    await playVideo();
    await phone.click('screen-quality-toggle');
    expect(phone.get('screen-low-latency').getAttribute('aria-checked')).toBe('false');
    expect(asked()).toEqual([false]);
  });

  it('swaps the video both ways without leaving the session', async () => {
    await phone.enter();
    await playVideo();
    const first = FakePeer.all[0];
    expect(await flip()).toBe('true');
    expect(asked()).toEqual([false, true]);
    expect(first.closed).toBe(true);
    await playVideo();
    expect(mode()).toBe('webrtc');
    expect(await flip()).toBe('false');
    expect(asked()).toEqual([false, true, false]);
    await playVideo();
    expect(asked()).toEqual([false, true, false]);
    expect(phone.api.start).toHaveBeenCalledTimes(1);
    expect(phone.api.stop).not.toHaveBeenCalled();
  });

  it('catches up once the video plays when it was changed while connecting', async () => {
    await phone.enter();
    await flip();
    expect(asked()).toEqual([false]);
    await playVideo();
    expect(asked()).toEqual([false, true]);
    await flip();
    await flip();
    await playVideo();
    expect(asked()).toEqual([false, true]);
    expect(mode()).toBe('webrtc');
  });

  it('waits for the link before swapping, so a working video is not thrown away', async () => {
    await phone.enter();
    await playVideo();
    phone.link({ state: 'offline' });
    await flip();
    expect(asked()).toEqual([false]);
    expect(FakePeer.all[0].closed).toBe(false);
    phone.link({ state: 'online' });
    await phone.settle();
    expect(asked().at(-1)).toBe(true);
  });

  it('stays on after leaving, reconnecting and a rebuilt video, for this computer only', async () => {
    await phone.enter();
    await playVideo();
    await flip();
    await phone.enter();
    expect(asked().at(-1)).toBe(true);
    await playVideo('s2');
    phone.event({ kind: 'stopped', sessionId: 's2', reason: 'client-stopped' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    await phone.settle();
    expect(phone.api.start).toHaveBeenCalledTimes(3);
    expect(asked().at(-1)).toBe(true);
    await playVideo('s3');
    const before = asked().length;
    phone.event({ kind: 'webrtc-downgrade', sessionId: 's3', reason: 'ice-failed' });
    for (let i = 0; i < 20; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
    }
    expect(asked().length).toBeGreaterThan(before);
    expect(asked().at(-1)).toBe(true);
    openComputer('mac-b');
    await phone.enter();
    expect(asked().at(-1)).toBe(false);
  });
});
