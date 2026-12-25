import { EventEmitter } from 'node:events';
import type {
  MainToSharedPluginHost,
  PluginRegistrations,
  SharedPluginHostToMain,
} from '@shared/extensionPlugins/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerForkOptions, WorkerProcess } from '../../platform/types';
import { SharedPluginHost } from './sharedHost';

class FakeSharedWorker extends EventEmitter implements WorkerProcess {
  pid = 42000;
  stdout = null;
  stderr = null;
  posted: MainToSharedPluginHost[] = [];
  killed = false;

  postMessage(message: unknown): void {
    this.posted.push(message as MainToSharedPluginHost);
  }

  kill(): boolean {
    this.killed = true;
    this.emit('exit', 0);
    return true;
  }

  reply(message: SharedPluginHostToMain): void {
    this.emit('message', message);
  }
}

const emptyReg: PluginRegistrations = {
  tools: [],
  commands: [],
  triggers: [],
  rendererMethods: [],
  events: [],
  schedules: [],
  exports: [],
};

afterEach(() => {
  vi.useRealTimers();
});

describe('SharedPluginHost', () => {
  it('shares a single utility process across multiple plugins and reclaims host after all slots exit', async () => {
    vi.useFakeTimers();
    const workers: FakeSharedWorker[] = [];
    const fork = vi.fn((_path: string, _args: string[], options: WorkerForkOptions) => {
      expect(options.serviceName).toBe('enso-plugin-shared');
      expect(options.env?.ENSO_PLUGIN_HOST_MODE).toBe('shared');
      const w = new FakeSharedWorker();
      workers.push(w);
      queueMicrotask(() => w.emit('spawn'));
      return w;
    });

    const host = new SharedPluginHost({
      fork,
      hostPath: '/fake/host.js',
      env: {},
      hostIdleMs: 500,
    });

    const aExits: boolean[] = [];
    const bExits: boolean[] = [];
    const slotA = host.createSlot({
      init: { pluginId: 'acme.a', pluginRoot: '/a', main: 'main.mjs', dataDir: '/data/a' },
      handleHostCall: async () => null,
      onExit: ({ unexpected }) => aExits.push(unexpected),
      idleMs: 100,
    });
    const slotB = host.createSlot({
      init: { pluginId: 'acme.b', pluginRoot: '/b', main: 'main.mjs', dataDir: '/data/b' },
      handleHostCall: async () => null,
      onExit: ({ unexpected }) => bExits.push(unexpected),
      resident: true,
    });

    const pA = slotA.ready();
    const pB = slotB.ready();
    await Promise.resolve();
    await Promise.resolve();

    // 两个插件共用同一个共享进程，只 fork 一次
    expect(fork).toHaveBeenCalledTimes(1);
    const w = workers[0]!;
    expect(w.posted).toContainEqual({
      t: 'mux',
      pluginId: slotA.slotId,
      frame: {
        t: 'init',
        pluginId: 'acme.a',
        pluginRoot: '/a',
        main: 'main.mjs',
        dataDir: '/data/a',
      },
    });
    expect(w.posted).toContainEqual({
      t: 'mux',
      pluginId: slotB.slotId,
      frame: {
        t: 'init',
        pluginId: 'acme.b',
        pluginRoot: '/b',
        main: 'main.mjs',
        dataDir: '/data/b',
      },
    });

    w.reply({ t: 'mux', pluginId: slotA.slotId, frame: { t: 'ready', registered: emptyReg } });
    w.reply({ t: 'mux', pluginId: slotB.slotId, frame: { t: 'ready', registered: emptyReg } });
    await Promise.all([pA, pB]);

    // 100ms 后非 resident 的 slotA 空闲退出，但不影响 resident 的 slotB 和共享进程
    vi.advanceTimersByTime(100);
    expect(w.posted.at(-1)).toEqual({
      t: 'mux',
      pluginId: slotA.slotId,
      frame: { t: 'shutdown' },
    });
    w.reply({ t: 'mux', pluginId: slotA.slotId, frame: { t: 'exited' } });
    expect(aExits).toEqual([false]);
    expect(slotA.running).toBe(false);
    expect(slotB.running).toBe(true);
    expect(host.processRunning).toBe(true);

    // 停掉最后一个槽位 slotB 后，经过 hostIdleMs 自动停掉共享进程
    slotB.stop();
    w.reply({ t: 'mux', pluginId: slotB.slotId, frame: { t: 'exited' } });
    expect(bExits).toEqual([false]);
    expect(host.activeSlotCount).toBe(0);
    expect(host.processRunning).toBe(true);

    vi.advanceTimersByTime(500);
    expect(w.posted.at(-1)).toEqual({ t: 'host-shutdown' });
    w.emit('exit', 0);
    expect(host.processRunning).toBe(false);
  });

  it('notifies all active slots with unexpected=true when shared host crashes', async () => {
    const workers: FakeSharedWorker[] = [];
    const host = new SharedPluginHost({
      fork: () => {
        const w = new FakeSharedWorker();
        workers.push(w);
        queueMicrotask(() => w.emit('spawn'));
        return w;
      },
      hostPath: '/fake/host.js',
      env: {},
    });

    const aExits: boolean[] = [];
    const bExits: boolean[] = [];
    const slotA = host.createSlot({
      init: { pluginId: 'acme.a', pluginRoot: '/a', main: 'main.mjs', dataDir: '/data/a' },
      handleHostCall: async () => null,
      onExit: ({ unexpected }) => aExits.push(unexpected),
      resident: true,
    });
    const slotB = host.createSlot({
      init: { pluginId: 'acme.b', pluginRoot: '/b', main: 'main.mjs', dataDir: '/data/b' },
      handleHostCall: async () => null,
      onExit: ({ unexpected }) => bExits.push(unexpected),
      resident: true,
    });

    const pA = slotA.ready();
    const pB = slotB.ready();
    await Promise.resolve();
    await Promise.resolve();
    workers[0]!.reply({
      t: 'mux',
      pluginId: slotA.slotId,
      frame: { t: 'ready', registered: emptyReg },
    });
    workers[0]!.reply({
      t: 'mux',
      pluginId: slotB.slotId,
      frame: { t: 'ready', registered: emptyReg },
    });
    await Promise.all([pA, pB]);

    workers[0]!.emit('exit', 1);
    expect(aExits).toEqual([true]);
    expect(bExits).toEqual([true]);
    expect(slotA.running).toBe(false);
    expect(slotB.running).toBe(false);
    expect(host.processRunning).toBe(false);
  });

  it('keeps concurrent slots for the same pluginId isolated during upgrade trialLoad', async () => {
    const workers: FakeSharedWorker[] = [];
    const host = new SharedPluginHost({
      fork: () => {
        const w = new FakeSharedWorker();
        workers.push(w);
        queueMicrotask(() => w.emit('spawn'));
        return w;
      },
      hostPath: '/fake/host.js',
      env: {},
    });

    const v1Exits: boolean[] = [];
    const v2Exits: boolean[] = [];
    const v1 = host.createSlot({
      init: { pluginId: 'acme.same', pluginRoot: '/v1', main: 'main.mjs', dataDir: '/data' },
      handleHostCall: async () => null,
      onExit: ({ unexpected }) => v1Exits.push(unexpected),
      resident: true,
    });
    const v2 = host.createSlot({
      init: { pluginId: 'acme.same', pluginRoot: '/v2', main: 'main.mjs', dataDir: '/data' },
      handleHostCall: async () => null,
      onExit: ({ unexpected }) => v2Exits.push(unexpected),
    });

    expect(v1.slotId).not.toBe(v2.slotId);
    const p1 = v1.ready();
    await Promise.resolve();
    await Promise.resolve();
    workers[0]!.reply({
      t: 'mux',
      pluginId: v1.slotId,
      frame: { t: 'ready', registered: emptyReg },
    });
    await p1;

    // 模拟更新期间 trialLoad 并发拉起同 pluginId 新槽位并退出
    const p2 = v2.ready();
    await Promise.resolve();
    await Promise.resolve();
    workers[0]!.reply({
      t: 'mux',
      pluginId: v2.slotId,
      frame: { t: 'ready', registered: emptyReg },
    });
    await p2;
    const stopV2 = v2.whenStopped();
    workers[0]!.reply({ t: 'mux', pluginId: v2.slotId, frame: { t: 'exited' } });
    await stopV2;
    expect(v2Exits).toEqual([false]);
    expect(v1.running).toBe(true);
    expect(host.activeSlotCount).toBe(1);

    // 旧槽位仍可独立优雅退出，不会丢失 exited 路由
    const stopV1 = v1.whenStopped();
    workers[0]!.reply({ t: 'mux', pluginId: v1.slotId, frame: { t: 'exited' } });
    await stopV1;
    expect(v1Exits).toEqual([false]);
    expect(host.activeSlotCount).toBe(0);
  });

  it('routes the timeout cancel to the slot that owns the call', async () => {
    vi.useFakeTimers();
    const workers: FakeSharedWorker[] = [];
    const host = new SharedPluginHost({
      fork: () => {
        const w = new FakeSharedWorker();
        workers.push(w);
        queueMicrotask(() => w.emit('spawn'));
        return w;
      },
      hostPath: '/fake/host.js',
      env: {},
    });
    const slot = host.createSlot({
      init: { pluginId: 'acme.slow', pluginRoot: '/s', main: 'main.mjs', dataDir: '/data/s' },
      handleHostCall: async () => null,
      onExit: () => {},
      resident: true,
    });
    const ready = slot.ready();
    await vi.advanceTimersByTimeAsync(0);
    workers[0]!.reply({
      t: 'mux',
      pluginId: slot.slotId,
      frame: { t: 'ready', registered: emptyReg },
    });
    await ready;

    const call = slot.call(
      'tool.execute',
      { name: 'slow', args: {} },
      { invocationId: 'inv-slow', sessionId: null, projectRoot: null, timeoutMs: 1_000 }
    );
    const settled = call.catch((error: { code?: string }) => error.code);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await settled).toBe('TIMEOUT');
    expect(workers[0]!.posted).toContainEqual({
      t: 'mux',
      pluginId: slot.slotId,
      frame: { t: 'cancel', invocationId: 'inv-slow' },
    });
  });

  it('treats a crashed slot as an unexpected exit of that plugin only', async () => {
    const workers: FakeSharedWorker[] = [];
    const host = new SharedPluginHost({
      fork: () => {
        const w = new FakeSharedWorker();
        workers.push(w);
        queueMicrotask(() => w.emit('spawn'));
        return w;
      },
      hostPath: '/fake/host.js',
      env: {},
    });
    const aExits: boolean[] = [];
    const bExits: boolean[] = [];
    const slotA = host.createSlot({
      init: { pluginId: 'acme.a', pluginRoot: '/a', main: 'main.mjs', dataDir: '/data/a' },
      handleHostCall: async () => null,
      onExit: ({ unexpected }) => aExits.push(unexpected),
      resident: true,
    });
    const slotB = host.createSlot({
      init: { pluginId: 'acme.b', pluginRoot: '/b', main: 'main.mjs', dataDir: '/data/b' },
      handleHostCall: async () => null,
      onExit: ({ unexpected }) => bExits.push(unexpected),
      resident: true,
    });
    const pA = slotA.ready();
    const pB = slotB.ready();
    await Promise.resolve();
    await Promise.resolve();
    const w = workers[0]!;
    w.reply({ t: 'mux', pluginId: slotA.slotId, frame: { t: 'ready', registered: emptyReg } });
    w.reply({ t: 'mux', pluginId: slotB.slotId, frame: { t: 'ready', registered: emptyReg } });
    await Promise.all([pA, pB]);

    w.reply({ t: 'mux', pluginId: slotA.slotId, frame: { t: 'exited', unexpected: true } });

    expect(aExits).toEqual([true]);
    expect(bExits).toEqual([]);
    expect(slotB.running).toBe(true);
    expect(host.processRunning).toBe(true);
  });

  it('forwards host-log frames to onHostLog callback', async () => {
    const workers: FakeSharedWorker[] = [];
    const hostLogs: Array<{ level: string; message: string }> = [];
    const host = new SharedPluginHost({
      fork: () => {
        const w = new FakeSharedWorker();
        workers.push(w);
        queueMicrotask(() => w.emit('spawn'));
        return w;
      },
      hostPath: '/fake/host.js',
      env: {},
      onHostLog: (level, message) => hostLogs.push({ level, message }),
    });
    const slot = host.createSlot({
      init: { pluginId: 'acme.a', pluginRoot: '/a', main: 'main.mjs', dataDir: '/data/a' },
      handleHostCall: async () => null,
      onExit: () => {},
      resident: true,
    });
    const p = slot.ready();
    await Promise.resolve();
    await Promise.resolve();
    const w = workers[0]!;
    w.reply({ t: 'mux', pluginId: slot.slotId, frame: { t: 'ready', registered: emptyReg } });
    await p;

    w.reply({ t: 'host-log', level: 'error', message: 'acme.a: stale timer boom' });
    w.reply({ t: 'host-log', level: 'warn', message: 'unattributed warning' });

    expect(hostLogs).toEqual([
      { level: 'error', message: 'acme.a: stale timer boom' },
      { level: 'warn', message: 'unattributed warning' },
    ]);
  });
});
