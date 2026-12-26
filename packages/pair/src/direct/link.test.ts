import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectCandidate, IceServerEntry } from '../protocol';
import { encodeChunks } from './chunk';
import { DIRECT_NEGOTIATE_TIMEOUT_MS } from './directSession';
import { DirectLink, type DirectLinkDeps, type DirectSignal } from './link';
import type { DirectPeer } from './peer';

/** 可脚本化的假对端：记录调用，测试手动触发回调 */
function fakePeer() {
  const cbs = {
    ice: [] as ((c: DirectCandidate) => void)[],
    open: [] as (() => void)[],
    message: [] as ((b: Uint8Array) => void)[],
    close: [] as (() => void)[],
  };
  const sent: Uint8Array[] = [];
  const sentBulk: Uint8Array[] = [];
  const sendResults: boolean[] = [];
  const sendBulkResults: boolean[] = [];
  const calls: string[] = [];
  let closed = false;
  let buffered = 0;
  let bulkBuffered = 0;
  let bulkOpen = false;
  const peer: DirectPeer = {
    createOffer: vi.fn(async () => {
      calls.push('createOffer');
      return 'offer-sdp';
    }),
    acceptOffer: vi.fn(async (sdp: string) => {
      calls.push(`acceptOffer:${sdp}`);
      return 'answer-sdp';
    }),
    acceptAnswer: vi.fn(async (sdp: string) => {
      calls.push(`acceptAnswer:${sdp}`);
    }),
    addIceCandidate: vi.fn(async (c: DirectCandidate) => {
      calls.push(`ice:${c.candidate}`);
    }),
    onIceCandidate: (cb) => {
      cbs.ice.push(cb);
      return () => {};
    },
    onOpen: (cb) => {
      cbs.open.push(cb);
      return () => {};
    },
    onMessage: (cb) => {
      cbs.message.push(cb);
      return () => {};
    },
    onClose: (cb) => {
      cbs.close.push(cb);
      return () => {};
    },
    send: (b) => {
      if (closed || sendResults.shift() === false) return false;
      sent.push(b);
      return true;
    },
    sendBulk: (b) => {
      if (closed || !bulkOpen || sendBulkResults.shift() === false) return false;
      sentBulk.push(b);
      return true;
    },
    buffered: () => buffered,
    bufferedBulk: () => (bulkOpen ? bulkBuffered : Number.POSITIVE_INFINITY),
    isBulkOpen: () => !closed && bulkOpen,
    close: () => {
      closed = true;
      calls.push('close');
    },
  };
  return {
    peer,
    calls,
    sent,
    sentBulk,
    sendResults,
    sendBulkResults,
    setBuffered: (bytes: number) => {
      buffered = bytes;
    },
    setBulkBuffered: (bytes: number) => {
      bulkBuffered = bytes;
    },
    setBulkOpen: (open: boolean) => {
      bulkOpen = open;
    },
    isClosed: () => closed,
    fire: {
      ice: (c: DirectCandidate) => {
        for (const f of cbs.ice) f(c);
      },
      open: () => {
        for (const f of cbs.open) f();
      },
      message: (b: Uint8Array, channel?: 'ctrl' | 'bulk') => {
        for (const f of cbs.message)
          (f as (b: Uint8Array, ch?: 'ctrl' | 'bulk') => void)(b, channel);
      },
      close: () => {
        for (const f of cbs.close) f();
      },
    },
  };
}

function harness(
  role: 'guest' | 'host',
  factoryNull = false,
  extra: Partial<Pick<DirectLinkDeps, 'onNeedRelayProbe'>> = {}
) {
  const peers: ReturnType<typeof fakePeer>[] = [];
  const factoryIceServers: IceServerEntry[][] = [];
  const signals: DirectSignal[] = [];
  const frames: Uint8Array[] = [];
  const transports: string[] = [];
  const diagnostics: string[] = [];
  const rtts: number[] = [];
  let resyncs = 0;
  let onPeer = (_peer: ReturnType<typeof fakePeer>): void => {};
  const link = new DirectLink({
    role,
    onDiagnostic: (line) => diagnostics.push(line),
    onRtt: (ms) => rtts.push(ms),
    factory: (iceServers) => {
      factoryIceServers.push(iceServers);
      if (factoryNull) return null;
      const p = fakePeer();
      peers.push(p);
      onPeer(p);
      return p.peer;
    },
    iceServers: [{ urls: ['stun:example'] }],
    sendSignal: (s) => signals.push(s),
    onFrame: (f) => frames.push(f),
    onTransportChange: (t) => transports.push(t),
    onResync: () => {
      resyncs += 1;
    },
    ...extra,
  });
  return {
    link,
    peers,
    factoryIceServers,
    signals,
    frames,
    transports,
    diagnostics,
    rtts,
    resyncs: () => resyncs,
    onPeer: (cb: typeof onPeer) => {
      onPeer = cb;
    },
  };
}

const SRFLX_A = 'candidate:3 1 UDP 1686 203.0.113.9 61000 typ srflx raddr 192.168.1.10 rport 51234';
const SRFLX_B = 'candidate:5 1 UDP 1686 203.0.113.9 61777 typ srflx raddr 192.168.1.10 rport 51234';
const HOST_6 = 'candidate:2 1 UDP 2122 2409:8a00:1:2::10 51234 typ host';

