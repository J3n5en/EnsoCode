import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionPluginManifest } from '@shared/extensionPlugins/manifest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type GateDeps, PluginHostGate } from './gate';

const manifest = (patch: Partial<ExtensionPluginManifest> = {}): ExtensionPluginManifest => ({
  schemaVersion: 1,
  id: 'a.b',
  name: 'A',
  version: '1',
  description: '',
  main: 'main.js',
  permissions: ['fs.read', 'fs.write', 'net.fetch', 'composer.draft', 'ui.notify'],
  fs: { read: ['docs'], write: ['out'] },
  net: { domains: ['api.example.com'] },
  mcp: { tools: [] },
  resident: false,
  env: [],
  interop: { call: [] },
  contributes: {
    agentTools: [],
    commands: [],
    views: [],
    fileViewers: [],
    statusItems: [],
    triggers: [],
    skills: [],
    mcpServers: [],
    workflows: [],
    methods: [],
    configuration: [],
    presets: [],
    agentTypes: [],
    events: [],
    schedules: [],
    themes: [],
    exports: [],
    dynamic: { tools: 0, commands: 0 },
  },
  ...patch,
});

let root: string;
let outside: string;
let now = 1000;
let deps: GateDeps;
let gate: PluginHostGate;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gate-root-'));
  outside = mkdtempSync(join(tmpdir(), 'gate-out-'));
  mkdirSync(join(root, 'docs'));
  mkdirSync(join(root, 'out'));
  writeFileSync(join(root, 'docs', 'a.md'), 'hello');
  writeFileSync(join(root, 'secret.txt'), 'secret');
  writeFileSync(join(outside, 'x.txt'), 'outside');
  now = 1000;
  deps = {
    manifest: (id) => (id === 'a.b' ? manifest() : null),
    fetch: vi.fn(
      async () => new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
    ),
    notify: vi.fn(() => true),
    composer: vi.fn(async () => ({ ok: true })),
    config: vi.fn(() => ({ baseUrl: 'https://bce.example.com' })),
    mcpTools: vi.fn(async () => [
      { server: 'bce', name: 'enhance_prompt', description: '改写' },
      { server: 'bce', name: 'delete_index', description: '删索引' },
    ]),
    mcpCall: vi.fn(async () => ({ content: 'enhanced', isError: false })),
    now: () => now,
  };
  gate = new PluginHostGate(deps);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const agentCall = () =>
  gate.invocations.create({ pluginId: 'a.b', sessionId: 's1', projectRoot: root, gesture: false });
const uiCall = () =>
  gate.invocations.create({ pluginId: 'a.b', sessionId: 's1', projectRoot: root, gesture: true });

