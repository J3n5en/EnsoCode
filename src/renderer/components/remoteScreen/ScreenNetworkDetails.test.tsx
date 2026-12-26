// @vitest-environment jsdom

import type { RemoteLinkStatus } from '@shared/remoteBridge';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_m, name) => String(params?.[name])),
    locale: 'en',
  }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, skipTouchGuides } from './screenLive.testUtils';

type Entry = Record<string, unknown>;

class FakePeer {
  static all: FakePeer[] = [];
  static reads = 0;
  bornAt = Date.now();
  startFrames = 0;
  remoteType = 'host';
  missing = false;
  localDescription = { sdp: '' };
  remoteDescription = {
    sdp: 'a=candidate:7 1 udp 2122194687 192.168.1.20 50000 typ host\r\n',
  };
  constructor() {
    FakePeer.all.push(this);
  }
  async setRemoteDescription() {}
  async setLocalDescription() {}
  async addIceCandidate() {}
  async createAnswer() {
    return { type: 'answer', sdp: 'v=0' };
  }
  close() {}
  async getStats() {
    FakePeer.reads += 1;
    if (this.missing) return new Map();
    const seconds = (Date.now() - this.bornAt) / 1_000;
    const entries: Entry[] = [
      {
        id: 'T',
        type: 'transport',
        selectedCandidatePairId: 'P',
        bytesReceived: seconds * 250_000,
      },
      {
        id: 'P',
        type: 'candidate-pair',
        localCandidateId: 'L',
        remoteCandidateId: 'R',
        currentRoundTripTime: 0.012,
        responsesReceived: 1,
      },
      { id: 'L', type: 'local-candidate', candidateType: 'host', protocol: 'udp' },
      {
        id: 'R',
        type: 'remote-candidate',
        candidateType: this.remoteType,
        protocol: 'udp',
        port: 50000,
        foundation: '7',
        ...(this.remoteType === 'relay' ? { address: '198.51.100.7' } : {}),
      },
      { id: 'C', type: 'codec', mimeType: 'video/VP8' },
      {
        id: 'IN',
        type: 'inbound-rtp',
        kind: 'video',
        codecId: 'C',
        timestamp: Date.now(),
        framesDecoded: this.startFrames + seconds * 28,
        frameWidth: 1920,
        frameHeight: 1200,
        packetsReceived: seconds * 300,
        packetsLost: 0,
        totalProcessingDelay: seconds * 28 * 0.03,
      },
    ];
    return new Map(entries.map((e) => [e.id, e]));
  }
}