describe('DirectLink 诊断', () => {
  beforeEach(() => vi.setSystemTime(new Date('2026-01-01T00:00:00Z')));

  /** 每行诊断的前几个字段：结果、代次、结束原因、触发原因、耗时 */
  const summary = (lines: string[]) =>
    lines.map((line) => line.replace(/ start=\S+/, '').replace(/ local\[.*/, ''));

  it('电脑端每次协商恰好留一行：超时、被手机关闭、被新请求顶替、打通、换网', async () => {
    const h = harness('host');
    const offer = (gen: number, sdp: string) =>
      h.link.handleSignal({ type: 'direct-offer', gen, sdp });
    offer(1, 'a');
    await vi.advanceTimersByTimeAsync(400);
    offer(1, 'b');
    offer(1, 'b');
    await vi.advanceTimersByTimeAsync(DIRECT_NEGOTIATE_TIMEOUT_MS);
    offer(2, 'c');
    await vi.advanceTimersByTimeAsync(14_990);
    h.link.handleSignal({ type: 'direct-close', gen: 2 });
    h.link.handleSignal({ type: 'direct-close', gen: 2 });
    offer(3, 'd');
    await vi.advanceTimersByTimeAsync(120);
    h.peers[3].fire.open();
    h.peers[3].fire.close();
    offer(4, 'e');
    await vi.advanceTimersByTimeAsync(50);
    h.link.networkChange();
    expect(summary(h.diagnostics)).toEqual([
      'direct aborted gen=1 end=superseded trigger=page-open took=400ms',
      'direct failed gen=1 end=negotiate-timeout trigger=page-open took=15000ms',
      'direct aborted gen=2 end=remote-close trigger=after:negotiate-timeout took=14990ms',
      'direct open gen=3 trigger=after:remote-close took=120ms',
      'direct aborted gen=4 end=network-change trigger=after:dc-close took=50ms',
    ]);
  });

  it('写明用了哪个 STUN；不管收到多少候选，一行长度有界，也不含地址和端口', async () => {
    const h = harness('host');
    h.onPeer((p) => Object.assign(p.peer, { stun: 'stun.example.com' }));
    h.link.handleSignal({ type: 'direct-offer', gen: 1, sdp: 'a' });
    for (let i = 0; i < 500; i++) {
      h.link.handleSignal({ type: 'direct-ice', gen: 1, candidate: SRFLX_A, sdpMid: '0' });
      h.peers[0].fire.ice({ candidate: HOST_6, sdpMid: '0' });
    }
    await vi.advanceTimersByTimeAsync(DIRECT_NEGOTIATE_TIMEOUT_MS);
    expect(h.diagnostics).toHaveLength(1);
    expect(h.diagnostics[0]).toContain(' stun=stun.example.com ');
    expect(h.diagnostics[0].length).toBeLessThan(400);
    expect(h.diagnostics[0]).not.toMatch(/203\.0|192\.168|2409|61000|51234/);
  });

  it('直连建立：汇报本代双方候选摘要', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    h.peers[0].fire.ice({ candidate: SRFLX_A, sdpMid: '0' });
    h.peers[0].fire.ice({ candidate: SRFLX_B, sdpMid: '0' });
    h.link.handleSignal({ type: 'direct-ice', gen: 1, candidate: HOST_6, sdpMid: '0' });
    h.peers[0].fire.open();
    expect(h.diagnostics).toEqual([
      'direct open gen=1 trigger=peer-capable start=2026-01-01T00:00:00.000Z took=0ms local[host v4×0 v6×0 srflx v4×2 v6×0 nat=symmetric] remote[host v4×0 v6×1 srflx v4×0 v6×0 nat=none]',
    ]);
  });

  it('直连建立：对端能给出选中路径时，紧跟 open 行再汇报一行 direct path', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    h.peers[0].peer.describePath = async () => 'local=host/v4 remote=host/v4 boost=hit';
    h.link.handleSignal({ type: 'direct-ice', gen: 1, candidate: HOST_6, sdpMid: '0' });
    h.peers[0].fire.open();
    await flush();
    expect(h.diagnostics).toEqual([
      'direct open gen=1 trigger=peer-capable start=2026-01-01T00:00:00.000Z took=0ms local[none] remote[host v4×0 v6×1 srflx v4×0 v6×0 nat=none]',
      'direct path gen=1 local=host/v4 remote=host/v4 boost=hit',
    ]);
  });

  it('协商超时：汇报失败与双方候选摘要，便于判断是否双方都是对称 NAT', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    h.peers[0].fire.ice({ candidate: SRFLX_A, sdpMid: '0' });
    await vi.advanceTimersByTimeAsync(DIRECT_NEGOTIATE_TIMEOUT_MS + 1);
    expect(h.diagnostics).toEqual([
      'direct failed gen=1 end=negotiate-timeout trigger=peer-capable start=2026-01-01T00:00:00.000Z took=15000ms local[host v4×0 v6×0 srflx v4×1 v6×0 nat=cone] remote[none]',
    ]);
  });
});

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('DirectLink guest', () => {
  it('看到 host 能力 + 在线 → 建 peer、发 offer（gen 1）', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'], iceServers: [{ urls: ['stun:x'] }] });
    await flush();
    expect(h.peers).toHaveLength(1);
    expect(h.signals).toEqual([{ type: 'direct-offer', gen: 1, sdp: 'offer-sdp' }]);
  });

  it('host 无能力 → 不建 peer、不发信令', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({});
    await flush();
    expect(h.peers).toHaveLength(0);
    expect(h.signals).toEqual([]);
  });

  it('工厂返回 null（本端无 WebRTC）→ 保持中继且不留协商超时副作用', async () => {
    const h = harness('guest', true);
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    expect(h.factoryIceServers).toHaveLength(1);
    expect(h.signals).toEqual([]);
    expect(h.link.transport()).toBe('relay');
    expect(h.transports).toEqual([]);
    expect(h.resyncs()).toBe(0);

    await vi.advanceTimersByTimeAsync(DIRECT_NEGOTIATE_TIMEOUT_MS + 1);
    expect(h.factoryIceServers).toHaveLength(1);
    expect(h.signals).toEqual([]);
    expect(h.transports).toEqual([]);
    expect(h.resyncs()).toBe(0);
  });

  it('host-info 下发的 ICE 服务器用于创建下一对端', async () => {
    const h = harness('guest');
    const iceServers = [{ urls: ['stun:host-info'] }];
    h.link.hostInfo({ capabilities: ['direct-v1'], iceServers });
    h.link.peerOnline(true);
    await flush();
    expect(h.factoryIceServers).toEqual([iceServers]);
  });

  it('本地候选过滤后转发（去 a=，拒 relay）；answer/ice 按 gen 应用', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    const p = h.peers[0];
    p.fire.ice({ candidate: 'a=candidate:1 1 UDP 1 10.0.0.2 1 typ host', sdpMid: '0' });
    p.fire.ice({ candidate: 'candidate:2 1 UDP 1 1.2.3.4 1 typ relay', sdpMid: '0' });
    expect(h.signals.slice(1)).toEqual([
      {
        type: 'direct-ice',
        gen: 1,
        candidate: 'candidate:1 1 UDP 1 10.0.0.2 1 typ host',
        sdpMid: '0',
      },
    ]);
    h.link.handleSignal({ type: 'direct-answer', gen: 1, sdp: 'answer-sdp' });
    h.link.handleSignal({ type: 'direct-ice', gen: 9, candidate: 'stale', sdpMid: null });
    h.link.handleSignal({ type: 'direct-ice', gen: 1, candidate: 'candidate:ok', sdpMid: null });
    await flush();
    expect(p.calls).toEqual(['createOffer', 'acceptAnswer:answer-sdp', 'ice:candidate:ok']);
  });

  it('通道打开 → transport=direct + resync；send 走分片；收到分片拼帧回调', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    const p = h.peers[0];
    expect(h.link.transport()).toBe('relay');
    p.fire.open();
    expect(h.link.transport()).toBe('direct');
    expect(h.transports).toEqual(['direct']);
    expect(h.resyncs()).toBe(1);

    const frame = new Uint8Array(20_000).fill(9);
    expect(h.link.send(frame)).toBe(true);
    expect(p.sent).toHaveLength(3);

    for (const c of encodeChunks(new Uint8Array([1, 2, 3]))) p.fire.message(c);
    expect(h.frames).toEqual([new Uint8Array([1, 2, 3])]);
  });

  it('多片帧第二片发送失败 → 作废直连并切回中继', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    const p = h.peers[0];
    p.fire.open();
    p.sendResults.push(true, false);

    expect(h.link.send(new Uint8Array(20_000))).toBe(false);
    expect(p.sent).toHaveLength(2);
    expect(p.isClosed()).toBe(true);
    expect(h.link.transport()).toBe('relay');
    expect(h.transports).toEqual(['direct', 'relay']);
  });

  it('多片帧第一片发送失败 → 保留未污染的直连通道', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    const p = h.peers[0];
    p.fire.open();
    p.sendResults.push(false);

    expect(h.link.send(new Uint8Array(20_000))).toBe(false);
    expect(p.sent).toEqual([new Uint8Array([0x02])]);
    expect(p.isClosed()).toBe(false);
    expect(h.link.transport()).toBe('direct');
    expect(h.transports).toEqual(['direct']);
  });

  it('缓冲余量放不下整帧 → 整帧改走中继，直连不作废', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    const p = h.peers[0];
    p.fire.open();
    p.setBuffered(1_040_000);
    const before = p.sent.length;

    expect(h.link.send(new Uint8Array(20_000))).toBe(false);
    expect(p.sent).toHaveLength(before);
    expect(p.isClosed()).toBe(false);
    expect(h.link.transport()).toBe('direct');

    p.setBuffered(0);
    expect(h.link.send(new Uint8Array(20_000))).toBe(true);
  });

  it('通道关闭 → 切回 relay、resync、退避后重新 offer（gen 2）', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    h.peers[0].fire.open();
    h.peers[0].fire.close();
    expect(h.link.transport()).toBe('relay');
    expect(h.transports).toEqual(['direct', 'relay']);
    expect(h.peers[0].isClosed()).toBe(true);
    expect(h.link.send(new Uint8Array([1]))).toBe(false);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.peers).toHaveLength(2);
    expect(h.signals.at(-1)).toEqual({ type: 'direct-offer', gen: 2, sdp: 'offer-sdp' });
  });

  it('协商 15s 无果 → direct-close + 销毁 peer', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.signals.at(-1)).toEqual({ type: 'direct-close', gen: 1 });
    expect(h.peers[0].isClosed()).toBe(true);
  });

  it('协商超时进入冷却后 close() → 清除重试且不再发信令', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    await vi.advanceTimersByTimeAsync(DIRECT_NEGOTIATE_TIMEOUT_MS);
    const signalCount = h.signals.length;
    expect(h.signals.at(-1)).toEqual({ type: 'direct-close', gen: 1 });

    h.link.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.signals).toHaveLength(signalCount);
    expect(h.factoryIceServers).toHaveLength(1);
  });

  it('心跳：打开后立刻 ping，10s 内无消息判死 → 切回 relay', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    const p = h.peers[0];
    p.fire.open();
    expect(p.sent.at(-1)).toEqual(new Uint8Array([0x02]));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.link.transport()).toBe('relay');
    expect(p.isClosed()).toBe(true);
  });

  it('直连打开立刻 ping，pong 回报 RTT', async () => {
    vi.setSystemTime(10_000);
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    const p = h.peers[0];
    p.fire.open();
    expect(p.sent[0]).toEqual(new Uint8Array([0x02]));
    vi.setSystemTime(10_037);
    p.fire.message(new Uint8Array([0x03]));
    expect(h.rtts).toEqual([37]);
  });

  it('收到 ping 回 pong；pong 视为存活', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    const p = h.peers[0];
    p.fire.open();
    p.fire.message(new Uint8Array([0x02]));
    expect(p.sent.at(-1)).toEqual(new Uint8Array([0x03]));
    await vi.advanceTimersByTimeAsync(25_000);
    p.fire.message(new Uint8Array([0x03]));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.link.transport()).toBe('direct');
  });

  it('回前台探活：通道还通就保留，不拆不重新协商', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    const p = h.peers[0];
    p.fire.open();
    p.fire.message(new Uint8Array([0x03]));
    const sent = p.sent.length;
    h.link.probe();
    expect(p.sent.at(-1)).toEqual(new Uint8Array([0x02]));
    expect(p.sent.length).toBe(sent + 1);
    await vi.advanceTimersByTimeAsync(500);
    p.fire.message(new Uint8Array([0x03]));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.link.transport()).toBe('direct');
    expect(h.peers).toHaveLength(1);
    expect(h.signals.some((s) => s.type === 'direct-close')).toBe(false);
  });

  it('回前台探活：短时间没有回音就判死，切回中继', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    const p = h.peers[0];
    p.fire.open();
    p.fire.message(new Uint8Array([0x03]));
    h.link.probe();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.link.transport()).toBe('relay');
    expect(p.isClosed()).toBe(true);
  });

  it('已连接对端离线 → 静默回中继，恢复能力与在线后发起新一代协商', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    h.peers[0].fire.open();
    expect(h.resyncs()).toBe(1);

    h.link.peerGone();
    expect(h.peers[0].isClosed()).toBe(true);
    expect(h.link.transport()).toBe('relay');
    expect(h.transports).toEqual(['direct', 'relay']);
    expect(h.resyncs()).toBe(1);

    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    expect(h.peers).toHaveLength(2);
    expect(h.peers[1].calls).toEqual(['createOffer']);
    expect(h.signals.at(-1)).toEqual({ type: 'direct-offer', gen: 2, sdp: 'offer-sdp' });
  });

  it('网络变化：拆旧代、发 close、立刻新一代 offer', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    h.peers[0].fire.open();
    h.link.networkChange();
    await flush();
    expect(h.peers[0].isClosed()).toBe(true);
    expect(h.signals.slice(1)).toEqual([
      { type: 'direct-close', gen: 1 },
      { type: 'direct-offer', gen: 2, sdp: 'offer-sdp' },
    ]);
  });

  it('close() 后不再有任何定时器与信令', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    h.link.close();
    const n = h.signals.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.signals.length).toBe(n);
    expect(h.peers[0].isClosed()).toBe(true);
  });
});

