import { attachHeartbeat } from '@enso/pair';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ackNativeSystemAction,
  checkNativeAppUpdate,
  clearNativeLocalNotifications,
  createNativeOrBrowserRelaySocket,
  downloadAndInstallNativeUpdate,
  getNativeAppVersion,
  getNativeBridge,
  getNativeKeepAliveStatus,
  hasNativeAppUpdate,
  hasNativeChrome,
  hasNativeDeskProxy,
  hasNativeKeepAlive,
  hasNativeLocalNotify,
  hasNativePip,
  hasNativeQrScan,
  hasNativeRemoteScreen,
  hasNativeSystemActions,
  isNativeAndroidApp,
  isNativeApp,
  isNativeIosApp,
  type NativeAppUpdateProgress,
  type NativePipSnapshot,
  type NativePipStatus,
  postNativeLocalNotification,
  pushNativePipState,
  pushNativeWidgetState,
  registerNativeDeskFetcher,
  requestNativeIgnoreBatteryOptimizations,
  requestNativeQrScan,
  resolveNativePushGatewayOrigin,
  setNativeKeepAlive,
  setNativePipAspect,
  setNativePipAuto,
  setNativeSystemBarStyle,
  setNativeUpdateChannel,
  startNativePip,
  stopNativePip,
  subscribeNativeAppUpdateProgress,
  subscribeNativePipState,
  subscribeNativeSystemActions,
} from './nativeBridge';
import {
  isPushSupported,
  pushAvailability,
  setNativePushGatewayResolver,
  subscribePush,
} from './push';
import {
  buildWidgetSnapshotFromCatalog,
  buildWidgetSnapshotFromDeskReads,
  DeskWidgetTracker,
} from './widgetState';