describe('PluginHostGate', () => {
  it('读取授权范围内的项目文件', async () => {
    await expect(
      gate.handle('a.b', 'fs.readText', { path: 'docs/a.md' }, agentCall())
    ).resolves.toBe('hello');
  });

  it('拒绝 fs 范围外、越界路径、无调用上下文', async () => {
    const inv = agentCall();
    await expect(
      gate.handle('a.b', 'fs.readText', { path: 'secret.txt' }, inv)
    ).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    await expect(
      gate.handle('a.b', 'fs.readText', { path: '../x.txt' }, inv)
    ).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });
    await expect(
      gate.handle('a.b', 'fs.readText', { path: 'docs/a.md' }, undefined)
    ).rejects.toMatchObject({
      code: 'NO_INVOCATION',
    });
  });

  it('拒绝经符号链接逃出项目根', async () => {
    symlinkSync(join(outside, 'x.txt'), join(root, 'docs', 'link.txt'));
    await expect(
      gate.handle('a.b', 'fs.readText', { path: 'docs/link.txt' }, agentCall())
    ).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
  });

  it('符号链接解析后仍须落在授权范围内，范围内的正常文件可读', async () => {
    symlinkSync(join(root, 'secret.txt'), join(root, 'docs', 'leak.txt'));
    symlinkSync(join(root, 'docs', 'a.md'), join(root, 'docs', 'alias.md'));
    await expect(
      gate.handle('a.b', 'fs.readText', { path: 'docs/leak.txt' }, agentCall())
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(
      gate.handle('a.b', 'fs.readText', { path: 'docs/a.md' }, agentCall())
    ).resolves.toBe('hello');
    await expect(
      gate.handle('a.b', 'fs.readText', { path: 'docs/alias.md' }, agentCall())
    ).resolves.toBe('hello');
  });

  it('写入经符号链接逃出授权范围会被拒绝，范围内正常写入通过', async () => {
    const notes = join(root, 'notes');
    mkdirSync(notes);
    symlinkSync(notes, join(root, 'out', 'linked'));
    await expect(
      gate.handle('a.b', 'fs.writeText', { path: 'out/linked/p.txt', text: 'x' }, agentCall())
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(
      gate.handle('a.b', 'fs.writeText', { path: 'out/linked/sub/p.txt', text: 'x' }, agentCall())
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(existsSync(join(notes, 'p.txt'))).toBe(false);
    expect(existsSync(join(notes, 'sub', 'p.txt'))).toBe(false);

    mkdirSync(join(root, 'out', 'real'));
    symlinkSync(join(root, 'out', 'real'), join(root, 'out', 'alias'));
    await gate.handle('a.b', 'fs.writeText', { path: 'out/alias/p.txt', text: 'z' }, agentCall());
    expect(readFileSync(join(root, 'out', 'real', 'p.txt'), 'utf8')).toBe('z');

    await gate.handle('a.b', 'fs.writeText', { path: 'out/ok.txt', text: 'yes' }, agentCall());
    expect(readFileSync(join(root, 'out', 'ok.txt'), 'utf8')).toBe('yes');
    await expect(
      gate.handle('a.b', 'fs.writeText', { path: 'out/missing/p.txt', text: 'x' }, agentCall())
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('没有项目根（如 SSH 会话）时拒绝 fs', async () => {
    const inv = gate.invocations.create({
      pluginId: 'a.b',
      sessionId: 's1',
      projectRoot: null,
      gesture: false,
    });
    await expect(
      gate.handle('a.b', 'fs.readText', { path: 'docs/a.md' }, inv)
    ).rejects.toMatchObject({
      code: 'NO_PROJECT',
    });
  });

  it('写入授权目录；取消后拒绝写入', async () => {
    const inv = agentCall();
    await gate.handle('a.b', 'fs.writeText', { path: 'out/r.txt', text: 'done' }, inv);
    expect(readFileSync(join(root, 'out', 'r.txt'), 'utf8')).toBe('done');
    gate.invocations.cancel(inv);
    await expect(
      gate.handle('a.b', 'fs.writeText', { path: 'out/r.txt', text: 'x' }, inv)
    ).rejects.toMatchObject({
      code: 'ABORTED',
    });
  });

  it('调用 id 不属于该插件时拒绝', async () => {
    const inv = gate.invocations.create({
      pluginId: 'c.d',
      sessionId: 's1',
      projectRoot: root,
      gesture: true,
    });
    await expect(
      gate.handle('a.b', 'fs.readText', { path: 'docs/a.md' }, inv)
    ).rejects.toMatchObject({
      code: 'NO_INVOCATION',
    });
  });

  it('artifact.write 只能在宿主发起的调用里用', async () => {
    const writeArtifact = vi.fn(() => ({
      id: 'art-1',
      pluginId: 'a.b',
      name: 'a.txt',
      mime: 'text/plain',
      size: 2,
      createdAt: 1,
    }));
    deps.writeArtifact = writeArtifact;
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'artifact.write', { name: 'a.txt', text: 'hi' }, undefined)
    ).rejects.toMatchObject({ code: 'NO_INVOCATION' });
    expect(writeArtifact).not.toHaveBeenCalled();
    await expect(
      gate.handle('a.b', 'artifact.write', { name: 'a.txt', text: 'hi' }, agentCall())
    ).resolves.toMatchObject({ id: 'art-1', name: 'a.txt' });
    expect(writeArtifact).toHaveBeenCalledWith('a.b', { name: 'a.txt', text: 'hi' });
  });

  it('net.fetch 只允许声明的域名，重定向到别的域名被拒绝', async () => {
    await expect(
      gate.handle('a.b', 'net.fetch', { url: 'https://api.example.com/x', init: {} }, undefined)
    ).resolves.toMatchObject({ status: 200, body: 'ok' });
    await expect(
      gate.handle('a.b', 'net.fetch', { url: 'https://evil.com/', init: {} }, undefined)
    ).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    deps.fetch = vi.fn(
      async () => new Response(null, { status: 302, headers: { location: 'https://evil.com/' } })
    );
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'net.fetch', { url: 'https://api.example.com/x', init: {} }, undefined)
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('net.fetch 的 bodyEncoding base64：解码成原始字节再发；编码名不对被拒', async () => {
    const seen: unknown[] = [];
    deps.fetch = vi.fn(async (_url: string, init: RequestInit) => {
      seen.push(init.body);
      return new Response('ok');
    });
    gate = new PluginHostGate(deps);
    const bytes = Buffer.from([0, 255, 1, 128]);
    await gate.handle(
      'a.b',
      'net.fetch',
      {
        url: 'https://api.example.com/up',
        init: { method: 'POST', body: bytes.toString('base64'), bodyEncoding: 'base64' },
      },
      undefined
    );
    expect(seen[0]).toBeInstanceOf(Uint8Array);
    expect([...(seen[0] as Uint8Array)]).toEqual([0, 255, 1, 128]);
    await expect(
      gate.handle(
        'a.b',
        'net.fetch',
        { url: 'https://api.example.com/up', init: { body: 'x', bodyEncoding: 'hex' } },
        undefined
      )
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  });

  it('net.fetch 无 content-length 时超限立即停止读取', async () => {
    const chunk = 1024 * 1024;
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 8) {
          controller.close();
          return;
        }
        pulled += 1;
        controller.enqueue(new Uint8Array(chunk));
      },
      cancel() {
        cancelled = true;
      },
    });
    deps.fetch = vi.fn(async () => new Response(stream));
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'net.fetch', { url: 'https://api.example.com/x', init: {} }, undefined)
    ).rejects.toMatchObject({ code: 'TOO_LARGE' });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(8);
  });

  it('net.fetch 跨源重定向去掉敏感头，同源保留', async () => {
    deps.manifest = () => manifest({ net: { domains: ['api.example.com', 'cdn.example.com'] } });
    const seen: Array<Record<string, string>> = [];
    deps.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = init?.headers;
      seen.push(
        headers && typeof headers === 'object' && !Array.isArray(headers)
          ? { ...(headers as Record<string, string>) }
          : {}
      );
      if (url === 'https://api.example.com/start') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://api.example.com/next' },
        });
      }
      if (url === 'https://api.example.com/next') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://cdn.example.com/file' },
        });
      }
      return new Response('ok');
    });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle(
        'a.b',
        'net.fetch',
        {
          url: 'https://api.example.com/start',
          init: { headers: { Authorization: 'Bearer s', Cookie: 'a=b', 'X-Trace': '1' } },
        },
        undefined
      )
    ).resolves.toMatchObject({ status: 200, body: 'ok' });
    expect(seen).toHaveLength(3);
    expect(seen[1]).toMatchObject({ Authorization: 'Bearer s', Cookie: 'a=b', 'X-Trace': '1' });
    expect(seen[2]).toMatchObject({ 'X-Trace': '1' });
    expect(seen[2]).not.toHaveProperty('Authorization');
    expect(seen[2]).not.toHaveProperty('Cookie');
  });

  it('303 和 301/302 的 POST 改成 GET，并去掉 body 与 content 头', async () => {
    const seen: { method?: string; body?: unknown; headers: Record<string, string> }[] = [];
    deps.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers =
        init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers)
          ? { ...(init.headers as Record<string, string>) }
          : {};
      seen.push({ method: init?.method, body: init?.body, headers });
      if (seen.length === 1) {
        return new Response(null, { status: 303, headers: { location: '/done' } });
      }
      return new Response('ok');
    });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle(
        'a.b',
        'net.fetch',
        {
          url: 'https://api.example.com/start',
          init: {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain', 'Content-Length': '3', 'X-Trace': '1' },
            body: 'abc',
          },
        },
        undefined
      )
    ).resolves.toMatchObject({ status: 200, body: 'ok' });
    expect(seen[1]).toMatchObject({ method: 'GET' });
    expect(seen[1]?.body).toBeUndefined();
    expect(seen[1]?.headers['X-Trace']).toBe('1');
    expect(seen[1]?.headers).not.toHaveProperty('Content-Type');
    expect(seen[1]?.headers).not.toHaveProperty('Content-Length');
  });

  it('302 的 POST 改成 GET，307 保留方法和 body，301 的 PUT 也保留', async () => {
    const seen: { method?: string; body?: unknown }[] = [];
    let status = 302;
    deps.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      seen.push({ method: init?.method, body: init?.body });
      if (seen.length % 2 === 1) {
        return new Response(null, { status, headers: { location: '/next' } });
      }
      return new Response('ok');
    });
    gate = new PluginHostGate(deps);
    const post = {
      url: 'https://api.example.com/start',
      init: { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'abc' },
    };
    await gate.handle('a.b', 'net.fetch', post, undefined);
    expect(seen[1]).toEqual({ method: 'GET', body: undefined });

    seen.length = 0;
    status = 307;
    await gate.handle('a.b', 'net.fetch', post, undefined);
    expect(seen[1]).toEqual({ method: 'POST', body: 'abc' });

    seen.length = 0;
    status = 301;
    await gate.handle(
      'a.b',
      'net.fetch',
      { url: 'https://api.example.com/start', init: { method: 'PUT', body: 'abc' } },
      undefined
    );
    expect(seen[1]).toEqual({ method: 'PUT', body: 'abc' });
  });

  it('308 的 body 不能重放时拒绝', async () => {
    let calls = 0;
    deps.fetch = vi.fn(async () => {
      calls += 1;
      return new Response(null, { status: 308, headers: { location: '/next' } });
    });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle(
        'a.b',
        'net.fetch',
        {
          url: 'https://api.example.com/start',
          init: { method: 'POST', body: new Uint8Array([1]) },
        },
        undefined
      )
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    expect(calls).toBe(1);
  });

  it('没有权限时拒绝', async () => {
    deps.manifest = () => manifest({ permissions: [] });
    gate = new PluginHostGate(deps);
    await expect(gate.handle('a.b', 'ui.notify', { title: 't' }, undefined)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
  });

  it('服务端无系统通知时返回 UNSUPPORTED', async () => {
    deps.notify = () => false;
    gate = new PluginHostGate(deps);
    await expect(gate.handle('a.b', 'ui.notify', { title: 't' }, undefined)).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    });
  });

  it('没送出去的通知不记 key、不占额度，恢复后同 key 照常发', async () => {
    let up = false;
    deps.notify = () => up;
    gate = new PluginHostGate(deps);
    const send = () => gate.handle('a.b', 'ui.notify', { title: 't', key: 'k' }, undefined);
    for (let i = 0; i < 12; i++)
      await expect(send()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    up = true;
    await expect(send()).resolves.toEqual({ status: 'sent' });
    await expect(send()).resolves.toEqual({ status: 'deduplicated' });
  });

  it('静音会话的 ui.notify 不弹系统通知，取消静音后恢复', async () => {
    const notify = vi.fn(() => true);
    deps.notify = notify;
    deps.sessionMuted = (sessionId) => sessionId.startsWith('muted');
    gate = new PluginHostGate(deps);
    const muted = gate.invocations.create({
      pluginId: 'a.b',
      sessionId: 'muted-parent::cw-a',
      projectRoot: null,
      gesture: false,
    });
    await expect(
      gate.handle('a.b', 'ui.notify', { title: 't', body: 'b' }, muted)
    ).resolves.toEqual({ status: 'muted' });
    expect(notify).not.toHaveBeenCalled();
    const open = gate.invocations.create({
      pluginId: 'a.b',
      sessionId: 'open',
      projectRoot: null,
      gesture: false,
    });
    await expect(gate.handle('a.b', 'ui.notify', { title: 't' }, open)).resolves.toEqual({
      status: 'sent',
    });
    expect(notify).toHaveBeenCalledOnce();
  });

  describe('ui.notify 去重、限流与点开目标', () => {
    const send = (args: Record<string, unknown>, inv?: string) =>
      gate.handle('a.b', 'ui.notify', { title: 't', ...args }, inv);

    it('旧调用只带标题和正文照常送达，交给宿主的是完整通知', async () => {
      await expect(send({ body: 'b' })).resolves.toEqual({ status: 'sent' });
      expect(deps.notify).toHaveBeenCalledWith({
        pluginId: 'a.b',
        title: 't',
        body: 'b',
        phone: true,
      });
    });

    it('同 key 60 秒内只发一次，过期后再发；不同 key 互不影响', async () => {
      await expect(send({ key: ' build ' })).resolves.toEqual({ status: 'sent' });
      now += 59_999;
      await expect(send({ key: 'build' })).resolves.toEqual({ status: 'deduplicated' });
      await expect(send({ key: 'deploy' })).resolves.toEqual({ status: 'sent' });
      now += 1;
      await expect(send({ key: 'build' })).resolves.toEqual({ status: 'sent' });
      expect(vi.mocked(deps.notify).mock.calls.map(([n]) => n.key)).toEqual([
        'build',
        'deploy',
        'build',
      ]);
    });

    it('key 不合法时拒绝且不占额度', async () => {
      for (const key of ['', '   ', 'x'.repeat(129), 3]) {
        await expect(send({ key })).rejects.toMatchObject({ code: 'INVALID_ARGS' });
      }
      await expect(send({ key: 'x'.repeat(128) })).resolves.toEqual({ status: 'sent' });
      expect(deps.notify).toHaveBeenCalledOnce();
    });

    it('每个插件连发 10 条后限流，每 6 秒补 1 条；被去重的不占额度', async () => {
      deps.manifest = (id) => (id === 'a.b' || id === 'c.d' ? manifest({ id }) : null);
      gate = new PluginHostGate(deps);
      for (let i = 0; i < 10; i++) await expect(send({})).resolves.toEqual({ status: 'sent' });
      await expect(send({})).resolves.toEqual({ status: 'rate_limited' });
      await expect(gate.handle('c.d', 'ui.notify', { title: 't' }, undefined)).resolves.toEqual({
        status: 'sent',
      });
      now += 5_999;
      await expect(send({})).resolves.toEqual({ status: 'rate_limited' });
      now += 1;
      await expect(send({ key: 'k' })).resolves.toEqual({ status: 'sent' });
      await expect(send({ key: 'k' })).resolves.toEqual({ status: 'deduplicated' });
      await expect(send({})).resolves.toEqual({ status: 'rate_limited' });
      now += 600_000;
      for (let i = 0; i < 10; i++) await expect(send({})).resolves.toEqual({ status: 'sent' });
      await expect(send({})).resolves.toEqual({ status: 'rate_limited' });
    });

    it('停用插件后清掉额度与 key', async () => {
      for (let i = 0; i < 9; i++) await send({});
      await send({ key: 'k' });
      await expect(send({})).resolves.toEqual({ status: 'rate_limited' });
      gate.forgetPlugin('a.b');
      await expect(send({ key: 'k' })).resolves.toEqual({ status: 'sent' });
    });

    it('静音会话不占额度', async () => {
      deps.sessionMuted = () => true;
      gate = new PluginHostGate(deps);
      for (let i = 0; i < 12; i++)
        await expect(send({}, agentCall())).resolves.toEqual({ status: 'muted' });
      deps.sessionMuted = () => false;
      await expect(send({}, agentCall())).resolves.toEqual({ status: 'sent' });
    });

    it('点开目标指向已静音的会话时也不弹', async () => {
      deps.sessionMuted = (id) => id === 's1::cw-a';
      gate = new PluginHostGate(deps);
      await expect(send({ open: { sessionId: 's1::cw-a' } }, agentCall())).resolves.toEqual({
        status: 'muted',
      });
      await expect(send({ open: { sessionId: 's1' } }, agentCall())).resolves.toEqual({
        status: 'sent',
      });
    });

    it('用户关掉推手机时通知只标记不推手机', async () => {
      deps.phonePush = (id) => id !== 'a.b';
      gate = new PluginHostGate(deps);
      await send({});
      expect(vi.mocked(deps.notify).mock.calls[0]?.[0]).toMatchObject({ phone: false });
    });

    it('点开目标：发起会话及其子会话不需要额外权限', async () => {
      await expect(send({ open: { sessionId: 's1' } }, agentCall())).resolves.toEqual({
        status: 'sent',
      });
      await send({ open: { sessionId: 's1::cw-a' } }, agentCall());
      expect(vi.mocked(deps.notify).mock.calls.map(([n]) => n.open)).toEqual([
        { sessionId: 's1' },
        { sessionId: 's1::cw-a' },
      ]);
    });

    it('点开目标：别的会话要 session.read 且同项目，readAll 可跨项目', async () => {
      deps.sessions = {
        list: () => [{ id: 's1' }, { id: 's2' }] as never,
        listAll: () => [{ id: 's1' }, { id: 's2' }, { id: 'far' }] as never,
        status: vi.fn() as never,
      };
      gate = new PluginHostGate(deps);
      await expect(send({ open: { sessionId: 's2' } }, agentCall())).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(deps.notify).not.toHaveBeenCalled();

      deps.manifest = () => manifest({ permissions: ['ui.notify', 'session.read'] });
      gate = new PluginHostGate(deps);
      await expect(send({ open: { sessionId: 's2' } }, agentCall())).resolves.toEqual({
        status: 'sent',
      });
      await expect(send({ open: { sessionId: 'far' } }, agentCall())).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      // 常驻进程没有发起会话：只能指向它用过的会话所在项目
      await expect(send({ open: { sessionId: 's2' } })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      gate.noteSession('a.b', 's1');
      await expect(send({ open: { sessionId: 's2' } })).resolves.toEqual({ status: 'sent' });

      deps.manifest = () => manifest({ permissions: ['ui.notify', 'session.readAll'] });
      gate = new PluginHostGate(deps);
      await expect(send({ open: { sessionId: 'far' } })).resolves.toEqual({ status: 'sent' });
    });

    it('别的插件的调用 id 不能借来当发起会话', async () => {
      const foreign = gate.invocations.create({
        pluginId: 'x.y',
        sessionId: 's9',
        projectRoot: null,
        gesture: false,
      });
      await expect(send({ open: { sessionId: 's9' } }, foreign)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });

    it('点开目标：本插件清单里的侧栏页面，落在发起主会话或指定会话', async () => {
      const views = [{ id: 'inbox', title: '收件箱' }];
      deps.manifest = () =>
        manifest({
          permissions: ['ui.notify', 'ui.view'],
          contributes: { ...manifest().contributes, views } as never,
        });
      gate = new PluginHostGate(deps);
      const child = gate.invocations.create({
        pluginId: 'a.b',
        sessionId: 's1::cw-a',
        projectRoot: null,
        gesture: false,
      });
      await send({ open: { viewId: 'inbox' } }, child);
      expect(vi.mocked(deps.notify).mock.calls[0]?.[0].open).toEqual({
        sessionId: 's1',
        view: { viewId: 'inbox', title: '收件箱' },
      });
      await expect(send({ open: { viewId: 'other' } }, child)).rejects.toMatchObject({
        code: 'INVALID_ARGS',
      });
      await expect(send({ open: { viewId: 'inbox' } })).rejects.toMatchObject({
        code: 'NO_SESSION',
      });
    });

    it('没有 ui.view 不能把侧栏页面当目标；open 形状不对时拒绝', async () => {
      await expect(send({ open: { viewId: 'inbox' } }, agentCall())).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      });
      for (const open of [null, 'session', {}, { sessionId: '' }, { sessionId: 7 }]) {
        await expect(send({ open }, agentCall())).rejects.toMatchObject({ code: 'INVALID_ARGS' });
      }
      expect(deps.notify).not.toHaveBeenCalled();
    });
  });

  it('ui.statusUpdate 只能改清单声明过的状态项，不需要调用上下文', async () => {
    const statusUpdate = vi.fn();
    deps.statusUpdate = statusUpdate;
    deps.manifest = (id) =>
      id === 'a.b'
        ? manifest({
            contributes: { ...manifest().contributes, statusItems: [{ id: 'queue', text: '0' }] },
          })
        : null;
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'ui.statusUpdate', { id: 'queue', text: '3', tone: 'warning' }, undefined)
    ).resolves.toBeNull();
    expect(statusUpdate).toHaveBeenCalledWith('a.b', 'queue', { text: '3', tone: 'warning' });
    await expect(
      gate.handle('a.b', 'ui.statusUpdate', { id: 'other', text: '3' }, undefined)
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    await expect(
      gate.handle('a.b', 'ui.statusUpdate', { id: 'queue', tone: 'pink' }, undefined)
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  });

  it('有 ui.view 时不需要手势就能把事件交给宿主', async () => {
    const viewEvent = vi.fn();
    deps.viewEvent = viewEvent;
    deps.manifest = (id) =>
      id === 'a.b' ? manifest({ permissions: ['ui.view', 'ui.notify'] }) : null;
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'ui.viewEvent', { name: 'snapshot', data: { n: 1 } }, agentCall())
    ).resolves.toBeNull();
    expect(viewEvent).toHaveBeenCalledWith('a.b', 'snapshot', { n: 1 });
  });

  it('常驻进程不在宿主调用里也能推侧栏事件', async () => {
    const viewEvent = vi.fn();
    deps.viewEvent = viewEvent;
    deps.manifest = (id) => (id === 'a.b' ? manifest({ permissions: ['ui.view'] }) : null);
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'ui.viewEvent', { name: 'inbox', data: { at: 1 } }, undefined)
    ).resolves.toBeNull();
    expect(viewEvent).toHaveBeenCalledWith('a.b', 'inbox', { at: 1 });
  });

  it('没有 ui.view、名字不合法或数据过大时拒绝侧栏事件', async () => {
    deps.viewEvent = vi.fn();
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'ui.viewEvent', { name: 'snapshot', data: null }, agentCall())
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    deps.manifest = (id) => (id === 'a.b' ? manifest({ permissions: ['ui.view'] }) : null);
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'ui.viewEvent', { name: 'Snapshot', data: null }, agentCall())
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    await expect(
      gate.handle(
        'a.b',
        'ui.viewEvent',
        { name: 'snapshot', data: 'x'.repeat(300_000) },
        agentCall()
      )
    ).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });

  it('ui.viewEvent 支持按 sessionId 定向推送（子会话归并到根会话），非法 sessionId 报 INVALID_ARGS', async () => {
    const viewEvent = vi.fn();
    deps.viewEvent = viewEvent;
    deps.manifest = (id) => (id === 'a.b' ? manifest({ permissions: ['ui.view'] }) : null);
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle(
        'a.b',
        'ui.viewEvent',
        { name: 'snapshot', data: { n: 1 }, sessionId: 's1' },
        undefined
      )
    ).resolves.toBeNull();
    expect(viewEvent).toHaveBeenLastCalledWith('a.b', 'snapshot', { n: 1 }, 's1');

    await expect(
      gate.handle(
        'a.b',
        'ui.viewEvent',
        { name: 'snapshot', data: { n: 2 }, sessionId: 's1::sub1' },
        undefined
      )
    ).resolves.toBeNull();
    expect(viewEvent).toHaveBeenLastCalledWith('a.b', 'snapshot', { n: 2 }, 's1');

    viewEvent.mockClear();
    for (const badSessionId of ['', '::sub1', 'x'.repeat(257), null, 123]) {
      await expect(
        gate.handle(
          'a.b',
          'ui.viewEvent',
          { name: 'snapshot', data: null, sessionId: badSessionId },
          undefined
        )
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    }
    expect(viewEvent).not.toHaveBeenCalled();
  });

  it('ui.viewOpen 在会话调用里打开或定位已声明的侧栏视图（缺省首个视图，子会话落到根会话）', async () => {
    const sessionUi = vi.fn(async () => null);
    deps.sessionUi = sessionUi;
    deps.manifest = (id) =>
      id === 'a.b'
        ? manifest({
            permissions: ['ui.view'],
            contributes: {
              ...manifest().contributes,
              views: [
                { id: 'bridge', title: '跨会话桥', entry: 'bridge.html' },
                { id: 'logs', title: '日志', entry: 'logs.html' },
              ],
            },
          })
        : null;
    gate = new PluginHostGate(deps);
    const childInv = gate.invocations.create({
      pluginId: 'a.b',
      sessionId: 's1::sub1',
      projectRoot: root,
      gesture: false,
      origin: 9,
    });
    await expect(gate.handle('a.b', 'ui.viewOpen', {}, childInv)).resolves.toBeNull();
    expect(sessionUi).toHaveBeenCalledWith({ sessionId: 's1', origin: 9 }, 'openPluginView', {
      pluginId: 'a.b',
      viewId: 'bridge',
      title: '跨会话桥',
    });
    await expect(
      gate.handle('a.b', 'ui.viewOpen', { viewId: 'logs' }, agentCall())
    ).resolves.toBeNull();
    expect(sessionUi).toHaveBeenLastCalledWith(
      { sessionId: 's1', origin: null },
      'openPluginView',
      { pluginId: 'a.b', viewId: 'logs', title: '日志' }
    );
    deps.sessions = {
      list: () => [
        { id: 's1', title: '一', updatedAt: 1, state: 'idle' },
        { id: 's2', title: '二', updatedAt: 2, state: 'running' },
      ],
    };
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'ui.viewOpen', { viewId: 'bridge', sessionId: 's2' }, agentCall())
    ).resolves.toBeNull();
    expect(sessionUi).toHaveBeenLastCalledWith(
      { sessionId: 's2', origin: null },
      'openPluginView',
      { pluginId: 'a.b', viewId: 'bridge', title: '跨会话桥' }
    );
    await expect(
      gate.handle('a.b', 'ui.viewOpen', { viewId: 'missing' }, agentCall())
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    await expect(
      gate.handle('a.b', 'ui.viewClose', { viewId: 'logs' }, agentCall())
    ).resolves.toBeNull();
    expect(sessionUi).toHaveBeenLastCalledWith(
      { sessionId: 's1', origin: null },
      'closePluginView',
      { pluginId: 'a.b', viewId: 'logs' }
    );
    await expect(
      gate.handle('a.b', 'ui.viewClose', { viewId: 'missing' }, agentCall())
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    await expect(gate.handle('a.b', 'ui.viewOpen', {}, undefined)).rejects.toMatchObject({
      code: 'NO_INVOCATION',
    });
  });

  it('草稿读写需要用户手势，令牌 30 秒后过期', async () => {
    await expect(gate.handle('a.b', 'composer.readDraft', {}, agentCall())).rejects.toMatchObject({
      code: 'GESTURE_REQUIRED',
    });
    const inv = uiCall();
    await gate.handle('a.b', 'composer.readDraft', {}, inv);
    expect(deps.composer).toHaveBeenCalledWith({ sessionId: 's1', origin: null }, 'readDraft', {});
    now += 31_000;
    await expect(gate.handle('a.b', 'composer.readDraft', {}, inv)).rejects.toMatchObject({
      code: 'GESTURE_REQUIRED',
    });
  });

  it('草稿请求带上发起调用的窗口', async () => {
    const inv = gate.invocations.create({
      pluginId: 'a.b',
      sessionId: 's1',
      projectRoot: root,
      gesture: true,
      origin: 7,
    });
    await gate.handle('a.b', 'composer.insertText', { text: 'hi' }, inv);
    expect(deps.composer).toHaveBeenCalledWith({ sessionId: 's1', origin: 7 }, 'insertText', {
      text: 'hi',
    });
  });

  it('草稿写入超过 32KB 拒绝', async () => {
    await expect(
      gate.handle(
        'a.b',
        'composer.insertText',
        { generation: 1, rev: 1, span: { start: 0, end: 0 }, text: 'x'.repeat(33 * 1024) },
        uiCall()
      )
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  });

  it('插件未启用时一律拒绝', async () => {
    deps.manifest = () => null;
    gate = new PluginHostGate(deps);
    await expect(gate.handle('a.b', 'ui.notify', { title: 't' }, undefined)).rejects.toMatchObject({
      code: 'PLUGIN_DISABLED',
    });
  });

  it('读自己的配置不需要权限，也不需要调用上下文', async () => {
    await expect(gate.handle('a.b', 'config.get', {}, undefined)).resolves.toEqual({
      baseUrl: 'https://bce.example.com',
    });
    expect(deps.config).toHaveBeenCalledWith('a.b', undefined);
  });

  describe('config.set', () => {
    const field = (key: string, secret = false) => ({
      key,
      title: key,
      description: '',
      secret,
      type: 'string' as const,
    });
    beforeEach(() => {
      deps.manifest = (id) =>
        id === 'a.b'
          ? manifest({
              contributes: {
                ...manifest().contributes,
                configuration: [field('chatId'), field('token', true)],
              },
            })
          : null;
      deps.setConfig = vi.fn(async () => ({ ok: true }));
      gate = new PluginHostGate(deps);
    });

    it('只能在用户手势里改，成功返回 { ok: true } 并按插件落盘', async () => {
      await expect(
        gate.handle('a.b', 'config.set', { chatId: '42' }, agentCall())
      ).rejects.toMatchObject({ code: 'GESTURE_REQUIRED' });
      await expect(
        gate.handle('a.b', 'config.set', { chatId: '42' }, undefined)
      ).rejects.toMatchObject({ code: 'NO_INVOCATION' });
      expect(deps.setConfig).not.toHaveBeenCalled();
      await expect(
        gate.handle('a.b', 'config.set', { chatId: '42', token: null }, uiCall())
      ).resolves.toEqual({ ok: true });
      expect(deps.setConfig).toHaveBeenCalledWith('a.b', { chatId: '42', token: null });
    });

    it('空 patch、非对象、未声明的键、非法值类型一律拒绝', async () => {
      const bad = [
        {},
        null,
        'x',
        ['chatId'],
        { other: '1' },
        { chatId: { a: 1 } },
        { chatId: [1] },
      ];
      for (const patch of bad)
        await expect(gate.handle('a.b', 'config.set', patch, uiCall())).rejects.toMatchObject({
          code: 'INVALID_ARGS',
        });
      expect(deps.setConfig).not.toHaveBeenCalled();
    });

    it('落盘失败报 PLUGIN_ERROR', async () => {
      deps.setConfig = vi.fn(async () => ({ ok: false, error: '配置项 chatId 需要数字' }));
      gate = new PluginHostGate(deps);
      await expect(
        gate.handle('a.b', 'config.set', { chatId: 'x' }, uiCall())
      ).rejects.toMatchObject({ code: 'PLUGIN_ERROR' });
    });
  });

  describe('宿主 MCP', () => {
    const mcpManifest = () =>
      manifest({ permissions: ['mcp.call'], mcp: { tools: ['enhance_prompt'] } });
    beforeEach(() => {
      deps.manifest = (id) => (id === 'a.b' ? mcpManifest() : null);
      gate = new PluginHostGate(deps);
    });

    it('没有 mcp.call 权限一律拒绝', async () => {
      deps.manifest = () => manifest();
      gate = new PluginHostGate(deps);
      await expect(gate.handle('a.b', 'mcp.tools', {}, agentCall())).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      });
    });

    it('列工具只返回清单声明过的工具名', async () => {
      await expect(gate.handle('a.b', 'mcp.tools', {}, agentCall())).resolves.toEqual([
        { server: 'bce', name: 'enhance_prompt', description: '改写' },
      ]);
      expect(deps.mcpTools).toHaveBeenCalledWith(
        { sessionId: 's1', projectRoot: root },
        expect.any(AbortSignal)
      );
    });

    it('调用未声明的工具拒绝，不触达 MCP', async () => {
      await expect(
        gate.handle(
          'a.b',
          'mcp.call',
          { server: 'bce', tool: 'delete_index', args: {} },
          agentCall()
        )
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      expect(deps.mcpCall).not.toHaveBeenCalled();
    });

    it('调用必须在宿主发起的调用内，参数必须是对象', async () => {
      await expect(
        gate.handle('a.b', 'mcp.call', { server: 'bce', tool: 'enhance_prompt' }, undefined)
      ).rejects.toMatchObject({ code: 'NO_INVOCATION' });
      await expect(
        gate.handle(
          'a.b',
          'mcp.call',
          { server: 'bce', tool: 'enhance_prompt', args: [1] },
          agentCall()
        )
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    });

    it('调用带上会话与项目根，取消调用会中止 MCP 请求', async () => {
      let seen: AbortSignal | undefined;
      deps.mcpCall = vi.fn(async (_target, _server, _tool, _args, signal: AbortSignal) => {
        seen = signal;
        return { content: 'enhanced', isError: false };
      });
      gate = new PluginHostGate(deps);
      const inv = agentCall();
      await expect(
        gate.handle(
          'a.b',
          'mcp.call',
          { server: 'bce', tool: 'enhance_prompt', args: { prompt: 'x' } },
          inv
        )
      ).resolves.toEqual({ content: 'enhanced', isError: false });
      expect(deps.mcpCall).toHaveBeenCalledWith(
        { sessionId: 's1', projectRoot: root },
        'bce',
        'enhance_prompt',
        { prompt: 'x' },
        expect.any(AbortSignal)
      );
      expect(seen?.aborted).toBe(false);
      gate.invocations.cancel(inv);
      expect(seen?.aborted).toBe(true);
    });
  });

  it('剪贴板和外链需要权限、手势，外链只接受 http/https/mailto', async () => {
    const clipboard = vi.fn();
    const openExternal = vi.fn(async () => undefined);
    deps.clipboard = clipboard;
    deps.openExternal = openExternal;
    deps.manifest = () => manifest({ permissions: ['ui.clipboard', 'ui.openExternal'] });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'ui.clipboard', { text: 'hi' }, agentCall())
    ).rejects.toMatchObject({
      code: 'GESTURE_REQUIRED',
    });
    await expect(gate.handle('a.b', 'ui.clipboard', { text: 'hi' }, uiCall())).resolves.toBeNull();
    expect(clipboard).toHaveBeenCalledWith('hi');
    await expect(
      gate.handle('a.b', 'ui.openExternal', { url: 'file:///etc/passwd' }, uiCall())
    ).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });
    await expect(
      gate.handle('a.b', 'ui.openExternal', { url: 'https://example.com/a' }, uiCall())
    ).resolves.toBeNull();
    expect(openExternal).toHaveBeenCalledWith('https://example.com/a');
    await expect(
      gate.handle('a.b', 'ui.openExternal', { url: 'mailto:a@b.c' }, uiCall())
    ).resolves.toBeNull();
  });

  it('会话接口：列表需要 session.read，跳转与新建需要各自权限和用户手势', async () => {
    const list = vi.fn(() => [
      { id: 's1', title: '当前', updatedAt: 2, state: 'idle' as const },
      { id: 's2', title: '另一个', updatedAt: 1, state: 'running' as const, running: true },
    ]);
    const sessionUi = vi.fn(async (_target: unknown, op: string) =>
      op === 'createSession' ? { sessionId: 's3' } : null
    );
    deps.sessions = { list };
    deps.sessionUi = sessionUi;
    deps.manifest = () => manifest({ permissions: [] });
    gate = new PluginHostGate(deps);
    for (const api of ['session.list', 'session.focus', 'session.create'] as const)
      await expect(gate.handle('a.b', api, { sessionId: 's2' }, uiCall())).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      });

    deps.manifest = () =>
      manifest({ permissions: ['session.read', 'session.focus', 'session.create'] });
    gate = new PluginHostGate(deps);
    await expect(gate.handle('a.b', 'session.list', {}, agentCall())).resolves.toEqual({
      current: 's1',
      sessions: list(),
    });
    expect(list).toHaveBeenCalledWith('s1');

    await expect(
      gate.handle('a.b', 'session.focus', { sessionId: 's2' }, agentCall())
    ).rejects.toMatchObject({ code: 'GESTURE_REQUIRED' });
    await expect(
      gate.handle('a.b', 'session.focus', { sessionId: 'elsewhere' }, uiCall())
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      gate.handle('a.b', 'session.focus', { sessionId: 's2' }, uiCall())
    ).resolves.toBeNull();
    expect(sessionUi).toHaveBeenLastCalledWith({ sessionId: 's1', origin: null }, 'focusSession', {
      sessionId: 's2',
    });

    // coworker 和子代理的 id 是 `<根>::<子>`，根在列表里就放行
    await expect(
      gate.handle('a.b', 'session.focus', { sessionId: 's2::cw-1' }, uiCall())
    ).resolves.toBeNull();
    expect(sessionUi).toHaveBeenLastCalledWith({ sessionId: 's1', origin: null }, 'focusSession', {
      sessionId: 's2::cw-1',
    });
    await expect(
      gate.handle('a.b', 'session.focus', { sessionId: 'elsewhere::cw-1' }, uiCall())
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(gate.handle('a.b', 'session.create', {}, agentCall())).rejects.toMatchObject({
      code: 'GESTURE_REQUIRED',
    });
    await expect(
      gate.handle('a.b', 'session.create', { text: 'x'.repeat(40 * 1024) }, uiCall())
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    await expect(
      gate.handle('a.b', 'session.create', { text: '整理看板' }, uiCall())
    ).resolves.toEqual({ sessionId: 's3' });
    expect(sessionUi).toHaveBeenLastCalledWith({ sessionId: 's1', origin: null }, 'createSession', {
      text: '整理看板',
    });

    await expect(
      gate.handle('a.b', 'session.create', { presetId: 'plugin:a.b:review' }, uiCall())
    ).resolves.toEqual({ sessionId: 's3' });
    expect(sessionUi).toHaveBeenLastCalledWith({ sessionId: 's1', origin: null }, 'createSession', {
      presetId: 'plugin:a.b:review',
    });
    for (const bad of ['a.b:review', 'plugin:other.plugin:review', 'plugin:a.b:']) {
      await expect(
        gate.handle('a.b', 'session.create', { presetId: bad }, uiCall())
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    }
  });

  it('会话接口在调用不属于任何会话时拒绝', async () => {
    deps.sessions = { list: vi.fn(() => []) };
    deps.sessionUi = vi.fn(async () => ({ sessionId: 'x' }));
    deps.manifest = () =>
      manifest({ permissions: ['session.read', 'session.focus', 'session.create'] });
    gate = new PluginHostGate(deps);
    const orphan = () =>
      gate.invocations.create({
        pluginId: 'a.b',
        sessionId: null,
        projectRoot: null,
        gesture: true,
      });
    for (const api of ['session.list', 'session.focus', 'session.create'] as const)
      await expect(gate.handle('a.b', api, { sessionId: 's2' }, orphan())).rejects.toMatchObject({
        code: 'NO_SESSION',
      });
  });

  it('session.focus 带 session.readAll 时，全局面板（无会话）也能跳到别的项目与秘书会话', async () => {
    const info = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      title: id,
      updatedAt: 1,
      state: 'idle' as const,
      ...extra,
    });
    const listAll = vi.fn((options?: { includeSecretary?: boolean }) => [
      info('s1', { projectId: 'p1', projectName: 'a' }),
      info('x9', { projectId: 'p2', projectName: 'b' }),
      ...(options?.includeSecretary
        ? [info('sec', { projectId: 'sp', projectName: '小秘', kind: 'secretary' })]
        : []),
    ]);
    const sessionUi = vi.fn(async () => null);
    deps.sessions = { list: vi.fn(() => [info('s1')]), listAll };
    deps.sessionUi = sessionUi;
    const panel = (gesture = true) =>
      gate.invocations.create({
        pluginId: 'a.b',
        sessionId: null,
        projectRoot: null,
        gesture,
        origin: 7,
      });

    deps.manifest = () => manifest({ permissions: ['session.focus', 'session.readAll'] });
    gate = new PluginHostGate(deps);
    for (const target of ['x9', 'sec', 'x9::cw-1']) {
      await expect(
        gate.handle('a.b', 'session.focus', { sessionId: target }, panel())
      ).resolves.toBeNull();
      expect(sessionUi).toHaveBeenLastCalledWith({ sessionId: target, origin: 7 }, 'focusSession', {
        sessionId: target,
      });
    }
    // 发起调用属于某个会话时，别的项目照样能跳
    await expect(
      gate.handle('a.b', 'session.focus', { sessionId: 'sec' }, uiCall())
    ).resolves.toBeNull();
    expect(sessionUi).toHaveBeenLastCalledWith({ sessionId: 's1', origin: null }, 'focusSession', {
      sessionId: 'sec',
    });
    await expect(
      gate.handle('a.b', 'session.focus', { sessionId: 'ghost' }, panel())
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      gate.handle('a.b', 'session.focus', { sessionId: 'x9' }, panel(false))
    ).rejects.toMatchObject({ code: 'GESTURE_REQUIRED' });
    await expect(
      gate.handle('a.b', 'session.focus', { sessionId: 'x9' }, agentCall())
    ).rejects.toMatchObject({ code: 'GESTURE_REQUIRED' });

    // 只有 readAll、没有 session.focus：照样拒绝
    deps.manifest = () => manifest({ permissions: ['session.readAll'] });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.focus', { sessionId: 'x9' }, panel())
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    // 没有 readAll：无会话报 NO_SESSION，别的项目与秘书会话报 NOT_FOUND
    deps.manifest = () => manifest({ permissions: ['session.focus'] });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.focus', { sessionId: 'x9' }, panel())
    ).rejects.toMatchObject({ code: 'NO_SESSION' });
    for (const target of ['x9', 'sec'])
      await expect(
        gate.handle('a.b', 'session.focus', { sessionId: target }, uiCall())
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(sessionUi).toHaveBeenCalledTimes(4);
  });

  it('会话状态：本项目凭 session.read，跨项目需 session.readAll', async () => {
    const status = vi.fn((sessionId: string) => ({
      sessionId,
      state: 'waiting' as const,
      pendingAsks: 1,
      pendingApprovals: 0,
    }));
    const all = [
      {
        id: 's1',
        title: '当前',
        updatedAt: 2,
        state: 'idle' as const,
        projectId: 'p1',
        projectName: 'a',
      },
      {
        id: 'x9',
        title: '别的项目',
        updatedAt: 1,
        state: 'running' as const,
        projectId: 'p2',
        projectName: 'b',
      },
    ];
    deps.sessions = {
      list: vi.fn(() => [{ id: 's1', title: '当前', updatedAt: 2, state: 'idle' as const }]),
      listAll: vi.fn(() => all),
      status,
    };
    deps.manifest = () => manifest({ permissions: [] });
    gate = new PluginHostGate(deps);
    await expect(gate.handle('a.b', 'session.status', {}, agentCall())).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });

    deps.manifest = () => manifest({ permissions: ['session.read'] });
    gate = new PluginHostGate(deps);
    await expect(gate.handle('a.b', 'session.status', {}, agentCall())).resolves.toEqual(
      status('s1')
    );
    await expect(
      gate.handle('a.b', 'session.status', { sessionId: 'x9' }, agentCall())
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      gate.handle('a.b', 'session.list', { scope: 'all' }, agentCall())
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(
      gate.handle('a.b', 'session.list', { scope: 'nope' }, agentCall())
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });

    deps.manifest = () => manifest({ permissions: ['session.readAll'] });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.list', { scope: 'all' }, agentCall())
    ).resolves.toEqual({ current: 's1', sessions: all });
    await expect(
      gate.handle('a.b', 'session.status', { sessionId: 'x9' }, agentCall())
    ).resolves.toMatchObject({ sessionId: 'x9' });
    await expect(
      gate.handle('a.b', 'session.status', { sessionId: 'ghost' }, agentCall())
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // 常驻进程不在调用里：全局列表照常可用，当前会话为 null
    await expect(gate.handle('a.b', 'session.list', { scope: 'all' }, undefined)).resolves.toEqual({
      current: null,
      sessions: all,
    });
  });

  it('session.watchTurnEnd 沿用 session.read；回合结束只对插件用过的会话同项目可见', async () => {
    const info = (id: string) => ({ id, title: id, updatedAt: 1, state: 'idle' as const });
    const projects: Record<string, string[]> = { s1: ['s1', 's2'], s2: ['s1', 's2'], x9: ['x9'] };
    deps.sessions = {
      list: vi.fn((origin: string) => (projects[origin.split('::')[0]] ?? []).map(info)),
      listAll: vi.fn(() => ['s1', 's2', 'x9'].map(info)),
    };
    deps.manifest = () => manifest({ permissions: [] });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.watchTurnEnd', { on: true }, undefined)
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    gate.noteSession('a.b', 's1');
    expect(gate.canSeeSession('a.b', 's1')).toBe(false);

    deps.manifest = () => manifest({ permissions: ['session.read'] });
    gate = new PluginHostGate(deps);
    await expect(gate.handle('a.b', 'session.watchTurnEnd', { on: true }, undefined)).resolves.toBe(
      true
    );
    await expect(
      gate.handle('a.b', 'session.watchTurnEnd', { on: 'yes' }, undefined)
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    // 常驻进程还没碰过任何会话：什么都看不到
    expect(gate.canSeeSession('a.b', 's2')).toBe(false);
    gate.noteSession('a.b', 's1::child');
    expect(gate.canSeeSession('a.b', 's1')).toBe(true);
    expect(gate.canSeeSession('a.b', 's2')).toBe(true);
    expect(gate.canSeeSession('a.b', 'x9')).toBe(false);
    expect(gate.canSeeSession('other.plugin', 's2')).toBe(false);
    gate.forgetSession('s1');
    expect(gate.canSeeSession('a.b', 's2')).toBe(false);
    gate.noteSession('a.b', 's2');
    gate.forgetPlugin('a.b');
    expect(gate.canSeeSession('a.b', 's2')).toBe(false);

    deps.manifest = () => manifest({ permissions: ['session.readAll'] });
    gate = new PluginHostGate(deps);
    expect(gate.canSeeSession('a.b', 'x9')).toBe(true);
    expect(gate.canSeeSession('a.b', 'ghost')).toBe(false);
  });

  it('秘书会话：只有 session.readAll 的插件用 includeSecretary 列得到、看得见、查得到状态', async () => {
    const info = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      title: id,
      updatedAt: 1,
      state: 'idle' as const,
      ...extra,
    });
    const normal = [info('s1', { projectId: 'p1', projectName: 'a' })];
    const secretary = info('sec', { projectId: 'sp', projectName: '小秘', kind: 'secretary' });
    const listAll = vi.fn((options?: { includeSecretary?: boolean }) =>
      options?.includeSecretary ? [...normal, secretary] : normal
    );
    const status = vi.fn((sessionId: string) => ({
      sessionId,
      state: 'idle' as const,
      pendingAsks: 0,
      pendingApprovals: 0,
    }));
    deps.sessions = { list: vi.fn(() => [info('s1')]), listAll, status };

    deps.manifest = () => manifest({ permissions: ['session.readAll'] });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.list', { scope: 'all' }, agentCall())
    ).resolves.toEqual({ current: 's1', sessions: normal });
    await expect(
      gate.handle('a.b', 'session.list', { scope: 'all', includeSecretary: true }, agentCall())
    ).resolves.toEqual({ current: 's1', sessions: [...normal, secretary] });
    await expect(
      gate.handle('a.b', 'session.list', { scope: 'all', includeSecretary: 'yes' }, agentCall())
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    expect(gate.canSeeSession('a.b', 'sec')).toBe(true);
    await expect(
      gate.handle('a.b', 'session.status', { sessionId: 'sec' }, agentCall())
    ).resolves.toMatchObject({ sessionId: 'sec' });

    // 只有 session.read：includeSecretary 无效，秘书会话不可见
    deps.manifest = () => manifest({ permissions: ['session.read'] });
    gate = new PluginHostGate(deps);
    const project = (await gate.handle(
      'a.b',
      'session.list',
      { includeSecretary: true },
      agentCall()
    )) as { sessions: { id: string }[] };
    expect(project.sessions.map((s) => s.id)).toEqual(['s1']);
    gate.noteSession('a.b', 's1');
    expect(gate.canSeeSession('a.b', 'sec')).toBe(false);
    await expect(
      gate.handle('a.b', 'session.status', { sessionId: 'sec' }, agentCall())
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('远端窗口发起的调用不能动宿主桌面的剪贴板和外链', async () => {
    deps.clipboard = vi.fn();
    deps.openExternal = vi.fn(async () => undefined);
    deps.manifest = () => manifest({ permissions: ['ui.clipboard', 'ui.openExternal'] });
    gate = new PluginHostGate(deps);
    const remote = () =>
      gate.invocations.create({
        pluginId: 'a.b',
        sessionId: 's1',
        projectRoot: root,
        gesture: true,
        remote: true,
      });
    await expect(
      gate.handle('a.b', 'ui.clipboard', { text: 'hi' }, remote())
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(
      gate.handle('a.b', 'ui.openExternal', { url: 'https://example.com' }, remote())
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(deps.clipboard).not.toHaveBeenCalled();
    expect(deps.openExternal).not.toHaveBeenCalled();
  });

  it('注入参数不合法或目标未授权时不消耗频率配额', async () => {
    const inject = vi.fn(
      (_pluginId: string, input: { sender?: { channel: string; userId?: string } }) => ({
        ok: true as const,
        sender: input.sender,
      })
    );
    deps.inject = inject;
    deps.manifest = () => manifest({ permissions: ['agent.inject'] });
    gate = new PluginHostGate(deps);
    for (let i = 0; i < 6; i++) {
      await expect(
        gate.handle('a.b', 'session.inject', { text: 'x'.repeat(40_000) }, agentCall())
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
      await expect(
        gate.handle('a.b', 'session.inject', { text: 'hi', sessionId: 'other' }, agentCall())
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    }
    for (let i = 0; i < 5; i++)
      await expect(
        gate.handle('a.b', 'session.inject', { text: 'hi' }, agentCall())
      ).resolves.toBeNull();
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi' }, agentCall())
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(inject).toHaveBeenCalledTimes(5);
  });

  it('trusted 只收布尔值，原样交给注入，是否生效由服务按权限判', async () => {
    const inject = vi.fn((_pluginId: string, _input: { trusted: boolean }) => ({
      ok: true as const,
    }));
    deps.inject = inject;
    deps.manifest = () => manifest({ permissions: ['agent.inject'] });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi', trusted: 'yes' }, agentCall())
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    await gate.handle('a.b', 'session.inject', { text: 'hi', trusted: true }, agentCall());
    await gate.handle('a.b', 'session.inject', { text: 'hi' }, agentCall());
    expect(inject.mock.calls.map(([, input]) => input.trusted)).toEqual([true, false]);
  });

  it('kind 只认 alert，缺省和非法值都不传给注入', async () => {
    const inject = vi.fn((_pluginId: string, _input: { kind?: string }) => ({
      ok: true as const,
    }));
    deps.inject = inject;
    deps.manifest = () => manifest({ permissions: ['agent.inject'] });
    gate = new PluginHostGate(deps);
    await gate.handle('a.b', 'session.inject', { text: 'hi', kind: 'alert' }, agentCall());
    await gate.handle('a.b', 'session.inject', { text: 'hi' }, agentCall());
    await gate.handle('a.b', 'session.inject', { text: 'hi', kind: 'notice' }, agentCall());
    await gate.handle('a.b', 'session.inject', { text: 'hi', kind: 123 }, agentCall());
    const inputs = inject.mock.calls.map(([, input]) => input);
    expect(inputs).toHaveLength(4);
    expect(inputs[0].kind).toBe('alert');
    expect('kind' in inputs[1]).toBe(false);
    expect('kind' in inputs[2]).toBe(false);
    expect('kind' in inputs[3]).toBe(false);
  });

  it('sender 非法拒绝，合法字段原样交给注入并丢掉自报的 owner', async () => {
    const inject = vi.fn((_pluginId: string, input: { sender?: { userId?: string } }) => ({
      ok: true as const,
      echoed: input,
    }));
    deps.inject = inject;
    deps.manifest = () => manifest({ permissions: ['agent.inject'] });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi', sender: { channel: '' } }, agentCall())
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi', sender: [] }, agentCall())
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    await gate.handle(
      'a.b',
      'session.inject',
      { text: 'hi', sender: { channel: 'telegram', userId: 7, isOwner: true, role: 'owner' } },
      agentCall()
    );
    expect(inject.mock.calls.map(([, input]) => input.sender)).toEqual([
      { channel: 'telegram', userId: '7' },
    ]);
  });

  it('拒绝跨会话注入时带上插件 id，同一会话或已授权不通知', async () => {
    const onInjectDenied = vi.fn();
    const inject = vi.fn(() => ({ ok: true as const }));
    deps.onInjectDenied = onInjectDenied;
    deps.inject = inject;
    deps.manifest = () => manifest({ permissions: ['agent.inject'] });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi', sessionId: 'other' }, agentCall())
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(onInjectDenied).toHaveBeenCalledTimes(1);
    expect(onInjectDenied).toHaveBeenCalledWith('a.b');
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi' }, agentCall())
    ).resolves.toBeNull();
    deps.crossSessionInject = () => true;
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi', sessionId: 'other' }, agentCall())
    ).resolves.toBeNull();
    expect(onInjectDenied).toHaveBeenCalledTimes(1);
  });

  it('脱离会话调用（定时/常驻）允许回投已登记会话；会话内跨发到其他已登记会话仍被拒', async () => {
    const inject = vi.fn(() => ({ ok: true as const }));
    deps.inject = inject;
    deps.manifest = () => manifest({ permissions: ['agent.inject', 'process.background'] });
    deps.sessionInjectAllowed = (id, sid) => id === 'a.b' && (sid === 's1' || sid === 's2');
    gate = new PluginHostGate(deps);

    // 定时任务 / 无 invocation 回投已登记会话 s1：放行
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'tick', sessionId: 's1' }, undefined)
    ).resolves.toBeNull();
    // 回投未登记会话 s3：拒绝
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'tick', sessionId: 's3' }, undefined)
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    // 在 s1 的调用里跨发给曾登记过的 s2：仍须全局跨会话授权
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'cross', sessionId: 's2' }, agentCall())
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    // session.abort 脱离调用不走回投白名单，仍须全局跨会话授权
    await expect(
      gate.handle('a.b', 'session.abort', { sessionId: 's1' }, undefined)
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('目标会话没在运行时先请主窗口启动，就绪后再注入；启动失败或一直没就绪时如实报错', async () => {
    const notRunning = { ok: false as const, error: '会话不在运行', notRunning: true as const };
    let attempts = 0;
    const inject = vi.fn(() => (++attempts < 3 ? notRunning : { ok: true as const }));
    const wakeSession = vi.fn(async () => undefined);
    deps.inject = inject;
    deps.wakeSession = wakeSession;
    deps.manifest = () => manifest({ permissions: ['agent.inject'] });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi' }, agentCall())
    ).resolves.toBeNull();
    expect(wakeSession).toHaveBeenCalledTimes(1);
    expect(wakeSession).toHaveBeenCalledWith('s1', null);
    expect(inject).toHaveBeenCalledTimes(3);

    deps.inject = vi.fn(() => notRunning);
    deps.wakeSession = vi.fn(async () => {
      throw Object.assign(new Error('没有可用的模型'), { code: 'SESSION_FAILED' });
    });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi' }, agentCall())
    ).rejects.toMatchObject({
      code: 'INJECT_FAILED',
      message: expect.stringMatching(/不在运行.*没有可用的模型/),
    });

    deps.inject = vi.fn(() => {
      now += 20_000;
      return notRunning;
    });
    deps.wakeSession = vi.fn(async () => undefined);
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi' }, agentCall())
    ).rejects.toMatchObject({ code: 'INJECT_FAILED', message: '会话不在运行' });

    deps.inject = vi.fn(() => ({ ok: false as const, error: '注入文本过长' }));
    deps.wakeSession = vi.fn(async () => undefined);
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi' }, agentCall())
    ).rejects.toMatchObject({ code: 'INJECT_FAILED' });
    expect(deps.wakeSession).not.toHaveBeenCalled();
  });

  it('net.fetch 随调用取消中止', async () => {
    let seen: AbortSignal | undefined;
    deps.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      seen = init?.signal ?? undefined;
      return new Response('ok');
    });
    gate = new PluginHostGate(deps);
    const inv = agentCall();
    await gate.handle('a.b', 'net.fetch', { url: 'https://api.example.com/x', init: {} }, inv);
    expect(seen?.aborted).toBe(false);
    gate.invocations.cancel(inv);
    expect(seen?.aborted).toBe(true);
  });

  describe('agent.run', () => {
    beforeEach(() => {
      deps.manifest = () => manifest({ permissions: ['agent.run'] });
      deps.agentRun = vi.fn(() => ({ ok: true as const }));
      deps.agentCancel = vi.fn(() => true);
      gate = new PluginHostGate(deps);
    });

    it('没有 agent.run 权限或不在调用内一律拒绝', async () => {
      await expect(
        gate.handle('a.b', 'agent.run', { runId: 'r1', prompt: 'x' }, undefined)
      ).rejects.toMatchObject({ code: 'NO_INVOCATION' });
      deps.manifest = () => manifest();
      gate = new PluginHostGate(deps);
      await expect(
        gate.handle('a.b', 'agent.run', { runId: 'r1', prompt: 'x' }, agentCall())
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      await expect(
        gate.handle('a.b', 'agent.cancel', { runId: 'r1' }, undefined)
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      expect(deps.agentRun).not.toHaveBeenCalled();
    });

    it('参数不合法时不启动代理', async () => {
      const bad = [
        { runId: 'bad id', prompt: 'x' },
        { runId: 'r1', prompt: '  ' },
        { runId: 'r1', prompt: 'x'.repeat(65 * 1024) },
        { runId: 'r1', prompt: 'x', systemPrompt: 1 },
        { runId: 'r1', prompt: 'x', context: 'all' },
        { runId: 'r1', prompt: 'x', timeoutMs: 5_000 },
        { runId: 'r1', prompt: 'x', timeoutMs: 21 * 60_000 },
      ];
      for (const args of bad)
        await expect(gate.handle('a.b', 'agent.run', args, agentCall())).rejects.toMatchObject({
          code: 'INVALID_ARGS',
        });
      expect(deps.agentRun).not.toHaveBeenCalled();
    });

    it('按发起会话启动，缺省不带对话、超时 10 分钟', async () => {
      await expect(
        gate.handle('a.b', 'agent.run', { runId: 'r1', prompt: '改写' }, agentCall())
      ).resolves.toBeNull();
      expect(deps.agentRun).toHaveBeenCalledWith('a.b', {
        runId: 'r1',
        sessionId: 's1',
        prompt: '改写',
        context: 'none',
        timeoutMs: 600_000,
      });
      await gate.handle(
        'a.b',
        'agent.run',
        { runId: 'r2', prompt: 'p', systemPrompt: 'role', context: 'conversation' },
        agentCall()
      );
      expect(deps.agentRun).toHaveBeenLastCalledWith(
        'a.b',
        expect.objectContaining({ systemPrompt: 'role', context: 'conversation' })
      );
      await gate.handle(
        'a.b',
        'agent.run',
        { runId: 'r3', prompt: 'p', context: 'fork' },
        agentCall()
      );
      expect(deps.agentRun).toHaveBeenLastCalledWith(
        'a.b',
        expect.objectContaining({ context: 'fork' })
      );
    });

    it('用插件设置解析出的模型；模型不可用时不启动', async () => {
      const model = {
        api: 'openai-completions' as const,
        apiKey: 'k',
        baseUrl: 'https://example.invalid',
        modelId: 'm1',
        settingsProviderId: 'p1',
      };
      deps.agentModel = vi.fn(async () => ({ ok: true as const, model }));
      gate = new PluginHostGate(deps);
      await gate.handle('a.b', 'agent.run', { runId: 'r1', prompt: 'p' }, agentCall());
      expect(deps.agentRun).toHaveBeenLastCalledWith('a.b', expect.objectContaining({ model }));
      expect(deps.agentModel).toHaveBeenCalledWith('a.b');
      deps.agentModel = vi.fn(async () => ({ ok: false as const, error: '模型不可用' }));
      gate = new PluginHostGate(deps);
      await expect(
        gate.handle('a.b', 'agent.run', { runId: 'r2', prompt: 'p' }, agentCall())
      ).rejects.toMatchObject({ code: 'AGENT_FAILED', message: '模型不可用' });
      expect(deps.agentRun).toHaveBeenCalledTimes(1);
    });

    it('会话没在运行时先拉起；启动失败如实报错', async () => {
      const notRunning = { ok: false as const, error: '会话不在运行', notRunning: true as const };
      let attempts = 0;
      deps.agentRun = vi.fn(() => (++attempts < 2 ? notRunning : { ok: true as const }));
      deps.wakeSession = vi.fn(async () => undefined);
      gate = new PluginHostGate(deps);
      await expect(
        gate.handle('a.b', 'agent.run', { runId: 'r1', prompt: 'x' }, agentCall())
      ).resolves.toBeNull();
      expect(deps.wakeSession).toHaveBeenCalledWith('s1', null);
      deps.agentRun = vi.fn(() => ({ ok: false as const, error: '当前环境不能运行代理' }));
      gate = new PluginHostGate(deps);
      await expect(
        gate.handle('a.b', 'agent.run', { runId: 'r1', prompt: 'x' }, agentCall())
      ).rejects.toMatchObject({ code: 'AGENT_FAILED', message: '当前环境不能运行代理' });
    });

    it('取消不需要调用上下文，只作用于本插件', async () => {
      await expect(gate.handle('a.b', 'agent.cancel', { runId: 'r1' }, undefined)).resolves.toBe(
        true
      );
      expect(deps.agentCancel).toHaveBeenCalledWith('a.b', 'r1');
      await expect(
        gate.handle('a.b', 'agent.cancel', { runId: '../x' }, undefined)
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    });
  });
});

describe('插件远程会话能力', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');

  it('net.fetch responseType=base64 原样返回二进制', async () => {
    deps.fetch = vi.fn(async () => new Response(new Uint8Array([0, 255, 128]), { status: 200 }));
    gate = new PluginHostGate(deps);
    const res = await gate.handle(
      'a.b',
      'net.fetch',
      { url: 'https://api.example.com/f', init: { responseType: 'base64' } },
      undefined
    );
    expect(res).toMatchObject({ status: 200, body: Buffer.from([0, 255, 128]).toString('base64') });
    await expect(
      gate.handle(
        'a.b',
        'net.fetch',
        { url: 'https://api.example.com/f', init: { responseType: 'blob' } },
        undefined
      )
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  });

  it('session.inject 可带图片，校验类型、格式与数量', async () => {
    const inject = vi.fn(() => ({ ok: true as const }));
    deps.inject = inject;
    deps.manifest = () => manifest({ permissions: ['agent.inject'] });
    gate = new PluginHostGate(deps);
    const images = [{ data: png, mimeType: 'image/png' }];
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi', images }, agentCall())
    ).resolves.toBeNull();
    expect(inject).toHaveBeenLastCalledWith('a.b', expect.objectContaining({ images }));
    for (const bad of [
      [{ data: png, mimeType: 'text/html' }],
      [{ data: '不是base64', mimeType: 'image/png' }],
      Array.from({ length: 11 }, () => images[0]),
      'x',
    ])
      await expect(
        gate.handle('a.b', 'session.inject', { text: 'hi', images: bad }, agentCall())
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    expect(inject).toHaveBeenCalledTimes(1);
    for (const count of [9, 10]) {
      const many = Array.from({ length: count }, () => images[0]);
      now += 10_000;
      await expect(
        gate.handle('a.b', 'session.inject', { text: 'hi', images: many }, agentCall())
      ).resolves.toBeNull();
      expect(inject).toHaveBeenLastCalledWith('a.b', expect.objectContaining({ images: many }));
    }
  });

  it('session.abort 中止会话，跨会话同样受授权约束', async () => {
    const abort = vi.fn(() => ({ ok: true as const }));
    deps.abort = abort;
    deps.manifest = () => manifest({ permissions: ['agent.inject'] });
    gate = new PluginHostGate(deps);
    await expect(gate.handle('a.b', 'session.abort', {}, agentCall())).resolves.toBeNull();
    expect(abort).toHaveBeenLastCalledWith('a.b', 's1');
    await expect(
      gate.handle('a.b', 'session.abort', { sessionId: 'other' }, agentCall())
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    deps.crossSessionInject = () => true;
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.abort', { sessionId: 'other' }, agentCall())
    ).resolves.toBeNull();
    deps.manifest = () => manifest({ permissions: [] });
    gate = new PluginHostGate(deps);
    await expect(gate.handle('a.b', 'session.abort', {}, agentCall())).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
  });

  it('session.answerAsk 替用户回答提问：权限与跨会话授权同注入，校验 requestId 与 answer', async () => {
    const answerAsk = vi.fn(
      (_sessionId: string, requestId: string): { ok: true } | { ok: false; error: string } =>
        requestId === 'gone' ? { ok: false, error: '提问已收尾' } : { ok: true }
    );
    deps.answerAsk = answerAsk;
    deps.manifest = () => manifest({ permissions: [] });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.answerAsk', { requestId: 'q1', answer: '是' }, agentCall())
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    deps.manifest = () => manifest({ permissions: ['agent.inject'] });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.answerAsk', { requestId: 'q1', answer: '是' }, agentCall())
    ).resolves.toEqual({ ok: true });
    expect(answerAsk).toHaveBeenLastCalledWith('s1', 'q1', '是');
    await expect(
      gate.handle('a.b', 'session.answerAsk', { requestId: 'gone', answer: '是' }, agentCall())
    ).resolves.toEqual({ ok: false, error: '提问已收尾' });
    await expect(
      gate.handle(
        'a.b',
        'session.answerAsk',
        { sessionId: 'other', requestId: 'q1', answer: '是' },
        agentCall()
      )
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    for (const bad of [
      { answer: '是' },
      { requestId: '', answer: '是' },
      { requestId: 'q'.repeat(129), answer: '是' },
      { requestId: 'q1' },
      { requestId: 'q1', answer: '' },
      { requestId: 'q1', answer: 'a'.repeat(16 * 1024 + 1) },
    ])
      await expect(gate.handle('a.b', 'session.answerAsk', bad, agentCall())).rejects.toMatchObject(
        { code: 'INVALID_ARGS' }
      );
    await expect(
      gate.handle(
        'a.b',
        'session.answerAsk',
        { requestId: 'q'.repeat(128), answer: 'a'.repeat(16 * 1024) },
        agentCall()
      )
    ).resolves.toEqual({ ok: true });

    // 常驻进程：凭跨会话授权指明会话
    deps.crossSessionInject = () => true;
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle(
        'a.b',
        'session.answerAsk',
        { sessionId: 'other', requestId: 'q1', answer: '否' },
        undefined
      )
    ).resolves.toEqual({ ok: true });
    expect(answerAsk).toHaveBeenLastCalledWith('other', 'q1', '否');
  });
});

