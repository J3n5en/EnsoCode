import {
  type DirectPeer,
  FOREGROUND_STALE_HIDDEN_MS,
  openFrame,
  type PairedDevice,
  type PhoneToHost,
  sealFrame,
  VISIBILITY_PROBE_MS,
} from '@enso/pair';
import { emptyGuestView } from '@shared/pair/guestProjection';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ClientEvents, PairClient } from './client';
import type { PhoneCacheData, PhoneCacheStore } from './sessionCache';

const heartbeatMock = vi.hoisted(() => ({
  probe: vi.fn(),
  setIntervalMs: vi.fn(),
  onDead: null as (() => void) | null,
}));
vi.mock('./theme', () => ({ setHostTheme: vi.fn() }));
vi.mock('./stubs/settings-store', () => ({
  setCompactReadOnlyTools: vi.fn(),
  setExpandLiveEdits: vi.fn(),
  setTerminalAppearance: vi.fn(),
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
  onopen?: () => void;
  onclose?: (event: { code: number; reason: string }) => void;
  onmessage?: (event: { data: ArrayBuffer | string }) => void;
  sent: PhoneToHost[] = [];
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
  receive(payload: unknown) {
    this.onmessage?.({ data: new TextEncoder().encode(JSON.stringify(payload)).buffer });
  }
  close(code = 1000, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

/** 原样收发二进制帧：明文帧模型带 nonce 头，不能按 JSON 解析 */
class RawSocket extends Socket {
  raw: Uint8Array[] = [];
  override send(frame: ArrayBuffer) {
    this.raw.push(new Uint8Array(frame));
  }
  deliver(frame: Uint8Array) {
    this.onmessage?.({ data: frame.slice().buffer });
  }
}

/**
 * 明文帧：1 字节版本 + 12 字节 nonce + JSON，与真实密文帧同布局。
 * 防重放只看 nonce 与载荷里的 replay 戳，换成明文后不依赖 WebCrypto 的异步时序。
 */
async function plainSeal(
  _key: Uint8Array,
  payload: unknown,
  nonce: Uint8Array = crypto.getRandomValues(new Uint8Array(12))
): Promise<Uint8Array> {
  const body = new TextEncoder().encode(JSON.stringify(payload));
  const frame = new Uint8Array(13 + body.length);
  frame[0] = 1;
  frame.set(nonce, 1);
  frame.set(body, 13);
  return frame;
}
async function plainOpen(_key: Uint8Array, frame: Uint8Array): Promise<unknown> {
  return JSON.parse(new TextDecoder().decode(frame.subarray(13)));
}

const device: PairedDevice = {
  pairId: 'desktop-a',
  token: 'token',
  contentKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  relayUrl: 'https://relay.test',
  deviceName: 'Desktop',
  pairedAt: 1,
};
const text = (value: string) => ({
  role: 'user' as const,
  content: [{ type: 'text' as const, text: value }],
});
const cursor = { epoch: 'epoch-a', seq: 0 };
function cached(): PhoneCacheData {
  return {
    catalog: [{ id: 's', title: 'Cached', projectId: 'p', projectName: 'Project', status: 'idle' }],
    pinnedOrder: ['s'],
    projects: [{ id: 'p', name: 'Project', path: '/project' }],
    projectGroups: [],
    providers: [],
    sessions: [
      { id: 's', view: { ...emptyGuestView(), messages: new Map([[0, text('old')]]) }, cursor },
    ],
  };
}

async function settle() {
  for (let i = 0; i < 80; i++) await Promise.resolve();
}

function stubDirectPeer(): DirectPeer {
  return {
    createOffer: async () => 'offer-sdp',
    acceptOffer: async () => 'answer-sdp',
    acceptAnswer: async () => {},
    addIceCandidate: async () => {},
    onIceCandidate: () => () => {},
    onOpen: () => () => {},
    onMessage: () => () => {},
    onClose: () => () => {},
    send: () => true,
    close() {},
  };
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
    fireMessage: (bytes: Uint8Array) => onMessage(bytes),
    fireClose: () => onClose(),
  };
}

describe('PairClient 缓存与续传', () => {
  let client: PairClient;
  let cache: PhoneCacheStore;
  let events: ClientEvents;
  beforeEach(() => {
    vi.useFakeTimers();
    Socket.all = [];
    heartbeatMock.probe.mockClear();
    heartbeatMock.onDead = null;
    vi.stubGlobal('WebSocket', Socket);
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    cache = {
      load: vi.fn(async () => cached()),
      save: vi.fn(async () => {}),
      clear: vi.fn(async () => {}),
    };
    events = {
      onState: vi.fn(),
      onCatalog: vi.fn(),
      onProjects: vi.fn(),
      onProviders: vi.fn(),
      onSession: vi.fn(),
      onSync: vi.fn(),
      onGhostSession: vi.fn(),
    };
    client = new PairClient(device, events, null, cache);
  });
  afterEach(() => {
    client.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function start() {
    client.connect();
    client.subscribe('s');
    await settle();
    const socket = Socket.all[0];
    socket.open();
    await settle();
    return socket;
  }
  function subscription(socket: Socket) {
    const command = socket.sent.filter((item) => item.type === 'subscribe').at(-1);
    expect(command?.type).toBe('subscribe');
    if (command?.type !== 'subscribe') throw new Error('Missing subscription');
    return command;
  }
  function replay(socket: Socket, seq = 0, replayEvents: unknown[] = []) {
    socket.receive({
      type: 'session-sync',
      sessionId: 's',
      requestId: subscription(socket).sync?.requestId,
      mode: 'replay',
      fromSeq: 0,
      cursor: { ...cursor, seq },
      events: replayEvents,
    });
  }

  it('网络未恢复也先显示缓存目录和正文，正文与游标一起续传', async () => {
    const socket = await start();
    expect(events.onCatalog).toHaveBeenCalledWith(cached().catalog, ['s']);
    expect(client.getSession('s')?.messages.get(0)).toEqual(text('old'));
    expect(subscription(socket).sync?.cursor).toEqual(cursor);
    expect(events.onSync).toHaveBeenLastCalledWith('syncing');
    expect(events.onSession).toHaveBeenCalledWith(
      's',
      expect.objectContaining({ messages: expect.any(Map) })
    );
  });

  it('零增量即完成同步，不再等待或请求快照', async () => {
    const socket = await start();
    const count = socket.sent.length;
    replay(socket);
    await settle();
    expect(events.onSync).toHaveBeenLastCalledWith('synced');
    expect(socket.sent).toHaveLength(count);
    expect(client.getSession('s')?.messages.get(0)).toEqual(text('old'));
  });

  it('同一消息下标的更新和截断按事件序号补齐，并原子保存新游标', async () => {
    const socket = await start();
    replay(socket, 3, [
      { type: 'message-upsert', sessionId: 's', index: 0, message: text('updated') },
      { type: 'message-upsert', sessionId: 's', index: 1, message: text('removed') },
      { type: 'messages-truncated', sessionId: 's', length: 1 },
    ]);
    await settle();
    expect([...(client.getSession('s')?.messages ?? [])]).toEqual([[0, text('updated')]]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cache.save).toHaveBeenCalledWith(
      device.pairId,
      expect.objectContaining({
        sessions: [
          expect.objectContaining({
            id: 's',
            cursor: { ...cursor, seq: 3 },
            view: expect.objectContaining({ messages: new Map([[0, text('updated')]]) }),
          }),
        ],
      })
    );
  });

  it('丢弃重复live事件，序号断档只重订阅一次且保留旧内容', async () => {
    const socket = await start();
    replay(socket);
    await settle();
    const event = {
      type: 'agent-event',
      cursor: { ...cursor, seq: 1 },
      event: {
        type: 'ask-request',
        sessionId: 's',
        ask: { requestId: 'ask', question: 'Continue?' },
      },
    };
    socket.receive(event);
    socket.receive(event);
    await settle();
    expect(client.getSession('s')?.asks).toHaveLength(1);
    const before = socket.sent.filter((item) => item.type === 'subscribe').length;
    socket.receive({ ...event, cursor: { ...cursor, seq: 3 } });
    socket.receive({ ...event, cursor: { ...cursor, seq: 4 } });
    await settle();
    expect(socket.sent.filter((item) => item.type === 'subscribe')).toHaveLength(before + 1);
    expect(subscription(socket).sync?.cursor).toEqual({ ...cursor, seq: 1 });
    expect(client.getSession('s')?.messages.get(0)).toEqual(text('old'));
  });

  it('切会话后旧同步应答不得覆盖新订阅或解除同步中', async () => {
    const socket = await start();
    const oldId = subscription(socket).sync?.requestId;
    client.subscribe('other');
    await settle();
    socket.receive({
      type: 'session-sync',
      sessionId: 's',
      requestId: oldId,
      mode: 'replay',
      fromSeq: 0,
      cursor,
      events: [],
    });
    await settle();
    expect(events.onSync).toHaveBeenLastCalledWith('syncing');
  });

  it('只有旧localStorage消息游标而没有正文时，不能假装可续传', async () => {
    vi.mocked(cache.load).mockResolvedValue(null);
    localStorage.setItem(`enso-phone-cursors:${device.pairId}`, JSON.stringify({ s: 900 }));
    const socket = await start();
    expect(subscription(socket).sinceIndex).toBeUndefined();
    expect(subscription(socket).sync?.cursor).toBeUndefined();
    socket.receive({
      type: 'agent-event',
      event: {
        type: 'snapshot',
        sessions: [{ sessionId: 's', baseIndex: 0, messages: [text('legacy')] }],
      },
    });
    await settle();
    expect(client.getSession('s')?.messages.get(0)).toEqual(text('legacy'));
    expect(events.onSync).toHaveBeenLastCalledWith('synced');
  });

  it('缓存加载中关闭客户端，迟到的缓存不能上墙或重建连接', async () => {
    let resolve!: (value: PhoneCacheData) => void;
    vi.mocked(cache.load).mockReturnValue(
      new Promise((done) => {
        resolve = done;
      })
    );
    client.connect();
    client.close();
    resolve(cached());
    await settle();
    expect(events.onSession).not.toHaveBeenCalled();
    expect(Socket.all).toHaveLength(0);
  });

  it('桌面撤销配对会删除缓存并阻止节流写入复活数据', async () => {
    const socket = await start();
    replay(socket);
    await settle();
    socket.onmessage?.({ data: JSON.stringify({ type: 'revoked' }) });
    await settle();
    const saves = vi.mocked(cache.save).mock.calls.length;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cache.clear).toHaveBeenCalledWith(device.pairId);
    expect(cache.save).toHaveBeenCalledTimes(saves);
    expect(events.onState).toHaveBeenLastCalledWith('unauthorized');
  });

  it('收到 4001 只停链：保留缓存、不重连、状态是 replaced 而不是配对失效', async () => {
    const socket = await start();
    const sockets = Socket.all.length;
    const clears = vi.mocked(cache.clear).mock.calls.length;
    socket.close(4001, 'replaced');
    await settle();
    expect(events.onState).toHaveBeenLastCalledWith('replaced');
    expect(cache.clear).toHaveBeenCalledTimes(clears);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(Socket.all).toHaveLength(sockets);
    client.connect();
    await settle();
    expect(Socket.all).toHaveLength(sockets);
  });

  it('新epoch快照替换旧缓存，不能混入上一代的历史前缀', async () => {
    const socket = await start();
    socket.receive({
      type: 'session-sync',
      sessionId: 's',
      requestId: subscription(socket).sync?.requestId,
      mode: 'snapshot',
      cursor: { epoch: 'new-epoch', seq: 0 },
      snapshot: {
        type: 'snapshot',
        sessions: [{ sessionId: 's', baseIndex: 1, messages: [text('new branch')] }],
      },
    });
    await settle();
    expect([...(client.getSession('s')?.messages ?? [])]).toEqual([[1, text('new branch')]]);
    expect(events.onSync).toHaveBeenLastCalledWith('synced');
  });

  it('resume 空快照不能清掉缓存正文，避免打开 PWA 只剩正在读取历史', async () => {
    const socket = await start();
    const requestId = subscription(socket).sync?.requestId;
    socket.receive({
      type: 'session-sync',
      sessionId: 's',
      requestId,
      mode: 'snapshot',
      cursor: { epoch: 'resume-epoch', seq: 0 },
      snapshot: {
        type: 'snapshot',
        sessions: [{ sessionId: 's', baseIndex: 0, messages: [], status: 'running' }],
      },
    });
    await settle();
    expect(client.getSession('s')?.messages.get(0)).toEqual(text('old'));
    expect(client.getSession('s')?.status).toBe('running');
    expect(events.onSession).toHaveBeenCalledWith(
      's',
      expect.objectContaining({ messages: expect.any(Map) })
    );
  });

  it('旧端空 snapshot 事件也不能把已上墙的缓存清成加载态', async () => {
    const socket = await start();
    replay(socket);
    await settle();
    socket.receive({
      type: 'agent-event',
      event: {
        type: 'snapshot',
        sessions: [{ sessionId: 's', baseIndex: 0, messages: [], status: 'running' }],
      },
    });
    await settle();
    expect(client.getSession('s')?.messages.get(0)).toEqual(text('old'));
  });

  it('异步解密串行归并，较快的后帧不能越过前帧触发假断档', async () => {
    const socket = await start();
    replay(socket);
    await settle();
    let release!: (event: unknown) => void;
    vi.mocked(openFrame).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    const first = {
      type: 'agent-event',
      cursor: { ...cursor, seq: 1 },
      event: { type: 'message-upsert', sessionId: 's', index: 0, message: text('first') },
    };
    socket.receive(first);
    socket.receive({
      type: 'agent-event',
      cursor: { ...cursor, seq: 2 },
      event: { type: 'message-upsert', sessionId: 's', index: 0, message: text('last') },
    });
    await settle();
    release(first);
    await settle();
    expect(client.getSession('s')?.messages.get(0)).toEqual(text('last'));
    expect(events.onSync).toHaveBeenLastCalledWith('synced');
  });

  it('权威目录删除会话，同时删除缓存正文而不保留幽灵会话', async () => {
    const socket = await start();
    socket.receive({ type: 'catalog', entries: [] });
    await settle();
    expect(client.getSession('s')).toBeUndefined();
    expect(events.onGhostSession).toHaveBeenCalledWith('s');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cache.save).toHaveBeenLastCalledWith(
      device.pairId,
      expect.objectContaining({ sessions: [] })
    );
  });

  it('缓存不可用仍建立连接，以无游标快照恢复', async () => {
    vi.mocked(cache.load).mockRejectedValue(new Error('storage denied'));
    const socket = await start();
    expect(subscription(socket).sync).toEqual({ requestId: expect.any(String) });
  });

  it('截断早于缓存尾窗时回退快照，不能把剩余历史误显示为空', async () => {
    const data = cached();
    data.sessions[0].view.messages = new Map([[100, text('tail')]]);
    vi.mocked(cache.load).mockResolvedValue(data);
    const socket = await start();
    replay(socket, 1, [{ type: 'messages-truncated', sessionId: 's', length: 80 }]);
    await settle();
    expect(subscription(socket).sync?.cursor).toBeUndefined();
    expect(events.onSync).toHaveBeenLastCalledWith('syncing');
    expect(client.getSession('s')?.messages.get(100)).toEqual(text('tail'));
  });

  it('手机刚新建的会话沿用实时订阅，不因尚无快照而吞掉首轮事件', async () => {
    const socket = await start();
    client.subscribe('fresh', { fresh: true });
    await settle();
    expect(subscription(socket).sync).toBeUndefined();
    client.subscribe('fresh');
    await settle();
    expect(subscription(socket).sync).toBeUndefined();
    socket.receive({
      type: 'agent-event',
      event: { type: 'message-upsert', sessionId: 'fresh', index: 0, message: text('first turn') },
    });
    await settle();
    expect(events.onSync).toHaveBeenLastCalledWith('synced');
    expect(client.getSession('fresh')?.messages.get(0)).toEqual(text('first turn'));
  });

  it('空 session-sync 给出空视图并结束 syncing，时间线不再停在读取历史', async () => {
    const socket = await start();
    client.subscribe('empty');
    await settle();
    expect(events.onSync).toHaveBeenLastCalledWith('syncing');
    expect(client.getSession('empty')).toBeUndefined();
    socket.receive({
      type: 'session-sync',
      sessionId: 'empty',
      requestId: subscription(socket).sync?.requestId,
      mode: 'snapshot',
      cursor: { epoch: 'empty-epoch', seq: 0 },
      snapshot: {
        type: 'snapshot',
        sessions: [{ sessionId: 'empty', baseIndex: 0, messages: [] }],
      },
    });
    await settle();
    expect(events.onSync).toHaveBeenLastCalledWith('synced');
    const view = client.getSession('empty');
    expect(view).toBeDefined();
    expect(view?.messages.size).toBe(0);
  });

  it('新建会话收到带 cursor 的事件时升级为同步协议，而不是空转重订阅', async () => {
    const socket = await start();
    client.subscribe('fresh', { fresh: true });
    await settle();
    const before = socket.sent.filter((item) => item.type === 'subscribe').length;
    const live = {
      type: 'agent-event',
      cursor: { epoch: 'fresh-epoch', seq: 1 },
      event: { type: 'message-upsert', sessionId: 'fresh', index: 0, message: text('first turn') },
    };
    socket.receive(live);
    socket.receive(live);
    await settle();
    expect(socket.sent.filter((item) => item.type === 'subscribe')).toHaveLength(before + 1);
    expect(subscription(socket).sync).toEqual({ requestId: expect.any(String) });
  });

  it('会话失效通知用新 epoch 触发一次重订阅，并带上旧游标', async () => {
    const socket = await start();
    replay(socket);
    await settle();
    const before = socket.sent.filter((item) => item.type === 'subscribe').length;
    socket.receive({
      type: 'agent-event',
      cursor: { epoch: 'epoch-b', seq: 0 },
      event: { type: 'session-invalidated', sessionId: 's' },
    });
    await settle();
    expect(socket.sent.filter((item) => item.type === 'subscribe')).toHaveLength(before + 1);
    expect(subscription(socket).sync?.cursor).toEqual(cursor);
  });

  it('切换传输通道时live抢在同步应答前到达，补拉未被应答覆盖的末条事件', async () => {
    const socket = await start();
    const requestId = subscription(socket).sync?.requestId;
    socket.receive({
      type: 'agent-event',
      cursor: { ...cursor, seq: 1 },
      event: { type: 'message-upsert', sessionId: 's', index: 0, message: text('raced') },
    });
    replay(socket);
    await settle();
    expect(subscription(socket).sync?.requestId).not.toBe(requestId);
    expect(subscription(socket).sync?.cursor).toEqual(cursor);
    expect(events.onSync).toHaveBeenLastCalledWith('syncing');
    replay(socket, 1, [
      { type: 'message-upsert', sessionId: 's', index: 0, message: text('raced') },
    ]);
    await settle();
    expect(client.getSession('s')?.messages.get(0)).toEqual(text('raced'));
    expect(events.onSync).toHaveBeenLastCalledWith('synced');
  });

  it('同步应答已覆盖提前到达的live事件，不重复订阅形成追赶循环', async () => {
    const socket = await start();
    const requestId = subscription(socket).sync?.requestId;
    const event = { type: 'message-upsert', sessionId: 's', index: 0, message: text('covered') };
    socket.receive({ type: 'agent-event', cursor: { ...cursor, seq: 1 }, event });
    replay(socket, 1, [event]);
    await settle();
    expect(subscription(socket).sync?.requestId).toBe(requestId);
    expect(client.getSession('s')?.messages.get(0)).toEqual(text('covered'));
    expect(events.onSync).toHaveBeenLastCalledWith('synced');
  });

  it('同步应答丢失时以同一requestId重试，成功后停止重试', async () => {
    const socket = await start();
    const command = subscription(socket);
    const count = socket.sent.filter((item) => item.type === 'subscribe').length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.sent.filter((item) => item.type === 'subscribe')).toHaveLength(count + 1);
    expect(subscription(socket)).toEqual(command);
    replay(socket);
    await settle();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(socket.sent.filter((item) => item.type === 'subscribe')).toHaveLength(count + 1);
    expect(events.onSync).toHaveBeenLastCalledWith('synced');
  });

  it('仅展示旧缓存不重复写盘；前后台重复flush不刷新过期时间', async () => {
    await start();
    client.flushCache();
    client.flushCache();
    await settle();
    expect(cache.save).not.toHaveBeenCalled();
  });

  it('幽灵会话的残留live帧不能重新订阅已删除会话', async () => {
    const socket = await start();
    socket.receive({ type: 'catalog', entries: [] });
    await settle();
    socket.receive({
      type: 'agent-event',
      cursor: { ...cursor, seq: 1 },
      event: { type: 'status', sessionId: 's', status: 'idle' },
    });
    await settle();
    expect(subscription(socket).sessionId).toBeNull();
    expect(client.getSession('s')).toBeUndefined();
  });

  it('onopen 已进房后 host-online 不再重复 snapshot/subscribe', async () => {
    const socket = await start();
    const before = socket.sent.map((item) => item.type);
    expect(before.filter((type) => type === 'snapshot')).toHaveLength(1);
    expect(before.filter((type) => type === 'subscribe')).toHaveLength(1);
    socket.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
    await settle();
    expect(socket.sent.filter((item) => item.type === 'snapshot')).toHaveLength(1);
    expect(socket.sent.filter((item) => item.type === 'subscribe')).toHaveLength(1);
  });

  it('host 掉线后再上线才重新 snapshot/subscribe', async () => {
    const socket = await start();
    socket.onmessage?.({ data: JSON.stringify({ type: 'host-offline' }) });
    await settle();
    socket.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
    await settle();
    expect(socket.sent.filter((item) => item.type === 'snapshot')).toHaveLength(2);
    expect(socket.sent.filter((item) => item.type === 'subscribe')).toHaveLength(2);
  });

  // 真实场景：电脑重连中继时新连接顶替半开旧连接，中继只发 host-online、不发 host-offline；
  // host 进房已清空本设备订阅，手机不重新进房则正在看的会话正文冻结
  it('host 重新进房只来 host-online 时也重新 snapshot/subscribe', async () => {
    const socket = await start();
    socket.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
    await settle();
    socket.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
    await settle();
    expect(socket.sent.filter((item) => item.type === 'snapshot')).toHaveLength(2);
    expect(socket.sent.filter((item) => item.type === 'subscribe')).toHaveLength(2);
  });

  it('后台超过阈值回前台立即换 socket，不等 ping', async () => {
    const socket = await start();
    client.conceal();
    vi.setSystemTime(Date.now() + FOREGROUND_STALE_HIDDEN_MS);
    client.nudge('visibility');
    await settle();
    expect(socket.readyState).toBe(3);
    expect(Socket.all).toHaveLength(2);
  });

  it('短暂切后台（5s < 15s）只探活不拆 OPEN socket；探活超时后立即重连', async () => {
    const socket = await start();
    client.conceal();
    await vi.advanceTimersByTimeAsync(5_000);
    client.nudge('visibility');
    await settle();
    expect(socket.readyState).toBe(1);
    expect(Socket.all).toHaveLength(1);
    expect(heartbeatMock.probe).toHaveBeenCalledWith(VISIBILITY_PROBE_MS);
    // 半开超时触发 onDead：立即关旧链并在 0ms 退避后重连
    heartbeatMock.onDead?.();
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(Socket.all).toHaveLength(2);
  });

  it('已经 CONNECTING 时回前台不另开一条', async () => {
    client.connect();
    await settle();
    expect(Socket.all).toHaveLength(1);
    expect(Socket.all[0].readyState).toBe(0);
    client.conceal();
    vi.setSystemTime(Date.now() + FOREGROUND_STALE_HIDDEN_MS);
    client.nudge('visibility');
    await settle();
    expect(Socket.all).toHaveLength(1);
  });

  it('后台过阈值回前台：直连 offer 等新中继就绪再发，不丢在旧 socket', async () => {
    client.close();
    client = new PairClient(device, events, () => stubDirectPeer(), cache);
    const socket = await start();
    socket.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
    socket.receive({ type: 'host-info', capabilities: ['direct-v1'], iceServers: [] });
    await settle();
    const offersOnOld = socket.sent.filter((item) => item.type === 'direct-offer');
    expect(offersOnOld).not.toHaveLength(0);

    client.conceal();
    vi.setSystemTime(Date.now() + FOREGROUND_STALE_HIDDEN_MS);
    client.nudge('visibility');
    await settle();
    expect(Socket.all).toHaveLength(2);
    expect(socket.sent.filter((item) => item.type === 'direct-offer')).toHaveLength(
      offersOnOld.length
    );

    const next = Socket.all[1];
    next.open();
    next.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
    await settle();
    expect(next.sent.filter((item) => item.type === 'direct-offer')).not.toHaveLength(0);
  });

  it('直连还通时换中继 socket 不报连接中：上层请求照常经直连发出', async () => {
    client.close();
    const live = liveDirectPeer();
    client = new PairClient(device, events, () => live.peer, cache);
    const socket = await start();
    socket.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
    socket.receive({ type: 'host-info', capabilities: ['direct-v1'], iceServers: [] });
    await settle();
    live.fireOpen();
    live.fireMessage(new Uint8Array([0x03]));
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(client.transport()).toBe('direct');
    vi.mocked(events.onState).mockClear();

    client.conceal();
    vi.setSystemTime(Date.now() + FOREGROUND_STALE_HIDDEN_MS);
    client.nudge('visibility');
    await settle();
    expect(Socket.all).toHaveLength(2);
    expect(events.onState).not.toHaveBeenCalledWith('connecting');

    // 新中继进房后也不拆还活着的直连重协商
    const next = Socket.all[1];
    next.open();
    next.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
    await settle();
    live.fireMessage(new Uint8Array([0x03]));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(next.sent.some((item) => item.type === 'direct-close')).toBe(false);
    expect(next.sent.some((item) => item.type === 'direct-offer')).toBe(false);
    expect(client.transport()).toBe('direct');
  });

  it('host 重新进房后、收到它新一轮帧之前的命令走中继：直连上的会先于进房通知到达而被锁定的 host 丢掉', async () => {
    client.close();
    const directSent: Uint8Array[] = [];
    const live = liveDirectPeer((bytes) => directSent.push(bytes));
    client = new PairClient(device, events, () => live.peer, cache);
    const socket = await start();
    socket.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
    socket.receive({ type: 'host-info', capabilities: ['direct-v1'], iceServers: [] });
    await settle();
    live.fireOpen();
    live.fireMessage(new Uint8Array([0x03]));
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(client.transport()).toBe('direct');

    socket.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
    await settle();
    const before = directSent.length;
    client.send({ type: 'prompt', sessionId: 's', text: 'early' });
    await settle();
    expect(directSent.length).toBe(before);
    expect(socket.sent.some((item) => item.type === 'prompt')).toBe(true);

    await vi.advanceTimersByTimeAsync(3_000);
    client.send({ type: 'prompt', sessionId: 's', text: 'later' });
    await settle();
    expect(directSent.length).toBeGreaterThan(before);
  });

  it('直连 RTT 明显差于中继时发 probe 并钉在中继', async () => {
    client.close();
    const live = liveDirectPeer();
    client = new PairClient(device, events, () => live.peer, cache);
    const socket = await start();
    socket.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
    socket.receive({ type: 'host-info', capabilities: ['direct-v1'], iceServers: [] });
    await settle();
    vi.setSystemTime(10_000);
    live.fireOpen();
    await settle();
    const probe = socket.sent.filter((item) => item.type === 'probe').at(-1);
    expect(probe?.type).toBe('probe');
    if (probe?.type !== 'probe') throw new Error('missing probe');
    vi.setSystemTime(10_025);
    socket.receive({ type: 'probe-ack', nonce: probe.nonce });
    await settle();
    vi.setSystemTime(10_120);
    live.fireMessage(new Uint8Array([0x03]));
    await settle();
    expect(client.transport()).toBe('relay');
    expect(socket.sent.some((item) => item.type === 'direct-close')).toBe(true);
  });

  describe('回前台直连恢复', () => {
    let peers: ReturnType<typeof liveDirectPeer>[];
    let trace: string[];

    /** 直连已通：直连 17ms；measure 时中继 E2E 150ms，否则测速窗口超时无中继样本 */
    async function directClient(measure: boolean) {
      client.close();
      peers = [];
      trace = [];
      events.onDirectDiagnostic = (line) => trace.push(line);
      client = new PairClient(
        device,
        events,
        () => {
          const live = liveDirectPeer();
          peers.push(live);
          return live.peer;
        },
        cache
      );
      const socket = await start();
      socket.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
      socket.receive({ type: 'host-info', capabilities: ['direct-v1'], iceServers: [] });
      await settle();
      vi.setSystemTime(10_000);
      peers[0].fireOpen();
      await settle();
      vi.setSystemTime(10_017);
      peers[0].fireMessage(new Uint8Array([0x03]));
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
      return socket;
    }
    const offers = (socket: Socket, gen: number) =>
      socket.sent.filter((item) => item.type === 'direct-offer' && item.gen === gen);

    it('中继在重拨时直连断开：新中继 host-online 当下就发 offer，不再等 1.4–2.6s 退避', async () => {
      const socket = await directClient(false);
      vi.mocked(events.onState).mockClear();
      client.conceal();
      await vi.advanceTimersByTimeAsync(5_000);
      socket.close();
      client.nudge('visibility');
      peers[0].fireClose();
      await settle();
      expect(client.transport()).toBe('relay');
      const next = Socket.all.at(-1)!;
      expect(next).not.toBe(socket);
      expect(offers(socket, 2)).toHaveLength(0);

      next.open();
      next.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
      await settle();
      expect(offers(next, 2)).toHaveLength(1);
      expect(events.onState).not.toHaveBeenCalledWith('host-offline');
    });

    it('中继还活着：回前台直连断开立刻经中继发 offer，与中继探活并行', async () => {
      const socket = await directClient(false);
      client.conceal();
      await vi.advanceTimersByTimeAsync(5_000);
      client.nudge('visibility');
      expect(heartbeatMock.probe).toHaveBeenCalled();
      peers[0].fireClose();
      await settle();
      expect(offers(socket, 2)).toHaveLength(1);
      expect(trace).toContain('direct-resume start phase=connected');
    });

    it('恢复时上次直连远快于中继：新通道一开就切直连，跳过测速', async () => {
      const socket = await directClient(true);
      client.conceal();
      await vi.advanceTimersByTimeAsync(5_000);
      client.nudge('visibility');
      peers[0].fireClose();
      await settle();
      expect(offers(socket, 2)).toHaveLength(1);
      peers[1].fireOpen();
      await settle();
      expect(client.transport()).toBe('direct');
      expect(trace.some((line) => /^direct-resume ok gen=2 \+\d+ms fast$/.test(line))).toBe(true);
    });

    it('恢复失败：静默留在中继，不报 offline/host-offline，也不立刻重试抖动', async () => {
      const socket = await directClient(false);
      client.conceal();
      await vi.advanceTimersByTimeAsync(5_000);
      client.nudge('visibility');
      peers[0].fireClose();
      await settle();
      vi.mocked(events.onState).mockClear();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(client.transport()).toBe('relay');
      expect(events.onState).not.toHaveBeenCalledWith('offline');
      expect(events.onState).not.toHaveBeenCalledWith('host-offline');
      expect(trace.some((line) => /^direct-resume fail gen=2 \+\d+ms$/.test(line))).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(offers(socket, 3)).toHaveLength(0);
    });

    it('认证不降级：恢复必须走新一轮经中继 E2E 的协商，旧通道再触发 open 也不会被复用', async () => {
      const socket = await directClient(true);
      client.conceal();
      await vi.advanceTimersByTimeAsync(5_000);
      client.nudge('visibility');
      peers[0].fireClose();
      await settle();
      peers[0].fireOpen();
      await settle();
      expect(client.transport()).toBe('relay');
      expect(peers).toHaveLength(2);
      expect(offers(socket, 2)).toHaveLength(1);
      // 对端应答不是本代的一律不用
      socket.receive({ type: 'direct-answer', gen: 1, sdp: 'stale' });
      await settle();
      expect(client.transport()).toBe('relay');
    });

    it('诊断带直连与中继 E2E 往返，便于对比', async () => {
      await directClient(true);
      expect(client.diagnostics()).toMatchObject({ directRttMs: 17, relayRttMs: 150 });
    });
  });

  describe('中继重连与防重放', () => {
    afterEach(() => {
      vi.mocked(sealFrame).mockReset();
      vi.mocked(openFrame).mockReset();
    });

    // 真实场景：同局域网已直连，中继宕机/外网断时手机反复重连中继；每次重连尝试都重置防重放，
    // 经直连发的 prompt/审批退回随机 nonce 且不带回声，仍锁定旧前缀的 host 静默丢弃，界面却显示在线
    it('中继重连期间经直连发的命令仍被已锁定的 host 接收，重放旧帧仍被拒', async () => {
      const pair = await vi.importActual<typeof import('@enso/pair')>('@enso/pair');
      vi.mocked(sealFrame).mockImplementation(plainSeal);
      vi.mocked(openFrame).mockImplementation(plainOpen);
      const key = new Uint8Array(32);
      const typeOf = async (frame: Uint8Array) =>
        ((await plainOpen(key, frame)) as { type: string }).type;
      const host = pair.createFrameReplay(plainSeal, plainOpen);
      const directSent: Uint8Array[] = [];
      const live = liveDirectPeer((bytes) => directSent.push(bytes));
      client.close();
      client = new PairClient(device, events, () => live.peer, cache);
      vi.stubGlobal('WebSocket', RawSocket);
      client.connect();
      await settle();
      const socket = Socket.all[0] as RawSocket;
      socket.open();
      socket.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
      await settle();

      // 握手：host 从进房 snapshot 学到质询；手机收到带回声的 host-info 后回 replay-hello，双方锁定
      let opened = 0;
      const hostReadsRelay = async () => {
        for (const frame of socket.raw.slice(opened)) await host.open(key, frame);
        opened = socket.raw.length;
      };
      await hostReadsRelay();
      socket.deliver(
        await host.seal(key, { type: 'host-info', capabilities: ['direct-v1'], iceServers: [] })
      );
      await settle();
      let hello: Uint8Array | undefined;
      for (const frame of socket.raw) if ((await typeOf(frame)) === 'replay-hello') hello = frame;
      if (!hello) throw new Error('missing replay-hello');
      await hostReadsRelay();
      expect(host.takeHello()).toBe(true);
      socket.deliver(await host.seal(key, { type: 'replay-hello' }));
      live.fireOpen();
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(client.transport()).toBe('direct');

      socket.close(1006);
      await vi.advanceTimersByTimeAsync(0);
      await settle();
      expect(Socket.all).toHaveLength(2);
      client.send({ type: 'prompt', sessionId: 's', text: 'hi' });
      await settle();
      const chunk = directSent.filter((bytes) => bytes.byteLength > 1).at(-1);
      if (!chunk) throw new Error('missing direct frame');
      const prompt = chunk.subarray(1);
      expect(await host.open(key, prompt)).toMatchObject({ type: 'prompt', text: 'hi' });
      // 防重放不能被削弱：同一帧再到、握手阶段的旧帧再到都要丢
      expect(await host.open(key, prompt)).toBeUndefined();
      expect(await host.open(key, hello)).toBeUndefined();
    });

    it('直连已通时 replaceRelay 新 socket onopen 不经直连偷发 snapshot；host-online 后走中继且防重放握手不断', async () => {
      const pair = await vi.importActual<typeof import('@enso/pair')>('@enso/pair');
      vi.mocked(sealFrame).mockImplementation(plainSeal);
      vi.mocked(openFrame).mockImplementation(plainOpen);
      const key = new Uint8Array(32);
      const host = pair.createFrameReplay(plainSeal, plainOpen);
      const directSent: Uint8Array[] = [];
      const live = liveDirectPeer((bytes) => directSent.push(bytes));
      client.close();
      client = new PairClient(device, events, () => live.peer, cache);
      vi.stubGlobal('WebSocket', RawSocket);
      client.connect();
      await settle();
      const socket = Socket.all[0] as RawSocket;
      socket.open();
      socket.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
      await settle();

      let opened = 0;
      const hostReadsRelay = async (sock: RawSocket) => {
        for (const frame of sock.raw.slice(opened)) await host.open(key, frame);
        opened = sock.raw.length;
      };
      await hostReadsRelay(socket);
      socket.deliver(
        await host.seal(key, { type: 'host-info', capabilities: ['direct-v1'], iceServers: [] })
      );
      await settle();
      await hostReadsRelay(socket);
      socket.deliver(await host.seal(key, { type: 'replay-hello' }));
      live.fireOpen();
      live.fireMessage(new Uint8Array([0x03]));
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(client.transport()).toBe('direct');

      // 后台超阈值回前台：replaceRelay 建新 socket
      const directDataCount = () => directSent.filter((b) => b.byteLength > 1).length;
      const directBefore = directDataCount();
      client.conceal();
      await vi.advanceTimersByTimeAsync(FOREGROUND_STALE_HIDDEN_MS);
      client.nudge('visibility');
      await settle();
      live.fireMessage(new Uint8Array([0x03]));
      expect(Socket.all).toHaveLength(2);
      const next = Socket.all[1] as RawSocket;
      // onopen 先于 host-online 到达：绝不能向直连偷发 snapshot（否则与随后的 peerReset 竞态）
      next.open();
      await settle();
      expect(directDataCount()).toBe(directBefore);
      expect(next.raw).toHaveLength(0);

      // 宿主与手机收到进房通知后各自 peerReset；手机应经中继发 snapshot + 命令并被宿主完整接收
      host.peerReset();
      next.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
      await settle();
      expect(directDataCount()).toBe(directBefore);
      expect(next.raw.length).toBeGreaterThanOrEqual(1);
      client.send({ type: 'prompt', sessionId: 's', text: 'after-resume' });
      await settle();
      expect(directDataCount()).toBe(directBefore);
      const decoded: unknown[] = [];
      for (const frame of next.raw) decoded.push(await host.open(key, frame));
      expect(decoded.some((p) => (p as { type?: string })?.type === 'snapshot')).toBe(true);
      expect(
        decoded.some(
          (p) =>
            (p as { type?: string; text?: string })?.type === 'prompt' &&
            (p as { text?: string }).text === 'after-resume'
        )
      ).toBe(true);
    });
  });

  it('host-info 声明 readOnly 即只读，缺省（旧桌面或已切回可操作）不是只读', async () => {
    const onReadOnly = vi.fn();
    events.onReadOnly = onReadOnly;
    const socket = await start();
    socket.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
    socket.receive({ type: 'host-info', hostname: 'h', appVersion: '1', readOnly: true });
    await settle();
    expect(onReadOnly).toHaveBeenLastCalledWith(true);
    socket.receive({ type: 'host-info', hostname: 'h', appVersion: '1' });
    await settle();
    expect(onReadOnly).toHaveBeenLastCalledWith(false);
  });

  it('host-info 声明 remoteDesktop 才可用桌面模式，缺省（旧桌面）不可用', async () => {
    const onRemoteDesktop = vi.fn();
    events.onRemoteDesktop = onRemoteDesktop;
    const socket = await start();
    socket.onmessage?.({ data: JSON.stringify({ type: 'host-online' }) });
    socket.receive({ type: 'host-info', hostname: 'h', appVersion: '1', remoteDesktop: true });
    await settle();
    expect(onRemoteDesktop).toHaveBeenLastCalledWith(true);
    socket.receive({ type: 'host-info', hostname: 'h', appVersion: '1' });
    await settle();
    expect(onRemoteDesktop).toHaveBeenLastCalledWith(false);
  });

  // 中继单帧上限 1MB：CF 版超限静默丢弃、Go 版直接断连；手机发大图 prompt 时要本地拦下并回报
  it('超过中继单帧上限的命令本地拦下，不发出并回报上层', async () => {
    const onCommandRejected = vi.fn();
    client.close();
    client = new PairClient(device, { ...events, onCommandRejected }, null, cache);
    const socket = await start();
    const before = socket.sent.length;
    client.send({ type: 'prompt', sessionId: 's', text: 'x'.repeat(1_100_000) });
    await settle();
    expect(socket.sent).toHaveLength(before);
    expect(onCommandRejected).toHaveBeenCalledWith('prompt', expect.any(String));
  });

  it('写命令被 host 以只读拒绝时回报给上层', async () => {
    const onCommandRejected = vi.fn();
    events.onCommandRejected = onCommandRejected;
    const socket = await start();
    socket.receive({ type: 'command-rejected', command: 'task-stop', error: 'read-only' });
    await settle();
    expect(onCommandRejected).toHaveBeenCalledWith('task-stop', 'read-only');
  });
});

describe('PairClient Bot 帧', () => {
  let client: PairClient;
  let events: ClientEvents;
  beforeEach(() => {
    vi.useFakeTimers();
    Socket.all = [];
    heartbeatMock.probe.mockClear();
    heartbeatMock.onDead = null;
    vi.stubGlobal('WebSocket', Socket);
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    });
    events = {
      onState: vi.fn(),
      onCatalog: vi.fn(),
      onProjects: vi.fn(),
      onProviders: vi.fn(),
      onSession: vi.fn(),
      onBotCatalog: vi.fn(),
      onBotChats: vi.fn(),
      onGroupTimeline: vi.fn(),
      onBotEvent: vi.fn(),
      onBotChatState: vi.fn(),
      onBotSendResult: vi.fn(),
      onBotNewSessionResult: vi.fn(),
      onBotThreadResult: vi.fn(),
      onBotInbox: vi.fn(),
      onBotActivity: vi.fn(),
    };
    client = new PairClient(device, events, null, {
      load: vi.fn(async () => null),
      save: vi.fn(async () => {}),
      clear: vi.fn(async () => {}),
    });
  });
  afterEach(() => {
    client.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function start() {
    client.connect();
    await settle();
    const socket = Socket.all[0];
    socket.open();
    await settle();
    return socket;
  }

  it('未知帧静默忽略，不影响后续帧', async () => {
    const socket = await start();
    socket.receive({ type: 'from-the-future', payload: 1 });
    socket.receive({ type: 'bot-chats', chats: [] });
    await settle();
    expect(events.onBotChats).toHaveBeenCalledWith([], []);
  });

  it('Bot 帧分发到对应回调', async () => {
    const socket = await start();
    const timeline = {
      type: 'group-timeline',
      chatId: 'c',
      entries: [],
      lastSeq: 0,
      hasOlder: false,
    };
    socket.receive({ type: 'bot-catalog', enabled: true, bots: [] });
    socket.receive({ type: 'bot-inbox', items: [{ key: 'k', kind: 'budget', chatId: null }] });
    socket.receive({ type: 'bot-inbox', items: 'bad' });
    socket.receive({ type: 'bot-activity', now: Date.now() - 5000, items: [] });
    socket.receive({ type: 'bot-activity', items: [] });
    socket.receive(timeline);
    socket.receive({ type: 'bot-event', event: { kind: 'timeline', chatId: 'c', seq: 3 } });
    socket.receive({
      type: 'bot-chat-state',
      chatId: 'c',
      current: null,
      queue: [],
      hops: 0,
      turnsByBot: {},
      pendingHuman: false,
    });
    socket.receive({
      type: 'bot-send-result',
      chatId: 'c',
      deliveryId: 'd',
      ok: false,
      error: 'x',
    });
    await settle();
    expect(events.onBotCatalog).toHaveBeenCalledWith(true, [], false, false);
    expect(events.onBotInbox).toHaveBeenCalledTimes(1);
    expect(events.onBotInbox).toHaveBeenCalledWith([{ key: 'k', kind: 'budget', chatId: null }]);
    expect(events.onBotActivity).toHaveBeenCalledTimes(1);
    const [items, offset] = vi.mocked(events.onBotActivity!).mock.calls[0];
    expect(items).toEqual([]);
    expect(offset).toBeGreaterThanOrEqual(5000);
    expect(events.onGroupTimeline).toHaveBeenCalledWith(timeline);
    expect(events.onBotEvent).toHaveBeenCalledWith({ kind: 'timeline', chatId: 'c', seq: 3 });
    const notice = {
      kind: 'model-notice' as const,
      chatId: 'c',
      text: 'Alice 的模型不可用，本次改用默认模型 Claude（鉴权失败）',
    };
    socket.receive({ type: 'bot-event', event: notice });
    await settle();
    expect(events.onBotEvent).toHaveBeenCalledWith(notice);
    expect(events.onBotChatState).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'c' }));
    expect(events.onBotSendResult).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryId: 'd', ok: false })
    );
  });

  it('结构不对的 Bot 帧丢弃', async () => {
    const socket = await start();
    socket.receive({ type: 'bot-catalog', enabled: true, bots: 'nope' });
    socket.receive({ type: 'group-timeline', chatId: 'c', entries: null });
    socket.receive({ type: 'bot-event', event: null });
    await settle();
    expect(events.onBotCatalog).not.toHaveBeenCalled();
    expect(events.onGroupTimeline).not.toHaveBeenCalled();
    expect(events.onBotEvent).not.toHaveBeenCalled();
  });

  it('dispatches new-session capability and correlated result, rejects malformed results', async () => {
    const socket = await start();
    socket.receive({ type: 'bot-catalog', enabled: true, bots: [], newSession: true });
    const result = {
      type: 'bot-new-session-result',
      chatId: 'chat',
      requestId: 'request',
      ok: false,
      needsConfirmation: true,
    };
    socket.receive(result);
    socket.receive({ ...result, requestId: 3 });
    socket.receive({ ...result, ok: 'yes' });
    await settle();
    expect(events.onBotCatalog).toHaveBeenCalledWith(true, [], true, false);
    expect(events.onBotNewSessionResult).toHaveBeenCalledExactlyOnceWith(result);
  });

  it('dispatches thread capability, thread summaries and correlated thread results', async () => {
    const socket = await start();
    socket.receive({ type: 'bot-catalog', enabled: true, bots: [], threads: true });
    const thread = { id: 't', kind: 'group', parentId: 'chat' };
    socket.receive({ type: 'bot-chats', chats: [], threads: [thread] });
    socket.receive({ type: 'bot-chats', chats: [], threads: 'bad' });
    const result = {
      type: 'bot-thread-result',
      chatId: 'chat',
      requestId: 'request',
      ok: true,
      threadId: 't',
    };
    socket.receive(result);
    socket.receive({ ...result, requestId: 3 });
    socket.receive({ ...result, chatId: null });
    socket.receive({ ...result, ok: 'yes' });
    await settle();
    expect(events.onBotCatalog).toHaveBeenCalledWith(true, [], false, true);
    expect(events.onBotChats).toHaveBeenNthCalledWith(1, [], [thread]);
    expect(events.onBotChats).toHaveBeenNthCalledWith(2, [], []);
    expect(events.onBotThreadResult).toHaveBeenCalledExactlyOnceWith(result);
  });

  it('host-info 声明 frame-v2 时开启 v2 能力，snapshot 附带 v2: true', async () => {
    const socket = await start();
    expect(client.hostV2).toBe(false);
    expect(socket.sent.find((m) => m.type === 'snapshot')).toEqual({
      type: 'snapshot',
      ...(typeof DecompressionStream === 'function' ? { v2: true } : {}),
    });

    socket.receive({
      type: 'host-info',
      hostname: 'Mac',
      appVersion: '1.0.0',
      capabilities: ['direct-v1', 'frame-v2'],
    });
    await settle();
    expect(client.hostV2).toBe(true);

    socket.receive({
      type: 'host-info',
      hostname: 'Mac',
      appVersion: '1.0.0',
    });
    await settle();
    expect(client.hostV2).toBe(false);
  });

  it('追踪 relayEpoch/relaySeq：重连 URL 带断点且重放帧不触发错误与直连混淆', async () => {
    const socket = await start();
    expect(socket.url).not.toContain('relayEpoch=');
    socket.onmessage?.({
      data: JSON.stringify({ type: 'host-online', relayEpoch: 'ep-1', relaySeq: 5 }),
    });
    await settle();
    // 收到 2 帧中继二进制帧（relaySeq 5 -> 7）
    socket.receive({ type: 'catalog', entries: [] });
    socket.receive({ type: 'projects', projects: [] });
    await settle();

    client.conceal();
    vi.advanceTimersByTime(FOREGROUND_STALE_HIDDEN_MS + 1_000);
    client.nudge('visibility');
    await settle();
    const next = Socket.all[1];
    expect(next).toBeTruthy();
    const q = new URL(next.url).searchParams;
    expect(q.get('relayEpoch')).toBe('ep-1');
    expect(q.get('sinceRelaySeq')).toBe('7');

    // 中继回放 2 帧（replayedFrom=7, relaySeq=9）后再触发下一次重连：relaySeq 应从 7 推进到 9
    next.open();
    next.onmessage?.({
      data: JSON.stringify({
        type: 'host-online',
        relayEpoch: 'ep-1',
        relaySeq: 9,
        replayedFrom: 7,
      }),
    });
    next.receive({ type: 'catalog', entries: [] });
    next.receive({ type: 'projects', projects: [] });
    await settle();

    client.conceal();
    vi.advanceTimersByTime(FOREGROUND_STALE_HIDDEN_MS + 1_000);
    client.nudge('visibility');
    await settle();
    const third = Socket.all[2];
    expect(new URL(third.url).searchParams.get('sinceRelaySeq')).toBe('9');

    // host-offline 清除 relayEpoch，之后重连不带 relayEpoch
    third.open();
    third.onmessage?.({ data: JSON.stringify({ type: 'host-offline' }) });
    await settle();
    client.conceal();
    vi.advanceTimersByTime(FOREGROUND_STALE_HIDDEN_MS + 1_000);
    client.nudge('visibility');
    await settle();
    expect(Socket.all[3].url).not.toContain('relayEpoch=');
  });

  it('QUIC 通道退后台 30s 或切网时不盲拆走短探活；超 45s 冻结窗口直接重连', async () => {
    const socket = (await start()) as Socket & { transportKind?: 'ws' | 'quic' };
    socket.transportKind = 'quic';
    heartbeatMock.probe.mockClear();

    // 后台 30s（< 45s）：保留 QUIC 连接迁移，优先短探活
    client.conceal();
    vi.setSystemTime(Date.now() + 30_000);
    client.nudge('visibility');
    await settle();
    expect(Socket.all).toHaveLength(1);
    expect(socket.readyState).toBe(1);
    expect(heartbeatMock.probe).toHaveBeenCalledWith(VISIBILITY_PROBE_MS);

    heartbeatMock.probe.mockClear();
    client.nudge('online');
    await settle();
    expect(Socket.all).toHaveLength(1);
    expect(heartbeatMock.probe).toHaveBeenCalledWith(VISIBILITY_PROBE_MS);

    // 后台 55s（>= 45s）：iOS 几乎必已回收 UDP socket，直接 replaceRelay 不干等探活
    client.conceal();
    vi.setSystemTime(Date.now() + 55_000);
    client.nudge('visibility');
    await settle();
    expect(Socket.all).toHaveLength(2);
    expect(socket.readyState).toBe(3);
  });

  it('发送队列严格 FIFO：bulk 分片后面的小帧不插队', async () => {
    const socket = await start();
    socket.sent.length = 0;

    let releaseFirst!: () => void;
    let calls = 0;
    vi.mocked(sealFrame).mockImplementationOnce(async (_key, payload) => {
      calls += 1;
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      return new TextEncoder().encode(JSON.stringify(payload));
    });

    // 第一条 bulk 占住当前加密槽，随后排队第二条 bulk 和一条 ctrl
    client.send({ type: 'presence', visible: false }, { bulk: true });
    client.send({ type: 'presence', visible: true }, { bulk: true });
    client.send({ type: 'abort', sessionId: 's1' });

    await settle();
    expect(calls).toBe(1);
    releaseFirst();
    await settle();

    expect(socket.sent.map((item) => item.type)).toEqual(['presence', 'presence', 'abort']);
  });
});
