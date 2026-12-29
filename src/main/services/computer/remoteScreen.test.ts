import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  REMOTE_SCREEN_LIMITS,
  REMOTE_SCREEN_RELAY_LIMIT,
  type RemoteScreenCursorShape,
  type RemoteScreenEvent,
  type RemoteScreenFrame,
  type RemoteScreenInputCommand,
  type RemoteScreenLockInputCommand,
  type SourceRect,
} from '@shared/computer/remoteScreen';
import type { ComputerCapabilities } from '@shared/computer/types';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopBackend, TargetApp } from './backend';
import { LeaseTable } from './leaseTable';
import type {
  CaptureDriver,
  CaptureDriverCallbacks,
  CaptureStartParams,
} from './remoteScreenCapture';
import {
  computeNativeCropRect,
  RemoteScreenController,
  type RemoteScreenControllerDeps,
  type RemoteScreenSink,
} from './remoteScreenController';
import {
  createWindowFitManager,
  WindowBoundsError,
  type WindowFitLedger,
} from './remoteScreenWindowFit';
import type { VirtualDisplayManager } from './virtualDisplayManager';
import { virtualDisplayQuitDrainStep } from './virtualDisplayQuitDrain';
import type { LockKeyResult } from './winLock/client';

// 关窗等操作会跑 osascript；测试绝不能真的去动本机窗口
const execFile = vi.hoisted(() =>
  vi.fn(
    (
      _file: string,
      _args: string[],
      _options: unknown,
      done: (error: Error | null, stdout: string, stderr: string) => void
    ) => done(null, '', '')
  )
);
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile,
}));