describe('常驻进程里的会话操作', () => {
  it('不在调用里：须指明会话且已允许跨会话，才能注入和中止', async () => {
    const inject = vi.fn(() => ({ ok: true as const }));
    const abort = vi.fn(() => ({ ok: true as const }));
    deps.inject = inject;
    deps.abort = abort;
    deps.manifest = () => manifest({ permissions: ['agent.inject'] });
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi', sessionId: 's1' }, undefined)
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    deps.crossSessionInject = () => true;
    gate = new PluginHostGate(deps);
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi' }, undefined)
    ).rejects.toMatchObject({
      code: 'NO_SESSION',
    });
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi', sessionId: 's1' }, undefined)
    ).resolves.toBeNull();
    await expect(
      gate.handle('a.b', 'session.abort', { sessionId: 's1' }, undefined)
    ).resolves.toBeNull();
    expect(inject).toHaveBeenCalledTimes(1);
    expect(abort).toHaveBeenCalledWith('a.b', 's1');
  });

  it('调用结束后带回来的 id 按无调用处理；别的插件的 id、已取消的调用照样拒绝', async () => {
    const inject = vi.fn(() => ({ ok: true as const }));
    deps.inject = inject;
    deps.writeArtifact = vi.fn();
    deps.manifest = (id) => (id === 'a.b' ? manifest({ permissions: ['agent.inject'] }) : null);
    gate = new PluginHostGate(deps);
    const ended = agentCall();
    gate.invocations.finish(ended);
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi', sessionId: 's1' }, ended)
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(gate.handle('a.b', 'session.inject', { text: 'hi' }, ended)).rejects.toMatchObject(
      { code: 'NO_SESSION' }
    );
    await expect(
      gate.handle('a.b', 'artifact.write', { name: 'a.txt', text: 'x' }, ended)
    ).rejects.toMatchObject({ code: 'NO_INVOCATION' });
    expect(inject).not.toHaveBeenCalled();

    const foreign = gate.invocations.create({
      pluginId: 'c.d',
      sessionId: 's1',
      projectRoot: root,
      gesture: false,
    });
    const cancelled = agentCall();
    gate.invocations.cancel(cancelled);
    const retained = uiCall();
    gate.invocations.finish(retained);
    deps.crossSessionInject = () => true;
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi', sessionId: 's1' }, foreign)
    ).rejects.toMatchObject({ code: 'NO_INVOCATION' });
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi', sessionId: 's1' }, cancelled)
    ).rejects.toMatchObject({ code: 'ABORTED' });
    expect(inject).not.toHaveBeenCalled();
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi', sessionId: 's1' }, ended)
    ).resolves.toBeNull();
    // 手势调用结束后保留到令牌过期，仍算发起会话里的调用
    await expect(
      gate.handle('a.b', 'session.inject', { text: 'hi' }, retained)
    ).resolves.toBeNull();
    expect(inject.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      expect.objectContaining({ sessionId: 's1' }),
      expect.objectContaining({ sessionId: 's1' }),
    ]);
  });
});

