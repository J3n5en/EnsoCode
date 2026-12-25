import type { HostToRemote, PairedDevice, PhoneToHost } from '@enso/pair';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface MockClientEvents {
  onState(state: 'connecting' | 'online' | 'offline' | 'host-offline'): void;
  onRemoteFrame?(frame: HostToRemote): void;
  onTransport?(transport: 'relay' | 'direct'): void;
  onLinkDrop?(drop: {
    cause: string;
    transport: 'quic' | 'wss' | 'direct';
    code?: number;
    detail?: string;
    posixError?: number;
  }): void;
}

const mockState = vi.hoisted(() => ({
  events: null as MockClientEvents | null,
  sent: [] as PhoneToHost[],
}));

vi.mock('../client', () => ({
  PairClient: class {
    constructor(_device: PairedDevice, events: MockClientEvents) {
      mockState.events = events;
    }
    connect(): void {}
    close(): void {}
    nudge(): void {}
    conceal(): void {}
    send(message: PhoneToHost): void {
      mockState.sent.push(message);
    }
  },
}));

import { LinkDropJournal } from './linkDropJournal';
import { DeskTunnel } from './tunnel';

const DEVICE: PairedDevice = {
  pairId: 'pair-1',
  token: 'tok',
  contentKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  relayUrl: 'https://relay.example.com',
  deviceName: 'Mac',
  pairedAt: 1,
};

const hellos = () =>
  mockState.sent.filter(
    (m): m is Extract<PhoneToHost, { type: 'rpc-hello' }> => m.type === 'rpc-hello'
  );
const byes = () =>
  mockState.sent.filter(
    (m): m is Extract<PhoneToHost, { type: 'rpc-bye' }> => m.type === 'rpc-bye'
  );

