import type {
  DirectPeer,
  DirectPeerFactory,
  HostToRemote,
  RelaySocketFactory,
  RemoteToHost,
} from '@enso/pair';
import { toBase64Url } from '@enso/pair';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PairClient } from '../../../packages/phone/src/client';

/**
 * 真实 PairClient ↔ 真实 pairHost，加密、防重放、DirectLink 都用真的；
 * 只把中继和 WebRTC 换成带延迟的本机替身。
 */
const RELAY_LEG_MS = 20;
const DIRECT_LEG_MS = 3;
const DIRECT_OPEN_MS = 60;
/** 远小于 3 秒兜底：超过它还在走中继，就是在白等固定时间 */
const PROMPT_MS = 1_500;
const PAIR_ID = 'pair-1';

type Handler<T> = ((event: T) => void) | null;

class RelayEnd {
  readyState = 0;
  binaryType = '';
  onopen: Handler<void> = null;
  onmessage: Handler<{ data: string | ArrayBuffer }> = null;
  onclose: Handler<{ code: number; reason: string }> = null;
  onerror: Handler<void> = null;
  constructor(private forward: (data: ArrayBuffer) => void) {}
  send(data: ArrayBuffer): void {
    if (this.readyState === 1) this.forward(data);
  }
  deliver(data: string | ArrayBuffer): void {
    if (this.readyState === 1) this.onmessage?.({ data });
  }
  close(code = 1000): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason: '' });
  }
}

/** 单房间中继：先通知手机 host-online，再通知桌面 peer-joined，两侧各自保序 */
class FakeRelay {
  host: RelayEnd | null = null;
  guest: RelayEnd | null = null;
  uplinkFrames = 0;
  downlinkFrames = 0;
  /** peer-joined 在桌面那段路上多耽搁的时间；后面的手机帧排在它后面 */
  hostLagMs = 0;
  /** 手机发出的每一帧；holdUplink 时只记不送，之后由测试补投，模拟迟到 */
  uplink: ArrayBuffer[] = [];
  holdUplink = false;

  private toHost(data: string | ArrayBuffer): void {
    const target = this.host;
    setTimeout(() => target?.deliver(data), RELAY_LEG_MS + this.hostLagMs);
  }
  private toGuest(data: string | ArrayBuffer): void {
    const target = this.guest;
    setTimeout(() => target?.deliver(data), RELAY_LEG_MS);
  }
  joinHost(): RelayEnd {
    const end = new RelayEnd((data) => {
      this.downlinkFrames++;
      setTimeout(() => this.toGuest(data), RELAY_LEG_MS);
    });
    end.readyState = 1;
    this.host = end;
    return end;
  }
  joinGuest(): RelayEnd {
    const end = new RelayEnd((data) => {
      this.uplinkFrames++;
      this.uplink.push(data);
      if (this.holdUplink) return;
      setTimeout(() => this.toHost(data), RELAY_LEG_MS);
    });
    setTimeout(() => {
      if (end.readyState !== 0) return;
      this.guest = end;
      end.readyState = 1;
      end.onopen?.();
      this.toGuest(JSON.stringify({ type: 'host-online' }));
      this.toHost(JSON.stringify({ type: 'peer-joined' }));
    }, RELAY_LEG_MS);
    return end;
  }
}

class FakePeer implements DirectPeer {
  remote: FakePeer | null = null;
  opened = false;
  closed = false;
  private open = (): void => {};
  private message = (_bytes: Uint8Array): void => {};
  private closeCb = (): void => {};
  constructor(
    private net: FakeDirectNet,
    readonly id: string
  ) {}
  createOffer = async (): Promise<string> => this.id;
  acceptOffer = async (sdp: string): Promise<string> => {
    this.remote = this.net.peers.get(sdp) ?? null;
    if (this.remote) this.remote.remote = this;
    return this.id;
  };
  acceptAnswer = async (): Promise<void> => {
    setTimeout(() => {
      for (const peer of [this.remote, this]) {
        if (!peer || peer.closed) continue;
        peer.opened = true;
        peer.open();
      }
    }, this.net.openMs);
  };
  addIceCandidate = async (): Promise<void> => {};
  onIceCandidate = () => () => {};
  onOpen = (cb: () => void) => {
    this.open = cb;
    return () => {};
  };
  onMessage = (cb: (bytes: Uint8Array) => void) => {
    this.message = cb;
    return () => {};
  };
  onClose = (cb: () => void) => {
    this.closeCb = cb;
    return () => {};
  };
  send = (bytes: Uint8Array): boolean => {
    if (!this.opened || this.closed) return false;
    const target = this.remote;
    if (!this.net.silent) {
      setTimeout(() => {
        if (target && !target.closed) target.message(bytes);
        else this.net.lost++;
      }, DIRECT_LEG_MS);
    }
    return true;
  };
  drop(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeCb();
  }
  close = (): void => {
    if (this.closed) return;
    this.closed = true;
    // 没打通之前对面收不到关闭，只能等自己的协商超时
    if (!this.opened) return;
    const target = this.remote;
    setTimeout(() => target?.drop(), DIRECT_LEG_MS);
  };
}

