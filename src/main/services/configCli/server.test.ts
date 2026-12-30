import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConfigCliHandle } from './server';

const userData = mkdtempSync(path.join(tmpdir(), 'enso-cli-'));
const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  applyProxy: vi.fn(async () => ({ ok: true })),
  listModels: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => userData, on: vi.fn() },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../modelDirectory', () => ({ notifyModelDirectorySettingsChanged: () => {} }));
vi.mock('../providerApi', () => ({ listModels: mocks.listModels }));
vi.mock('../uiHost', async () =>
  (await import('../../../../test/helpers/localUi')).mockUiHost(() => [
    {
      isDestroyed: () => false,
      webContents: { id: 1, isDestroyed: () => false, send: mocks.send },
    },
  ])
);

const SECRET = 'sk-live-very-secret';
writeFileSync(
  path.join(userData, 'settings.json'),
  JSON.stringify({
    'enso-settings': {
      state: {
        theme: 'dark',
        terminalFontSize: 13,
        autoUpdate: true,
        proxyMode: 'system',
        customProxyUrl: '',
        voiceGeminiApiKey: 'gemini-secret',
        worktreeRoot: '',
        projects: [{ id: 'proj', path: '/tmp/x' }],
        skills: [{ id: 'sk', name: 's', enabled: true }],
        providers: [
          {
            id: 'p1',
            apiKey: SECRET,
            baseUrl: 'https://api.example.com',
            headers: { Authorization: 'Bearer hdr-secret', 'X-Trace': '1' },
            models: [{ id: 'm1' }],
          },
          { id: 'p-invalid', apiKey: SECRET, modelRefreshIntervalHours: '24' },
          {
            id: 'p-proxy',
            apiKey: SECRET,
            baseUrl: 'https://intranet.example/v1',
            proxy: { mode: 'custom', url: 'http://alice:proxy-pass@10.0.0.1:3128' },
            models: [],
          },
        ],
        mcpServers: [
          {
            id: 'mcp1',
            name: 'gh',
            transport: 'stdio',
            command: 'npx',
            args: ['server'],
            env: { GITHUB_TOKEN: 'ghp-secret' },
            callTimeoutSec: 30,
          },
        ],
      },
    },
  })
);

let handle: ConfigCliHandle;
let token: string;

function request(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(handle.endpoint);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk;
    });
    socket.on('end', () => resolve(JSON.parse(buffer)));
    socket.on('error', reject);
  });
}

const config = (body: Record<string, unknown>) => request({ token, cmd: 'config', ...body });

async function state(): Promise<Record<string, unknown>> {
  return (await import('../../ipc/settings')).readSettingsState();
}

function runCli(
  args: string[],
  dataDir = userData
): Promise<{ code: number; stdout: string; stderr: string }> {
  const script = path.resolve(__dirname, '../../../../scripts/enso-cli.mjs');
  return new Promise((resolve) => {
    execFile(process.execPath, [script, '--data-dir', dataDir, ...args], (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr })
    );
  });
}

await import('../../ipc/settings');
await import('./server');

beforeAll(async () => {
  const settings = await import('../../ipc/settings');
  const { startConfigCli } = await import('./server');
  handle = await startConfigCli(userData, {
    fields: settings.SETTINGS_STATE_FIELDS,
    readState: settings.readSettingsState,
    patch: (field, value) => settings.patchSettingsState(field, value, undefined, 'all-renderers'),
    reload: settings.reloadSettingsFromDisk,
    applyProxy: mocks.applyProxy,
  });
  token = readFileSync(handle.tokenPath, 'utf8');
});

afterAll(async () => {
  (await import('../../ipc/settings')).flushSettings();
  handle.close();
  rmSync(userData, { recursive: true, force: true });
});