describe('DirectLink 直连/中继比速', () => {
  async function openGuest() {
    const probes: number[] = [];
    const h = harness('guest', false, { onNeedRelayProbe: () => probes.push(1) });
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    return { h, probes };
  }

  it('打开后先测速，业务仍走中继', async () => {
    const { h, probes } = await openGuest();
    h.peers[0].fire.open();
    expect(probes).toEqual([1]);
    expect(h.link.transport()).toBe('relay');
    expect(h.transports).toEqual([]);
  });

  it('直连 RTT 明显差于中继 → 拆直连、钉中继、不重试', async () => {
    vi.setSystemTime(10_000);
    const { h } = await openGuest();
    const p = h.peers[0];
    p.fire.open();
    vi.setSystemTime(10_120);
    p.fire.message(new Uint8Array([0x03]));
    h.link.noteRelayRtt(40);
    expect(h.link.transport()).toBe('relay');
    expect(h.transports).toEqual([]);
    expect(h.signals.at(-1)).toEqual({ type: 'direct-close', gen: 1 });
    expect(p.isClosed()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.peers).toHaveLength(1);
  });

  it('直连不慢于中继 → 切到直连', async () => {
    vi.setSystemTime(10_000);
    const { h } = await openGuest();
    const p = h.peers[0];
    p.fire.open();
    vi.setSystemTime(10_020);
    p.fire.message(new Uint8Array([0x03]));
    h.link.noteRelayRtt(80);
    expect(h.link.transport()).toBe('direct');
    expect(h.transports).toEqual(['direct']);
  });

  it('测速超时且没有中继样本 → 仍切直连', async () => {
    const { h } = await openGuest();
    h.peers[0].fire.open();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.link.transport()).toBe('direct');
  });

  it('钉中继后网络变化才重新发 offer', async () => {
    vi.setSystemTime(10_000);
    const { h } = await openGuest();
    const p = h.peers[0];
    p.fire.open();
    vi.setSystemTime(10_120);
    p.fire.message(new Uint8Array([0x03]));
    h.link.noteRelayRtt(40);
    expect(h.signals.at(-1)).toEqual({ type: 'direct-close', gen: 1 });
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    expect(h.peers).toHaveLength(1);
    h.link.networkChange();
    await flush();
    expect(h.peers).toHaveLength(2);
    expect(h.signals.at(-1)).toEqual({ type: 'direct-offer', gen: 2, sdp: 'offer-sdp' });
  });
});

