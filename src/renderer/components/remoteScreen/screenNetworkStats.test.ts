import { describe, expect, it } from 'vitest';
import {
  createNetworkSampler,
  formatBitrate,
  formatDuration,
  formatLoss,
  latencyLevel,
  type PeerSnapshot,
  phoneSystem,
  readPeerSnapshot,
} from './screenNetworkStats';

type Entry = Record<string, unknown>;

interface PairShape {
  local?: Entry;
  remote?: Entry;
  localSdp?: string;
  remoteSdp?: string;
  pair?: Entry;
  inbound?: Entry;
}

/** 样例字段照 iOS 26.5 WebKit 实测：候选没有 address */
function peer({ local, remote, localSdp, remoteSdp, pair, inbound }: PairShape = {}) {
  const entries: Entry[] = [
    { id: 'T', type: 'transport', selectedCandidatePairId: 'P', bytesReceived: 500_000 },
    {
      id: 'P',
      type: 'candidate-pair',
      localCandidateId: 'L',
      remoteCandidateId: 'R',
      currentRoundTripTime: 0.004,
      responsesReceived: 3,
      ...pair,
    },
    { id: 'L', type: 'local-candidate', candidateType: 'host', protocol: 'udp', ...local },
    {
      id: 'R',
      type: 'remote-candidate',
      candidateType: 'host',
      protocol: 'udp',
      port: 50000,
      foundation: '7',
      ...remote,
    },
    { id: 'C', type: 'codec', mimeType: 'video/VP8' },
    {
      id: 'IN',
      type: 'inbound-rtp',
      kind: 'video',
      codecId: 'C',
      timestamp: 1_000,
      framesDecoded: 100,
      frameWidth: 1920,
      frameHeight: 1200,
      packetsReceived: 900,
      packetsLost: 10,
      totalProcessingDelay: 2,
      ...inbound,
    },
  ];
  return {
    getStats: async () => new Map(entries.map((e) => [e.id, e])),
    localDescription: localSdp ? { sdp: localSdp } : null,
    remoteDescription: remoteSdp ? { sdp: remoteSdp } : null,
  } as unknown as RTCPeerConnection;
}

const candidate = (address: string, extra = '', port = 50000, foundation = '7', type = 'host') =>
  `a=candidate:${foundation} 1 udp 2122194687 ${address} ${port} typ ${type}${extra}\r\n`;
const pathOf = async (shape: PairShape) => (await readPeerSnapshot(peer(shape))).path;

