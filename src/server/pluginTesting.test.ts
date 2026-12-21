import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  missingPermission,
  PLUGIN_API_PERMISSIONS,
  permissionDeniedMessage,
} from '@shared/extensionPlugins/apiPermissions';
import {
  applyInterceptResult,
  BEFORE_AGENT_START_APPEND_MAX,
  failClosedResult,
  initialInterceptState,
  type PluginInterceptEvent,
} from '@shared/extensionPlugins/events';
import { PLUGIN_HOST_APIS, type PluginHostApi } from '@shared/extensionPlugins/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { PLUGIN_TESTING_SOURCE } from './pluginTesting';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.length = 0;
});

interface TestCtx {
  sessionId: string;
  progress: (text?: string) => Promise<void>;
}

interface Mounted {
  enso: {
    pluginId: string;
    tools: { register: (name: string, handler: unknown, meta?: unknown) => unknown };
    commands: { register: (id: string, handler: unknown, meta?: unknown) => unknown };
    events: { on: (event: string, handler: (data: unknown, ctx: TestCtx) => unknown) => unknown };
    schedules: { register: (id: string, handler: unknown) => unknown };
    exports: { handle: (name: string, handler: unknown) => unknown };
    renderer: { handle: (name: string, handler: (args: unknown) => unknown) => unknown };
    ui: {
      status: { update: (text: string) => Promise<unknown> };
      notify: (title: string, body?: string, options?: unknown) => Promise<unknown>;
      view: { emit: (name: string, data?: unknown) => Promise<unknown> };
    };
    config: { get: () => Promise<unknown>; set: (patch: unknown) => Promise<unknown> };
    fs: { readText: (path: string) => Promise<unknown> };
    session: {
      list: (options?: { scope?: string }) => Promise<{ current: string; sessions: unknown[] }>;
      status: (sessionId?: string) => Promise<unknown>;
      onTurnEnd: (listener: (event: { sessionId: string }) => void) => unknown;
    };
    [key: string]: unknown;
  };
  calls: { api: string; args: unknown[] }[];
  logs: { level: string; args: unknown[] }[];
  tool: (name: string, args: unknown, ctx?: TestCtx) => Promise<unknown>;
  command: (id: string, ctx?: TestCtx) => Promise<unknown>;
  fire: (event: string, data: unknown, ctx?: TestCtx, opts?: FireOptions) => Promise<unknown>;
  schedule: (id: string) => Promise<unknown>;
  method: (name: string, args: unknown, ctx?: TestCtx) => Promise<unknown>;
  exported: (name: string, args: unknown, ctx?: TestCtx) => Promise<unknown>;
  turnEnd: (sessionId: string) => Promise<void>;
}

interface FireOptions {
  timeoutMs?: number;
  totalTimeoutMs?: number;
}

interface Harness {
  mountMain: (
    activate: (enso: Mounted['enso']) => unknown,
    options?: {
      manifest?: object;
      dir?: string | URL;
      config?: Record<string, unknown>;
      host?: Record<string, (...args: any[]) => unknown>;
      pluginId?: string;
    }
  ) => Promise<Mounted>;
  fire: (
    mounts: readonly Mounted[],
    event: string,
    data: unknown,
    ctx?: unknown,
    opts?: FireOptions
  ) => Promise<unknown>;
}

async function loadHarness(): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'enso-plugin-testing-'));
  roots.push(root);
  const file = join(root, 'enso-testing.mjs');
  writeFileSync(file, PLUGIN_TESTING_SOURCE);
  return (await import(/* @vite-ignore */ pathToFileURL(file).href)) as Harness;
}

const replayManifest = {
  id: 'test.plugin',
  permissions: ['fs.read', 'agent.tool', 'agent.observe', 'process.background'],
  contributes: {
    agentTools: [{ name: 'echo' }],
    commands: [{ id: 'show' }],
    events: [{ event: 'session_start' }],
    schedules: [{ id: 'sweep' }],
  },
};

function leaves(value: unknown, prefix = ''): [string, (...args: any[]) => unknown][] {
  if (!value || typeof value !== 'object') return [];
  const found: [string, (...args: any[]) => unknown][] = [];
  for (const key of Object.keys(value)) {
    const child = (value as Record<string, unknown>)[key];
    const name = prefix ? `${prefix}.${key}` : key;
    if (typeof child === 'function') found.push([name, child as (...args: any[]) => unknown]);
    else found.push(...leaves(child, name));
  }
  return found;
}