class FakeDirectNet {
  peers = new Map<string, FakePeer>();
  openMs = DIRECT_OPEN_MS;
  /** 半开：通道显示打开，但什么都送不到对面 */
  silent = false;
  /** 已交给通道、但通道断开而没送到的帧数 */
  lost = 0;
  factory: DirectPeerFactory = () => {
    const peer = new FakePeer(this, `sdp-${this.peers.size + 1}`);
    this.peers.set(peer.id, peer);
    return peer;
  };
  breakAll(): void {
    for (const peer of this.peers.values()) peer.drop();
  }
}

const sim = vi.hoisted(() => ({
  relay: null as unknown as { joinHost(): unknown },
  direct: null as unknown as { factory: (servers: never[]) => unknown },
}));
const contentKey = toBase64Url(new Uint8Array(32).fill(9));

vi.mock('@enso/pair', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@enso/pair')>()),
  attachHeartbeat: () => ({ stop: vi.fn(), probe: vi.fn(), setIntervalMs: vi.fn() }),
}));
vi.mock('electron', () => ({
  app: { getVersion: () => 'test' },
  powerMonitor: { on: vi.fn() },
  powerSaveBlocker: { start: vi.fn(() => 1), stop: vi.fn() },
}));
vi.mock('./agentHost', () => ({ requestSnapshot: vi.fn(), setPinnedSessions: vi.fn() }));
vi.mock('./macosSystemSleepAssertion', () => ({
  MacosSystemSleepAssertion: class {
    start(): void {}
    stop(): void {}
  },
}));
vi.mock('./notifications', () => ({ readNotifyMainAgentOnly: () => false }));
vi.mock('./pairDirectConfig', () => ({ PAIR_DIRECT_ENABLED: true, PAIR_STUN_SERVERS: [] }));
vi.mock('./pairDirectPeer', () => ({
  isDirectPeerAvailable: () => true,
  mainDirectPeerFactory: (servers: never[]) => sim.direct.factory(servers),
  preloadDirectPeer: () => Promise.resolve(),
}));
vi.mock('./pairNetworkWatch', () => ({ startPairNetworkWatch: () => vi.fn() }));
vi.mock('./pairRelayLookup', () => ({ seedRelayHostCache: vi.fn() }));
vi.mock('./pairRelayOpen', () => ({
  openPairRelayWebSocket: () => Promise.resolve(sim.relay.joinHost()),
}));
vi.mock('./pairStore', () => ({
  isSecureStorageAvailable: () => true,
  loadDevices: () => [
    {
      pairId: PAIR_ID,
      token: 'token-1',
      contentKey,
      deviceName: 'phone',
      relayUrl: 'https://relay.example.com',
      pairedAt: 1,
    },
  ],
  loadRelayHostCache: () => null,
  loadRelaySettings: () => ({ relayUrl: null, allowSelfSigned: false }),
  loadRelayUrl: () => null,
  renameDevice: (devices: unknown) => devices,
  saveDevices: vi.fn(),
  saveRelayUrl: vi.fn(),
  upsertDevice: (devices: unknown) => devices,
}));
vi.mock('./pushNotifier', () => ({
  buildPushPayload: () => null,
  clearPushSubscription: vi.fn(),
  getVapidPublicKey: () => '',
  hasPushSubscription: () => false,
  sendPush: vi.fn(),
  setPushSubscription: vi.fn(),
}));

