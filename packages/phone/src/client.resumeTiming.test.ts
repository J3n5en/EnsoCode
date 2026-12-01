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
// 0.3.15 TestFlight 19 诊断：后台 44.7s（QUIC 中继不算旧链），回前台后死直连要 4.8s 才自己报断（15.298 → 20.101）
const QUIET_HIDDEN_MS = 44_000;
const IOS_QUIET_CLOSE_AFTER_VISIBLE_MS = 4_803;
// TestFlight 20 诊断：后台 112s（QUIC 中继已算旧链要重拨），唤醒 8ms 冒出缓冲旧帧，12ms 旧通道报断
const STALE_HIDDEN_MS = 112_000;
const STALE_WAKE_MS = 8;
const STALE_CLOSE_MS = 12;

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
  static kind: 'quic' | null = null;
  readyState = 0;
  binaryType = '';
  transportKind = Socket.kind;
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
  /** 后台被 iOS 掐掉 UDP 的通道：发出去没回音，也不报断 */
  let dead = false;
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
      if (dead) return true;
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
  return {
    peer,
    kill: () => close(),
    die: () => {
      dead = true;
    },
    /** 唤醒时内核缓冲里攒着的旧帧：桌面断开前发来的心跳 ping（迟到 pong 的情形见 link.test） */
    flushStale: () => {
      message(new Uint8Array([0x02]));
    },
  };
}

const device: PairedDevice = {
  pairId: 'desktop-a',
  token: 'token',
  contentKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  relayUrl: 'https://relay.test',
  deviceName: 'Desktop',
  pairedAt: 1,
};

type Scenario =
  | 'relay-redialing'
  | 'relay-stale'
  | 'relay-alive'
  /** 后台 44s、QUIC 中继还活着，直连已被掐但仍显示已连通，4.8s 后才自己报断 */
  | 'direct-dead-unnoticed'
  /** 同上，且同一次回前台又来了 focus（+1s、+3.5s），各触发一次 nudge */
  | 'repeated-events'
  /** 后台 112s：中继旧了要重拨；死直连唤醒时先冒出缓冲旧帧（旧版会误判存活），随后才报断 */
  | 'stale-wakeup';

/** 后台 112s、中继重拨，但直连其实还活着：探活确认后一直留在直连，中继重拨不影响 */
type AliveScenario = 'alive-relay-redial';

/** 回前台（nudge）到 onTransport('direct') 的毫秒数，及本次恢复的 direct-resume 各阶段 trace */
async function measure(
  scenario: Scenario,
  random: number
): Promise<{ ms: number; trace: string[] }> {
  vi.spyOn(Math, 'random').mockReturnValue(random);
  Socket.all = [];
  const quiet = scenario === 'direct-dead-unnoticed' || scenario === 'repeated-events';
  const stale = scenario === 'stale-wakeup';
  Socket.kind = quiet || stale ? 'quic' : null;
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
  await vi.advanceTimersByTimeAsync(
    scenario === 'relay-stale' ? 60_000 : quiet ? QUIET_HIDDEN_MS : stale ? STALE_HIDDEN_MS : 5_000
  );
  const current = peers.at(-1)!;
  if (scenario === 'relay-redialing') Socket.all.at(-1)!.close();
  if (scenario === 'relay-stale') current.kill();
  if (quiet) {
    current.die();
    setTimeout(() => current.kill(), IOS_QUIET_CLOSE_AFTER_VISIBLE_MS);
  }
  if (stale) {
    current.die();
    setTimeout(() => current.flushStale(), STALE_WAKE_MS);
    setTimeout(() => current.kill(), STALE_CLOSE_MS);
  }
  const visibleAt = Date.now();
  client.nudge('visibility');
  if (scenario === 'repeated-events') {
    await vi.advanceTimersByTimeAsync(1_000);
    client.nudge('visibility');
    await vi.advanceTimersByTimeAsync(2_500);
    client.nudge('visibility');
  } else if (!quiet && !stale && scenario !== 'relay-stale') {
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

  it.each<Scenario>([
    'relay-redialing',
    'relay-stale',
    'relay-alive',
    'direct-dead-unnoticed',
    'repeated-events',
    'stale-wakeup',
  ])('%s：回前台到切回直连不超过 0.6s，trace 只有一次恢复且计时从回前台算起', async (scenario) => {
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
    expect(trace.at(-1)).toContain(`+${runs.at(-1)}ms fast`);
  });
});

describe('回前台直连还活着（模拟）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', Socket);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each<AliveScenario>(['alive-relay-redial'])(
    '%s：探活一个直连往返内确认存活，中继重拨期间业务一直留在直连',
    async () => {
      Socket.all = [];
      Socket.kind = 'quic';
      const peers: ReturnType<typeof simPeer>[] = [];
      const switches: string[] = [];
      const trace: string[] = [];
      const client = new PairClient(
        device,
        {
          onState() {},
          onTransport: (t) => switches.push(t),
          onDirectDiagnostic: (line) => {
            if (line.startsWith('direct-resume')) trace.push(line);
          },
        },
        () => {
          const p = simPeer();
          peers.push(p);
          return p.peer;
        }
      );
      client.connect();
      await vi.advanceTimersByTimeAsync(3_000);
      client.conceal();
      await vi.advanceTimersByTimeAsync(STALE_HIDDEN_MS);
      const before = switches.length;
      const sockets = Socket.all.length;
      client.nudge('visibility');
      setTimeout(() => peers[0].flushStale(), STALE_WAKE_MS);
      await vi.advanceTimersByTimeAsync(10_000);
      console.info(`[resume-timing] alive-relay-redial trace: ${trace.join(' | ')}`);
      expect(Socket.all.length).toBe(sockets + 1);
      expect(switches.slice(before)).toEqual([]);
      expect(client.transport()).toBe('direct');
      expect(peers).toHaveLength(1);
      expect(trace).toEqual([
        'direct-resume start phase=connected',
        `direct-resume alive gen=1 +${DIRECT_RTT_MS}ms`,
      ]);
      client.close();
    }
  );
});