describe('DirectLink host', () => {
  it('收到 offer → 建 peer、回 answer；dc 打开 → direct', async () => {
    const h = harness('host');
    h.link.handleSignal({ type: 'direct-offer', gen: 1, sdp: 'offer-sdp' });
    await flush();
    expect(h.peers[0].calls).toEqual(['acceptOffer:offer-sdp']);
    expect(h.signals).toEqual([{ type: 'direct-answer', gen: 1, sdp: 'answer-sdp' }]);
    h.peers[0].fire.open();
    expect(h.link.transport()).toBe('direct');
  });

  it('已连接后访客重启的 gen=1 提议立刻顶掉旧通道', async () => {
    const h = harness('host');
    h.link.handleSignal({ type: 'direct-offer', gen: 1, sdp: 'a' });
    await flush();
    h.peers[0].fire.open();
    expect(h.link.transport()).toBe('direct');

    h.link.handleSignal({ type: 'direct-offer', gen: 1, sdp: 'b' });
    await flush();
    expect(h.peers[0].isClosed()).toBe(true);
    expect(h.peers[1].calls).toEqual(['acceptOffer:b']);
    expect(h.link.transport()).toBe('relay');
    h.peers[1].fire.open();
    expect(h.link.transport()).toBe('direct');
  });

  it('协商中页面重开：新的 gen=1 提议立刻得到应答，不等上一轮 15s 超时', async () => {
    const h = harness('host');
    h.link.handleSignal({ type: 'direct-offer', gen: 1, sdp: 'a' });
    await flush();
    h.link.handleSignal({ type: 'direct-offer', gen: 1, sdp: 'b' });
    await flush();
    expect(h.peers[0].isClosed()).toBe(true);
    expect(h.peers[1].calls).toEqual(['acceptOffer:b']);
    expect(h.signals).toHaveLength(2);
    // 上一轮的超时不能带走新一轮
    await vi.advanceTimersByTimeAsync(DIRECT_NEGOTIATE_TIMEOUT_MS - 1);
    expect(h.peers[1].isClosed()).toBe(false);
  });

  it('同一提议重复投递只处理一次：协商中、已连接、页面重开之后都一样', async () => {
    const h = harness('host');
    const old = { type: 'direct-offer', gen: 1, sdp: 'a' } as const;
    const oldRetry = { type: 'direct-offer', gen: 2, sdp: 'a2' } as const;
    const fresh = { type: 'direct-offer', gen: 1, sdp: 'b' } as const;
    h.link.handleSignal(old);
    h.link.handleSignal(old);
    h.link.handleSignal(oldRetry);
    h.link.handleSignal(fresh);
    await flush();
    expect(h.peers).toHaveLength(3);
    for (const late of [old, oldRetry, fresh]) h.link.handleSignal(late);
    h.peers[2].fire.open();
    for (const late of [old, oldRetry, fresh]) h.link.handleSignal(late);
    await flush();
    expect(h.peers).toHaveLength(3);
    expect(h.link.transport()).toBe('direct');
  });

  it('页面重开后，旧连接迟到的应答、候选、失败和关闭都不影响新连接', async () => {
    const h = harness('host');
    const settle: { resolve(sdp: string): void; reject(error: Error): void }[] = [];
    h.onPeer((p) => {
      p.peer.acceptOffer = () =>
        new Promise((resolve, reject) => {
          settle.push({ resolve, reject });
        });
    });
    for (const sdp of ['a', 'b', 'c']) {
      h.link.handleSignal({ type: 'direct-offer', gen: 1, sdp });
    }
    settle[0].resolve('answer-a');
    settle[1].reject(new Error('local description timeout'));
    h.peers[0].fire.ice({ candidate: HOST_6, sdpMid: '0' });
    h.peers[0].fire.open();
    h.peers[0].fire.close();
    await flush();
    expect(h.signals).toEqual([]);
    expect(h.link.transport()).toBe('relay');
    expect(h.peers[2].isClosed()).toBe(false);

    settle[2].resolve('answer-c');
    await flush();
    expect(h.signals).toEqual([{ type: 'direct-answer', gen: 1, sdp: 'answer-c' }]);
  });

  it('候选按 ufrag 归属当前提议：旧页面的丢掉，没带 ufrag 的照收', async () => {
    const h = harness('host');
    const offer = (ufrag: string) => `v=0\r\na=ice-ufrag:${ufrag}\r\na=ice-pwd:x\r\n`;
    const ice = (candidate: string) =>
      h.link.handleSignal({ type: 'direct-ice', gen: 1, candidate, sdpMid: '0' });
    h.link.handleSignal({ type: 'direct-offer', gen: 1, sdp: offer('OLD1') });
    h.link.handleSignal({ type: 'direct-offer', gen: 1, sdp: offer('NEW1') });
    ice(`${HOST_6} generation 0 ufrag OLD1 network-cost 999`);
    ice(`${HOST_6} generation 0 ufrag NEW1 network-cost 999`);
    ice(HOST_6);
    await flush();
    expect(h.peers[1].calls.filter((c) => c.startsWith('ice:'))).toEqual([
      `ice:${HOST_6} generation 0 ufrag NEW1 network-cost 999`,
      `ice:${HOST_6}`,
    ]);
    h.peers[1].fire.open();
    expect(h.diagnostics).toEqual([
      expect.stringContaining('direct aborted gen=1 end=superseded'),
      expect.stringMatching(
        /^direct open gen=1 .* remote\[host v4×0 v6×2 srflx v4×0 v6×0 nat=none\]$/
      ),
    ]);
  });

  it('更新的 offer 顶掉旧代；direct-close 释放', async () => {
    const h = harness('host');
    h.link.handleSignal({ type: 'direct-offer', gen: 1, sdp: 'a' });
    await flush();
    h.link.handleSignal({ type: 'direct-offer', gen: 2, sdp: 'b' });
    await flush();
    expect(h.peers[0].isClosed()).toBe(true);
    expect(h.peers[1].calls).toEqual(['acceptOffer:b']);
    h.link.handleSignal({ type: 'direct-close', gen: 2 });
    expect(h.peers[1].isClosed()).toBe(true);
    expect(h.link.transport()).toBe('relay');
  });

  it('已连接时网络变化 → 销毁对端并回中继，随后接受更高代提议', async () => {
    const h = harness('host');
    h.link.handleSignal({ type: 'direct-offer', gen: 1, sdp: 'a' });
    await flush();
    h.peers[0].fire.open();
    const resyncsBefore = h.resyncs();

    h.link.networkChange();
    expect(h.peers[0].isClosed()).toBe(true);
    expect(h.link.transport()).toBe('relay');
    expect(h.transports).toEqual(['direct', 'relay']);
    expect(h.resyncs() - resyncsBefore).toBe(1);

    h.link.handleSignal({ type: 'direct-offer', gen: 2, sdp: 'b' });
    await flush();
    expect(h.peers[1].calls).toEqual(['acceptOffer:b']);
  });

  it('工厂返回 null 时拒绝当前提议并允许后续更高代重试', async () => {
    const h = harness('host', true);
    h.link.handleSignal({ type: 'direct-offer', gen: 1, sdp: 'a' });
    await flush();
    expect(h.factoryIceServers).toHaveLength(1);
    expect(h.signals).toEqual([]);
    expect(h.link.transport()).toBe('relay');

    h.link.handleSignal({ type: 'direct-offer', gen: 2, sdp: 'b' });
    await flush();
    expect(h.factoryIceServers).toHaveLength(2);
    expect(h.signals).toEqual([]);
  });
});

