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

  describe('槽位重启', () => {
    const setup = (options: { handleHostCall?: () => Promise<unknown>; idleMs?: number } = {}) => {
      const worker = new FakeSharedWorker();
      const host = new SharedPluginHost({
        fork: () => {
          queueMicrotask(() => worker.emit('spawn'));
          return worker;
        },
        hostPath: '/fake/host.js',
        env: {},
      });
      const exits: boolean[] = [];
      const slot = host.createSlot({
        init: { pluginId: 'acme.a', pluginRoot: '/a', main: 'main.mjs', dataDir: '/data/a' },
        handleHostCall: options.handleHostCall ?? (async () => null),
        onExit: ({ unexpected }) => exits.push(unexpected),
        ...(options.idleMs === undefined ? { resident: true } : { idleMs: options.idleMs }),
      });
      /** 宿主侧看到的每次 init 的路由 id */
      const routes = () =>
        worker.posted.flatMap((m) => (m.t === 'mux' && m.frame.t === 'init' ? [m.pluginId] : []));
      const start = async () => {
        const round = routes().length;
        const ready = slot.ready();
        await vi.waitFor(() => expect(routes()).toHaveLength(round + 1));
        const route = routes()[round]!;
        worker.reply({ t: 'mux', pluginId: route, frame: { t: 'ready', registered: emptyReg } });
        await ready;
        return route;
      };
      return { worker, slot, exits, routes, start };
    };

    it('加载期间崩溃时 ready 以加载失败结束，不会一直挂起', async () => {
      const { worker, slot, exits, routes } = setup();
      const outcome = slot.ready().then(
        () => 'ready',
        (error: { code?: string }) => error.code
      );
      await vi.waitFor(() => expect(routes()).toHaveLength(1));
      worker.reply({
        t: 'mux',
        pluginId: routes()[0]!,
        frame: { t: 'exited', unexpected: true },
      });

      const timeout = new Promise((r) => setTimeout(() => r('hung'), 200));
      expect(await Promise.race([outcome, timeout])).toBe('PLUGIN_INIT_FAILED');
      expect(exits).toEqual([true]);
    });

    it('加载期间被主动停掉时 ready 以已退出结束，不算加载失败', async () => {
      const { worker, slot, exits, routes } = setup();
      const outcome = slot.ready().then(
        () => 'ready',
        (error: { code?: string }) => error.code
      );
      await vi.waitFor(() => expect(routes()).toHaveLength(1));
      slot.stop();
      worker.reply({ t: 'mux', pluginId: routes()[0]!, frame: { t: 'exited' } });

      const timeout = new Promise((r) => setTimeout(() => r('hung'), 200));
      expect(await Promise.race([outcome, timeout])).toBe('PLUGIN_EXITED');
      expect(exits).toEqual([false]);
    });

    it('停止超时后重启，旧世代迟到的 exited 不会停掉新实例', async () => {
      vi.useFakeTimers();
      const { worker, slot, exits, start } = setup({ idleMs: 100 });
      const first = await start();
      // 空闲停止后宿主一直没回 exited，宽限期满由 Main 自行收尾
      await vi.advanceTimersByTimeAsync(100 + 3_000);
      expect(exits).toEqual([false]);
      await start();
      worker.reply({ t: 'mux', pluginId: first, frame: { t: 'exited' } });

      expect(slot.running).toBe(true);
      expect(exits).toEqual([false]);
    });

    it('旧世代宿主调用的迟到应答不会发给新世代', async () => {
      const finish: Array<(value: unknown) => void> = [];
      const { worker, start } = setup({
        handleHostCall: () => new Promise((resolve) => finish.push(resolve)),
      });
      const first = await start();
      const call = { t: 'call', id: 'h1', api: 'config.get', args: {} } as const;
      worker.reply({ t: 'mux', pluginId: first, frame: call });
      worker.reply({ t: 'mux', pluginId: first, frame: { t: 'exited', unexpected: true } });
      const second = await start();
      worker.reply({ t: 'mux', pluginId: second, frame: call });

      finish[0]!('old');
      finish[1]!('new');
      await vi.waitFor(() =>
        expect(worker.posted).toContainEqual({
          t: 'mux',
          pluginId: second,
          frame: { t: 'res', id: 'h1', ok: true, value: 'new' },
        })
      );
      expect(worker.posted).not.toContainEqual({
        t: 'mux',
        pluginId: second,
        frame: { t: 'res', id: 'h1', ok: true, value: 'old' },
      });
    });

    it('配置 cwd 时透传给共享宿主进程，避免继承程序安装目录', async () => {
      const fork = vi.fn((_path: string, _args: string[], options: WorkerForkOptions) => {
        expect(options.cwd).toBe('/user-data/extension-plugins');
        const w = new FakeSharedWorker();
        queueMicrotask(() => w.emit('spawn'));
        return w;
      });
      const host = new SharedPluginHost({
        fork,
        hostPath: '/fake/host.js',
        env: {},
        cwd: '/user-data/extension-plugins',
      });
      const slot = host.createSlot({
        init: { pluginId: 'acme.a', pluginRoot: '/a', main: 'main.mjs', dataDir: '/data/a' },
        handleHostCall: async () => null,
        onExit: () => {},
      });
      const p = slot.ready();
      await Promise.resolve();
      expect(fork).toHaveBeenCalledTimes(1);
      await host.dispose();
      await p.catch(() => {});
    });
  });
});