import { startPairHost, stopPairHost } from './pairHost';
import { type RemoteLink, setRemoteHostHooks } from './remoteRenderer/hostHooks';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('中继重连后的直连切换（真实手机端 ↔ 真实电脑端）', () => {
  let relay: FakeRelay;
  let direct: FakeDirectNet;
  let client: PairClient;
  let online: number;
  let hostReceived: number[];
  let phoneReceived: number[];
  let results: Map<number, () => void>;
  let nextId: number;
  let hostLink: RemoteLink | null;
  let eventsReceived: number[];

  beforeEach(() => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    relay = new FakeRelay();
    direct = new FakeDirectNet();
    sim.relay = relay;
    sim.direct = direct as never;
    online = 0;
    hostReceived = [];
    phoneReceived = [];
    results = new Map();
    nextId = 1;
    hostLink = null;
    eventsReceived = [];
    setRemoteHostHooks({
      command: async (link, command: RemoteToHost) => {
        hostLink = link;
        if (command.type !== 'rpc-invoke') return;
        hostReceived.push(command.id);
        link.send({ type: 'rpc-result', cid: command.cid, id: command.id, ok: true, data: null });
      },
      linkDown: vi.fn(),
      linkRevoked: vi.fn(),
    });
    startPairHost();
    client = openPage();
  });

  afterEach(() => {
    client.close();
    stopPairHost();
    vi.restoreAllMocks();
  });

  /** 打开一次手机页面：协商代次从 1 重新开始 */
  function openPage(): PairClient {
    const page = new PairClient(
      {
        pairId: PAIR_ID,
        token: 'token-2',
        contentKey,
        deviceName: 'desktop',
        relayUrl: 'https://relay.example.com',
        pairedAt: 1,
      },
      {
        onState: (state) => {
          if (state === 'online') online++;
        },
        onRemoteFrame: (frame: HostToRemote) => {
          if (frame.type === 'rpc-event') eventsReceived.push((frame.args as number[])[0]!);
          if (frame.type !== 'rpc-result') return;
          phoneReceived.push(frame.id);
          results.get(frame.id)?.();
        },
      },
      direct.factory,
      (() => relay.joinGuest()) as unknown as RelaySocketFactory
    );
    page.connect();
    return page;
  }

  function post(): number {
    const id = nextId++;
    client.send({ type: 'rpc-invoke', cid: 'c1', id, ch: 'test', args: [] });
    return id;
  }

  /** 发一个请求并等回应；返回往返毫秒数与是否全程没碰中继 */
  async function request(): Promise<{ ms: number; viaRelay: boolean }> {
    const before = relay.uplinkFrames + relay.downlinkFrames;
    const at = performance.now();
    const id = nextId;
    const answered = new Promise<void>((resolve) => results.set(id, resolve));
    post();
    await answered;
    return {
      ms: performance.now() - at,
      viaRelay: relay.uplinkFrames + relay.downlinkFrames > before,
    };
  }

  /** 连续请求直到来回都走直连；返回从现在起花了多久 */
  async function untilDirect(limitMs: number): Promise<number> {
    const at = performance.now();
    while (performance.now() - at < limitMs) {
      if (!(await request()).viaRelay) return performance.now() - at;
    }
    return Number.POSITIVE_INFINITY;
  }

  /** 中继断开后由手机重拨，等新的 host-online */
  async function relayReconnect(): Promise<void> {
    const seen = online;
    relay.guest?.close(1006);
    client.nudge('visibility');
    await vi.waitFor(() => expect(online).toBe(seen + 1), { interval: 1 });
  }

  const sequence = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

  it('中继先到、直连后开：直连一通就用，不等固定 3 秒', async () => {
    await vi.waitFor(() => expect(client.transport()).toBe('direct'), { interval: 1 });
    expect(await untilDirect(PROMPT_MS)).toBeLessThan(PROMPT_MS);
    expect(hostReceived).toEqual(sequence(hostReceived.length));
    expect(phoneReceived).toEqual(hostReceived);
  });

  it('直连先开、中继后到：重连后很快回到直连', async () => {
    await vi.waitFor(() => expect(client.transport()).toBe('direct'), { interval: 1 });
    expect(await untilDirect(4_000)).toBeLessThan(4_000);

    await relayReconnect();
    expect(client.transport()).toBe('direct');
    expect(await untilDirect(PROMPT_MS)).toBeLessThan(PROMPT_MS);
    expect(hostReceived).toEqual(sequence(hostReceived.length));
    expect(phoneReceived).toEqual(hostReceived);
  }, 10_000);

  it('重连那一刻桌面正在发大帧：不会被切换用的回执越过而丢掉', async () => {
    await vi.waitFor(() => expect(client.transport()).toBe('direct'), { interval: 1 });
    await untilDirect(4_000);
    const pad = toBase64Url(crypto.getRandomValues(new Uint8Array(60_000)));
    let pushed = 0;
    const push = () =>
      hostLink?.send({ type: 'rpc-event', cid: 'c1', ch: 'push', args: [++pushed, pad] });
    const pump = setInterval(push, 3);
    await sleep(20);
    await relayReconnect();
    await sleep(300);
    clearInterval(pump);
    push();
    await vi.waitFor(() => expect(eventsReceived).toContain(pushed), { timeout: 3_000 });
    expect(eventsReceived).toEqual(sequence(pushed));
  }, 10_000);

  it.each([0, 120])(
    '来回切换时一直有在途请求：不丢、不重、不乱序（电脑端晚 %ims 收到进房通知）',
    async (hostLagMs) => {
      await vi.waitFor(() => expect(client.transport()).toBe('direct'), { interval: 1 });
      await untilDirect(4_000);
      relay.hostLagMs = hostLagMs;
      let pushed = 0;
      const push = () =>
        hostLink?.send({ type: 'rpc-event', cid: 'c1', ch: 'push', args: [++pushed] });
      const pump = setInterval(() => {
        post();
        push();
      }, 4);
      await sleep(50);
      await relayReconnect();
      await sleep(PROMPT_MS);
      clearInterval(pump);
      const relayed = relay.uplinkFrames + relay.downlinkFrames;
      const total = post();
      push();
      await vi.waitFor(
        () => {
          expect(phoneReceived).toContain(total);
          expect(eventsReceived).toContain(pushed);
        },
        { timeout: 3_000 }
      );

      expect(hostReceived).toEqual(sequence(total));
      expect(phoneReceived).toEqual(sequence(total));
      expect(eventsReceived).toEqual(sequence(pushed));
      expect(relay.uplinkFrames + relay.downlinkFrames).toBe(relayed);
    },
    10_000
  );

  it.each([0, 20, 45, 70, 100])(
    '直连打开 %ims 后就断：在途请求回到中继，之后照常有回应',
    async (aliveMs) => {
      await vi.waitFor(() => expect(online).toBe(1), { interval: 1 });
      const pump = setInterval(post, 4);
      await vi.waitFor(() => expect(client.transport()).toBe('direct'), { interval: 1 });
      await sleep(aliveMs);
      direct.breakAll();
      clearInterval(pump);
      const total = post();
      await vi.waitFor(() => expect(phoneReceived).toContain(total), { timeout: 1_000 });
      expect(client.transport()).toBe('relay');
      // 断开瞬间还在直连线路上的帧由隧道层按 id 重发；本端扣下、排队的一个都不能少
      for (const received of [hostReceived, phoneReceived]) {
        expect(received).toEqual([...new Set(received)].sort((a, b) => a - b));
        expect(total - received.length).toBeLessThanOrEqual(direct.lost);
      }
    },
    10_000
  );

  it('直连半开（显示已通、实际不通）：保护期内请求仍经中继得到回应', async () => {
    direct.silent = true;
    await vi.waitFor(() => expect(client.transport()).toBe('direct'), {
      interval: 1,
      timeout: 2_000,
    });
    for (let i = 0; i < 5; i++) expect((await request()).viaRelay).toBe(true);
    expect(hostReceived).toEqual(sequence(5));
  }, 10_000);

  it('协商到一半页面重开：新页面立刻直连，旧页面迟到的帧影响不了它', async () => {
    direct.openMs = 60_000;
    await vi.waitFor(() => expect(direct.peers.size).toBe(2), { interval: 1 });
    // 旧页面又换了一次网：关闭 gen=1 与 gen=2 的 offer 卡在路上，电脑没见过
    relay.holdUplink = true;
    const seen = relay.uplink.length;
    client['direct'].networkChange();
    await vi.waitFor(() => expect(relay.uplink).toHaveLength(seen + 2), { interval: 1 });
    client.close();
    const late = [...relay.uplink];
    relay.holdUplink = false;

    direct.openMs = DIRECT_OPEN_MS;
    const at = performance.now();
    client = openPage();
    await vi.waitFor(() => expect(client.transport()).toBe('direct'), {
      interval: 1,
      timeout: 2_000,
    });
    expect(performance.now() - at).toBeLessThan(PROMPT_MS);

    const peers = direct.peers.size;
    for (const frame of late) relay.host?.deliver(frame);
    await sleep(100);
    expect(direct.peers.size).toBe(peers);
    expect(client.transport()).toBe('direct');
  }, 10_000);
});
