import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SessionOpenPayload } from '@shared/extensionPlugins/sessionOpen';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runPluginHost } from '../../../pluginHost/host';
import { ExtensionPluginService } from './service';

class InProcessChild extends EventEmitter {
  pid = 1;
  private handler: (m: unknown) => void = () => {};
  constructor() {
    super();
    runPluginHost({
      send: (m) => queueMicrotask(() => this.emit('message', m)),
      onMessage: (h) => (this.handler = h),
    });
    queueMicrotask(() => this.emit('spawn'));
  }
  postMessage(m: unknown) {
    queueMicrotask(() => {
      this.handler(m);
      if (typeof m === 'object' && m !== null && (m as { t?: string }).t === 'shutdown')
        this.emit('exit', 0);
    });
  }
  kill() {
    queueMicrotask(() => this.emit('exit', 0));
    return true;
  }
}

const temps: string[] = [];
const services: ExtensionPluginService[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.dispose()));
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createService(sessionOpenTimeoutMs = 3_000) {
  const service = new ExtensionPluginService({
    root: temp('plugins-root-'),
    hostVersion: '0.2.12',
    hostPath: '/unused',
    env: { PATH: '/bin' },
    sessionBridge: () => ({
      inject: vi.fn(() => ({ ok: true as const })),
      abort: vi.fn(() => ({ ok: true as const })),
    }),
    fork: (() => new InProcessChild()) as never,
    pluginLoggingEnabled: () => true,
    sessionOpenTimeoutMs,
    gate: {
      fetch: vi.fn(),
      notify: () => true,
      composer: async () => null,
      mcpTools: async () => [],
      mcpCall: async () => ({ content: '', isError: false }),
      now: () => Date.now(),
      clipboard: vi.fn(),
      openExternal: vi.fn(async () => undefined),
    },
  });
  services.push(service);
  return service;
}

const manifest = (id: string, patch: Record<string, unknown> = {}, env = ['BOARD_ID']) =>
  JSON.stringify({
    schemaVersion: 1,
    id,
    name: id,
    version: '1.0.0',
    main: 'main.mjs',
    permissions: ['agent.tool', 'mcp.server', 'session.open'],
    contributes: {
      agentTools: [
        { name: 'board', description: '看板', parameters: { type: 'object' } },
        { name: 'lookup', description: '查询', parameters: { type: 'object' } },
      ],
      mcpServers: [
        { name: 'srv', command: 'node', args: ['srv.js'], env: {} },
        { name: 'always', command: 'node', args: ['always.js'], env: {} },
      ],
      sessionOpen: { tools: ['board'], mcpServers: ['srv'], env },
    },
    ...patch,
  });

/** onOpen 是 session_open 处理函数体（参数 data） */
const mainWith = (onOpen: string) => `export function activate(enso) {
  enso.events.on('session_open', async (data) => { ${onOpen} });
  enso.tools.register('board', async () => 'board ok');
  enso.tools.register('lookup', async () => 'lookup ok');
}`;

async function install(
  service: ExtensionPluginService,
  id: string,
  onOpen: string,
  env?: string[]
) {
  const dir = temp('plugin-src-');
  const files = { 'enso-plugin.json': manifest(id, {}, env), 'main.mjs': mainWith(onOpen) };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  const preview = await service.stage({ kind: 'dir', path: dir });
  if (!preview.ok) throw new Error(preview.error);
  const committed = await service.commit(preview.preview.token);
  if (!committed.ok) throw new Error(committed.error);
  await service.setEnabled(id, true);
}

const GIVE_ALL = `return {
  tools: ['board', 'lookup', 'ghost'],
  mcpServers: ['srv', 'always', 'ghost'],
  env: { BOARD_ID: 'b-' + data.sessionId, PATH: '/evil' },
  systemPromptAppend: 'append from ' + data.cwd,
};`;

const payload = (sessionId: string, generation: string): SessionOpenPayload => ({
  sessionId,
  generation,
  projectId: 'p1',
  cwd: '/repo',
  presetId: null,
  secretary: false,
  resumed: false,
  parentSessionId: null,
});
const open = (
  service: ExtensionPluginService,
  sessionId: string,
  generation: string,
  secretaryPluginIds?: string[]
) =>
  service.openSession({
    identity: { sessionId, generation },
    payload: payload(sessionId, generation),
    projectRoot: null,
    ...(secretaryPluginIds ? { secretaryPluginIds } : {}),
  });