describe('DeskTunnel', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    mockState.events = null;
    mockState.sent = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createOnlineTunnel() {
    const tunnel = new DeskTunnel(
      DEVICE,
      () => {},
      () => {}
    );
    const frame = tunnel.attach('main', () => {});
    mockState.events?.onState('online');
    const cid = hellos()[0]?.cid as string;
    mockState.events?.onRemoteFrame?.({
      type: 'rpc-ready',
      cid,
      ok: true,
      resumed: false,
      version: 'v1',
      platform: 'darwin',
      leader: true,
      replay: true,
    });
    mockState.sent = [];
    return { tunnel, frame, cid };
  }

  it('混发乱序帧按 seq 有序应用并去重', () => {
    const { frame, cid } = createOnlineTunnel();
    const received: string[] = [];
    frame.on('evt', (payload) => received.push(payload));

    // seq 2、3 先走直连到达，seq 1 慢走中继后到达，再收到重复的 seq 1/2
    mockState.events?.onRemoteFrame?.({ type: 'rpc-event', cid, ch: 'evt', args: ['b'], seq: 2 });
    mockState.events?.onRemoteFrame?.({ type: 'rpc-event', cid, ch: 'evt', args: ['c'], seq: 3 });
    expect(received).toEqual([]);

    mockState.events?.onRemoteFrame?.({ type: 'rpc-event', cid, ch: 'evt', args: ['a'], seq: 1 });
    mockState.events?.onRemoteFrame?.({ type: 'rpc-event', cid, ch: 'evt', args: ['a'], seq: 1 });
    mockState.events?.onRemoteFrame?.({ type: 'rpc-event', cid, ch: 'evt', args: ['b'], seq: 2 });
    expect(received).toEqual(['["a"]', '["b"]', '["c"]']);
  });

  it('重连后等 ready 期间补发帧在按序应用：不重新 hello', () => {
    const listen = { addEventListener: () => {} };
    vi.stubGlobal('document', { ...listen, visibilityState: 'visible' });
    vi.stubGlobal('window', listen);
    const { tunnel, cid } = createOnlineTunnel();
    tunnel.start();
    mockState.events?.onState('offline');
    mockState.events?.onState('online');
    mockState.sent = [];
    for (let seq = 1; seq <= 6; seq++) {
      mockState.events?.onRemoteFrame?.({ type: 'rpc-event', cid, ch: 'evt', args: [seq], seq });
      vi.advanceTimersByTime(2_000);
    }
    expect(hellos()).toHaveLength(0);
    vi.advanceTimersByTime(6_000);
    expect(hellos()).toHaveLength(1);
    vi.unstubAllGlobals();
  });

  it('切链后 1.5s 快速补发每缺口仅触发一次，随后退回 8s 常规窗口', () => {
    const { cid } = createOnlineTunnel();
    mockState.events?.onTransport?.('relay');
    mockState.sent = [];

    // 切链后立刻出现缺口（收到 seq 2，缺 seq 1）
    mockState.events?.onRemoteFrame?.({ type: 'rpc-event', cid, ch: 'evt', args: [2], seq: 2 });

    vi.advanceTimersByTime(1_499);
    expect(hellos()).toHaveLength(0);

    vi.advanceTimersByTime(1);
    expect(hellos()).toHaveLength(1);

    // 不应在 1.5s 后再次雪崩重发；直到 8s 常规窗口才发第二次
    vi.advanceTimersByTime(7_999);
    expect(hellos()).toHaveLength(1);

    vi.advanceTimersByTime(1);
    expect(hellos()).toHaveLength(2);
  });

  it('外部 resync 发完 hello 后推迟既有 gapTimer，不在短时间内叠发两次', () => {
    const { cid } = createOnlineTunnel();
    mockState.events?.onTransport?.('relay');
    mockState.sent = [];

    mockState.events?.onRemoteFrame?.({ type: 'rpc-event', cid, ch: 'evt', args: [2], seq: 2 });
    vi.advanceTimersByTime(1_000);
    expect(hellos()).toHaveLength(0);

    // 宿主重新上线触发 resync 立即发一次 hello；原有 1.5s gapTimer（只剩 500ms）应被推迟到 8s
    mockState.events?.onState('online');
    expect(hellos()).toHaveLength(1);

    vi.advanceTimersByTime(2_000);
    expect(hellos()).toHaveLength(1);
  });

  it('中继升级到直连不重新 hello：中继仍在送，重发只会让宿主把在途大帧再排一遍', () => {
    const { cid } = createOnlineTunnel();
    mockState.events?.onTransport?.('direct');
    expect(hellos()).toHaveLength(0);

    // 大结果走中继分片、小帧走直连先到，属正常乱序：按常规窗口等，不走切链快速补发
    mockState.events?.onRemoteFrame?.({ type: 'rpc-event', cid, ch: 'evt', args: [2], seq: 2 });
    vi.advanceTimersByTime(7_999);
    expect(hellos()).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(hellos()).toHaveLength(1);
  });

  it('首次上线没有可丢的旧帧：启动期缺口按常规窗口等', () => {
    const { cid } = createOnlineTunnel();
    mockState.events?.onRemoteFrame?.({ type: 'rpc-event', cid, ch: 'evt', args: [2], seq: 2 });
    vi.advanceTimersByTime(1_500);
    expect(hellos()).toHaveLength(0);
    vi.advanceTimersByTime(6_500);
    expect(hellos()).toHaveLength(1);
  });

  it('断线重连上线后缺口仍快速补发', () => {
    const { cid } = createOnlineTunnel();
    mockState.events?.onState('offline');
    mockState.events?.onState('online');
    mockState.events?.onRemoteFrame?.({
      type: 'rpc-ready',
      cid,
      ok: true,
      resumed: true,
      version: 'v1',
      platform: 'darwin',
      leader: true,
      replay: true,
    });
    mockState.sent = [];
    mockState.events?.onRemoteFrame?.({ type: 'rpc-event', cid, ch: 'evt', args: [2], seq: 2 });
    vi.advanceTimersByTime(1_500);
    expect(hellos()).toHaveLength(1);
  });

  it('离线期间关闭 slot，重连上线后补发 rpc-bye 清理宿主幽灵 slot', () => {
    const { tunnel } = createOnlineTunnel();
    const second = tunnel.attach('main', () => {});
    const secondCid = hellos()[0]?.cid as string;
    expect(secondCid).toBeTruthy();

    mockState.events?.onState('offline');
    mockState.sent = [];

    // 离线期间关闭第二个 slot（iframe 移除或页面关闭）
    second.close();
    second.close();
    expect(byes()).toHaveLength(0);

    // 网络恢复上线：为离线关闭的 slot 补发一次 rpc-bye，且不再为它发 rpc-hello
    mockState.events?.onState('online');
    expect(byes()).toEqual([{ type: 'rpc-bye', cid: secondCid }]);
    expect(hellos().some((h) => h.cid === secondCid)).toBe(false);

    // 再次重连不应重复发送已清理的 rpc-bye
    mockState.sent = [];
    mockState.events?.onState('offline');
    mockState.events?.onState('online');
    expect(byes()).toHaveLength(0);
  });

  it('等 ready 时桌面重进中继（再次 host-online）：立即重新 hello，不等 5s 重试', () => {
    const tunnel = new DeskTunnel(
      DEVICE,
      () => {},
      () => {}
    );
    tunnel.attach('main', () => {});
    mockState.events?.onState('online');
    expect(hellos()).toHaveLength(1);
    mockState.sent = [];
    mockState.events?.onState('online');
    expect(hellos()).toHaveLength(1);
  });

  it('rpc-result 先到而前置 rpc-event 缺口未补时立即 resolve，缺口补齐后幂等不重放', async () => {
    const { frame, cid } = createOnlineTunnel();
    const events: string[] = [];
    frame.on('evt', (payload) => events.push(payload));

    const pending = frame.invoke('settings:read', '[]');
    const req = mockState.sent.find(
      (m): m is Extract<PhoneToHost, { type: 'rpc-invoke' }> => m.type === 'rpc-invoke'
    );
    expect(req).toBeTruthy();

    // seq: 2 先到达，seq: 1（rpc-event）仍在路上：invoke 结果立刻兑现
    mockState.events?.onRemoteFrame?.({
      type: 'rpc-result',
      cid,
      id: req!.id,
      ok: true,
      data: { ok: 1 },
      seq: 2,
    });
    await expect(pending).resolves.toBe(JSON.stringify({ ok: 1 }));

    // 随后 seq: 1 补到，按序应用；重复的 seq: 2 再次到来不会报错或二次兑现
    mockState.events?.onRemoteFrame?.({ type: 'rpc-event', cid, ch: 'evt', args: ['e1'], seq: 1 });
    mockState.events?.onRemoteFrame?.({
      type: 'rpc-result',
      cid,
      id: req!.id,
      ok: true,
      data: { ok: 2 },
      seq: 2,
    });
    expect(events).toEqual(['["e1"]']);
  });

  it('rpc-result 越过缺口先行兑现后，缺口仍会触发 rehello-gap 补发前置事件', async () => {
    const { frame, cid } = createOnlineTunnel();
    const pending = frame.invoke('settings:read', '[]');
    const req = mockState.sent.find(
      (m): m is Extract<PhoneToHost, { type: 'rpc-invoke' }> => m.type === 'rpc-invoke'
    );
    mockState.sent = [];

    mockState.events?.onRemoteFrame?.({
      type: 'rpc-result',
      cid,
      id: req!.id,
      ok: true,
      data: { ok: 1 },
      seq: 2,
    });
    await expect(pending).resolves.toBe(JSON.stringify({ ok: 1 }));

    vi.advanceTimersByTime(8_500);
    expect(hellos()).toHaveLength(1);
  });

  it('idle 忽略后台低优通道，仅存在核心请求或流缺口时返回 false', () => {
    const { tunnel, frame, cid } = createOnlineTunnel();
    expect(tunnel.idle('main')).toBe(true);

    // 后台低优通道在途时仍算 idle
    for (const ch of [
      'worktree:list',
      'worktree:statuses',
      'projects:get-icon',
      'projects:get-icons',
      'updater:getState',
    ]) {
      void frame.invoke(ch, '[]');
    }
    expect(tunnel.idle('main')).toBe(true);

    // 核心通道在途时不算 idle，直到返回
    const core = frame.invoke('settings:read', '[]');
    const coreReq = mockState.sent.findLast(
      (m): m is Extract<PhoneToHost, { type: 'rpc-invoke' }> =>
        m.type === 'rpc-invoke' && m.ch === 'settings:read'
    );
    expect(tunnel.idle('main')).toBe(false);

    mockState.events?.onRemoteFrame?.({
      type: 'rpc-result',
      cid,
      id: coreReq!.id,
      ok: true,
      data: {},
      seq: 1,
    });
    expect(tunnel.idle('main')).toBe(true);
    void core;

    // 即使只剩低优通道在途，只要 stream 有 seq 缺口仍不算 idle
    mockState.events?.onRemoteFrame?.({
      type: 'rpc-event',
      cid,
      ch: 'evt',
      args: [1],
      seq: 3,
    });
    expect(tunnel.idle('main')).toBe(false);
  });

  it('在线 ack 声明 v2 能力，支持 asset.bin 与 bpart 二进制分片重组及流控 ack', async () => {
    const tunnel = new DeskTunnel(
      DEVICE,
      () => {},
      () => {}
    );
    mockState.events?.onState('online');
    const acks = mockState.sent.filter((m) => m.type === 'remote-ack');
    expect(acks[0]).toEqual({ type: 'remote-ack', bytes: 0, gzip: true, v2: true });

    const assetPromise = tunnel.fetchAsset('r/app.js');
    const assetReq = mockState.sent.find(
      (m): m is Extract<PhoneToHost, { type: 'asset-get' }> => m.type === 'asset-get'
    );
    const bin = new Uint8Array([1, 2, 3, 4, 5]);
    mockState.events?.onRemoteFrame?.({
      type: 'asset',
      id: assetReq!.id,
      status: 200,
      mime: 'application/octet-stream',
      bin,
    });
    const asset = await assetPromise;
    expect(Buffer.from(asset.body).equals(Buffer.from(bin))).toBe(true);

    // bpart 多片传输与重组（超过 128KB 触发流控 ack）
    const { splitRemoteBinaryFrame } =
      await vi.importActual<typeof import('@enso/pair')>('@enso/pair');
    const bigPng = new Uint8Array(160_000).fill(7);
    const bigAssetReqPromise = tunnel.fetchAsset('r/big.png');
    const bigReq = mockState.sent
      .filter((m): m is Extract<PhoneToHost, { type: 'asset-get' }> => m.type === 'asset-get')
      .at(-1);
    const bparts = await splitRemoteBinaryFrame(
      { type: 'asset', id: bigReq!.id, status: 200, mime: 'image/png', bin: bigPng },
      () => 'bp-desk',
      { limit: 90_000 }
    );
    expect(bparts.length).toBeGreaterThan(1);
    for (const part of bparts) mockState.events?.onRemoteFrame?.(part as HostToRemote);

    const bigAsset = await bigAssetReqPromise;
    expect(Buffer.from(bigAsset.body).equals(Buffer.from(bigPng))).toBe(true);
    expect(mockState.sent.filter((m) => m.type === 'remote-ack').length).toBeGreaterThanOrEqual(2);
  });

  it('拆包 rpc-batch 按序触发 rpc-event 与 rpc-result 并忽略嵌套 rpc-batch', async () => {
    const { frame, cid } = createOnlineTunnel();
    const events: string[] = [];
    frame.on('evt', (payload) => events.push(payload));

    const invokePromise = frame.invoke('settings:read', '[]');
    const req = mockState.sent.find(
      (m): m is Extract<PhoneToHost, { type: 'rpc-invoke' }> => m.type === 'rpc-invoke'
    );

    mockState.events?.onRemoteFrame?.({
      type: 'rpc-batch',
      frames: [
        { type: 'rpc-event', cid, ch: 'evt', args: ['first'], seq: 1 },
        {
          type: 'rpc-batch',
          frames: [{ type: 'rpc-event', cid, ch: 'evt', args: ['nested'], seq: 99 }],
        } as never,
        { type: 'rpc-result', cid, id: req!.id, ok: true, data: { batched: 1 }, seq: 2 },
        { type: 'rpc-event', cid, ch: 'evt', args: ['third'], seq: 3 },
      ],
    });

    await expect(invokePromise).resolves.toBe(JSON.stringify({ batched: 1 }));
    expect(events).toEqual(['["first"]', '["third"]']);
  });

  it('冷启动 rpc-hello 附带 prefetch，支持 rpc-prefetch 命中消费与旧宿主即时回落', async () => {
    const tunnel = new DeskTunnel(
      DEVICE,
      () => {},
      () => {},
      {
        getPrefetch: () => [
          { ch: 'settings:read', args: [], h: 'hs1' },
          { ch: 'conversations:read', args: [], h: 'hc1' },
        ],
      }
    );
    tunnel.attach('main', () => {});
    mockState.events?.onState('online');
    const hello = hellos()[0] as Extract<PhoneToHost, { type: 'rpc-hello' }> & {
      prefetch?: unknown;
    };
    expect(hello.prefetch).toEqual([
      { ch: 'settings:read', args: [], h: 'hs1' },
      { ch: 'conversations:read', args: [], h: 'hc1' },
    ]);

    const t = tunnel as unknown as {
      takePrefetch: (key: string, expectedHash: string) => Promise<unknown> | null;
    };
    const settingsHit = t.takePrefetch('settings:read\0[]', 'hs1');
    expect(settingsHit).not.toBeNull();
    // hash 不匹配直接返回 null
    expect(t.takePrefetch('settings:read\0[]', 'other')).toBeNull();

    mockState.events?.onRemoteFrame?.({
      type: 'rpc-ready',
      cid: hello.cid,
      ok: true,
      resumed: false,
      version: 'v1',
      platform: 'darwin',
      leader: true,
      replay: true,
      prefetch: true,
    } as HostToRemote);

    mockState.events?.onRemoteFrame?.({
      type: 'rpc-prefetch',
      cid: hello.cid,
      more: true,
      items: [{ ch: 'settings:read', args: [], data: { __ensoCached: { h: 'hs1', same: 1 } } }],
    } as HostToRemote);

    await expect(settingsHit!).resolves.toEqual({ __ensoCached: { h: 'hs1', same: 1 } });
    // 首帧带 more: true 时，次级条目仍保持挂起，等待后续批次到达后再兑现
    const convHit = t.takePrefetch('conversations:read\0[]', 'hc1');
    expect(convHit).not.toBeNull();
    mockState.events?.onRemoteFrame?.({
      type: 'rpc-prefetch',
      cid: hello.cid,
      items: [
        { ch: 'conversations:read', args: [], data: { __ensoCached: { h: 'hc1', same: 1 } } },
      ],
    } as HostToRemote);
    // 已到站后再 takePrefetch 同样可直接消费一次
    await expect(convHit!).resolves.toEqual({ __ensoCached: { h: 'hc1', same: 1 } });
    expect(t.takePrefetch('conversations:read\0[]', 'hc1')).toBeNull();

    // 旧宿主（rpc-ready 没有 prefetch: true）立即以 null 结束等待
    const tunnelOld = new DeskTunnel(
      DEVICE,
      () => {},
      () => {},
      {
        getPrefetch: () => [{ ch: 'settings:read', args: [], h: 'hs1' }],
      }
    );
    tunnelOld.attach('main', () => {});
    mockState.events?.onState('online');
    const oldHello = hellos().at(-1)!;
    const oldPending = (
      tunnelOld as unknown as {
        takePrefetch: (key: string, expectedHash: string) => Promise<unknown> | null;
      }
    ).takePrefetch('settings:read\0[]', 'hs1');
    mockState.events?.onRemoteFrame?.({
      type: 'rpc-ready',
      cid: oldHello.cid,
      ok: true,
      resumed: false,
      version: 'v1',
      platform: 'darwin',
      leader: true,
      replay: true,
    });
    await expect(oldPending!).resolves.toBeNull();
  });

  it('冷启动 attach 早于 online 时预挂 prefetch，早到的 takePrefetch 直接复用 rpc-prefetch 结果', async () => {
    const tunnel = new DeskTunnel(
      DEVICE,
      () => {},
      () => {},
      {
        getPrefetch: () => [{ ch: 'settings:read', args: [], h: 'hs-early' }],
      }
    );
    // 尚未 online 就 attach + 请求 takePrefetch（模拟真实冷启动 iframe 抢跑）
    tunnel.attach('main', () => {});
    const t = tunnel as unknown as {
      takePrefetch: (key: string, expectedHash: string) => Promise<unknown> | null;
    };
    const earlyPending = t.takePrefetch('settings:read\0[]', 'hs-early');
    expect(earlyPending).not.toBeNull();

    mockState.events?.onState('online');
    const hello = hellos()[0] as Extract<PhoneToHost, { type: 'rpc-hello' }> & {
      prefetch?: unknown;
    };
    expect(hello.prefetch).toEqual([{ ch: 'settings:read', args: [], h: 'hs-early' }]);

    mockState.events?.onRemoteFrame?.({
      type: 'rpc-ready',
      cid: hello.cid,
      ok: true,
      resumed: false,
      version: 'v1',
      platform: 'darwin',
      leader: true,
      replay: true,
      prefetch: true,
    });
    mockState.events?.onRemoteFrame?.({
      type: 'rpc-prefetch',
      cid: hello.cid,
      items: [
        { ch: 'settings:read', args: [], data: { __ensoCached: { h: 'hs-early', same: 1 } } },
      ],
    });
    await expect(earlyPending!).resolves.toEqual({ __ensoCached: { h: 'hs-early', same: 1 } });
  });

  it('rpc-ready(prefetch) 刷新预取超时，大帧持续传输时顺延超时，晚到结果回填 prefetchReady', async () => {
    vi.useFakeTimers();
    try {
      const tunnel = new DeskTunnel(
        DEVICE,
        () => {},
        () => {},
        {
          getPrefetch: () => [{ ch: 'conversations:read', args: [], h: 'hc-slow' }],
        }
      );
      tunnel.attach('main', () => {});
      mockState.events?.onState('online');
      const hello = hellos()[0];
      const t = tunnel as unknown as {
        takePrefetch: (key: string, expectedHash: string) => Promise<unknown> | null;
      };
      const pending = t.takePrefetch('conversations:read\0[]', 'hc-slow');
      expect(pending).not.toBeNull();

      // 握手 3s 后才收到 rpc-ready(prefetch: true)：应刷新 4s 超时，不在第 4s 提前掐断
      await vi.advanceTimersByTimeAsync(3_000);
      mockState.events?.onRemoteFrame?.({
        type: 'rpc-ready',
        cid: hello.cid,
        ok: true,
        resumed: false,
        version: 'v1',
        platform: 'darwin',
        leader: true,
        replay: true,
        prefetch: true,
      });

      // 再过 2.5s（总计 5.5s > 4s）且期间收到大帧分片：不应超时
      await vi.advanceTimersByTimeAsync(2_500);
      mockState.events?.onRemoteFrame?.({
        type: 'part',
        pid: 'p1',
        index: 0,
        total: 2,
        data: 'chunk-0',
      });
      await vi.advanceTimersByTimeAsync(2_000);

      let settled = false;
      void pending!.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);

      // 后续不再有分片，等待超过顺延窗口后超时 resolve(null)
      await vi.advanceTimersByTimeAsync(4_000);
      await expect(pending!).resolves.toBeNull();

      // 晚到的 rpc-prefetch 回填到 prefetchReady，不白白丢弃
      mockState.events?.onRemoteFrame?.({
        type: 'rpc-prefetch',
        cid: hello.cid,
        more: true,
        items: [
          {
            ch: 'conversations:read',
            args: [],
            data: { __ensoCached: { h: 'hc-slow', same: 1 } },
          },
        ],
      });
      const lateHit = t.takePrefetch('conversations:read\0[]', 'hc-slow');
      expect(lateHit).not.toBeNull();
      await expect(lateHit!).resolves.toEqual({ __ensoCached: { h: 'hc-slow', same: 1 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('非首屏后台通道（agy:cachedModels / secretary:list 等）在途时不阻塞 idle', () => {
    const { tunnel, frame } = createOnlineTunnel();
    expect(tunnel.idle('main')).toBe(true);
    void frame.invoke('agy:cachedModels', '[]');
    void frame.invoke('memory:v2-migration-status', '[]');
    void frame.invoke('secretary:list', '[]');
    expect(tunnel.idle('main')).toBe(true);
    // 核心首屏通道仍在途时必须阻塞 idle
    void frame.invoke('agent:parent-history-tail', '[{"conversationId":"c1"}]');
    expect(tunnel.idle('main')).toBe(false);
  });

  it('冷启动核心通道加载期间暂缓发送后台通道，核心完成或切直连后立即放行', async () => {
    const tunnel = new DeskTunnel(
      DEVICE,
      () => {},
      () => {}
    );
    const frame = tunnel.attach('main', () => {});
    // 离线期间同时排队核心通道与后台通道
    const tailP = frame.invoke('agent:parent-history-tail', '[{"conversationId":"c1"}]');
    void frame.invoke('agy:cachedModels', '[]');
    void frame.invoke('secretary:list', '[]');

    mockState.events?.onState('online');
    const hello = hellos()[0];
    mockState.sent = [];
    mockState.events?.onRemoteFrame?.({
      type: 'rpc-ready',
      cid: hello.cid,
      ok: true,
      resumed: false,
      version: 'v1',
      platform: 'darwin',
      leader: true,
      replay: true,
    });

    // 首次 ready 后只发出核心通道，后台通道暂缓
    const sentChannels1 = mockState.sent
      .filter((m): m is Extract<PhoneToHost, { type: 'rpc-invoke' }> => m.type === 'rpc-invoke')
      .map((m) => m.ch);
    expect(sentChannels1).toEqual(['agent:parent-history-tail']);

    // 核心通道返回后，后台通道立刻放行
    const tailInvoke = mockState.sent.find(
      (m): m is Extract<PhoneToHost, { type: 'rpc-invoke' }> =>
        m.type === 'rpc-invoke' && m.ch === 'agent:parent-history-tail'
    )!;
    mockState.events?.onRemoteFrame?.({
      type: 'rpc-result',
      cid: hello.cid,
      id: tailInvoke.id,
      seq: 1,
      ok: true,
      data: { ok: true, messages: [] },
    });
    await tailP;

    const sentChannels2 = mockState.sent
      .filter((m): m is Extract<PhoneToHost, { type: 'rpc-invoke' }> => m.type === 'rpc-invoke')
      .map((m) => m.ch);
    expect(sentChannels2).toEqual([
      'agent:parent-history-tail',
      'agy:cachedModels',
      'secretary:list',
    ]);
  });

  it('回前台重连（resumed=true）仍在 relay 阶段时，同样优先发核心通道并暂缓后台通道', async () => {
    const { frame, cid } = createOnlineTunnel();
    // 模拟切后台断线，再回前台重连（relay 阶段）
    mockState.events?.onState('offline');
    mockState.events?.onTransport?.('relay');
    const tailP = frame.invoke('agent:parent-history-tail', '[{"conversationId":"c2"}]');
    void frame.invoke('worktree:list', '[]');
    void frame.invoke('secretary:schedules-list', '[]');

    mockState.events?.onState('online');
    mockState.sent = [];
    mockState.events?.onRemoteFrame?.({
      type: 'rpc-ready',
      cid,
      ok: true,
      resumed: true,
      version: 'v1',
      platform: 'darwin',
      leader: true,
      replay: true,
    });

    const sentBefore = mockState.sent
      .filter((m): m is Extract<PhoneToHost, { type: 'rpc-invoke' }> => m.type === 'rpc-invoke')
      .map((m) => m.ch);
    expect(sentBefore).toEqual(['agent:parent-history-tail']);

    // 直连打通后立即放行后台通道
    mockState.events?.onTransport?.('direct');
    const sentAfter = mockState.sent
      .filter((m): m is Extract<PhoneToHost, { type: 'rpc-invoke' }> => m.type === 'rpc-invoke')
      .map((m) => m.ch);
    expect(sentAfter).toEqual([
      'agent:parent-history-tail',
      'worktree:list',
      'secretary:schedules-list',
    ]);

    const tailInvoke = mockState.sent.find(
      (m): m is Extract<PhoneToHost, { type: 'rpc-invoke' }> =>
        m.type === 'rpc-invoke' && m.ch === 'agent:parent-history-tail'
    )!;
    mockState.events?.onRemoteFrame?.({
      type: 'rpc-result',
      cid,
      id: tailInvoke.id,
      seq: 1,
      ok: true,
      data: { ok: true, messages: [] },
    });
    await tailP;
  });

  it('原生 iOS 退后台 enso:background 只 conceal 不发 rpc-bye，避免切回被宿主拒掉续连', () => {
    const listeners = new Map<string, Array<(event: Event) => void>>();
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const addWin = (type: string, fn: (event: Event) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    };
    vi.stubGlobal('window', { addEventListener: addWin });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: () => {},
    });
    try {
      const { tunnel } = createOnlineTunnel();
      tunnel.start();
      mockState.sent = [];
      for (const fn of listeners.get('enso:background') ?? []) fn(new Event('enso:background'));
      expect(mockState.sent.some((m) => m.type === 'rpc-bye')).toBe(false);
      expect(mockState.sent.some((m) => m.type === 'presence')).toBe(true);
    } finally {
      vi.stubGlobal('window', origWindow);
      vi.stubGlobal('document', origDocument);
    }
  });

  it('无 seq 的 rpc-result（宿主拒绝或旧宿主响应）必须立即兑现，不被 ordered() 吞掉', async () => {
    const { frame, cid } = createOnlineTunnel();
    const p1 = frame.invoke(
      'agent:parent-history-tail',
      JSON.stringify([{ conversationId: 'c1' }])
    );
    const req1 = mockState.sent.find(
      (m): m is Extract<PhoneToHost, { type: 'rpc-invoke' }> => m.type === 'rpc-invoke'
    );
    expect(req1).toBeDefined();

    // 宿主拒绝时返回不带 seq 的 rpc-result
    mockState.events?.onRemoteFrame?.({
      type: 'rpc-result',
      cid,
      id: req1!.id,
      ok: false,
      error: 'remote-session-lost',
    });
    await expect(p1).rejects.toThrow('remote-session-lost');

    // 旧宿主无 seq 的成功响应同样立即兑现
    mockState.sent = [];
    const p2 = frame.invoke('settings:read', '[]');
    const req2 = mockState.sent.find(
      (m): m is Extract<PhoneToHost, { type: 'rpc-invoke' }> => m.type === 'rpc-invoke'
    );
    mockState.events?.onRemoteFrame?.({
      type: 'rpc-result',
      cid,
      id: req2!.id,
      ok: true,
      data: { ok: true },
    });
    await expect(p2).resolves.toBe(JSON.stringify({ ok: true }));
  });

  it('挂死 pending 在 rehello-watch 打印最老 channel 并在超限后超时收口，避免每 60s 无限空转', async () => {
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    vi.stubGlobal('window', { addEventListener: () => {} });
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => {} });
    try {
      const { tunnel, frame } = createOnlineTunnel();
      tunnel.start();
      const stuck = frame.invoke(
        'agent:parent-history-tail',
        JSON.stringify([{ conversationId: 'c1' }])
      );
      let rejected: Error | null = null;
      stuck.catch((err: Error) => {
        rejected = err;
      });

      // 推进 3 轮 rehello-watch（每轮最多 60s）
      await vi.advanceTimersByTimeAsync(22_000);
      expect(
        tunnel.trace.some(
          (line) =>
            line.includes('rehello-watch') && line.includes('oldest=agent:parent-history-tail')
        )
      ).toBe(true);
      expect(rejected).toBeNull();

      // 继续推进至超过 3 轮仍无回包：触发 timeout reject 并清空 pending，不再无限发 rehello-watch
      await vi.advanceTimersByTimeAsync(200_000);
      expect((rejected as Error | null)?.message).toBe('remote-invoke-timeout');
      const hellosBefore = hellos().length;
      await vi.advanceTimersByTimeAsync(180_000);
      expect(hellos().length).toBe(hellosBefore);
      expect(
        tunnel.trace.some(
          (line) => line.includes('timeout') && line.includes('agent:parent-history-tail')
        )
      ).toBe(true);
    } finally {
      vi.stubGlobal('window', origWindow);
      vi.stubGlobal('document', origDocument);
    }
  });

  it('rehello-watch 续上后按原 id 重发挂住的请求，原 id 的回包照常兑现', async () => {
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    vi.stubGlobal('window', { addEventListener: () => {} });
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => {} });
    try {
      const { tunnel, frame, cid } = createOnlineTunnel();
      tunnel.start();
      const invokes = () =>
        mockState.sent.filter(
          (m): m is Extract<PhoneToHost, { type: 'rpc-invoke' }> => m.type === 'rpc-invoke'
        );
      const read = frame.invoke('worktree:list', JSON.stringify([]));
      const write = frame.invoke('settings:write-key', JSON.stringify(['k', 'v']));
      const readId = invokes().find((m) => m.ch === 'worktree:list')!.id;
      const writeId = invokes().find((m) => m.ch === 'settings:write-key')!.id;

      await vi.advanceTimersByTimeAsync(22_000);
      expect(tunnel.trace.some((line) => line.includes('rehello-watch'))).toBe(true);
      mockState.sent = [];
      mockState.events?.onRemoteFrame?.({
        type: 'rpc-ready',
        cid,
        ok: true,
        resumed: true,
        version: 'v1',
        platform: 'darwin',
        leader: true,
        replay: true,
      });
      // 宿主按 id 去重：已受理的不重跑，回包在保留窗口里随续连补发，所以重发必须沿用原 id
      expect(invokes().find((m) => m.ch === 'worktree:list')?.id).toBe(readId);
      expect(invokes().find((m) => m.ch === 'settings:write-key')?.id).toBe(writeId);

      mockState.events?.onRemoteFrame?.({
        type: 'rpc-result',
        cid,
        id: readId,
        ok: true,
        data: ['wt'],
      });
      await expect(read).resolves.toBe(JSON.stringify(['wt']));
      mockState.events?.onRemoteFrame?.({
        type: 'rpc-result',
        cid,
        id: writeId,
        ok: true,
        data: 1,
      });
      await expect(write).resolves.toBe('1');
    } finally {
      vi.stubGlobal('window', origWindow);
      vi.stubGlobal('document', origDocument);
    }
  });

  it('低优后台通道（worktree:list）挂起不触发主 slot rehello-watch，超过 30s 独立超时收口', async () => {
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    try {
      const { tunnel, frame } = createOnlineTunnel();
      tunnel.start();
      mockState.sent = [];

      const bgPromise = frame.invoke('worktree:list', JSON.stringify([]));
      // 25s 内即使 worktree:list 没回包，也不应逼迫整个主 slot 发 rehello-watch
      await vi.advanceTimersByTimeAsync(25_000);
      expect(tunnel.trace.some((line) => line.includes('rehello-watch'))).toBe(false);
      expect(hellos()).toHaveLength(0);

      // 超过 30s 后低优请求独立超时 reject，记 bg-timeout
      const rejection = expect(bgPromise).rejects.toThrow('remote-invoke-timeout');
      await vi.advanceTimersByTimeAsync(7_000);
      await rejection;
      expect(tunnel.trace.some((line) => line.includes('bg-timeout'))).toBe(true);
      expect(tunnel.trace.some((line) => line.includes('rehello-watch'))).toBe(false);
      tunnel.stop();
    } finally {
      vi.stubGlobal('window', origWindow);
      vi.stubGlobal('document', origDocument);
    }
  });

  it('低优通道超时收口只拒绝它自己，同 slot 在途的主通道请求照常兑现', async () => {
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    try {
      const { tunnel, frame, cid } = createOnlineTunnel();
      tunnel.start();
      const bg = frame.invoke('worktree:list', JSON.stringify([]));
      const bgRejected = expect(bg).rejects.toThrow('remote-invoke-timeout');
      await vi.advanceTimersByTimeAsync(29_000);
      const main = frame.invoke('settings:read', '[]');
      await vi.advanceTimersByTimeAsync(3_000);
      await bgRejected;

      const req = mockState.sent
        .filter(
          (m): m is Extract<PhoneToHost, { type: 'rpc-invoke' }> =>
            m.type === 'rpc-invoke' && m.ch === 'settings:read'
        )
        .at(-1);
      expect(req).toBeDefined();
      mockState.events?.onRemoteFrame?.({
        type: 'rpc-result',
        cid,
        id: req!.id,
        ok: true,
        data: { ok: true },
      });
      await expect(main).resolves.toBe(JSON.stringify({ ok: true }));
      tunnel.stop();
    } finally {
      vi.stubGlobal('window', origWindow);
      vi.stubGlobal('document', origDocument);
    }
  });

  it('worktree:branches 无回包时即使 slot 未就绪、链路掉线再上线也在约 30s 内超时收口', async () => {
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    try {
      const { tunnel, frame } = createOnlineTunnel();
      tunnel.start();
      const branches = frame.invoke('worktree:branches', JSON.stringify(['/repo']));
      let rejected = null as Error | null;
      branches.catch((err: Error) => {
        rejected = err;
      });
      await vi.advanceTimersByTimeAsync(5_000);
      // 切后台掉线，回前台上线：slot 一直等不到 rpc-ready
      mockState.events?.onState('offline');
      await vi.advanceTimersByTimeAsync(10_000);
      mockState.events?.onState('online');
      await vi.advanceTimersByTimeAsync(17_000);
      expect(rejected?.message).toBe('remote-invoke-timeout');
      tunnel.stop();
    } finally {
      vi.stubGlobal('window', origWindow);
      vi.stubGlobal('document', origDocument);
    }
  });

  it('slot 未就绪的低优请求 30s 后收口，之后续上不再补发，迟到回包被忽略', async () => {
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    try {
      const { tunnel, frame, cid } = createOnlineTunnel();
      tunnel.start();
      // 掉线后发出的请求进离线队列
      mockState.events?.onState('offline');
      const statuses = frame.invoke('worktree:statuses', JSON.stringify([]));
      let rejected = null as Error | null;
      let resolved = false;
      statuses.then(
        () => {
          resolved = true;
        },
        (err: Error) => {
          rejected = err;
        }
      );
      await vi.advanceTimersByTimeAsync(10_000);
      mockState.events?.onState('online');
      await vi.advanceTimersByTimeAsync(22_000);
      expect(rejected?.message).toBe('remote-invoke-timeout');

      mockState.sent = [];
      mockState.events?.onRemoteFrame?.({
        type: 'rpc-ready',
        cid,
        ok: true,
        resumed: true,
        version: 'v1',
        platform: 'darwin',
        leader: true,
        replay: true,
      });
      await vi.advanceTimersByTimeAsync(0);
      const resent = mockState.sent.filter(
        (m) => m.type === 'rpc-invoke' && m.ch === 'worktree:statuses'
      );
      expect(resent).toHaveLength(0);

      // 宿主迟到的回包（任意 id）不会让已收口的请求再兑现
      for (let id = 1; id <= 20; id++) {
        mockState.events?.onRemoteFrame?.({ type: 'rpc-result', cid, id, ok: true, data: [] });
      }
      await Promise.resolve();
      expect(resolved).toBe(false);
      expect(tunnel.idle('main')).toBe(true);
      tunnel.stop();
    } finally {
      vi.stubGlobal('window', origWindow);
      vi.stubGlobal('document', origDocument);
    }
  });

  it('断链日志落盘并在下次上线时批量上传 link-diagnostics（不重复上传），rpc-invoke 透传 clientMsgId 且触发 onSlotReady', () => {
    const raw = new Map<string, string>();
    const journal = new LinkDropJournal(DEVICE.pairId, {
      storage: {
        getItem: (k) => raw.get(k) ?? null,
        setItem: (k, v) => raw.set(k, v),
        removeItem: (k) => raw.delete(k),
      },
    });
    const readyKinds: string[] = [];
    const tunnel = new DeskTunnel(
      DEVICE,
      () => {},
      () => {},
      { journal, onSlotReady: (kind) => readyKinds.push(kind) }
    );
    const frame = tunnel.attach('main', () => {});

    // 离线期间记录断链事件
    mockState.events?.onLinkDrop?.({
      cause: 'background-abort',
      transport: 'quic',
      code: 1006,
      posixError: 53,
      detail: 'ECONNABORTED',
    });
    expect(tunnel.linkDrops()).toHaveLength(1);

    // 上线时自动把未上报条目发给桌面
    mockState.sent = [];
    mockState.events?.onState('online');
    const uploads = mockState.sent.filter(
      (m): m is Extract<PhoneToHost, { type: 'link-diagnostics' }> => m.type === 'link-diagnostics'
    );
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.drops).toHaveLength(1);
    expect(uploads[0]?.drops[0]).toMatchObject({
      cause: 'background-abort',
      transport: 'quic',
      posixError: 53,
    });

    // 再次上线不会重复上传已上报的同一批
    mockState.sent = [];
    mockState.events?.onState('online');
    expect(mockState.sent.filter((m) => m.type === 'link-diagnostics')).toHaveLength(0);

    // rpc-ready 触发 onSlotReady，invoke 透传 clientMsgId
    const cid = hellos()[0]?.cid as string;
    mockState.events?.onRemoteFrame?.({
      type: 'rpc-ready',
      cid,
      ok: true,
      resumed: false,
      version: 'v1',
      platform: 'darwin',
      leader: true,
      replay: true,
    });
    expect(readyKinds).toEqual(['main']);
    expect(tunnel.isSlotReady('main')).toBe(true);

    mockState.sent = [];
    void frame.invoke('agent:prompt', JSON.stringify(['s1', 'hi']), { clientMsgId: 'cmsg-7' });
    const invokeMsg = mockState.sent.find(
      (m): m is Extract<PhoneToHost, { type: 'rpc-invoke' }> => m.type === 'rpc-invoke'
    );
    expect(invokeMsg?.clientMsgId).toBe('cmsg-7');
    tunnel.stop();
  });

  const readyTunnel = () => {
    const tunnel = new DeskTunnel(
      DEVICE,
      () => {},
      () => {}
    );
    const frame = tunnel.attach('main', () => {});
    mockState.events?.onState('online');
    const cid = hellos().at(-1)?.cid as string;
    const ready = (resumed: boolean) =>
      mockState.events?.onRemoteFrame?.({
        type: 'rpc-ready',
        cid,
        ok: true,
        resumed,
        version: 'v1',
        platform: 'darwin',
        leader: true,
        replay: true,
      });
    ready(false);
    const invoked = (channel: string) =>
      mockState.sent.filter((m) => m.type === 'rpc-invoke' && m.ch === channel);
    return { tunnel, frame, ready, invoked };
  };

  it('断线期间的远程点按立即失败，重连后既不补发也不重发', async () => {
    const { tunnel, frame, ready, invoked } = readyTunnel();
    for (const channel of ['browser:live-input', 'remote-screen:input']) {
      mockState.sent = [];
      const inflight = frame.invoke(channel, '["a"]');
      expect(invoked(channel)).toHaveLength(1);
      mockState.events?.onState('offline');
      const whileOffline = frame.invoke(channel, '["b"]');
      await expect(whileOffline).rejects.toThrow('remote-offline');

      mockState.sent = [];
      mockState.events?.onState('online');
      ready(true);
      await expect(inflight).rejects.toThrow('remote-offline');
      expect(invoked(channel)).toHaveLength(0);
    }
    // 对照：普通调用仍会在重连后补发
    mockState.events?.onState('offline');
    void frame.invoke('files:read', '["x"]').catch(() => {});
    mockState.sent = [];
    mockState.events?.onState('online');
    ready(true);
    expect(invoked('files:read')).toHaveLength(1);
    tunnel.stop();
  });

  it('取消的调用在重连后不再发出', async () => {
    const { tunnel, frame, ready, invoked } = readyTunnel();
    mockState.events?.onState('offline');
    const abort = new AbortController();
    const call = frame.invoke('agent:approval-respond', '["s1","a1","allow"]', {
      signal: abort.signal,
    });
    abort.abort();
    await expect(call).rejects.toThrow('remote-invoke-cancelled');
    mockState.sent = [];
    mockState.events?.onState('online');
    ready(true);
    expect(invoked('agent:approval-respond')).toHaveLength(0);
    tunnel.stop();
  });
});
