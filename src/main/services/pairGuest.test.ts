import { encodeRevocationCloseReason, type HostToRemote, signRevocationProof } from '@enso/pair';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface TestSocket {
  readyState: number;
  binaryType: string;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null;
  onclose: ((event: { code: number; reason?: string }) => void) | null;
  onerror: (() => void) | null;
  sent: Uint8Array[];
  send(data: ArrayBuffer): void;
  close(): void;
}

/**
 * 明文帧：1 字节版本 + 12 字节 nonce + JSON，与真实密文帧同布局。
 * 防重放只看 nonce 与载荷里的 replay 戳，换成明文后解密时序可控、断言确定。
 */
const frames = vi.hoisted(() => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  return {
    seal: async (
      _key: Uint8Array,
      payload: unknown,
      nonce: Uint8Array = crypto.getRandomValues(new Uint8Array(12))
    ): Promise<Uint8Array> => {
      const body = encoder.encode(JSON.stringify(payload));
      const frame = new Uint8Array(13 + body.length);
      frame[0] = 1;
      frame.set(nonce, 1);
      frame.set(body, 13);
      return frame;
    },
    open: async (_key: Uint8Array, frame: Uint8Array): Promise<unknown> =>
      JSON.parse(decoder.decode(frame.subarray(13))),
  };
});

const mocks = vi.hoisted(() => ({
  sockets: [] as TestSocket[],
  saveNodes: vi.fn(),
  /** 假直连是否可用；可用时业务帧走直连并记在 directSent */
  direct: false,
  directSent: [] as Uint8Array[],
  /** 依次挂在节点端每次解密上的闸门：放行前这一帧解不完（模拟大帧解密慢） */
  openGates: [] as Promise<void>[],
  node: {
    pairId: 'node-1',
    nodeId: 'node-1',
    label: 'node',
    token: 'token-1',
    contentKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    deviceName: 'guest-mac',
    relayUrl: 'https://relay.example.com',
    pairedAt: 1,
  },
}));

function makeSocket(): TestSocket {
  const socket: TestSocket = {
    readyState: 0,
    binaryType: '',
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    sent: [],
    send(data) {
      socket.sent.push(new Uint8Array(data));
    },
    close() {
      socket.readyState = 3;
    },
  };
  return socket;
}

vi.mock('@enso/pair', async (importOriginal) => {
  const original = await importOriginal<typeof import('@enso/pair')>();
  class FakeDirectLink {
    transport(): 'direct' | 'relay' {
      return mocks.direct ? 'direct' : 'relay';
    }
    send(frame: Uint8Array): boolean {
      if (!mocks.direct) return false;
      mocks.directSent.push(frame);
      return true;
    }
    peerOnline(): void {}
    hostInfo(): void {}
    handleSignal(): void {}
    networkChange(): void {}
    noteRelayRtt(): void {}
    close(): void {}
  }
  return {
    ...original,
    attachHeartbeat: () => ({ stop: vi.fn(), probe: vi.fn() }),
    DirectLink: FakeDirectLink,
    createFrameReplay: () =>
      original.createFrameReplay(frames.seal, async (key, frame) => {
        const gate = mocks.openGates.shift();
        if (gate) await gate;
        return frames.open(key, frame);
      }),
  };
});
vi.mock('./pairDirectConfig', () => ({ PAIR_DIRECT_ENABLED: false, PAIR_STUN_SERVERS: [] }));
vi.mock('./pairDirectPeer', () => ({
  isDirectPeerAvailable: () => false,
  mainDirectPeerFactory: null,
  preloadDirectPeer: () => Promise.resolve(),
}));
vi.mock('./pairNetworkWatch', () => ({ startPairNetworkWatch: () => vi.fn() }));
vi.mock('./pairRelayLookup', () => ({ seedRelayHostCache: vi.fn() }));
vi.mock('./pairRelayOpen', () => ({
  openPairRelayWebSocket: () => {
    const socket = makeSocket();
    mocks.sockets.push(socket);
    return Promise.resolve(socket);
  },
}));
vi.mock('./pairStore', () => ({
  loadRelayHostCache: () => null,
  loadRelaySettings: () => ({ relayUrl: null, allowSelfSigned: false }),
}));
vi.mock('./nodeStore', () => ({
  adoptHostname: (nodes: unknown) => nodes,
  isNodeStoreSecure: () => true,
  loadNodes: () => [mocks.node],
  removeNode: (nodes: unknown[], id: string) =>
    (nodes as Array<{ nodeId: string }>).filter((n) => n.nodeId !== id),
  renameNode: (nodes: unknown) => nodes,
  saveNodes: (...args: unknown[]) => mocks.saveNodes(...args),
  upsertNode: (nodes: unknown) => nodes,
}));

