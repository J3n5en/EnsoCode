// @vitest-environment jsdom

import type { RemoteScreenStreamOptions } from '@shared/computer/remoteScreen';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, openComputer } from './screenLive.testUtils';

type Entry = Record<string, unknown>;

class FakePeer {
  static all: FakePeer[] = [];
  iceConnectionState = 'new';
  connectionState = 'new';
  ontrack: ((ev: unknown) => void) | null = null;
  localDescription = {
    sdp: 'a=candidate:7 1 udp 2122194687 192.168.1.20 50000 typ host\r\n',
  };
  remoteDescription = { sdp: '' };
  constructor() {
    FakePeer.all.push(this);
  }
  setRemoteDescription = async () => {};
  createAnswer = async () => ({ type: 'answer', sdp: 'answer' });
  setLocalDescription = async () => {};
  addIceCandidate = async () => {};
  close() {}
  async getStats() {
    const entries: Entry[] = [
      { id: 'T', type: 'transport', selectedCandidatePairId: 'P' },
      {
        id: 'P',
        type: 'candidate-pair',
        localCandidateId: 'L',
        remoteCandidateId: 'R',
        currentRoundTripTime: 0.002,
        responsesReceived: 1,
      },
      {
        id: 'L',
        type: 'local-candidate',
        candidateType: 'host',
        protocol: 'udp',
        port: 50000,
        foundation: '7',
      },
      {
        id: 'R',
        type: 'remote-candidate',
        candidateType: 'host',
        protocol: 'udp',
        port: 50001,
        foundation: '8',
        address: '192.168.1.30',
      },
      {
        id: 'IN',
        type: 'inbound-rtp',
        kind: 'video',
        timestamp: Date.now(),
        framesDecoded: 60,
        frameWidth: 1920,
        frameHeight: 1200,
      },
    ];
    return new Map(entries.map((e) => [e.id, e]));
  }
}

describe('auto quality by link', () => {
  let phone: ReturnType<typeof createScreenHarness>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('RTCPeerConnection', FakePeer);
    vi.stubGlobal('MediaStream', class {});
    HTMLMediaElement.prototype.play = async () => {};
    FakePeer.all = [];
    localStorage.clear();
    openComputer('mac-a');
    phone = createScreenHarness();
    // 直连，但两端都在 192.168.1.0/24：这是局域网
    phone.link({ transport: 'direct' });
  });
  afterEach(() => {
    phone.leave();
    openComputer(null);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const streams = () =>
    phone.api.updateOptions.mock.calls.map(([, opts]) => opts as RemoteScreenStreamOptions);
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  async function playVideo() {
    phone.event({ kind: 'webrtc-offer', sessionId: 's1', sdp: 'offer' });
    await phone.settle();
    act(() => {
      FakePeer.all.at(-1)?.ontrack?.({ streams: [{}], track: {} });
      phone.get('screen-video-layer').dispatchEvent(new Event('playing'));
    });
    await phone.settle();
  }

  it('picks 4K@60 for a LAN direct link instead of treating every direct link as P2P', async () => {
    localStorage.setItem('enso-remote-screen-auto-link-quality:mac-a', 'true');
    await phone.enter();
    await playVideo();
    await wait(10_000);

    const picked = streams().filter((opts) => opts.maxWidth === 3840);
    expect(picked.length).toBeGreaterThan(0);
    expect(picked.at(-1)?.fps).toBe(60);
  });

  it('leaves the user alone while the switch is off', async () => {
    await phone.enter();
    await playVideo();
    await wait(10_000);
    expect(streams().filter((opts) => opts.maxWidth === 3840)).toEqual([]);
  });
});
