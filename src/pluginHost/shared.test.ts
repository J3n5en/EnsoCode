import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  MainToSharedPluginHost,
  SharedPluginHostToMain,
} from '@shared/extensionPlugins/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureSharedConsole, runSharedPluginHost, type SharedHostTransport } from './shared';

const temps: string[] = [];

function makePlugin(id: string, code: string): { root: string; dataDir: string } {
  const root = mkdtempSync(join(tmpdir(), `enso-shared-host-${id}-`));
  temps.push(root);
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(root, 'enso-plugin.json'),
    JSON.stringify({
      id,
      version: '1.0.0',
      name: id,
      main: 'main.mjs',
      contributes: {
        agentTools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object' } }],
      },
    })
  );
  writeFileSync(join(root, 'main.mjs'), code);
  return { root, dataDir };
}

function createHarness() {
  const sent: SharedPluginHostToMain[] = [];
  let listener: ((msg: unknown) => void) | null = null;
  let exitCode: number | null = null;
  const scope = new AsyncLocalStorage<string>();
  const fakeConsole = {
    log: (..._args: unknown[]) => {},
    info: (..._args: unknown[]) => {},
    warn: (..._args: unknown[]) => {},
    error: (..._args: unknown[]) => {},
    debug: (..._args: unknown[]) => {},
  };
  const transport: SharedHostTransport = {
    send: (msg) => sent.push(msg),
    onMessage: (handler) => {
      listener = handler;
    },
    exit: (code) => {
      exitCode = code;
    },
  };
  const host = runSharedPluginHost(transport, scope);
  captureSharedConsole(fakeConsole, scope, transport.send, (key) => host.isGenerationActive(key));
  const deliver = (msg: MainToSharedPluginHost) => listener?.(msg);
  const waitFor = async <T extends SharedPluginHostToMain>(
    predicate: (m: SharedPluginHostToMain) => m is T
  ): Promise<T> => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const hit = sent.find(predicate);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timeout waiting for message; got=${JSON.stringify(sent)}`);
  };
  return { sent, deliver, waitFor, fakeConsole, scope, host, getExitCode: () => exitCode };
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('runSharedPluginHost', () => {
  it('multiplexes multiple plugins in one process and isolates slot shutdown', async () => {
    const h = createHarness();
    const a = makePlugin(
      'acme.alpha',
      `export function activate(enso) {
        enso.tools.register('ping', async () => ({ content: 'pong-alpha:' + enso.dataDir }));
      }`
    );
    const b = makePlugin(
      'acme.beta',
      `export function activate(enso) {
        enso.tools.register('ping', async () => ({ content: 'pong-beta:' + enso.dataDir }));
      }`
    );

    h.deliver({
      t: 'mux',
      pluginId: 'acme.alpha',
      frame: {
        t: 'init',
        pluginId: 'acme.alpha',
        pluginRoot: a.root,
        main: 'main.mjs',
        dataDir: a.dataDir,
      },
    });
    h.deliver({
      t: 'mux',
      pluginId: 'acme.beta',
      frame: {
        t: 'init',
        pluginId: 'acme.beta',
        pluginRoot: b.root,
        main: 'main.mjs',
        dataDir: b.dataDir,
      },
    });

    await h.waitFor(
      (m): m is Extract<SharedPluginHostToMain, { t: 'mux' }> =>
        m.t === 'mux' && m.pluginId === 'acme.alpha' && m.frame.t === 'ready'
    );
    await h.waitFor(
      (m): m is Extract<SharedPluginHostToMain, { t: 'mux' }> =>
        m.t === 'mux' && m.pluginId === 'acme.beta' && m.frame.t === 'ready'
    );

    // 停掉 alpha 槽位，不影响 beta 槽位，也不退出进程
    h.deliver({ t: 'mux', pluginId: 'acme.alpha', frame: { t: 'shutdown' } });
    await h.waitFor(
      (m): m is Extract<SharedPluginHostToMain, { t: 'mux' }> =>
        m.t === 'mux' && m.pluginId === 'acme.alpha' && m.frame.t === 'exited'
    );
    expect(h.getExitCode()).toBeNull();

    // beta 仍可正常响应工具调用
    h.deliver({
      t: 'mux',
      pluginId: 'acme.beta',
      frame: {
        t: 'call',
        id: 'c1',
        method: 'tool.execute',
        payload: { name: 'ping', args: {} },
        invocationId: 'inv-1',
        sessionId: null,
        projectRoot: null,
      },
    });
    const res = await h.waitFor(
      (m): m is Extract<SharedPluginHostToMain, { t: 'mux' }> =>
        m.t === 'mux' && m.pluginId === 'acme.beta' && m.frame.t === 'res' && m.frame.id === 'c1'
    );
    expect(res.frame).toEqual({
      t: 'res',
      id: 'c1',
      ok: true,
      value: { content: `pong-beta:${b.dataDir}` },
    });

    // host-shutdown 优雅停止所有剩余槽位并退出进程
    h.deliver({ t: 'host-shutdown' });
    await h.waitFor(
      (m): m is Extract<SharedPluginHostToMain, { t: 'mux' }> =>
        m.t === 'mux' && m.pluginId === 'acme.beta' && m.frame.t === 'exited'
    );
    expect(h.getExitCode()).toBe(0);
  });

  it('attributes console logs to active pluginId and routes exited generation logs to host-log', async () => {
    const h = createHarness();
    const capturedScopes: string[] = [];
    const a = makePlugin(
      'acme.alpha',
      `export function activate(enso) {
        enso.tools.register('ping', async () => ({ content: 'ok' }));
      }`
    );
    h.deliver({
      t: 'mux',
      pluginId: 'acme.alpha',
      frame: {
        t: 'init',
        pluginId: 'acme.alpha',
        pluginRoot: a.root,
        main: 'main.mjs',
        dataDir: a.dataDir,
      },
    });
    await h.waitFor(
      (m): m is Extract<SharedPluginHostToMain, { t: 'mux' }> =>
        m.t === 'mux' && m.pluginId === 'acme.alpha' && m.frame.t === 'ready'
    );
    // 借用生成的第一代作用域 key
    const gen1 = 'acme.alpha\x001';
    capturedScopes.push(gen1);
    h.scope.run(gen1, () => h.fakeConsole.info('hello from alpha'));
    h.fakeConsole.warn('host warning');
    expect(h.sent).toContainEqual({
      t: 'mux',
      pluginId: 'acme.alpha',
      frame: { t: 'log', level: 'info', message: 'hello from alpha' },
    });
    expect(h.sent).toContainEqual({
      t: 'host-log',
      level: 'warn',
      message: 'host warning',
    });

    // 停掉第一代后，遗留作用域的日志与 unhandledRejection 全部走 host-log 并带插件 id
    h.deliver({ t: 'mux', pluginId: 'acme.alpha', frame: { t: 'shutdown' } });
    await h.waitFor(
      (m): m is Extract<SharedPluginHostToMain, { t: 'mux' }> =>
        m.t === 'mux' && m.pluginId === 'acme.alpha' && m.frame.t === 'exited'
    );
    h.scope.run(capturedScopes[0]!, () => {
      h.fakeConsole.info('stale console');
      h.host.logCurrentSlot('error', 'unhandledRejection: stale');
    });
    expect(h.sent).toContainEqual({
      t: 'host-log',
      level: 'info',
      message: 'acme.alpha: stale console',
    });
    expect(h.sent).toContainEqual({
      t: 'host-log',
      level: 'error',
      message: 'acme.alpha: unhandledRejection: stale',
    });
  });

  it('stops only the slot an uncaught exception belongs to and keeps serving the others', async () => {
    const h = createHarness();
    const code = (tag: string) => `export function activate(enso) {
      enso.tools.register('ping', async () => ({ content: 'pong-${tag}' }));
    }`;
    const a = makePlugin('acme.alpha', code('alpha'));
    const b = makePlugin('acme.beta', code('beta'));
    for (const [pluginId, dir] of [
      ['acme.alpha', a],
      ['acme.beta', b],
    ] as const) {
      h.deliver({
        t: 'mux',
        pluginId,
        frame: {
          t: 'init',
          pluginId,
          pluginRoot: dir.root,
          main: 'main.mjs',
          dataDir: dir.dataDir,
        },
      });
      await h.waitFor(
        (m): m is Extract<SharedPluginHostToMain, { t: 'mux' }> =>
          m.t === 'mux' && m.pluginId === pluginId && m.frame.t === 'ready'
      );
    }

    // Node 在 uncaughtException 里保留抛出处的 AsyncLocalStorage 世代上下文
    const contained = h.scope.run('acme.alpha\x001', () =>
      h.host.failCurrentSlot(new Error('boom'))
    );

    expect(contained).toBe(true);
    expect(h.getExitCode()).toBeNull();
    await h.waitFor(
      (m): m is Extract<SharedPluginHostToMain, { t: 'mux' }> =>
        m.t === 'mux' &&
        m.pluginId === 'acme.alpha' &&
        m.frame.t === 'exited' &&
        m.frame.unexpected === true
    );
    expect(
      h.sent.some(
        (m) =>
          m.t === 'mux' &&
          m.pluginId === 'acme.alpha' &&
          m.frame.t === 'log' &&
          m.frame.level === 'error' &&
          m.frame.message.includes('boom')
      )
    ).toBe(true);

    h.deliver({
      t: 'mux',
      pluginId: 'acme.beta',
      frame: {
        t: 'call',
        id: 'c2',
        method: 'tool.execute',
        payload: { name: 'ping', args: {} },
        invocationId: 'inv-2',
        sessionId: null,
        projectRoot: null,
      },
    });
    const res = await h.waitFor(
      (m): m is Extract<SharedPluginHostToMain, { t: 'mux' }> =>
        m.t === 'mux' && m.pluginId === 'acme.beta' && m.frame.t === 'res' && m.frame.id === 'c2'
    );
    expect(res.frame).toEqual({ t: 'res', id: 'c2', ok: true, value: { content: 'pong-beta' } });

    // 归不到任何槽位的异常交还给调用方整体退出
    expect(h.host.failCurrentSlot(new Error('host bug'))).toBe(false);
  });

  it('ignores stale generation errors after restart so the healthy new instance keeps running', async () => {
    const h = createHarness();
    const p = makePlugin(
      'acme.restarted',
      `export function activate(enso) {
        enso.tools.register('ping', async () => ({ content: 'healthy' }));
      }`
    );
    const startSlot = async (round: number) => {
      h.deliver({
        t: 'mux',
        pluginId: 'acme.restarted',
        frame: {
          t: 'init',
          pluginId: 'acme.restarted',
          pluginRoot: p.root,
          main: 'main.mjs',
          dataDir: p.dataDir,
        },
      });
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (
          h.sent.filter(
            (m) => m.t === 'mux' && m.pluginId === 'acme.restarted' && m.frame.t === 'ready'
          ).length > round
        )
          return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('timeout waiting ready');
    };

    await startSlot(0);
    // 第一代崩溃退出
    expect(
      h.scope.run('acme.restarted\x001', () => h.host.failCurrentSlot(new Error('gen1 boom')))
    ).toBe(true);
    await h.waitFor(
      (m): m is Extract<SharedPluginHostToMain, { t: 'mux' }> =>
        m.t === 'mux' && m.pluginId === 'acme.restarted' && m.frame.t === 'exited'
    );

    // 复用同一 slotId 启动第二代健康实例
    await startSlot(1);

    // 已退出的第一代遗留定时器再次抛错：不应停掉第二代，应转入 host-log
    expect(
      h.scope.run('acme.restarted\x001', () =>
        h.host.failCurrentSlot(new Error('stale timer boom'))
      )
    ).toBe(true);
    expect(
      h.sent.filter(
        (m) => m.t === 'mux' && m.pluginId === 'acme.restarted' && m.frame.t === 'exited'
      )
    ).toHaveLength(1);
    expect(
      h.sent.some(
        (m) =>
          m.t === 'host-log' &&
          m.level === 'error' &&
          m.message.includes('acme.restarted') &&
          m.message.includes('stale timer boom')
      )
    ).toBe(true);

    // 第二代依然可正常处理工具调用
    h.deliver({
      t: 'mux',
      pluginId: 'acme.restarted',
      frame: {
        t: 'call',
        id: 'c-healthy',
        method: 'tool.execute',
        payload: { name: 'ping', args: {} },
        invocationId: 'inv-healthy',
        sessionId: null,
        projectRoot: null,
      },
    });
    const res = await h.waitFor(
      (m): m is Extract<SharedPluginHostToMain, { t: 'mux' }> =>
        m.t === 'mux' &&
        m.pluginId === 'acme.restarted' &&
        m.frame.t === 'res' &&
        m.frame.id === 'c-healthy'
    );
    expect(res.frame).toEqual({
      t: 'res',
      id: 'c-healthy',
      ok: true,
      value: { content: 'healthy' },
    });
  });

  it('calls deactivate once on crash with 500ms cap and ignores re-entrant errors during deactivate', async () => {
    const h = createHarness();
    const countFile = join(mkdtempSync(join(tmpdir(), 'enso-crash-deact-')), 'count.txt');
    temps.push(join(countFile, '..'));
    const p = makePlugin(
      'acme.deact',
      `import { appendFileSync } from 'node:fs';
      export function activate() {}
      export async function deactivate() {
        appendFileSync(${JSON.stringify(countFile)}, '1');
        // 模拟 deactivate 卡死超过 500ms
        await new Promise(() => {});
      }`
    );
    h.deliver({
      t: 'mux',
      pluginId: 'acme.deact',
      frame: {
        t: 'init',
        pluginId: 'acme.deact',
        pluginRoot: p.root,
        main: 'main.mjs',
        dataDir: p.dataDir,
      },
    });
    await h.waitFor(
      (m): m is Extract<SharedPluginHostToMain, { t: 'mux' }> =>
        m.t === 'mux' && m.pluginId === 'acme.deact' && m.frame.t === 'ready'
    );

    const start = Date.now();
    h.scope.run('acme.deact\x001', () => h.host.failCurrentSlot(new Error('first crash')));
    // deactivate 进行中再次触发同一世代的异常：不应二次触发 crash 或 exited
    h.scope.run('acme.deact\x001', () =>
      h.host.failCurrentSlot(new Error('second crash in deact'))
    );
    await h.waitFor(
      (m): m is Extract<SharedPluginHostToMain, { t: 'mux' }> =>
        m.t === 'mux' && m.pluginId === 'acme.deact' && m.frame.t === 'exited'
    );
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(elapsed).toBeLessThan(1500);
    expect(
      h.sent.filter((m) => m.t === 'mux' && m.pluginId === 'acme.deact' && m.frame.t === 'exited')
    ).toHaveLength(1);
    expect(readFileSync(countFile, 'utf8')).toBe('1');
  });

  it('still reaps the children of a slot that was restarted after a crash', async () => {
    const h = createHarness();
    const p = makePlugin(
      'acme.crashy',
      `import { spawn } from 'node:child_process';
      let child = null;
      export function activate(enso) {
        enso.tools.register('ping', async () => {
          if (!child) child = spawn('sleep', ['30'], { stdio: 'ignore' });
          return { content: String(child.pid) };
        });
      }`
    );
    const pids: number[] = [];
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const until = async (cond: () => boolean) => {
      const deadline = Date.now() + 3000;
      while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    };
    try {
      for (let round = 0; round < 2; round++) {
        h.deliver({
          t: 'mux',
          pluginId: 'acme.crashy',
          frame: {
            t: 'init',
            pluginId: 'acme.crashy',
            pluginRoot: p.root,
            main: 'main.mjs',
            dataDir: p.dataDir,
          },
        });
        await until(
          () => h.sent.filter((m) => m.t === 'mux' && m.frame.t === 'ready').length > round
        );
        const id = `c${round}`;
        h.deliver({
          t: 'mux',
          pluginId: 'acme.crashy',
          frame: {
            t: 'call',
            id,
            method: 'tool.execute',
            payload: { name: 'ping', args: {} },
            invocationId: `inv-${round}`,
            sessionId: null,
            projectRoot: null,
          },
        });
        const res = await h.waitFor(
          (m): m is Extract<SharedPluginHostToMain, { t: 'mux' }> =>
            m.t === 'mux' && m.frame.t === 'res' && m.frame.id === id
        );
        const frame = res.frame as { value: { content: string } };
        pids.push(Number(frame.value.content));
        if (round === 0) {
          h.scope.run('acme.crashy\x001', () => h.host.failCurrentSlot(new Error('boom')));
          await until(() => !alive(pids[0]!));
          expect(alive(pids[0]!)).toBe(false);
        }
      }
      expect(alive(pids[1]!)).toBe(true);

      h.deliver({ t: 'mux', pluginId: 'acme.crashy', frame: { t: 'shutdown' } });
      await until(() => !alive(pids[1]!));
      expect(alive(pids[1]!)).toBe(false);
    } finally {
      for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL');
    }
  });

  describe('世代收尾', () => {
    type Mux = Extract<SharedPluginHostToMain, { t: 'mux' }>;
    const init = (id: string, dir: { root: string; dataDir: string }): MainToSharedPluginHost => ({
      t: 'mux',
      pluginId: id,
      frame: {
        t: 'init',
        pluginId: id,
        pluginRoot: dir.root,
        main: 'main.mjs',
        dataDir: dir.dataDir,
      },
    });
    const frame =
      (id: string, t: Mux['frame']['t']) =>
      (m: SharedPluginHostToMain): m is Mux =>
        m.t === 'mux' && m.pluginId === id && m.frame.t === t;
    const crash = (h: ReturnType<typeof createHarness>, id: string) =>
      h.scope.run(`${id}\x001`, () => h.host.failCurrentSlot(new Error('boom')));
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    it('崩溃后的 deactivate 能拿到宿主 API 的应答并做完收尾', async () => {
      const h = createHarness();
      const p = makePlugin(
        'acme.save',
        `import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        let api;
        export function activate(enso) { api = enso; }
        export async function deactivate() {
          await api.config.get();
          writeFileSync(join(api.dataDir, 'saved.txt'), 'saved');
        }`
      );
      h.deliver(init('acme.save', p));
      await h.waitFor(frame('acme.save', 'ready'));

      crash(h, 'acme.save');
      const call = await h.waitFor(frame('acme.save', 'call'));
      h.deliver({
        t: 'mux',
        pluginId: 'acme.save',
        frame: { t: 'res', id: (call.frame as { id: string }).id, ok: true, value: null },
      });
      await h.waitFor(frame('acme.save', 'exited'));

      expect(existsSync(join(p.dataDir, 'saved.txt'))).toBe(true);
    });

    it('已退出世代的遗留定时器再拉起的子进程会被立即回收', async () => {
      const h = createHarness();
      const p = makePlugin(
        'acme.late',
        `import { spawn } from 'node:child_process';
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        export function activate(enso) {
          setTimeout(() => {
            const child = spawn('sleep', ['30'], { stdio: 'ignore' });
            writeFileSync(join(enso.dataDir, 'pid.txt'), String(child.pid));
          }, 200);
        }`
      );
      h.deliver(init('acme.late', p));
      await h.waitFor(frame('acme.late', 'ready'));
      h.deliver({ t: 'mux', pluginId: 'acme.late', frame: { t: 'shutdown' } });
      await h.waitFor(frame('acme.late', 'exited'));

      const pidFile = join(p.dataDir, 'pid.txt');
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), 3000);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      try {
        await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), 2000);
      } finally {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
    });

    it('入口模块还在加载时被停掉，之后不再执行 activate', async () => {
      const h = createHarness();
      const p = makePlugin(
        'acme.slowload',
        `import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        await new Promise((r) => setTimeout(r, 150));
        export function activate(enso) {
          writeFileSync(join(enso.dataDir, 'activated.txt'), '1');
        }`
      );
      h.deliver(init('acme.slowload', p));
      h.deliver({ t: 'mux', pluginId: 'acme.slowload', frame: { t: 'shutdown' } });
      await h.waitFor(frame('acme.slowload', 'exited'));
      await sleep(400);

      expect(existsSync(join(p.dataDir, 'activated.txt'))).toBe(false);
    });

    it('activate 期间已崩溃的世代不再上报 ready', async () => {
      const h = createHarness();
      const p = makePlugin(
        'acme.crashload',
        `import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        export async function activate(enso) {
          writeFileSync(join(enso.dataDir, 'started.txt'), '1');
          await new Promise((r) => setTimeout(r, 100));
        }
        export async function deactivate() {
          await new Promise((r) => setTimeout(r, 300));
        }`
      );
      h.deliver(init('acme.crashload', p));
      await vi.waitFor(() => expect(existsSync(join(p.dataDir, 'started.txt'))).toBe(true), 3000);
      crash(h, 'acme.crashload');
      await h.waitFor(frame('acme.crashload', 'exited'));

      expect(h.sent.some(frame('acme.crashload', 'ready'))).toBe(false);
    });
  });
});
