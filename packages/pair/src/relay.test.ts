import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backoffDelay, createHedgedRelaySocket, revokePairing } from './relay';
import type { RelayConnectParams, RelaySocketLike, RelayTransportEvent } from './transport';

describe('backoffDelay', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('首次重连不等待', () => {
    expect(backoffDelay(0)).toBe(0);
    expect(backoffDelay(-1)).toBe(0);
  });

  it('之后按 1s、2s、4s 指数退避，带抖动、上限 30s', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(backoffDelay(1)).toBe(1_000);
    expect(backoffDelay(2)).toBe(2_000);
    expect(backoffDelay(3)).toBe(4_000);
    expect(backoffDelay(10)).toBe(30_000);
  });
});

describe('revokePairing', () => {
  it('用注入的 fetch 发 DELETE 到该中继，默认实现走全局 fetch', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    await revokePairing(
      'https://relay.home.arpa/',
      'p 1',
      'tok',
      fetchImpl as unknown as typeof fetch
    );
    expect(fetchImpl).toHaveBeenCalledWith('https://relay.home.arpa/v1/pair/p%201?token=tok', {
      method: 'DELETE',
    });
  });
});

class FakeRelaySocket implements RelaySocketLike {
  readyState = 0;
  binaryType = 'arraybuffer';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  sent: unknown[] = [];

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ''): void {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

describe('createHedgedRelaySocket', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const makeParams = (onTransportEvent?: (e: RelayTransportEvent) => void): RelayConnectParams => ({
    relayUrl: 'https://relay.test',
    wsUrl: 'wss://relay.test/v1/pair/p1?role=guest&token=t1',
    pairId: 'p1',
    role: 'guest',
    token: 't1',
    ...(onTransportEvent ? { onTransportEvent } : {}),
  });

  it('首路卡死在 CONNECTING 时错峰起第二路，胜出后关闭首路并在宽限期降级 4001', async () => {
    const sockets: FakeRelaySocket[] = [];
    const sock = createHedgedRelaySocket(
      () => {
        const s = new FakeRelaySocket();
        sockets.push(s);
        return s;
      },
      makeParams(),
      { staggerMs: 2_500, deadlineMs: 8_000, maxAttempts: 2 }
    );
    const opened = vi.fn();
    const closes: Array<{ code: number; reason: string }> = [];
    sock.onopen = opened;
    sock.onclose = (ev) => closes.push(ev);

    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_499);
    expect(sockets).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);

    sockets[1]!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(sock.readyState).toBe(1);
    expect(sockets[0]!.closed).toBe(true);

    sock.send('ping');
    expect(sockets[1]!.sent).toEqual(['ping']);

    // 宽限期内被慢首路 4001 顶掉 → 降级为普通 1006 重连
    sockets[1]!.close(4001, 'replaced');
    expect(closes).toEqual([{ code: 1006, reason: 'race-replaced' }]);
  });

  it('全部尝试被代理卡死至外层 deadline 时中止所有尝试并上报事件', async () => {
    const sockets: FakeRelaySocket[] = [];
    const events: RelayTransportEvent[] = [];
    const sock = createHedgedRelaySocket(
      () => {
        const s = new FakeRelaySocket();
        sockets.push(s);
        return s;
      },
      makeParams((e) => events.push(e)),
      { staggerMs: 2_000, deadlineMs: 5_000, maxAttempts: 2 }
    );
    const closes: Array<{ code: number; reason: string }> = [];
    sock.onclose = (ev) => closes.push(ev);

    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.resolve();
    expect(sockets).toHaveLength(2);
    expect(sockets.every((s) => s.closed)).toBe(true);
    expect(closes).toEqual([{ code: 1006, reason: 'hedged-deadline(5000ms)' }]);
    expect(events).toEqual([
      expect.objectContaining({ cause: 'handshake', transport: 'wss', code: 1006 }),
    ]);
  });

  it('建连期收到 1008 revoked 立即终态关闭，不再起备份尝试', async () => {
    const sockets: FakeRelaySocket[] = [];
    const sock = createHedgedRelaySocket(
      () => {
        const s = new FakeRelaySocket();
        sockets.push(s);
        return s;
      },
      makeParams(),
      { staggerMs: 2_000, deadlineMs: 8_000, maxAttempts: 2 }
    );
    const closes: Array<{ code: number; reason: string }> = [];
    sock.onclose = (ev) => closes.push(ev);

    sockets[0]!.close(1008, 'revoked');
    await Promise.resolve();
    expect(closes).toEqual([{ code: 1008, reason: 'revoked' }]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockets).toHaveLength(1);
  });
});
