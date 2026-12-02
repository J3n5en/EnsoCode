import { toBase64Url } from '@enso/pair';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface TestSocket {
  readyState: number;
  binaryType: string;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: (() => void) | null;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

interface SignalDeps {
  sendSignal(signal: { type: string; gen: number; [key: string]: unknown }): void;
}

const mocks = vi.hoisted(() => ({
  socket: null as TestSocket | null,
  sealDelayMs: 0,
  directDeps: null as SignalDeps | null,
}));

vi.mock('@enso/pair', async (importOriginal) => {
  const original = await importOriginal<typeof import('@enso/pair')>();
  const slow =
    <A extends unknown[]>(fn: (...args: A) => Promise<Uint8Array>) =>
    async (...args: A): Promise<Uint8Array> => {
      await new Promise((resolve) => setTimeout(resolve, mocks.sealDelayMs));
      return fn(...args);
    };
  class FakeDirectLink {
    constructor(deps: SignalDeps) {
      mocks.directDeps = deps;
    }
    transport(): 'relay' {
      return 'relay';
    }
    send(): boolean {
      return false;
    }
    peerOnline(): void {}
    handleSignal(signal: { type: string; gen: number }): void {
      if (signal.type !== 'direct-offer') return;
      mocks.directDeps?.sendSignal({ type: 'direct-answer', gen: signal.gen, sdp: 'answer-sdp' });
      mocks.directDeps?.sendSignal({
        type: 'direct-ice',
        gen: signal.gen,
        candidate: 'candidate:host',
        sdpMid: '0',
      });
    }
    networkChange(): void {}
    close(): void {}
  }
  return {
    ...original,
    sealFrame: slow(original.sealFrame),
    sealFrameV2: slow(original.sealFrameV2),
    attachHeartbeat: () => ({ stop: vi.fn(), probe: vi.fn() }),
    DirectLink: FakeDirectLink,
  };
});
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
vi.mock('./pairDirectConfig', () => ({ PAIR_DIRECT_ENABLED: false, PAIR_STUN_SERVERS: [] }));
vi.mock('./pairDirectPeer', () => ({
  isDirectPeerAvailable: () => false,
  mainDirectPeerFactory: null,
  preloadDirectPeer: () => Promise.resolve(),
}));
vi.mock('./pairNetworkWatch', () => ({ startPairNetworkWatch: () => vi.fn() }));
vi.mock('./pairRelayLookup', () => ({ seedRelayHostCache: vi.fn() }));
vi.mock('./pairRelayOpen', () => ({
  openPairRelayWebSocket: () => Promise.resolve(mocks.socket),
}));
vi.mock('./pairStore', () => ({
  isSecureStorageAvailable: () => true,
  loadDevices: () => [
    {
      pairId: 'pair-1',
      token: 'token-1',
      contentKey: toBase64Url(new Uint8Array(32).fill(5)),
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

const BACKLOG = 40;
const SEAL_MS = 5;

describe('pairHost 直连信令与测速回包不排在补发积压之后', () => {
  const contentKey = new Uint8Array(32).fill(5);
  let relayed: { at: number; frame: Uint8Array }[] = [];

  beforeEach(async () => {
    relayed = [];
    mocks.sealDelayMs = 0;
    mocks.socket = {
      readyState: 1,
      binaryType: '',
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send: vi.fn((data: unknown) => {
        if (data instanceof ArrayBuffer) {
          relayed.push({ at: performance.now(), frame: new Uint8Array(data) });
        }
      }),
      close: vi.fn(),
    };
    startPairHost();
    await vi.waitFor(() => expect(mocks.socket?.onmessage).toBeTypeOf('function'));
    mocks.socket.onopen?.();
  });

  afterEach(() => {
    stopPairHost();
  });

  it('积压中的直连 answer/ice 与 probe-ack 先于积压发出，手机端防重放全部收下', async () => {
    const pair = await vi.importActual<typeof import('@enso/pair')>('@enso/pair');
    const phone = pair.createFrameReplay(pair.sealFrame, pair.openFrame);
    const deliverFromPhone = async (message: unknown) => {
      const frame = await phone.seal(contentKey, message);
      mocks.socket?.onmessage?.({ data: frame.slice().buffer as ArrayBuffer });
    };
    let link: RemoteLink | null = null;
    setRemoteHostHooks({
      command: async (current) => {
        link = current;
      },
      linkDown: vi.fn(),
      linkRevoked: vi.fn(),
    });

    mocks.socket?.onmessage?.({ data: JSON.stringify({ type: 'peer-joined' }) });
    await deliverFromPhone({ type: 'rpc-hello', cid: 'c1', kind: 'main' });
    await vi.waitFor(() => expect(link).not.toBeNull());
    const settled = relayed.length;

    mocks.sealDelayMs = SEAL_MS;
    for (let seq = 1; seq <= BACKLOG; seq++) {
      link!.send({ type: 'rpc-event', cid: 'c1', ch: `e${seq}`, args: [], seq } as never);
    }
    const offeredAt = performance.now();
    await deliverFromPhone({ type: 'direct-offer', gen: 3, sdp: 'offer-sdp' });
    await deliverFromPhone({ type: 'probe', nonce: 1 });

    const opened = await vi.waitFor(
      async () => {
        const fresh = relayed.slice(settled);
        const payloads = await Promise.all(
          fresh.map(({ frame }) => pair.openFrame(contentKey, frame))
        );
        const kinds = payloads.map((p) => (p as { type: string }).type);
        expect(kinds.filter((type) => type === 'rpc-event')).toHaveLength(BACKLOG);
        expect(kinds).toEqual(expect.arrayContaining(['direct-answer', 'direct-ice', 'probe-ack']));
        return fresh.map((entry, i) => ({ ...entry, type: kinds[i] }));
      },
      { timeout: 5_000, interval: 20 }
    );

    const types = opened.map((entry) => entry.type);
    const lastEvent = types.lastIndexOf('rpc-event');
    const answer = types.indexOf('direct-answer');
    const answerLatency = opened[answer]!.at - offeredAt;
    console.log(
      `[signal-priority] backlog=${BACKLOG} seal=${SEAL_MS}ms answer=${answerLatency.toFixed(1)}ms drain=${(opened[lastEvent]!.at - offeredAt).toFixed(1)}ms`
    );
    expect(types.indexOf('direct-ice')).toBeGreaterThan(answer);
    expect(answer).toBeLessThan(lastEvent);
    expect(types.indexOf('direct-ice')).toBeLessThan(lastEvent);
    expect(types.indexOf('probe-ack')).toBeLessThan(lastEvent);
    expect(answerLatency).toBeLessThan(SEAL_MS * 8);

    for (const { frame } of opened) {
      expect(await phone.open(contentKey, frame)).toBeDefined();
    }
  });
});