const toolNames = (result: { tools: { name: string }[] } | null) =>
  result?.tools.map((tool) => tool.name);

describe('session_open 按会话追加能力', () => {
  it('sessionOpen 工具与 MCP 不再全局下发，只给问过的会话；未声明的名字被忽略', async () => {
    const service = createService();
    await install(service, 'example.alpha', GIVE_ALL);
    expect(service.toolsForSpawn().map((tool) => tool.name)).toEqual([
      'plugin_example-alpha__lookup',
    ]);
    expect(service.mcpServersForSpawn().map((server) => server.name)).toEqual([
      'plugin-example-alpha-always',
    ]);
    expect(service.sessionOpenFor({ sessionId: 's1', generation: 'g1' })).toBeNull();

    await open(service, 's1', 'g1');
    const result = service.sessionOpenFor({ sessionId: 's1', generation: 'g1' });
    expect(toolNames(result)).toEqual(['plugin_example-alpha__board']);
    expect(result?.mcpServers.map((server) => server.name)).toEqual(['plugin-example-alpha-srv']);
    expect(result?.mcpServers[0]).toMatchObject({ command: 'node', args: ['srv.js'] });
    expect(result?.env).toEqual({ BOARD_ID: 'b-s1' });
    expect(result?.systemPromptAppend).toContain(
      '<plugin-session-context plugin="example.alpha">\nappend from /repo\n</plugin-session-context>'
    );
  });

  it('代次不符或会话删除后返回 null', async () => {
    const service = createService();
    await install(service, 'example.alpha', GIVE_ALL);
    await open(service, 's1', 'g1');
    expect(service.sessionOpenFor({ sessionId: 's1', generation: 'g2' })).toBeNull();
    expect(service.sessionOpenFor({ sessionId: 's2', generation: 'g1' })).toBeNull();
    service.forgetSession('s1');
    expect(service.sessionOpenFor({ sessionId: 's1', generation: 'g1' })).toBeNull();
  });

  it('没有插件声明 sessionOpen 时立即记下空结果', async () => {
    const service = createService();
    await open(service, 's1', 'g1');
    expect(service.sessionOpenFor({ sessionId: 's1', generation: 'g1' })).toEqual({
      tools: [],
      mcpServers: [],
      env: {},
    });
  });

  it('处理函数超时：按上限跳过该插件，其他插件的结果照常生效', async () => {
    const service = createService(400);
    await install(service, 'example.alpha', GIVE_ALL);
    await install(service, 'example.hang', 'await new Promise(() => {});');
    const started = Date.now();
    await open(service, 's1', 'g1');
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(350);
    expect(elapsed).toBeLessThan(2_000);
    const result = service.sessionOpenFor({ sessionId: 's1', generation: 'g1' });
    expect(toolNames(result)).toEqual(['plugin_example-alpha__board']);
    expect(await service.logs('example.hang')).toContain('session_open 失败');
  });

  it('处理函数抛错：跳过该插件，会话照常拿到其余结果', async () => {
    const service = createService();
    await install(service, 'example.alpha', GIVE_ALL);
    await install(service, 'example.boom', "throw new Error('boom');");
    await expect(open(service, 's1', 'g1')).resolves.toBeUndefined();
    const result = service.sessionOpenFor({ sessionId: 's1', generation: 'g1' });
    expect(toolNames(result)).toEqual(['plugin_example-alpha__board']);
    expect(await service.logs('example.boom')).toContain('boom');
  });

  it('旧代次晚到的结果不覆盖新代次', async () => {
    const service = createService();
    await install(
      service,
      'example.alpha',
      `if (data.generation === 'g1') { await new Promise((r) => setTimeout(r, 300)); return { tools: ['board'] }; }
       return { tools: [] };`
    );
    const first = open(service, 's1', 'g1');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await open(service, 's1', 'g2');
    await first;
    expect(service.sessionOpenFor({ sessionId: 's1', generation: 'g1' })).toBeNull();
    expect(toolNames(service.sessionOpenFor({ sessionId: 's1', generation: 'g2' }))).toEqual([]);
  });

  it('sessionOpen 工具只能由拿到它的那一代主会话调用；子会话不继承', async () => {
    const service = createService();
    await install(
      service,
      'example.alpha',
      "return data.sessionId === 's1' ? { tools: ['board'] } : {};"
    );
    await open(service, 's1', 'g1');
    await open(service, 's2', 'g1');
    const call = (extra: Record<string, unknown>) =>
      service.callTool({
        toolName: 'plugin_example-alpha__board',
        args: {},
        sessionId: 's1',
        projectRoot: null,
        ...extra,
      });
    await expect(call({ generation: 'g1' })).resolves.toMatchObject({ content: 'board ok' });
    // 主会话调用必须带代次：缺了就不认，不退化成「问过就行」
    await expect(call({})).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const agent = { kind: 'subagent' as const, sessionId: 's1::child', name: 'scout' };
    await expect(call({ agent })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(call({ generation: 'g0' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(call({ sessionId: 's2', generation: 'g1' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(call({ sessionId: 'never-opened' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // 不在 sessionOpen 里的工具照旧全局可用，子会话也能调
    await expect(
      service.callTool({
        toolName: 'plugin_example-alpha__lookup',
        args: {},
        sessionId: 's2',
        projectRoot: null,
        agent,
      })
    ).resolves.toMatchObject({ content: 'lookup ok' });
  });

  it('秘书会话只问勾选的插件', async () => {
    const service = createService();
    await install(service, 'example.alpha', "return { tools: ['board'] };");
    await install(service, 'example.beta', "return { tools: ['board'] };");
    await open(service, 's1', 'g1', ['example.alpha']);
    const identity = { sessionId: 's1', generation: 'g1' };
    expect(toolNames(service.sessionOpenFor(identity, ['example.alpha']))).toEqual([
      'plugin_example-alpha__board',
    ]);
    // beta 没被问过：即使不按勾选过滤也拿不到
    expect(toolNames(service.sessionOpenFor(identity))).toEqual(['plugin_example-alpha__board']);
  });

  it('多个插件：环境变量按 id 顺序先到先得，提示词按 id 顺序拼接', async () => {
    const service = createService();
    await install(
      service,
      'example.beta',
      "return { env: { BOARD_ID: 'beta' }, systemPromptAppend: 'B' };"
    );
    await install(
      service,
      'example.alpha',
      "return { env: { BOARD_ID: 'alpha' }, systemPromptAppend: 'A' };"
    );
    await open(service, 's1', 'g1');
    const result = service.sessionOpenFor({ sessionId: 's1', generation: 'g1' });
    expect(result?.env).toEqual({ BOARD_ID: 'alpha' });
    const append = result?.systemPromptAppend ?? '';
    expect(append).toContain('plugin="example.alpha">\nA\n<');
    expect(append).toContain('plugin="example.beta">\nB\n<');
    expect(append.indexOf('example.alpha')).toBeLessThan(append.indexOf('example.beta'));
  });

  it('不同插件给只差大小写的变量名：按 id 顺序只留第一个（Windows 不分大小写）', async () => {
    const service = createService();
    await install(service, 'example.beta', "return { env: { BOARD_ID: 'beta' } };");
    await install(service, 'example.alpha', "return { env: { Board_Id: 'alpha' } };", ['Board_Id']);
    await open(service, 's1', 'g1');
    expect(service.sessionOpenFor({ sessionId: 's1', generation: 'g1' })?.env).toEqual({
      Board_Id: 'alpha',
    });
  });

  it('声明 sessionOpen 却没申请 session.open 时拒绝安装', async () => {
    const service = createService();
    const dir = temp('plugin-src-');
    writeFileSync(
      join(dir, 'enso-plugin.json'),
      manifest('example.alpha', { permissions: ['agent.tool', 'mcp.server'] })
    );
    writeFileSync(join(dir, 'main.mjs'), mainWith('return {};'));
    const preview = await service.stage({ kind: 'dir', path: dir });
    expect(preview.ok).toBe(false);
    expect(preview.ok ? '' : preview.error).toContain('session.open');
  });

  it('安装预览带上 sessionOpen 声明的工具、MCP 与环境变量名', async () => {
    const service = createService();
    const dir = temp('plugin-src-');
    writeFileSync(join(dir, 'enso-plugin.json'), manifest('example.alpha'));
    writeFileSync(join(dir, 'main.mjs'), mainWith('return {};'));
    const preview = await service.stage({ kind: 'dir', path: dir });
    if (!preview.ok) throw new Error(preview.error);
    expect(preview.preview.sessionOpen).toEqual({
      tools: ['board'],
      mcpServers: ['srv'],
      env: ['BOARD_ID'],
    });
    expect(preview.preview.permissions).toContain('session.open');
  });
});
