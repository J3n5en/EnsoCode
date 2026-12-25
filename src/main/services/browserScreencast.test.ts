import { EventEmitter } from 'node:events';
import type {
  BrowserLiveFrame,
  BrowserLiveStatusEvent,
  BrowserLiveTabSummary,
} from '@shared/browser/liveStream';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { describe, expect, it, vi } from 'vitest';
import {
  type BrowserLiveDebuggerLike,
  type BrowserLiveHostAdapter,
  type BrowserLiveSender,
  type BrowserLiveTabTarget,
  BrowserScreencastService,
} from './browserScreencast';

function createFakeSender(id: number, online = true) {
  const emitter = new EventEmitter();
  let destroyed = false;
  const sent: Array<{ channel: string; args: unknown[] }> = [];
  const sender: BrowserLiveSender & {
    sent: typeof sent;
    setOnline: (next: boolean) => void;
    destroy: () => void;
    emit: (event: string) => void;
    on: (event: string, listener: () => void) => void;
    off: (event: string, listener: () => void) => void;
  } = {
    id,
    get online() {
      return online;
    },
    isDestroyed: () => destroyed,
    send: (channel: string, ...args: unknown[]) => {
      sent.push({ channel, args });
    },
    once: (event, listener) => {
      emitter.once(event, listener);
    },
    removeListener: (event, listener) => {
      emitter.removeListener(event, listener);
    },
    on: (event: string, listener: () => void) => {
      emitter.on(event, listener);
    },
    off: (event: string, listener: () => void) => {
      emitter.off(event, listener);
    },
    emit: (event: string) => {
      emitter.emit(event);
    },
    sent,
    setOnline: (next: boolean) => {
      online = next;
    },
    destroy: () => {
      destroyed = true;
      emitter.emit('destroyed');
    },
  };
  return sender;
}

