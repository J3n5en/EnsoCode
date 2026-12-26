import {
  type DirectPeer,
  encodeRevocationCloseReason,
  FOREGROUND_STALE_HIDDEN_MS,
  fromBase64Url,
  openFrame,
  type PairedDevice,
  type PhoneToHost,
  sealFrame,
  signRevocationProof,
} from '@enso/pair';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ClientEvents, PairClient } from './client';

const heartbeatMock = vi.hoisted(() => ({
  probe: vi.fn(),
  setIntervalMs: vi.fn(),
  onDead: null as (() => void) | null,
}));
vi.mock('@enso/pair', async (original) => ({
  ...(await original<typeof import('@enso/pair')>()),
  sealFrame: vi.fn(async (_key: unknown, payload: unknown) =>
    new TextEncoder().encode(JSON.stringify(payload))
  ),
  openFrame: vi.fn(async (_key: unknown, frame: Uint8Array) =>
    JSON.parse(new TextDecoder().decode(frame))
  ),
  attachHeartbeat: (_ws: unknown, onDead: () => void) => {
    heartbeatMock.onDead = onDead;
    return {
      stop() {},
      probe: heartbeatMock.probe,
      setIntervalMs: heartbeatMock.setIntervalMs,
    };
  },
}));

class Socket {
  static all: Socket[] = [];
  readyState = 0;
  binaryType = '';
  url: string;
  transportKind?: 'ws' | 'quic';
  transportDetail?: string;
  onopen?: () => void;
  onclose?: (event: { code: number; reason: string }) => void;
  onmessage?: (event: { data: ArrayBuffer | string }) => void;
  sent: PhoneToHost[] = [];
  lanes: Array<{ frame: PhoneToHost; lane: 'ctrl' | 'bulk' }> = [];
  constructor(url = '') {
    this.url = url;
    Socket.all.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  send(frame: ArrayBuffer) {
    const parsed = JSON.parse(new TextDecoder().decode(frame)) as PhoneToHost & {
      replay?: unknown;
    };
    delete parsed.replay;
    this.sent.push(parsed);
  }
  sendOnLane(frame: ArrayBuffer, lane: 'ctrl' | 'bulk') {
    const parsed = JSON.parse(new TextDecoder().decode(frame)) as PhoneToHost & {
      replay?: unknown;
    };
    delete parsed.replay;
    this.sent.push(parsed);
    this.lanes.push({ frame: parsed, lane });
  }
  receive(payload: unknown) {
    this.onmessage?.({ data: new TextEncoder().encode(JSON.stringify(payload)).buffer });
  }
  receiveControl(control: unknown) {
    this.onmessage?.({ data: JSON.stringify(control) });
  }
  close(code = 1000, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

const device: PairedDevice = {
  pairId: 'desktop-a',
  token: 'token',
  contentKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  relayUrl: 'https://relay.test',
  deviceName: 'Desktop',
  pairedAt: 1,
};

async function settle() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

function liveDirectPeer(onSend: (bytes: Uint8Array) => void = () => {}) {
  let onOpen = (): void => {};
  let onMessage = (_bytes: Uint8Array): void => {};
  let onClose = (): void => {};
  const peer: DirectPeer = {
    createOffer: async () => 'offer-sdp',
    acceptOffer: async () => 'answer-sdp',
    acceptAnswer: async () => {},
    addIceCandidate: async () => {},
    onIceCandidate: () => () => {},
    onOpen: (cb) => {
      onOpen = cb;
      return () => {};
    },
    onMessage: (cb) => {
      onMessage = cb;
      return () => {};
    },
    onClose: (cb) => {
      onClose = cb;
      return () => {};
    },
    send: (bytes) => {
      onSend(bytes);
      return true;
    },
    close() {},
  };
  return {
    peer,
    fireOpen: () => onOpen(),
    fireMessage: (b: Uint8Array) => onMessage(b),
    fireClose: () => onClose(),
  };
}

beforeEach(() => {
  Socket.all = [];
  heartbeatMock.probe.mockReset();
  heartbeatMock.setIntervalMs.mockReset();
  heartbeatMock.onDead = null;
  vi.mocked(sealFrame).mockImplementation(async (_key: unknown, payload: unknown) =>
    new TextEncoder().encode(JSON.stringify(payload))
  );
  vi.mocked(openFrame).mockImplementation(async (_key: unknown, frame: Uint8Array) =>
    JSON.parse(new TextDecoder().decode(frame))
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe('PairClient', () => {
  const makeClient = (
    events: Partial<ClientEvents> = {},
    directFactory: (() => DirectPeer) | null = null
  ) => {
    const states: string[] = [];
    const onState = vi.fn((s: Parameters<ClientEvents['onState']>[0]) => {
      states.push(s);
      events.onState?.(s);
    });
    const client = new PairClient(
      device,
      {
        ...events,
        onState,
      },
      directFactory,
      (opts) => new Socket(opts.wsUrl) as never
    );
    return { client, states, onState };
  };

  it('connects immediately without async cache wait and primes desk snapshot once', async () => {
    const { client, states } = makeClient();
    client.connect();
    expect(Socket.all).toHaveLength(1);
    expect(states).toEqual(['connecting']);

    const ws = Socket.all[0]!;
    ws.open();
    await settle();
    expect(ws.sent.filter((m) => m.type === 'snapshot')).toHaveLength(1);
    expect(ws.sent[0]).toMatchObject({ type: 'snapshot', desk: true });

    ws.receiveControl({ type: 'host-online', relayEpoch: 'ep1', relaySeq: 0 });
    await settle();
    expect(states).toEqual(['connecting', 'online']);
    expect(ws.sent.filter((m) => m.type === 'snapshot')).toHaveLength(1);

    ws.receiveControl({ type: 'host-online', relayEpoch: 'ep2', relaySeq: 0 });
    await settle();
    expect(ws.sent.filter((m) => m.type === 'snapshot')).toHaveLength(2);
    client.close();
  });

  it('handles host-info capabilities (frame-v2 & remoteDesktop), push-config, and remote frames', async () => {
    const onRemoteDesktop = vi.fn();
    const onPushConfig = vi.fn();
    const onRemoteFrame = vi.fn();
    const { client } = makeClient({ onRemoteDesktop, onPushConfig, onRemoteFrame });
    client.connect();
    const ws = Socket.all[0]!;
    ws.open();
    ws.receiveControl({ type: 'host-online' });
    ws.receive({
      type: 'host-info',
      hostname: 'mac',
      appVersion: '1.0.0',
      capabilities: ['frame-v2'],
      remoteDesktop: true,
    });
    ws.receive({ type: 'push-config', vapidPublicKey: 'vapid-key' });
    ws.receive({ type: 'rpc-event', cid: 'c1', ch: 'test', args: [], seq: 1 });
    await settle();

    expect(client.hostV2).toBe(true);
    expect(onRemoteDesktop).toHaveBeenCalledWith(true);
    expect(onPushConfig).toHaveBeenCalledWith('vapid-key');
    expect(onRemoteFrame).toHaveBeenCalledWith({
      type: 'rpc-event',
      cid: 'c1',
      ch: 'test',
      args: [],
      seq: 1,
    });
    client.close();
  });

  it('rejects unsigned/forged revoked frames without wiping pairing', async () => {
    vi.useFakeTimers();
    const { client, states } = makeClient();
    client.connect();
    const ws1 = Socket.all[0]!;
    ws1.open();
    ws1.receiveControl({ type: 'host-online', relayEpoch: 'ep-auth', relaySeq: 0 });
    await settle();

    // 1. 裸明文 { type: 'revoked' } 被拒绝，不进入 unauthorized
    ws1.receiveControl({ type: 'revoked' });
    await settle();
    expect(states).not.toContain('unauthorized');

    // 2. 伪造 MAC 的撤销帧被拒绝
    ws1.receiveControl({
      type: 'revoked',
      proof: {
        pairId: device.pairId,
        nonce: client.sessionNonce(),
        mac: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      },
    });
    await settle();
    expect(states).not.toContain('unauthorized');

    // 3. 跨会话重放（错误 nonce）的合法密钥签名被拒绝
    const key = fromBase64Url(device.contentKey);
    const staleProof = await signRevocationProof(key, device.pairId, 'stale-other-session-nonce');
    ws1.receiveControl({ type: 'revoked', proof: staleProof });
    await settle();
    expect(states).not.toContain('unauthorized');
    client.close();
  });

  it('reports an invalid pairing and stops reconnecting when the relay rejects the token with 1008', async () => {
    vi.useFakeTimers();
    const { client, states } = makeClient();
    client.connect();
    const ws1 = Socket.all[0]!;
    ws1.open();
    // 桌面解绑时手机不在线：中继先接受连接再以裸 1008 关闭，没有任何签名证明
    ws1.close(1008, 'revoked');
    await settle();
    vi.advanceTimersByTime(60_000);

    expect(states.at(-1)).toBe('unauthorized');
    expect(Socket.all).toHaveLength(1);
    client.close();
  });

  it('accepts cryptographically signed revocation (control, E2E frame, and WS 1008 close reason) and stops on replaced (4001)', async () => {
    const key = fromBase64Url(device.contentKey);

    // 1. 合法签名的控制帧 + 紧随其后的 WS 1008 关闭（异步校验竞态安全）
    const a = makeClient();
    a.client.connect();
    const wsA = Socket.all[0]!;
    wsA.open();
    const proofA = await signRevocationProof(key, device.pairId, a.client.sessionNonce());
    wsA.receiveControl({ type: 'revoked', proof: proofA });
    wsA.close(1008, 'revoked');
    await vi.waitFor(() => expect(a.states).toContain('unauthorized'));
    a.client.connect();
    expect(Socket.all).toHaveLength(1);

    // 2. 合法签名的 E2E 撤销帧
    const b = makeClient();
    b.client.connect();
    const wsB = Socket.all[1]!;
    wsB.open();
    const proofB = await signRevocationProof(key, device.pairId, b.client.sessionNonce());
    wsB.receive({ type: 'revoked', proof: proofB });
    await vi.waitFor(() => expect(b.states).toContain('unauthorized'));
    b.client.connect();
    expect(Socket.all).toHaveLength(2);

    // 3. 携带合法紧凑撤销证明的 WS 1008 Close Reason
    const c = makeClient();
    c.client.connect();
    const wsC = Socket.all[2]!;
    wsC.open();
    const proofC = await signRevocationProof(key, device.pairId, c.client.sessionNonce());
    wsC.close(1008, encodeRevocationCloseReason(proofC));
    await vi.waitFor(() => expect(c.states).toContain('unauthorized'));
    c.client.connect();
    expect(Socket.all).toHaveLength(3);

    // 4. 4001 replaced 照常停链
    const d = makeClient();
    d.client.connect();
    Socket.all[3]!.open();
    Socket.all[3]!.close(4001, 'replaced');
    expect(d.states).toContain('replaced');
    d.client.connect();
    expect(Socket.all).toHaveLength(4);
  });

  it('tracks relayEpoch and relaySeq and sends resume query on reconnect', async () => {
    vi.useFakeTimers();
    const { client } = makeClient();
    client.connect();
    const ws1 = Socket.all[0]!;
    ws1.open();
    ws1.receiveControl({ type: 'host-online', relayEpoch: 'ep-1', relaySeq: 5 });
    ws1.receive({ type: 'push-config', vapidPublicKey: 'k' });
    ws1.receive({ type: 'push-config', vapidPublicKey: 'k2' });
    await settle();
    expect(client.diagnostics()).toMatchObject({ relayEpoch: 'ep-1', relaySeq: 7 });

    ws1.close(1006);
    vi.advanceTimersByTime(2_000);
    expect(Socket.all).toHaveLength(2);
    expect(Socket.all[1]!.url).toContain('relayEpoch=ep-1&sinceRelaySeq=7');
    client.close();
  });

  it('replaces stale socket after long background hide and probes short hides', () => {
    vi.useFakeTimers();
    const { client } = makeClient();
    client.connect();
    const ws1 = Socket.all[0]!;
    ws1.open();

    client.conceal();
    vi.advanceTimersByTime(1_000);
    client.nudge('visibility');
    expect(Socket.all).toHaveLength(1);
    expect(heartbeatMock.probe).toHaveBeenCalledTimes(1);

    client.conceal();
    vi.advanceTimersByTime(FOREGROUND_STALE_HIDDEN_MS + 1_000);
    client.nudge('visibility');
    expect(Socket.all).toHaveLength(2);
    client.close();
  });

  it('drops oversized frames locally and notifies onCommandRejected', async () => {
    const onCommandRejected = vi.fn();
    const { client } = makeClient({ onCommandRejected });
    client.connect();
    const ws = Socket.all[0]!;
    ws.open();
    await settle();
    ws.sent = [];

    client.send({
      type: 'rpc-send',
      cid: 'c1',
      id: 1,
      ch: 'big',
      args: ['x'.repeat(1_050_000)],
    });
    await settle();
    expect(onCommandRejected).toHaveBeenCalledWith('rpc-send', 'frame over relay limit');
    expect(ws.sent).toHaveLength(0);
    client.close();
  });

  it('routes bulk frames to relay bulk lane when direct has no bulk channel', async () => {
    const { peer } = liveDirectPeer();
    const { client } = makeClient({}, () => peer);
    client.connect();
    const ws = Socket.all[0]!;
    ws.open();
    await settle();
    ws.lanes = [];

    client.send({ type: 'part', pid: 'p1', index: 0, total: 1, data: 'abc' }, { bulk: true });
    await settle();
    expect(ws.lanes).toHaveLength(1);
    expect(ws.lanes[0]?.lane).toBe('bulk');
    client.close();
  });

  describe('回前台直连恢复', () => {
    async function directClient(measure: boolean) {
      vi.useFakeTimers();
      const peers: ReturnType<typeof liveDirectPeer>[] = [];
      const trace: string[] = [];
      const { client, onState } = makeClient(
        { onDirectDiagnostic: (line) => trace.push(line) },
        () => {
          const live = liveDirectPeer();
          peers.push(live);
          return live.peer;
        }
      );
      client.connect();
      const socket = Socket.all[0]!;
      socket.open();
      socket.receiveControl({ type: 'host-online' });
      socket.receive({ type: 'host-info', capabilities: ['direct-v1'], iceServers: [] });
      await settle();
      vi.setSystemTime(10_000);
      peers[0]!.fireOpen();
      await settle();
      vi.setSystemTime(10_017);
      peers[0]!.fireMessage(new Uint8Array([0x03]));
      if (measure) {
        const probe = socket.sent.filter((item) => item.type === 'probe').at(-1);
        if (probe?.type !== 'probe') throw new Error('missing probe');
        vi.setSystemTime(10_150);
        socket.receive({ type: 'probe-ack', nonce: probe.nonce });
        await settle();
      } else {
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(client.transport()).toBe('direct');
      return { client, socket, peers, trace, onState };
    }
    const offers = (socket: Socket, gen: number) =>
      socket.sent.filter((item) => item.type === 'direct-offer' && item.gen === gen);

    const presence = { type: 'presence', visible: true } as const;
    /** 直连还在时中继重连；桌面侧的 replay-hello 由用例决定给不给 */
    async function relayRejoin(
      { socket, peers }: Awaited<ReturnType<typeof directClient>>,
      hello: boolean
    ) {
      socket.receiveControl({ type: 'host-online' });
      peers[0]!.fireMessage(new Uint8Array([0x03]));
      if (hello) socket.receive({ type: 'replay-hello' });
      await settle();
    }

    it('桌面没回 replay-hello：不扣留请求，保护期内照旧走中继，3s 后走直连', async () => {
      const setup = await directClient(true);
      const { client, socket } = setup;
      await relayRejoin(setup, false);
      client.send(presence);
      await settle();
      expect(socket.sent).toContainEqual(presence);

      await vi.advanceTimersByTimeAsync(3_000);
      const relayed = socket.sent.length;
      client.send(presence);
      await settle();
      expect(socket.sent).toHaveLength(relayed);
      client.close();
    });

    it('切换前的回执丢了：扣下的请求半秒后按原路从中继发出', async () => {
      const setup = await directClient(true);
      const { client, socket } = setup;
      await relayRejoin(setup, true);
      client.send(presence);
      await settle();
      expect(socket.sent).not.toContainEqual(presence);
      await vi.advanceTimersByTimeAsync(500);
      expect(socket.sent.filter((item) => item.type === 'presence')).toEqual([presence]);
      client.close();
    });

    it('切换途中退后台：扣下的请求与紧接着的不可见上报立即按序发出', async () => {
      const setup = await directClient(true);
      const { client, socket } = setup;
      await relayRejoin(setup, true);
      client.send(presence);
      await settle();
      client.conceal();
      client.send({ type: 'presence', visible: false });
      await settle();
      expect(socket.sent.filter((item) => item.type === 'presence')).toEqual([
        presence,
        { type: 'presence', visible: false },
      ]);
      client.close();
    });

    it('中继在重拨时直连断开：新中继 host-online 当下就发 offer，不再等 1.4–2.6s 退避', async () => {
      const { client, socket, peers, onState } = await directClient(false);
      onState.mockClear();
      client.conceal();
      await vi.advanceTimersByTimeAsync(5_000);
      socket.close();
      client.nudge('visibility');
      peers[0]!.fireClose();
      await settle();
      expect(client.transport()).toBe('relay');
      const next = Socket.all.at(-1)!;
      expect(next).not.toBe(socket);
      expect(offers(socket, 2)).toHaveLength(0);

      next.open();
      next.receiveControl({ type: 'host-online' });
      await settle();
      expect(offers(next, 2)).toHaveLength(1);
      expect(onState).not.toHaveBeenCalledWith('host-offline');
      client.close();
    });

    it('中继还活着：回前台直连断开立刻经中继发 offer，与中继探活并行', async () => {
      const { client, socket, peers, trace } = await directClient(false);
      client.conceal();
      await vi.advanceTimersByTimeAsync(5_000);
      client.nudge('visibility');
      expect(heartbeatMock.probe).toHaveBeenCalled();
      peers[0]!.fireClose();
      await settle();
      expect(offers(socket, 2)).toHaveLength(1);
      expect(trace).toContain('direct-resume start phase=connected');
      client.close();
    });

    it('恢复时上次直连远快于中继：新通道一开就切直连，跳过测速', async () => {
      const { client, socket, peers, trace } = await directClient(true);
      client.conceal();
      await vi.advanceTimersByTimeAsync(5_000);
      client.nudge('visibility');
      peers[0]!.fireClose();
      await settle();
      expect(offers(socket, 2)).toHaveLength(1);
      peers[1]!.fireOpen();
      await settle();
      expect(client.transport()).toBe('direct');
      expect(trace.some((line) => /^direct-resume ok gen=2 \+\d+ms fast$/.test(line))).toBe(true);
      client.close();
    });

    it('后台不久（中继不算旧链）、直连已静默死掉：回前台照样探活直连，几百毫秒内重协商', async () => {
      const { client, socket } = await directClient(false);
      client.conceal();
      await vi.advanceTimersByTimeAsync(5_000);
      client.nudge('visibility');
      await vi.advanceTimersByTimeAsync(300);
      expect(client.transport()).toBe('relay');
      expect(offers(socket, 2)).toHaveLength(1);
      client.close();
    });

    it('一次回前台接连来 visible / native-fg / focus：只算一次恢复，不重置计时', async () => {
      const { client, trace } = await directClient(false);
      client.conceal();
      await vi.advanceTimersByTimeAsync(5_000);
      client.nudge('visibility');
      await vi.advanceTimersByTimeAsync(1_000);
      client.nudge('visibility');
      await vi.advanceTimersByTimeAsync(2_500);
      client.nudge('visibility');
      expect(trace.filter((line) => line.startsWith('direct-resume start'))).toEqual([
        'direct-resume start phase=connected',
      ]);
      client.close();
    });

    it('恢复失败：静默留在中继，不报 offline/host-offline，也不立刻重试抖动', async () => {
      const { client, socket, peers, trace, onState } = await directClient(false);
      client.conceal();
      await vi.advanceTimersByTimeAsync(5_000);
      client.nudge('visibility');
      peers[0]!.fireClose();
      await settle();
      onState.mockClear();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(client.transport()).toBe('relay');
      expect(onState).not.toHaveBeenCalledWith('offline');
      expect(onState).not.toHaveBeenCalledWith('host-offline');
      expect(trace.some((line) => /^direct-resume fail gen=2 \+\d+ms$/.test(line))).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(offers(socket, 3)).toHaveLength(0);
      client.close();
    });

    it('认证不降级：恢复必须走新一轮经中继 E2E 的协商，旧通道再触发 open 也不会被复用', async () => {
      const { client, socket, peers } = await directClient(true);
      client.conceal();
      await vi.advanceTimersByTimeAsync(5_000);
      client.nudge('visibility');
      peers[0]!.fireClose();
      await settle();
      peers[0]!.fireOpen();
      await settle();
      expect(client.transport()).toBe('relay');
      expect(peers).toHaveLength(2);
      expect(offers(socket, 2)).toHaveLength(1);
      socket.receive({ type: 'direct-answer', gen: 1, sdp: 'stale' });
      await settle();
      expect(client.transport()).toBe('relay');
      client.close();
    });

    it('诊断带直连与中继 E2E 往返，便于对比', async () => {
      const { client } = await directClient(true);
      expect(client.diagnostics()).toMatchObject({ directRttMs: 17, relayRttMs: 150 });
      client.close();
    });

    it('记录心跳超时、后台 POSIX 53 中止、网络切换与主动关闭等结构化断链事件', async () => {
      vi.useFakeTimers();
      const drops: Array<{ cause: string; transport: string; posixError?: number }> = [];
      const { client } = makeClient({
        onLinkDrop: (drop) => drops.push(drop),
      });
      client.connect();
      const ws1 = Socket.all[0]!;
      ws1.transportKind = 'quic';
      ws1.open();

      // 1. iOS 后台冻结 POSIX 53 ECONNABORTED
      ws1.close(1006, 'read-hdr:cause=background-abort,posix=53,detail=ECONNABORTED');
      expect(drops.at(-1)).toMatchObject({
        cause: 'background-abort',
        transport: 'quic',
        posixError: 53,
      });

      // 2. 重连后心跳超时
      await vi.advanceTimersByTimeAsync(2_000);
      const ws2 = Socket.all[1]!;
      ws2.open();
      heartbeatMock.onDead?.();
      expect(drops.at(-1)).toMatchObject({ cause: 'heartbeat', transport: 'wss' });

      // 3. 重连后网络切换主动换链
      await vi.advanceTimersByTimeAsync(3_000);
      const ws3 = Socket.all[2]!;
      ws3.open();
      client.nudge('network-change');
      expect(drops.at(-1)).toMatchObject({ cause: 'network-change', transport: 'wss' });

      // 4. 主动关闭
      client.close();
      expect(drops.at(-1)).toMatchObject({ cause: 'client', transport: 'wss' });
    });
  });
});
