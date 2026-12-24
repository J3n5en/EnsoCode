import type { HostToPhone, HostToRemote, PairedDevice, PhoneToHost } from '@enso/pair';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 手机回前台、切链时在途请求的端到端复现：真实 DeskTunnel（手机）+ 真实 handleRemoteCommand / RemoteSender（宿主）。
 * 中间的网络按 client.ts send() 与 pairHost.ts sendNow() 的出口选择建模：
 * 进房后 3s 只走中继，否则一端认为直连在就走直连；直连已死但还以为通时，帧静默丢失。
 */

interface PhoneEvents {
  onState(state: 'connecting' | 'online' | 'offline' | 'host-offline'): void;
  onRemoteFrame?(frame: HostToRemote): void;
  onTransport?(transport: 'relay' | 'direct'): void;
}

const net = vi.hoisted(() => ({
  events: null as PhoneEvents | null,
  /** 直连通道真实可用 */
  directAlive: true,
  /** 手机端 DirectLink.transport() === 'direct' */
  phoneDirect: true,
  /** 宿主端 DirectLink.transport() === 'direct' */
  hostDirect: true,
  /** 手机中继 socket 可用 */
  relayUp: true,
  /** 手机被 iOS 冻结：收不到任何帧 */
  frozen: false,
  phoneRelayOnlyUntil: 0,
  hostRelayOnlyUntil: 0,
  phoneOnline: true,
  epoch: 0,
}));

const host = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  runs: [] as string[],
}));

vi.mock('../../../../packages/phone/src/client', () => ({
  PairClient: class {
    hostV2 = false;
    constructor(_device: PairedDevice, events: PhoneEvents) {
      net.events = events;
    }
    connect(): void {}
    close(): void {}
    nudge(): void {}
    conceal(): void {}
    send(message: PhoneToHost): void {
      const relayOnly = Date.now() < net.phoneRelayOnlyUntil;
      deliverToHost(message, !relayOnly && net.phoneDirect ? 'direct' : 'relay');
    }
  },
}));

