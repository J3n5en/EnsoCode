import type { RemoteScreenEvent, RemoteScreenFrame } from '@shared/computer/remoteScreen';
import { describe, expect, it, vi } from 'vitest';
import type { DesktopBackend } from './backend';
import { LeaseTable } from './leaseTable';
import type {
  CaptureDriver,
  CaptureDriverCallbacks,
  CaptureStartParams,
} from './remoteScreenCapture';
import {
  RemoteScreenController,
  type RemoteScreenControllerDeps,
  type RemoteScreenSink,
} from './remoteScreenController';

function makeFakeBackend() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const backend: DesktopBackend = {
    capabilities: vi.fn(async () => ({
      platform: 'darwin',
      capture: true,
      input: true,
      ax: true,
      backgroundInput: true,
      clipboard: true,
      capturePermission: 'granted' as const,
      inputPermission: 'granted' as const,
      axPermission: 'granted' as const,
    })),
    displays: vi.fn(async () => [
      { id: '1', x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 2 },
      { id: '2', x: -1280, y: 0, width: 1280, height: 720, scaleFactor: 1 },
    ]),
    windows: vi.fn(async () => [
      {
        id: '101',
        app: 'Code',
        title: 'EnsoCode',
        pid: 42,
        x: 100,
        y: 200,
        width: 1000,
        height: 600,
        focused: true,
      },
      { id: '102', app: 'Tiny', title: 'Hidden', pid: 43, x: 0, y: 0, width: 10, height: 10 },
    ]),
    capture: vi.fn(),
    click: vi.fn(async (...args) => {
      calls.push({ method: 'click', args });
    }),
    move: vi.fn(async (...args) => {
      calls.push({ method: 'move', args });
    }),
    drag: vi.fn(async (...args) => {
      calls.push({ method: 'drag', args });
    }),
    scroll: vi.fn(async (...args) => {
      calls.push({ method: 'scroll', args });
    }),
    typeText: vi.fn(async (...args) => {
      calls.push({ method: 'typeText', args });
    }),
    keyChord: vi.fn(async (...args) => {
      calls.push({ method: 'keyChord', args });
    }),
    raise: vi.fn(async () => undefined),
    launchApp: vi.fn(async () => undefined),
    axSnapshot: vi.fn(async () => []),
    axQuery: vi.fn(async () => []),
    axElementAt: vi.fn(async () => null),
    axFocused: vi.fn(async () => null),
    axNode: vi.fn(),
    axAttributes: vi.fn(async () => []),
    axChildren: vi.fn(async () => []),
    axParent: vi.fn(async () => null),
    axPerform: vi.fn(async () => undefined),
    axSetValue: vi.fn(async () => undefined),
    axFocus: vi.fn(async () => undefined),
    axClick: vi.fn(async () => undefined),
    clipboardRead: vi.fn(async () => ''),
    clipboardWrite: vi.fn(async () => undefined),
  };
  return { backend, calls };
}

function makeHarness(overrides: Partial<RemoteScreenControllerDeps> = {}) {
  let enabled = true;
  let permissionGranted = true;
  let bannerDisconnect: (() => void) | null = null;
  let bannerVisible = false;
  const leases = new LeaseTable({ waitMs: 50 });
  const { backend, calls } = makeFakeBackend();

  let driverCallbacks: CaptureDriverCallbacks | null = null;
  const driver: CaptureDriver = {
    start: vi.fn(async (_params: CaptureStartParams) => undefined),
    switchSource: vi.fn(async () => undefined),
    ack: vi.fn(),
    requestWebRtcOffer: vi.fn(async () => undefined),
    setWebRtcAnswer: vi.fn(async () => undefined),
    addWebRtcIce: vi.fn(async () => undefined),
    downgradeWebRtc: vi.fn(),
    stop: vi.fn(),
    dispose: vi.fn(),
  };

  const controller = new RemoteScreenController({
    isEnabled: () => enabled,
    getBackend: () => backend,
    acquireForegroundLease: (owner, signal, label) =>
      leases.acquire(owner, ['fg'], signal, { fg: label }),
    releaseForegroundLease: (owner) => leases.releaseOwner(owner),
    checkCapturePermission: async () => permissionGranted,
    primaryDisplayId: () => '1',
    resolveMediaSourceId: async (source) =>
      source.kind === 'display'
        ? `screen:${source.id.replace('display:', '')}:0`
        : `window:${source.id.replace('window:', '')}:0`,
    createCaptureDriver: (cb) => {
      driverCallbacks = cb;
      return driver;
    },
    banner: {
      show(onDisconnect) {
        bannerVisible = true;
        bannerDisconnect = onDisconnect;
      },
      hide() {
        bannerVisible = false;
        bannerDisconnect = null;
      },
      dispose() {
        bannerVisible = false;
        bannerDisconnect = null;
      },
    },
    idleTimeoutMs: 0,
    ...overrides,
  });

  const frames: RemoteScreenFrame[] = [];
  const events: RemoteScreenEvent[] = [];
  const sink: RemoteScreenSink = {
    sendFrame: (frame) => frames.push(frame),
    sendEvent: (event) => events.push(event),
  };

  return {
    controller,
    backend,
    calls,
    driver,
    leases,
    sink,
    frames,
    events,
    setEnabled: (v: boolean) => {
      enabled = v;
    },
    setPermissionGranted: (v: boolean) => {
      permissionGranted = v;
    },
    getBannerVisible: () => bannerVisible,
    clickBannerDisconnect: () => bannerDisconnect?.(),
    getDriverCallbacks: () => driverCallbacks,
  };
}