describe('nativeBridge (iOS 原生壳桥接 + QUIC Happy Eyeballs 回落)', () => {
  const origWindow = globalThis.window;
  const origWebSocket = globalThis.WebSocket;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    // Clear any prior bridge state
    (globalThis as Record<string, unknown>).window = globalThis.window ?? {};
    delete (window as unknown as Record<string, unknown>).__ensoNative;
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (window as unknown as Record<string, unknown>).__ensoNative;
    (globalThis as Record<string, unknown>).WebSocket = origWebSocket;
    (globalThis as Record<string, unknown>).fetch = origFetch;
    if (!origWindow) delete (globalThis as Record<string, unknown>).window;
  });

  it('普通浏览器环境识别为非原生壳，直接走标准 WebSocket', () => {
    expect(isNativeIosApp()).toBe(false);
    expect(hasNativeDeskProxy()).toBe(false);
    expect(getNativeBridge()).toBeNull();

    const created: string[] = [];
    class FakeWS {
      readyState = 0;
      binaryType = '';
      onopen = null;
      onmessage = null;
      onclose = null;
      onerror = null;
      constructor(url: string) {
        created.push(url);
      }
      send() {}
      close() {}
    }
    (globalThis as Record<string, unknown>).WebSocket = FakeWS;

    const sock = createNativeOrBrowserRelaySocket({
      relayUrl: 'https://relay.example.com',
      wsUrl: 'wss://relay.example.com/v1/pair/p1?role=guest&token=t1',
      pairId: 'p1',
      role: 'guest',
      token: 't1',
    });
    expect(sock).toBeInstanceOf(FakeWS);
    expect(created).toEqual(['wss://relay.example.com/v1/pair/p1?role=guest&token=t1']);
  });

  it('原生壳检测到 /healthz quic:true 时走原生 QUIC 通道，并支持 ctrl/bulk 分车道发送', async () => {
    const sent: { id: string; lane: string; b64: string }[] = [];
    let openCb: ((id: string) => void) | null = null;
    let binaryCb: ((id: string, b64: string) => void) | null = null;
    let controlCb: ((id: string, text: string) => void) | null = null;

    const nativeMock = {
      platform: 'ios' as const,
      quic: true,
      deskProxy: true,
      openQuic: vi.fn((_opts: { id: string; host: string; port: number; alpn: string }) => {}),
      sendQuicText: vi.fn(),
      sendQuicBinary: vi.fn((id: string, lane: 'ctrl' | 'bulk', b64: string) => {
        sent.push({ id, lane, b64 });
      }),
      closeQuic: vi.fn(),
      scanQr: vi.fn(async () => 'enso://pair?relay=https://r&pk=abc'),
      onQuicOpen: (cb: (id: string) => void) => {
        openCb = cb;
      },
      onQuicControl: (cb: (id: string, text: string) => void) => {
        controlCb = cb;
      },
      onQuicBinary: (cb: (id: string, b64: string) => void) => {
        binaryCb = cb;
      },
      onQuicClose: () => {},
    };
    (window as unknown as Record<string, unknown>).__ensoNative = nativeMock;

    globalThis.fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ ok: true, quic: true, quicPort: 8443, alpn: 'enso-pair/1' }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }
        )
    ) as unknown as typeof fetch;

    expect(isNativeIosApp()).toBe(true);
    expect(hasNativeDeskProxy()).toBe(true);
    expect(await requestNativeQrScan()).toBe('enso://pair?relay=https://r&pk=abc');

    const sock = createNativeOrBrowserRelaySocket({
      relayUrl: 'https://relay.example.com',
      wsUrl: 'wss://relay.example.com/v1/pair/p1?role=guest&token=t1',
      pairId: 'p1',
      role: 'guest',
      token: 't1',
    });
    const opened = vi.fn();
    const received: unknown[] = [];
    sock.onopen = opened;
    sock.onmessage = (e) => received.push(e.data);

    // Flush /healthz promise
    await vi.advanceTimersByTimeAsync(10);
    expect(nativeMock.openQuic).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'relay.example.com',
        port: 8443,
        alpn: 'enso-pair/1',
        pairId: 'p1',
        role: 'guest',
        token: 't1',
      })
    );
    const id = (nativeMock.openQuic.mock.calls[0][0] as { id: string }).id;
    openCb!(id);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(sock.readyState).toBe(1);
    expect(sock.transportKind).toBe('quic');

    // Send ctrl + bulk binary frames
    sock.sendOnLane?.(new Uint8Array([1, 2, 3]), 'ctrl');
    sock.sendOnLane?.(new Uint8Array([9, 8, 7]), 'bulk');
    expect(sent.map((s) => s.lane)).toEqual(['ctrl', 'bulk']);

    // Receive control text and binary frame
    controlCb!(id, JSON.stringify({ type: 'host-online', relayEpoch: 'e1', relaySeq: 0 }));
    binaryCb!(id, btoa('hi'));
    expect(received[0]).toBe(
      JSON.stringify({ type: 'host-online', relayEpoch: 'e1', relaySeq: 0 })
    );
    expect(new TextDecoder().decode(new Uint8Array(received[1] as ArrayBuffer))).toBe('hi');
  });

  it('QUIC 超过并行竞速窗口拉起 WSS 竞速，超时回落 WSS 并在冷却期内直走 WSS', async () => {
    const wsCreated: { url: string; closed: boolean; onopen: (() => void) | null }[] = [];
    class FakeWS {
      readyState = 0;
      binaryType = '';
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: unknown }) => void) | null = null;
      onclose: ((e: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      private rec: { url: string; closed: boolean; onopen: (() => void) | null };
      constructor(url: string) {
        this.rec = { url, closed: false, onopen: null };
        wsCreated.push(this.rec);
      }
      send() {}
      close() {
        this.rec.closed = true;
      }
    }
    (globalThis as Record<string, unknown>).WebSocket = FakeWS;

    const nativeMock = {
      platform: 'ios' as const,
      quic: true,
      deskProxy: true,
      openQuic: vi.fn(),
      sendQuicText: vi.fn(),
      sendQuicBinary: vi.fn(),
      closeQuic: vi.fn(),
      onQuicOpen: () => {},
      onQuicControl: () => {},
      onQuicBinary: () => {},
      onQuicClose: () => {},
    };
    (window as unknown as Record<string, unknown>).__ensoNative = nativeMock;
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, quic: true, quicPort: 443, alpn: 'enso-pair/1' }), {
          status: 200,
        })
    ) as unknown as typeof fetch;

    const sock = createNativeOrBrowserRelaySocket({
      relayUrl: 'https://blocked-udp.example.com',
      wsUrl: 'wss://blocked-udp.example.com/v1/pair/p2?role=guest&token=t2',
      pairId: 'p2',
      role: 'guest',
      token: 't2',
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(nativeMock.openQuic).toHaveBeenCalledTimes(1);
    expect(wsCreated).toHaveLength(0);

    // 400ms 时仍只跑 QUIC，不拉起 WSS
    await vi.advanceTimersByTimeAsync(400);
    expect(wsCreated).toHaveLength(0);
    expect(nativeMock.closeQuic).not.toHaveBeenCalled();

    // 450ms 后并行拉起 WSS 竞速，但不提前杀掉 QUIC
    await vi.advanceTimersByTimeAsync(100);
    expect(wsCreated).toHaveLength(1);
    expect(nativeMock.closeQuic).not.toHaveBeenCalled();

    // 超过 1500ms 兜底窗口后关掉 QUIC、切 WSS 并记冷却
    await vi.advanceTimersByTimeAsync(1_100);
    expect(wsCreated.map((w) => w.url)).toEqual([
      'wss://blocked-udp.example.com/v1/pair/p2?role=guest&token=t2',
    ]);
    expect(nativeMock.closeQuic).toHaveBeenCalledTimes(1);
    expect(sock.transportDetail).toContain('quic-timeout(1500ms');
    sock.close();

    // 冷却期内再次建连直接走 WSS，不再白等 QUIC 超时
    const sock2 = createNativeOrBrowserRelaySocket({
      relayUrl: 'https://blocked-udp.example.com',
      wsUrl: 'wss://blocked-udp.example.com/v1/pair/p2?role=guest&token=t2',
      pairId: 'p2',
      role: 'guest',
      token: 't2',
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(nativeMock.openQuic).toHaveBeenCalledTimes(1);
    expect(wsCreated).toHaveLength(2);
    expect(sock2.transportDetail).toMatch(/^cooldown\(\d+s\)$/);
    sock2.close();
  });

  it('QUIC 与 WSS 同时被代理卡死在 CONNECTING 时触发外层硬超时并上报结构化事件', async () => {
    const wsClosed: boolean[] = [];
    class HangingWS {
      readyState = 0;
      binaryType = '';
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: unknown }) => void) | null = null;
      onclose: ((e: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      send() {}
      close() {
        wsClosed.push(true);
        this.readyState = 3;
      }
    }
    (globalThis as Record<string, unknown>).WebSocket = HangingWS;
    const nativeMock = {
      platform: 'ios' as const,
      quic: true,
      deskProxy: true,
      openQuic: vi.fn(),
      closeQuic: vi.fn(),
      onQuicOpen: () => {},
      onQuicControl: () => {},
      onQuicBinary: () => {},
      onQuicClose: () => {},
    };
    (window as unknown as Record<string, unknown>).__ensoNative = nativeMock;
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, quic: true, quicPort: 443, alpn: 'enso-pair/1' }), {
          status: 200,
        })
    ) as unknown as typeof fetch;

    const transportEvents: Array<{ cause: string; transport: string }> = [];
    const closes: Array<{ code: number; reason: string }> = [];
    const sock = createNativeOrBrowserRelaySocket({
      relayUrl: 'https://proxy-hang.example.com',
      wsUrl: 'wss://proxy-hang.example.com/v1/pair/p-hang?role=guest&token=t',
      pairId: 'p-hang',
      role: 'guest',
      token: 't',
      onTransportEvent: (ev) => transportEvents.push(ev),
    });
    sock.onclose = (ev) => closes.push(ev);

    // 推进超过外层 8000ms 硬截止时间
    await vi.advanceTimersByTimeAsync(8_100);
    expect(closes).toEqual([{ code: 1006, reason: 'hedged-deadline(8000ms)' }]);
    expect(wsClosed).toEqual([true]);
    expect(transportEvents.map((e) => e.cause)).toEqual(['quic-fallback', 'handshake']);
  });

  it('并行竞速期间 QUIC 先 open 时关闭并发 WSS，且 pending 态收到 revoked 不进冷却直接 1008', async () => {
    let openCb: ((id: string) => void) | null = null;
    let controlCb: ((id: string, text: string) => void) | null = null;
    let batchCb: ((id: string, frames: string[]) => void) | null = null;
    let wsClosed = false;
    const wsCreated: string[] = [];
    class FakeWS {
      readyState = 0;
      binaryType = '';
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: unknown }) => void) | null = null;
      onclose: ((e: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        wsCreated.push(url);
      }
      send() {}
      close() {
        wsClosed = true;
      }
    }
    (globalThis as Record<string, unknown>).WebSocket = FakeWS;

    const nativeMock = {
      platform: 'ios' as const,
      quic: true,
      deskProxy: true,
      openQuic: vi.fn(),
      closeQuic: vi.fn(),
      onQuicOpen: (cb: (id: string) => void) => {
        openCb = cb;
      },
      onQuicControl: (cb: (id: string, text: string) => void) => {
        controlCb = cb;
      },
      onQuicBinary: () => {},
      onQuicBinaryBatch: (cb: (id: string, frames: string[]) => void) => {
        batchCb = cb;
      },
      onQuicClose: () => {},
    };
    (window as unknown as Record<string, unknown>).__ensoNative = nativeMock;
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, quic: true, quicPort: 443, alpn: 'enso-pair/1' }), {
          status: 200,
        })
    ) as unknown as typeof fetch;

    // 1. 竞速开始后 QUIC 抢先完成 -> 关掉并行 WSS，且批量二进制回调按序投递
    const sock = createNativeOrBrowserRelaySocket({
      relayUrl: 'https://race-win.example.com',
      wsUrl: 'wss://race-win.example.com/v1/pair/p5?role=guest&token=t5',
      pairId: 'p5',
      role: 'guest',
      token: 't5',
    });
    const received: string[] = [];
    sock.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) {
        received.push(new TextDecoder().decode(new Uint8Array(e.data)));
      }
    };
    await vi.advanceTimersByTimeAsync(500);
    expect(wsCreated).toHaveLength(1);
    const id1 = (nativeMock.openQuic.mock.calls[0][0] as { id: string }).id;
    openCb!(id1);
    expect(wsClosed).toBe(true);
    expect(sock.transportKind).toBe('quic');
    batchCb!(id1, [btoa('m1'), btoa('m2')]);
    expect(received).toEqual(['m1', 'm2']);
    sock.close();

    // 2. pending 态收到未签名的裸明文 revoked -> 拒绝，不得直接 1008 抹除配对
    const sockUnsigned = createNativeOrBrowserRelaySocket({
      relayUrl: 'https://race-win.example.com',
      wsUrl: 'wss://race-win.example.com/v1/pair/p6?role=guest&token=bad',
      pairId: 'p6',
      role: 'guest',
      token: 'bad',
    });
    const unsignedCloses: { code: number; reason: string }[] = [];
    sockUnsigned.onclose = (ev) => unsignedCloses.push(ev);
    await vi.advanceTimersByTimeAsync(10);
    const id2 = (nativeMock.openQuic.mock.calls[1][0] as { id: string }).id;
    controlCb!(id2, JSON.stringify({ type: 'revoked' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(unsignedCloses).toEqual([]);
    sockUnsigned.close();

    // 3. pending 态收到带合法撤销证明的 revoked -> 经 verifyRevocation 校验通过后立刻 1008 关闭，不回落 WSS、不进冷却
    const verifyRevocation = vi.fn(async () => true);
    const sockRevoked = createNativeOrBrowserRelaySocket({
      relayUrl: 'https://race-win.example.com',
      wsUrl: 'wss://race-win.example.com/v1/pair/p6?role=guest&token=bad',
      pairId: 'p6',
      role: 'guest',
      token: 'bad',
      verifyRevocation,
    });
    const closeEvents: { code: number; reason: string }[] = [];
    const receivedControls: unknown[] = [];
    sockRevoked.onmessage = (ev) => receivedControls.push(ev.data);
    sockRevoked.onclose = (ev) => closeEvents.push(ev);
    await vi.advanceTimersByTimeAsync(10);
    const id3 = (nativeMock.openQuic.mock.calls[2][0] as { id: string }).id;
    const signedControl = JSON.stringify({
      type: 'revoked',
      proof: { pairId: 'p6', nonce: 'session-nonce-1', mac: 'valid-mac' },
    });
    controlCb!(id3, signedControl);
    await vi.advanceTimersByTimeAsync(0);
    expect(verifyRevocation).toHaveBeenCalledTimes(1);
    expect(receivedControls).toEqual([signedControl]);
    expect(closeEvents).toEqual([{ code: 1008, reason: 'revoked' }]);
    expect(wsCreated).toHaveLength(1); // 没有多余 WSS 回落

    // 下一次连接仍直接走 QUIC，说明没有被错误拉进冷却
    const sockNext = createNativeOrBrowserRelaySocket({
      relayUrl: 'https://race-win.example.com',
      wsUrl: 'wss://race-win.example.com/v1/pair/p7?role=guest&token=ok',
      pairId: 'p7',
      role: 'guest',
      token: 'ok',
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(nativeMock.openQuic).toHaveBeenCalledTimes(4);
    sockNext.close();
  });

  it('原生壳提供 hedgedWs 能力时，非 QUIC 或回落路径走原生对冲拨号 WebSocket', async () => {
    let wsOpenCb: ((id: string) => void) | null = null;
    let wsTextCb: ((id: string, text: string) => void) | null = null;
    let wsBinaryBatchCb: ((id: string, frames: string[]) => void) | null = null;
    let wsCloseCb: ((id: string, code: number, reason: string) => void) | null = null;
    let wsDiagCb: ((id: string, detail: string) => void) | null = null;

    const nativeMock = {
      platform: 'ios' as const,
      quic: false,
      hedgedWs: true,
      openWs: vi.fn(),
      sendWsText: vi.fn(),
      sendWsBinary: vi.fn(),
      closeWs: vi.fn(),
      onWsOpen: (cb: (id: string) => void) => {
        wsOpenCb = cb;
      },
      onWsText: (cb: (id: string, text: string) => void) => {
        wsTextCb = cb;
      },
      onWsBinary: () => {},
      onWsBinaryBatch: (cb: (id: string, frames: string[]) => void) => {
        wsBinaryBatchCb = cb;
      },
      onWsClose: (cb: (id: string, code: number, reason: string) => void) => {
        wsCloseCb = cb;
      },
      onWsDiag: (cb: (id: string, detail: string) => void) => {
        wsDiagCb = cb;
      },
    };
    (window as unknown as Record<string, unknown>).__ensoNative = nativeMock;

    const sock = createNativeOrBrowserRelaySocket({
      relayUrl: 'https://hedged.example.com',
      wsUrl: 'wss://hedged.example.com/v1/pair/p9?role=guest&token=t9',
      pairId: 'p9',
      role: 'guest',
      token: 't9',
    });
    const opened = vi.fn();
    const received: unknown[] = [];
    const closes: { code: number; reason: string }[] = [];
    sock.onopen = opened;
    sock.onmessage = (e) => received.push(e.data);
    sock.onclose = (e) => closes.push(e);

    expect(nativeMock.openWs).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'wss://hedged.example.com/v1/pair/p9?role=guest&token=t9' })
    );
    const id = (nativeMock.openWs.mock.calls[0][0] as { id: string }).id;
    wsDiagCb!(id, 'hedged-win(attempt=2,3650ms)');
    wsOpenCb!(id);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(sock.readyState).toBe(1);
    expect(sock.transportDetail).toBe('hedged-win(attempt=2,3650ms)');

    sock.send('ping');
    sock.send(new Uint8Array([1, 2, 3]));
    expect(nativeMock.sendWsText).toHaveBeenCalledWith(id, 'ping');
    expect(nativeMock.sendWsBinary).toHaveBeenCalledWith(id, btoa('\x01\x02\x03'));

    wsTextCb!(id, 'pong');
    wsBinaryBatchCb!(id, [btoa('ok')]);
    expect(received[0]).toBe('pong');
    expect(new TextDecoder().decode(new Uint8Array(received[1] as ArrayBuffer))).toBe('ok');

    wsCloseCb!(id, 1006, 'hedged-deadline-exceeded');
    expect(closes).toEqual([{ code: 1006, reason: 'hedged-deadline-exceeded' }]);
  });

  it('中继以裸 1008 拒绝凭据时按 1008 收口（QUIC 拨号中与并行 WSS 都算），不改写成普通断线', async () => {
    let quicCloseCb: ((id: string, code: number, reason: string) => void) | null = null;
    const sockets: { onclose: ((e: { code: number; reason: string }) => void) | null }[] = [];
    class FakeWS {
      readyState = 0;
      binaryType = '';
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: unknown }) => void) | null = null;
      onclose: ((e: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        sockets.push(this);
      }
      send() {}
      close() {}
    }
    (globalThis as Record<string, unknown>).WebSocket = FakeWS;
    const nativeMock = {
      platform: 'ios' as const,
      quic: true,
      openQuic: vi.fn(),
      closeQuic: vi.fn(),
      onQuicOpen: () => {},
      onQuicControl: () => {},
      onQuicBinary: () => {},
      onQuicClose: (cb: (id: string, code: number, reason: string) => void) => {
        quicCloseCb = cb;
      },
    };
    (window as unknown as Record<string, unknown>).__ensoNative = nativeMock;
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, quic: true, quicPort: 443, alpn: 'enso-pair/1' }), {
          status: 200,
        })
    ) as unknown as typeof fetch;
    const dial = () => {
      const sock = createNativeOrBrowserRelaySocket({
        relayUrl: 'https://rejected.example.com',
        wsUrl: 'wss://rejected.example.com/v1/pair/p10?role=guest&token=gone',
        pairId: 'p10',
        role: 'guest',
        token: 'gone',
      });
      const closes: { code: number; reason: string }[] = [];
      sock.onclose = (e) => closes.push(e);
      return closes;
    };

    const viaQuic = dial();
    await vi.advanceTimersByTimeAsync(10);
    quicCloseCb!((nativeMock.openQuic.mock.calls[0][0] as { id: string }).id, 1008, 'revoked');
    await vi.advanceTimersByTimeAsync(0);
    expect(viaQuic).toEqual([{ code: 1008, reason: 'revoked' }]);

    const viaWss = dial();
    await vi.advanceTimersByTimeAsync(500);
    sockets.at(-1)!.onclose!({ code: 1008, reason: 'revoked' });
    await vi.advanceTimersByTimeAsync(0);
    expect(viaWss).toEqual([{ code: 1008, reason: 'revoked' }]);
  });

  it('原生对冲拨号：被自家落败的并行拨号顶掉（4001）按普通断线重连，单路拨号的 4001 仍按顶替处理', async () => {
    let wsOpenCb: ((id: string) => void) | null = null;
    let wsCloseCb: ((id: string, code: number, reason: string) => void) | null = null;
    let wsDiagCb: ((id: string, detail: string) => void) | null = null;
    const nativeMock = {
      platform: 'ios' as const,
      quic: false,
      hedgedWs: true,
      openWs: vi.fn(),
      onWsOpen: (cb: (id: string) => void) => {
        wsOpenCb = cb;
      },
      onWsClose: (cb: (id: string, code: number, reason: string) => void) => {
        wsCloseCb = cb;
      },
      onWsDiag: (cb: (id: string, detail: string) => void) => {
        wsDiagCb = cb;
      },
    };
    (window as unknown as Record<string, unknown>).__ensoNative = nativeMock;
    // 事件顺序与 HedgedDial.swift 对真实 WebSocket 服务端拨号时的输出一致
    const run = (attempts: number, closeAfterMs: number) => {
      const sock = createNativeOrBrowserRelaySocket({
        relayUrl: 'https://hedged.example.com',
        wsUrl: 'wss://hedged.example.com/v1/pair/p11?role=guest&token=t',
        pairId: 'p11',
        role: 'guest',
        token: 't',
      });
      const closes: { code: number; reason: string }[] = [];
      sock.onclose = (e) => closes.push(e);
      const id = (nativeMock.openWs.mock.calls.at(-1)![0] as { id: string }).id;
      for (let n = 1; n <= attempts; n += 1) wsDiagCb!(id, `hedged-attempt-${n}-start`);
      wsDiagCb!(id, 'hedged-win(attempt=1,1416ms)');
      wsOpenCb!(id);
      vi.advanceTimersByTime(closeAfterMs);
      wsCloseCb!(id, 4001, 'replaced');
      return closes[0]!.code;
    };

    expect(run(2, 1_000)).toBe(1006);
    expect(run(1, 1_000)).toBe(4001);
    expect(run(2, 60_000)).toBe(4001);
  });

  it('页面重载后原生 WebSocket 连接号不与上一页重复（原生壳按号覆盖旧连接）', async () => {
    const openWs = vi.fn();
    (window as unknown as Record<string, unknown>).__ensoNative = {
      platform: 'ios',
      quic: false,
      hedgedWs: true,
      openWs,
    };
    const params = {
      relayUrl: 'https://hedged.example.com',
      wsUrl: 'wss://hedged.example.com/v1/pair/p12?role=guest&token=t',
      pairId: 'p12',
      role: 'guest' as const,
      token: 't',
    };
    for (let page = 0; page < 2; page += 1) {
      vi.resetModules();
      const reloaded = await import('./nativeBridge');
      reloaded.createNativeOrBrowserRelaySocket(params);
    }
    const ids = openWs.mock.calls.map(([p]) => (p as { id: string }).id);
    expect(new Set(ids).size).toBe(2);
  });

  it('竞速输家晚到中继顶掉胜者（4001）时按普通断线重连，宽限期外仍按顶替处理', async () => {
    let openCb: ((id: string) => void) | null = null;
    let controlCb: ((id: string, text: string) => void) | null = null;
    let closeCb: ((id: string, code: number, reason: string) => void) | null = null;
    const sockets: {
      readyState: number;
      onopen: (() => void) | null;
      onclose: ((e: { code: number; reason: string }) => void) | null;
    }[] = [];
    class FakeWS {
      readyState = 0;
      binaryType = '';
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: unknown }) => void) | null = null;
      onclose: ((e: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        sockets.push(this);
      }
      send() {}
      close() {}
    }
    (globalThis as Record<string, unknown>).WebSocket = FakeWS;
    const nativeMock = {
      platform: 'ios' as const,
      quic: true,
      deskProxy: true,
      openQuic: vi.fn(),
      closeQuic: vi.fn(),
      onQuicOpen: (cb: (id: string) => void) => {
        openCb = cb;
      },
      onQuicControl: (cb: (id: string, text: string) => void) => {
        controlCb = cb;
      },
      onQuicBinary: () => {},
      onQuicClose: (cb: (id: string, code: number, reason: string) => void) => {
        closeCb = cb;
      },
    };
    (window as unknown as Record<string, unknown>).__ensoNative = nativeMock;
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, quic: true, quicPort: 443, alpn: 'enso-pair/1' }), {
          status: 200,
        })
    ) as unknown as typeof fetch;
    const open = (host: string) => {
      const sock = createNativeOrBrowserRelaySocket({
        relayUrl: `https://${host}`,
        wsUrl: `wss://${host}/v1/pair/p?role=guest&token=t`,
        pairId: 'p',
        role: 'guest',
        token: 't',
      });
      const closes: { code: number; reason: string }[] = [];
      sock.onclose = (ev) => closes.push(ev);
      return { sock, closes };
    };
    const quicIdAt = (i: number) => (nativeMock.openQuic.mock.calls[i][0] as { id: string }).id;

    // 1. WSS 赢下竞速，被晚到的 QUIC hello 顶掉 -> 普通断线
    const a = open('race-ws.example.com');
    await vi.advanceTimersByTimeAsync(500);
    sockets[0].readyState = 1;
    sockets[0].onopen?.();
    expect(a.sock.transportKind).toBe('ws');
    sockets[0].onclose?.({ code: 4001, reason: 'replaced' });
    expect(a.closes).toEqual([{ code: 1006, reason: 'race-replaced' }]);

    // 2. QUIC 赢下竞速，被晚到的 WSS 升级顶掉 -> 普通断线
    const b = open('race-quic.example.com');
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(2);
    openCb!(quicIdAt(1));
    expect(b.sock.transportKind).toBe('quic');
    controlCb!(quicIdAt(1), JSON.stringify({ type: 'close', code: 4001, reason: 'replaced' }));
    expect(b.closes).toEqual([{ code: 1006, reason: 'race-replaced' }]);

    // 3. 竞速中 QUIC 先被自家 WSS 顶掉：丢掉 QUIC，继续用 WSS
    const c = open('race-pending.example.com');
    await vi.advanceTimersByTimeAsync(500);
    closeCb!(quicIdAt(2), 4001, 'replaced');
    expect(c.closes).toEqual([]);
    sockets[2].readyState = 1;
    sockets[2].onopen?.();
    expect(c.sock.readyState).toBe(1);
    expect(c.sock.transportKind).toBe('ws');

    // 4. 宽限期之后的 4001 是真的被别的页面顶替
    const d = open('race-late.example.com');
    await vi.advanceTimersByTimeAsync(500);
    openCb!(quicIdAt(3));
    await vi.advanceTimersByTimeAsync(6_000);
    closeCb!(quicIdAt(3), 4001, 'replaced');
    expect(d.closes).toEqual([{ code: 4001, reason: 'replaced' }]);

    // 5. 没有竞速（QUIC 450ms 内就绪）时 4001 立即按顶替处理
    const e = open('no-race.example.com');
    await vi.advanceTimersByTimeAsync(10);
    openCb!(quicIdAt(4));
    closeCb!(quicIdAt(4), 4001, 'replaced');
    expect(e.closes).toEqual([{ code: 4001, reason: 'replaced' }]);
    for (const s of [a, b, c, d, e]) s.sock.close();
  });

  it('wss:// 中继地址也能正常规范化探测 /healthz，并在 QUIC 原生层报错时记录 transportDetail', async () => {
    let closeCb: ((id: string, code: number, reason: string) => void) | null = null;
    let diagCb: ((id: string, detail: string) => void) | null = null;
    const wsCreated: string[] = [];
    class FakeWS {
      readyState = 0;
      binaryType = '';
      onopen = null;
      onmessage = null;
      onclose = null;
      onerror = null;
      constructor(url: string) {
        wsCreated.push(url);
      }
      send() {}
      close() {}
    }
    (globalThis as Record<string, unknown>).WebSocket = FakeWS;

    const nativeMock = {
      platform: 'ios' as const,
      quic: true,
      deskProxy: true,
      openQuic: vi.fn(),
      closeQuic: vi.fn(),
      onQuicOpen: () => {},
      onQuicControl: () => {},
      onQuicBinary: () => {},
      onQuicClose: (cb: (id: string, code: number, reason: string) => void) => {
        closeCb = cb;
      },
      onQuicDiag: (cb: (id: string, detail: string) => void) => {
        diagCb = cb;
      },
    };
    (window as unknown as Record<string, unknown>).__ensoNative = nativeMock;
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, quic: true, quicPort: 443, alpn: 'enso-pair/1' }), {
          status: 200,
        })
    );
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const sock = createNativeOrBrowserRelaySocket({
      relayUrl: 'wss://wss-norm.example.com',
      wsUrl: 'wss://wss-norm.example.com/v1/pair/p4?role=guest&token=t4',
      pairId: 'p4',
      role: 'guest',
      token: 't4',
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://wss-norm.example.com/healthz',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(nativeMock.openQuic).toHaveBeenCalledTimes(1);
    const id = nativeMock.openQuic.mock.calls[0][0].id as string;

    (diagCb as ((id: string, detail: string) => void) | null)?.(
      id,
      'group-waiting:POSIXErrorCode(50)'
    );
    expect(sock.transportDetail).toBe('quic-pending(group-waiting:POSIXErrorCode(50))');

    (closeCb as ((id: string, code: number, reason: string) => void) | null)?.(
      id,
      1006,
      'quic-failed:TLSHandshakeFailed'
    );
    expect(sock.transportKind).toBe('ws');
    expect(sock.transportDetail).toBe(
      'quic-close(1006,quic-failed:TLSHandshakeFailed;group-waiting:POSIXErrorCode(50))'
    );
    expect(wsCreated).toHaveLength(1);
    sock.close();
  });

  it('iOS 唤醒瞬态 ENOMEM(12)/ENETDOWN(50) 只触发 5s 短冷却，不封杀 QUIC 60 秒', async () => {
    let closeCb: ((id: string, code: number, reason: string) => void) | null = null;
    let diagCb: ((id: string, detail: string) => void) | null = null;
    const wsCreated: string[] = [];
    class FakeWS {
      readyState = 0;
      binaryType = '';
      onopen = null;
      onmessage = null;
      onclose = null;
      onerror = null;
      constructor(url: string) {
        wsCreated.push(url);
      }
      send() {}
      close() {}
    }
    (globalThis as Record<string, unknown>).WebSocket = FakeWS;
    const nativeMock = {
      platform: 'ios' as const,
      quic: true,
      deskProxy: true,
      openQuic: vi.fn(),
      closeQuic: vi.fn(),
      onQuicOpen: () => {},
      onQuicControl: () => {},
      onQuicBinary: () => {},
      onQuicClose: (cb: (id: string, code: number, reason: string) => void) => {
        closeCb = cb;
      },
      onQuicDiag: (cb: (id: string, detail: string) => void) => {
        diagCb = cb;
      },
    };
    (window as unknown as Record<string, unknown>).__ensoNative = nativeMock;
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, quic: true, quicPort: 443, alpn: 'enso-pair/1' }), {
          status: 200,
        })
    ) as unknown as typeof fetch;

    const sock1 = createNativeOrBrowserRelaySocket({
      relayUrl: 'https://transient-ios.example.com',
      wsUrl: 'wss://transient-ios.example.com/v1/pair/p8?role=guest&token=t8',
      pairId: 'p8',
      role: 'guest',
      token: 't8',
    });
    await vi.advanceTimersByTimeAsync(10);
    const id1 = nativeMock.openQuic.mock.calls[0][0].id as string;
    (diagCb as ((id: string, detail: string) => void) | null)?.(
      id1,
      'group-waiting:POSIXErrorCode(rawValue: 50): Network is down'
    );
    (closeCb as ((id: string, code: number, reason: string) => void) | null)?.(
      id1,
      1006,
      'quic-failed:POSIXErrorCode(rawValue: 12): Cannot allocate memory'
    );
    expect(sock1.transportKind).toBe('ws');
    expect(wsCreated).toHaveLength(1);
    sock1.close();

    // 3s 时仍在 5s 短冷却内
    await vi.advanceTimersByTimeAsync(3_000);
    const sock2 = createNativeOrBrowserRelaySocket({
      relayUrl: 'https://transient-ios.example.com',
      wsUrl: 'wss://transient-ios.example.com/v1/pair/p8?role=guest&token=t8',
      pairId: 'p8',
      role: 'guest',
      token: 't8',
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(nativeMock.openQuic).toHaveBeenCalledTimes(1);
    sock2.close();

    // 超过 5s 后立即恢复尝试 QUIC，不再白等 60s
    await vi.advanceTimersByTimeAsync(2_500);
    const sock3 = createNativeOrBrowserRelaySocket({
      relayUrl: 'https://transient-ios.example.com',
      wsUrl: 'wss://transient-ios.example.com/v1/pair/p8?role=guest&token=t8',
      pairId: 'p8',
      role: 'guest',
      token: 't8',
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(nativeMock.openQuic).toHaveBeenCalledTimes(2);
    sock3.close();
  });

  it('等待期诊断里出现过 ENETDOWN，但最终是 TLS 等真实失败时仍冷却 60s', async () => {
    let closeCb: ((id: string, code: number, reason: string) => void) | null = null;
    let diagCb: ((id: string, detail: string) => void) | null = null;
    class FakeWS {
      readyState = 0;
      binaryType = '';
      onopen = null;
      onmessage = null;
      onclose = null;
      onerror = null;
      send() {}
      close() {}
    }
    (globalThis as Record<string, unknown>).WebSocket = FakeWS;
    const nativeMock = {
      platform: 'ios' as const,
      quic: true,
      deskProxy: true,
      openQuic: vi.fn(),
      closeQuic: vi.fn(),
      onQuicOpen: () => {},
      onQuicControl: () => {},
      onQuicBinary: () => {},
      onQuicClose: (cb: (id: string, code: number, reason: string) => void) => {
        closeCb = cb;
      },
      onQuicDiag: (cb: (id: string, detail: string) => void) => {
        diagCb = cb;
      },
    };
    (window as unknown as Record<string, unknown>).__ensoNative = nativeMock;
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, quic: true, quicPort: 443, alpn: 'enso-pair/1' }), {
          status: 200,
        })
    ) as unknown as typeof fetch;
    const open = () =>
      createNativeOrBrowserRelaySocket({
        relayUrl: 'https://real-fail-ios.example.com',
        wsUrl: 'wss://real-fail-ios.example.com/v1/pair/p9?role=guest&token=t9',
        pairId: 'p9',
        role: 'guest',
        token: 't9',
      });

    const sock1 = open();
    await vi.advanceTimersByTimeAsync(10);
    const id1 = nativeMock.openQuic.mock.calls[0][0].id as string;
    (diagCb as ((id: string, detail: string) => void) | null)?.(
      id1,
      'group-waiting:POSIXErrorCode(rawValue: 50): Network is down'
    );
    (closeCb as ((id: string, code: number, reason: string) => void) | null)?.(
      id1,
      1006,
      'quic-failed:-9836: bad protocol version'
    );
    expect(sock1.transportKind).toBe('ws');
    sock1.close();

    await vi.advanceTimersByTimeAsync(6_000);
    const sock2 = open();
    await vi.advanceTimersByTimeAsync(10);
    expect(nativeMock.openQuic).toHaveBeenCalledTimes(1);
    sock2.close();
  });

  it('兼容 attachHeartbeat 的 addEventListener/removeEventListener（WSS 回落与 QUIC 路径都不抛异常）', async () => {
    const sent: unknown[] = [];
    let fakeWs: {
      readyState: number;
      binaryType: string;
      onopen: (() => void) | null;
      onmessage: ((e: { data: unknown }) => void) | null;
      onclose: ((e: { code: number; reason: string }) => void) | null;
      onerror: (() => void) | null;
      send: (d: unknown) => void;
      close: () => void;
    } | null = null;
    class FakeWS {
      readyState = 0;
      binaryType = '';
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: unknown }) => void) | null = null;
      onclose: ((e: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        fakeWs = this;
      }
      send(d: unknown) {
        sent.push(d);
      }
      close() {
        this.readyState = 3;
      }
    }
    (globalThis as Record<string, unknown>).WebSocket = FakeWS;
    (window as unknown as Record<string, unknown>).__ensoNative = {
      platform: 'ios',
      quic: true,
      deskProxy: true,
      openQuic: vi.fn(),
      closeQuic: vi.fn(),
      onQuicOpen: () => {},
      onQuicControl: () => {},
      onQuicBinary: () => {},
      onQuicClose: () => {},
    };
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
    ) as unknown as typeof fetch;

    const sock = createNativeOrBrowserRelaySocket({
      relayUrl: 'https://relay-no-quic.example.com',
      wsUrl: 'wss://relay-no-quic.example.com/v1/pair/p3?role=guest&token=t3',
      pairId: 'p3',
      role: 'guest',
      token: 't3',
    });
    const onDead = vi.fn();
    const rtts: number[] = [];
    const hb = attachHeartbeat(sock as unknown as WebSocket, onDead, (ms) => rtts.push(ms));

    await vi.advanceTimersByTimeAsync(10);
    expect(fakeWs).not.toBeNull();
    fakeWs!.readyState = 1;
    fakeWs!.onopen?.();
    expect(sent).toEqual(['ping']);

    await vi.advanceTimersByTimeAsync(25);
    fakeWs!.onmessage?.({ data: 'pong' });
    expect(rtts).toEqual([25]);
    expect(onDead).not.toHaveBeenCalled();

    hb.stop();
    sock.close();
  });

  it('registerNativeDeskFetcher 将请求回调暴露给原生壳供本地代理拉取资源', async () => {
    const replies: unknown[] = [];
    (window as unknown as Record<string, unknown>).__ensoNative = {
      platform: 'ios',
      quic: true,
      deskProxy: true,
      replyDeskAsset: (reqId: string, status: number, mime: string, bodyB64: string) => {
        replies.push({ reqId, status, mime, bodyB64 });
      },
    };

    const unregister = registerNativeDeskFetcher(async (path) => ({
      status: 200,
      mime: 'text/plain',
      body: new TextEncoder().encode(`asset:${path}`),
    }));

    const hook = (
      window as unknown as { __ensoDeskNativeFetch?: (id: string, path: string) => void }
    ).__ensoDeskNativeFetch;
    expect(typeof hook).toBe('function');
    hook!('req-1', 'r/index.html');
    await vi.advanceTimersByTimeAsync(0);
    expect(replies).toEqual([
      { reqId: 'req-1', status: 200, mime: 'text/plain', bodyB64: btoa('asset:r/index.html') },
    ]);
    unregister();
  });

  it('原生 iOS 壳支持 APNs E2E 推送：pushAvailability 返回 ok，只使用 /healthz 返回 apns:true 的中继', async () => {
    const subscribeSpy = vi.fn(async (vapidKey: string, gatewayOrigin: string) => ({
      ok: true as const,
      subscription: {
        endpoint: `${gatewayOrigin}/v1/push/apns/prod/${'aa'.repeat(32)}?k=${vapidKey.slice(0, 8)}`,
        keys: { p256dh: 'p256-key', auth: 'auth-key' },
      },
    }));
    (window as unknown as Record<string, unknown>).__ensoNative = {
      platform: 'ios',
      push: true,
      subscribePush: subscribeSpy,
      unsubscribePush: vi.fn(),
    };

    expect(isPushSupported()).toBe(true);
    expect(pushAvailability()).toBe('ok');

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith('https://relay-apns.example.com')) {
        return new Response(JSON.stringify({ ok: true, apns: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, apns: false }), { status: 200 });
    }) as unknown as typeof fetch;

    const gw1 = await resolveNativePushGatewayOrigin('https://relay-apns.example.com');
    expect(gw1).toBe('https://relay-apns.example.com');
    const gw2 = await resolveNativePushGatewayOrigin('https://relay-no-apns.example.com');
    expect(gw2).toBeNull();

    // 未启用 APNs 的中继（如未配证书的 CF）返回 service-unreachable，避免假成功
    setNativePushGatewayResolver(() =>
      resolveNativePushGatewayOrigin('https://relay-no-apns.example.com')
    );
    const miss = await subscribePush('vapid-pub-123');
    expect(miss).toEqual({ ok: false, reason: 'service-unreachable' });
    expect(subscribeSpy).not.toHaveBeenCalled();

    // 已启用 APNs 的 Go 中继正常走原生订阅
    setNativePushGatewayResolver(() =>
      resolveNativePushGatewayOrigin('https://relay-apns.example.com')
    );
    const res = await subscribePush('vapid-pub-123');
    expect(res.ok).toBe(true);
    expect(subscribeSpy).toHaveBeenCalledWith('vapid-pub-123', 'https://relay-apns.example.com');

    // 负缓存穿透：中继刚上线 APNs 时再次探测不该被 5 分钟旧缓存卡住，且兼容 wss:// 输入
    let apnsReady = false;
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ ok: true, apns: apnsReady }), { status: 200 })
    ) as unknown as typeof fetch;
    expect(await resolveNativePushGatewayOrigin('wss://relay-upgraded.example.com/')).toBeNull();
    apnsReady = true;
    expect(await resolveNativePushGatewayOrigin('wss://relay-upgraded.example.com/')).toBe(
      'https://relay-upgraded.example.com'
    );
  });

  it('小组件与灵动岛状态聚合：待审批优先于运行中，并同步给原生 updateWidgetState', () => {
    const updateSpy = vi.fn();
    (window as unknown as Record<string, unknown>).__ensoNative = {
      platform: 'ios',
      widgets: true,
      liveActivity: true,
      updateWidgetState: updateSpy,
    };

    const snap = buildWidgetSnapshotFromCatalog({
      deviceLabel: 'Mac Studio',
      connectionState: 'online',
      transport: 'direct',
      rttMs: 12,
      activeId: 's-idle',
      now: 1_700_000_000_000,
      catalog: [
        {
          id: 's-idle',
          title: '普通会话',
          projectName: 'demo',
          projectId: 'p1',
          status: 'idle',
          updatedAt: 100,
        },
        {
          id: 's-run',
          title: '正在跑构建',
          projectName: 'enso-code',
          projectId: 'p2',
          status: 'running',
          updatedAt: 200,
        },
        {
          id: 's-pending',
          title: '等待审批',
          projectName: 'enso-code',
          projectId: 'p2',
          status: 'waiting',
          pendingApprovalCount: 2,
          unread: true,
          updatedAt: 150,
        },
      ],
    });

    expect(snap.runningCount).toBe(1);
    expect(snap.pendingCount).toBe(2);
    expect(snap.activeSessionId).toBe('s-pending');
    expect(snap.activeStatus).toBe('pending');
    expect(snap.sessions[0]?.id).toBe('s-pending');
    expect(snap.sessions[1]?.id).toBe('s-run');

    pushNativeWidgetState(snap);
    expect(updateSpy).toHaveBeenCalledWith(snap);

    const deskSnap = buildWidgetSnapshotFromDeskReads({
      deviceLabel: 'MacBook',
      connectionState: 'online',
      transport: 'relay',
      rttMs: 38,
      now: 1_700_000_000_000,
      conversationsJson: JSON.stringify([
        { id: 'c1', title: 'Desk 会话', projectName: 'proj', status: 'running', updatedAt: 500 },
      ]),
    });
    expect(deskSnap.runningCount).toBe(1);
    expect(deskSnap.activeSessionId).toBe('c1');
  });

  it('DeskWidgetTracker 解析真实 conversations:read 结构并合并 agent:event 实时运行与待审批状态', () => {
    const tracker = new DeskWidgetTracker();
    tracker.ingestSettingsJson(
      JSON.stringify({
        'enso-settings': {
          state: { projects: [{ id: 'p-enso', name: 'enso-code', path: '/work/enso-code' }] },
        },
      })
    );
    tracker.ingestConversationsJson(
      JSON.stringify({
        seq: 12,
        value: {
          state: {
            conversations: {
              's-1': {
                id: 's-1',
                title: '优化 QUIC 与灵动岛',
                projectId: 'p-enso',
                status: 'idle',
                updatedAt: 1000,
              },
              's-2': {
                id: 's-2',
                title: '后台构建任务',
                projectId: 'p-enso',
                status: 'idle',
                updatedAt: 900,
              },
              's-child': {
                id: 's-child',
                title: '子代理',
                projectId: 'p-enso',
                parentId: 's-1',
                updatedAt: 1100,
              },
            },
          },
        },
      })
    );

    expect(
      tracker.applyAgentEventPayload(
        JSON.stringify([
          {
            type: 'snapshot',
            sessions: [
              {
                identity: { sessionId: 's-1' },
                status: 'running',
                pendingApprovals: [{ requestId: 'a1', toolName: 'bash' }],
                pendingAsks: [],
              },
              {
                identity: { sessionId: 's-2' },
                status: 'running',
                pendingApprovals: [],
                pendingAsks: [],
              },
              {
                identity: { sessionId: 's-child', parentSessionId: 's-1' },
                status: 'running',
                pendingApprovals: [],
                pendingAsks: [],
              },
            ],
          },
        ]),
        2000
      )
    ).toBe(true);

    const liveSnap = tracker.buildSnapshot({
      deviceLabel: '电脑 1',
      connectionState: 'online',
      transport: 'direct',
      rttMs: 12.6,
      now: 2500,
    });
    expect(liveSnap.rttMs).toBe(13);
    expect(liveSnap.runningCount).toBe(2);
    expect(liveSnap.pendingCount).toBe(1);
    expect(liveSnap.activeSessionId).toBe('s-1');
    expect(liveSnap.activeTitle).toBe('优化 QUIC 与灵动岛');
    expect(liveSnap.activeProject).toBe('enso-code');
    expect(liveSnap.activeStatus).toBe('pending');
    expect(liveSnap.activeDetail).toBe('等待审批 bash');
    expect(liveSnap.sessions.map((s) => s.id)).toEqual(['s-1', 's-2']);

    tracker.applyAgentEventPayload(
      JSON.stringify([
        { type: 'approval-resolved', identity: { sessionId: 's-1' }, requestId: 'a1' },
      ]),
      3000
    );
    tracker.applyAgentEventPayload(
      JSON.stringify([{ type: 'turn-completed', identity: { sessionId: 's-1' } }]),
      3100
    );
    tracker.applyAgentEventPayload(
      JSON.stringify([{ type: 'status', identity: { sessionId: 's-2' }, status: 'idle' }]),
      3200
    );
    const doneSnap = tracker.buildSnapshot({
      deviceLabel: '电脑 1',
      connectionState: 'online',
      transport: 'direct',
      rttMs: 12,
      now: 3300,
    });
    expect(doneSnap.runningCount).toBe(0);
    expect(doneSnap.pendingCount).toBe(0);
    expect(doneSnap.activeStatus).toBe('idle');
  });
});