import {
  isPairClaimRejected,
  sendRemoteToNode,
  setNodeRemoteHooks,
  startPairGuest,
  stopPairGuest,
} from './pairGuest';

const key = new Uint8Array(32);

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function openSocket(socket: TestSocket): void {
  socket.readyState = 1;
  socket.onopen?.();
}

function control(socket: TestSocket, type: string): void {
  socket.onmessage?.({ data: JSON.stringify({ type }) });
}

function deliver(socket: TestSocket, frame: Uint8Array): void {
  socket.onmessage?.({ data: frame.slice().buffer });
}

const NODE_ID = mocks.node.nodeId;
let received: HostToRemote[] = [];
let online: boolean[] = [];
let removedNodes: string[] = [];

beforeEach(async () => {
  vi.useFakeTimers();
  mocks.sockets = [];
  mocks.saveNodes.mockReset();
  mocks.direct = false;
  mocks.directSent = [];
  mocks.openGates = [];
  received = [];
  online = [];
  removedNodes = [];
  setNodeRemoteHooks({
    frame: (_nodeId, frame) => received.push(frame),
    online: (_nodeId, value) => online.push(value),
    removed: (nodeId) => removedNodes.push(nodeId),
    status: () => {},
  });
  startPairGuest();
  await flush();
  expect(mocks.sockets).toHaveLength(1);
});

afterEach(() => {
  stopPairGuest();
  vi.useRealTimers();
});

