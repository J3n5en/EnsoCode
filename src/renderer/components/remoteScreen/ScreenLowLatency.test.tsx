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

  const saved = (value: string, computer = 'mac-a') =>
    localStorage.setItem(`enso-remote-screen-low-latency:${computer}`, value);
  const isOn = async () => {
    await phone.click('screen-quality-toggle');
    const on = phone.get('screen-low-latency').getAttribute('aria-checked');
    await phone.click('screen-quality-toggle');
    return on;
  };

  it('is on from the first video when the user never touched the switch', async () => {
    await phone.enter();
    expect(asked()).toEqual([true]);
    await playVideo();
    expect(await isOn()).toBe('true');
    // One video, asked for once: no second round trip to switch it over
    expect(asked()).toEqual([true]);
    expect(FakePeer.all).toHaveLength(1);
    expect(localStorage.getItem('enso-remote-screen-low-latency:mac-a')).toBeNull();
  });

  it.each([
    ['true', true],
    ['false', false],
  ])('keeps the choice "%s" made before it was on by default', async (value, on) => {
    saved(value);
    await phone.enter();
    await playVideo();
    expect(asked()).toEqual([on]);
    expect(await isOn()).toBe(value);
  });

  it('swaps the video both ways without leaving the session', async () => {
    await phone.enter();
    await playVideo();
    const first = FakePeer.all[0];
    expect(await flip()).toBe('false');
    expect(asked()).toEqual([true, false]);
    expect(first.closed).toBe(true);
    await playVideo();
    expect(mode()).toBe('webrtc');
    expect(await flip()).toBe('true');
    expect(asked()).toEqual([true, false, true]);
    await playVideo();
    expect(asked()).toEqual([true, false, true]);
    expect(phone.api.start).toHaveBeenCalledTimes(1);
    expect(phone.api.stop).not.toHaveBeenCalled();
  });

  it('catches up once the video plays when it was changed while connecting', async () => {
    await phone.enter();
    await flip();
    expect(asked()).toEqual([true]);
    await playVideo();
    expect(asked()).toEqual([true, false]);
    await flip();
    await flip();
    await playVideo();
    expect(asked()).toEqual([true, false]);
    expect(mode()).toBe('webrtc');
  });

  it('waits for the link before swapping, so a working video is not thrown away', async () => {
    await phone.enter();
    await playVideo();
    phone.link({ state: 'offline' });
    await flip();
    expect(asked()).toEqual([true]);
    expect(FakePeer.all[0].closed).toBe(false);
    phone.link({ state: 'online' });
    await phone.settle();
    expect(asked().at(-1)).toBe(false);
  });

  it('stays off after leaving, reconnecting and a rebuilt video, for this computer only', async () => {
    await phone.enter();
    await playVideo();
    await flip();
    await phone.enter();
    expect(asked().at(-1)).toBe(false);
    await playVideo('s2');
    phone.event({ kind: 'stopped', sessionId: 's2', reason: 'client-stopped' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    await phone.settle();
    expect(phone.api.start).toHaveBeenCalledTimes(3);
    expect(asked().at(-1)).toBe(false);
    await playVideo('s3');
    const before = asked().length;
    phone.event({ kind: 'webrtc-downgrade', sessionId: 's3', reason: 'ice-failed' });
    for (let i = 0; i < 20; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
    }
    expect(asked().length).toBeGreaterThan(before);
    expect(asked().at(-1)).toBe(false);
    openComputer('mac-b');
    await phone.enter();
    expect(asked().at(-1)).toBe(true);
  });
});