vi.mock('@platform', () => ({
  app: { getAppPath: () => '/tmp/enso-app', getVersion: () => '1.0.0', getPath: () => '/tmp' },
  images: {},
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../../ipc/agent', () => ({ getSourceAuthorityRegistry: () => null }));
vi.mock('../../ipc/settings', () => ({
  readSettings: () => ({}),
  settingsRevision: () => 1,
  releaseOrphanedHolds: () => {},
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
  registeredHandler: (ch: string) => host.handlers.get(ch),
  registeredListeners: () => [],
}));

import { DeskTunnel } from '../../../../packages/phone/src/desk/tunnel';
import { handleRemoteCommand, type RemoteLink, remoteLinkDown } from './index';

const PAIR = 'pair-inflight';
const LATENCY = 40;
const DEVICE: PairedDevice = {
  pairId: PAIR,
  token: 'tok',
  contentKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  relayUrl: 'https://relay.example.com',
  deviceName: 'Mac',
  pairedAt: 1,
};
const READS = ['agent:parent-history-tail', IPC_CHANNELS.SETTINGS_READ];
const WRITE = IPC_CHANNELS.SETTINGS_WRITE_KEY;

/** pairHost.ts 收侧：按 ioEpoch 串行处理，换代前已到的帧作废 */
let hostQueue = Promise.resolve();
function deliverToHost(message: PhoneToHost, path: 'relay' | 'direct'): void {
  if (path === 'direct' ? !net.directAlive || !net.hostDirect : !net.relayUp) return;
  setTimeout(() => {
    const epoch = net.epoch;
    hostQueue = hostQueue.then(async () => {
      if (epoch !== net.epoch) return;
      net.phoneOnline = true;
      const type = (message as { type: string }).type;
      if (type.startsWith('rpc-')) await handleRemoteCommand(link, message as never);
    });
  }, LATENCY);
}

/** pairHost.ts remoteLink.send + sendNow */
const link: RemoteLink = {
  pairId: PAIR,
  gzip: false,
  v2: false,
  send(frame: HostToPhone) {
    if (!net.phoneOnline && !net.hostDirect) {
      remoteLinkDown(PAIR);
      return;
    }
    const epoch = net.epoch;
    const direct = Date.now() >= net.hostRelayOnlyUntil && net.hostDirect;
    if (direct ? !net.directAlive || !net.phoneDirect : !net.relayUp) return;
    setTimeout(() => {
      if (epoch !== net.epoch || net.frozen) return;
      net.events?.onRemoteFrame?.(frame as HostToRemote);
    }, LATENCY);
  },
};

/** 新中继 socket 进房：宿主先收 peer-joined（直连已断则重置运行态、挂起 renderer），手机收 host-online */
function relayRejoin(): void {
  net.relayUp = true;
  net.hostRelayOnlyUntil = Date.now() + 3_000;
  net.phoneOnline = true;
  if (!net.hostDirect) {
    net.epoch++;
    hostQueue = Promise.resolve();
    remoteLinkDown(PAIR);
  }
  net.phoneRelayOnlyUntil = Date.now() + 3_000;
  net.events?.onState('online');
}

/** 手机探活判直连死：直连信令先经中继到宿主，随后才是 tunnel 的 resync hello */
function phoneDirectDies(): void {
  net.phoneDirect = false;
  setTimeout(() => {
    net.hostDirect = false;
  }, LATENCY - 1);
  net.events?.onTransport?.('relay');
}

function directReconnects(): void {
  net.directAlive = true;
  net.phoneDirect = true;
  net.hostDirect = true;
  net.events?.onTransport?.('direct');
}

function serve(handlerMs: number): void {
  for (const ch of [...READS, WRITE]) {
    host.handlers.set(ch, async () => {
      host.runs.push(ch);
      if (handlerMs > 0) await new Promise((resolve) => setTimeout(resolve, handlerMs));
      return ch;
    });
  }
}

async function onlineTunnel() {
  const tunnel = new DeskTunnel(
    DEVICE,
    () => {},
    () => {}
  );
  tunnel.start();
  const frame = tunnel.attach('main', () => {});
  net.events?.onState('online');
  await vi.advanceTimersByTimeAsync(500);
  return { tunnel, frame };
}

/** 发出读与写，记录各自兑现的时刻 */
function issue(frame: ReturnType<DeskTunnel['attach']>) {
  const settled = new Map<string, number>();
  for (const ch of [...READS, WRITE]) {
    const args = ch === WRITE ? ['k', 'v'] : [];
    void frame.invoke(ch, JSON.stringify(args)).then(
      () => settled.set(ch, Date.now()),
      () => settled.set(ch, -1)
    );
  }
  return settled;
}

/** hello → rpc-ready → 重发 → rpc-result：中继上两个往返 */
const ROUND_TRIPS = 4 * LATENCY;

/** 退后台：中继 socket 与直连一起死；宿主心跳约 35s 判直连死 */
async function background(): Promise<void> {
  net.relayUp = false;
  net.directAlive = false;
  await vi.advanceTimersByTimeAsync(35_000);
  net.hostDirect = false;
  await vi.advanceTimersByTimeAsync(9_500);
}

const runsOf = (ch: string) => host.runs.filter((run) => run === ch).length;

/** 在途请求全部兑现距中继重新进房的毫秒数（未兑现记 never） */
function report(tag: string, settled: Map<string, number>, rejoinAt: number): void {
  const done = [...settled.values()];
  const last = done.length === READS.length + 1 && !done.includes(-1) ? Math.max(...done) : null;
  console.info(
    `[inflight] ${tag} n=${done.length} 全部兑现 ${last === null ? 'never' : `+${last - rejoinAt}ms`}（自中继重新进房）`
  );
}

describe('手机回前台、切链时的在途 RPC', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    Object.assign(net, {
      directAlive: true,
      phoneDirect: true,
      hostDirect: true,
      relayUp: true,
      frozen: false,
      phoneRelayOnlyUntil: 0,
      hostRelayOnlyUntil: 0,
      phoneOnline: true,
      epoch: 0,
    });
    hostQueue = Promise.resolve();
    host.handlers.clear();
    host.runs = [];
    vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('发进已死直连的请求：中继重新进房后约一个往返内兑现，各执行一次', async () => {
    serve(0);
    const { frame } = await onlineTunnel();
    await background();

    // 回前台 JS 先跑：手机仍以为直连通，请求丢在死通道上
    const settled = issue(frame);
    await vi.advanceTimersByTimeAsync(350);
    const rejoinAt = Date.now();
    relayRejoin();
    await vi.advanceTimersByTimeAsync(4_650);
    phoneDirectDies();
    await vi.advanceTimersByTimeAsync(450);
    directReconnects();
    await vi.advanceTimersByTimeAsync(3_000);

    report('dead-direct', settled, rejoinAt);
    for (const ch of [...READS, WRITE]) {
      expect(settled.get(ch)).toBeLessThanOrEqual(rejoinAt + ROUND_TRIPS);
      expect(runsOf(ch)).toBe(1);
    }
  });

  it('切链后宿主处理较慢：回包一到即兑现，不因 rehello-watch 换 id 被丢弃、读也不重跑', async () => {
    // 比链路切换后的 3s 挂起判定更久：期间 rehello-watch 必然先触发一轮
    serve(6_000);
    const { frame } = await onlineTunnel();
    await background();

    const settled = issue(frame);
    await vi.advanceTimersByTimeAsync(350);
    const rejoinAt = Date.now();
    relayRejoin();
    await vi.advanceTimersByTimeAsync(4_650);
    phoneDirectDies();
    await vi.advanceTimersByTimeAsync(450);
    directReconnects();
    await vi.advanceTimersByTimeAsync(6_000);

    report('slow-host-6s', settled, rejoinAt);
    for (const ch of [...READS, WRITE]) {
      expect(settled.get(ch)).toBeLessThanOrEqual(rejoinAt + ROUND_TRIPS + 6_000);
      expect(runsOf(ch)).toBe(1);
    }
  });

  it('长时间后台回来：宿主已受理、保留着的回包随续连补发即兑现，不重跑', async () => {
    serve(2_000);
    const { frame } = await onlineTunnel();

    // 请求到了宿主并开始处理，手机随即被冻结：回包全丢，宿主仍按 seq 保留
    const settled = issue(frame);
    await vi.advanceTimersByTimeAsync(LATENCY + 1);
    net.frozen = true;
    net.relayUp = false;
    net.directAlive = false;
    await vi.advanceTimersByTimeAsync(2_100);
    net.hostDirect = false;

    // 冻结 5 分钟：手机定时器停摆，墙钟照走
    vi.setSystemTime(Date.now() + 300_000);
    net.frozen = false;
    // 定时器恢复先跑 watch（rehello-watch 的 hello 丢在以为还通的死直连上），随后中继进房续连
    await vi.advanceTimersByTimeAsync(2_000);
    const rejoinAt = Date.now();
    relayRejoin();
    await vi.advanceTimersByTimeAsync(5_000);

    report('long-background', settled, rejoinAt);
    for (const ch of [...READS, WRITE]) {
      expect(settled.get(ch)).toBeLessThanOrEqual(rejoinAt + ROUND_TRIPS);
      expect(runsOf(ch)).toBe(1);
    }
  });
});