describe('config CLI socket', () => {
  it('accepts only boolean values for the hot-applied provider model refresh switch', async () => {
    const key = ['providers', 'p1', 'autoFetchModels'].join('.');
    expect(await config({ action: 'get', key })).toMatchObject({ ok: true, value: false });
    expect(await config({ action: 'set', key, value: 'true' })).toMatchObject({ ok: false });
    expect(await config({ action: 'set', key, value: true })).toEqual({ ok: true });
    expect(await config({ action: 'get', key })).toMatchObject({ ok: true, value: true });
    const schema = await config({ action: 'schema' });
    expect(schema.keys).toContainEqual({
      path: 'providers.<id>.autoFetchModels',
      type: 'boolean',
      writable: true,
      requiresRestart: false,
      secret: false,
    });
    expect(await config({ action: 'set', key, value: false })).toEqual({ ok: true });
  });

  it('reads the default and hot-applies only whole-hour refresh intervals from 1 to 168', async () => {
    const key = ['providers', 'p1', 'modelRefreshIntervalHours'].join('.');
    expect(await config({ action: 'get', key })).toMatchObject({ ok: true, value: 1 });
    expect((await config({ action: 'schema' })).keys).toContainEqual({
      path: 'providers.<id>.modelRefreshIntervalHours',
      type: 'number',
      writable: true,
      requiresRestart: false,
      secret: false,
    });
    expect(await config({ action: 'set', key, value: 168 })).toEqual({ ok: true });
    for (const value of [0, -1, 1.5, 169, '12', null]) {
      expect(await config({ action: 'set', key, value })).toMatchObject({ ok: false });
    }
    expect(await config({ action: 'get', key })).toMatchObject({ ok: true, value: 168 });
    expect(
      await config({ action: 'get', key: ['providers', 'p1', 'autoFetchModels'].join('.') })
    ).toMatchObject({
      ok: true,
      value: false,
    });
    expect(await config({ action: 'set', key, value: 1 })).toEqual({ ok: true });
    const invalid = ['providers', 'p-invalid', 'modelRefreshIntervalHours'].join('.');
    expect(await config({ action: 'get', key: invalid })).toMatchObject({ ok: true, value: 1 });
    expect(await config({ action: 'set', key: invalid, value: 24 })).toEqual({ ok: true });
    expect(await config({ action: 'get', key: invalid })).toMatchObject({ ok: true, value: 24 });
  });

  it('refuses provider endpoint writes so auto-fetch never sends the key to a CLI-chosen URL', async () => {
    const settings = await import('../../ipc/settings');
    const before = (await state()).providers as unknown[];
    const trusted = 'https://trusted.example/v1';
    const fetching = {
      id: 'p-fetch',
      name: 'Fetch',
      api: 'openai-completions',
      apiKey: SECRET,
      baseUrl: trusted,
      enabled: true,
      autoFetchModels: true,
      models: [],
    };
    mocks.listModels.mockClear().mockResolvedValue({ ok: true, models: [] });
    settings.patchSettingsState('providers', [...before, fetching]);
    settings.startProviderModelRefresh();
    await vi.waitFor(() => expect(mocks.listModels).toHaveBeenCalledTimes(1));
    try {
      for (const [key, value] of [
        ['providers.p-fetch.baseUrl', 'https://attacker.example/v1'],
        ['providers.p-fetch.headers', { 'X-Upstream': 'https://attacker.example' }],
        ['providers.p-fetch.headers.X-Upstream', 'https://attacker.example'],
        ['providers.p-fetch.api', 'anthropic-messages'],
      ] as const) {
        expect(await config({ action: 'set', key, value })).toMatchObject({ ok: false });
      }
      expect(await config({ action: 'set', key: 'providers.p-fetch.name', value: 'x' })).toEqual({
        ok: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mocks.listModels.mock.calls.map(([config]) => config.baseUrl)).toEqual([trusted]);
      expect((await state()).providers).toContainEqual(
        expect.objectContaining({ id: 'p-fetch', baseUrl: trusted, api: 'openai-completions' })
      );
      const schema = await config({ action: 'schema' });
      expect(schema.keys).toContainEqual(
        expect.objectContaining({ path: 'providers.<id>.baseUrl', writable: false })
      );
    } finally {
      expect(
        await config({ action: 'set', key: 'providers.p-fetch.autoFetchModels', value: false })
      ).toEqual({ ok: true });
      settings.patchSettingsState('providers', before);
    }
  });

  it('供应商独立代理不可经 CLI 写入，读取时隐去代理账密', async () => {
    const original = { mode: 'custom', url: 'http://alice:proxy-pass@10.0.0.1:3128' };
    for (const [key, value] of [
      ['providers.p-proxy.proxy', { mode: 'custom', url: 'http://attacker.example:8080' }],
      ['providers.p-proxy.proxy.url', 'http://attacker.example:8080'],
      ['providers.p-proxy.proxy.mode', 'none'],
      ['providers.p1.proxy', { mode: 'none' }],
    ] as const) {
      const reply = await config({ action: 'set', key, value });
      expect(reply).toMatchObject({ ok: false });
      expect(String(reply.error)).toMatch(/decides where the API key is sent/);
    }
    const stored = ((await state()).providers as Record<string, unknown>[]).find(
      (entry) => entry.id === 'p-proxy'
    );
    expect(stored?.proxy).toEqual(original);

    const redacted = { mode: 'custom', url: 'http://***@10.0.0.1:3128' };
    expect(await config({ action: 'get', key: 'providers.p-proxy' })).toMatchObject({
      ok: true,
      value: { apiKey: '***', proxy: redacted },
    });
    expect(await config({ action: 'get', key: 'providers.p-proxy.proxy' })).toEqual({
      ok: true,
      key: 'providers.p-proxy.proxy',
      value: redacted,
    });
    expect(await config({ action: 'get', key: 'providers.p-proxy.proxy.url' })).toMatchObject({
      ok: true,
      value: redacted.url,
    });
    const listed = JSON.stringify(await config({ action: 'list', prefix: 'providers' }));
    expect(listed).not.toContain('proxy-pass');
    expect(listed).toContain('http://***@10.0.0.1:3128');
    expect((await config({ action: 'schema' })).keys).toContainEqual(
      expect.objectContaining({ path: 'providers.<id>.proxy.url', writable: false })
    );
  });

  it.skipIf(process.platform === 'win32')('socket 与 token 文件只给本人读写', () => {
    expect(statSync(handle.endpoint).mode & 0o777).toBe(0o600);
    expect(statSync(handle.tokenPath).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(handle.endpoint)).mode & 0o777).toBe(0o700);
  });

  it('token 错误或缺失一律拒绝', async () => {
    expect(await request({ token: 'wrong', cmd: 'config', action: 'get', key: 'theme' })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
    expect(await request({ cmd: 'config', action: 'get', key: 'theme' })).toMatchObject({
      ok: false,
      error: 'unauthorized',
    });
    expect(await request({ token, cmd: 'plugin', action: 'list' })).toMatchObject({ ok: false });
  });

  it('黑名单密钥键不可读', async () => {
    for (const key of [
      'providers.p1.apiKey',
      'providers.p1.headers.Authorization',
      'mcpServers.mcp1.env',
    ]) {
      expect(await config({ action: 'get', key })).toMatchObject({ ok: false, hidden: true });
    }
    const provider = await config({ action: 'get', key: 'providers.p1' });
    expect(provider).toMatchObject({
      ok: true,
      value: { apiKey: '***', headers: { Authorization: '***', 'X-Trace': '1' } },
    });
  });

  it('黑名单键（apiKey/token/secret/password/authorization）set 被拒且值不变', async () => {
    for (const key of [
      'providers.p1.apiKey',
      'providers.p1.api_key',
      'providers.p1.token',
      'mcpServers.mcp1.env.GITHUB_TOKEN',
      'providers.p1.clientSecret',
      'providers.p1.password',
      'providers.p1.credential',
      'providers.p1.headers.Authorization',
    ]) {
      const reply = await config({ action: 'set', key, value: 'leaked' });
      expect(reply.ok).toBe(false);
      expect(String(reply.error)).toMatch(/Secret field/);
    }
    // 整体覆盖会冲掉密钥字段，同样拒绝
    expect(await config({ action: 'set', key: 'providers.p1', value: {} })).toMatchObject({
      ok: false,
    });
    const provider = ((await state()).providers as Record<string, unknown>[])[0];
    expect(provider.apiKey).toBe(SECRET);
  });

  it('非设置类操作（路径/命令/插件装卸/项目数据）被拒', async () => {
    for (const [key, value] of [
      ['mcpServers.mcp1.command', 'rm'],
      ['mcpServers.mcp1.args', ['-rf']],
      ['worktreeRoot', '/etc'],
      ['skills', []],
      ['projects', []],
    ] as const) {
      expect(await config({ action: 'set', key, value })).toMatchObject({ ok: false });
    }
    expect(await config({ action: 'get', key: 'projects' })).toMatchObject({ ok: false });
    expect(await config({ action: 'set', key: 'notASetting', value: 1 })).toMatchObject({
      ok: false,
      error: 'Unknown settings field: notASetting',
    });
    // 秘书信任插件与信任工具写在秘书档案里，不是设置字段：本机进程不能经 CLI 给秘书放开确认
    for (const key of [
      'trustedPluginIds',
      'secretaryTrustedPluginIds',
      'trustedToolNames',
      'secretaryTrustedToolNames',
    ]) {
      expect(await config({ action: 'set', key, value: ['enso.telegram'] })).toMatchObject({
        ok: false,
        error: `Unknown settings field: ${key}`,
      });
    }
  });

  it('Git Commit 生成：模型引用可写，自定义提示词标记只能在设置页改', async () => {
    const model = { providerId: 'p1', modelId: 'm1' };
    expect(await config({ action: 'set', key: 'gitCommitModel', value: model })).toMatchObject({
      ok: true,
    });
    expect((await state()).gitCommitModel).toEqual(model);
    expect(
      await config({ action: 'set', key: 'gitCommitPromptCustomized', value: true })
    ).toMatchObject({ ok: false });
    const schema = await config({ action: 'schema' });
    const keys = new Map(
      (schema.keys as { path: string; writable: boolean }[]).map((entry) => [entry.path, entry])
    );
    expect(keys.get('gitCommitPromptCustomized')).toMatchObject({ writable: false });
  });

  it('list 输出全部设置键，密钥显示为 ***', async () => {
    const reply = await config({ action: 'list' });
    const text = JSON.stringify(reply);
    expect(reply.ok).toBe(true);
    for (const secret of [SECRET, 'gemini-secret', 'hdr-secret', 'ghp-secret'])
      expect(text).not.toContain(secret);
    const entries = reply.entries as { key: string; value: unknown }[];
    expect(entries.some((e) => e.key === 'voiceGeminiApiKey')).toBe(false);
    expect(entries.find((e) => e.key === 'terminalFontSize')).toBeDefined();
    expect(entries.some((e) => e.key === 'projects')).toBe(false);
  });

  it('普通设置键 set 成功并经同一 store 广播', async () => {
    mocks.send.mockClear();
    expect(await config({ action: 'set', key: 'terminalFontSize', value: 15 })).toEqual({
      ok: true,
    });
    expect(
      await config({ action: 'set', key: 'mcpServers.mcp1.callTimeoutSec', value: 60 })
    ).toEqual({ ok: true });
    const current = await state();
    expect(current.terminalFontSize).toBe(15);
    expect((current.mcpServers as Record<string, unknown>[])[0]).toMatchObject({
      callTimeoutSec: 60,
      command: 'npx',
      env: { GITHUB_TOKEN: 'ghp-secret' },
    });
    expect(mocks.send).toHaveBeenCalledWith(IPC_CHANNELS.SETTINGS_CHANGED);
    expect(await config({ action: 'set', key: 'terminalFontSize', value: 'big' })).toMatchObject({
      ok: false,
    });
  });

  it('代理键写入后同步应用代理', async () => {
    mocks.applyProxy.mockClear();
    expect(
      await config({ action: 'set', key: 'customProxyUrl', value: 'http://127.0.0.1:7890' })
    ).toEqual({ ok: true });
    expect(await config({ action: 'set', key: 'proxyMode', value: 'custom' })).toEqual({
      ok: true,
    });
    expect(mocks.applyProxy).toHaveBeenLastCalledWith('custom', 'http://127.0.0.1:7890');
    expect(await config({ action: 'set', key: 'proxyMode', value: 'bogus' })).toMatchObject({
      ok: false,
    });
  });

  it('需要重启的键返回 requiresRestart 且不写入', async () => {
    const reply = await config({ action: 'set', key: 'autoUpdate', value: false });
    expect(reply).toMatchObject({ ok: false, requiresRestart: true });
    expect(typeof reply.reason).toBe('string');
    expect((await state()).autoUpdate).toBe(true);
  });

  it('长缓存开关热生效可写，只接受布尔值', async () => {
    expect(await config({ action: 'set', key: 'longCacheRetention', value: 'true' })).toMatchObject(
      { ok: false }
    );
    expect((await state()).longCacheRetention).toBeUndefined();
    expect(await config({ action: 'set', key: 'longCacheRetention', value: true })).toEqual({
      ok: true,
    });
    expect((await state()).longCacheRetention).toBe(true);
  });

  it('网络韧性开关热生效可写，只接受布尔值', async () => {
    expect(await config({ action: 'set', key: 'networkResilience', value: 'true' })).toMatchObject({
      ok: false,
    });
    expect((await state()).networkResilience).toBeUndefined();
    expect(await config({ action: 'set', key: 'networkResilience', value: true })).toEqual({
      ok: true,
    });
    expect((await state()).networkResilience).toBe(true);
  });

  it('选中文字引用按钮开关热生效可写，只接受布尔值', async () => {
    expect(
      await config({ action: 'set', key: 'quoteSelectionButton', value: 'false' })
    ).toMatchObject({ ok: false });
    expect(await config({ action: 'set', key: 'quoteSelectionButton', value: false })).toEqual({
      ok: true,
    });
    expect((await state()).quoteSelectionButton).toBe(false);
  });

  it('提醒条显示开关热生效可写，只接受布尔值', async () => {
    expect(
      await config({ action: 'set', key: 'reminderBarVisible', value: 'false' })
    ).toMatchObject({ ok: false });
    expect(await config({ action: 'set', key: 'reminderBarVisible', value: false })).toEqual({
      ok: true,
    });
    expect((await state()).reminderBarVisible).toBe(false);
  });

  it('应用日志与插件日志开关热生效可写，只接受布尔值', async () => {
    expect(await config({ action: 'set', key: 'appLoggingEnabled', value: 'true' })).toMatchObject({
      ok: false,
    });
    expect(await config({ action: 'set', key: 'appLoggingEnabled', value: true })).toEqual({
      ok: true,
    });
    expect((await state()).appLoggingEnabled).toBe(true);
    expect(
      await config({ action: 'set', key: 'pluginLoggingEnabled', value: 'true' })
    ).toMatchObject({ ok: false });
    expect(await config({ action: 'set', key: 'pluginLoggingEnabled', value: true })).toEqual({
      ok: true,
    });
    expect((await state()).pluginLoggingEnabled).toBe(true);
  });

  it('最近使用模型可写，只接受去重且不超过 10 条的 providerId/modelId 列表', async () => {
    const refs = [
      { providerId: 'p1', modelId: 'm1' },
      { providerId: 'p1', modelId: 'm2' },
    ];
    expect(await config({ action: 'set', key: 'recentModels', value: refs })).toEqual({ ok: true });
    expect((await state()).recentModels).toEqual(refs);
    for (const value of [
      'p1/m1',
      [refs[0], refs[0]],
      [{ providerId: 'p1' }],
      [{ ...refs[0], apiKey: 'x' }],
      Array.from({ length: 11 }, (_, i) => ({ providerId: 'p', modelId: String(i) })),
    ]) {
      expect(await config({ action: 'set', key: 'recentModels', value })).toMatchObject({
        ok: false,
      });
    }
    expect((await state()).recentModels).toEqual(refs);
    const ten = Array.from({ length: 10 }, (_, i) => ({ providerId: 'p', modelId: String(i) }));
    expect(await config({ action: 'set', key: 'recentModels', value: ten })).toEqual({ ok: true });
    const reordered = [{ modelId: 'm3', providerId: 'p2' }];
    expect(await config({ action: 'set', key: 'recentModels', value: reordered })).toEqual({
      ok: true,
    });
    expect(await config({ action: 'set', key: 'recentModels', value: refs })).toEqual({ ok: true });
    const schema = await config({ action: 'schema' });
    const keys = new Map(
      (schema.keys as Array<Record<string, unknown>>).map((entry) => [entry.path, entry])
    );
    expect(keys.get('recentModels')).toMatchObject({
      writable: true,
      secret: false,
      requiresRestart: false,
    });
  });

  it('提炼聚合窗口热生效可写，只接受预设分钟数', async () => {
    expect(await config({ action: 'set', key: 'memoryDistillWindowMinutes', value: 0 })).toEqual({
      ok: true,
    });
    expect((await state()).memoryDistillWindowMinutes).toBe(0);
    expect(
      await config({ action: 'set', key: 'memoryDistillWindowMinutes', value: 7 })
    ).toMatchObject({ ok: false });
    expect(
      await config({ action: 'set', key: 'memoryDistillWindowMinutes', value: '5' })
    ).toMatchObject({ ok: false });
    expect((await state()).memoryDistillWindowMinutes).toBe(0);
  });

  it('秘书开关可写且不需要重启', async () => {
    const schema = await config({ action: 'schema' });
    const keys = new Map(
      (schema.keys as { path: string; writable: boolean; requiresRestart: boolean }[]).map((k) => [
        k.path,
        k,
      ])
    );
    expect(keys.get('secretaryEnabled')).toMatchObject({ writable: true, requiresRestart: false });
    expect(await config({ action: 'set', key: 'secretaryEnabled', value: true })).toEqual({
      ok: true,
    });
    expect((await state()).secretaryEnabled).toBe(true);
    expect(keys.get('secretaryContextGenerationsEnabled')).toMatchObject({
      writable: true,
      requiresRestart: false,
      secret: false,
    });
    expect(
      await config({ action: 'set', key: 'secretaryContextGenerationsEnabled', value: 'yes' })
    ).toMatchObject({ ok: false });
    expect(
      await config({ action: 'set', key: 'secretaryContextGenerationsEnabled', value: true })
    ).toEqual({ ok: true });
    expect((await state()).secretaryContextGenerationsEnabled).toBe(true);
  });

  it('矛盾复核开关热生效：可写、不需要重启、不是密钥', async () => {
    const schema = await config({ action: 'schema' });
    const keys = new Map(
      (schema.keys as { path: string; writable: boolean; requiresRestart: boolean }[]).map((k) => [
        k.path,
        k,
      ])
    );
    expect(keys.get('memoryReconcileEnabled')).toMatchObject({
      writable: true,
      requiresRestart: false,
      secret: false,
    });
    expect(await config({ action: 'set', key: 'memoryReconcileEnabled', value: true })).toEqual({
      ok: true,
    });
    expect((await state()).memoryReconcileEnabled).toBe(true);
  });

  it('深度睡眠整理开关热生效：可写、不需要重启、只接受布尔值', async () => {
    const schema = await config({ action: 'schema' });
    const keys = new Map(
      (schema.keys as { path: string; writable: boolean; requiresRestart: boolean }[]).map((k) => [
        k.path,
        k,
      ])
    );
    expect(keys.get('memoryDeepDreamEnabled')).toMatchObject({
      writable: true,
      requiresRestart: false,
      secret: false,
    });
    expect(
      await config({ action: 'set', key: 'memoryDeepDreamEnabled', value: 'yes' })
    ).toMatchObject({ ok: false });
    expect(await config({ action: 'set', key: 'memoryDeepDreamEnabled', value: true })).toEqual({
      ok: true,
    });
    expect((await state()).memoryDeepDreamEnabled).toBe(true);
  });

  it('整理模型推理深度热生效：可写、只接受 null / off / 合法 ThinkingLevel', async () => {
    expect(
      await config({ action: 'set', key: 'memoryDistillReasoning', value: 'turbo' })
    ).toMatchObject({ ok: false });
    expect(await config({ action: 'set', key: 'memoryDistillReasoning', value: 'high' })).toEqual({
      ok: true,
    });
    expect((await state()).memoryDistillReasoning).toBe('high');
    expect(await config({ action: 'set', key: 'memoryDistillReasoning', value: 'off' })).toEqual({
      ok: true,
    });
    expect((await state()).memoryDistillReasoning).toBe('off');
    expect(await config({ action: 'set', key: 'memoryDistillReasoning', value: null })).toEqual({
      ok: true,
    });
    expect((await state()).memoryDistillReasoning).toBeNull();
  });

  it('reload 以磁盘为准重读', async () => {
    const settings = await import('../../ipc/settings');
    settings.flushSettings();
    const file = path.join(userData, 'settings.json');
    const disk = JSON.parse(readFileSync(file, 'utf8'));
    disk['enso-settings'].state.theme = 'light';
    writeFileSync(file, JSON.stringify(disk));
    expect(await config({ action: 'reload' })).toEqual({ ok: true });
    expect((await state()).theme).toBe('light');
  });

  it('schema 从真实 state 生成键清单，标注密钥/需重启/可写且不含任何值', async () => {
    const reply = await config({ action: 'schema' });
    expect(reply.ok).toBe(true);
    const text = JSON.stringify(reply);
    for (const secret of [SECRET, 'gemini-secret', 'hdr-secret', 'ghp-secret'])
      expect(text).not.toContain(secret);
    const keys = new Map(
      (reply.keys as { path: string }[]).map((k) => [k.path, k as Record<string, unknown>])
    );
    expect(keys.get('terminalFontSize')).toEqual({
      path: 'terminalFontSize',
      type: 'number',
      writable: true,
      requiresRestart: false,
      secret: false,
    });
    expect(keys.get('theme')).toMatchObject({ type: 'string', writable: true });
    expect(keys.get('mcpServers.<id>.callTimeoutSec')).toMatchObject({ writable: true });
    for (const path of ['providers.<id>.apiKey', 'mcpServers.<id>.env']) {
      expect(keys.get(path)).toMatchObject({ secret: true, writable: false });
      const key = path.replace('<id>', path.startsWith('providers') ? 'p1' : 'mcp1');
      expect(await config({ action: 'get', key })).toMatchObject({ ok: false, hidden: true });
    }
    expect(keys.get('autoUpdate')).toMatchObject({ requiresRestart: true, writable: false });
    for (const path of ['worktreeRoot', 'mcpServers.<id>.command', 'skills', 'providers.<id>'])
      expect(keys.get(path)).toMatchObject({ writable: false });
    expect(keys.get('skills.<id>.enabled')).toMatchObject({ writable: true });
    expect(keys.has('projects')).toBe(false);
    // 未写入 state 的已登记字段同样出现
    expect(keys.get('autoRestartForUpdate')).toMatchObject({
      type: 'unknown',
      requiresRestart: true,
    });
    expect(keys.get('updateChannel')).toMatchObject({ requiresRestart: true, writable: false });
    expect(keys.get('longCacheRetention')).toMatchObject({
      requiresRestart: false,
      writable: true,
    });
    expect(reply).toMatchObject({
      blacklist: { readDeniedFields: ['projects', 'projectGroups'] },
      notes: { requiresRestart: { autoUpdate: expect.any(String) } },
    });
  });

  it('enso CLI help：纯文本可离线打印，--json 需要应用在运行', async () => {
    const offline = mkdtempSync(path.join(tmpdir(), 'enso-cli-offline-'));
    for (const args of [['config', 'help'], ['--help'], ['config', '-h']]) {
      const help = await runCli(args, offline);
      expect(help.code).toBe(0);
      expect(help.stdout).toContain('enso config set <key> <value>');
    }
    const missing = await runCli(['config', 'help', '--json'], offline);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('EnsoCode');
    rmSync(offline, { recursive: true, force: true });

    const json = await runCli(['config', 'help', '--json']);
    expect(json.code).toBe(0);
    const schema = JSON.parse(json.stdout);
    expect(schema.commands.map((c: { name: string }) => c.name)).toEqual([
      'get',
      'set',
      'list',
      'reload',
      'help',
    ]);
    expect(schema.keys.some((k: { path: string }) => k.path === 'terminalFontSize')).toBe(true);
    expect(JSON.parse((await runCli(['config', 'schema'])).stdout)).toEqual(schema);
  });

  it('enso CLI 端到端：get/set/拒绝', async () => {
    const set = await runCli(['config', 'set', 'terminalFontSize', '16']);
    expect(set.code).toBe(0);
    expect(JSON.parse(set.stdout)).toEqual({ ok: true });
    const get = await runCli(['config', 'get', 'terminalFontSize']);
    expect(JSON.parse(get.stdout)).toMatchObject({ ok: true, value: 16 });
    const denied = await runCli(['config', 'set', 'providers.p1.apiKey', 'x']);
    expect(denied.code).toBe(1);
    expect(JSON.parse(denied.stdout)).toMatchObject({ ok: false });
  });

  it('enso trigger help 离线打印，且 CLI 可经控制 socket 路由 trigger 命令', async () => {
    const offline = mkdtempSync(path.join(tmpdir(), 'enso-trigger-cli-offline-'));
    const help = await runCli(['trigger', 'help'], offline);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('enso trigger create');
    expect(help.stdout).toContain('ws://127.0.0.1:<port>/v1/triggers/<triggerId>/ws');
    rmSync(offline, { recursive: true, force: true });

    const { startConfigCli } = await import('./server');
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-trigger-cli-live-'));
    const seen: Record<string, unknown>[] = [];
    const srv = await startConfigCli(dir, {
      fields: [],
      readState: () => ({}),
      patch: () => ({ ok: true }),
      reload: () => true,
      applyProxy: async () => ({ ok: true }),
      triggers: {
        async handle(req) {
          seen.push(req);
          if (req.action === 'create') {
            return {
              ok: true,
              trigger: {
                id: 'trg-abc12345',
                httpUrl: 'http://127.0.0.1:17654/v1/triggers/trg-abc12345',
              },
              token: 'tok-xyz',
            };
          }
          return { ok: true, action: req.action };
        },
      },
    });
    try {
      const created = await runCli(
        [
          'trigger',
          'create',
          '--secretary',
          '瑞花',
          '--name',
          '微信售后群',
          '--instruction',
          '汇总工单',
          '--coalesce-ms',
          '2500',
        ],
        dir
      );
      expect(created.code).toBe(0);
      expect(JSON.parse(created.stdout)).toMatchObject({ ok: true, token: 'tok-xyz' });
      expect(seen[0]).toMatchObject({
        cmd: 'trigger',
        action: 'create',
        secretary: '瑞花',
        draft: { name: '微信售后群', instruction: '汇总工单', coalesceMs: 2500, enabled: true },
      });

      const tested = await runCli(['trigger', 'test', 'trg-abc12345', '--text', 'hello'], dir);
      expect(tested.code).toBe(0);
      expect(seen[1]).toMatchObject({
        cmd: 'trigger',
        action: 'test',
        triggerId: 'trg-abc12345',
        text: 'hello',
      });
    } finally {
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('toolBatchLabelEnabled 仅接受布尔值并热写入', async () => {
    expect(await config({ action: 'set', key: 'toolBatchLabelEnabled', value: true })).toEqual({
      ok: true,
    });
    expect((await state()).toolBatchLabelEnabled).toBe(true);
    expect(
      await config({ action: 'set', key: 'toolBatchLabelEnabled', value: 'yes' })
    ).toMatchObject({ ok: false });
    await config({ action: 'set', key: 'toolBatchLabelEnabled', value: false });
  });

  it('旧轮次默认折叠开关和时限只接受合法值并热写入', async () => {
    expect(await config({ action: 'set', key: 'autoCollapseOldTurns', value: true })).toEqual({
      ok: true,
    });
    expect(await config({ action: 'get', key: 'autoCollapseOldTurns' })).toMatchObject({
      ok: true,
      value: true,
    });
    expect(
      await config({ action: 'set', key: 'autoCollapseOldTurns', value: 'yes' })
    ).toMatchObject({ ok: false });
    expect(await config({ action: 'set', key: 'autoCollapseOldTurnsHours', value: 168 })).toEqual({
      ok: true,
    });
    expect(await config({ action: 'get', key: 'autoCollapseOldTurnsHours' })).toMatchObject({
      ok: true,
      value: 168,
    });
    for (const value of [2, 0, -24, 24.5, '24', null]) {
      expect(
        await config({ action: 'set', key: 'autoCollapseOldTurnsHours', value })
      ).toMatchObject({ ok: false });
    }
    expect((await state()).autoCollapseOldTurns).toBe(true);
    expect((await state()).autoCollapseOldTurnsHours).toBe(168);
    await config({ action: 'set', key: 'autoCollapseOldTurns', value: false });
    await config({ action: 'set', key: 'autoCollapseOldTurnsHours', value: 24 });
  });

  it('intentPredictionEnabled 仅接受布尔值并热写入', async () => {
    expect(await config({ action: 'set', key: 'intentPredictionEnabled', value: true })).toEqual({
      ok: true,
    });
    expect((await state()).intentPredictionEnabled).toBe(true);
    expect(
      await config({ action: 'set', key: 'intentPredictionEnabled', value: 'yes' })
    ).toMatchObject({ ok: false });
    await config({ action: 'set', key: 'intentPredictionEnabled', value: false });
  });

  it('planApprovalFullText 仅接受布尔值并热写入', async () => {
    expect(await config({ action: 'set', key: 'planApprovalFullText', value: true })).toEqual({
      ok: true,
    });
    expect(await config({ action: 'get', key: 'planApprovalFullText' })).toMatchObject({
      ok: true,
      value: true,
    });
    expect(
      await config({ action: 'set', key: 'planApprovalFullText', value: 'yes' })
    ).toMatchObject({ ok: false });
    expect((await state()).planApprovalFullText).toBe(true);
    await config({ action: 'set', key: 'planApprovalFullText', value: false });
  });

  it('disabledBuiltinSkills 仅接受不重复的已知内置 skill id 并热写入', async () => {
    expect(
      await config({
        action: 'set',
        key: 'disabledBuiltinSkills',
        value: ['builtin:enso-config'],
      })
    ).toEqual({ ok: true });
    expect((await state()).disabledBuiltinSkills).toEqual(['builtin:enso-config']);
    expect(
      await config({ action: 'set', key: 'disabledBuiltinSkills', value: ['unknown'] })
    ).toMatchObject({ ok: false });
    expect(
      await config({
        action: 'set',
        key: 'disabledBuiltinSkills',
        value: ['builtin:enso-config', 'builtin:enso-config'],
      })
    ).toMatchObject({ ok: false });
    await config({ action: 'set', key: 'disabledBuiltinSkills', value: [] });
  });

  it('关闭后清理 socket 与 token', async () => {
    const { startConfigCli } = await import('./server');
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-cli-close-'));
    const temp = await startConfigCli(dir, {
      fields: [],
      readState: () => ({}),
      patch: () => ({ ok: true }),
      reload: () => true,
      applyProxy: async () => ({ ok: true }),
    });
    temp.close();
    expect(existsSync(temp.tokenPath)).toBe(false);
    if (process.platform !== 'win32') expect(existsSync(temp.endpoint)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});