const ledgerDir = mkdtempSync(path.join(os.tmpdir(), 'remote-screen-test-'));
beforeEach(() => {
  execFile.mockClear();
  rmSync(path.join(ledgerDir, 'ledger.json'), { force: true });
});
afterAll(() => rmSync(ledgerDir, { recursive: true, force: true }));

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
    dragStep: vi.fn(async (...args) => {
      calls.push({ method: 'dragStep', args });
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
    placeWindow: vi.fn(async (_id, bounds) => ({ ok: true as const, bounds })),
    raise: vi.fn(async () => undefined),
    appForDesktopInput: vi.fn(async () => ({
      pid: 42,
      name: 'Code',
      bundleId: 'com.microsoft.VSCode',
      path: '/Applications/Visual Studio Code.app',
    })),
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
  const bannerIgnoreCalls: boolean[] = [];
  const leases = new LeaseTable({ waitMs: 50 });
  const { backend, calls } = makeFakeBackend();

  let driverCallbacks: CaptureDriverCallbacks | null = null;
  const driver: CaptureDriver = {
    start: vi.fn(async (_params: CaptureStartParams) => undefined),
    switchSource: vi.fn(async () => undefined),
    updateOptions: vi.fn(async () => undefined),
    ack: vi.fn(),
    nudge: vi.fn(async () => undefined),
    requestWebRtcOffer: vi.fn(async () => undefined),
    setWebRtcAnswer: vi.fn(async () => undefined),
    addWebRtcIce: vi.fn(async () => undefined),
    confirmWebRtcVideo: vi.fn(),
    downgradeWebRtc: vi.fn(),
    cancelStart: vi.fn(),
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
      async show(onDisconnect) {
        bannerVisible = true;
        bannerDisconnect = onDisconnect;
      },
      hide() {
        bannerVisible = false;
        bannerDisconnect = null;
      },
      setIgnoreMouseEvents(ignore: boolean) {
        bannerIgnoreCalls.push(ignore);
      },
      dispose() {
        bannerVisible = false;
        bannerDisconnect = null;
      },
      bounds: () => null,
    },
    idleTimeoutMs: 0,
    windowFitLedgerPath: () => path.join(ledgerDir, 'ledger.json'),
    displayWorkArea: () => null,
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
    bannerIgnoreCalls,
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

  it('passes the relay limit to the capture, and drops it when the phone stops sending it', async () => {
    const h = makeHarness();
    const relayLimit = REMOTE_SCREEN_RELAY_LIMIT;
    const started = await h.controller.start(1, { ...DEFAULT_START, relayLimit }, h.sink);
    if (!started.ok) throw new Error(started.error);
    expect(h.driver.start).toHaveBeenCalledWith(expect.objectContaining({ relayLimit }));
    const opts = { maxWidth: 1920, maxHeight: 1200, fps: 30, quality: 82 };
    await h.controller.updateOptions(1, started.sessionId, { ...opts, relayLimit });
    expect(h.driver.updateOptions).toHaveBeenLastCalledWith({ ...opts, relayLimit });
    await h.controller.updateOptions(1, started.sessionId, opts);
    expect(h.driver.updateOptions).toHaveBeenLastCalledWith(opts);
  });

  it('ends a session five minutes after its last confirmation, even one that repeats', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ idleTimeoutMs: 300_000 });
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    for (let n = 0; n < 20; n++) {
      await vi.advanceTimersByTimeAsync(30_000);
      h.controller.ack(1, started.sessionId, 1);
    }
    expect(h.driver.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.events.at(-1)).toMatchObject({ kind: 'stopped', reason: 'idle' });
    vi.useRealTimers();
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
      { method: 'typeText', args: ['101', 'hello', { delivery: 'foreground', verify: false }] },
      {
        method: 'keyChord',
        args: ['101', ['cmd', 'shift', 'c'], { delivery: 'foreground', keepInputMethod: true }],
      },
    ]);
  });

  it('hands typed characters to the computer input method in order, and pasted text around it', async () => {
    const h = makeHarness();
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    const sent = (
      [
        { kind: 'text', text: 'n', typed: true },
        { kind: 'text', text: '!', typed: true },
        { kind: 'text', text: ' ', typed: true },
        // 电脑键盘：按键帽算出字符，布局不同也不会打错
        { kind: 'key', key: 'i' },
        { kind: 'key', key: 'n', modifiers: ['shift'] },
        { kind: 'key', key: '1', modifiers: ['shift'] },
        { kind: 'key', key: 'space' },
        { kind: 'key', key: 'space', modifiers: ['shift'] },
        { kind: 'key', key: 'Backspace' },
        { kind: 'text', text: 'the' },
        { kind: 'text', text: '你好' },
      ] satisfies RemoteScreenInputCommand[]
    ).map((command) => h.controller.input(1, started.sessionId, command));
    expect((await Promise.all(sent)).every((result) => result.ok)).toBe(true);
    const text = { delivery: 'foreground', verify: false };
    const typed = { ...text, keepInputMethod: true };
    const key = { delivery: 'foreground', keepInputMethod: true };
    expect(h.calls.map(({ method, args }) => [method, args[1], args[2]])).toEqual([
      ['typeText', 'n', typed],
      ['typeText', '!', typed],
      ['typeText', ' ', typed],
      ['typeText', 'i', typed],
      ['typeText', 'N', typed],
      ['typeText', '!', typed],
      ['typeText', ' ', typed],
      ['keyChord', ['shift', 'space'], key],
      ['keyChord', ['Backspace'], key],
      ['typeText', 'the', text],
      ['typeText', '你好', text],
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
    expect(h.driver.requestWebRtcOffer).toHaveBeenLastCalledWith(
      started.sessionId,
      undefined,
      false,
      1
    );
    await h.controller.signal(3, {
      kind: 'request-offer',
      sessionId: started.sessionId,
      lowLatency: true,
    });
    expect(h.driver.requestWebRtcOffer).toHaveBeenLastCalledWith(
      started.sessionId,
      undefined,
      true,
      2
    );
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
    await h.controller.signal(3, { kind: 'video-playing', sessionId: started.sessionId });
    expect(h.driver.confirmWebRtcVideo).toHaveBeenCalledWith(started.sessionId);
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

  it('does not deliver a tap when the app under the pointer is a password manager or credential store', async () => {
    const h = makeHarness();
    vi.mocked(h.backend.appForDesktopInput!).mockResolvedValue({
      pid: 90,
      name: 'Keychain Access',
      bundleId: 'com.apple.keychainaccess',
      path: '/System/Applications/Utilities/Keychain Access.app',
    });
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const res = await h.controller.input(1, started.sessionId, { kind: 'tap', fx: 0.5, fy: 0.5 });
    expect(res.ok).toBe(false);
    expect(h.calls.filter((call) => call.method === 'click')).toEqual([]);
  });

  it('delivers clicks and typing to macOS SecurityAgent authentication prompts', async () => {
    const h = makeHarness();
    const securityAgent: TargetApp = {
      pid: 93,
      name: 'SecurityAgent',
      bundleId: 'com.apple.SecurityAgent',
      path: '/System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent',
    };
    vi.mocked(h.backend.appForDesktopInput!).mockResolvedValue(securityAgent);
    h.backend.overlayApps = vi.fn(async () => [securityAgent]);
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(
      await h.controller.input(1, started.sessionId, { kind: 'tap', fx: 0.5, fy: 0.5 })
    ).toEqual({ ok: true });
    expect(await h.controller.input(1, started.sessionId, { kind: 'text', text: 'pass' })).toEqual({
      ok: true,
    });
    expect(h.calls.map((c) => c.method)).toEqual(['click', 'typeText']);
  });

  it('does not deliver a drag when either end is a sensitive app, or keys when the frontmost app is unknown', async () => {
    const h = makeHarness();
    vi.mocked(h.backend.appForDesktopInput!).mockImplementation(async (input) => {
      if (input?.point && input.point.x > 1000) {
        return {
          pid: 91,
          name: '1Password',
          bundleId: 'com.1password.1password',
          path: '/Applications/1Password.app',
        };
      }
      return {
        pid: 42,
        name: 'Code',
        bundleId: 'com.microsoft.VSCode',
        path: '/Applications/Visual Studio Code.app',
      };
    });
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const drag = await h.controller.input(1, started.sessionId, {
      kind: 'drag',
      fromFx: 0,
      fromFy: 0,
      toFx: 1,
      toFy: 1,
    });
    expect(drag.ok).toBe(false);
    expect(h.calls.filter((call) => call.method === 'drag')).toEqual([]);

    vi.mocked(h.backend.appForDesktopInput!).mockResolvedValue(null);
    const key = await h.controller.input(1, started.sessionId, { kind: 'key', key: 'a' });
    expect(key.ok).toBe(false);
    expect(h.calls.filter((call) => call.method === 'keyChord')).toEqual([]);
  });

  describe('while EnsoCode is the frontmost app', () => {
    const ENSO: TargetApp = {
      pid: process.pid,
      name: 'EnsoCode',
      bundleId: 'com.j3n5en.enso-code',
      path: '/Applications/EnsoCode.app',
    };
    const PROTECTED: TargetApp[] = [
      {
        pid: 91,
        name: '1Password',
        bundleId: 'com.1password.1password',
        path: '/Applications/1Password.app',
      },
      {
        pid: 92,
        name: '钥匙串访问',
        bundleId: 'com.apple.keychainaccess',
        path: '/System/Library/CoreServices/Applications/Keychain Access.app',
      },
      {
        pid: 93,
        name: 'Windows Security',
        bundleId: '',
        path: 'C:\\Windows\\System32\\CredentialUIBroker.exe',
      },
    ];
    const COMMANDS: Array<[string, RemoteScreenInputCommand]> = [
      ['click', { kind: 'tap', fx: 0.5, fy: 0.5 }],
      ['click', { kind: 'doubleTap', fx: 0.5, fy: 0.5 }],
      ['click', { kind: 'rightClick', fx: 0.5, fy: 0.5 }],
      ['drag', { kind: 'drag', fromFx: 0.4, fromFy: 0.5, toFx: 0.6, toFy: 0.5 }],
      ['scroll', { kind: 'scroll', fx: 0.5, fy: 0.5, dx: 0, dy: -40 }],
      ['typeText', { kind: 'text', text: 'hi' }],
      ['keyChord', { kind: 'key', key: 'enter' }],
    ];
    const ensoWindow = {
      id: '900',
      app: 'EnsoCode',
      title: 'EnsoCode',
      pid: process.pid,
      x: 0,
      y: 33,
      width: 1920,
      height: 1000,
      focused: true,
    };

    async function frontHarness() {
      const h = makeHarness();
      vi.mocked(h.backend.windows).mockResolvedValue([ensoWindow]);
      vi.mocked(h.backend.appForDesktopInput!).mockResolvedValue(ENSO);
      const started = await h.controller.start(1, DEFAULT_START, h.sink);
      if (!started.ok) throw new Error(started.error);
      return { ...h, sessionId: started.sessionId };
    }

    it.each(COMMANDS)('delivers %s for %o into its own window', async (method, command) => {
      const h = await frontHarness();
      expect(await h.controller.input(1, h.sessionId, command)).toEqual({ ok: true });
      expect(h.calls.map((call) => call.method)).toEqual([method]);
    });

    it('delivers a tap on the menu bar, where no ordinary window is', async () => {
      const h = await frontHarness();
      expect(await h.controller.input(1, h.sessionId, { kind: 'tap', fx: 0.5, fy: 0.01 })).toEqual({
        ok: true,
      });
      expect(h.calls.map((call) => call.method)).toEqual(['click']);
    });

    it('delivers input when the EnsoCode window itself is the shared source', async () => {
      const h = makeHarness();
      vi.mocked(h.backend.windows).mockResolvedValue([ensoWindow]);
      vi.mocked(h.backend.appForDesktopInput!).mockResolvedValue(ENSO);
      const started = await h.controller.start(
        1,
        { ...DEFAULT_START, sourceId: 'window:900' },
        h.sink
      );
      if (!started.ok) throw new Error(started.error);
      expect(
        await h.controller.input(1, started.sessionId, { kind: 'tap', fx: 0.5, fy: 0.5 })
      ).toEqual({ ok: true });
      expect(h.calls.map((call) => call.method)).toEqual(['click']);
    });

    describe.each(PROTECTED)('and $name is under the point', (owner) => {
      it.each(COMMANDS)('refuses %s for %o when it is an ordinary window', async (_m, command) => {
        const h = await frontHarness();
        vi.mocked(h.backend.windows).mockResolvedValue([
          { ...ensoWindow, id: '901', app: owner.name, title: '', pid: owner.pid },
          { ...ensoWindow, focused: false },
        ]);
        vi.mocked(h.backend.appForDesktopInput!).mockResolvedValue(owner);
        const res = await h.controller.input(1, h.sessionId, command);
        expect(res).toMatchObject({ ok: false, code: 'sensitive-target' });
        expect(h.calls).toEqual([]);
      });

      it('refuses a tap when it floats above the EnsoCode window at a high layer', async () => {
        const h = await frontHarness();
        h.backend.overlayApps = vi.fn(async (point) => (point ? [owner] : []));
        const res = await h.controller.input(1, h.sessionId, { kind: 'tap', fx: 0.5, fy: 0.5 });
        expect(res).toMatchObject({ ok: false, code: 'sensitive-target' });
        expect(h.calls).toEqual([]);
      });
    });

    it('refuses typing while a system password prompt is on screen, but not for a password manager menu item', async () => {
      const h = await frontHarness();
      const overlay = vi.fn(async (_point?: { x: number; y: number }) => [PROTECTED[2]]);
      h.backend.overlayApps = overlay;
      const command: RemoteScreenInputCommand = { kind: 'text', text: 'hi' };
      expect(await h.controller.input(1, h.sessionId, command)).toMatchObject({
        ok: false,
        code: 'sensitive-target',
      });
      expect(h.calls).toEqual([]);
      overlay.mockResolvedValue([PROTECTED[0]]);
      expect(await h.controller.input(1, h.sessionId, command)).toEqual({ ok: true });
    });
  });

  it('logs a rejected input once instead of on every scroll tick', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const h = makeHarness();
      const started = await h.controller.start(1, DEFAULT_START, h.sink);
      if (!started.ok) throw new Error(started.error);
      vi.mocked(h.backend.appForDesktopInput!).mockResolvedValue(null);
      const scroll: RemoteScreenInputCommand = { kind: 'scroll', fx: 0.5, fy: 0.5, dx: 0, dy: 9 };
      await h.controller.input(1, started.sessionId, scroll);
      await h.controller.input(1, started.sessionId, scroll);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0].join(' ')).toContain('scroll');
    } finally {
      warn.mockRestore();
    }
  });

  it('merges scrolls that pile up behind an earlier input into one injection', async () => {
    const h = makeHarness();
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    // 前一条输入卡住时，滚动是相对位移：排队只会让画面越来越落后手指
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      vi.mocked(h.backend.click).mockImplementationOnce(() => {
        resolve();
        return held;
      });
    });
    const tap = h.controller.input(1, started.sessionId, { kind: 'tap', fx: 0.5, fy: 0.5 });
    const first = h.controller.input(1, started.sessionId, {
      kind: 'scroll',
      fx: 0.4,
      fy: 0.5,
      dx: 0,
      dy: 10,
    });
    const second = h.controller.input(1, started.sessionId, {
      kind: 'scroll',
      fx: 0.75,
      fy: 0.5,
      dx: 0,
      dy: 15,
    });
    await entered;
    release();
    expect(await Promise.all([tap, first, second])).toEqual([
      { ok: true },
      { ok: true },
      { ok: true },
    ]);
    expect(h.calls.filter((call) => call.method === 'scroll')).toEqual([
      // 落点取后一条的位置，位移取两条之和
      { method: 'scroll', args: ['desktop', 1439, 540, 0, 25, { delivery: 'foreground' }] },
    ]);
  });

  it('reads capabilities once per session instead of on every scroll', async () => {
    const h = makeHarness();
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    await h.controller.input(1, started.sessionId, {
      kind: 'scroll',
      fx: 0.5,
      fy: 0.5,
      dx: 0,
      dy: 1,
    });
    const before = vi.mocked(h.backend.capabilities).mock.calls.length;
    for (let i = 0; i < 4; i += 1) {
      await h.controller.input(1, started.sessionId, {
        kind: 'scroll',
        fx: 0.5,
        fy: 0.5,
        dx: 0,
        dy: 1,
      });
    }
    expect(vi.mocked(h.backend.capabilities).mock.calls.length).toBe(before);
  });

  describe('explains why an input failed', () => {
    const tap: RemoteScreenInputCommand = { kind: 'tap', fx: 0.5, fy: 0.5 };
    async function failing(caps: Partial<ComputerCapabilities>) {
      const h = makeHarness();
      const started = await h.controller.start(1, DEFAULT_START, h.sink);
      if (!started.ok) throw new Error(started.error);
      const base = await h.backend.capabilities();
      const setCaps = (next: Partial<ComputerCapabilities>) =>
        vi.mocked(h.backend.capabilities).mockResolvedValue({ ...base, ...next });
      setCaps(caps);
      vi.mocked(h.backend.click).mockRejectedValue(new Error('Secret report.docx refused it'));
      return { ...h, setCaps, send: () => h.controller.input(1, started.sessionId, tap) };
    }

    it('names Accessibility only while the Mac really lacks it', async () => {
      const h = await failing({ axPermission: 'denied', input: false });
      expect(await h.send()).toMatchObject({ ok: false, code: 'accessibility' });
      h.setCaps({ axPermission: 'granted', input: true });
      expect(await h.send()).not.toHaveProperty('code');
      vi.mocked(h.backend.click).mockResolvedValue(undefined);
      expect(await h.send()).toEqual({ ok: true });
    });

    it.each(['win32', 'linux'])('never names a Mac permission on %s', async (platform) => {
      const h = await failing({ platform, axPermission: 'denied', input: false });
      expect(await h.send()).not.toHaveProperty('code');
    });

    it('keeps refusing a password app as such even when Accessibility is missing', async () => {
      const h = await failing({ axPermission: 'denied' });
      vi.mocked(h.backend.appForDesktopInput!).mockResolvedValue({
        pid: 7,
        name: '1Password',
        bundleId: 'com.1password.1password',
        path: '/Applications/1Password.app',
      });
      expect(await h.send()).toMatchObject({ ok: false, code: 'sensitive-target' });
    });

    it('says the switch is off', async () => {
      const h = await failing({});
      h.setEnabled(false);
      expect(await h.send()).toMatchObject({ ok: false, code: 'disabled' });
    });
  });

  it('asks for Screen Recording on a Mac, and calls other systems unsupported', async () => {
    const h = makeHarness();
    h.setPermissionGranted(false);
    const base = await h.backend.capabilities();
    const start = (caps: Partial<ComputerCapabilities>) => {
      vi.mocked(h.backend.capabilities).mockResolvedValue({ ...base, capture: false, ...caps });
      return h.controller.start(1, DEFAULT_START, h.sink);
    };
    expect(await start({ capturePermission: 'denied' })).toMatchObject({
      code: 'permission-denied',
    });
    expect(await start({ platform: 'linux', capturePermission: 'unsupported' })).toMatchObject({
      code: 'unsupported',
    });
  });

  it('raises a covered window before clicking it, and sends nothing if that window is gone or stays behind', async () => {
    const h = makeHarness();
    const windows = [
      {
        id: '101',
        app: 'Code',
        title: 'EnsoCode',
        pid: 42,
        x: 100,
        y: 200,
        width: 1000,
        height: 600,
        focused: false,
      },
    ];
    vi.mocked(h.backend.windows).mockImplementation(async () => windows.map((win) => ({ ...win })));
    vi.mocked(h.backend.raise).mockImplementation(async () => {
      windows[0].focused = true;
    });
    const started = await h.controller.start(
      1,
      { ...DEFAULT_START, sourceId: 'window:101' },
      h.sink
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const tap = await h.controller.input(1, started.sessionId, { kind: 'tap', fx: 0.5, fy: 0.5 });
    expect(tap.ok).toBe(true);
    expect(h.backend.raise).toHaveBeenCalledWith('101');
    expect(h.calls.at(-1)?.method).toBe('click');

    windows.unshift({
      id: '200',
      app: 'Safari',
      title: 'Page',
      pid: 77,
      x: 100,
      y: 200,
      width: 1000,
      height: 600,
      focused: false,
    });
    windows[1].focused = true;
    const covered = await h.controller.input(1, started.sessionId, {
      kind: 'tap',
      fx: 0.5,
      fy: 0.5,
    });
    expect(covered.ok).toBe(false);

    windows.splice(0, 1);
    windows[0].focused = false;
    vi.mocked(h.backend.raise).mockImplementation(async () => undefined);
    const behind = await h.controller.input(1, started.sessionId, {
      kind: 'tap',
      fx: 0.2,
      fy: 0.2,
    });
    expect(behind.ok).toBe(false);

    vi.mocked(h.backend.windows).mockResolvedValue([]);
    const gone = await h.controller.input(1, started.sessionId, { kind: 'tap', fx: 0.2, fy: 0.2 });
    expect(gone.ok).toBe(false);
    expect(h.calls.filter((call) => call.method === 'click')).toHaveLength(1);
  });

  it('lets injected pointer events pass through the banner, then accepts a real click again', async () => {
    const ignore = vi.fn();
    const h = makeHarness({
      banner: {
        async show(onDisconnect) {
          void onDisconnect;
        },
        hide() {},
        dispose() {},
        setIgnoreMouseEvents: ignore,
      },
    });
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await h.controller.input(1, started.sessionId, { kind: 'tap', fx: 0.5, fy: 0.5 });
    await vi.waitFor(() => {
      expect(ignore.mock.calls.map((call) => call[0])).toEqual([true, false]);
    });
    const clickAt = h.calls.findIndex((call) => call.method === 'click');
    const ignoreAt = ignore.mock.invocationCallOrder[0] ?? 0;
    const restoreAt = ignore.mock.invocationCallOrder[1] ?? 0;
    expect(clickAt).toBeGreaterThanOrEqual(0);
    expect(ignoreAt).toBeLessThan(restoreAt);
  });

  it('keeps the banner up when an earlier start fails after a newer session replaced it', async () => {
    const h = makeHarness();
    let failFirst: (error: Error) => void = () => {};
    vi.mocked(h.driver.start).mockImplementationOnce(
      () =>
        new Promise<undefined>((_resolve, reject) => {
          failFirst = reject;
        })
    );
    const first = h.controller.start(1, DEFAULT_START, h.sink);
    await vi.waitFor(() => expect(h.driver.start).toHaveBeenCalledTimes(1));
    const second = await h.controller.start(1, DEFAULT_START, h.sink);
    expect(second.ok).toBe(true);
    failFirst(new Error('stopped'));
    expect((await first).ok).toBe(false);
    expect(h.getBannerVisible()).toBe(true);
  });

  it('does not open a session if the gate turns off or the phone leaves while the lease is waited for', async () => {
    let releaseLease: () => void = () => {};
    let released = false;
    let waiting = 0;
    const h = makeHarness({
      acquireForegroundLease: () =>
        new Promise<void>((resolve) => {
          waiting += 1;
          releaseLease = () => {
            waiting -= 1;
            resolve();
          };
        }),
      releaseForegroundLease: () => {
        released = true;
      },
    });
    const pending = h.controller.start(4, DEFAULT_START, h.sink);
    await vi.waitFor(() => expect(waiting).toBe(1));
    h.setEnabled(false);
    releaseLease();
    const disabled = await pending;
    expect(disabled).toMatchObject({ ok: false, code: 'disabled' });
    expect(h.driver.start).not.toHaveBeenCalled();
    expect(released).toBe(true);

    released = false;
    h.setEnabled(true);
    const again = h.controller.start(4, DEFAULT_START, h.sink);
    await vi.waitFor(() => expect(waiting).toBe(1));
    h.controller.disconnectViewer(4);
    releaseLease();
    const left = await again;
    expect(left.ok).toBe(false);
    expect(h.driver.start).not.toHaveBeenCalled();
    expect(released).toBe(true);
  });

  it('stops an already-open view when an ack arrives after the gate was turned off', async () => {
    const h = makeHarness();
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    h.setEnabled(false);
    h.controller.ack(1, started.sessionId, 1);
    expect(h.leases.holder('fg')).toBeUndefined();
    expect(h.getBannerVisible()).toBe(false);
    expect(h.events.at(-1)).toMatchObject({ kind: 'stopped', reason: 'disabled' });
  });

  it('shows the banner before capture starts, and does not capture if the banner fails to load', async () => {
    let resolveBanner: () => void = () => {};
    let bannerShown = false;
    const h = makeHarness({
      banner: {
        show: () => {
          bannerShown = true;
          return new Promise<void>((resolve) => {
            resolveBanner = resolve;
          });
        },
        hide() {
          bannerShown = false;
        },
        dispose() {
          bannerShown = false;
        },
        setIgnoreMouseEvents() {},
      } as unknown as RemoteScreenControllerDeps['banner'],
    });
    const pending = h.controller.start(1, DEFAULT_START, h.sink);
    await vi.waitFor(() => expect(bannerShown).toBe(true));
    expect(h.driver.start).not.toHaveBeenCalled();
    resolveBanner();
    const started = await pending;
    expect(started.ok).toBe(true);
    expect(h.driver.start).toHaveBeenCalledTimes(1);

    const failed = makeHarness({
      banner: {
        show: async () => {
          throw new Error('banner failed to load');
        },
        hide() {},
        dispose() {},
        setIgnoreMouseEvents() {},
      } as unknown as RemoteScreenControllerDeps['banner'],
    });
    const res = await failed.controller.start(1, DEFAULT_START, failed.sink);
    expect(res.ok).toBe(false);
    expect(failed.driver.start).not.toHaveBeenCalled();
    expect(failed.leases.holder('fg')).toBeUndefined();
    expect(failed.events.some((event) => event.kind === 'started')).toBe(false);
  });

  it('restores the desktop input method when the session ends and after typing pauses', async () => {
    const h = makeHarness();
    h.backend.endRun = vi.fn(async () => undefined);
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await h.controller.input(1, started.sessionId, { kind: 'text', text: '你好' });
    expect(h.backend.endRun).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(h.backend.endRun).toHaveBeenCalledTimes(1), { timeout: 1000 });
    h.controller.stop(1, started.sessionId);
    expect(h.backend.endRun).toHaveBeenCalledTimes(2);
  });

  it('sends a tap on the banner strip to the app underneath instead of EnsoCode', async () => {
    const bannerBounds = { x: 510, y: 8, width: 420, height: 40 };
    const h = makeHarness({
      banner: {
        async show() {},
        hide() {},
        dispose() {},
        setIgnoreMouseEvents() {},
        bounds: () => bannerBounds,
      },
    });
    vi.mocked(h.backend.windows).mockResolvedValue([
      {
        id: 'banner',
        app: 'EnsoCode',
        title: '',
        pid: process.pid,
        ...bannerBounds,
        focused: false,
      },
      {
        id: '101',
        app: 'Code',
        title: 'Editor',
        pid: 42,
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
        focused: true,
      },
    ]);
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const res = await h.controller.input(1, started.sessionId, {
      kind: 'tap',
      fx: 720 / 1919,
      fy: 28 / 1079,
    });
    expect(res.ok).toBe(true);
    expect(h.calls.filter((call) => call.method === 'click')).toHaveLength(1);
  });

  it('temporarily passes pointer events through the remote screen banner and restores mouse hits after delivery', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness();
      const started = await h.controller.start(4, DEFAULT_START, h.sink);
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      await h.controller.input(4, started.sessionId, { kind: 'tap', fx: 0.5, fy: 0.02 });
      expect(h.bannerIgnoreCalls).toEqual([true]);

      await vi.advanceTimersByTimeAsync(60);
      expect(h.bannerIgnoreCalls).toEqual([true, false]);

      // Non-pointer input (text/key) does not toggle banner mouse passthrough
      await h.controller.input(4, started.sessionId, { kind: 'text', text: 'hi' });
      expect(h.bannerIgnoreCalls).toEqual([true, false]);

      // Live resolution / FPS / quality update forwards to capture driver
      const updated = await h.controller.updateOptions(4, started.sessionId, {
        maxWidth: 2560,
        maxHeight: 1600,
        fps: 30,
        quality: 90,
      });
      expect(updated).toEqual({ ok: true, width: 1920, height: 1080, fps: 30, quality: 90 });
      expect(h.driver.updateOptions).toHaveBeenCalledWith({
        maxWidth: 2560,
        maxHeight: 1600,
        fps: 30,
        quality: 90,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards freeze-watch pulse signals for the active session and ignores stale sessions', async () => {
    const h = makeHarness();
    const started = await h.controller.start(5, DEFAULT_START, h.sink);
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const cb = h.getDriverCallbacks();
    cb?.onSignal({
      kind: 'pulse',
      sessionId: 'stale-session',
      mode: 'jpeg',
      jpegSeq: 99,
      videoFrames: 99,
      ts: 1000,
    });
    expect(h.events.filter((e) => e.kind === 'pulse')).toEqual([]);

    cb?.onSignal({
      kind: 'pulse',
      sessionId: started.sessionId,
      mode: 'webrtc',
      jpegSeq: 4,
      videoFrames: 120,
      ts: 2000,
    });
    expect(h.events.at(-1)).toEqual({
      kind: 'pulse',
      sessionId: started.sessionId,
      mode: 'webrtc',
      jpegSeq: 4,
      videoFrames: 120,
      ts: 2000,
    });
  });

  it('forwards nudge to the capture driver and rejects mismatched viewers or disabled state', async () => {
    const h = makeHarness();
    const noSession = await h.controller.nudge(5, 'missing');
    expect(noSession.ok).toBe(false);
    expect(h.driver.nudge).not.toHaveBeenCalled();

    const started = await h.controller.start(5, DEFAULT_START, h.sink);
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const wrongViewer = await h.controller.nudge(99, started.sessionId);
    expect(wrongViewer.ok).toBe(false);
    const wrongSession = await h.controller.nudge(5, 'other-session');
    expect(wrongSession.ok).toBe(false);
    expect(h.driver.nudge).not.toHaveBeenCalled();

    const ok = await h.controller.nudge(5, started.sessionId);
    expect(ok).toEqual({ ok: true });
    expect(h.driver.nudge).toHaveBeenCalledWith(started.sessionId);

    h.setEnabled(false);
    const disabled = await h.controller.nudge(5, started.sessionId);
    expect(disabled.ok).toBe(false);
    expect(h.controller.getActiveSessionId()).toBeNull();
    expect(h.events.at(-1)).toMatchObject({ kind: 'stopped', reason: 'disabled' });
  });

  it('reads host clipboard for the active viewer, truncates to maxClipboardChars, and rejects unauthorized or disabled calls', async () => {
    const h = makeHarness();
    const beforeStart = await h.controller.readClipboard(6, 'none');
    expect(beforeStart.ok).toBe(false);

    const started = await h.controller.start(6, DEFAULT_START, h.sink);
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const wrongViewer = await h.controller.readClipboard(7, started.sessionId);
    expect(wrongViewer.ok).toBe(false);
    const wrongSession = await h.controller.readClipboard(6, 'bad-session');
    expect(wrongSession.ok).toBe(false);
    expect(h.backend.clipboardRead).not.toHaveBeenCalled();

    vi.mocked(h.backend.clipboardRead).mockResolvedValueOnce('hello clipboard');
    const shortRes = await h.controller.readClipboard(6, started.sessionId);
    expect(shortRes).toEqual({ ok: true, text: 'hello clipboard' });

    const oversized = 'x'.repeat(REMOTE_SCREEN_LIMITS.maxClipboardChars + 500);
    vi.mocked(h.backend.clipboardRead).mockResolvedValueOnce(oversized);
    const truncatedRes = await h.controller.readClipboard(6, started.sessionId);
    expect(truncatedRes.ok).toBe(true);
    if (truncatedRes.ok) {
      expect(truncatedRes.text.length).toBe(REMOTE_SCREEN_LIMITS.maxClipboardChars);
      expect(truncatedRes.text).toBe('x'.repeat(REMOTE_SCREEN_LIMITS.maxClipboardChars));
    }

    h.setEnabled(false);
    const disabled = await h.controller.readClipboard(6, started.sessionId);
    expect(disabled.ok).toBe(false);
    expect(h.controller.getActiveSessionId()).toBeNull();
  });

  it('handles clipboardPaste with cmd+v on darwin, ctrl+v on win32, paste:false, and blocks sensitive targets', async () => {
    const h = makeHarness();
    const started = await h.controller.start(8, DEFAULT_START, h.sink);
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    // macOS default (paste omitted -> cmd+v)
    const darwinRes = await h.controller.input(8, started.sessionId, {
      kind: 'clipboardPaste',
      text: 'paste-mac',
    });
    expect(darwinRes).toEqual({ ok: true });
    expect(h.backend.clipboardWrite).toHaveBeenLastCalledWith('paste-mac');
    expect(h.calls.at(-1)).toEqual({
      method: 'keyChord',
      args: ['desktop', ['cmd', 'v'], { delivery: 'foreground' }],
    });

    // Windows (ctrl+v)
    vi.mocked(h.backend.capabilities).mockResolvedValue({
      platform: 'win32',
      capture: true,
      input: true,
      ax: true,
      backgroundInput: true,
      clipboard: true,
      capturePermission: 'granted',
      inputPermission: 'granted',
      axPermission: 'granted',
    });
    const winRes = await h.controller.input(8, started.sessionId, {
      kind: 'clipboardPaste',
      text: 'paste-win',
    });
    expect(winRes).toEqual({ ok: true });
    expect(h.backend.clipboardWrite).toHaveBeenLastCalledWith('paste-win');
    expect(h.calls.at(-1)).toEqual({
      method: 'keyChord',
      args: ['desktop', ['ctrl', 'v'], { delivery: 'foreground' }],
    });

    // paste: false writes clipboard without sending paste shortcut
    const keyChordsBefore = h.calls.filter((c) => c.method === 'keyChord').length;
    const writeOnlyRes = await h.controller.input(8, started.sessionId, {
      kind: 'clipboardPaste',
      text: 'copy-only',
      paste: false,
    });
    expect(writeOnlyRes).toEqual({ ok: true });
    expect(h.backend.clipboardWrite).toHaveBeenLastCalledWith('copy-only');
    expect(h.calls.filter((c) => c.method === 'keyChord')).toHaveLength(keyChordsBefore);

    // Blocks sensitive / credential-store focused app
    vi.mocked(h.backend.appForDesktopInput!).mockResolvedValueOnce({
      pid: 90,
      name: 'Keychain Access',
      bundleId: 'com.apple.keychainaccess',
      path: '/System/Applications/Utilities/Keychain Access.app',
    });
    const writeCallsBefore = vi.mocked(h.backend.clipboardWrite).mock.calls.length;
    const blockedRes = await h.controller.input(8, started.sessionId, {
      kind: 'clipboardPaste',
      text: 'secret-pass',
    });
    expect(blockedRes.ok).toBe(false);
    expect(vi.mocked(h.backend.clipboardWrite).mock.calls.length).toBe(writeCallsBefore);
    expect(h.calls.filter((c) => c.method === 'keyChord')).toHaveLength(keyChordsBefore);
  });

  it('pushes host clipboard changes while unlocked, pauses them while locked, and never replays what was copied during the lock', async () => {
    vi.useFakeTimers();
    try {
      let text = 'before';
      const clipboardBridge = {
        readText: async () => text,
        writeText: async (v: string) => {
          text = v;
        },
      };
      const h = makeHarness({ clipboardBridge });
      const started = await h.controller.start(9, DEFAULT_START, h.sink);
      if (!started.ok) throw new Error(started.error);
      const pushes = () => h.events.filter((e) => e.kind === 'clipboard-sync');
      // 双向同步默认关，这条用例只关心锁屏，先按观看端的开关打开
      await h.controller.signal(9, {
        kind: 'clipboard-sync-toggle',
        sessionId: started.sessionId,
        enabled: true,
      });
      // 第一拍只认基线
      await vi.advanceTimersByTimeAsync(1_000);
      expect(pushes()).toHaveLength(0);

      text = 'copied on host';
      await vi.advanceTimersByTimeAsync(1_000);
      expect(pushes()).toHaveLength(1);
      expect(pushes()[0]).toMatchObject({ text: 'copied on host' });

      h.controller.onScreenLockChanged(true);
      text = 'copied while locked';
      await vi.advanceTimersByTimeAsync(3_000);
      expect(pushes()).toHaveLength(1);

      h.controller.onScreenLockChanged(false);
      await vi.advanceTimersByTimeAsync(3_000);
      // 解锁后重新认基线：锁屏期间复制的内容不该补推到观看端
      expect(pushes().map((e) => e.text)).toEqual(['copied on host']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the host clipboard private until the viewer turns bidirectional sync on', async () => {
    vi.useFakeTimers();
    try {
      let text = 'before';
      const clipboardBridge = {
        readText: async () => text,
        writeText: async (v: string) => {
          text = v;
        },
      };
      const h = makeHarness({ clipboardBridge });
      const started = await h.controller.start(10, DEFAULT_START, h.sink);
      if (!started.ok) throw new Error(started.error);
      const pushes = () => h.events.filter((e) => e.kind === 'clipboard-sync');

      // 观看端没打开开关前，电脑这边复制什么都不推
      await vi.advanceTimersByTimeAsync(1_000);
      text = 'copied before opt-in';
      await vi.advanceTimersByTimeAsync(2_000);
      expect(pushes()).toHaveLength(0);

      await h.controller.signal(10, {
        kind: 'clipboard-sync-toggle',
        sessionId: started.sessionId,
        enabled: true,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      text = 'copied after opt-in';
      await vi.advanceTimersByTimeAsync(1_000);
      expect(pushes().map((e) => e.text)).toEqual(['copied after opt-in']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fits a window to mobile aspect ratio, refreshes session rect, and auto-restores on switchSource and stop', async () => {
    let ledger: WindowFitLedger | null = null;
    const setBounds = vi.fn(async (_target: unknown, rect: SourceRect) => rect);
    const zoomChords: string[][] = [];
    const windowFitManager = createWindowFitManager({
      platform: 'darwin',
      getWindowBounds: async () => ({ x: 100, y: 200, width: 1000, height: 600 }),
      setWindowBounds: setBounds,
      sendZoomChord: async (_target, keys) => {
        zoomChords.push(keys);
      },
      readLedger: () => ledger,
      writeLedger: (l) => {
        ledger = structuredClone(l);
      },
      deleteLedger: () => {
        ledger = null;
      },
    });

    const h = makeHarness({ windowFitManager });
    const started = await h.controller.start(
      11,
      { ...DEFAULT_START, sourceId: 'window:101' },
      h.sink
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const fitted = await h.controller.fitWindow(11, started.sessionId, {
      sourceId: 'window:101',
      aspectWidth: 9,
      aspectHeight: 19.5,
      zoomSteps: 2,
    });
    expect(fitted.ok).toBe(true);
    if (!fitted.ok) return;
    expect(fitted.sourceId).toBe('window:101');
    expect(fitted.zoomSteps).toBe(2);
    expect(fitted.width).toBe(486);
    expect(fitted.height).toBe(1052);
    expect(zoomChords).toEqual([
      ['cmd', '='],
      ['cmd', '='],
    ]);

    // Input move uses the refreshed fitted rect immediately (x: 717, y: 28, w: 486, h: 1052)
    await h.controller.input(11, started.sessionId, { kind: 'move', fx: 0, fy: 0 });
    expect(h.calls.at(-1)).toEqual({
      method: 'move',
      args: ['101', 717, 28, { delivery: 'foreground' }],
    });

    // Switching source away from fitted window automatically restores it
    const switched = await h.controller.switchSource(11, started.sessionId, 'display:1');
    expect(switched.ok).toBe(true);
    expect(windowFitManager.hasFittedWindows()).toBe(false);
    expect(zoomChords.slice(-2)).toEqual([
      ['cmd', '-'],
      ['cmd', '-'],
    ]);
    expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ windowId: '101' }), {
      x: 100,
      y: 200,
      width: 1000,
      height: 600,
    });

    // Fit again then stop session -> teardownActive restores automatically
    await h.controller.switchSource(11, started.sessionId, 'window:101');
    const fittedAgain = await h.controller.fitWindow(11, started.sessionId, {
      sourceId: 'window:101',
      aspectWidth: 9,
      aspectHeight: 16,
      zoomSteps: 1,
    });
    expect(fittedAgain.ok).toBe(true);
    expect(windowFitManager.hasFittedWindows()).toBe(true);

    h.controller.stop(11, started.sessionId);
    await vi.waitFor(() => {
      expect(windowFitManager.hasFittedWindows()).toBe(false);
    });
    expect(ledger).toBeNull();
  });

  describe('fitting on a Mac whose menu bar and Dock take space', () => {
    // 1470×956 的 MacBook：菜单栏到 33，程序坞从 876 开始；系统把更高的窗口截到这段里
    const WORK_AREA = { x: 0, y: 33, width: 1470, height: 843 };
    const HOME = { x: 503, y: 80, width: 916, height: 700 };
    // 440×956 的 iPhone：安全区上 62、下 34
    const COLLAPSED = { aspectWidth: 440, aspectHeight: 860 };

    async function fitOnMac(
      app: { minWidth?: number; minHeight?: number } = {},
      workArea: SourceRect | null = WORK_AREA
    ) {
      const h = makeHarness({ displayWorkArea: () => workArea });
      let rect: SourceRect = HOME;
      vi.mocked(h.backend.displays).mockResolvedValue([
        { id: '1', x: 0, y: 0, width: 1470, height: 956, scaleFactor: 2 },
      ]);
      vi.mocked(h.backend.windows).mockImplementation(async () => [
        { id: '101', app: 'Chat', title: 'Room', pid: 42, focused: true, ...rect },
      ]);
      const place = vi.fn(async (_id: string, asked: SourceRect) => {
        const y = Math.max(asked.y, WORK_AREA.y);
        const width = Math.max(asked.width, app.minWidth ?? 0);
        const height = Math.max(Math.min(asked.height, 876 - y), app.minHeight ?? 0);
        rect = { x: asked.x, y, width, height };
        return { ok: true as const, bounds: rect };
      });
      h.backend.placeWindow = place;
      const started = await h.controller.start(
        21,
        { ...DEFAULT_START, sourceId: 'window:101' },
        h.sink
      );
      if (!started.ok) throw new Error(started.error);
      const fit = async (aspect: { aspectWidth: number; aspectHeight: number }) => {
        const res = await h.controller.fitWindow(21, started.sessionId, {
          sourceId: 'window:101',
          zoomSteps: 0,
          ...aspect,
        });
        if (!res.ok) throw new Error(res.error);
        return res;
      };
      return { h, fit, place, sessionId: started.sessionId, rect: () => rect };
    }

    /** 画面顶满一边后，另一边总共还空多少 pt */
    const spare = (
      win: { width: number; height: number },
      phone: { aspectWidth: number; aspectHeight: number }
    ) => {
      const scale = Math.min(phone.aspectWidth / win.width, phone.aspectHeight / win.height);
      return Math.max(
        phone.aspectWidth - win.width * scale,
        phone.aspectHeight - win.height * scale
      );
    };

    it('narrows the window instead of leaving bars when the Dock limits its height', async () => {
      const mac = await fitOnMac();
      const res = await mac.fit(COLLAPSED);
      expect(spare(mac.rect(), COLLAPSED)).toBeLessThan(2);
      expect(res).toMatchObject({ width: mac.rect().width, height: mac.rect().height });
      expect(mac.place).toHaveBeenCalledTimes(1);
    });

    it('measures the window and corrects it once when the work area is unknown', async () => {
      const mac = await fitOnMac({}, null);
      await mac.fit(COLLAPSED);
      expect(spare(mac.rect(), COLLAPSED)).toBeLessThan(2);
      expect(mac.place).toHaveBeenCalledTimes(2);
    });

    it('keeps the closest size without moving the window again when the app has a minimum width', async () => {
      const mac = await fitOnMac({ minWidth: 500 });
      const res = await mac.fit(COLLAPSED);
      expect(res).toMatchObject({ width: 500, height: 843 });
      expect(mac.place).toHaveBeenCalledTimes(1);
    });

    it('fills a phone held sideways too', async () => {
      const landscape = { aspectWidth: 832, aspectHeight: 419 };
      const mac = await fitOnMac();
      await mac.fit(landscape);
      expect(spare(mac.rect(), landscape)).toBeLessThan(2);
      const tall = await fitOnMac({ minHeight: 800 });
      expect(await tall.fit(landscape)).toMatchObject({ width: 1470, height: 800 });
    });

    it('refits after the toolbars go away, taps the right spot, and restores the original size', async () => {
      const mac = await fitOnMac();
      await mac.fit({ aspectWidth: 440, aspectHeight: 700 });
      await mac.fit(COLLAPSED);
      expect(spare(mac.rect(), COLLAPSED)).toBeLessThan(2);
      await mac.h.controller.input(21, mac.sessionId, { kind: 'move', fx: 0, fy: 0 });
      const { x, y } = mac.rect();
      expect(y).toBe(33);
      expect(mac.h.calls.at(-1)).toMatchObject({
        method: 'move',
        args: ['101', x, y, { delivery: 'foreground' }],
      });
      expect(await mac.h.controller.restoreWindows(21, mac.sessionId)).toEqual({ ok: true });
      expect(mac.rect()).toEqual(HOME);
    });
  });

  it('allows fitWindow on EnsoCode main window, refuses closeWindow on EnsoCode and all mutations on sensitive apps, and clears fit ledger on graceful close', async () => {
    let ledger: WindowFitLedger | null = null;
    const windowFitManager = createWindowFitManager({
      platform: 'darwin',
      getWindowBounds: async () => ({ x: 100, y: 200, width: 1000, height: 600 }),
      setWindowBounds: async (_target, rect) => rect,
      sendZoomChord: async () => undefined,
      readLedger: () => ledger,
      writeLedger: (l) => {
        ledger = structuredClone(l);
      },
      deleteLedger: () => {
        ledger = null;
      },
    });
    const closeDesktopWindow = vi.fn(async () => ({ ok: true as const }));
    const h = makeHarness({ windowFitManager, closeDesktopWindow });

    vi.mocked(h.backend.windows).mockResolvedValue([
      {
        id: '101',
        app: 'Code',
        title: 'Project',
        pid: 42,
        x: 100,
        y: 200,
        width: 1000,
        height: 600,
        focused: true,
      },
      {
        id: '103',
        app: 'EnsoCode',
        title: 'Main',
        pid: process.pid,
        x: 0,
        y: 0,
        width: 1200,
        height: 800,
      },
      {
        id: '104',
        app: '1Password',
        title: 'Vault',
        pid: 88,
        x: 50,
        y: 50,
        width: 600,
        height: 500,
      },
    ]);

    const started = await h.controller.start(12, DEFAULT_START, h.sink);
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    // EnsoCode main window can be fitted (not closed); 1Password refused for both
    expect(
      (
        await h.controller.fitWindow(12, started.sessionId, {
          sourceId: 'window:103',
          aspectWidth: 9,
          aspectHeight: 16,
          zoomSteps: 0,
        })
      ).ok
    ).toBe(true);
    expect(
      (
        await h.controller.fitWindow(12, started.sessionId, {
          sourceId: 'window:104',
          aspectWidth: 9,
          aspectHeight: 16,
          zoomSteps: 0,
        })
      ).ok
    ).toBe(false);
    expect((await h.controller.closeWindow(12, started.sessionId, 'window:103')).ok).toBe(false);
    expect((await h.controller.closeWindow(12, started.sessionId, 'window:104')).ok).toBe(false);
    expect(closeDesktopWindow).not.toHaveBeenCalled();

    // Fit window 101 then close it -> ledger entry is cleared cleanly
    const fitRes = await h.controller.fitWindow(12, started.sessionId, {
      sourceId: 'window:101',
      aspectWidth: 9,
      aspectHeight: 16,
      zoomSteps: 1,
    });
    expect(fitRes.ok).toBe(true);
    expect(windowFitManager.hasFittedWindows()).toBe(true);

    const closeRes = await h.controller.closeWindow(12, started.sessionId, 'window:101');
    expect(closeRes).toEqual({ ok: true });
    expect(closeDesktopWindow).toHaveBeenCalledWith('Code', 'Project', 'darwin', {
      targetPid: 42,
      targetRect: { x: 100, y: 200, width: 1000, height: 600 },
    });
    expect(windowFitManager.hasFittedWindows()).toBe(false);
    expect(ledger).toBeNull();
  });

  it('supports fitWindow and native closeWindow on win32 hosts', async () => {
    const closeWindow = vi.fn(async () => true);
    const h = makeHarness();
    vi.mocked(h.backend.capabilities).mockResolvedValue({
      platform: 'win32',
      capture: true,
      input: true,
      ax: true,
      backgroundInput: false,
      clipboard: true,
      capturePermission: 'granted',
      inputPermission: 'granted',
      axPermission: 'granted',
      detail: 'win32 mock',
    });
    h.backend.closeWindow = closeWindow;

    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const fitRes = await h.controller.fitWindow(1, started.sessionId, {
      sourceId: 'window:101',
      aspectWidth: 9,
      aspectHeight: 16,
      zoomSteps: 1,
    });
    expect(fitRes.ok).toBe(true);
    expect(h.backend.placeWindow).toHaveBeenCalledWith(
      '101',
      expect.objectContaining({ width: expect.any(Number), height: expect.any(Number) }),
      { requireResize: true }
    );
    expect(h.backend.keyChord).toHaveBeenCalledWith('101', ['ctrl', '='], {
      delivery: 'foreground',
    });

    const closeRes = await h.controller.closeWindow(1, started.sessionId, 'window:101');
    expect(closeRes).toEqual({ ok: true });
    expect(closeWindow).toHaveBeenCalledWith('101');
  });

  it('lists merged installed + running apps, launches allowed apps, and blocks sensitive targets', async () => {
    const h = makeHarness({
      listInstalledApps: async () => [
        { name: 'Safari', path: '/Applications/Safari.app' },
        { name: 'Code', path: '/Applications/Visual Studio Code.app' },
      ],
    });

    const appsRes = await h.controller.listApps(1);
    expect(appsRes).toEqual({
      ok: true,
      apps: [
        { name: 'Code', path: '/Applications/Visual Studio Code.app', running: true },
        { name: 'Safari', path: '/Applications/Safari.app' },
        { name: 'Tiny', path: '', running: true },
      ],
    });

    const noSession = await h.controller.launchApp(1, 'Safari');
    expect(noSession.ok).toBe(false);
    expect(h.backend.launchApp).not.toHaveBeenCalled();
    expect((await h.controller.start(1, DEFAULT_START, h.sink)).ok).toBe(true);
    expect((await h.controller.launchApp(2, 'Safari')).ok).toBe(false);

    const launched = await h.controller.launchApp(1, 'Safari');
    expect(launched).toEqual({ ok: true });
    expect(h.backend.launchApp).toHaveBeenCalledWith('Safari');

    const blockedLaunch = await h.controller.launchApp(1, '1Password');
    expect(blockedLaunch.ok).toBe(false);
    expect(h.backend.launchApp).not.toHaveBeenCalledWith('1Password');

    const blockedKeychain = await h.controller.launchApp(1, 'Keychain Access');
    expect(blockedKeychain.ok).toBe(false);

    // Disabled gate blocks listApps & launchApp
    h.setEnabled(false);
    expect((await h.controller.listApps(1)).ok).toBe(false);
    expect((await h.controller.launchApp(1, 'Safari')).ok).toBe(false);
  });

  it('restores windows explicitly via restoreWindows and recovers leftover ledger on startup', async () => {
    const setBounds = vi.fn(async (_target: unknown, rect: SourceRect) => rect);
    let ledger: WindowFitLedger | null = {
      version: 1,
      entries: {
        '101': {
          windowId: '101',
          app: 'Code',
          title: 'EnsoCode',
          pid: 42,
          originalRect: { x: 100, y: 200, width: 1000, height: 600 },
          fittedRect: { x: 700, y: 28, width: 486, height: 1052 },
          zoomSteps: 1,
          updatedAt: 1000,
        },
      },
    };
    const windowFitManager = createWindowFitManager({
      platform: 'darwin',
      getWindowBounds: async () => ({ x: 100, y: 200, width: 1000, height: 600 }),
      setWindowBounds: setBounds,
      sendZoomChord: async () => undefined,
      readLedger: () => ledger,
      writeLedger: (l) => {
        ledger = structuredClone(l);
      },
      deleteLedger: () => {
        ledger = null;
      },
    });
    const h = makeHarness({ windowFitManager });

    const recovered = await h.controller.recoverFittedWindows();
    expect(recovered).toEqual({ restored: ['101'], failed: [] });
    expect(ledger).toBeNull();

    const started = await h.controller.start(
      15,
      { ...DEFAULT_START, sourceId: 'window:101' },
      h.sink
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    await h.controller.fitWindow(15, started.sessionId, {
      sourceId: 'window:101',
      aspectWidth: 9,
      aspectHeight: 16,
      zoomSteps: 1,
    });
    const restored = await h.controller.restoreWindows(15, started.sessionId);
    expect(restored).toEqual({ ok: true });
    expect(windowFitManager.hasFittedWindows()).toBe(false);
  });

  it('keeps the banner clickable while the phone only moves the pointer', async () => {
    const h = makeHarness();
    const started = await h.controller.start(4, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    await h.controller.input(4, started.sessionId, { kind: 'move', fx: 0.5, fy: 0.02 });
    await h.controller.input(4, started.sessionId, { kind: 'move', fx: 0.6, fy: 0.02 });
    expect(h.calls.filter((call) => call.method === 'move')).toHaveLength(2);
    expect(h.bannerIgnoreCalls).toEqual([]);
  });

  it('runs source switches and quality updates one at a time so a late reopen cannot bring back the old source', async () => {
    const h = makeHarness();
    const started = await h.controller.start(4, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    const order: string[] = [];
    let finishUpdate = () => {};
    vi.mocked(h.driver.updateOptions).mockImplementation(async () => {
      order.push('update:start');
      await new Promise<void>((resolve) => {
        finishUpdate = resolve;
      });
      order.push('update:end');
    });
    vi.mocked(h.driver.switchSource).mockImplementation(async () => {
      order.push('switch');
    });

    const update = h.controller.updateOptions(4, started.sessionId, {
      maxWidth: 2560,
      maxHeight: 1600,
      fps: 30,
      quality: 90,
    });
    const switched = h.controller.switchSource(4, started.sessionId, 'display:2');
    await vi.waitFor(() => expect(order).toContain('update:start'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    finishUpdate();
    expect((await update).ok).toBe(true);
    expect((await switched).ok).toBe(true);
    expect(order).toEqual(['update:start', 'update:end', 'switch']);
    // 排在后面的切源要用刚调好的分辨率，不能退回旧值
    expect(h.driver.switchSource).toHaveBeenCalledWith('screen:2:0', 2560, 1600);
  });

  it('does not run a queued quality update after the gate was turned off', async () => {
    const h = makeHarness();
    const started = await h.controller.start(4, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    let finishSwitch = () => {};
    vi.mocked(h.driver.switchSource).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishSwitch = resolve;
        })
    );
    const switched = h.controller.switchSource(4, started.sessionId, 'display:2');
    const update = h.controller.updateOptions(4, started.sessionId, {
      maxWidth: 2560,
      maxHeight: 1600,
      fps: 30,
      quality: 90,
    });
    await vi.waitFor(() => expect(h.driver.switchSource).toHaveBeenCalled());
    h.setEnabled(false);
    h.controller.onEnabledChanged(false);
    finishSwitch();
    expect((await switched).ok).toBe(false);
    expect((await update).ok).toBe(false);
    expect(h.driver.updateOptions).not.toHaveBeenCalled();
  });

  function fakeFitManager(ledgerRef: { value: WindowFitLedger | null } = { value: null }) {
    const setBounds = vi.fn(async (_target: unknown, rect: SourceRect) => rect);
    const chords: string[][] = [];
    const manager = createWindowFitManager({
      platform: 'darwin',
      getWindowBounds: async () => ({ x: 100, y: 200, width: 1000, height: 600 }),
      setWindowBounds: setBounds,
      sendZoomChord: async (_target, keys) => {
        chords.push(keys);
      },
      readLedger: () => ledgerRef.value,
      writeLedger: (l) => {
        ledgerRef.value = structuredClone(l);
      },
      deleteLedger: () => {
        ledgerRef.value = null;
      },
    });
    return { manager, setBounds, chords };
  }

  const FIT_101 = { sourceId: 'window:101', aspectWidth: 9, aspectHeight: 16, zoomSteps: 1 };

  it('keeps the crash ledger when the window list cannot be read at startup', async () => {
    const ledger: WindowFitLedger = {
      version: 1,
      entries: {
        '101': {
          windowId: '101',
          app: 'Code',
          title: 'EnsoCode',
          pid: 42,
          originalRect: { x: 100, y: 200, width: 1000, height: 600 },
          fittedRect: { x: 700, y: 28, width: 486, height: 1052 },
          zoomSteps: 1,
          updatedAt: 1000,
        },
      },
    };
    const ref = { value: structuredClone(ledger) as WindowFitLedger | null };
    const { manager } = fakeFitManager(ref);
    const h = makeHarness({ windowFitManager: manager });
    vi.mocked(h.backend.windows).mockRejectedValueOnce(new Error('not ready'));
    await h.controller.recoverFittedWindows();
    expect(ref.value).toEqual(ledger);
    vi.mocked(h.backend.windows).mockResolvedValueOnce([]);
    await h.controller.recoverFittedWindows();
    expect(ref.value).toEqual(ledger);
    expect((await h.controller.recoverFittedWindows()).restored).toEqual(['101']);
  });

  it('never sends the zoom shortcut unless the fitted window is really in front', async () => {
    const h = makeHarness();
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    const code = {
      id: '101',
      app: 'Code',
      title: 'EnsoCode',
      pid: 42,
      x: 100,
      y: 200,
      width: 1000,
      height: 600,
    };
    const mail = {
      ...code,
      id: '200',
      app: 'Mail',
      pid: 77,
      x: 1200,
      width: 500,
      focused: true,
    };
    vi.mocked(h.backend.windows).mockResolvedValue([mail, code]);
    vi.mocked(h.backend.raise).mockResolvedValue(undefined);
    const blocked = await h.controller.fitWindow(1, started.sessionId, FIT_101);
    expect(blocked).toMatchObject({ ok: true, zoomSteps: 0 });
    expect(h.calls.filter((c) => c.method === 'keyChord')).toEqual([]);

    vi.mocked(h.backend.raise).mockImplementation(async () => {
      vi.mocked(h.backend.windows).mockResolvedValue([
        { ...code, focused: true },
        { ...mail, focused: false },
      ]);
    });
    const allowed = await h.controller.fitWindow(1, started.sessionId, FIT_101);
    expect(allowed).toMatchObject({ ok: true, zoomSteps: 1 });
    expect(h.calls.filter((c) => c.method === 'keyChord')).toHaveLength(1);
  });

  it('fits a window that the EnsoCode window covers, judging the target by its owner', async () => {
    const { manager } = fakeFitManager();
    const h = makeHarness({ windowFitManager: manager });
    h.backend.appForTarget = vi.fn(async () => ({
      pid: 42,
      name: 'Code',
      bundleId: 'com.microsoft.VSCode',
      path: '/Applications/Visual Studio Code.app',
    }));
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    const own = {
      id: '1',
      app: 'EnsoCode',
      title: 'Main',
      pid: process.pid,
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
      focused: true,
    };
    const [code] = await h.backend.windows();
    vi.mocked(h.backend.windows).mockResolvedValue([own, { ...code, focused: false }]);
    expect((await h.controller.fitWindow(1, started.sessionId, FIT_101)).ok).toBe(true);
    vi.mocked(h.backend.appForTarget).mockResolvedValue({
      pid: 42,
      name: 'Vault',
      bundleId: 'com.1password.1password',
      path: '/Applications/Vault.app',
    });
    expect((await h.controller.fitWindow(1, started.sessionId, FIT_101)).ok).toBe(false);
  });

  it('refits for a new shape without zooming again, and reports why fit or restore failed', async () => {
    const { manager, setBounds, chords } = fakeFitManager();
    const h = makeHarness({ windowFitManager: manager });
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    // biome 的 noFocusedTests 会把 fit(…) 当成 f(it(…))，所以改名
    const fitHeight = (aspectHeight: number) =>
      h.controller.fitWindow(1, started.sessionId, { ...FIT_101, aspectHeight });

    const first = await fitHeight(16);
    const second = await fitHeight(20);
    if (!first.ok || !second.ok) throw new Error('fit failed');
    expect(second.width).toBeLessThan(first.width);
    expect(chords).toEqual([['cmd', '=']]);

    setBounds.mockRejectedValueOnce(new WindowBoundsError('fullscreen'));
    expect(await fitHeight(18)).toMatchObject({ ok: false, reason: 'fullscreen' });
    setBounds.mockRejectedValueOnce(new WindowBoundsError('unresponsive'));
    expect(await h.controller.restoreWindows(1, started.sessionId)).toMatchObject({
      ok: false,
      reason: 'unresponsive',
    });
    expect(await h.controller.restoreWindows(1, started.sessionId)).toEqual({ ok: true });
    expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ windowId: '101' }), {
      x: 100,
      y: 200,
      width: 1000,
      height: 600,
    });
    expect(chords).toEqual([
      ['cmd', '='],
      ['cmd', '-'],
    ]);
    expect(
      await h.controller.fitWindow(1, started.sessionId, { ...FIT_101, sourceId: 'window:404' })
    ).toMatchObject({ ok: false, reason: 'closed' });
  });

  it('reports a window it could not put back even when the shown one was restored', async () => {
    const { manager, setBounds } = fakeFitManager();
    const h = makeHarness({ windowFitManager: manager });
    const [win] = await h.backend.windows();
    vi.mocked(h.backend.windows).mockResolvedValue([win, { ...win, id: '102' }]);
    const started = await h.controller.start(
      1,
      { ...DEFAULT_START, sourceId: 'window:102' },
      h.sink
    );
    if (!started.ok) throw new Error(started.error);
    await h.controller.fitWindow(1, started.sessionId, FIT_101);
    setBounds.mockRejectedValueOnce(new WindowBoundsError('unresponsive'));
    await h.controller.fitWindow(1, started.sessionId, { ...FIT_101, sourceId: 'window:102' });
    setBounds.mockRejectedValueOnce(new WindowBoundsError('unresponsive'));
    expect(await h.controller.restoreWindows(1, started.sessionId)).toEqual({
      ok: true,
      incomplete: 'unresponsive',
    });
    expect(await h.controller.restoreWindows(1, started.sessionId)).toEqual({ ok: true });
  });

  it('refuses window fit on hosts that cannot move windows, without sending anything', async () => {
    const { manager, setBounds, chords } = fakeFitManager();
    const h = makeHarness({ windowFitManager: manager });
    const caps = await h.backend.capabilities();
    vi.mocked(h.backend.capabilities).mockResolvedValue({ ...caps, platform: 'linux' });
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    expect((await h.controller.fitWindow(1, started.sessionId, FIT_101)).ok).toBe(false);
    expect(setBounds).not.toHaveBeenCalled();
    expect(chords).toEqual([]);
  });

  it('leaves no fitted window behind when the session ends or switches while a fit is running', async () => {
    const { manager, setBounds } = fakeFitManager();
    const h = makeHarness({ windowFitManager: manager });
    const start = async () => {
      const started = await h.controller.start(
        1,
        { ...DEFAULT_START, sourceId: 'window:101' },
        h.sink
      );
      if (!started.ok) throw new Error(started.error);
      return started.sessionId;
    };
    const first = await start();
    const fitting = h.controller.fitWindow(1, first, FIT_101);
    h.controller.stop(1, first);
    expect((await fitting).ok).toBe(false);
    expect(manager.hasFittedWindows()).toBe(false);

    const second = await start();
    setBounds.mockImplementationOnce(async (_target, rect) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return rect;
    });
    const slowFit = h.controller.fitWindow(1, second, FIT_101);
    const switched = h.controller.switchSource(1, second, 'display:1');
    await Promise.all([slowFit, switched]);
    expect(manager.hasFittedWindows()).toBe(false);
  });

  it('holds the foreground lease until the fitted window is back', async () => {
    const { manager, setBounds } = fakeFitManager();
    const h = makeHarness({ windowFitManager: manager });
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    await h.controller.fitWindow(1, started.sessionId, FIT_101);
    let finish = () => {};
    setBounds.mockImplementationOnce(
      (_target, rect) =>
        new Promise((resolve) => {
          finish = () => resolve(rect);
        })
    );
    h.controller.stop(1, started.sessionId);
    await vi.waitFor(() => expect(setBounds).toHaveBeenCalledTimes(2));
    expect(h.leases.holder('fg')).toBe(`remote-screen:${started.sessionId}`);
    finish();
    await vi.waitFor(() => expect(h.leases.holder('fg')).toBeUndefined());
  });

  describe('window fit on a virtual display', () => {
    async function setup() {
      const steps: string[] = [];
      const { manager, setBounds } = fakeFitManager();
      setBounds.mockImplementation(async (_target, rect) => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        steps.push('bounds');
        return rect;
      });
      const virtualDisplay = {
        isAvailable: async () => true,
        getState: () => ({
          active: true,
          supported: true,
          displayId: 9,
          sourceId: 'display:9',
          spec: null,
        }),
        moveWindowToVirtual: vi.fn(async () => {
          steps.push('move');
          return { ok: true as const };
        }),
        teardown: vi.fn(async () => {
          steps.push('evacuate');
        }),
      } as unknown as VirtualDisplayManager;
      const h = makeHarness({ windowFitManager: manager, virtualDisplay });
      const started = await h.controller.start(
        1,
        { ...DEFAULT_START, sourceId: 'window:101' },
        h.sink
      );
      if (!started.ok) throw new Error(started.error);
      expect((await h.controller.fitWindow(1, started.sessionId, FIT_101)).ok).toBe(true);
      steps.length = 0;
      return { h, steps, manager, sessionId: started.sessionId };
    }

    it('undoes the fit before the display goes away, on stop, quit and explicit removal', async () => {
      const stopped = await setup();
      stopped.h.controller.stop(1, stopped.sessionId);
      await stopped.h.controller.virtualDisplayClosing;
      expect(stopped.steps).toEqual(['bounds', 'evacuate']);

      const quit = await setup();
      quit.h.controller.dispose();
      await quit.h.controller.virtualDisplayClosing;
      expect(quit.steps).toEqual(['bounds', 'evacuate']);

      const removed = await setup();
      await removed.h.controller.destroyVirtualDisplay(1, removed.sessionId);
      expect(removed.steps).toEqual(['bounds', 'evacuate']);
    });

    it('undoes the fit before moving the window, so its real position is recorded', async () => {
      const { h, steps, manager, sessionId } = await setup();
      expect(await h.controller.moveWindowToVirtualDisplay(1, sessionId, 'window:101')).toEqual({
        ok: true,
      });
      expect(steps).toEqual(['bounds', 'move']);
      expect(manager.hasFittedWindows()).toBe(false);
    });
  });

  it('reports the restored window size after an explicit restore', async () => {
    const { manager } = fakeFitManager();
    const h = makeHarness({ windowFitManager: manager });
    const started = await h.controller.start(
      1,
      { ...DEFAULT_START, sourceId: 'window:101' },
      h.sink
    );
    if (!started.ok) throw new Error(started.error);
    await h.controller.fitWindow(1, started.sessionId, FIT_101);
    await h.controller.restoreWindows(1, started.sessionId);
    const updated = await h.controller.updateOptions(1, started.sessionId, {
      maxWidth: 1000,
      maxHeight: 1000,
      fps: 8,
      quality: 68,
    });
    expect(updated).toMatchObject({ ok: true, width: 1000, height: 600 });
  });
});

describe('RemoteScreenController virtual display', () => {
  function makeVirtualDisplay() {
    let active = false;
    let releaseTeardown = () => {};
    const manager: VirtualDisplayManager = {
      isAvailable: async () => true,
      getState: () => ({
        active,
        supported: true,
        displayId: active ? 99 : null,
        sourceId: active ? 'display:99' : null,
        spec: null,
      }),
      ensureDisplay: vi.fn(async () => {
        active = true;
        return {
          ok: true as const,
          displayId: 99,
          sourceId: 'display:99' as const,
          width: 430,
          height: 932,
        };
      }),
      moveWindowToVirtual: vi.fn(async () => ({ ok: true as const })),
      teardown: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            active = false;
            releaseTeardown = resolve;
          })
      ),
      recoverOnStartup: vi.fn(async () => ({
        recovered: false,
        restoredIds: [],
        skippedClosedIds: [],
        failedIds: [],
      })),
    };
    return { manager, finishTeardown: () => releaseTeardown() };
  }
  const VIEWPORT = { viewportWidth: 390, viewportHeight: 844 };

  it('removes the virtual display again when the view cannot switch to it', async () => {
    const vd = makeVirtualDisplay();
    const h = makeHarness({ virtualDisplay: vd.manager });
    const started = await h.controller.start(4, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    // 后端的显示器列表里没有 99：切源失败
    const ensured = h.controller.ensureVirtualDisplay(4, started.sessionId, VIEWPORT);
    await vi.waitFor(() => expect(vd.manager.teardown).toHaveBeenCalledTimes(1));
    vd.finishTeardown();
    expect((await ensured).ok).toBe(false);
    expect(vd.manager.getState().active).toBe(false);
  });

  it('refuses to move a password manager whose localized name hides it', async () => {
    const vd = makeVirtualDisplay();
    const h = makeHarness({ virtualDisplay: vd.manager });
    h.backend.appForTarget = vi.fn(async () => ({
      pid: 42,
      name: '钥匙串访问',
      bundleId: 'com.apple.keychainaccess',
      path: '/System/Applications/Utilities/Keychain Access.app',
    }));
    const started = await h.controller.start(4, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    await vd.manager.ensureDisplay(VIEWPORT);
    const moved = await h.controller.moveWindowToVirtualDisplay(4, started.sessionId, 'window:101');
    expect(moved.ok).toBe(false);
    expect(vd.manager.moveWindowToVirtual).not.toHaveBeenCalled();

    h.backend.appForTarget = vi.fn(async () => ({
      pid: 42,
      name: 'Code',
      bundleId: 'com.microsoft.VSCode',
      path: '/Applications/Visual Studio Code.app',
    }));
    expect(
      await h.controller.moveWindowToVirtualDisplay(4, started.sessionId, 'window:101')
    ).toEqual({ ok: true });
  });

  it('lets app quit wait for windows to return home, but never longer than the limit', async () => {
    const vd = makeVirtualDisplay();
    const h = makeHarness({ virtualDisplay: vd.manager });
    const started = await h.controller.start(4, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    await vd.manager.ensureDisplay(VIEWPORT);
    const step = virtualDisplayQuitDrainStep(h.controller, 20);
    expect(step.shouldWait()).toBe(false);

    h.controller.dispose();
    expect(step.shouldWait()).toBe(true);
    await step.wait();
    expect(step.shouldWait()).toBe(true);
    vd.finishTeardown();
    await vi.waitFor(() => expect(step.shouldWait()).toBe(false));
  });

  it('keeps the virtual display alive during a mobile suspend grace window and tears it down after expiry or takeover', async () => {
    vi.useFakeTimers();
    try {
      const vd = makeVirtualDisplay();
      const h = makeHarness({ virtualDisplay: vd.manager, virtualDisplaySuspendGraceMs: 60_000 });
      h.backend.displays = vi.fn(async () => [
        { id: '1', x: 0, y: 0, width: 1440, height: 900, primary: true },
        ...(vd.manager.getState().active
          ? [{ id: '99', x: 1440, y: 0, width: 430, height: 932, primary: false }]
          : []),
      ]);
      const started = await h.controller.start(4, DEFAULT_START, h.sink);
      if (!started.ok) throw new Error(started.error);
      const ensured = await h.controller.ensureVirtualDisplay(4, started.sessionId, VIEWPORT);
      expect(ensured.ok).toBe(true);

      // Mobile link suspended -> capture stops, virtual display stays alive within grace window
      h.controller.disconnectViewer(4, true);
      expect(vd.manager.teardown).not.toHaveBeenCalled();
      expect(vd.manager.getState().active).toBe(true);

      // Same viewer returns before grace expires -> cancels teardown and keeps virtual display
      await vi.advanceTimersByTimeAsync(30_000);
      const resumed = await h.controller.start(
        4,
        { ...DEFAULT_START, sourceId: 'display:99' },
        h.sink
      );
      expect(resumed.ok).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(vd.manager.teardown).not.toHaveBeenCalled();

      // Suspend again and wait past grace window -> virtual display tears down automatically
      h.controller.disconnectViewer(4, true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(vd.manager.teardown).toHaveBeenCalledTimes(1);
      vd.finishTeardown();
      await h.controller.virtualDisplayClosing;
      expect(vd.manager.getState().active).toBe(false);

      // Suspend and then another viewer connects -> tears down immediately before enumerating sources
      const started2 = await h.controller.start(4, DEFAULT_START, h.sink);
      if (!started2.ok) throw new Error(started2.error);
      await h.controller.ensureVirtualDisplay(4, started2.sessionId, VIEWPORT);
      h.controller.disconnectViewer(4, true);
      const otherViewer = h.controller.start(9, DEFAULT_START, h.sink);
      await vi.waitFor(() => expect(vd.manager.teardown).toHaveBeenCalledTimes(2));
      vd.finishTeardown();
      expect((await otherViewer).ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('when the computer is locked during remote control', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const HOUR = 3_600_000;
  const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  async function connected(overrides: Partial<RemoteScreenControllerDeps> = {}) {
    let awake = false;
    const h = makeHarness({ keepDisplayAwake: (on) => (awake = on), ...overrides });
    const start = async (viewerId = 1, opts: Partial<typeof DEFAULT_START> = {}) => {
      const pending = h.controller.start(viewerId, { ...DEFAULT_START, ...opts }, h.sink);
      await later(2_000);
      const res = await pending;
      if (!res.ok) throw new Error(res.error);
      return res.sessionId;
    };
    return {
      ...h,
      start,
      isAwake: () => awake,
      captures: () => vi.mocked(h.driver.start).mock.calls.map(([params]) => params),
      captureEnds: (sessionId: string, reason = 'source-ended') =>
        h.getDriverCallbacks()?.onSignal({ kind: 'stream-ended', sessionId, reason }),
      /** 手机眼下看到的状态 */
      phoneSees: () => {
        const last = h.events
          .filter((e) => e.kind === 'screen-lock' || e.kind === 'stopped' || e.kind === 'started')
          .at(-1);
        if (last?.kind === 'screen-lock') return last.locked ? 'locked' : 'live';
        return last?.kind === 'started' ? 'live' : last;
      },
    };
  }

  it.each(['the lock notice', 'the end of capture'])(
    'keeps the session when %s comes first, and picks the picture up after unlock',
    async (first) => {
      const h = await connected();
      const sessionId = await h.start(1, { sourceId: 'display:2' });
      if (first === 'the lock notice') {
        h.controller.onScreenLockChanged(true);
        h.captureEnds(sessionId);
      } else {
        h.captureEnds(sessionId);
        await later(300);
        h.controller.onScreenLockChanged(true);
      }
      await later(HOUR);
      expect(h.phoneSees()).toBe('locked');
      expect(h.controller.getActiveSessionId()).toBe(sessionId);
      expect(h.captures()).toHaveLength(1);

      h.controller.onScreenLockChanged(false);
      await later(0);
      expect(h.captures()).toHaveLength(2);
      expect(h.captures()[1]).toEqual(h.captures()[0]);
      expect(h.phoneSees()).toBe('live');
      await later(HOUR);
      expect(h.captures()).toHaveLength(2);
    }
  );

  it('reopens with the source and quality chosen while it was locked', async () => {
    const h = await connected();
    const sessionId = await h.start(1);
    h.controller.onScreenLockChanged(true);
    const picked = { maxWidth: 640, maxHeight: 480, fps: 24, quality: 90 };
    const relayLimit = REMOTE_SCREEN_RELAY_LIMIT;
    expect(await h.controller.switchSource(1, sessionId, 'window:101')).toMatchObject({ ok: true });
    expect(await h.controller.updateOptions(1, sessionId, { ...picked, relayLimit })).toMatchObject(
      { ok: true }
    );
    expect(h.driver.switchSource).not.toHaveBeenCalled();
    h.controller.onScreenLockChanged(false);
    await later(0);
    expect(h.captures()[1]).toEqual({
      sessionId,
      mediaSourceId: 'window:101:0',
      ...picked,
      relayLimit,
    });
  });

  it('tries again when the first captures after unlock are refused', async () => {
    const h = await connected();
    await h.start();
    h.controller.onScreenLockChanged(true);
    vi.mocked(h.driver.start).mockRejectedValueOnce(new Error('NotReadableError'));
    vi.mocked(h.driver.start).mockRejectedValueOnce(new Error('NotReadableError'));
    h.controller.onScreenLockChanged(false);
    await later(0);
    expect(h.phoneSees()).toBe('locked');
    await later(20_000);
    expect(h.phoneSees()).toBe('live');
    expect(h.captures()).toHaveLength(4);
  });

  it('follows a display that was re-enumerated with a new id while locked', async () => {
    const h = await connected();
    const sessionId = await h.start(1, { sourceId: 'display:2' });
    h.controller.onScreenLockChanged(true);
    vi.mocked(h.backend.displays).mockResolvedValue([
      { id: '64', x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 2 },
    ]);
    h.controller.onScreenLockChanged(false);
    await later(0);
    expect(h.phoneSees()).toBe('live');
    expect(h.controller.getActiveSessionId()).toBe(sessionId);
    expect(h.captures()).toHaveLength(2);
    expect(h.captures()[1]).toMatchObject({ sessionId, mediaSourceId: 'screen:64:0' });
    expect(h.events).toContainEqual(
      expect.objectContaining({
        kind: 'source-changed',
        sessionId,
        sourceId: 'display:64',
      })
    );
  });

  it('times out a stuck capture start and retries instead of staying locked forever', async () => {
    const h = await connected();
    await h.start();
    h.controller.onScreenLockChanged(true);
    vi.mocked(h.driver.start).mockImplementationOnce(() => new Promise<void>(() => {}));
    h.controller.onScreenLockChanged(false);
    await later(20_000);
    expect(h.driver.cancelStart).toHaveBeenCalled();
    expect(h.phoneSees()).toBe('live');
    expect(h.captures()).toHaveLength(3);
  });

  it('backs off between recovery attempts and stops at the retry cap', async () => {
    const h = await connected();
    await h.start();
    h.controller.onScreenLockChanged(true);
    const startsAt: number[] = [];
    vi.mocked(h.driver.start).mockImplementation(async () => {
      startsAt.push(Date.now());
      throw new Error('NotReadableError');
    });
    h.controller.onScreenLockChanged(false);
    await later(HOUR);
    expect(h.phoneSees()).toMatchObject({ reason: 'resume-failed', detail: 'error' });
    expect(startsAt).toHaveLength(7);
    const gaps = startsAt.slice(1).map((at, index) => at - startsAt[index]);
    expect(gaps[gaps.length - 1]).toBeGreaterThan(gaps[0]);
    await later(HOUR);
    expect(startsAt).toHaveLength(7);
  });

  it('answers a state resync request with the current lock state', async () => {
    const h = await connected();
    const sessionId = await h.start();
    h.controller.onScreenLockChanged(true);
    const lockedEvents = () =>
      h.events.filter((event) => event.kind === 'screen-lock' && event.sessionId === sessionId);
    const lockedBefore = lockedEvents().length;
    expect(
      await h.controller.signal(1, {
        kind: 'request-screen-state',
        sessionId,
      })
    ).toEqual({ ok: true });
    expect(lockedEvents()).toHaveLength(lockedBefore + 1);
    expect(lockedEvents().at(-1)).toMatchObject({ locked: true });

    h.controller.onScreenLockChanged(false);
    await later(0);
    const liveBefore = lockedEvents().length;
    expect(
      await h.controller.signal(1, {
        kind: 'request-screen-state',
        sessionId,
      })
    ).toEqual({ ok: true });
    expect(lockedEvents()).toHaveLength(liveBefore + 1);
    expect(lockedEvents().at(-1)).toMatchObject({ locked: false });
  });

  it('gives up after a few tries and says why', async () => {
    const h = await connected();
    await h.start();
    h.controller.onScreenLockChanged(true);
    vi.mocked(h.driver.start).mockRejectedValue(new Error('/Users/someone/secret'));
    h.controller.onScreenLockChanged(false);
    await later(HOUR);
    expect(h.phoneSees()).toMatchObject({ reason: 'resume-failed', detail: 'error' });
    expect(h.captures().length).toBeLessThanOrEqual(8);
    expect(h.isAwake()).toBe(false);
  });

  it('names a window that was closed or a permission that was taken away meanwhile', async () => {
    const h = await connected();
    await h.start(1, { sourceId: 'window:101' });
    h.controller.onScreenLockChanged(true);
    vi.mocked(h.backend.windows).mockResolvedValue([]);
    h.controller.onScreenLockChanged(false);
    await later(HOUR);
    expect(h.phoneSees()).toMatchObject({ reason: 'resume-failed', detail: 'source-not-found' });

    await h.start();
    h.controller.onScreenLockChanged(true);
    const caps = await h.backend.capabilities();
    vi.mocked(h.backend.capabilities).mockResolvedValue({
      ...caps,
      capture: false,
      capturePermission: 'denied',
    });
    h.setPermissionGranted(false);
    h.controller.onScreenLockChanged(false);
    await later(HOUR);
    expect(h.phoneSees()).toMatchObject({ reason: 'resume-failed', detail: 'permission-denied' });
  });

  it('stops trying when it is locked again before the picture is back', async () => {
    const h = await connected();
    await h.start();
    h.controller.onScreenLockChanged(true);
    vi.mocked(h.driver.start).mockRejectedValueOnce(new Error('denied'));
    h.controller.onScreenLockChanged(false);
    await later(0);
    h.controller.onScreenLockChanged(true);
    await later(HOUR);
    expect(h.captures()).toHaveLength(2);
    expect(h.phoneSees()).toBe('locked');
    h.controller.onScreenLockChanged(false);
    await later(0);
    expect(h.phoneSees()).toBe('live');
  });

  it('lets a phone in while locked without asking for a capture, then starts after unlock', async () => {
    const resolveMediaSourceId = vi.fn(async () => 'screen:1:0');
    const h = await connected({ resolveMediaSourceId });
    h.controller.onScreenLockChanged(true);
    await h.start();
    expect(h.phoneSees()).toBe('locked');
    // 断线重连：旧观看端走了，新的一条连上来
    h.controller.disconnectViewer(1, true);
    await h.start(2, { sourceId: 'display:2' });
    expect(h.phoneSees()).toBe('locked');
    await later(HOUR);
    expect(h.captures()).toHaveLength(0);
    expect(resolveMediaSourceId).not.toHaveBeenCalled();

    h.controller.onScreenLockChanged(false);
    await later(0);
    expect(h.phoneSees()).toBe('live');
    expect(h.captures()).toHaveLength(1);
  });

  it('treats a start refused by the lock as locked, whichever is noticed first', async () => {
    const h = await connected();
    vi.mocked(h.driver.start).mockRejectedValueOnce(new Error('denied'));
    const pending = h.controller.start(1, DEFAULT_START, h.sink);
    await later(300);
    h.controller.onScreenLockChanged(true);
    await later(2_000);
    expect(await pending).toMatchObject({ ok: true });
    expect(h.phoneSees()).toBe('locked');
    h.controller.onScreenLockChanged(false);
    await later(0);
    expect(h.phoneSees()).toBe('live');
  });

  it.each(['the user disconnects', 'the desktop disconnects it', 'control is switched off'])(
    'does not come back after unlock once %s',
    async (how) => {
      const h = await connected();
      const sessionId = await h.start();
      h.controller.onScreenLockChanged(true);
      if (how === 'the user disconnects') h.controller.stop(1, sessionId);
      else if (how === 'the desktop disconnects it') h.clickBannerDisconnect();
      else h.controller.onEnabledChanged(false);
      h.controller.onScreenLockChanged(false);
      await later(HOUR);
      expect(h.captures()).toHaveLength(1);
      expect(h.controller.getActiveSessionId()).toBeNull();
    }
  );

  it.each(['source-ended', 'track-ended', 'crashed'])(
    'still reports a real capture failure (%s) as an error',
    async (reason) => {
      const h = await connected();
      const sessionId = await h.start();
      h.captureEnds(sessionId, reason);
      await later(2_000);
      expect(h.phoneSees()).toMatchObject({ reason: 'error', detail: reason });
      h.controller.onScreenLockChanged(true);
      h.controller.onScreenLockChanged(false);
      await later(HOUR);
      expect(h.captures()).toHaveLength(1);
    }
  );

  it('recovers seamlessly onto the replacement primary display when a display hot-swap triggers source-ended', async () => {
    const h = await connected();
    const sessionId = await h.start();
    // Simulate another remote tool (e.g. GameViewer/UU virtual display) replacing the active display.
    vi.mocked(h.backend.displays).mockResolvedValue([
      { id: '64', x: 0, y: 0, width: 2614, height: 1640, scaleFactor: 2 },
    ]);
    h.captureEnds(sessionId, 'source-ended');
    await later(2_000);
    expect(h.controller.getActiveSessionId()).toBe(sessionId);
    expect(h.phoneSees()).toBe('live');
    expect(h.captures()).toHaveLength(2);
    expect(h.captures()[1]).toMatchObject({ sessionId, mediaSourceId: 'screen:64:0' });
    expect(h.events).toContainEqual(
      expect.objectContaining({
        kind: 'source-changed',
        sessionId,
        sourceId: 'display:64',
      })
    );
  });

  it('sends no input while locked, and never replays it after unlock', async () => {
    const h = await connected();
    const sessionId = await h.start();
    let finishFirst = () => {};
    vi.mocked(h.backend.typeText).mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishFirst = resolve))
    );
    const type = (text: string) => h.controller.input(1, sessionId, { kind: 'text', text });
    const first = type('a');
    const queued = type('b');
    await later(0);
    h.controller.onScreenLockChanged(true);
    expect(await Promise.race([type('c'), later(1).then(() => 'waiting')])).toBe('waiting');
    h.controller.onScreenLockChanged(false);
    await later(0);
    finishFirst();
    await first;
    expect(await queued).toMatchObject({ ok: false, code: 'screen-locked' });
    await later(HOUR);
    expect(vi.mocked(h.backend.typeText).mock.calls.map(([, text]) => text)).toEqual(['a']);
    expect(await type('d')).toEqual({ ok: true });
  });

  it('presses no keys to undo a fitted window when the session ends while locked', async () => {
    const h = await connected();
    const sessionId = await h.start(1, { sourceId: 'window:101' });
    const fit = { sourceId: 'window:101', aspectWidth: 9, aspectHeight: 16, zoomSteps: 1 };
    expect(await h.controller.fitWindow(1, sessionId, fit)).toMatchObject({ zoomSteps: 1 });
    const pressed = vi.mocked(h.backend.keyChord).mock.calls.length;
    expect(pressed).toBe(1);
    h.controller.onScreenLockChanged(true);
    h.controller.stop(1, sessionId);
    await later(HOUR);
    expect(h.backend.keyChord).toHaveBeenCalledTimes(pressed);
  });

  it('keeps the display awake only for as long as a session lasts', async () => {
    const h = await connected({ idleTimeoutMs: 300_000 });
    expect(h.isAwake()).toBe(false);
    const sessionId = await h.start();
    expect(h.isAwake()).toBe(true);
    h.controller.stop(1, sessionId);
    expect(h.isAwake()).toBe(false);

    await h.start();
    h.controller.disconnectViewer(1, true);
    expect(h.isAwake()).toBe(false);

    await h.start();
    h.controller.onScreenLockChanged(true);
    expect(h.isAwake()).toBe(true);
    await later(300_000);
    expect(h.isAwake()).toBe(false);
    h.controller.onScreenLockChanged(false);

    await h.start();
    h.controller.dispose();
    expect(h.isAwake()).toBe(false);

    vi.mocked(h.driver.start).mockRejectedValueOnce(new Error('no'));
    await expect(h.start()).rejects.toThrow('no');
    expect(h.isAwake()).toBe(false);
  });

  it('logs why a session paused or ended, without the raw error', async () => {
    const h = await connected();
    await h.start();
    h.controller.onScreenLockChanged(true);
    vi.mocked(h.driver.start).mockRejectedValue(new Error('/Users/someone/secret'));
    h.controller.onScreenLockChanged(false);
    await later(HOUR);
    const log = vi.mocked(console.log).mock.calls.flat().join('\n');
    expect(log).toContain('paused');
    expect(log).toContain('resume-failed');
    expect(log).not.toContain('secret');
  });

  it('pushes the host cursor shape while controlling, and only when it changes', async () => {
    let shape: RemoteScreenCursorShape = 'default';
    const read = vi.fn(() => shape);
    const h = await connected({ readCursorShape: read });
    const sessionId = await h.start();
    const shapes = () =>
      h.events.flatMap((e) =>
        e.kind === 'cursor-shape' && e.sessionId === sessionId ? [e.shape] : []
      );

    expect(shapes()).toEqual(['default']);
    await later(600);
    expect(shapes()).toEqual(['default']);

    shape = 'text';
    await later(120);
    expect(shapes()).toEqual(['default', 'text']);
    shape = 'pointer';
    await later(120);
    expect(shapes()).toEqual(['default', 'text', 'pointer']);

    h.controller.stop(1, sessionId);
    const readsAtStop = read.mock.calls.length;
    shape = 'wait';
    await later(600);
    expect(shapes()).toEqual(['default', 'text', 'pointer']);
    // 会话结束后连原生查询也不该再跑
    expect(read.mock.calls.length).toBe(readsAtStop);
  });

  it('stops watching the cursor while the screen is locked and reads it again on unlock', async () => {
    let shape: RemoteScreenCursorShape = 'default';
    const read = vi.fn(() => shape);
    const h = await connected({ readCursorShape: read });
    await h.start();
    const shapes = () => h.events.flatMap((e) => (e.kind === 'cursor-shape' ? [e.shape] : []));

    expect(shapes()).toEqual(['default']);
    h.controller.onScreenLockChanged(true);
    await later(120);
    const readsAtLock = read.mock.calls.length;
    shape = 'text';
    await later(600);
    expect(shapes()).toEqual(['default']);
    expect(read.mock.calls.length).toBe(readsAtLock);

    h.controller.onScreenLockChanged(false);
    await later(0);
    expect(shapes()).toEqual(['default', 'text']);
  });
});

describe('RemoteScreenController tapped input', () => {
  const NO = { editable: false };
  const YES = { editable: true };
  const TAP = { kind: 'tap', fx: 0.5, fy: 0.5 } as const;

  async function live(inputAt?: DesktopBackend['inputAt'], viewer = 7) {
    const h = makeHarness();
    h.backend.inputAt = inputAt;
    const started = await h.controller.start(viewer, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    return {
      ...h,
      send: (command: RemoteScreenInputCommand) =>
        h.controller.input(viewer, started.sessionId, command),
      ask: (who = viewer, sid = started.sessionId) => h.controller.tappedInput(who, sid),
    };
  }

  it('checks the spot the phone tapped, and only says yes or no', async () => {
    const inputAt = vi.fn(async () => true);
    const h = await live(inputAt);
    await h.send(TAP);
    expect(await h.ask()).toEqual(YES);
    expect(inputAt).toHaveBeenCalledWith({ x: 960, y: 540 });
    await h.send({ ...TAP, kind: 'doubleTap' });
    expect(await h.ask()).toEqual(YES);
  });

  it('ignores focus the phone did not cause', async () => {
    const inputAt = vi.fn(async () => true);
    const h = await live(inputAt);
    expect(await h.ask()).toEqual(NO);
    for (const command of [
      { kind: 'rightClick', fx: 0.5, fy: 0.5 },
      { kind: 'scroll', fx: 0.5, fy: 0.5, dx: 0, dy: 10 },
      { kind: 'move', fx: 0.5, fy: 0.5 },
      { kind: 'key', key: 'Tab' },
    ] as const) {
      await h.send(TAP);
      await h.send(command);
      expect(await h.ask(), command.kind).toEqual(NO);
    }
    expect(inputAt).not.toHaveBeenCalled();
  });

  it('does not count a tap the computer refused', async () => {
    const h = await live(vi.fn(async () => true));
    vi.mocked(h.backend.click).mockRejectedValueOnce(new Error('refused'));
    expect(await h.send(TAP)).toMatchObject({ ok: false });
    expect(await h.ask()).toEqual(NO);
  });

  it('answers only the phone that is in control', async () => {
    const h = await live(vi.fn(async () => true));
    await h.send(TAP);
    expect(await h.ask(8)).toEqual(NO);
    expect(await h.ask(7, 'someone-else')).toEqual(NO);
    h.setEnabled(false);
    expect(await h.ask()).toEqual(NO);
  });

  it('stays quiet when the computer cannot tell', async () => {
    const windows = await live(undefined);
    await windows.send(TAP);
    expect(await windows.ask()).toEqual(NO);

    const failing = await live(async () => {
      throw new Error('no permission');
    });
    await failing.send(TAP);
    expect(await failing.ask()).toEqual(NO);
  });

  it('gives up on a stuck app quickly, without piling up checks or holding back taps', async () => {
    vi.useFakeTimers();
    try {
      const inputAt = vi.fn(() => new Promise<boolean>(() => {}));
      const h = await live(inputAt);
      await h.send(TAP);
      const answers = Promise.all([h.ask(), h.ask()]);
      expect(await h.send({ kind: 'text', text: 'a' })).toEqual({ ok: true });
      await h.send(TAP);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await answers).toEqual([NO, NO]);
      expect(inputAt).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('checks nothing from the lock until the picture is back, then works again', async () => {
    const inputAt = vi.fn(async () => true);
    const h = await live(inputAt);
    let clicked: () => void = () => {};
    vi.mocked(h.backend.click).mockImplementationOnce(
      () => new Promise((resolve) => (clicked = () => resolve(undefined)))
    );
    const slowTap = h.send(TAP);
    await vi.waitFor(() => expect(h.backend.click).toHaveBeenCalled());
    h.controller.onScreenLockChanged(true);
    clicked();
    await slowTap;
    expect(await h.ask()).toEqual(NO);

    let reopened: () => void = () => {};
    vi.mocked(h.driver.start).mockImplementationOnce(
      () => new Promise((resolve) => (reopened = () => resolve(undefined)))
    );
    h.controller.onScreenLockChanged(false);
    await vi.waitFor(() => expect(h.driver.start).toHaveBeenCalledTimes(2));
    expect(await h.ask()).toEqual(NO);
    expect(inputAt).not.toHaveBeenCalled();

    reopened();
    await vi.waitFor(() =>
      expect(h.events.at(-1)).toMatchObject({ kind: 'screen-lock', locked: false })
    );
    await h.send(TAP);
    expect(await h.ask()).toEqual(YES);
  });

  it('forgets a tap made before the lock', async () => {
    const h = await live(async () => true);
    await h.send(TAP);
    h.controller.onScreenLockChanged(true);
    h.controller.onScreenLockChanged(false);
    await vi.waitFor(() =>
      expect(h.events.at(-1)).toMatchObject({ kind: 'screen-lock', locked: false })
    );
    expect(await h.ask()).toEqual(NO);
  });

  it('drops an answer that arrives after the phone moved on', async () => {
    let answer: (value: boolean) => void = () => {};
    const h = await live(() => new Promise((resolve) => (answer = resolve)));
    await h.send(TAP);
    const asked = h.ask();
    await h.send({ kind: 'scroll', fx: 0.5, fy: 0.5, dx: 0, dy: 10 });
    answer(true);
    expect(await asked).toEqual(NO);
  });
});

describe('lock screen picture while the computer is locked', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  function makeFakePreview() {
    let handlers:
      | {
          onFrame: (frame: {
            seq: number;
            data: string;
            width: number;
            height: number;
            ts: number;
          }) => void;
          onUnavailable: (needsReinstall?: boolean) => void;
        }
      | undefined;
    let seq = 0;
    const source = {
      start: vi.fn((_opts: unknown, next: typeof handlers) => {
        handlers = next;
        seq = 0;
      }),
      stop: vi.fn(() => {
        handlers = undefined;
      }),
    };
    return {
      source,
      frame(data = 'LOCKFRAME', width = 1280, height = 800) {
        seq += 1;
        handlers?.onFrame({ seq, data, width, height, ts: 1 });
      },
      fail(needsReinstall?: boolean) {
        handlers?.onUnavailable(needsReinstall);
      },
      started: () => handlers !== undefined,
    };
  }

  async function lockedConnection(
    options: {
      lockView?: boolean;
      preview?: ReturnType<typeof makeFakePreview>;
      withPreview?: boolean;
      overrides?: Partial<RemoteScreenControllerDeps>;
    } = {}
  ) {
    let lockView = options.lockView ?? true;
    let awake = false;
    const preview = options.preview ?? makeFakePreview();
    const createLockPreview = vi.fn(() => preview.source);
    const h = makeHarness({
      isLockViewEnabled: () => lockView,
      ...(options.withPreview === false ? {} : { createLockPreview }),
      keepDisplayAwake: (on) => (awake = on),
      ...options.overrides,
    });
    const start = async (viewerId = 1, opts: Partial<typeof DEFAULT_START> = {}) => {
      const pending = h.controller.start(viewerId, { ...DEFAULT_START, ...opts }, h.sink);
      await later(2_000);
      const res = await pending;
      if (!res.ok) throw new Error(res.error);
      return res.sessionId;
    };
    const lock = (value: boolean) => {
      h.controller.onScreenLockChanged(value);
    };
    return {
      ...h,
      preview,
      createLockPreview,
      start,
      lock,
      setLockView: (value: boolean) => {
        lockView = value;
        h.controller.onLockViewEnabledChanged(value);
      },
      previewEvents: () => h.events.filter((event) => event.kind === 'screen-lock-preview'),
      previewFrames: () => h.frames.filter((frame) => frame.data.startsWith('LOCKFRAME')),
      lockEvents: () => h.events.filter((event) => event.kind === 'screen-lock'),
      captures: () => vi.mocked(h.driver.start).mock.calls.map(([params]) => params),
      isAwake: () => awake,
    };
  }

  it('streams lock screen frames on the existing frame channel and restores the normal stream after unlock', async () => {
    const h = await lockedConnection();
    const sessionId = await h.start(1, { sourceId: 'display:2' });
    h.lock(true);
    expect(h.lockEvents().at(-1)).toMatchObject({ locked: true });
    expect(h.createLockPreview).toHaveBeenCalledTimes(1);
    expect(h.preview.source.start).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        displayId: '2',
        maxWidth: DEFAULT_START.maxWidth,
        maxHeight: DEFAULT_START.maxHeight,
        quality: DEFAULT_START.quality,
      }),
      expect.any(Object)
    );

    h.preview.frame('LOCKFRAME-1');
    expect(h.previewEvents()).toEqual([{ kind: 'screen-lock-preview', sessionId, active: true }]);
    expect(h.previewFrames()).toEqual([
      expect.objectContaining({
        sessionId,
        seq: 1,
        sourceId: 'display:2',
        mimeType: 'image/jpeg',
        data: 'LOCKFRAME-1',
        width: 1280,
        height: 800,
      }),
    ]);
    // 慢网：上一张没确认就不发下一张；手机一直不确认也不会停死
    h.preview.frame('LOCKFRAME-2');
    expect(h.previewFrames()).toHaveLength(1);
    h.controller.ack(1, sessionId, 1);
    h.preview.frame('LOCKFRAME-3');
    await later(4_000);
    h.preview.frame('LOCKFRAME-4');
    expect(h.previewFrames().map((frame) => frame.seq)).toEqual([1, 3, 4]);
    expect(h.captures()).toHaveLength(1);

    h.lock(false);
    expect(h.preview.source.stop).toHaveBeenCalledTimes(1);
    expect(h.previewEvents().at(-1)).toEqual({
      kind: 'screen-lock-preview',
      sessionId,
      active: false,
    });
    h.preview.frame('LOCKFRAME-late');
    expect(h.previewFrames()).toHaveLength(3);
    await later(0);
    expect(h.captures()).toHaveLength(2);
    expect(h.lockEvents().at(-1)).toMatchObject({ locked: false });
    expect(h.isAwake()).toBe(true);
  });

  it('keeps the plain locked notice when the switch is off, on hosts without a preview, or before opening a session', async () => {
    const off = await lockedConnection({ lockView: false });
    await off.start();
    off.lock(true);
    off.preview.frame('LOCKFRAME-1');
    expect(off.createLockPreview).not.toHaveBeenCalled();
    expect(off.previewFrames()).toEqual([]);
    expect(off.previewEvents()).toEqual([]);
    expect(off.lockEvents().at(-1)).toMatchObject({ locked: true });

    const unsupported = await lockedConnection({ withPreview: false });
    await unsupported.start();
    unsupported.lock(true);
    expect(unsupported.previewFrames()).toEqual([]);
    expect(unsupported.previewEvents()).toEqual([]);
    expect(unsupported.lockEvents().at(-1)).toMatchObject({ locked: true });
  });

  describe('tells the phone what to set up on the computer', () => {
    const windows = { lockViewSetup: () => 'turn-on-approve' as const };

    it.each(['turn-on', 'turn-on-approve'] as const)(
      'switch off: %s, whether the phone was there before the lock or comes later',
      async (setup) => {
        for (const lockedFirst of [false, true]) {
          const h = await lockedConnection({
            lockView: false,
            overrides: { lockViewSetup: () => setup },
          });
          if (lockedFirst) h.lock(true);
          const sessionId = await h.start();
          if (!lockedFirst) h.lock(true);
          expect(h.lockEvents()).toEqual([{ kind: 'screen-lock', sessionId, locked: true, setup }]);
          h.lock(false);
          await later(0);
          expect(h.lockEvents().at(-1)).toEqual({ kind: 'screen-lock', sessionId, locked: false });
        }
      }
    );

    it('says to reinstall only when the component needs it, not when a picture just fails', async () => {
      const h = await lockedConnection({ overrides: windows });
      const sessionId = await h.start();
      h.lock(true);
      expect(h.lockEvents()).toEqual([{ kind: 'screen-lock', sessionId, locked: true }]);
      h.preview.fail(true);
      expect(h.lockEvents().at(-1)).toEqual({
        kind: 'screen-lock',
        sessionId,
        locked: true,
        setup: 'reinstall',
      });

      const flaky = await lockedConnection({ overrides: windows });
      await flaky.start();
      flaky.lock(true);
      flaky.preview.fail();
      expect(flaky.lockEvents()).toHaveLength(1);
      expect(flaky.lockEvents()[0]).not.toHaveProperty('setup');
    });

    it('says nothing on computers that cannot show the lock screen', async () => {
      const linux = await lockedConnection({ lockView: false, withPreview: false });
      await linux.start();
      linux.lock(true);
      // 没带组件的 Windows 版：设置里没有开关，也没有「重新安装」
      const bare = await lockedConnection({ overrides: { lockViewSetup: () => undefined } });
      await bare.start();
      bare.lock(true);
      bare.preview.fail(true);
      for (const h of [linux, bare]) {
        expect(h.lockEvents()).toHaveLength(1);
        expect(h.lockEvents()[0]).not.toHaveProperty('setup');
      }
    });

    it('follows the switch while the computer stays locked', async () => {
      const h = await lockedConnection({ overrides: windows });
      await h.start();
      h.lock(true);
      h.preview.frame('LOCKFRAME-1');
      h.setLockView(false);
      expect(h.lockEvents().at(-1)).toMatchObject({ locked: true, setup: 'turn-on-approve' });
      h.setLockView(true);
      expect(h.lockEvents().at(-1)).not.toHaveProperty('setup');
    });
  });

  it('starts the lock picture for a phone that connects while the computer is already locked', async () => {
    const h = await lockedConnection();
    h.lock(true);
    const sessionId = await h.start();
    expect(h.preview.source.start).toHaveBeenCalledTimes(1);
    expect(h.lockEvents().at(-1)).toMatchObject({ locked: true });
    h.preview.frame('LOCKFRAME-1');
    expect(h.previewEvents().at(-1)).toEqual({
      kind: 'screen-lock-preview',
      sessionId,
      active: true,
    });
    expect(h.previewFrames()).toHaveLength(1);
  });

  it('falls back to the locked notice when capture fails, and stops on a late frame after failure', async () => {
    const h = await lockedConnection();
    const sessionId = await h.start();
    h.lock(true);
    h.preview.frame('LOCKFRAME-1');
    h.preview.fail();
    expect(h.preview.source.stop).toHaveBeenCalledTimes(1);
    expect(h.previewEvents()).toEqual([
      { kind: 'screen-lock-preview', sessionId, active: true },
      { kind: 'screen-lock-preview', sessionId, active: false },
    ]);
    expect(h.controller.getActiveSessionId()).toBe(sessionId);
    expect(h.lockEvents().at(-1)).toMatchObject({ locked: true });
    h.preview.frame('LOCKFRAME-after');
    expect(h.previewFrames()).toHaveLength(1);

    const beforeFirst = await lockedConnection();
    await beforeFirst.start();
    beforeFirst.lock(true);
    beforeFirst.preview.fail();
    expect(beforeFirst.previewEvents()).toEqual([]);
    expect(beforeFirst.controller.getActiveSessionId()).not.toBeNull();
  });

  it('turns the lock picture off and on when the setting changes while locked', async () => {
    const h = await lockedConnection();
    const sessionId = await h.start();
    h.lock(true);
    h.preview.frame('LOCKFRAME-1');
    h.setLockView(false);
    expect(h.preview.source.stop).toHaveBeenCalledTimes(1);
    expect(h.previewEvents().at(-1)).toEqual({
      kind: 'screen-lock-preview',
      sessionId,
      active: false,
    });
    h.preview.frame('LOCKFRAME-off');
    expect(h.previewFrames()).toHaveLength(1);

    h.setLockView(true);
    expect(h.preview.source.start).toHaveBeenCalledTimes(2);
    h.preview.frame('LOCKFRAME-2');
    expect(h.previewFrames().map((frame) => frame.seq)).toEqual([1, 1]);
    expect(h.previewEvents().at(-1)).toEqual({
      kind: 'screen-lock-preview',
      sessionId,
      active: true,
    });
  });

  it('never logs or stores the lock picture', async () => {
    const h = await lockedConnection();
    await h.start();
    h.lock(true);
    h.preview.frame('LOCKFRAME-secret-picture');
    const log = vi.mocked(console.log).mock.calls.flat().join('\n');
    expect(log).not.toContain('LOCKFRAME-secret-picture');
    expect(JSON.stringify(h.events)).not.toContain('LOCKFRAME-secret-picture');
  });
});

describe('lock screen password input', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    rmSync(path.join(ledgerDir, 'lock-input.json'), { force: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeLockHarness(overrides: Partial<RemoteScreenControllerDeps> = {}) {
    let inputEnabled = true;
    let viewEnabled = true;
    let now = 1_000_000;
    let previewHandlers:
      | {
          onFrame: (frame: {
            seq: number;
            data: string;
            width: number;
            height: number;
            ts: number;
          }) => void;
        }
      | undefined;
    const previewSource = {
      start: vi.fn((_opts: unknown, next: typeof previewHandlers) => {
        previewHandlers = next;
      }),
      stop: vi.fn(() => {
        previewHandlers = undefined;
      }),
    };
    const h = makeHarness({
      isLockViewEnabled: () => viewEnabled,
      isLockInputEnabled: () => inputEnabled,
      createLockPreview: () => previewSource,
      lockInputLedgerPath: () => path.join(ledgerDir, 'lock-input.json'),
      now: () => now,
      keepDisplayAwake: () => {},
      ...overrides,
    });
    const start = async (viewerId = 1) => {
      const res = await h.controller.start(viewerId, DEFAULT_START, h.sink);
      if (!res.ok) throw new Error(res.error);
      return res.sessionId;
    };
    const lock = (announce = true) => {
      h.controller.onScreenLockChanged(true);
      if (announce) {
        previewHandlers?.onFrame({ seq: 1, data: 'LOCK', width: 1280, height: 800, ts: 1 });
      }
    };
    const unlock = () => h.controller.onScreenLockChanged(false);
    const input = (
      command: RemoteScreenLockInputCommand,
      viewerId = 1,
      sessionId = h.controller.getActiveSessionId()
    ) => {
      if (!sessionId) throw new Error('No active session');
      return h.controller.lockInput(viewerId, sessionId, command);
    };
    return {
      ...h,
      previewSource,
      start,
      lock,
      unlock,
      input,
      announce: () =>
        previewHandlers?.onFrame({ seq: 1, data: 'LOCK', width: 1280, height: 800, ts: 1 }),
      setInputEnabled: (on: boolean) => {
        inputEnabled = on;
        h.controller.onLockInputEnabledChanged();
      },
      setViewEnabled: (on: boolean) => {
        viewEnabled = on;
      },
      setNow: (next: number) => {
        now = next;
      },
      lockInputEvents: () => h.events.filter((event) => event.kind === 'screen-lock-input'),
    };
  }

  describe('with the Windows lock screen service', () => {
    const enter = { kind: 'key', key: 'Enter' } as const;
    const a = { kind: 'text', text: 'a' } as const;
    function windows(answer: () => LockKeyResult | Promise<LockKeyResult>) {
      const pressLockKey = vi.fn(async () => answer());
      return { ...makeLockHarness({ pressLockKey }), pressLockKey };
    }

    it('keys go only to the service, never through the backend the AI tools use', async () => {
      const h = windows(() => ({ sent: true, allowance: { attemptsRemaining: 2 } }));
      await h.start();
      h.lock();
      expect(await h.input(a)).toEqual({ ok: true, attemptsRemaining: 2 });
      expect(await h.input(enter)).toEqual({ ok: true, attemptsRemaining: 2 });
      expect(h.pressLockKey).toHaveBeenCalledTimes(2);
      expect(h.backend.typeText).not.toHaveBeenCalled();
      expect(h.backend.keyChord).not.toHaveBeenCalled();
    });

    it('the phone sees the count the service keeps, until the computer unlocks', async () => {
      const h = windows(() => ({
        sent: false,
        allowance: { attemptsRemaining: 0, retryAfterMs: 120_000 },
      }));
      await h.start();
      h.lock();
      expect(await h.input(a)).toMatchObject({
        ok: false,
        code: 'lock-input-limited',
        attemptsRemaining: 0,
        retryAfterMs: 120_000,
      });
      // 冷却中不再去问服务
      expect(await h.input(enter)).toMatchObject({ code: 'lock-input-limited' });
      expect(h.pressLockKey).toHaveBeenCalledTimes(1);
      h.unlock();
      h.lock();
      await h.input(enter);
      expect(h.pressLockKey).toHaveBeenCalledTimes(2);
    });

    it('an answer that arrives after the unlock does not bring the old count back', async () => {
      let answer: (result: LockKeyResult) => void = () => {};
      const h = windows(
        () =>
          new Promise<LockKeyResult>((resolve) => {
            answer = resolve;
          })
      );
      await h.start();
      h.lock();
      const pressed = h.input(enter);
      await vi.waitFor(() => expect(h.pressLockKey).toHaveBeenCalled());
      h.unlock();
      answer({ sent: true, allowance: { attemptsRemaining: 0, retryAfterMs: 300_000 } });
      expect(await pressed).toEqual({ ok: true, attemptsRemaining: 3 });
    });

    it('reports a dropped key instead of pretending it arrived', async () => {
      const h = windows(() => ({ sent: false }));
      await h.start();
      h.lock();
      expect(await h.input(a)).toMatchObject({
        ok: false,
        code: 'lock-input-dropped',
        attemptsRemaining: 3,
      });
    });
  });

  it('passes every key on as pressed, without asking what has the focus', async () => {
    const h = makeLockHarness();
    await h.start();
    h.lock();
    for (const command of [
      { kind: 'key', key: 'Escape' },
      { kind: 'text', text: 'a' },
      { kind: 'key', key: 'b', modifiers: ['shift'] },
      { kind: 'key', key: 'Backspace' },
      { kind: 'key', key: 'Enter' },
    ] satisfies RemoteScreenLockInputCommand[]) {
      expect(await h.input(command)).toMatchObject({ ok: true });
    }
    expect(vi.mocked(h.backend.typeText).mock.calls.map(([, text]) => text)).toEqual(['a']);
    expect(vi.mocked(h.backend.keyChord).mock.calls.map(([, keys]) => keys)).toEqual([
      ['Escape'],
      ['shift', 'b'],
      ['Backspace'],
      ['Enter'],
    ]);
    expect(h.backend.axFocused).not.toHaveBeenCalled();
    expect(h.backend.appForDesktopInput).not.toHaveBeenCalled();
  });

  it('sends nothing when a switch is off, the screen is not locked, or someone else asks', async () => {
    const h = makeLockHarness();
    const sessionId = await h.start();
    const key = { kind: 'text', text: 'a' } as const;
    expect(await h.input(key)).toMatchObject({ ok: false, code: 'lock-input-dropped' });
    h.lock();
    h.setInputEnabled(false);
    expect(await h.input(key)).toMatchObject({ ok: false, code: 'disabled' });
    h.setInputEnabled(true);
    h.setViewEnabled(false);
    expect(await h.input(key)).toMatchObject({ ok: false, code: 'disabled' });
    h.setViewEnabled(true);
    expect(await h.input(key, 2, sessionId)).toMatchObject({ ok: false });
    expect(await h.input(key, 1, 'other')).toMatchObject({ ok: false });
    h.unlock();
    expect(await h.input(key)).toMatchObject({ ok: false, code: 'lock-input-dropped' });
    expect(h.backend.typeText).not.toHaveBeenCalled();
  });

  it.each(['unlocks', 'unlocks and locks again'])(
    'drops a key still on its way when the computer %s',
    async (how) => {
      const h = makeLockHarness();
      await h.start();
      h.lock();
      const delivered: string[] = [];
      let deliver = () => {};
      vi.mocked(h.backend.typeText).mockImplementation(async (_target, text, opts) => {
        await new Promise<void>((resolve) => (deliver = resolve));
        if (!opts?.onlyWhileLocked?.()) throw new Error(`not locked: ${text}`);
        delivered.push(text);
      });
      const late = h.input({ kind: 'text', text: 'a' });
      expect(await h.input({ kind: 'text', text: 'b' })).toMatchObject({ ok: false });
      h.unlock();
      if (how === 'unlocks and locks again') h.lock();
      deliver();
      expect(await late).toMatchObject({ ok: false, code: 'lock-input-dropped' });
      expect(delivered).toEqual([]);
    }
  );

  it.each([
    { kind: 'key', key: 'return' },
    { kind: 'key', key: ' ENTER ' },
    { kind: 'key', key: 'Enter', modifiers: ['shift'] },
    { kind: 'key', key: 'm', modifiers: ['ctrl'] },
  ] satisfies RemoteScreenLockInputCommand[])(
    'counts $key $modifiers as Enter',
    async (command) => {
      const h = makeLockHarness();
      await h.start();
      h.lock();
      expect(await h.input(command)).toMatchObject({ ok: true, attemptsRemaining: 2 });
    }
  );

  it('forgets an old count when the computer is found unlocked at startup', async () => {
    const before = makeLockHarness();
    await before.start();
    before.lock();
    for (let i = 0; i < 3; i += 1) await before.input({ kind: 'key', key: 'Enter' });
    const after = makeLockHarness();
    after.unlock();
    await after.start();
    after.lock();
    expect(await after.input({ kind: 'text', text: 'a' })).toMatchObject({ attemptsRemaining: 3 });
  });

  it('limits submissions in the main process, cools down, keeps the count across reconnects and restarts, and clears only on unlock', async () => {
    const h = makeLockHarness();
    const sessionId = await h.start();
    h.lock();
    for (const remaining of [2, 1, 0]) {
      expect(await h.input({ kind: 'key', key: 'Enter' })).toMatchObject({
        ok: true,
        attemptsRemaining: remaining,
      });
    }
    const limited = await h.input({ kind: 'text', text: 'x' });
    expect(limited).toMatchObject({ ok: false, code: 'lock-input-limited', attemptsRemaining: 0 });
    if (!limited.ok) {
      expect(limited.retryAfterMs).toBeGreaterThan(299_000);
      expect(limited.retryAfterMs).toBeLessThanOrEqual(300_000);
    }
    expect(await h.input({ kind: 'key', key: 'Enter' })).toMatchObject({
      ok: false,
      code: 'lock-input-limited',
    });
    expect(h.backend.typeText).not.toHaveBeenCalled();
    expect(vi.mocked(h.backend.keyChord).mock.calls).toHaveLength(3);

    // 重连/换观看端不能清零
    h.controller.disconnectViewer(1, true);
    const session2 = await h.start(2);
    h.announce();
    expect(await h.input({ kind: 'text', text: 'x' }, 2, session2)).toMatchObject({
      ok: false,
      code: 'lock-input-limited',
    });

    // 主进程重启后也不能清零
    const restarted = makeLockHarness();
    await restarted.start(3);
    restarted.lock();
    expect(await restarted.input({ kind: 'text', text: 'x' }, 3)).toMatchObject({
      ok: false,
      code: 'lock-input-limited',
    });

    // 冷却结束后可以再试一次，但计数不清零，下一次提交再次进入冷却
    h.setNow(1_000_000 + 300_001);
    expect(await h.input({ kind: 'text', text: 'x' }, 2, session2)).toMatchObject({ ok: true });
    const afterCooldown = await h.input({ kind: 'key', key: 'Enter' }, 2, session2);
    expect(afterCooldown).toMatchObject({ ok: true, attemptsRemaining: 0 });
    if (afterCooldown.ok) expect(afterCooldown.retryAfterMs).toBeGreaterThan(299_000);
    expect(await h.input({ kind: 'text', text: 'y' }, 2, session2)).toMatchObject({
      ok: false,
      code: 'lock-input-limited',
    });

    // 只有电脑真正解锁才清零
    h.unlock();
    const fresh = makeLockHarness();
    await fresh.start(4);
    fresh.lock();
    expect(await fresh.input({ kind: 'key', key: 'Enter' }, 4)).toMatchObject({
      ok: true,
      attemptsRemaining: 2,
    });
    expect(sessionId).toBeTruthy();
  });

  it('never puts the typed key in results or logs', async () => {
    const h = makeLockHarness();
    await h.start();
    h.lock();
    const secret = '§';
    expect(await h.input({ kind: 'text', text: secret })).toMatchObject({ ok: true });
    vi.mocked(h.backend.typeText).mockRejectedValueOnce(new Error(`failed ${secret}secret`));
    const failed = await h.input({ kind: 'text', text: secret });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error).not.toContain(secret);
    const log = [
      ...vi.mocked(console.log).mock.calls.flat(),
      ...vi.mocked(console.warn).mock.calls.flat(),
    ].join('\n');
    expect(log).not.toContain(secret);
  });

  it('tells the phone when lock input is available and how many attempts remain', async () => {
    const h = makeLockHarness();
    const sessionId = await h.start();
    h.lock();
    expect(h.lockInputEvents()).toEqual([
      {
        kind: 'screen-lock-input',
        sessionId,
        enabled: true,
        attemptsRemaining: 3,
      },
    ]);
    h.setInputEnabled(false);
    expect(h.lockInputEvents().at(-1)).toMatchObject({ enabled: false });
    h.setInputEnabled(true);
    expect(h.lockInputEvents().at(-1)).toMatchObject({ enabled: true });
    await h.input({ kind: 'key', key: 'Enter' });
    expect(h.lockInputEvents().at(-1)).toMatchObject({
      enabled: true,
      attemptsRemaining: 2,
    });
  });

  it('switches to secure-desktop preview and forwards clicks when Windows UAC activates, then restores normal capture', async () => {
    vi.useFakeTimers();
    try {
      let secureActive = false;
      let handlers: {
        onFrame: (frame: {
          seq: number;
          data: string;
          width: number;
          height: number;
          ts: number;
        }) => void;
        onInactive: () => void;
      } | null = null;
      const stopPreview = vi.fn();
      const h = makeHarness({
        isSecureDesktopActive: () => secureActive,
        secureDesktopPollMs: 100,
        createSecureDesktopPreview: () => ({
          start: (_opts, next) => {
            handlers = next;
          },
          stop: stopPreview,
        }),
      });
      const started = await h.controller.start(1, DEFAULT_START, h.sink);
      if (!started.ok) throw new Error(started.error);

      // UAC pops up -> enters secure desktop, streams JPEG frames, accepts tap without sensitive-target block
      secureActive = true;
      await vi.advanceTimersByTimeAsync(100);
      expect(h.events).toContainEqual({
        kind: 'secure-desktop',
        sessionId: started.sessionId,
        active: true,
      });
      expect(handlers).not.toBeNull();
      handlers!.onFrame({ seq: 1, data: 'uac-frame', width: 1920, height: 1080, ts: 123 });
      expect(h.frames.at(-1)).toMatchObject({ data: 'uac-frame', width: 1920, height: 1080 });

      const tap = await h.controller.input(1, started.sessionId, {
        kind: 'tap',
        fx: 0.5,
        fy: 0.6,
      });
      expect(tap).toEqual({ ok: true });
      expect(h.calls.at(-1)?.method).toBe('click');

      // UAC dismissed -> stops secure desktop preview, notifies client, and reopens normal capture
      secureActive = false;
      handlers!.onInactive();
      await vi.advanceTimersByTimeAsync(0);
      expect(stopPreview).toHaveBeenCalledTimes(1);
      expect(h.events).toContainEqual({
        kind: 'secure-desktop',
        sessionId: started.sessionId,
        active: false,
      });
      expect(h.driver.start).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Windows UAC secure desktop', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function setup() {
    let secureActive = false;
    let handlers: {
      onFrame: (frame: {
        seq: number;
        data: string;
        width: number;
        height: number;
        ts: number;
      }) => void;
      onInactive: () => void;
    } | null = null;
    const stopPreview = vi.fn();
    const h = makeHarness({
      isSecureDesktopActive: () => secureActive,
      secureDesktopPollMs: 100,
      createSecureDesktopPreview: () => ({
        start: (_opts, next) => {
          handlers = next;
        },
        stop: stopPreview,
      }),
    });
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    const flush = async () => {
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    };
    return {
      ...h,
      sessionId: started.sessionId,
      stopPreview,
      enter: async () => {
        secureActive = true;
        await vi.advanceTimersByTimeAsync(100);
      },
      setSecureActive: (value: boolean) => {
        secureActive = value;
      },
      getHandlers: () => handlers,
      flush,
    };
  }

  it('drops capture frames from the desktop after switching to the secure desktop', async () => {
    const h = await setup();
    await h.enter();
    const before = h.frames.length;
    h.getDriverCallbacks()?.onFrame({
      sessionId: h.sessionId,
      seq: 2,
      data: 'OLD',
      width: 100,
      height: 100,
      ts: 1,
    });
    expect(h.frames).toHaveLength(before);
  });

  it('ignores video offers requested while the secure desktop is active', async () => {
    const h = await setup();
    await h.enter();
    const result = await h.controller.signal(1, {
      kind: 'request-offer',
      sessionId: h.sessionId,
    });
    expect(result).toEqual({ ok: true });
    expect(h.driver.requestWebRtcOffer).not.toHaveBeenCalled();
  });

  it('waits for normal capture to reopen before telling the phone the secure desktop ended', async () => {
    const h = await setup();
    await h.enter();
    let release!: () => void;
    vi.mocked(h.driver.start).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    h.setSecureActive(false);
    h.getHandlers()!.onInactive();
    await h.flush();
    expect(h.events.filter((e) => e.kind === 'secure-desktop' && !e.active)).toEqual([]);
    release();
    await h.flush();
    expect(h.events.filter((e) => e.kind === 'secure-desktop' && !e.active)).toHaveLength(1);
  });

  it('ends the session instead of leaving a frozen secure-desktop frame when capture cannot reopen', async () => {
    const h = await setup();
    await h.enter();
    vi.mocked(h.driver.start).mockRejectedValueOnce(new Error('capture unavailable'));
    h.setSecureActive(false);
    h.getHandlers()!.onInactive();
    await h.flush();
    expect(h.events.at(-1)).toMatchObject({
      kind: 'stopped',
      reason: 'resume-failed',
      detail: 'error',
    });
    expect(h.events.filter((e) => e.kind === 'secure-desktop' && !e.active)).toEqual([]);
  });

  it('does not restart the secure desktop preview in a loop when the helper cannot start', async () => {
    let secureActive = false;
    let starts = 0;
    const h = makeHarness({
      isSecureDesktopActive: () => secureActive,
      secureDesktopPollMs: 100,
      createSecureDesktopPreview: () => ({
        start: (_opts, next) => {
          starts += 1;
          next.onInactive();
        },
        stop: vi.fn(),
      }),
    });
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    secureActive = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(starts).toBe(1);
    secureActive = false;
    await vi.advanceTimersByTimeAsync(100);
    secureActive = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(starts).toBe(2);
  });

  it('keeps an active Native session alive across UAC and resumes without reopening capture', async () => {
    let secureActive = false;
    let handlers: {
      onFrame: (frame: {
        seq: number;
        data: string;
        width: number;
        height: number;
        ts: number;
      }) => void;
      onInactive: () => void;
    } | null = null;
    const pause = vi.fn(() => true);
    const resume = vi.fn(() => true);
    const stopNative = vi.fn();
    const h = makeHarness({
      isSecureDesktopActive: () => secureActive,
      secureDesktopPollMs: 80,
      createSecureDesktopPreview: () => ({
        start: (_opts, next) => {
          handlers = next;
        },
        stop: vi.fn(),
      }),
      createNativeSession: (sink) => {
        let activeSid: string | null = null;
        return {
          get activeSessionId() {
            return activeSid;
          },
          requestOffer: async (req) => {
            activeSid = req.sessionId;
            sink.onActive(req.sessionId);
          },
          setAnswer: vi.fn(),
          addIce: vi.fn(),
          requestKeyframe: vi.fn(),
          pause,
          resume,
          updateOptions: vi.fn(),
          setCrop: vi.fn(() => true),
          clearCrop: vi.fn(),
          onSourceChanged: vi.fn(),
          downgrade: vi.fn(),
          stop: stopNative,
          dispose: vi.fn(),
        };
      },
    });
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    await h.controller.signal(1, {
      kind: 'request-native-offer',
      sessionId: started.sessionId,
      codecs: ['hevc', 'h264'],
    });
    expect(h.driver.start).toHaveBeenCalledTimes(1);

    // 切入 UAC：仅暂停 Native 推流，不 stop Native 也不停 driver
    secureActive = true;
    await vi.advanceTimersByTimeAsync(80);
    expect(pause).toHaveBeenCalledWith(started.sessionId);
    expect(stopNative).not.toHaveBeenCalled();
    expect(h.driver.stop).not.toHaveBeenCalled();

    // 退出 UAC：立即恢复 Native 并通知客户端结束安全桌面，不阻塞等待 reopenCapture
    secureActive = false;
    handlers!.onInactive();
    expect(resume).toHaveBeenCalledWith(started.sessionId);
    expect(h.events.at(-1)).toEqual({
      kind: 'secure-desktop',
      sessionId: started.sessionId,
      active: false,
    });
    expect(h.driver.start).toHaveBeenCalledTimes(1);
  });

  it('falls back to reopening capture when Native transport drops during UAC', async () => {
    let secureActive = false;
    let handlers: {
      onFrame: (frame: {
        seq: number;
        data: string;
        width: number;
        height: number;
        ts: number;
      }) => void;
      onInactive: () => void;
    } | null = null;
    const h = makeHarness({
      isSecureDesktopActive: () => secureActive,
      secureDesktopPollMs: 80,
      createSecureDesktopPreview: () => ({
        start: (_opts, next) => {
          handlers = next;
        },
        stop: vi.fn(),
      }),
      createNativeSession: (sink) => {
        let activeSid: string | null = null;
        return {
          get activeSessionId() {
            return activeSid;
          },
          requestOffer: async (req) => {
            activeSid = req.sessionId;
            sink.onActive(req.sessionId);
          },
          setAnswer: vi.fn(),
          addIce: vi.fn(),
          requestKeyframe: vi.fn(),
          pause: () => true,
          resume: () => false,
          updateOptions: vi.fn(),
          setCrop: vi.fn(() => true),
          clearCrop: vi.fn(),
          onSourceChanged: vi.fn(),
          downgrade: vi.fn(),
          stop: vi.fn(),
          dispose: vi.fn(),
        };
      },
    });
    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    await h.controller.signal(1, {
      kind: 'request-native-offer',
      sessionId: started.sessionId,
      codecs: ['hevc', 'h264'],
    });

    secureActive = true;
    await vi.advanceTimersByTimeAsync(80);
    secureActive = false;
    handlers!.onInactive();
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(h.driver.start).toHaveBeenCalledTimes(2);
    expect(h.events).toContainEqual({
      kind: 'secure-desktop',
      sessionId: started.sessionId,
      active: false,
    });
  });

  it('computes display-local pixel crop rects for Retina macOS and physical-pixel Windows', () => {
    // macOS 2x Retina: logical display & window coordinates scale by scaleFactor
    expect(
      computeNativeCropRect(
        { x: 100, y: 50, width: 600, height: 800 },
        { x: 0, y: 0, width: 1512, height: 982, scaleFactor: 2 },
        'darwin'
      )
    ).toEqual([200, 100, 1200, 1600]);

    // Windows 150% DPI: backend displays()/windows() are already in physical pixels (1:1)
    expect(
      computeNativeCropRect(
        { x: -1820, y: 120, width: 900, height: 1400 },
        { x: -1920, y: 0, width: 1920, height: 1080, scaleFactor: 1.5 },
        'win32'
      )
    ).toEqual([100, 120, 900, 960]);
  });

  it('keeps Native alive with crop_rect during fitWindow, maps input into cropped window, follows window moves, and clears crop on restore', async () => {
    const setCrop = vi.fn(() => true);
    const clearCrop = vi.fn();
    let winBounds = { x: 100, y: 80, width: 1000, height: 700 };
    const h = makeHarness({
      createNativeSession: (sink) => {
        let activeSid: string | null = null;
        return {
          get activeSessionId() {
            return activeSid;
          },
          requestOffer: async (req) => {
            activeSid = req.sessionId;
            sink.onActive(req.sessionId);
          },
          setAnswer: vi.fn(),
          addIce: vi.fn(),
          requestKeyframe: vi.fn(),
          pause: () => true,
          resume: () => true,
          updateOptions: vi.fn(),
          setCrop,
          clearCrop,
          onSourceChanged: vi.fn(),
          downgrade: vi.fn(),
          stop: vi.fn(),
          dispose: vi.fn(),
        };
      },
    });
    h.backend.windows = vi.fn(async () => [
      {
        id: '101',
        app: 'WeChat',
        title: 'Chat',
        pid: 4242,
        ...winBounds,
        focused: true,
      },
    ]);
    h.backend.placeWindow = vi.fn(async (_id, bounds) => {
      winBounds = { ...bounds };
      return { ok: true as const, bounds: { ...bounds } };
    });

    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    await h.controller.signal(1, {
      kind: 'request-native-offer',
      sessionId: started.sessionId,
      codecs: ['hevc', 'h264'],
    });

    const fitted = await h.controller.fitWindow(1, started.sessionId, {
      sourceId: 'window:101',
      aspectWidth: 9,
      aspectHeight: 16,
      zoomSteps: 0,
    });
    expect(fitted).toMatchObject({
      ok: true,
      sourceId: 'window:101',
      nativeCropped: true,
    });
    expect(setCrop).toHaveBeenCalledTimes(1);
    expect(setCrop).toHaveBeenCalledWith(
      started.sessionId,
      expect.objectContaining({ id: 'display:1', kind: 'display' }),
      [winBounds.x * 2, winBounds.y * 2, winBounds.width * 2, winBounds.height * 2]
    );
    expect(h.backend.raise).toHaveBeenCalledWith('101');
    expect(h.driver.switchSource).not.toHaveBeenCalled();

    // Tap at center (0.5, 0.5) lands at the center of the fitted window, not the full display
    const tap = await h.controller.input(1, started.sessionId, {
      kind: 'tap',
      fx: 0.5,
      fy: 0.5,
    });
    expect(tap).toEqual({ ok: true });
    expect(h.backend.click).toHaveBeenCalledWith(
      'desktop',
      Math.round(winBounds.x + (winBounds.width - 1) * 0.5),
      Math.round(winBounds.y + (winBounds.height - 1) * 0.5),
      expect.objectContaining({ button: 'left', count: 1 })
    );

    // If the user drags the window locally, next input refresh updates crop_rect automatically
    winBounds = { ...winBounds, x: winBounds.x + 40 };
    await vi.advanceTimersByTimeAsync(600);
    await h.controller.input(1, started.sessionId, { kind: 'move', fx: 0.5, fy: 0.5 });
    expect(setCrop).toHaveBeenCalledTimes(2);
    expect(setCrop).toHaveBeenLastCalledWith(
      started.sessionId,
      expect.objectContaining({ id: 'display:1' }),
      [winBounds.x * 2, winBounds.y * 2, winBounds.width * 2, winBounds.height * 2]
    );

    // Restoring windows clears Native crop and emits source-changed back to display:1
    const restored = await h.controller.restoreWindows(1, started.sessionId);
    expect(restored).toEqual({ ok: true });
    expect(clearCrop).toHaveBeenCalledWith(started.sessionId);
    expect(h.events.at(-1)).toMatchObject({
      kind: 'source-changed',
      sessionId: started.sessionId,
      sourceId: 'display:1',
    });
  });

  it('switches displays immediately on active Native without waiting for Chromium desktopCapturer, drops stale async syncs, and awaits sync before WebRTC fallback', async () => {
    const onSourceChanged = vi.fn();
    let resolveVirtualMedia!: (id: string | null) => void;
    let resolvePrimaryMedia!: (id: string | null) => void;
    const resolveMediaSourceId = vi.fn(async (source: { id: string }) => {
      if (source.id === 'display:99') {
        return new Promise<string | null>((resolve) => {
          resolveVirtualMedia = resolve;
        });
      }
      if (source.id === 'display:1' && onSourceChanged.mock.calls.length > 0) {
        return new Promise<string | null>((resolve) => {
          resolvePrimaryMedia = resolve;
        });
      }
      return `screen:${source.id.replace(/^display:/, '')}:0`;
    });

    const h = makeHarness({
      resolveMediaSourceId,
      createNativeSession: (sink) => {
        let activeSid: string | null = null;
        return {
          get activeSessionId() {
            return activeSid;
          },
          requestOffer: async (req) => {
            activeSid = req.sessionId;
            sink.onActive(req.sessionId);
          },
          setAnswer: vi.fn(),
          addIce: vi.fn(),
          requestKeyframe: vi.fn(),
          pause: () => true,
          resume: () => true,
          updateOptions: vi.fn(),
          setCrop: vi.fn(() => true),
          clearCrop: vi.fn(),
          onSourceChanged,
          downgrade: vi.fn(),
          stop: vi.fn(),
          dispose: vi.fn(),
        };
      },
    });
    h.backend.displays = vi.fn(async () => [
      { id: '1', x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 2 },
      { id: '99', x: 1920, y: 0, width: 880, height: 1520, scaleFactor: 2 },
    ]);

    const started = await h.controller.start(1, DEFAULT_START, h.sink);
    if (!started.ok) throw new Error(started.error);
    await h.controller.signal(1, {
      kind: 'request-native-offer',
      sessionId: started.sessionId,
      codecs: ['hevc', 'h264'],
    });

    const windowsCallsBefore = vi.mocked(h.backend.windows).mock.calls.length;
    // Switching to virtual display returns immediately while desktopCapturer is still pending
    const switchedToVd = await h.controller.switchSource(1, started.sessionId, 'display:99');
    expect(switchedToVd).toMatchObject({ ok: true, sourceId: 'display:99' });
    expect(onSourceChanged).toHaveBeenCalledWith(
      started.sessionId,
      expect.objectContaining({ id: 'display:99' })
    );
    // Display-only switch must not enumerate all desktop windows
    expect(vi.mocked(h.backend.windows).mock.calls.length).toBe(windowsCallsBefore);
    expect(h.driver.switchSource).not.toHaveBeenCalled();

    // User immediately switches back to display:1 before display:99 desktopCapturer finishes
    const switchedBack = await h.controller.switchSource(1, started.sessionId, 'display:1');
    expect(switchedBack).toMatchObject({ ok: true, sourceId: 'display:1' });

    // Stale display:99 resolution arrives late: epoch guard must discard it without touching driver
    resolveVirtualMedia('screen:99:0');
    await Promise.resolve();
    await Promise.resolve();
    expect(h.driver.switchSource).not.toHaveBeenCalledWith(
      'screen:99:0',
      expect.anything(),
      expect.anything()
    );

    // Now request WebRTC fallback while display:1 background sync is still in flight:
    // requestWebRtcOffer must wait until fallback driver switches to display:1 first
    const offerPromise = h.controller.signal(1, {
      kind: 'request-offer',
      sessionId: started.sessionId,
    });
    await Promise.resolve();
    expect(h.driver.requestWebRtcOffer).not.toHaveBeenCalled();

    resolvePrimaryMedia('screen:1:0');
    await offerPromise;
    expect(h.driver.switchSource).toHaveBeenCalledWith('screen:1:0', 1280, 800);
    expect(h.driver.requestWebRtcOffer).toHaveBeenCalledTimes(1);
  });
});