function createFakeHost(opts: { ready?: boolean; devtoolsOpen?: boolean } = {}) {
  const dbgEmitter = new EventEmitter();
  let attached = false;
  let ready = opts.ready ?? true;
  let devtoolsOpen = opts.devtoolsOpen ?? false;
  let destroyed = false;
  const readyListeners = new Set<() => void>();
  const tabDestroyedListeners = new Set<(tabId: string) => void>();
  const devToolsListeners = new Set<(tabId: string, open: boolean) => void>();
  const stateListeners = new Set<(tabId: string, summary: BrowserLiveTabSummary) => void>();

  const sendCommand = vi.fn(async (_method?: string, _params?: unknown) => ({}));
  const attach = vi.fn(() => {
    attached = true;
  });

  const dbg: BrowserLiveDebuggerLike = {
    isAttached: () => attached,
    attach,
    sendCommand,
    on: (event, listener) => {
      dbgEmitter.on(event, listener as (...args: unknown[]) => void);
    },
    removeListener: (event, listener) => {
      dbgEmitter.removeListener(event, listener as (...args: unknown[]) => void);
    },
  };

  const summary = (): BrowserLiveTabSummary => ({
    tabId: 'tab-1',
    conversationId: 'conv-1',
    url: 'https://example.com',
    title: 'Example',
    loading: false,
    canGoBack: true,
    canGoForward: false,
    locked: false,
    devtoolsOpen,
    claimedBy: null,
    active: true,
  });

  const target: BrowserLiveTabTarget = {
    tabId: 'tab-1',
    conversationId: 'conv-1',
    debugger: dbg,
    isReady: () => ready,
    isDestroyed: () => destroyed,
    isDevToolsOpen: () => devtoolsOpen,
    getSummary: summary,
    getViewportSize: () => ({ width: 1280, height: 800 }),
    onReady: (listener) => {
      readyListeners.add(listener);
      return () => readyListeners.delete(listener);
    },
  };

  const setLiveStreamActive = vi.fn();
  const dispatchLiveInput = vi.fn(async () => ({ ok: true as const, state: summary() }));

  const host: BrowserLiveHostAdapter = {
    ensureLiveTab: vi.fn(async (tabId: string) => (tabId === 'tab-1' ? target : null)),
    listLiveTabs: vi.fn(() => [summary()]),
    setLiveStreamActive,
    dispatchLiveInput,
    onTabDestroyed: (listener) => {
      tabDestroyedListeners.add(listener);
      return () => tabDestroyedListeners.delete(listener);
    },
    onDevToolsChanged: (listener) => {
      devToolsListeners.add(listener);
      return () => devToolsListeners.delete(listener);
    },
    onStateChanged: (listener) => {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
  };

  return {
    host,
    target,
    dbgEmitter,
    sendCommand,
    attach,
    setLiveStreamActive,
    dispatchLiveInput,
    emitFrame(sessionId: number, data = `frame-${sessionId}`) {
      dbgEmitter.emit('message', {}, 'Page.screencastFrame', {
        data,
        sessionId,
        metadata: { deviceWidth: 1280, deviceHeight: 720 },
      });
    },
    markReady() {
      ready = true;
      for (const listener of [...readyListeners]) listener();
    },
    openDevTools() {
      devtoolsOpen = true;
      for (const listener of [...devToolsListeners]) listener('tab-1', true);
    },
    destroyTab() {
      destroyed = true;
      for (const listener of [...tabDestroyedListeners]) listener('tab-1');
    },
    detachDebugger(reason = 'target_closed') {
      attached = false;
      dbgEmitter.emit('detach', {}, reason);
    },
    emitState() {
      for (const listener of [...stateListeners]) listener('tab-1', summary());
    },
  };
}

describe('BrowserScreencastService', () => {
  it('reference-counts subscribers and stops screencast cleanly when the last subscriber leaves or disconnects', async () => {
    const env = createFakeHost();
    const service = new BrowserScreencastService(env.host);
    const s1 = createFakeSender(101);
    const s2 = createFakeSender(102);

    const r1 = await service.subscribe(s1, { tabId: 'tab-1', options: { quality: 60 } });
    expect(r1.ok).toBe(true);
    expect(env.attach).toHaveBeenCalledWith('1.3');
    expect(env.sendCommand).toHaveBeenCalledWith('Page.startScreencast', {
      format: 'jpeg',
      quality: 60,
      maxWidth: 1280,
      maxHeight: 900,
      everyNthFrame: 1,
    });
    expect(env.setLiveStreamActive).toHaveBeenLastCalledWith('tab-1', true);

    const r2 = await service.subscribe(s2, { tabId: 'tab-1', options: { quality: 80 } });
    expect(r2.ok).toBe(true);
    expect(service.subscriberCount('tab-1')).toBe(2);

    // First subscriber unsubscribes -> stream stays active for second
    service.unsubscribe('tab-1', s1.id);
    expect(service.subscriberCount('tab-1')).toBe(1);
    expect(env.sendCommand).not.toHaveBeenCalledWith('Page.stopScreencast', {});

    // Last subscriber disconnects -> immediately stops screencast and clears listeners
    s2.destroy();
    expect(service.subscriberCount('tab-1')).toBe(0);
    expect(service.activeTabCount()).toBe(0);
    expect(env.sendCommand).toHaveBeenCalledWith('Page.stopScreencast', {});
    expect(env.setLiveStreamActive).toHaveBeenLastCalledWith('tab-1', false);
    expect(env.dbgEmitter.listenerCount('message')).toBe(0);
    expect(env.dbgEmitter.listenerCount('detach')).toBe(0);

    service.dispose();
  });

  it('enforces latest-frame-wins backpressure and acknowledges CDP screencastFrameAck', async () => {
    const env = createFakeHost();
    const service = new BrowserScreencastService(env.host);
    const sender = createFakeSender(201);

    await service.subscribe(sender, { tabId: 'tab-1' });

    // Frame 1 delivered immediately
    env.emitFrame(10, 'jpeg-1');
    expect(sender.sent).toHaveLength(1);
    const frame1 = sender.sent[0].args[0] as BrowserLiveFrame;
    expect(sender.sent[0].channel).toBe(IPC_CHANNELS.BROWSER_LIVE_FRAME);
    expect(frame1.seq).toBe(1);
    expect(frame1.sessionId).toBe(10);
    expect(frame1.dataBase64).toBe('jpeg-1');
    expect(frame1.width).toBe(1280);
    expect(frame1.height).toBe(720);

    // Frames 2 and 3 arrive before ack -> held in single slot, frame 2 dropped
    env.emitFrame(11, 'jpeg-2');
    env.emitFrame(12, 'jpeg-3');
    expect(sender.sent).toHaveLength(1);

    // Ack frame 1 -> CDP acked and ONLY latest frame (frame 3) is delivered next
    service.ack('tab-1', sender.id, frame1.seq, frame1.sessionId);
    expect(env.sendCommand).toHaveBeenCalledWith('Page.screencastFrameAck', { sessionId: 10 });
    expect(sender.sent).toHaveLength(2);
    const frame3 = sender.sent[1].args[0] as BrowserLiveFrame;
    expect(frame3.seq).toBe(3);
    expect(frame3.dataBase64).toBe('jpeg-3');

    service.dispose();
  });

  it('rejects subscribe when DevTools is open and stops mid-stream when DevTools opens', async () => {
    const busyEnv = createFakeHost({ devtoolsOpen: true });
    const busyService = new BrowserScreencastService(busyEnv.host);
    const s1 = createFakeSender(301);

    const denied = await busyService.subscribe(s1, { tabId: 'tab-1' });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe('devtools-open');
    expect(busyEnv.attach).not.toHaveBeenCalled();
    busyService.dispose();

    const liveEnv = createFakeHost();
    const liveService = new BrowserScreencastService(liveEnv.host);
    const s2 = createFakeSender(302);
    await liveService.subscribe(s2, { tabId: 'tab-1' });

    liveEnv.openDevTools();
    expect(liveService.activeTabCount()).toBe(0);
    const statusEvent = s2.sent.at(-1)?.args[0] as BrowserLiveStatusEvent;
    expect(s2.sent.at(-1)?.channel).toBe(IPC_CHANNELS.BROWSER_LIVE_STATUS);
    expect(statusEvent.kind).toBe('stopped');
    if (statusEvent.kind === 'stopped') expect(statusEvent.reason).toBe('devtools-open');
    liveService.dispose();
  });

  it('defers debugger attach until dom-ready for freshly created tabs', async () => {
    const env = createFakeHost({ ready: false });
    const service = new BrowserScreencastService(env.host);
    const sender = createFakeSender(401);

    const res = await service.subscribe(sender, { tabId: 'tab-1' });
    expect(res.ok).toBe(true);
    expect(env.attach).not.toHaveBeenCalled();

    env.markReady();
    await Promise.resolve();
    expect(env.attach).toHaveBeenCalledWith('1.3');
    expect(env.sendCommand).toHaveBeenCalledWith(
      'Page.startScreencast',
      expect.objectContaining({ format: 'jpeg' })
    );

    service.dispose();
  });

  it('does not flood suspended remote senders while offline and stops on tab destruction', async () => {
    const env = createFakeHost();
    const service = new BrowserScreencastService(env.host);
    const sender = createFakeSender(501, false);

    await service.subscribe(sender, { tabId: 'tab-1' });
    env.emitFrame(1, 'offline-frame-1');
    env.emitFrame(2, 'offline-frame-2');
    expect(sender.sent).toHaveLength(0);

    sender.setOnline(true);
    env.destroyTab();
    expect(service.activeTabCount()).toBe(0);
    const status = sender.sent.at(-1)?.args[0] as BrowserLiveStatusEvent;
    expect(status.kind).toBe('stopped');
    if (status.kind === 'stopped') expect(status.reason).toBe('tab-closed');

    service.dispose();
  });

  it('passes last screencast viewport size when forwarding input actions', async () => {
    const env = createFakeHost();
    const service = new BrowserScreencastService(env.host);
    const sender = createFakeSender(601);

    await service.subscribe(sender, { tabId: 'tab-1' });
    env.emitFrame(1, 'frame-1');

    await service.input({ tabId: 'tab-1', action: { kind: 'tap', fx: 0.5, fy: 0.5 } });
    expect(env.dispatchLiveInput).toHaveBeenCalledWith(
      'tab-1',
      undefined,
      { kind: 'tap', fx: 0.5, fy: 0.5 },
      { width: 1280, height: 720 }
    );

    service.dispose();
  });

  it('keeps Chromium producing frames when screencast sessionId stays constant and still shows the newest frame after a lost phone ack', async () => {
    const env = createFakeHost();
    const service = new BrowserScreencastService(env.host);
    const sender = createFakeSender(701);
    await service.subscribe(sender, { tabId: 'tab-1' });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      env.emitFrame(1, 'red');
      env.emitFrame(1, 'green');
      env.emitFrame(1, 'blue');

      const phoneFrames = () =>
        sender.sent
          .filter((entry) => entry.channel === IPC_CHANNELS.BROWSER_LIVE_FRAME)
          .map((entry) => (entry.args[0] as BrowserLiveFrame).dataBase64);
      const ackIds = () =>
        env.sendCommand.mock.calls
          .filter((call) => call[0] === 'Page.screencastFrameAck')
          .map((call) => (call[1] as { sessionId: number }).sessionId);

      expect(phoneFrames()).toEqual(['red']);
      expect(ackIds().length).toBeGreaterThan(0);

      await vi.advanceTimersByTimeAsync(1_500);

      expect(ackIds()).toEqual([1, 1, 1]);
      expect(phoneFrames()).toEqual(['red', 'blue']);
    } finally {
      vi.useRealTimers();
      service.dispose();
    }
  });

  it('delivers the parked newest frame after the phone link resumes and does not ack while nobody is online', async () => {
    const env = createFakeHost();
    const service = new BrowserScreencastService(env.host);
    const sender = createFakeSender(702);
    await service.subscribe(sender, { tabId: 'tab-1' });

    env.emitFrame(4, 'before');
    const ackCount = () =>
      env.sendCommand.mock.calls.filter((call) => call[0] === 'Page.screencastFrameAck').length;
    const acksWhileOnline = ackCount();
    expect(acksWhileOnline).toBeGreaterThan(0);

    sender.setOnline(false);
    env.emitFrame(4, 'during');
    expect(ackCount()).toBe(acksWhileOnline);
    expect(
      sender.sent.filter((entry) => entry.channel === IPC_CHANNELS.BROWSER_LIVE_FRAME)
    ).toHaveLength(1);

    sender.setOnline(true);
    sender.emit('resumed');

    const frames = sender.sent
      .filter((entry) => entry.channel === IPC_CHANNELS.BROWSER_LIVE_FRAME)
      .map((entry) => (entry.args[0] as BrowserLiveFrame).dataBase64);
    expect(frames).toEqual(['before', 'during']);
    expect(ackCount()).toBe(acksWhileOnline + 1);
    const state = sender.sent.filter((entry) => entry.channel === IPC_CHANNELS.BROWSER_LIVE_STATUS);
    expect(state.at(-1)?.args[0]).toMatchObject({ tabId: 'tab-1', kind: 'state' });

    sender.setOnline(false);
    env.destroyTab();
    expect(
      sender.sent.some((entry) => {
        const event = entry.args[0] as BrowserLiveStatusEvent;
        return entry.channel === IPC_CHANNELS.BROWSER_LIVE_STATUS && event.kind === 'stopped';
      })
    ).toBe(false);

    sender.setOnline(true);
    sender.emit('resumed');
    const stopped = sender.sent.at(-1);
    expect(stopped?.channel).toBe(IPC_CHANNELS.BROWSER_LIVE_STATUS);
    expect(stopped?.args[0]).toMatchObject({ kind: 'stopped', reason: 'tab-closed' });

    service.dispose();
  });

  it('resends the last frame after a resume when the link dropped before the phone got it', async () => {
    vi.useFakeTimers();
    try {
      const env = createFakeHost();
      const service = new BrowserScreencastService(env.host);
      const sender = createFakeSender(704);
      await service.subscribe(sender, { tabId: 'tab-1' });
      const frames = () =>
        sender.sent
          .filter((entry) => entry.channel === IPC_CHANNELS.BROWSER_LIVE_FRAME)
          .map((entry) => entry.args[0] as BrowserLiveFrame);

      // 链路其实已断但宿主还没发现：页面最后一帧发出后无人确认，之后页面不再变化
      env.emitFrame(4, 'final');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(frames()).toHaveLength(1);
      sender.emit('resumed');
      expect(frames().map((frame) => frame.dataBase64)).toEqual(['final', 'final']);

      // 手机确认过的帧不再重发
      service.ack('tab-1', sender.id, frames().at(-1)?.seq ?? 0);
      sender.emit('resumed');
      expect(frames()).toHaveLength(2);
      service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not leave a hidden tab streaming when the phone leaves before the tab finishes loading', async () => {
    const env = createFakeHost({ ready: false });
    let release: (value: BrowserLiveTabTarget | null) => void = () => {};
    const gate = new Promise<BrowserLiveTabTarget | null>((resolve) => {
      release = resolve;
    });
    env.host.ensureLiveTab = vi.fn(async () => gate);
    const service = new BrowserScreencastService(env.host);
    const sender = createFakeSender(703);

    const pending = service.subscribe(sender, { tabId: 'tab-1' });
    await Promise.resolve();
    service.unsubscribe('tab-1', sender.id);
    release(env.target);
    const result = await pending;

    expect(result.ok).toBe(false);
    expect(service.activeTabCount()).toBe(0);
    expect(env.setLiveStreamActive).not.toHaveBeenCalled();
    service.dispose();
  });

  it('stops screencast when the phone leaves while startScreencast is still in flight', async () => {
    const env = createFakeHost();
    let release = () => {};
    env.sendCommand.mockImplementation((method?: string) => {
      if (method === 'Page.startScreencast') {
        return new Promise((resolve) => {
          release = () => resolve({});
        });
      }
      return Promise.resolve({});
    });
    const service = new BrowserScreencastService(env.host);
    const sender = createFakeSender(704);

    const pending = service.subscribe(sender, { tabId: 'tab-1' });
    await vi.waitFor(() => {
      expect(env.sendCommand).toHaveBeenCalledWith('Page.startScreencast', expect.anything());
    });
    service.unsubscribe('tab-1', sender.id);
    release();
    await pending;

    expect(env.sendCommand).toHaveBeenCalledWith('Page.stopScreencast', {});
    expect(service.activeTabCount()).toBe(0);
    expect(env.setLiveStreamActive).toHaveBeenLastCalledWith('tab-1', false);
    service.dispose();
  });
});