const REGISTRATION = new Set([
  'tools.register',
  'commands.register',
  'triggers.register',
  'renderer.handle',
  'events.on',
  'schedules.register',
  'exports.handle',
]);

/** 公开名字 → 宿主 API。漏掉一边，下面的遍历会失败。 */
const PUBLIC_API: Record<string, PluginHostApi> = {
  'plugins.call': 'plugin.call',
  'artifacts.write': 'artifact.write',
  'session.inject': 'session.inject',
  'session.abort': 'session.abort',
  'session.answerAsk': 'session.answerAsk',
  'session.list': 'session.list',
  'session.status': 'session.status',
  'session.focus': 'session.focus',
  'session.focusSubagent': 'session.focusSubagent',
  'session.openChildRun': 'session.openChildRun',
  'session.create': 'session.create',
  'session.onTurnEnd': 'session.watchTurnEnd',
  'session.setBadges': 'session.setBadges',
  'session.getMetadata': 'session.getMetadata',
  'session.setMetadata': 'session.setMetadata',
  'session.listMetadata': 'session.listMetadata',
  'claims.claim': 'claims.claim',
  'claims.renew': 'claims.renew',
  'claims.release': 'claims.release',
  'claims.list': 'claims.list',
  'threads.open': 'threads.open',
  'threads.bindPr': 'threads.bindPr',
  'threads.routePrEvent': 'threads.routePrEvent',
  'threads.list': 'threads.list',
  'host.capabilities': 'host.capabilities',
  'contact.register': 'contact.register',
  'contact.inbound': 'contact.inbound',
  'contact.setStatus': 'contact.setStatus',
  'agent.run': 'agent.run',
  'fs.readText': 'fs.readText',
  'fs.writeText': 'fs.writeText',
  'net.fetch': 'net.fetch',
  'ui.notify': 'ui.notify',
  'ui.emit': 'ui.viewEvent',
  'ui.view.emit': 'ui.viewEvent',
  'ui.view.emitToSession': 'ui.viewEvent',
  'ui.view.open': 'ui.viewOpen',
  'ui.view.close': 'ui.viewClose',
  'ui.clipboard.writeText': 'ui.clipboard',
  'ui.status.update': 'ui.statusUpdate',
  'ui.openExternal': 'ui.openExternal',
  'composer.readDraft': 'composer.readDraft',
  'composer.insertText': 'composer.insertText',
  'composer.replaceDraft': 'composer.replaceDraft',
  'config.get': 'config.get',
  'config.set': 'config.set',
  'mcp.tools': 'mcp.tools',
  'mcp.call': 'mcp.call',
};

const HOST_ONLY = new Set<PluginHostApi>([
  'agent.cancel',
  'tool.progress',
  'contrib.register',
  'contrib.unregister',
]);

function invokeLeaf(name: string, fn: (...args: any[]) => unknown) {
  if (name === 'contact.register') return fn('chan', { sendText() {}, caps: {} });
  if (name === 'session.onTurnEnd') return fn(() => {});
  return fn();
}

