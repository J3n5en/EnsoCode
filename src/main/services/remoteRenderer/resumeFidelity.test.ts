import { createFrameReplay, type DirectPeer, type PairedDevice } from '@enso/pair';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 回前台在途请求的高保真复现：真实 DeskTunnel + PairClient + DirectLink（手机）
 * 与真实 pairHost + DirectLink + handleRemoteCommand / RemoteSender（宿主）。
 * 只模拟网络：中继（hub.go 的 join/replace/leave/hotBuf 语义）、DataChannel 对、iOS 冻结。
 * 加密换成带 nonce 的明文封装，防重放层（createFrameReplay）保持真实。
 */

const sim = vi.hoisted(() => ({
  phoneFactory: null as null | (() => DirectPeer),
  hostFactory: null as null | (() => DirectPeer),
  openHost: null as null | (() => unknown),
  log: [] as string[],
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('@enso/pair', async (original) => {
  const o = await original<typeof import('@enso/pair')>();
  const enc = (payload: unknown, nonce?: Uint8Array): Uint8Array => {
    const json = new TextEncoder().encode(JSON.stringify(payload));
    const n = nonce ?? crypto.getRandomValues(new Uint8Array(12));
    const out = new Uint8Array(13 + json.length);
    out[0] = 1;
    out.set(n, 1);
    out.set(json, 13);
    return out;
  };
  return {
    ...o,
    sealFrame: async (_k: unknown, payload: unknown, nonce?: Uint8Array) => enc(payload, nonce),
    sealFrameV2: async (_k: unknown, payload: unknown, opts?: { nonce?: Uint8Array }) =>
      enc(payload, opts?.nonce),
    openFrame: async (_k: unknown, frame: Uint8Array) =>
      JSON.parse(new TextDecoder().decode(frame.subarray(13))),
    attachHeartbeat: () => ({ stop() {}, probe() {}, setIntervalMs() {} }),
    createBrowserDirectPeerFactory: () => () => sim.phoneFactory?.() ?? null,
  };
});

vi.mock('@platform', () => ({
  app: {
    getAppPath: () => '/tmp/enso-app',
    getVersion: () => '0.3.15-beta.472',
    getPath: () => '/tmp',
  },
  images: {},
  ipcMain: { handle: vi.fn() },
  powerMonitor: { on: vi.fn() },
  powerSaveBlocker: { start: vi.fn(() => 1), stop: vi.fn() },
}));
vi.mock('../../ipc/agent', () => ({ getSourceAuthorityRegistry: () => null }));
vi.mock('../../ipc/settings', () => ({
  readSettings: () => ({}),
  settingsRevision: () => 1,
  releaseOrphanedHolds: () => {},
  readPersistedConversation: () => null,
  readTrayPreventDisplaySleep: () => false,
  readTraySleepPolicy: () => 'never',
}));
vi.mock('../localImageProtocol', () => ({ handleLocalImageRequest: vi.fn() }));
vi.mock('../pairSessionHost', () => ({ isPairHeadless: () => false, setPairHeadless: vi.fn() }));
vi.mock('../renderers', () => ({ localMainContents: () => ({ id: 1 }) }));
vi.mock('../uiHost', () => ({ localUi: () => null }));
vi.mock('./assets', () => ({
  bundleManifest: async () => null,
  downloadEstimate: async () => 0,
  readRendererAsset: async () => ({ status: 404, mime: 'text/plain', body: new Uint8Array() }),
  rendererBuildId: async () => 'build-1',
}));

vi.mock('./ipcRegistry', () => ({
  installIpcRegistry: vi.fn(),
  registeredHandler: (ch: string) => sim.handlers.get(ch),
  registeredListeners: () => [],
}));
vi.mock('../macosSystemSleepAssertion', () => ({
  MacosSystemSleepAssertion: class {
    start(): void {}
    stop(): void {}
  },
}));
vi.mock('../notifyPolicy', () => ({ readNotifyMainAgentOnly: () => false }));
vi.mock('../pairBuiltinRelay', () => ({
  builtinRelayUrl: () => null,
  dialRelayUrl: (u: string) => u,
  publicRelayUrl: (u: string) => u,
}));
vi.mock('../pairDirectConfig', () => ({ PAIR_DIRECT_ENABLED: true, PAIR_STUN_SERVERS: [] }));
vi.mock('../pairDirectPeer', () => ({
  isDirectPeerAvailable: () => true,
  mainDirectPeerFactory: () => sim.hostFactory?.() ?? null,
  preloadDirectPeer: () => Promise.resolve(),
}));
vi.mock('../pairNetworkWatch', () => ({ startPairNetworkWatch: () => vi.fn() }));
vi.mock('../pairRelayLookup', () => ({ seedRelayHostCache: vi.fn() }));
vi.mock('../pairRelayOpen', () => ({
  openPairRelayWebSocket: () => Promise.resolve(sim.openHost?.()),
}));
const DEVICE: PairedDevice = {
  pairId: 'pair-fid',
  token: 'tok',
  contentKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  relayUrl: 'https://relay.example.com',
  deviceName: 'iPhone',
  pairedAt: 1,
};
vi.mock('../pairStore', () => ({
  isSecureStorageAvailable: () => true,
  loadDevices: () => [
    {
      pairId: 'pair-fid',
      token: 'tok',
      contentKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      relayUrl: 'https://relay.example.com',
      deviceName: 'iPhone',
      pairedAt: 1,
    },
  ],
  loadRelayHostCache: () => null,
  loadRelaySettings: () => ({ relayUrl: null, allowSelfSigned: false }),
  loadRelayUrl: () => null,
  renameDevice: (d: unknown) => d,
  saveDevices: vi.fn(),
  saveRelayUrl: vi.fn(),
  upsertDevice: (d: unknown) => d,
}));
vi.mock('../pushNotifier', () => ({
  buildPushPayload: () => null,
  clearPushSubscription: vi.fn(),
  getVapidPublicKey: () => '',
  hasPushSubscription: () => false,
  sendPush: vi.fn(),
  setPushSubscription: vi.fn(),
}));

import { DeskTunnel } from '../../../../packages/phone/src/desk/tunnel';
import { startPairHost, stopPairHost } from '../pairHost';
import { setRemoteHostHooks } from './hostHooks';
import { handleRemoteCommand, remoteLinkDown, remoteLinkRevoked } from './index';
import { remoteSenders } from './senders';

// ── 网络参数（取自 TestFlight 20 trace） ─────────────────────────────
const RELAY_ONE_WAY = 60; // quic 往返约 120–140ms
const RELAY_DIAL_MS = 170; // focus → state online quic(139ms)
const DIRECT_ONE_WAY = 9;
const DTLS_MS = 40;
const HIDDEN_MS = 112_000;
const STALE_WAKE_MS = 8; // direct-resume alive +8ms（缓冲旧帧）
const STALE_CLOSE_MS = 12; // 旧 DC 关闭（缓冲的 SCTP abort）
const HOT_TTL_MS = 90_000;

const world = {
  /** iOS 冻结：手机 JS 不跑、收不到任何东西 */
  frozen: false,
  /** 冻结后 UDP 被掐：直连两向都不通 */
  udpDead: false,
  /** 冻结期间到达手机内核缓冲、唤醒后冒出的直连事件 */
  kernel: [] as (() => void)[],
  /** 中继是否在后台期间察觉手机旧连接死掉（发 peer-left） */
  peerLeftDuringBg: false,
};

const note = (s: string) => sim.log.push(`${Date.now() - t0} ${s}`);
let t0 = 0;

// ── DataChannel 对 ──────────────────────────────────────────────────
let peerSeq = 0;
const offers = new Map<number, SimPeer>();
class SimPeer implements DirectPeer {
  id = ++peerSeq;
  other: SimPeer | null = null;
  isOpen = false;
  closed = false;
  private openCb = () => {};
  private msgCb = (_b: Uint8Array) => {};
  private closeCb = () => {};
  constructor(readonly side: 'phone' | 'host') {}
  createOffer = async () => {
    offers.set(this.id, this);
    return `offer:${this.id}`;
  };
  acceptOffer = async (sdp: string) => {
    const phone = offers.get(Number(sdp.split(':')[1]));
    if (phone) {
      this.other = phone;
      phone.other = this;
    }
    return `answer:${this.id}`;
  };
  acceptAnswer = async () => {
    setTimeout(() => {
      const h = this.other;
      if (this.closed || !h || h.closed || world.udpDead) return;
      this.isOpen = true;
      h.isOpen = true;
      h.openCb();
      this.openCb();
    }, DTLS_MS);
  };
  addIceCandidate = async () => {};
  onIceCandidate = () => () => {};
  onOpen = (cb: () => void) => {
    this.openCb = cb;
    return () => {};
  };
  onMessage = (cb: (b: Uint8Array) => void) => {
    this.msgCb = cb;
    return () => {};
  };
  onClose = (cb: () => void) => {
    this.closeCb = cb;
    return () => {};
  };
  buffered = () => 0;
  send(bytes: Uint8Array): boolean {
    if (!this.isOpen || this.closed) return false;
    // 冻结期间手机自己的心跳：真机定时器停摆不会判死，这里本地回 pong 维持「仍显示已连通」
    if (this.side === 'phone' && world.frozen) {
      if (bytes.byteLength === 1 && bytes[0] === 0x02) {
        setTimeout(() => this.msgCb(new Uint8Array([0x03])), 1);
      }
      return true;
    }
    const to = this.other;
    if (!to) return true;
    const copy = bytes.slice();
    if (this.side === 'phone' && bytes.byteLength > 20 && Date.now() - t0 > 100_000) {
      note(`phone→dc len=${bytes.byteLength} udpDead=${world.udpDead}`);
    }
    if (to.side === 'phone' && world.frozen) {
      world.kernel.push(() => to.receive(copy));
      return true;
    }
    if (world.udpDead) return true;
    setTimeout(() => to.receive(copy), DIRECT_ONE_WAY);
    return true;
  }
  receive(bytes: Uint8Array): void {
    if (!this.closed && this.isOpen) this.msgCb(bytes);
  }
  remoteClosed(): void {
    if (this.closed) return;
    this.isOpen = false;
    this.closeCb();
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.isOpen = false;
    const to = this.other;
    if (!to) return;
    if (to.side === 'phone' && world.frozen) {
      world.kernel.push(() => to.remoteClosed());
      return;
    }
    if (world.udpDead) return;
    setTimeout(() => to.remoteClosed(), DIRECT_ONE_WAY);
  }
}

// ── 中继（hub.go） ──────────────────────────────────────────────────
interface Sock {
  readyState: number;
  binaryType: string;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: (() => void) | null;
}

class HostSock implements Sock {
  readyState = 1;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  send(data: ArrayBuffer): void {
    relay.fromHost(new Uint8Array(data));
  }
  close(): void {
    this.readyState = 3;
  }
  deliver(data: string | ArrayBuffer): void {
    setTimeout(() => {
      if (this.readyState === 1) this.onmessage?.({ data });
    }, RELAY_ONE_WAY);
  }
}

class PhoneSock implements Sock {
  static all: PhoneSock[] = [];
  readyState = 0;
  binaryType = '';
  transportKind = 'quic';
  transportDetail = 'quic-dial(relay:443)';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  /** 中继侧认为这条连接还在（冻结时连接其实已死） */
  dead = false;
  constructor(readonly url: string) {
    PhoneSock.all.push(this);
    setTimeout(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.();
      relay.joinGuest(this);
    }, RELAY_DIAL_MS);
  }
  send(data: ArrayBuffer | string): void {
    if (typeof data !== 'string' && Date.now() - t0 > 100_000) {
      const body = JSON.parse(new TextDecoder().decode(new Uint8Array(data).subarray(13)));
      note(
        `phone→relay ${body.type} ${body.ch ?? ''} ${body.id ?? ''} rs=${this.readyState} dead=${this.dead}`
      );
    }
    if (this.readyState !== 1 || this.dead) return;
    if (typeof data === 'string') return;
    relay.host?.deliver(new Uint8Array(data).slice().buffer);
  }
  close(code = 1000): void {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    if (!this.dead) setTimeout(() => relay.leaveGuest(this), RELAY_ONE_WAY);
    setTimeout(() => this.onclose?.({ code, reason: '' }), 0);
  }
  deliver(data: string | Uint8Array): void {
    setTimeout(() => {
      if (this.readyState !== 1 || this.dead || world.frozen) return;
      this.onmessage?.({ data: typeof data === 'string' ? data : data.slice().buffer });
    }, RELAY_ONE_WAY);
  }
}

const relay = {
  host: null as HostSock | null,
  guest: null as PhoneSock | null,
  epoch: 'ep-1',
  hostSeq: 0,
  hot: [] as { seq: number; data: Uint8Array; at: number }[],
  reset(): void {
    this.host = null;
    this.guest = null;
    this.hostSeq = 0;
    this.hot = [];
  },
  joinHost(s: HostSock): void {
    this.host = s;
    this.hostSeq = 0;
    this.hot = [];
    if (this.guest) s.deliver(JSON.stringify({ type: 'peer-joined' }));
  },
  joinGuest(p: PhoneSock): void {
    const stale = this.guest;
    this.guest = p;
    if (!this.host) {
      p.deliver(JSON.stringify({ type: 'host-offline' }));
      return;
    }
    const now = Date.now();
    this.hot = this.hot.filter((f) => now - f.at <= HOT_TTL_MS);
    const q = new URL(p.url.replace(/^wss?:/, 'https:'));
    const since = q.searchParams.get('sinceRelaySeq');
    const sinceEpoch = q.searchParams.get('relayEpoch');
    const online: Record<string, unknown> = {
      type: 'host-online',
      relayEpoch: this.epoch,
      relaySeq: this.hostSeq,
    };
    let replay: { seq: number; data: Uint8Array }[] = [];
    if (
      since !== null &&
      sinceEpoch === this.epoch &&
      Number(since) < this.hostSeq &&
      this.hot.length > 0 &&
      this.hot[0].seq <= Number(since) + 1
    ) {
      replay = this.hot.filter((f) => f.seq > Number(since));
      if (replay.length > 0) online.replayedFrom = Number(since);
    }
    note(`relay join guest since=${since} hostSeq=${this.hostSeq} replay=${replay.length}`);
    p.deliver(JSON.stringify(online));
    for (const f of replay) p.deliver(f.data);
    if (stale && stale !== p) {
      stale.dead = true;
    }
    this.host.deliver(JSON.stringify({ type: 'peer-joined' }));
  },
  leaveGuest(p: PhoneSock): void {
    if (this.guest !== p) return;
    this.guest = null;
    note('relay peer-left');
    this.host?.deliver(JSON.stringify({ type: 'peer-left' }));
  },
  fromHost(data: Uint8Array): void {
    this.hostSeq += 1;
    this.hot.push({ seq: this.hostSeq, data: data.slice(), at: Date.now() });
    if (this.guest) this.guest.deliver(data);
  },
};

// ── 页面生命周期 ────────────────────────────────────────────────────
const winListeners = new Map<string, Set<(e: unknown) => void>>();
const fakeWindow = {
  addEventListener: (t: string, cb: (e: unknown) => void) => {
    if (!winListeners.has(t)) winListeners.set(t, new Set());
    winListeners.get(t)?.add(cb);
  },
  removeEventListener: (t: string, cb: (e: unknown) => void) => winListeners.get(t)?.delete(cb),
};
const fire = (t: string) => {
  for (const cb of winListeners.get(t) ?? []) cb({ persisted: false });
};

const BG_CHANNELS = ['worktree:list', 'worktree:statuses'];

async function boot() {
  t0 = Date.now();
  sim.phoneFactory = () => new SimPeer('phone');
  sim.hostFactory = () => new SimPeer('host');
  sim.openHost = () => {
    const s = new HostSock();
    setTimeout(() => relay.joinHost(s), 0);
    return s;
  };
  setRemoteHostHooks({
    command: (link, command) => {
      if (Date.now() - t0 > 100_000) {
        const c = command as { type: string; ch?: string; id?: number; seq?: number };
        note(
          `host cmd ${c.type} ${c.ch ?? ''} ${c.id ?? ''} ${c.seq ?? ''} online=${remoteSenders()[0]?.online}`
        );
      }
      return handleRemoteCommand(link, command);
    },
    linkDown: (pairId) => {
      if (Date.now() - t0 > 100_000) note('host linkDown');
      remoteLinkDown(pairId);
    },
    linkRevoked: remoteLinkRevoked,
  });
  for (const ch of [...BG_CHANNELS, 'settings:read']) {
    sim.handlers.set(ch, async () => {
      note(`host run ${ch}`);
      await new Promise((r) => setTimeout(r, 30));
      return { ch };
    });
  }
  startPairHost();
  await vi.advanceTimersByTimeAsync(10);
  const tunnel = new DeskTunnel(
    DEVICE,
    () => {},
    (e) => note(`fatal ${e}`)
  );
  tunnel.start();
  const frame = tunnel.attach('main', () => note('slot reset'));
  await vi.advanceTimersByTimeAsync(5_000);
  return { tunnel, frame };
}

function issue(frame: ReturnType<DeskTunnel['attach']>) {
  const settled = new Map<string, number | string>();
  for (const ch of BG_CHANNELS) {
    void frame.invoke(ch, '[]').then(
      () => settled.set(ch, Date.now()),
      (e: Error) => settled.set(ch, e.message)
    );
  }
  return settled;
}

/** 退后台 → 冻结 hiddenMs → 唤醒；返回唤醒时刻（renderer 在 focus 前 2ms 发出请求） */
async function backgroundAndWake(frame: ReturnType<DeskTunnel['attach']>, hiddenMs = HIDDEN_MS) {
  fire('enso:background');
  await vi.advanceTimersByTimeAsync(20);
  world.frozen = true;
  world.udpDead = true;
  const phoneSock = PhoneSock.all.at(-1);
  // 后台期间宿主持续产出事件（会话流式更新等）
  const tick = setInterval(() => {
    for (const s of remoteSenders()) s.send('test:tick', Date.now());
  }, 2_000);
  if (world.peerLeftDuringBg) {
    setTimeout(() => {
      if (phoneSock) {
        phoneSock.dead = true;
        relay.leaveGuest(phoneSock);
      }
    }, 40_000);
  }
  await vi.advanceTimersByTimeAsync(hiddenMs);
  clearInterval(tick);
  world.frozen = false;
  const wakeAt = Date.now();
  const kernel = world.kernel.splice(0);
  const closes = kernel.slice(-1);
  const msgs = kernel.slice(0, -1);
  setTimeout(() => {
    for (const run of msgs.slice(-1)) run();
  }, STALE_WAKE_MS);
  setTimeout(() => {
    for (const run of closes) run();
  }, STALE_CLOSE_MS);
  const settled = issue(frame);
  await vi.advanceTimersByTimeAsync(2);
  // 冻结期间中继旧连接若被判死、手机侧不知道：仍以为 readyState=1
  fire('focus');
  fire('enso:foreground');
  return { wakeAt, settled };
}

describe('E2E 防重放层与 rpc-ready.replay 同名', () => {
  it('宿主发出的 rpc-ready.replay=true 经 seal/open 后丢失', async () => {
    const host = createFrameReplay();
    const phone = createFrameReplay();
    const key = new Uint8Array(32);
    const sent = { type: 'rpc-ready', cid: 'c', ok: true, resumed: true, replay: true };
    const got = (await phone.open(key, await host.seal(key, sent))) as Record<string, unknown>;
    console.info(`[collision] sent=${JSON.stringify(sent)} got=${JSON.stringify(got)}`);
    expect(got.resumed).toBe(true);
    expect(got.replay).toBeUndefined();
  });
});

describe('回前台在途请求（真实 PairClient/DirectLink/pairHost）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    Object.assign(world, { frozen: false, udpDead: false, kernel: [], peerLeftDuringBg: false });
    relay.reset();
    PhoneSock.all = [];
    sim.log = [];
    winListeners.clear();
    sim.handlers.clear();
    vi.stubGlobal('WebSocket', PhoneSock);
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  });
  afterEach(() => {
    stopPairHost();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([false, true])(
    '后台 112s 回前台：focus 前发出的 worktree 请求在中继重新进房后约一个往返内兑现（peerLeftDuringBg=%s）',
    async (peerLeft) => {
      const { tunnel, frame } = await boot();
      expect(tunnel.trace.some((l) => l.includes('ready'))).toBe(true);
      expect(tunnel.trace.some((l) => l.includes('transport direct'))).toBe(true);
      world.peerLeftDuringBg = peerLeft;
      const { wakeAt, settled } = await backgroundAndWake(frame);
      const bornAt = tunnel.bornAt;
      await vi.advanceTimersByTimeAsync(13_000);
      const trace = tunnel.trace.filter(
        (l) => Number(l.split(' ')[0]) >= wakeAt - tunnel.bornAt - 200
      );
      console.info(`[fidelity peerLeft=${peerLeft}] tunnel trace:\n  ${trace.join('\n  ')}`);
      console.info(
        `[fidelity peerLeft=${peerLeft}] sim log:\n  ${sim.log.slice(-60).join('\n  ')}`
      );
      const result = BG_CHANNELS.map((ch) => {
        const v = settled.get(ch);
        return `${ch}=${typeof v === 'number' ? `+${v - wakeAt}ms` : (v ?? 'pending')}`;
      });
      console.info(`[fidelity peerLeft=${peerLeft}] ${result.join(' ')}`);
      // 链路恢复 = 新中继进房（state online）；之后 hello→ready、重发→结果，两个中继往返 + 处理 30ms
      const onlineLine = trace.find((l) => l.includes('state online'));
      const onlineAt = bornAt + Number(onlineLine?.split(' ')[0]);
      for (const ch of BG_CHANNELS) {
        const v = settled.get(ch);
        expect(typeof v, `${ch} settled`).toBe('number');
        console.info(
          `[fidelity peerLeft=${peerLeft}] ${ch} +${(v as number) - onlineAt}ms after state online`
        );
        expect((v as number) - onlineAt).toBeLessThanOrEqual(2 * 2 * RELAY_ONE_WAY + 30 + 50);
      }
    }
  );
});