const DEFAULT_START = {
  sourceId: 'primary',
  maxWidth: 1280,
  maxHeight: 800,
  fps: 8,
  quality: 68,
  preferWebRtc: true,
};

describe('RemoteScreenController', () => {
  it('lists displays and non-trivial windows with primary marked', async () => {
    const h = makeHarness();
    const list = await h.controller.listSources();
    expect(list.enabled).toBe(true);
    expect(list.permissionGranted).toBe(true);
    expect(list.inputEnabled).toBe(true);
    expect(list.displays).toHaveLength(2);
    expect(list.displays[0]).toMatchObject({
      id: 'display:1',
      primary: true,
      width: 1920,
      height: 1080,
    });
    expect(list.displays[1]).toMatchObject({ id: 'display:2', primary: false, x: -1280 });
    expect(list.windows).toHaveLength(1);
    expect(list.windows[0]).toMatchObject({ id: 'window:101', app: 'Code', focused: true });
  });

  it('rejects start when remoteScreenEnabled is false or permission is denied', async () => {
    const h = makeHarness();
    h.setEnabled(false);
    const disabledRes = await h.controller.start(1, DEFAULT_START, h.sink);
    expect(disabledRes).toMatchObject({ ok: false, code: 'disabled' });
    expect(h.getBannerVisible()).toBe(false);

    h.setEnabled(true);
    h.setPermissionGranted(false);
    vi.mocked(h.backend.capabilities).mockResolvedValueOnce({
      platform: 'darwin',
      capture: false,
      input: true,
      ax: true,
      backgroundInput: true,
      clipboard: true,
      capturePermission: 'denied',
      inputPermission: 'granted',
      axPermission: 'granted',
    });
    const deniedRes = await h.controller.start(1, DEFAULT_START, h.sink);
    expect(deniedRes).toMatchObject({ ok: false, code: 'permission-denied' });
  });

  it('acquires foreground lease, shows banner, and releases both on host disconnect or disable', async () => {
    const h = makeHarness();
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    expect(h.leases.holder('fg')).toBe(`remote-screen:${started.sessionId}`);
    expect(h.getBannerVisible()).toBe(true);
    expect(h.events[0]).toMatchObject({ kind: 'started', sourceId: 'display:1', mode: 'jpeg' });

    // Host clicks Disconnect on the desktop banner
    h.clickBannerDisconnect();
    expect(h.leases.holder('fg')).toBeUndefined();
    expect(h.getBannerVisible()).toBe(false);
    expect(h.driver.stop).toHaveBeenCalledTimes(1);
    expect(h.events.at(-1)).toEqual({
      kind: 'stopped',
      sessionId: started.sessionId,
      reason: 'host-disconnected',
    });

    // Re-start then toggle setting off
    const second = await h.controller.start(1, DEFAULT_START, h.sink);
    expect(second.ok).toBe(true);
    h.setEnabled(false);
    h.controller.onEnabledChanged(false);
    expect(h.leases.holder('fg')).toBeUndefined();
    expect(h.getBannerVisible()).toBe(false);
    expect(h.events.at(-1)).toMatchObject({ kind: 'stopped', reason: 'disabled' });
  });

  it('rejects start with busy when foreground lease is held by computer-use agent', async () => {
    const h = makeHarness();
    const agentAbort = new AbortController();
    await h.leases.acquire('agent-session#1', ['fg'], agentAbort.signal);

    const res = await h.controller.start(1, DEFAULT_START, h.sink);
    expect(res).toMatchObject({ ok: false, code: 'busy' });
    expect(h.getBannerVisible()).toBe(false);

    h.leases.releaseOwner('agent-session#1');
    const okRes = await h.controller.start(1, DEFAULT_START, h.sink);
    expect(okRes.ok).toBe(true);
  });

  it('maps normalized pointer, drag, scroll, text, and key inputs into screen coordinates', async () => {
    const h = makeHarness();
    const started = await h.controller.start(
      7,
      { ...DEFAULT_START, sourceId: 'window:101' },
      h.sink
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    // Window 101 rect is x:100, y:200, width:1000, height:600
    await h.controller.input(7, started.sessionId, { kind: 'move', fx: 0.5, fy: 0.5 });
    await h.controller.input(7, started.sessionId, {
      kind: 'tap',
      fx: 0,
      fy: 1,
      modifiers: ['cmd'],
    });
    await h.controller.input(7, started.sessionId, { kind: 'doubleTap', fx: 1, fy: 0 });
    await h.controller.input(7, started.sessionId, { kind: 'rightClick', fx: 0.5, fy: 0.5 });
    await h.controller.input(7, started.sessionId, {
      kind: 'drag',
      fromFx: 0,
      fromFy: 0,
      toFx: 1,
      toFy: 1,
    });
    await h.controller.input(7, started.sessionId, {
      kind: 'scroll',
      fx: 0.5,
      fy: 0.5,
      dx: 0,
      dy: -120,
    });
    await h.controller.input(7, started.sessionId, { kind: 'text', text: 'hello' });
    await h.controller.input(7, started.sessionId, {
      kind: 'key',
      key: 'c',
      modifiers: ['cmd', 'shift'],
    });

    expect(h.calls).toEqual([
      { method: 'move', args: ['101', 600, 500, { delivery: 'foreground' }] },
      {
        method: 'click',
        args: [
          '101',
          100,
          799,
          { delivery: 'foreground', button: 'left', count: 1, modifiers: ['cmd'] },
        ],
      },
      {
        method: 'click',
        args: [
          '101',
          1099,
          200,
          { delivery: 'foreground', button: 'left', count: 2, modifiers: undefined },
        ],
      },
      {
        method: 'click',
        args: [
          '101',
          600,
          500,
          { delivery: 'foreground', button: 'right', count: 1, modifiers: undefined },
        ],
      },
      {
        method: 'drag',
        args: [
          '101',
          [
            { x: 100, y: 200 },
            { x: 1099, y: 799 },
          ],
          { delivery: 'foreground' },
        ],
      },
      { method: 'scroll', args: ['101', 600, 500, 0, -120, { delivery: 'foreground' }] },
      { method: 'typeText', args: ['101', 'hello', { delivery: 'foreground' }] },
      { method: 'keyChord', args: ['101', ['cmd', 'shift', 'c'], { delivery: 'foreground' }] },
    ]);
  });

  it('switches source live, forwards JPEG frames + acks, and relays WebRTC signaling + downgrade', async () => {
    const h = makeHarness();
    const started = await h.controller.start(3, DEFAULT_START, h.sink);
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const cb = h.getDriverCallbacks();
    expect(cb).not.toBeNull();

    // Frame forwarding + ack
    cb?.onFrame({
      sessionId: started.sessionId,
      seq: 1,
      data: 'AA==',
      width: 1280,
      height: 720,
      ts: 1234,
    });
    expect(h.frames).toEqual([
      {
        sessionId: started.sessionId,
        seq: 1,
        sourceId: 'display:1',
        mimeType: 'image/jpeg',
        data: 'AA==',
        width: 1280,
        height: 720,
        ts: 1234,
      },
    ]);
    h.controller.ack(3, started.sessionId, 1);
    expect(h.driver.ack).toHaveBeenCalledWith(started.sessionId, 1);

    // WebRTC signaling
    await h.controller.signal(3, { kind: 'request-offer', sessionId: started.sessionId });
    expect(h.driver.requestWebRtcOffer).toHaveBeenCalledWith(started.sessionId, undefined);
    cb?.onSignal({ kind: 'webrtc-offer', sessionId: started.sessionId, sdp: 'v=0-offer' });
    await h.controller.signal(3, { kind: 'answer', sessionId: started.sessionId, sdp: 'v=0-ans' });
    expect(h.driver.setWebRtcAnswer).toHaveBeenCalledWith(started.sessionId, 'v=0-ans');
    await h.controller.signal(3, {
      kind: 'ice',
      sessionId: started.sessionId,
      candidate: 'cand:1',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });
    expect(h.driver.addWebRtcIce).toHaveBeenCalledWith(started.sessionId, 'cand:1', '0', 0);
    cb?.onSignal({ kind: 'webrtc-downgrade', sessionId: started.sessionId, reason: 'ice-failed' });
    expect(h.events.at(-1)).toEqual({
      kind: 'webrtc-downgrade',
      sessionId: started.sessionId,
      reason: 'ice-failed',
    });

    // Source switch to display 2 (negative origin)
    const switched = await h.controller.switchSource(3, started.sessionId, 'display:2');
    expect(switched).toEqual({ ok: true, sourceId: 'display:2', width: 1280, height: 720 });
    await h.controller.input(3, started.sessionId, { kind: 'move', fx: 0, fy: 0 });
    expect(h.calls.at(-1)).toEqual({
      method: 'move',
      args: ['desktop', -1280, 0, { delivery: 'foreground' }],
    });

    // Viewer disconnect cleans up
    h.controller.disconnectViewer(3);
    expect(h.controller.getActiveSessionId()).toBeNull();
    expect(h.leases.holder('fg')).toBeUndefined();
  });
});