describe('秘书联系方式', () => {
  const contactManifest = (permissions: ExtensionPluginManifest['permissions']) =>
    manifest({
      permissions,
      net: { domains: ['*.weixin.qq.com'] },
      contributes: {
        ...manifest().contributes,
        contactChannels: [{ id: 'wechat', title: '微信' }],
      },
    });
  const caps = {
    buttons: false,
    urlButtons: false,
    edit: false,
    typing: true,
    format: 'plain',
    maxChars: 2000,
    commandMenu: false,
  };

  function contactGate(permissions: ExtensionPluginManifest['permissions']) {
    const contact = { register: vi.fn(), inbound: vi.fn(), setStatus: vi.fn() };
    const g = new PluginHostGate({
      ...deps,
      manifest: (id) => (id === 'a.b' ? contactManifest(permissions) : null),
      contact,
    });
    return { g, contact };
  }

  it('没有 secretary.contact 权限一律拒绝', async () => {
    const { g, contact } = contactGate(['net.fetch']);
    await expect(
      g.handle('a.b', 'contact.register', { channelId: 'wechat', caps }, undefined)
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(contact.register).not.toHaveBeenCalled();
  });

  it('caps 里 images / files 可选：给了就照传，不是布尔值就拒绝', async () => {
    const { g, contact } = contactGate(['net.fetch', 'secretary.contact']);
    await g.handle(
      'a.b',
      'contact.register',
      { channelId: 'wechat', caps: { ...caps, images: true, files: true } },
      undefined
    );
    expect(contact.register).toHaveBeenCalledWith('a.b', 'a.b:wechat', {
      ...caps,
      images: true,
      files: true,
    });
    await expect(
      g.handle(
        'a.b',
        'contact.register',
        { channelId: 'wechat', caps: { ...caps, images: 'yes' } },
        undefined
      )
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  });

  it('只认清单声明的渠道，channelId 拼成 <pluginId>:<id> 交给秘书', async () => {
    const { g, contact } = contactGate(['net.fetch', 'secretary.contact']);
    await expect(
      g.handle('a.b', 'contact.register', { channelId: 'other', caps }, undefined)
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    await g.handle('a.b', 'contact.register', { channelId: 'wechat', caps }, undefined);
    expect(contact.register).toHaveBeenCalledWith('a.b', 'a.b:wechat', {
      ...caps,
      images: false,
      files: false,
    });
    await expect(
      g.handle(
        'a.b',
        'contact.register',
        { channelId: 'wechat', caps: { ...caps, edit: 1 } },
        undefined
      )
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  });

  it('入站校验 peerId 与正文并限流；状态只接受四种', async () => {
    const { g: imageGate, contact: imageContact } = contactGate(['net.fetch', 'secretary.contact']);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    await imageGate.handle(
      'a.b',
      'contact.inbound',
      {
        channelId: 'wechat',
        peerId: 'wx-1',
        text: '',
        images: [
          { data: png.toString('base64') },
          { data: 'A'.repeat(14 * 1024 * 1024) },
          { rejected: 'not-image' },
        ],
      },
      undefined
    );
    expect(imageContact.inbound).toHaveBeenCalledWith('a.b', 'a.b:wechat', {
      peerId: 'wx-1',
      text: '',
      images: [{ data: png }, { rejected: 'too-large' }, { rejected: 'not-image' }],
    });
    for (const images of [[{ data: '!!' }], [{ rejected: 'huh' }], Array(5).fill({ data: 'AA' })])
      await expect(
        imageGate.handle(
          'a.b',
          'contact.inbound',
          { channelId: 'wechat', peerId: 'p', text: 'x', images },
          undefined
        )
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    await expect(
      imageGate.handle(
        'a.b',
        'contact.inbound',
        { channelId: 'wechat', peerId: 'p', text: '' },
        undefined
      )
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });

    const { g, contact } = contactGate(['net.fetch', 'secretary.contact']);
    await g.handle(
      'a.b',
      'contact.inbound',
      { channelId: 'wechat', peerId: 'wx-1', text: '在吗', name: '我', at: 5 },
      undefined
    );
    expect(contact.inbound).toHaveBeenCalledWith('a.b', 'a.b:wechat', {
      peerId: 'wx-1',
      text: '在吗',
      name: '我',
      at: 5,
    });
    await g.handle(
      'a.b',
      'contact.inbound',
      {
        channelId: 'wechat',
        peerId: 'grp-1',
        senderId: 'wx-1',
        chatType: 'group',
        chatTitle: '家',
        text: '在吗',
      },
      undefined
    );
    expect(contact.inbound).toHaveBeenLastCalledWith('a.b', 'a.b:wechat', {
      peerId: 'grp-1',
      senderId: 'wx-1',
      chatType: 'group',
      chatTitle: '家',
      text: '在吗',
    });
    for (const bad of [
      { senderId: '' },
      { senderId: 7 },
      { chatType: 'channel' },
      { chatTitle: 1 },
    ]) {
      await expect(
        g.handle(
          'a.b',
          'contact.inbound',
          { channelId: 'wechat', peerId: 'p', text: 'x', ...bad },
          undefined
        )
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    }
    await expect(
      g.handle('a.b', 'contact.inbound', { channelId: 'wechat', peerId: '', text: 'x' }, undefined)
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    for (let index = 0; index < 18; index += 1) {
      await g.handle(
        'a.b',
        'contact.inbound',
        { channelId: 'wechat', peerId: 'p', text: 'x' },
        undefined
      );
    }
    await expect(
      g.handle('a.b', 'contact.inbound', { channelId: 'wechat', peerId: 'p', text: 'x' }, undefined)
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await expect(
      g.handle('a.b', 'contact.setStatus', { channelId: 'wechat', status: 'ok' }, undefined)
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    await g.handle(
      'a.b',
      'contact.setStatus',
      { channelId: 'wechat', status: 'connected', peers: ['wx-1'] },
      undefined
    );
    expect(contact.setStatus).toHaveBeenCalledWith('a.b', 'a.b:wechat', {
      status: 'connected',
      peers: ['wx-1'],
    });
  });

  it('通配域名只放行子域：扫码后重定向的 base url 也能访问', async () => {
    const { g } = contactGate(['net.fetch', 'secretary.contact']);
    await g.handle('a.b', 'net.fetch', { url: 'https://sh.ilinkai.weixin.qq.com/x' }, undefined);
    await expect(
      g.handle('a.b', 'net.fetch', { url: 'https://weixin.qq.com.evil.com/x' }, undefined)
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(
      g.handle('a.b', 'net.fetch', { url: 'https://evilweixin.qq.com/x' }, undefined)
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
});