async function settle(value: unknown): Promise<{ ok: true } | { ok: false; error: unknown }> {
  try {
    await Promise.resolve(value);
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

const toolPayload = { toolCallId: 't', toolName: 'bash', input: { cmd: 'ls' } };

function interceptManifest(
  pluginId: string,
  event: string,
  extra?: { failClosed?: boolean; tools?: string[]; name?: string }
) {
  return {
    id: pluginId,
    name: extra?.name ?? pluginId,
    permissions: ['agent.intercept'],
    contributes: {
      events: [
        {
          event,
          mode: 'intercept' as const,
          ...(extra?.failClosed ? { failClosed: true } : {}),
          ...(extra?.tools ? { tools: extra.tools } : {}),
        },
      ],
    },
  };
}

describe('PLUGIN_TESTING_SOURCE', () => {
  it('只从 node: 导入，能挂载 main 并回放工具、命令和事件', async () => {
    expect(PLUGIN_TESTING_SOURCE).toMatch(/export\s+async\s+function\s+mountMain/);
    const specifiers = [...PLUGIN_TESTING_SOURCE.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map(
      (match) => match[1]
    );
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.every((specifier) => specifier?.startsWith('node:'))).toBe(true);

    const { mountMain } = await loadHarness();
    const mounted = await mountMain(
      async (enso) => {
        enso.tools.register('echo', (args: unknown, ctx: TestCtx) => ({
          args,
          sessionId: ctx.sessionId,
        }));
        enso.commands.register('show', async (ctx: TestCtx) => {
          const status = await enso.ui.status.update('busy');
          return { sessionId: ctx.sessionId, status };
        });
        enso.events.on('session_start', (data, ctx) => ({ data, sessionId: ctx.sessionId }));
        enso.schedules.register('sweep', (ctx: TestCtx) => ctx.sessionId);
        enso.renderer.handle('ping', (args) => args);
      },
      {
        manifest: replayManifest,
        config: { token: 'x' },
        host: {
          'ui.status.update': (text: string) => ({ echoed: text }),
          'fs.readText': (path: string) => `read:${path}`,
        },
      }
    );

    expect(await mounted.tool('echo', { q: 1 })).toEqual({
      args: { q: 1 },
      sessionId: 'test-session',
    });
    expect(
      await mounted.tool('echo', { q: 2 }, { sessionId: 'other', progress: async () => {} })
    ).toEqual({ args: { q: 2 }, sessionId: 'other' });
    expect(await mounted.command('show')).toEqual({
      sessionId: 'test-session',
      status: { echoed: 'busy' },
    });
    expect(mounted.calls).toContainEqual({ api: 'ui.status.update', args: ['busy'] });
    expect(await mounted.fire('session_start', { ok: true })).toEqual({
      data: { ok: true },
      sessionId: 'test-session',
    });
    expect(await mounted.schedule('sweep')).toBe('test-session');
    expect(await mounted.method('ping', { n: 1 })).toEqual({ n: 1 });
    expect(await mounted.enso.config.get()).toEqual({ token: 'x' });
    expect(mounted.calls).toContainEqual({ api: 'config.get', args: [] });
    expect(await mounted.enso.fs.readText('a.txt')).toBe('read:a.txt');
    expect(mounted.calls).toContainEqual({ api: 'fs.readText', args: ['a.txt'] });
  });

  it('ui.notify 缺省按已送达返回，旧插件解构 status 不会崩', async () => {
    const { mountMain } = await loadHarness();
    const mounted = await mountMain(async () => {}, {
      manifest: { permissions: ['ui.notify'] },
    });
    await expect(mounted.enso.ui.notify('t', 'b', { key: 'k' })).resolves.toEqual({
      status: 'sent',
    });
    expect(mounted.calls).toContainEqual({ api: 'ui.notify', args: ['t', 'b', { key: 'k' }] });
  });

  it('调用未注册的 handler 时报错', async () => {
    const { mountMain } = await loadHarness();
    const mounted = await mountMain(async () => {}, { manifest: {} });
    await expect(mounted.tool('missing', {})).rejects.toThrow('未注册: tool missing');
    await expect(mounted.command('missing')).rejects.toThrow('未注册: command missing');
    await expect(mounted.fire('missing', null)).rejects.toThrow('未注册: event missing');
    await expect(mounted.schedule('missing')).rejects.toThrow('未注册: schedule missing');
    await expect(mounted.method('missing', {})).rejects.toThrow('未注册: method missing');
    await expect(mounted.exported('missing', {})).rejects.toThrow('未注册: export missing');
  });

  it('清单可以从对象、目录或 file URL 来，缺了或解析不了就报路径和两个选项', async () => {
    const { mountMain } = await loadHarness();
    await expect(mountMain(async () => {})).rejects.toThrow(/enso-plugin\.json/);
    await expect(mountMain(async () => {})).rejects.toThrow(/options\.manifest/);
    await expect(mountMain(async () => {})).rejects.toThrow(/options\.dir/);

    const broken = mkdtempSync(join(tmpdir(), 'enso-plugin-testing-bad-'));
    roots.push(broken);
    writeFileSync(join(broken, 'enso-plugin.json'), '{');
    await expect(mountMain(async () => {}, { dir: broken })).rejects.toThrow(
      new RegExp(`无法读取插件清单 ${broken}/enso-plugin\\.json`)
    );
    await expect(mountMain(async () => {}, { dir: pathToFileURL(broken).href })).rejects.toThrow(
      /options\.manifest/
    );

    const fromObject = await mountMain(async () => {}, {
      dir: broken,
      manifest: { id: 'from.options' },
    });
    expect(fromObject.enso.pluginId).toBe('from.options');

    const dir = mkdtempSync(join(tmpdir(), 'enso-plugin-testing-dir-'));
    roots.push(dir);
    writeFileSync(
      join(dir, 'enso-plugin.json'),
      JSON.stringify({ id: 'from.dir', permissions: ['config'] })
    );
    const fromDir = await mountMain(async () => {}, { dir });
    expect(fromDir.enso.pluginId).toBe('from.dir');
    const fromUrl = await mountMain(async () => {}, { dir: pathToFileURL(dir).href });
    expect(fromUrl.enso.pluginId).toBe('from.dir');
    const fromUrlObject = await mountMain(async () => {}, {
      dir: new URL('./', pathToFileURL(`${dir}/`)),
    });
    expect(fromUrlObject.enso.pluginId).toBe('from.dir');
    const override = await mountMain(async () => {}, {
      dir,
      pluginId: 'override.id',
    });
    expect(override.enso.pluginId).toBe('override.id');
  });

  it('未声明的事件、定时任务和导出会同步抛 TypeError，sessionOpen 视为 session_open', async () => {
    const { mountMain } = await loadHarness();
    await expect(
      mountMain(
        (enso) => {
          enso.events.on('nope', () => {});
        },
        { manifest: { id: 't.plugin' } }
      )
    ).rejects.toThrow(TypeError);
    await expect(
      mountMain(
        (enso) => {
          enso.events.on('nope', () => {});
        },
        { manifest: { id: 't.plugin' } }
      )
    ).rejects.toThrow('清单未声明事件 nope');
    await expect(
      mountMain(
        (enso) => {
          enso.schedules.register('sweep', () => {});
        },
        { manifest: {} }
      )
    ).rejects.toThrow('清单未声明定时任务 sweep');
    await expect(
      mountMain(
        (enso) => {
          enso.exports.handle('lookup', () => {});
        },
        { manifest: {} }
      )
    ).rejects.toThrow('清单未声明导出 lookup');

    const mounted = await mountMain(
      (enso) => {
        enso.events.on('session_open', () => 'opened');
        enso.exports.handle('lookup', (args: unknown) => args);
      },
      {
        manifest: {
          contributes: { sessionOpen: {}, exports: [{ name: 'lookup' }] },
        },
      }
    );
    expect(await mounted.fire('session_open', {})).toBe('opened');
    expect(await mounted.exported('lookup', { q: 1 })).toEqual({ q: 1 });
  });

  it('动态工具和命令照配额注册，超额以 QUOTA 拒绝', async () => {
    const { mountMain } = await loadHarness();
    let enso: Mounted['enso'] | undefined;
    await mountMain(
      (api) => {
        enso = api;
      },
      { manifest: { id: 't.plugin', contributes: { dynamic: { tools: 1, commands: 1 } } } }
    );
    const meta = { description: '查找', parameters: { type: 'object' } };
    expect(() => enso?.tools.register('Bad', () => {}, meta)).toThrow('工具名不合法：Bad');
    expect(() => enso?.tools.register('alpha', () => {})).toThrow('工具 alpha 需要 meta');
    const off = await enso?.tools.register('alpha', () => 'a', meta);
    await expect(enso?.tools.register('beta', () => 'b', meta)).rejects.toMatchObject({
      code: 'QUOTA',
      message: '动态工具已达上限',
    });
    if (typeof off === 'function') off();
    await expect(enso?.tools.register('beta', () => 'b', meta)).resolves.toEqual(
      expect.any(Function)
    );

    expect(() => enso?.commands.register('run', () => {})).toThrow('命令 run 需要 title');
    await enso?.commands.register('run', () => {}, { title: 'Run' });
    await expect(
      enso?.commands.register('next', () => {}, { title: 'Next' })
    ).rejects.toMatchObject({ code: 'QUOTA', message: '动态命令已达上限' });

    await expect(
      mountMain(
        (api) => {
          api.tools.register('alpha', () => {}, meta);
        },
        { manifest: { id: 't.plugin' } }
      )
    ).rejects.toThrow('清单没有动态工具配额');
  });

  it('没声明的权限按宿主的文案拒绝，声明了才记进 calls', async () => {
    const { mountMain } = await loadHarness();
    const denied = await mountMain(async () => {}, { manifest: { permissions: [] } });
    await expect(denied.enso.fs.readText('a.txt')).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: permissionDeniedMessage('fs.read'),
    });
    expect(denied.calls).toEqual([]);

    const allowed = await mountMain(async () => {}, { manifest: { permissions: ['fs.read'] } });
    await expect(allowed.enso.fs.readText('a.txt')).resolves.toBeUndefined();
    expect(allowed.calls).toContainEqual({ api: 'fs.readText', args: ['a.txt'] });

    const read = await mountMain(async () => {}, { manifest: { permissions: ['session.read'] } });
    await expect(read.enso.session.list()).resolves.toEqual({
      current: 'test-session',
      sessions: [],
    });
    await expect(read.enso.session.status()).resolves.toBeUndefined();
    await expect(read.enso.session.list({ scope: 'all' })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: permissionDeniedMessage('session.readAll'),
    });
    expect(
      read.calls.filter((call) => call.api === 'session.list').map((call) => call.args)
    ).toEqual([[]]);

    const readAll = await mountMain(async () => {}, {
      manifest: { permissions: ['session.readAll'] },
    });
    await expect(readAll.enso.session.list()).resolves.toMatchObject({ sessions: [] });
    await expect(readAll.enso.session.list({ scope: 'all' })).resolves.toMatchObject({
      sessions: [],
    });

    let seen = 0;
    const turned = await mountMain(
      (enso) => {
        const stop = enso.session.onTurnEnd(() => {
          seen += 1;
        });
        expect(typeof stop).toBe('function');
      },
      { manifest: { permissions: ['session.read'] } }
    );
    await turned.turnEnd('s1');
    expect(seen).toBe(1);
    expect(turned.calls).toContainEqual({ api: 'session.onTurnEnd', args: [] });
    expect(turned.logs).toEqual([]);
    expect(JSON.stringify(turned.calls)).not.toContain('function');

    let fired = 0;
    let stop: unknown;
    const deniedTurn = await mountMain(
      (enso) => {
        stop = enso.session.onTurnEnd(() => {
          fired += 1;
        });
      },
      { manifest: { permissions: [] } }
    );
    expect(typeof stop).toBe('function');
    await deniedTurn.turnEnd('s-denied');
    expect(fired).toBe(0);
    expect(seen).toBe(1);
    expect(deniedTurn.calls).not.toContainEqual({ api: 'session.onTurnEnd', args: [] });
    expect(deniedTurn.logs).toEqual([
      {
        level: 'error',
        args: [
          'session.onTurnEnd 订阅失败：',
          expect.objectContaining({
            code: 'PERMISSION_DENIED',
            message: permissionDeniedMessage('session.read'),
          }),
        ],
      },
    ]);
    (stop as () => void)();
  });

  it('enso 上的每个宿主调用都按权限表拒绝，表里的 API 也都能对上', async () => {
    const covered = new Set(Object.values(PUBLIC_API));
    for (const api of PLUGIN_HOST_APIS) {
      expect(covered.has(api) || HOST_ONLY.has(api), api).toBe(true);
    }
    for (const api of covered) expect(PLUGIN_HOST_APIS).toContain(api);

    const { mountMain } = await loadHarness();
    const mounted = await mountMain(async () => {}, {
      manifest: { id: 't.plugin', permissions: [] },
    });
    const found = leaves(mounted.enso);
    const names = new Set(found.map(([name]) => name));
    for (const name of Object.keys(PUBLIC_API)) expect(names.has(name), name).toBe(true);
    for (const [name] of found) {
      expect(PUBLIC_API[name] !== undefined || REGISTRATION.has(name), name).toBe(true);
    }

    for (const [name, fn] of found) {
      if (REGISTRATION.has(name)) continue;
      const api = PUBLIC_API[name];
      if (!api) continue;
      if (name === 'session.onTurnEnd') {
        const end = invokeLeaf(name, fn);
        expect(typeof end, name).toBe('function');
        expect(mounted.logs).toContainEqual({
          level: 'error',
          args: [
            'session.onTurnEnd 订阅失败：',
            expect.objectContaining({
              code: 'PERMISSION_DENIED',
              message: permissionDeniedMessage('session.read'),
            }),
          ],
        });
        continue;
      }
      const required = PLUGIN_API_PERMISSIONS[api];
      const settled = await settle(invokeLeaf(name, fn));
      if (required.length === 0) {
        expect(settled.ok, name).toBe(true);
        expect(missingPermission(api, undefined, [])).toBeNull();
      } else {
        expect(settled.ok, name).toBe(false);
        if (!settled.ok) {
          expect(settled.error, name).toMatchObject({
            code: 'PERMISSION_DENIED',
            message: permissionDeniedMessage(required[0]),
          });
        }
      }
    }
    const openApis = new Set(
      Object.entries(PUBLIC_API)
        .filter(([, api]) => PLUGIN_API_PERMISSIONS[api].length === 0)
        .map(([name]) => name)
    );
    expect(mounted.calls.every((call) => openApis.has(call.api))).toBe(true);
  });
});

