import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  MainToSharedPluginHost,
  SharedPluginHostToMain,
} from '@shared/extensionPlugins/protocol';
import { afterEach, describe, expect, it } from 'vitest';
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
  captureSharedConsole(fakeConsole, scope, transport.send);
  runSharedPluginHost(transport, scope);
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
  return { sent, deliver, waitFor, fakeConsole, scope, getExitCode: () => exitCode };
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

  it('attributes console logs to active pluginId via AsyncLocalStorage', () => {
    const h = createHarness();
    h.scope.run('acme.alpha', () => h.fakeConsole.info('hello from alpha'));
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
  });
});
