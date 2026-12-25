import {
  encodeRevocationCloseReason,
  openFrame,
  sealFrame,
  signRevocationProof,
  toBase64Url,
} from '@enso/pair';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface TestSocket {
  readyState: number;
  binaryType: string;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null;
  onclose: ((event: { code: number; reason?: string }) => void) | null;
  onerror: (() => void) | null;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

const contentKey = new Uint8Array(32).fill(11);

const mocks = vi.hoisted(() => ({
  sockets: [] as TestSocket[],
  saveDevices: vi.fn(),
  linkRevoked: vi.fn(),
  devices: [
    {
      pairId: 'pair-sec-1',
      token: 'token-sec-1',
      contentKey: '',
      deviceName: 'phone',
      relayUrl: 'https://relay.example.com',
      pairedAt: 1,
    },
  ],
}));

vi.mock('@enso/pair', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@enso/pair')>()),
  attachHeartbeat: () => ({ stop: vi.fn(), probe: vi.fn() }),
  backoffDelay: () => 50,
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
    const socket: TestSocket = {
      readyState: 1,
      binaryType: '',
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send: vi.fn(),
      close: vi.fn(),
    };
    mocks.sockets.push(socket);
    return Promise.resolve(socket);
  },
}));
vi.mock('./pairStore', () => ({
  isSecureStorageAvailable: () => true,
  loadDevices: () => mocks.devices,
  loadRelayHostCache: () => null,
  loadRelaySettings: () => ({ relayUrl: null, allowSelfSigned: false }),
  loadRelayUrl: () => null,
  renameDevice: (devices: unknown) => devices,
  saveDevices: (...args: unknown[]) => mocks.saveDevices(...args),
  saveRelaySettings: vi.fn(),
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
import { setRemoteHostHooks } from './remoteRenderer/hostHooks';

async function extractHostChallenge(socket: TestSocket): Promise<string> {
  let challenge = '';
  await vi.waitFor(async () => {
    const sent = socket.send.mock.calls
      .map(([buf]) => buf)
      .filter((buf): buf is ArrayBuffer => buf instanceof ArrayBuffer);
    expect(sent.length).toBeGreaterThan(0);
    const decoded = (await openFrame(contentKey, new Uint8Array(sent[0]!))) as {
      replay?: { c?: string };
    };
    expect(typeof decoded.replay?.c).toBe('string');
    challenge = decoded.replay!.c!;
  });
  return challenge;
}

describe('pairHost 认证配对撤销防伪', () => {
  beforeEach(async () => {
    mocks.sockets = [];
    mocks.saveDevices.mockReset();
    mocks.linkRevoked.mockReset();
    mocks.devices = [
      {
        pairId: 'pair-sec-1',
        token: 'token-sec-1',
        contentKey: toBase64Url(contentKey),
        deviceName: 'phone',
        relayUrl: 'https://relay.example.com',
        pairedAt: 1,
      },
    ];
    setRemoteHostHooks({
      command: async () => {},
      linkDown: vi.fn(),
      linkRevoked: mocks.linkRevoked,
    });
    startPairHost();
    await vi.waitFor(() => expect(mocks.sockets).toHaveLength(1));
    mocks.sockets[0]!.onopen?.();
    mocks.sockets[0]!.onmessage?.({ data: JSON.stringify({ type: 'peer-joined' }) });
  });

  afterEach(() => {
    stopPairHost();
  });

  it('拒绝未签名明文 revoked、伪造证明与错误会话 nonce，不抹除本地配对', async () => {
    const ws = mocks.sockets[0]!;
    const challenge = await extractHostChallenge(ws);

    // 1. 裸明文 { type: 'revoked' }
    ws.onmessage?.({ data: JSON.stringify({ type: 'revoked' }) });
    // 2. 伪造 MAC
    ws.onmessage?.({
      data: JSON.stringify({
        type: 'revoked',
        proof: {
          pairId: 'pair-sec-1',
          nonce: challenge,
          mac: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        },
      }),
    });
    // 3. 合法密钥但错误会话 nonce（重放攻击）
    const staleProof = await signRevocationProof(contentKey, 'pair-sec-1', 'wrong-session-nonce');
    ws.onmessage?.({ data: JSON.stringify({ type: 'revoked', proof: staleProof }) });
    await new Promise((r) => setTimeout(r, 30));

    expect(mocks.saveDevices).not.toHaveBeenCalled();
    expect(mocks.linkRevoked).not.toHaveBeenCalled();
  });

  it('中继以 1008 拒绝凭据（手机端解绑，中继只发裸 1008）时移除配对，不再重连', async () => {
    const ws = mocks.sockets[0]!;

    ws.onmessage?.({ data: JSON.stringify({ type: 'revoked' }) });
    ws.onclose?.({ code: 1008, reason: 'revoked' });
    await new Promise((r) => setTimeout(r, 120));

    expect(mocks.sockets).toHaveLength(1);
    expect(mocks.saveDevices).toHaveBeenCalledWith([]);
    expect(mocks.linkRevoked).toHaveBeenCalledWith('pair-sec-1');
  });

  it('校验通过的签名 revoked 控制帧可合法解除配对并清凭据', async () => {
    const ws = mocks.sockets[0]!;
    const challenge = await extractHostChallenge(ws);
    const proof = await signRevocationProof(contentKey, 'pair-sec-1', challenge);

    ws.onmessage?.({ data: JSON.stringify({ type: 'revoked', proof }) });
    await vi.waitFor(() => expect(mocks.saveDevices).toHaveBeenCalledWith([]));
    expect(mocks.linkRevoked).toHaveBeenCalledWith('pair-sec-1');
  });

  it('校验通过的加密 E2E revoked 帧与签名 WS 1008 Close Reason 均可合法解除配对', async () => {
    const ws = mocks.sockets[0]!;
    const challenge = await extractHostChallenge(ws);
    const proof = await signRevocationProof(contentKey, 'pair-sec-1', challenge);
    const frame = await sealFrame(contentKey, { type: 'revoked', proof });

    ws.onmessage?.({ data: frame.slice().buffer as ArrayBuffer });
    await vi.waitFor(() => expect(mocks.saveDevices).toHaveBeenCalledWith([]));
    expect(mocks.linkRevoked).toHaveBeenCalledWith('pair-sec-1');

    // 重启验证签名 1008 Close Reason 路径
    stopPairHost();
    mocks.sockets = [];
    mocks.saveDevices.mockReset();
    mocks.linkRevoked.mockReset();
    startPairHost();
    await vi.waitFor(() => expect(mocks.sockets).toHaveLength(1));
    const ws2 = mocks.sockets[0]!;
    ws2.onopen?.();
    ws2.onmessage?.({ data: JSON.stringify({ type: 'peer-joined' }) });
    const challenge2 = await extractHostChallenge(ws2);
    const proof2 = await signRevocationProof(contentKey, 'pair-sec-1', challenge2);

    ws2.onclose?.({ code: 1008, reason: encodeRevocationCloseReason(proof2) });
    await vi.waitFor(() => expect(mocks.saveDevices).toHaveBeenCalledWith([]));
    expect(mocks.linkRevoked).toHaveBeenCalledWith('pair-sec-1');
  });
});