describe('DirectLink 双 DataChannel (ctrl + bulk) 与独立拼帧', () => {
  it('大帧走 bulk 通道、小帧走 ctrl 通道；bulk 未就绪或背压时仅大帧回落，不阻塞 ctrl', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    const p = h.peers[0];
    p.setBulkOpen(true);
    p.fire.open();
    expect(h.link.transport()).toBe('direct');
    expect(h.link.hasBulk()).toBe(true);
    p.sent.length = 0; // 清掉心跳 ping

    const small = new Uint8Array(128).fill(1);
    const large = new Uint8Array(20_000).fill(2);
    expect(h.link.send(small)).toBe(true);
    expect(h.link.send(large, { bulk: true })).toBe(true);
    expect(p.sent.length).toBe(1);
    expect(p.sentBulk.length).toBeGreaterThan(1);

    // bulk 背压打满时，bulk 帧直接返回 false 让调用方退中继，不影响 ctrl 通道继续秒发
    p.setBulkBuffered(1_048_000);
    expect(h.link.send(large, { bulk: true })).toBe(false);
    expect(h.link.send(small)).toBe(true);
    expect(p.sent.length).toBe(2);

    // 旧对端（未开 bulk 通道）：bulk=true 时自动回落到 ctrl 通道，保持向后兼容
    p.setBulkOpen(false);
    p.setBulkBuffered(0);
    expect(h.link.hasBulk()).toBe(false);
    expect(h.link.send(large, { bulk: true })).toBe(true);
    expect(p.sent.length).toBeGreaterThan(2);
  });

  it('超过阈值的大帧在 bulk 就绪时自动走 bulk 通道，小帧仍走 ctrl', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    const p = h.peers[0];
    p.setBulkOpen(true);
    p.fire.open();
    p.sent.length = 0;

    expect(h.link.send(new Uint8Array(20_000).fill(5))).toBe(true);
    expect(p.sent).toHaveLength(0);
    expect(p.sentBulk.length).toBeGreaterThan(1);
  });

  it('ctrl 与 bulk 分片交错到达时互不污染各自拼帧器', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    const p = h.peers[0];
    p.fire.open();

    const bulkPayload = new Uint8Array(24_000).map((_, i) => (i + 7) & 0xff);
    const ctrlPayload = new Uint8Array(18_000).map((_, i) => (i + 3) & 0xff);
    const bulkChunks = encodeChunks(bulkPayload);
    const ctrlChunks = encodeChunks(ctrlPayload);
    expect(bulkChunks.length).toBeGreaterThan(1);
    expect(ctrlChunks.length).toBeGreaterThan(1);

    // bulk 先发第一片，中途插入整条 ctrl 帧，再发 bulk 末片
    p.fire.message(bulkChunks[0], 'bulk');
    for (const c of ctrlChunks) p.fire.message(c, 'ctrl');
    for (const c of bulkChunks.slice(1)) p.fire.message(c, 'bulk');

    expect(h.frames).toHaveLength(2);
    expect(h.frames[0]).toEqual(ctrlPayload);
    expect(h.frames[1]).toEqual(bulkPayload);
  });

  it('回前台 probe 默认在 600ms 内快速判死直连，缩短切回中继与重协商耗时', async () => {
    const h = harness('guest');
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    const p = h.peers[0];
    p.fire.open();
    expect(h.link.transport()).toBe('direct');

    expect(h.link.probe()).toBe(true);
    await vi.advanceTimersByTimeAsync(599);
    expect(h.link.transport()).toBe('direct');
    await vi.advanceTimersByTimeAsync(1);
    expect(h.link.transport()).toBe('relay');
  });
});