describe('readPeerSnapshot', () => {
  it('reads latency, size and codec', async () => {
    const snapshot = await readPeerSnapshot(peer());
    expect(snapshot.rttMs).toBe(4);
    expect(snapshot.frameSize).toEqual({ width: 1920, height: 1200 });
    expect(snapshot.codec).toBe('VP8');
  });

  it('leaves out what the browser does not report', async () => {
    const snapshot = await readPeerSnapshot({
      getStats: async () => new Map(),
    } as unknown as RTCPeerConnection);
    expect(snapshot).toEqual({
      counters: null,
      rttMs: null,
      frameSize: null,
      codec: null,
      path: null,
    });
    const unanswered = await readPeerSnapshot(
      peer({
        pair: { currentRoundTripTime: 0, responsesReceived: 0 },
        inbound: { frameWidth: 0, frameHeight: 0, codecId: undefined },
      })
    );
    expect(unanswered).toMatchObject({ rttMs: null, frameSize: null, codec: null });
  });

  it('finds the computer address from the exchanged candidates on iOS', async () => {
    const remoteSdp =
      candidate('192.0.2.1', '', 50001) +
      candidate('192.0.2.2', '', 50000, '8') +
      candidate('192.168.1.20');
    expect(await pathOf({ remoteSdp, localSdp: candidate('a1b2.local', '', 40000) })).toEqual({
      kind: 'direct',
      protocol: 'UDP',
      desktopIp: '192.168.1.20',
      phoneIp: null,
    });
  });

  it('does not pick one when several candidates match', async () => {
    const remoteSdp = candidate('192.168.1.20') + candidate('10.0.0.20');
    expect(await pathOf({ remoteSdp })).toMatchObject({ kind: 'direct', desktopIp: null });
  });

  it.each(['a1b2.local', 'redacted-ip.invalid', '', '0.0.0.0', '::'])(
    'never shows %j as an address',
    async (address) => {
      expect(
        await pathOf({ local: { address }, remote: { address }, remoteSdp: candidate(address) })
      ).toMatchObject({ desktopIp: null, phoneIp: null });
    }
  );

  const both = (local: string, remote: string, extra: Entry = {}) => ({
    local: { address: local, ...extra },
    remote: { address: remote },
  });

  it.each([
    ['lan', 'same IPv4 network', both('192.168.1.5', '192.168.1.20')],
    ['lan', 'same IPv6 /64', both('2001:db8:1:2::5', '2001:db8:1:2:a:b:c:d')],
    ['lan', 'IPv6 link-local', both('fe80::1', 'fe80::2')],
    ['lan', 'office with public addresses', both('203.0.113.5', '203.0.113.9')],
    ['public', 'desktop reached at its public address', { remote: { candidateType: 'srflx' } }],
    ['public', 'phone reached at its public address', { local: { candidateType: 'srflx' } }],
    ['public', 'public IPv4 across networks', both('203.0.113.5', '198.51.100.9')],
    ['direct', 'public IPv4 with the phone unknown', { remote: { address: '203.0.113.9' } }],
    ['direct', 'public IPv4 with a private phone', both('10.0.0.5', '203.0.113.9')],
    ['direct', 'public IPv4 next door', both('203.0.112.5', '203.0.113.9')],
    ['public', 'IPv6 across sites', both('2001:db8:1:2::5', '2001:db9:1:2::5')],
    ['direct', 'other private network', both('10.0.0.5', '192.168.1.20')],
    ['direct', 'private /24 next door', both('192.168.2.5', '192.168.1.20')],
    ['direct', 'IPv6 in one site', both('2001:db8:1:3::5', '2001:db8:1:2::5')],
    ['direct', 'global IPv6 with the phone unknown', { remote: { address: '2001:db8::9' } }],
    ['direct', 'private address with the phone unknown', { remote: { address: '192.168.1.20' } }],
    ['direct', 'VPN adapter', both('10.8.0.2', '10.8.0.3', { networkType: 'vpn' })],
    ['direct', 'Tailscale IPv4', both('100.100.1.2', '100.100.1.3')],
    ['direct', 'Tailscale IPv6', both('fd7a:115c:a1e0::1', 'fd7a:115c:a1e0::2')],
    [
      'direct',
      'desktop VPN adapter marked only in the candidate',
      {
        local: { address: '10.8.0.2' },
        remoteSdp: candidate('10.8.0.3', ' generation 0 network-id 5 network-cost 50'),
      },
    ],
    ['direct', 'nothing known', {}],
  ] satisfies Array<[string, string, PairShape]>)('says %s for %s', async (kind, _why, shape) => {
    expect(await pathOf(shape)).toMatchObject({ kind });
  });

  it.each(['local', 'remote'] as const)('keeps no address when %s is a relay', async (side) => {
    const shape: PairShape = {
      ...both('203.0.113.5', '198.51.100.7'),
      remoteSdp: candidate('198.51.100.7'),
    };
    shape[side] = { ...shape[side], candidateType: 'relay' };
    expect(await pathOf(shape)).toEqual({ kind: 'relay' });
  });

  it('names TCP', async () => {
    expect(await pathOf({ local: { protocol: 'tcp' } })).toMatchObject({ protocol: 'TCP' });
  });
});