describe('nativeBridge 画中画', () => {
  const setBridge = (bridge: Record<string, unknown> | undefined) => {
    (globalThis as Record<string, unknown>).window = globalThis.window ?? {};
    const win = window as unknown as Record<string, unknown>;
    if (bridge) win.__ensoNative = bridge;
    else delete win.__ensoNative;
  };

  afterEach(() => setBridge(undefined));

  const snapshot: NativePipSnapshot = {
    sessionId: 's1',
    title: '会话',
    projectName: 'proj',
    status: 'running',
    pendingHint: null,
    runningCount: 1,
    pendingCount: 0,
    connectionState: 'online',
    messages: [],
    updatedAt: 1,
  };

  it('只有原生声明 pip 且带 startPip 才算支持；不支持时调用全部静默', () => {
    setBridge(undefined);
    expect(hasNativePip()).toBe(false);
    expect(() => {
      startNativePip();
      stopNativePip();
      setNativePipAuto(true);
      pushNativePipState(snapshot);
    }).not.toThrow();
    expect(subscribeNativePipState(() => {})).toBeTypeOf('function');

    setBridge({ platform: 'ios', pip: true });
    expect(hasNativePip()).toBe(false);
    setBridge({ platform: 'ios', pip: false, startPip: () => {} });
    expect(hasNativePip()).toBe(false);
    setBridge({ platform: 'ios', pip: true, startPip: () => {} });
    expect(hasNativePip()).toBe(true);
  });

  it('非原生壳（浏览器 / 主屏 PWA / 桌面）与未声明 pip 的壳没有画中画；iOS 与声明 pip:true 的 Android 原生壳均支持', () => {
    const makeBridge = (platform: string, pip = true) => ({
      platform,
      pip,
      startPip: vi.fn(),
      stopPip: vi.fn(),
      setPipAuto: vi.fn(),
      setPipAspect: vi.fn(),
      updatePipState: vi.fn(),
      onPipState: vi.fn(),
    });
    const exercise = () => {
      startNativePip();
      stopNativePip();
      setNativePipAuto(true);
      setNativePipAspect('square');
      pushNativePipState(snapshot);
      const listener = vi.fn();
      subscribeNativePipState(listener)();
      return listener;
    };

    setBridge(undefined);
    expect(hasNativePip()).toBe(false);
    expect(exercise()).not.toHaveBeenCalled();

    for (const bridge of [
      makeBridge('web', true),
      makeBridge('', true),
      makeBridge('android', false),
    ]) {
      setBridge(bridge);
      expect(hasNativePip()).toBe(false);
      expect(exercise()).not.toHaveBeenCalled();
      for (const fn of Object.values(bridge)) {
        if (typeof fn === 'function') expect(fn).not.toHaveBeenCalled();
      }
    }

    for (const platform of ['ios', 'android'] as const) {
      const native = makeBridge(platform, true);
      setBridge(native);
      expect(hasNativePip()).toBe(true);
      exercise();
      expect(native.startPip).toHaveBeenCalledTimes(1);
      expect(native.setPipAspect).toHaveBeenCalledWith('square');
      expect(native.updatePipState).toHaveBeenCalledWith(snapshot);
      expect(native.onPipState).toHaveBeenCalledTimes(1);
    }
  });

  it('start / stop / setAuto / push 原样转给原生，原生抛错不外泄', () => {
    const startPip = vi.fn();
    const stopPip = vi.fn();
    const setPipAuto = vi.fn();
    const updatePipState = vi.fn(() => {
      throw new Error('native gone');
    });
    setBridge({ platform: 'ios', pip: true, startPip, stopPip, setPipAuto, updatePipState });
    startNativePip();
    stopNativePip();
    setNativePipAuto(false);
    expect(() => pushNativePipState(snapshot)).not.toThrow();
    expect(startPip).toHaveBeenCalledTimes(1);
    expect(stopPip).toHaveBeenCalledTimes(1);
    expect(setPipAuto).toHaveBeenCalledWith(false);
    expect(updatePipState).toHaveBeenCalledWith(snapshot);
  });

  it('subscribeNativePipState：只向原生挂一次回调，多订阅者都收到，晚到的先回放最近状态', () => {
    const native: { cb?: (state: unknown) => void } = {};
    const onPipState = vi.fn((cb: (state: unknown) => void) => {
      native.cb = cb;
    });
    setBridge({ platform: 'ios', pip: true, startPip: () => {}, onPipState });

    const a: NativePipStatus[] = [];
    const b: NativePipStatus[] = [];
    const offA = subscribeNativePipState((s) => a.push(s));
    subscribeNativePipState((s) => b.push(s));
    expect(onPipState).toHaveBeenCalledTimes(1);
    expect(a).toEqual([]);

    native.cb?.({ supported: true, active: true, auto: false });
    expect(a).toEqual([
      { supported: true, active: true, auto: false, aspect: 'portrait', error: null },
    ]);
    expect(b).toHaveLength(1);

    const late: NativePipStatus[] = [];
    subscribeNativePipState((s) => late.push(s));
    expect(late).toEqual([
      { supported: true, active: true, auto: false, aspect: 'portrait', error: null },
    ]);
    expect(onPipState).toHaveBeenCalledTimes(1);

    offA();
    native.cb?.({
      supported: true,
      active: false,
      auto: true,
      aspect: 'square',
      error: 'interrupted',
    });
    expect(a).toHaveLength(1);
    expect(b.at(-1)).toEqual({
      supported: true,
      active: false,
      auto: true,
      aspect: 'square',
      error: 'interrupted',
    });
    expect(late).toHaveLength(2);

    native.cb?.('garbage');
    expect(late).toHaveLength(2);
  });

  it('systemActions 桥接在非原生环境安全降级，在原生壳中支持缓冲投递与 ack', () => {
    expect(hasNativeSystemActions()).toBe(false);
    expect(() => ackNativeSystemAction('x', true)).not.toThrow();

    let nativeCb: ((action: unknown) => void) | undefined;
    const onSystemAction = vi.fn((cb: (action: unknown) => void) => {
      nativeCb = cb;
    });
    const ackSystemAction = vi.fn();
    setBridge({ platform: 'ios', systemActions: true, onSystemAction, ackSystemAction });
    expect(hasNativeSystemActions()).toBe(true);

    const received: unknown[] = [];
    const off = subscribeNativeSystemActions((item) => received.push(item));
    off();
    // 退订后到达的动作会被缓冲，下一次订阅立刻回放
    nativeCb?.({ id: 'a1', type: 'app-intent', intent: 'new-chat' });
    expect(received).toEqual([]);

    const off2 = subscribeNativeSystemActions((item) => received.push(item));
    expect(received).toEqual([{ id: 'a1', type: 'app-intent', intent: 'new-chat' }]);
    ackNativeSystemAction('a1', true);
    expect(ackSystemAction).toHaveBeenCalledWith('a1', true, undefined);
    off2();
  });

  it('Android M1+M2+M3 契约（平台识别 / chrome / keepAlive / localNotify / remoteScreen / appUpdate）完整桥接且浏览器透明降级', async () => {
    setBridge(undefined);
    expect(isNativeApp()).toBe(false);
    expect(isNativeIosApp()).toBe(false);
    expect(isNativeAndroidApp()).toBe(false);
    expect(hasNativeQrScan()).toBe(false);
    expect(hasNativeChrome()).toBe(false);
    expect(hasNativeKeepAlive()).toBe(false);
    expect(hasNativeLocalNotify()).toBe(false);
    expect(hasNativeRemoteScreen()).toBe(false);
    expect(hasNativeAppUpdate()).toBe(false);
    expect(await getNativeKeepAliveStatus()).toBeNull();
    expect(await getNativeAppVersion()).toBeNull();
    expect(await checkNativeAppUpdate()).toBeNull();
    expect(await downloadAndInstallNativeUpdate()).toEqual({ ok: false, error: 'unsupported' });

    let progressCb: ((s: NativeAppUpdateProgress) => void) | undefined;
    const androidBridge = {
      platform: 'android' as const,
      scanQr: vi.fn(async () => 'enso://pair?relay=https://r&pk=1'),
      chrome: true,
      setSystemBarStyle: vi.fn(),
      keepAlive: true,
      setKeepAlive: vi.fn(),
      getKeepAliveStatus: vi.fn(async () => ({
        enabled: true,
        running: true,
        ignoringBatteryOptimizations: false,
      })),
      requestIgnoreBatteryOptimizations: vi.fn(),
      localNotify: true,
      postLocalNotification: vi.fn(),
      clearLocalNotifications: vi.fn(),
      remoteScreen: true,
      appUpdate: true,
      getAppVersion: vi.fn(async () => ({
        versionName: '0.3.15',
        versionCode: 315,
        channel: 'beta' as const,
      })),
      setUpdateChannel: vi.fn(),
      checkAppUpdate: vi.fn(async () => ({
        available: true,
        versionName: '0.3.16',
        versionCode: 316,
        sizeBytes: 12_500_000,
        releaseNotes: 'Android M1+M2+M3',
      })),
      downloadAndInstallUpdate: vi.fn(async () => ({ ok: true })),
      onAppUpdateProgress: vi.fn((cb: (s: NativeAppUpdateProgress) => void) => {
        progressCb = cb;
      }),
    };
    setBridge(androidBridge);

    expect(isNativeApp()).toBe(true);
    expect(isNativeAndroidApp()).toBe(true);
    expect(isNativeIosApp()).toBe(false);
    expect(hasNativeQrScan()).toBe(true);
    expect(hasNativeChrome()).toBe(true);
    expect(hasNativeKeepAlive()).toBe(true);
    expect(hasNativeLocalNotify()).toBe(true);
    expect(hasNativeRemoteScreen()).toBe(true);
    expect(hasNativeAppUpdate()).toBe(true);

    // Chrome dedupes identical payloads on the same bridge
    setNativeSystemBarStyle({ topColor: 'rgb(0, 0, 0)', lightStatusBar: false, immersive: true });
    setNativeSystemBarStyle({ topColor: 'rgb(0, 0, 0)', lightStatusBar: false, immersive: true });
    expect(androidBridge.setSystemBarStyle).toHaveBeenCalledTimes(1);
    setNativeSystemBarStyle({
      topColor: 'rgb(255, 255, 255)',
      lightStatusBar: true,
      immersive: true,
    });
    expect(androidBridge.setSystemBarStyle).toHaveBeenCalledTimes(2);

    // Keep-alive
    setNativeKeepAlive(true);
    expect(androidBridge.setKeepAlive).toHaveBeenCalledWith(true);
    expect(await getNativeKeepAliveStatus()).toEqual({
      enabled: true,
      running: true,
      ignoringBatteryOptimizations: false,
    });
    requestNativeIgnoreBatteryOptimizations();
    expect(androidBridge.requestIgnoreBatteryOptimizations).toHaveBeenCalledTimes(1);

    // Local notify
    postNativeLocalNotification({
      id: 'approval:1',
      sessionId: 's1',
      kind: 'approval',
      title: '等待审批',
      body: 'bash',
      actionId: '1',
    });
    expect(androidBridge.postLocalNotification).toHaveBeenCalledTimes(1);
    clearNativeLocalNotifications('s1');
    expect(androidBridge.clearLocalNotifications).toHaveBeenCalledWith('s1');

    // App update + progress fan-out
    expect(await getNativeAppVersion()).toEqual({
      versionName: '0.3.15',
      versionCode: 315,
      channel: 'beta',
    });
    setNativeUpdateChannel('stable');
    expect(androidBridge.setUpdateChannel).toHaveBeenCalledWith('stable');
    expect(await checkNativeAppUpdate()).toMatchObject({
      available: true,
      versionName: '0.3.16',
      versionCode: 316,
    });
    expect(await downloadAndInstallNativeUpdate({ mirrorPrefix: 'https://ghproxy/' })).toEqual({
      ok: true,
    });

    const states: NativeAppUpdateProgress[] = [];
    const off = subscribeNativeAppUpdateProgress((s) => states.push(s));
    progressCb?.({ phase: 'downloading', progress: 0.42, message: '下载中' });
    expect(states).toEqual([{ phase: 'downloading', progress: 0.42, message: '下载中' }]);
    const late: NativeAppUpdateProgress[] = [];
    const offLate = subscribeNativeAppUpdateProgress((s) => late.push(s));
    expect(late).toEqual([{ phase: 'downloading', progress: 0.42, message: '下载中' }]);
    off();
    offLate();
  });
});