describe('pairGuest 收帧顺序', () => {
  // 真实场景：大帧（资源、快照事件）后紧跟小帧，各帧并发解密时小帧先解完被先交给隧道，顺序就乱了
  it('先到的大帧解密慢时，后到的小帧也要等它应用完再应用', async () => {
    const socket = mocks.sockets[0];
    openSocket(socket);
    let release!: () => void;
    mocks.openGates.push(
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    deliver(socket, await frames.seal(key, { type: 'rpc-event', cid: 'c', ch: 'big', args: [] }));
    deliver(socket, await frames.seal(key, { type: 'rpc-event', cid: 'c', ch: 'small', args: [] }));
    await flush();
    release();
    await flush();
    expect(
      received.map((frame) => (frame as Extract<HostToRemote, { type: 'rpc-event' }>).ch)
    ).toEqual(['big', 'small']);
  });
});

describe('pairGuest host 进出房', () => {
  // host 换新连接顶替半开旧连接时中继只发 host-online、不发 host-offline：每次都要告诉隧道，让它重新 hello 续上
  it('每条 host-online / host-offline 都通知远程界面隧道', async () => {
    const socket = mocks.sockets[0];
    openSocket(socket);
    control(socket, 'host-online');
    control(socket, 'host-online');
    control(socket, 'host-offline');
    await flush();
    expect(online).toEqual([true, true, false]);
  });
});

describe('pairGuest 中继重连与防重放', () => {
  // 真实场景：同局域网已直连，中继宕机/外网断时节点反复重连中继；每次重连尝试都重置防重放，
  // 经直连发的命令退回随机 nonce 且不带回声，仍锁定旧前缀的 host 静默丢弃，界面却显示在线
  it('中继重连期间经直连发的命令仍被已锁定的 host 接收，重放旧帧仍被拒', async () => {
    const pair = await vi.importActual<typeof import('@enso/pair')>('@enso/pair');
    const host = pair.createFrameReplay(frames.seal, frames.open);
    const socket = mocks.sockets[0];
    openSocket(socket);
    control(socket, 'host-online');
    sendRemoteToNode(NODE_ID, { type: 'remote-ack', bytes: 0, gzip: true });
    await flush();
    // 握手：host 从节点的首帧学到质询；节点收到带回声的帧后回 replay-hello，双方锁定
    for (const frame of socket.sent) await host.open(key, frame);
    deliver(socket, await host.seal(key, { type: 'rpc-event', cid: 'c', ch: 'x', args: [] }));
    await flush();
    const hello = socket.sent.at(-1) as Uint8Array;
    expect(await host.open(key, hello)).toEqual({ type: 'replay-hello' });

    mocks.direct = true;
    socket.readyState = 3;
    socket.onclose?.({ code: 1006 });
    await flush();
    expect(mocks.sockets).toHaveLength(2);
    sendRemoteToNode(NODE_ID, { type: 'rpc-send', cid: 'c', id: 1, ch: 'agent:prompt', args: [] });
    await flush();
    const prompt = mocks.directSent.at(-1) as Uint8Array;
    expect(await host.open(key, prompt)).toMatchObject({ type: 'rpc-send', ch: 'agent:prompt' });
    // 防重放不能被削弱：同一帧再到、握手阶段的旧帧再到都要丢
    expect(await host.open(key, prompt)).toBeUndefined();
    expect(await host.open(key, hello)).toBeUndefined();
  });
});

describe('isPairClaimRejected', () => {
  // 中继清掉过期配对码后，晚到的认领拿到 409 `no pending pair`；postJson 只抛这句文案，
  // 判成网络不可达会让用户以为中继挂了，而实际是链接已失效
  it('配对码过期被清理后的 no pending pair 按链接失效处理', () => {
    expect(isPairClaimRejected('no pending pair')).toBe(true);
  });

  it('网络层失败仍按中继不可达处理', () => {
    expect(isPairClaimRejected('fetch failed')).toBe(false);
    expect(isPairClaimRejected('The operation was aborted due to timeout')).toBe(false);
  });
});

describe('pairGuest 认证配对撤销防伪', () => {
  async function guestChallenge(socket: TestSocket): Promise<string> {
    sendRemoteToNode(NODE_ID, { type: 'remote-ack', bytes: 0 });
    await flush();
    const sent = socket.sent.at(-1) as Uint8Array;
    const payload = (await frames.open(key, sent)) as { replay?: { c?: string } };
    expect(typeof payload.replay?.c).toBe('string');
    return payload.replay!.c!;
  }

  it('拒绝未签名明文 revoked、伪造证明与错误会话 nonce，不抹除节点凭据', async () => {
    const socket = mocks.sockets[0]!;
    openSocket(socket);
    control(socket, 'host-online');
    const challenge = await guestChallenge(socket);

    // 裸明文 revoked
    control(socket, 'revoked');
    // 伪造 MAC
    socket.onmessage?.({
      data: JSON.stringify({
        type: 'revoked',
        proof: {
          pairId: NODE_ID,
          nonce: challenge,
          mac: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        },
      }),
    });
    // 错误会话 nonce
    const stale = await signRevocationProof(key, NODE_ID, 'other-session-nonce');
    socket.onmessage?.({ data: JSON.stringify({ type: 'revoked', proof: stale }) });
    await flush();

    expect(mocks.saveNodes).not.toHaveBeenCalled();
    expect(removedNodes).toEqual([]);
  });

  it('中继以 1008 拒绝凭据（对端已解绑）时移除节点，不再重连', async () => {
    const socket = mocks.sockets[0]!;
    openSocket(socket);

    control(socket, 'revoked');
    socket.readyState = 3;
    socket.onclose?.({ code: 1008, reason: 'revoked' });
    await flush();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(mocks.sockets).toHaveLength(1);
    expect(mocks.saveNodes).toHaveBeenCalledWith([]);
    expect(removedNodes).toEqual([NODE_ID]);
  });

  it('合法签名的控制帧与 WS 1008 Close Reason 均可解除节点配对', async () => {
    vi.useRealTimers();
    const socket = mocks.sockets[0]!;
    openSocket(socket);
    control(socket, 'host-online');
    sendRemoteToNode(NODE_ID, { type: 'remote-ack', bytes: 0 });
    await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(0));
    const challenge = ((await frames.open(key, socket.sent.at(-1)!)) as { replay?: { c?: string } })
      .replay!.c!;
    const proof = await signRevocationProof(key, NODE_ID, challenge);

    socket.onmessage?.({ data: JSON.stringify({ type: 'revoked', proof }) });
    await vi.waitFor(() => expect(mocks.saveNodes).toHaveBeenCalledWith([]));
    expect(removedNodes).toEqual([NODE_ID]);

    // 重启验证签名 1008 Close Reason
    stopPairGuest();
    mocks.sockets = [];
    mocks.saveNodes.mockReset();
    removedNodes = [];
    startPairGuest();
    await vi.waitFor(() => expect(mocks.sockets).toHaveLength(1));
    const socket2 = mocks.sockets[0]!;
    openSocket(socket2);
    control(socket2, 'host-online');
    sendRemoteToNode(NODE_ID, { type: 'remote-ack', bytes: 0 });
    await vi.waitFor(() => expect(socket2.sent.length).toBeGreaterThan(0));
    const challenge2 = (
      (await frames.open(key, socket2.sent.at(-1)!)) as { replay?: { c?: string } }
    ).replay!.c!;
    const proof2 = await signRevocationProof(key, NODE_ID, challenge2);

    socket2.readyState = 3;
    socket2.onclose?.({ code: 1008, reason: encodeRevocationCloseReason(proof2) });
    await vi.waitFor(() => expect(mocks.saveNodes).toHaveBeenCalledWith([]));
    expect(removedNodes).toEqual([NODE_ID]);
  });
});