describe('createNetworkSampler', () => {
  const at = (ms: number, counters: Partial<NonNullable<PeerSnapshot['counters']>> = {}) => ({
    rttMs: null,
    frameSize: null,
    codec: null,
    path: null,
    counters: {
      stream: 'IN',
      at: ms,
      bytes: null,
      frames: null,
      processingSeconds: null,
      packetsReceived: null,
      packetsLost: null,
      ...counters,
    },
  });
  const line = {};
  const NONE = { fps: null, bitsPerSecond: null, loss: null, frameDelayMs: null };

  it('uses the change between two samples, not the average since the start', () => {
    const push = createNetworkSampler();
    const first = {
      bytes: 9_000_000,
      frames: 9_000,
      processingSeconds: 900,
      packetsReceived: 9_000,
      packetsLost: 900,
    };
    expect(push(line, at(10_000, first)).rates).toEqual(NONE);
    const { rates } = push(
      line,
      at(12_000, {
        bytes: 9_250_000,
        frames: 9_060,
        processingSeconds: 901.2,
        packetsReceived: 9_099,
        packetsLost: 901,
      })
    );
    expect(rates.fps).toBe(30);
    expect(rates.bitsPerSecond).toBe(1_000_000);
    expect(rates.loss).toBeCloseTo(0.01);
    expect(rates.frameDelayMs).toBeCloseTo(20);
  });

  it('keeps missing counters missing', () => {
    const push = createNetworkSampler();
    push(line, at(0));
    expect(push(line, at(1_000)).rates).toEqual(NONE);
    push(line, at(2_000, { frames: 5, processingSeconds: 0, packetsReceived: 5 }));
    expect(
      push(line, at(3_000, { frames: 15, processingSeconds: 0, packetsReceived: 15 })).rates
    ).toEqual({ ...NONE, fps: 10 });
  });

  it('shows a still picture as 0 frames, with no frame delay or loss', () => {
    const push = createNetworkSampler();
    const same = { bytes: 5, frames: 5, processingSeconds: 1, packetsReceived: 5, packetsLost: 0 };
    push(line, at(0, same));
    expect(push(line, at(1_000, same)).rates).toEqual({
      fps: 0,
      bitsPerSecond: 0,
      loss: null,
      frameDelayMs: null,
    });
  });

  it('starts over after a new line, a new stream or a counter reset', () => {
    const low = { bytes: 10, frames: 1, packetsReceived: 1, packetsLost: 0 };
    const high = { bytes: 9_000_000, frames: 9_000, packetsReceived: 9_000, packetsLost: 9 };
    const push = createNetworkSampler();
    push(line, at(0, low));
    expect(push({}, at(1_000, high)).rates).toEqual(NONE);
    expect(push(line, at(2_000, { ...high, stream: 'IN2' })).rates).toEqual(NONE);
    expect(push(line, at(3_000, { ...low, stream: 'IN2' })).rates).toEqual(NONE);
    const { rates } = push(
      line,
      at(4_000, { bytes: 135, frames: 31, packetsReceived: 11, packetsLost: 0, stream: 'IN2' })
    );
    expect(rates).toMatchObject({ fps: 30, bitsPerSecond: 1_000, loss: 0 });
  });

  it('counts packets that turn up late as no loss, never negative', () => {
    const push = createNetworkSampler();
    push(line, at(0, { packetsReceived: 100, packetsLost: 10 }));
    expect(push(line, at(1_000, { packetsReceived: 200, packetsLost: 5 })).rates.loss).toBe(0);
  });

  it('starts over after the page slept or the clock went back', () => {
    const push = createNetworkSampler();
    push(line, at(0, { frames: 0 }));
    expect(push(line, at(60_000, { frames: 30 })).rates).toEqual(NONE);
    expect(push(line, at(59_000, { frames: 60 })).rates).toEqual(NONE);
    expect(push(line, at(60_000, { frames: 90 })).rates.fps).toBe(30);
  });

  it('does not spike when two samples come right after each other', () => {
    const push = createNetworkSampler();
    push(line, at(0, { frames: 0 }));
    expect(push(line, at(1_000, { frames: 30 })).rates.fps).toBe(30);
    expect(push(line, at(1_010, { frames: 32 })).rates.fps).toBe(30);
    expect(push(line, at(2_000, { frames: 60 })).rates.fps).toBe(30);
  });
});

describe('labels', () => {
  it('rates the latency', () => {
    expect([null, 0, 49, 50, 119, 120, 900].map(latencyLevel)).toEqual([
      null,
      'good',
      'good',
      'fair',
      'fair',
      'poor',
      'poor',
    ]);
  });

  it('formats bandwidth, loss and time', () => {
    expect([0, 283_900, 999_960, 3_240_000].map(formatBitrate)).toEqual([
      '0 Kbps',
      '283.9 Kbps',
      '1.0 Mbps',
      '3.2 Mbps',
    ]);
    expect([0, 0.0002, 0.0123, 1].map(formatLoss)).toEqual(['0.0%', '<0.1%', '1.2%', '100.0%']);
    expect([-5, 110_000, 360_000_000].map(formatDuration)).toEqual([
      '00:00:00',
      '00:01:50',
      '100:00:00',
    ]);
  });

  const ios = (version: string, rest = '') =>
    `Mozilla/5.0 (iPhone; CPU iPhone OS ${version} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)${rest} Mobile/15E148`;

  it.each([
    [ios('17_5_1'), 'iOS 17.5.1'],
    // iOS 26 起 UA 里的系统版本停在 18.x，只有 Safari 另给真实版本，App 里拿不到
    [ios('18_7'), 'iOS'],
    [ios('18_7', ' Version/26.5'), 'iOS 26.5'],
    [
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
      'Android',
    ],
    [
      'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0 Mobile',
      'Android 15',
    ],
    ['curl/8', null],
  ])('reads the system from %s', (ua, name) => {
    expect(phoneSystem(ua, 5)).toBe(name);
  });

  it('tells an iPad asking for desktop pages from a Mac', () => {
    const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Mobile/15E148';
    expect(phoneSystem(ua, 5)).toBe('iPadOS');
    expect(phoneSystem(ua, 0)).toBe('macOS');
  });
});
