import type { DirectPeer, PairedDevice, PhoneToHost } from '@enso/pair';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ClientEvents, PairClient } from './client';

/**
 * 「后台 → 前台」直连恢复时序模拟：按 0.3.15-beta.460 诊断里的量级建模，
 * 量回前台到业务切回直连的耗时。网络参数之外全部是真实 PairClient + DirectLink。
 */
const RELAY_REDIAL_MS = 290; // 中继 QUIC 重拨到 host-online（trace 46.508 → 46.802）
const RELAY_RTT_MS = 150; // 经中继到桌面的 E2E 往返（实测 120–270ms）
const DIRECT_RTT_MS = 17;
const DTLS_OPEN_MS = 3 * DIRECT_RTT_MS; // answer 应用后 ICE 检查 + DTLS + SCTP
const IOS_CLOSE_AFTER_VISIBLE_MS = 13; // 回前台后 WebRTC 报断开（trace 46.495 → 46.508）

vi.mock('@enso/pair', async (original) => ({
  ...(await original<typeof import('@enso/pair')>()),
  sealFrame: vi.fn(async (_key: unknown, payload: unknown) =>
    new TextEncoder().encode(JSON.stringify(payload))
  ),
  openFrame: vi.fn(async (_key: unknown, frame: Uint8Array) =>
    JSON.parse(new TextDecoder().decode(frame))
  ),
  attachHeartbeat: () => ({ stop() {}, probe() {}, setIntervalMs() {} }),
}));

/** 中继 socket + 桌面端：offer → answer、probe → probe-ack 都隔一个中继往返 */
class Socket {
  static all: Socket[] = [];
  readyState = 0;
  binaryType = '';
  onopen?: () => void;
  onclose?: (event: { code: number; reason: string }) => void;
  onmessage?: (event: { data: ArrayBuffer | string }) => void;
  constructor() {
    Socket.all.push(this);
    setTimeout(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
      this.deliver({ type: 'host-info', capabilities: ['direct-v1'], iceServers: [] });
    }, RELAY_REDIAL_MS);
  }
  deliver(payload: unknown) {
    if (this.readyState !== 1) return;
    this.onmessage?.({ data: new TextEncoder().encode(JSON.stringify(payload)).buffer });
  }
  send(frame: ArrayBuffer) {
    const msg = JSON.parse(new TextDecoder().decode(frame)) as PhoneToHost;
    const reply = (payload: unknown) => setTimeout(() => this.deliver(payload), RELAY_RTT_MS);
    if (msg.type === 'direct-offer') reply({ type: 'direct-answer', gen: msg.gen, sdp: 'answer' });
    if (msg.type === 'probe') reply({ type: 'probe-ack', nonce: msg.nonce });
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: '' });
  }
}

function simPeer() {
  let open = (): void => {};
  let message = (_b: Uint8Array): void => {};
  let close = (): void => {};
  const peer: DirectPeer = {
    createOffer: async () => 'offer',
    acceptOffer: async () => 'answer',
    acceptAnswer: async () => {
      setTimeout(() => open(), DTLS_OPEN_MS);
    },
    addIceCandidate: async () => {},
    onIceCandidate: () => () => {},
    onOpen: (cb) => {
      open = cb;
      return () => {};
    },
    onMessage: (cb) => {
      message = cb;
      return () => {};
    },
    onClose: (cb) => {
      close = cb;
      return () => {};
    },
    send: (bytes) => {
      if (bytes.byteLength === 1 && bytes[0] === 0x02) {
        setTimeout(() => message(new Uint8Array([0x03])), DIRECT_RTT_MS);
      }
      return true;
    },
    close() {
      open = () => {};
      message = () => {};
    },
  };
  return { peer, kill: () => close() };
}

const device: PairedDevice = {
  pairId: 'desktop-a',
  token: 'token',
  contentKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  relayUrl: 'https://relay.test',
  deviceName: 'Desktop',
  pairedAt: 1,
};

type Scenario = 'relay-redialing' | 'relay-stale' | 'relay-alive';

/** 回前台（nudge）到 onTransport('direct') 的毫秒数，及本次恢复的 direct-resume 各阶段 trace */
async function measure(
  scenario: Scenario,
  random: number
): Promise<{ ms: number; trace: string[] }> {
  vi.spyOn(Math, 'random').mockReturnValue(random);
  Socket.all = [];
  const peers: ReturnType<typeof simPeer>[] = [];
  const switches: { at: number; t: string }[] = [];
  const trace: string[] = [];
  const events: ClientEvents = {
    onState() {},
    onTransport: (t) => switches.push({ at: Date.now(), t }),
    onDirectDiagnostic: (line) => {
      if (line.startsWith('direct-resume')) trace.push(line);
    },
  };
  const client = new PairClient(device, events, () => {
    const p = simPeer();
    peers.push(p);
    return p.peer;
  });
  client.connect();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(client.transport()).toBe('direct');

  client.conceal();
  await vi.advanceTimersByTimeAsync(scenario === 'relay-stale' ? 60_000 : 5_000);
  const current = peers.at(-1)!;
  if (scenario === 'relay-redialing') Socket.all.at(-1)!.close();
  if (scenario === 'relay-stale') current.kill();
  const visibleAt = Date.now();
  client.nudge('visibility');
  if (scenario !== 'relay-stale') {
    await vi.advanceTimersByTimeAsync(IOS_CLOSE_AFTER_VISIBLE_MS);
    current.kill();
  }
  await vi.advanceTimersByTimeAsync(10_000);
  client.close();
  vi.mocked(Math.random).mockRestore();
  const back = switches.find((s) => s.t === 'direct' && s.at >= visibleAt);
  return { ms: back ? back.at - visibleAt : Number.POSITIVE_INFINITY, trace };
}

describe('回前台直连恢复时序（模拟）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', Socket);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each<Scenario>(['relay-redialing', 'relay-stale', 'relay-alive'])(
    '%s：回前台到切回直连不超过 0.6s',
    async (scenario) => {
      const runs: number[] = [];
      let trace: string[] = [];
      for (const random of [0, 0.5, 0.999]) {
        const run = await measure(scenario, random);
        runs.push(run.ms);
        trace = run.trace;
      }
      console.info(`[resume-timing] ${scenario} ms=${runs.join('/')}`);
      console.info(`[resume-timing] ${scenario} trace: ${trace.join(' | ')}`);
      for (const ms of runs) expect(ms).toBeLessThanOrEqual(600);
      // 诊断能分段核对：开始、offer 发出、answer 收到、通道 open、切换
      expect(trace.map((line) => line.split(' ')[1])).toEqual([
        'start',
        'offer',
        'answer',
        'open',
        'ok',
      ]);
    }
  );
});