describe('remote screen network details', () => {
  let phone: ReturnType<typeof createScreenHarness>;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    skipTouchGuides();
    FakePeer.all = [];
    FakePeer.reads = 0;
    vi.stubGlobal('RTCPeerConnection', FakePeer);
    vi.stubGlobal('MediaStream', class {});
    HTMLMediaElement.prototype.play = async () => {};
    phone = createScreenHarness();
  });
  afterEach(() => {
    phone.leave();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const row = (name: string) => phone.get(`screen-network-${name}`).textContent;
  const rows = (...names: string[]) => Object.fromEntries(names.map((n) => [n, row(n)]));
  const session = () => `s${phone.api.start.mock.calls.length}`;

  async function playVideo(setup: (peer: FakePeer) => void = () => {}) {
    phone.event({ kind: 'webrtc-offer', sessionId: session(), sdp: 'v=0' });
    await phone.settle();
    const peer = FakePeer.all.at(-1) as FakePeer;
    setup(peer);
    act(() => {
      phone.get('screen-video-layer').dispatchEvent(new Event('playing'));
    });
    await phone.settle();
    return peer;
  }
  const useTunnel = (status: Partial<RemoteLinkStatus>) => {
    Object.assign(window.electronAPI, {
      remote: {
        linkStatus: () => ({ state: 'online', rttMs: 40, ...status }),
        onLinkStatus: () => () => {},
      },
    });
  };

  it('opens from the connection badge and shows measured values', async () => {
    await phone.enter();
    await playVideo();
    expect(phone.find('screen-network-details')).toBeNull();
    await phone.click('screen-link-badge');
    await wait(2_000);
    expect(row('latency')).toContain('12ms');
    expect(phone.get('screen-network-latency').dataset.level).toBe('good');
    expect(
      rows('frame-delay', 'fps', 'resolution', 'bandwidth', 'loss', 'codec', 'channel')
    ).toEqual({
      'frame-delay': '30ms',
      fps: '28 · target 15',
      resolution: '1920×1200',
      bandwidth: '2.0 Mbps',
      loss: '0.0%',
      codec: 'VP8',
      channel: 'UDP Direct link',
    });
    expect(rows('computer-ip', 'phone-ip')).toEqual({
      'computer-ip': '192.168.1.20',
      'phone-ip': '—',
    });
  });

  it('collects and refreshes only while it is open', async () => {
    await phone.enter();
    await playVideo();
    const readsIn = async (ms: number) => {
      const before = FakePeer.reads;
      await wait(ms);
      return FakePeer.reads - before;
    };
    const idle = await readsIn(5_000);
    await phone.click('screen-link-badge');
    expect(await readsIn(5_000)).toBe(idle + 5);
    await phone.click('screen-link-badge');
    expect(phone.find('screen-network-details')).toBeNull();
    expect(await readsIn(5_000)).toBe(idle);
  });

  it('never shows the relay address', async () => {
    await phone.enter();
    await playVideo((peer) => {
      peer.remoteType = 'relay';
    });
    await phone.click('screen-link-badge');
    await wait(2_000);
    const hidden = 'Not shown via relay';
    expect(rows('channel', 'computer-ip', 'phone-ip')).toEqual({
      channel: 'Via relay',
      'computer-ip': hidden,
      'phone-ip': hidden,
    });
    expect(document.body.textContent).not.toContain('198.51.100.7');
  });

  it('shows dashes for everything the browser leaves out', async () => {
    await phone.enter();
    await playVideo((peer) => {
      peer.missing = true;
    });
    await phone.click('screen-link-badge');
    await wait(2_000);
    for (const name of [
      'frame-delay',
      'resolution',
      'bandwidth',
      'loss',
      'codec',
      'channel',
      'computer-ip',
      'phone-ip',
      'phone-version',
    ]) {
      expect(row(name), name).toBe('—');
    }
    expect(row('fps')).toBe('— · target 15');
    expect(phone.get('screen-network-latency').dataset.level).toBe('unknown');
  });

  it('opens on the JPEG channel and counts the pictures drawn', async () => {
    useTunnel({ transport: 'direct' });
    await phone.enter();
    await phone.click('screen-link-badge');
    for (let seq = 1; seq <= 12; seq += 1) {
      phone.frame({
        sessionId: 's1',
        seq,
        sourceId: 'display:1',
        mimeType: 'image/jpeg',
        data: 'AAAA',
        width: 1280,
        height: 720,
        ts: Date.now(),
      });
      await wait(250);
    }
    expect(row('latency')).toContain('40ms');
    expect(
      rows('fps', 'resolution', 'codec', 'channel', 'bandwidth', 'loss', 'frame-delay')
    ).toEqual({
      fps: '4 · target 15',
      resolution: '1280×720',
      codec: 'JPEG',
      channel: 'Direct link',
      bandwidth: '—',
      loss: '—',
      'frame-delay': '—',
    });
  });

  it('shows no JPEG size until a picture of this source and session arrives', async () => {
    const picture = (sessionId: string, seq: number, sourceId = 'display:1') =>
      phone.frame({
        sessionId,
        seq,
        sourceId,
        mimeType: 'image/jpeg',
        data: 'AAAA',
        width: 1280,
        height: 720,
        ts: Date.now(),
      });
    await phone.enter();
    await phone.click('screen-link-badge');
    await wait(1_000);
    expect(row('resolution')).toBe('—');
    picture('s1', 1);
    await wait(1_000);
    expect(row('resolution')).toBe('1280×720');

    phone.event({
      kind: 'source-changed',
      sessionId: 's1',
      sourceId: 'display:2',
      width: 1600,
      height: 900,
    });
    await wait(1_000);
    expect(row('resolution')).toBe('—');
    picture('s1', 2, 'display:2');
    await wait(1_000);
    expect(row('resolution')).toBe('1280×720');

    phone.event({ kind: 'stopped', sessionId: 's1', reason: 'host-disconnected' });
    await phone.clickText('screen-stage', 'Reconnect');
    await wait(1_000);
    expect(row('resolution')).toBe('—');
  });

  it('does not pass off the latency to the relay as the latency to the computer', async () => {
    useTunnel({ transport: 'relay' });
    await phone.enter();
    await phone.click('screen-link-badge');
    await wait(1_000);
    expect(row('latency')).not.toContain('40ms');
    expect(rows('channel', 'computer-ip')).toEqual({
      channel: 'Via relay',
      'computer-ip': 'Not shown via relay',
    });
  });

  it('keeps counting time over a new line or source, without a spike', async () => {
    await phone.enter();
    await playVideo();
    await phone.click('screen-link-badge');
    await wait(60_000);
    expect(row('duration')).toBe('00:01:00');

    await playVideo((peer) => {
      peer.startFrames = 90_000;
    });
    await wait(500);
    expect(row('fps')).toMatch(/^(—|28) · target 15$/);
    await wait(2_500);
    expect(row('fps')).toBe('28 · target 15');
    expect(row('duration')).toBe('00:01:03');

    await phone.click('screen-source-orb');
    phone.event({
      kind: 'source-changed',
      sessionId: 's1',
      sourceId: 'display:2',
      width: 1600,
      height: 900,
    });
    await phone.click('screen-link-badge');
    await wait(1_000);
    expect(row('duration')).toBe('00:01:04');
  });

  it('starts the time over after reconnecting, and shows none while disconnected', async () => {
    await phone.enter();
    await phone.click('screen-link-badge');
    await wait(30_000);
    phone.event({ kind: 'stopped', sessionId: 's1', reason: 'host-disconnected' });
    await wait(1_000);
    expect(rows('duration', 'channel', 'resolution', 'codec')).toEqual({
      duration: '—',
      channel: '—',
      resolution: '—',
      codec: '—',
    });
    await phone.clickText('screen-stage', 'Reconnect');
    await wait(2_000);
    expect(row('duration')).toBe('00:00:02');
  });

  it('writes no address to storage or the console', async () => {
    const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) =>
      vi.spyOn(console, k).mockImplementation(() => {})
    );
    await phone.enter();
    await playVideo();
    await phone.click('screen-link-badge');
    await wait(2_000);
    expect(row('computer-ip')).toBe('192.168.1.20');
    const written = JSON.stringify([
      consoles.map((spy) => spy.mock.calls),
      { ...localStorage },
      phone.api.signal.mock.calls,
    ]);
    expect(written).not.toContain('192.168.1.20');
    for (const spy of consoles) spy.mockRestore();
  });
});