describe('DirectLink 回前台恢复', () => {
  async function connectedGuest(withProbe = false) {
    const probes: number[] = [];
    const h = harness('guest', false, withProbe ? { onNeedRelayProbe: () => probes.push(1) } : {});
    h.link.peerOnline(true);
    h.link.hostInfo({ capabilities: ['direct-v1'] });
    await flush();
    return { h, probes };
  }

  /** 首次打开照常测速：直连 17ms、中继 150ms → 切直连 */
  async function measuredFast() {
    const { h, probes } = await connectedGuest(true);
    vi.setSystemTime(10_000);
    h.peers[0].fire.open();
    vi.setSystemTime(10_017);
    h.peers[0].fire.message(new Uint8Array([0x03]));
    h.link.noteRelayRtt(150);
    expect(h.link.transport()).toBe('direct');
    return { h, probes };
  }

  it('回前台后直连随即断开 → 立刻发新一代 offer，不等 1.4–2.6s 退避', async () => {
    const { h } = await connectedGuest();
    h.peers[0].fire.open();
    h.link.resume();
    h.peers[0].fire.close();
    await flush();
    expect(h.link.transport()).toBe('relay');
    expect(h.signals.at(-1)).toEqual({ type: 'direct-offer', gen: 2, sdp: 'offer-sdp' });
    expect(h.diagnostics).toContain('direct-resume start phase=connected');
  });

  it('已在退避冷却中回前台 → 取消退避立刻重连，旧退避定时器不再多发一代', async () => {
    const { h } = await connectedGuest();
    h.peers[0].fire.open();
    h.peers[0].fire.close();
    await flush();
    expect(h.peers).toHaveLength(1);
    h.link.resume();
    await flush();
    expect(h.signals.at(-1)).toEqual({ type: 'direct-offer', gen: 2, sdp: 'offer-sdp' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.peers).toHaveLength(2);
  });

  it('中继未就绪时不把 offer 丢进死链；中继回来（peer-online）立刻发起', async () => {
    const { h } = await connectedGuest();
    h.peers[0].fire.open();
    h.link.peerOnline(false);
    h.link.resume();
    h.peers[0].fire.close();
    await flush();
    expect(h.signals.some((s) => s.type === 'direct-offer' && s.gen === 2)).toBe(false);
    h.link.peerOnline(true);
    await flush();
    expect(h.signals.at(-1)).toEqual({ type: 'direct-offer', gen: 2, sdp: 'offer-sdp' });
  });

  it('协商中中继掉线 → 中止本代；中继回来立刻重新协商，不空等 15s 超时', async () => {
    const { h } = await connectedGuest();
    expect(h.signals.at(-1)).toEqual({ type: 'direct-offer', gen: 1, sdp: 'offer-sdp' });
    h.link.peerOnline(false);
    expect(h.peers[0].isClosed()).toBe(true);
    h.link.peerOnline(true);
    await flush();
    expect(h.signals.at(-1)).toEqual({ type: 'direct-offer', gen: 2, sdp: 'offer-sdp' });
  });

  it('恢复且上次直连远快于中继 → 新通道一打开就切直连，不等中继 probe-ack', async () => {
    const { h, probes } = await measuredFast();
    h.link.resume();
    h.peers[0].fire.close();
    await flush();
    vi.setSystemTime(10_300);
    h.peers[1].fire.open();
    expect(h.link.transport()).toBe('direct');
    expect(h.transports).toEqual(['direct', 'relay', 'direct']);
    // 切过去后仍照常测一次中继，用于事后校验
    expect(probes).toHaveLength(2);
    expect(h.diagnostics.some((l) => /^direct-resume ok gen=2 \+\d+ms fast$/.test(l))).toBe(true);
  });

  it('恢复各阶段都留 trace：start → offer 发出 → answer 收到 → 通道 open → 切换，带距回前台毫秒数', async () => {
    const { h } = await measuredFast();
    vi.setSystemTime(20_000);
    h.link.resume();
    h.peers[0].fire.close();
    await flush();
    vi.setSystemTime(20_090);
    // 迟到的旧代 answer 不算本次恢复的阶段
    h.link.handleSignal({ type: 'direct-answer', gen: 1, sdp: 'stale' });
    vi.setSystemTime(20_150);
    h.link.handleSignal({ type: 'direct-answer', gen: 2, sdp: 'answer-sdp' });
    await flush();
    vi.setSystemTime(20_201);
    h.peers[1].fire.open();
    expect(h.diagnostics.filter((l) => l.startsWith('direct-resume'))).toEqual([
      'direct-resume start phase=connected',
      'direct-resume offer gen=2 +0ms',
      'direct-resume answer gen=2 +150ms',
      'direct-resume open gen=2 +201ms',
      'direct-resume ok gen=2 +201ms fast',
    ]);
  });

  it('不在恢复中的普通协商不打 direct-resume 阶段', async () => {
    const { h } = await connectedGuest();
    h.link.handleSignal({ type: 'direct-answer', gen: 1, sdp: 'answer-sdp' });
    await flush();
    h.peers[0].fire.open();
    expect(h.diagnostics.filter((l) => l.startsWith('direct-resume'))).toEqual([]);
  });

  it('快速恢复后实测直连变差 → 回退中继并钉住，不来回抖动', async () => {
    const { h } = await measuredFast();
    h.link.resume();
    h.peers[0].fire.close();
    await flush();
    vi.setSystemTime(20_000);
    h.peers[1].fire.open();
    expect(h.link.transport()).toBe('direct');
    vi.setSystemTime(20_200);
    h.peers[1].fire.message(new Uint8Array([0x03]));
    h.link.noteRelayRtt(40);
    expect(h.link.transport()).toBe('relay');
    expect(h.signals.at(-1)).toEqual({ type: 'direct-close', gen: 2 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.peers).toHaveLength(2);
  });

  it('回前台时直连仍显示已连通：短超时探活，没回音当场重协商，不等 WebRTC 自己报断', async () => {
    const { h } = await connectedGuest();
    h.peers[0].fire.open();
    h.peers[0].fire.message(new Uint8Array([0x03]));
    h.link.resume();
    await vi.advanceTimersByTimeAsync(250);
    expect(h.link.transport()).toBe('relay');
    expect(h.signals.at(-1)).toEqual({ type: 'direct-offer', gen: 2, sdp: 'offer-sdp' });
  });

  it('回前台探活有回音 → 保留旧通道不重协商，记 alive', async () => {
    const { h } = await connectedGuest();
    h.peers[0].fire.open();
    h.peers[0].fire.message(new Uint8Array([0x03]));
    h.link.resume();
    await vi.advanceTimersByTimeAsync(20);
    h.peers[0].fire.message(new Uint8Array([0x03]));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.link.transport()).toBe('direct');
    expect(h.peers).toHaveLength(1);
    expect(h.diagnostics.some((l) => /^direct-resume alive gen=1 \+20ms$/.test(l))).toBe(true);
  });

  it('探活只认本轮 ping 的 pong：退后台前那次心跳迟到的 pong、缓冲着的旧帧都不算判活', async () => {
    const { h } = await connectedGuest();
    // 打开即发心跳 ping，退后台前没等到 pong
    h.peers[0].fire.open();
    h.link.resume();
    await vi.advanceTimersByTimeAsync(8);
    // 唤醒时内核缓冲里攒着的旧数据帧与上一次心跳的 pong 一起冒出来
    h.peers[0].fire.message(encodeChunks(new Uint8Array([7, 7, 7]))[0]);
    h.peers[0].fire.message(new Uint8Array([0x03]));
    expect(h.diagnostics.some((l) => l.startsWith('direct-resume alive'))).toBe(false);
    // 没有历史往返时探活等满 600ms
    await vi.advanceTimersByTimeAsync(600);
    expect(h.link.transport()).toBe('relay');
    expect(h.signals.at(-1)).toEqual({ type: 'direct-offer', gen: 2, sdp: 'offer-sdp' });
  });

  it('迟到的旧 pong 不污染直连 RTT：往返按对应那次 ping 计', async () => {
    const { h } = await connectedGuest();
    vi.setSystemTime(30_000);
    h.peers[0].fire.open();
    vi.setSystemTime(40_000);
    h.link.resume();
    vi.setSystemTime(40_008);
    h.peers[0].fire.message(new Uint8Array([0x03]));
    vi.setSystemTime(40_016);
    h.peers[0].fire.message(new Uint8Array([0x03]));
    expect(h.rtts).toEqual([10_008, 16]);
    expect(h.link.rtt().directMs).toBe(16);
  });

  it('回前台被缓冲旧帧唤醒、旧通道随即报断：仍按回前台处理，中继就绪立刻走快速恢复，不退避', async () => {
    const { h } = await measuredFast();
    vi.setSystemTime(50_000);
    // 中继也旧了在换 socket：信令要等新中继进房
    h.link.peerOnline(false);
    h.link.resume();
    vi.setSystemTime(50_008);
    h.peers[0].fire.message(encodeChunks(new Uint8Array([1]))[0]);
    vi.setSystemTime(50_012);
    h.peers[0].fire.close();
    await flush();
    expect(h.link.transport()).toBe('relay');
    vi.setSystemTime(50_171);
    h.link.peerOnline(true);
    await flush();
    expect(h.signals.at(-1)).toEqual({ type: 'direct-offer', gen: 2, sdp: 'offer-sdp' });
    vi.setSystemTime(50_351);
    h.link.handleSignal({ type: 'direct-answer', gen: 2, sdp: 'answer-sdp' });
    await flush();
    vi.setSystemTime(50_400);
    h.peers[1].fire.open();
    expect(h.link.transport()).toBe('direct');
    expect(h.diagnostics.filter((l) => l.startsWith('direct-resume'))).toEqual([
      'direct-resume start phase=connected',
      'direct-resume offer gen=2 +171ms',
      'direct-resume answer gen=2 +351ms',
      'direct-resume open gen=2 +400ms',
      'direct-resume ok gen=2 +400ms fast',
    ]);
  });

  it('探活确认存活后旧通道又断（回前台窗口内）：照样立刻重连并走快速恢复', async () => {
    const { h } = await measuredFast();
    vi.setSystemTime(60_000);
    h.link.resume();
    vi.setSystemTime(60_020);
    h.peers[0].fire.message(new Uint8Array([0x03]));
    expect(h.diagnostics).toContain('direct-resume alive gen=1 +20ms');
    vi.setSystemTime(61_000);
    h.peers[0].fire.close();
    await flush();
    expect(h.signals.at(-1)).toEqual({ type: 'direct-offer', gen: 2, sdp: 'offer-sdp' });
    vi.setSystemTime(61_300);
    h.peers[1].fire.open();
    expect(h.link.transport()).toBe('direct');
    expect(h.diagnostics.at(-1)).toBe('direct-resume ok gen=2 +1300ms fast');
  });

  it('退后台前在用直连、只是没有中继样本 → 恢复时新通道一开就切，测速事后照做', async () => {
    const { h, probes } = await connectedGuest(true);
    h.peers[0].fire.open();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.link.transport()).toBe('direct');
    h.link.resume();
    h.peers[0].fire.close();
    await flush();
    h.peers[1].fire.open();
    expect(h.link.transport()).toBe('direct');
    expect(probes).toHaveLength(2);
    expect(h.diagnostics.some((l) => /^direct-resume ok gen=2 \+\d+ms fast$/.test(l))).toBe(true);
  });

  it('退后台前不在直连、也没有可比的历史 RTT → 恢复时仍先测速再切', async () => {
    const { h, probes } = await connectedGuest(true);
    h.peers[0].fire.open();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.link.transport()).toBe('direct');
    h.peers[0].fire.close();
    await flush();
    expect(h.link.transport()).toBe('relay');
    h.link.resume();
    await flush();
    h.peers[1].fire.open();
    expect(h.link.transport()).toBe('relay');
    expect(probes).toHaveLength(2);
  });

  it('恢复协商失败 → 静默留在中继、记 fail，之后按退避重试', async () => {
    const { h } = await connectedGuest();
    h.peers[0].fire.open();
    h.link.resume();
    h.peers[0].fire.close();
    await flush();
    const transports = [...h.transports];
    await vi.advanceTimersByTimeAsync(DIRECT_NEGOTIATE_TIMEOUT_MS);
    expect(h.link.transport()).toBe('relay');
    expect(h.transports).toEqual(transports);
    expect(h.diagnostics.some((l) => /^direct-resume fail gen=2 \+\d+ms$/.test(l))).toBe(true);
    // 失败后走正常退避：不会立刻再发一代
    await flush();
    expect(h.peers).toHaveLength(2);
  });

  it('回前台很久之后才断开 → 按普通断开退避', async () => {
    const { h } = await connectedGuest();
    h.peers[0].fire.open();
    h.link.resume();
    // 先回打开时那次心跳，再回探活
    h.peers[0].fire.message(new Uint8Array([0x03]));
    h.peers[0].fire.message(new Uint8Array([0x03]));
    await vi.advanceTimersByTimeAsync(30_000);
    h.peers[0].fire.message(new Uint8Array([0x03]));
    h.peers[0].fire.close();
    await flush();
    expect(h.peers).toHaveLength(1);
  });

  it('rtt() 暴露最近一次直连与中继 E2E 往返', async () => {
    const { h } = await measuredFast();
    expect(h.link.rtt()).toEqual({ directMs: 17, relayMs: 150 });
  });
});