describe('拦截链与宿主合并结果一致', () => {
  function folded<E extends PluginInterceptEvent>(
    event: E,
    payload: Parameters<typeof initialInterceptState<E>>[1],
    raws: unknown[]
  ) {
    let state = initialInterceptState(event, payload);
    let asked = 0;
    for (const raw of raws) {
      if (state.done) break;
      asked += 1;
      state = applyInterceptResult(state, raw);
    }
    return { result: state.result, asked };
  }

  async function chain<E extends PluginInterceptEvent>(
    event: E,
    payload: Parameters<typeof initialInterceptState<E>>[1],
    raws: unknown[]
  ) {
    const harness = await loadHarness();
    const seen: unknown[][] = raws.map(() => []);
    const mounts = await Promise.all(
      raws.map((raw, index) =>
        harness.mountMain(
          (enso) => {
            enso.events.on(event, (data) => {
              seen[index]?.push(data);
              return raw;
            });
          },
          { pluginId: `p.${index}`, manifest: interceptManifest(`p.${index}`, event) }
        )
      )
    );
    const result = await harness.fire(mounts, event, payload);
    return { result, seen };
  }

  it('tool_call 改写后拦住，后面的插件看不到这次调用', async () => {
    const raws = [
      { input: { cmd: 'ls -la' } },
      { block: true, reason: 'no' },
      { input: { cmd: 'later' } },
    ];
    const expected = folded('tool_call', toolPayload, raws);
    const actual = await chain('tool_call', toolPayload, raws);
    expect(actual.result).toEqual(expected.result);
    expect(actual.seen[0]).toEqual([toolPayload]);
    expect(actual.seen[1]?.[0]).toMatchObject({ input: { cmd: 'ls -la' } });
    expect(actual.seen[2]).toEqual([]);
    expect(expected.asked).toBe(2);
  });

  it('tool_result、input、before_agent_start 的合并与宿主函数相同', async () => {
    const toolResult = { ...toolPayload, content: 'raw', isError: false };
    const toolRaws = [{ content: 42 }, { content: 'masked', isError: true }];
    expect((await chain('tool_result', toolResult, toolRaws)).result).toEqual(
      folded('tool_result', toolResult, toolRaws).result
    );

    const input = { text: 'hi', source: 'interactive' };
    const inputRaws = [
      undefined,
      { action: 'transform', text: 'hello' },
      { action: 'handled' },
      { action: 'transform', text: 'nope' },
    ];
    const inputActual = await chain('input', input, inputRaws);
    const inputExpected = folded('input', input, inputRaws);
    expect(inputActual.result).toEqual(inputExpected.result);
    expect(inputActual.seen[3]).toEqual([]);

    const start = { prompt: 'go', kind: 'user' as const };
    const startRaws = [{ append: 'one' }, { append: '' }, { append: 'two' }];
    expect((await chain('before_agent_start', start, startRaws)).result).toEqual(
      folded('before_agent_start', start, startRaws).result
    );

    const huge = {
      prompt: '',
      kind: 'custom' as const,
    };
    const hugeRaws = [
      { append: 'x'.repeat(BEFORE_AGENT_START_APPEND_MAX) },
      { append: 'y'.repeat(100) },
    ];
    expect((await chain('before_agent_start', huge, hugeRaws)).result).toEqual(
      folded('before_agent_start', huge, hugeRaws).result
    );
  });

  it('按插件 id 排序，工具过滤用最初的 payload，没人改时返回初始结果', async () => {
    const harness = await loadHarness();
    const seen = new Map<string, unknown>();
    const mounts = await Promise.all(
      ['z.plugin', 'a.plugin'].map((pluginId) =>
        harness.mountMain(
          (enso) => {
            enso.events.on('tool_call', (data) => {
              seen.set(pluginId, data);
              return pluginId === 'a.plugin'
                ? { input: { cmd: 'from-a' } }
                : { input: { cmd: 'from-z' } };
            });
          },
          { pluginId, manifest: interceptManifest(pluginId, 'tool_call') }
        )
      )
    );
    expect(await harness.fire(mounts, 'tool_call', toolPayload)).toEqual({
      input: { cmd: 'from-z' },
    });
    expect(seen.get('a.plugin')).toEqual(toolPayload);
    expect(seen.get('z.plugin')).toMatchObject({ input: { cmd: 'from-a' } });

    const filtered = await harness.mountMain(
      (enso) => {
        enso.events.on('tool_call', () => ({ block: true, reason: 'no' }));
      },
      {
        pluginId: 'f.plugin',
        manifest: interceptManifest('f.plugin', 'tool_call', { tools: ['read'] }),
      }
    );
    expect(await harness.fire([filtered], 'tool_call', toolPayload)).toEqual({});
    expect(await filtered.fire('tool_call', { ...toolPayload, toolName: 'read' })).toEqual({
      block: true,
      reason: 'no',
    });
  });

  it('抛错或超时按 failClosed 拒绝，否则跳过；总时限用尽也一样', async () => {
    const harness = await loadHarness();
    const boom = await harness.mountMain(
      (enso) => {
        enso.events.on('tool_call', () => {
          throw new Error('boom');
        });
      },
      {
        pluginId: 'boom.plugin',
        manifest: interceptManifest('boom.plugin', 'tool_call', {
          failClosed: true,
          name: 'Guard',
        }),
      }
    );
    expect(await harness.fire([boom], 'tool_call', toolPayload)).toEqual(
      failClosedResult('tool_call', 'Guard')
    );

    const hang = await harness.mountMain(
      (enso) => {
        enso.events.on('input', () => new Promise(() => {}));
      },
      {
        pluginId: 'hang.plugin',
        manifest: interceptManifest('hang.plugin', 'input', { failClosed: true, name: 'Guard' }),
      }
    );
    expect(
      await harness.fire([hang], 'input', { text: 'hi', source: 'interactive' }, undefined, {
        timeoutMs: 30,
        totalTimeoutMs: 500,
      })
    ).toEqual(failClosedResult('input', 'Guard'));

    const pass = await harness.mountMain(
      (enso) => {
        enso.events.on('tool_result', () => {
          throw new Error('boom');
        });
      },
      { pluginId: 'pass.plugin', manifest: interceptManifest('pass.plugin', 'tool_result') }
    );
    const toolResult = { ...toolPayload, content: 'raw', isError: false };
    expect(await harness.fire([pass], 'tool_result', toolResult)).toEqual({});

    const first = await harness.mountMain(
      (enso) => {
        enso.events.on('tool_call', () => ({ input: { cmd: 'kept' } }));
      },
      { pluginId: 'a.plugin', manifest: interceptManifest('a.plugin', 'tool_call') }
    );
    const late = await harness.mountMain(
      (enso) => {
        enso.events.on('tool_call', () => new Promise(() => {}));
      },
      {
        pluginId: 'z.plugin',
        manifest: interceptManifest('z.plugin', 'tool_call', { failClosed: true, name: 'Late' }),
      }
    );
    expect(
      await harness.fire([late, first], 'tool_call', toolPayload, undefined, {
        timeoutMs: 5000,
        totalTimeoutMs: 40,
      })
    ).toEqual(failClosedResult('tool_call', 'Late'));

    const skipLate = await harness.mountMain(
      (enso) => {
        enso.events.on('tool_call', () => new Promise(() => {}));
      },
      { pluginId: 'z.plugin', manifest: interceptManifest('z.plugin', 'tool_call') }
    );
    expect(
      await harness.fire([first, skipLate], 'tool_call', toolPayload, undefined, {
        timeoutMs: 5000,
        totalTimeoutMs: 40,
      })
    ).toEqual({ input: { cmd: 'kept' } });
  });
});
