import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { providerKeyFor } from '@shared/providers/providerKey';
import type { McpServerEntry, ModelProvider } from '@shared/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { botToAgentType } from './bots/botAgentType';
import { createModelProbe } from './bots/modelProbe';
import { McpToolCatalogStore } from './mcpToolCatalog';
import { pickSubagentModelRefs } from './subagentModels';

vi.mock('../../agent/index?modulePath', () => ({ default: '/tmp/agent.js' }));
const settingsMock = vi.hoisted(() => ({
  value: undefined as Record<string, unknown> | undefined,
}));
vi.mock('../ipc/settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ipc/settings')>()),
  readSettings: () => settingsMock.value,
}));
const directoryMock = vi.hoisted(() => ({
  snapshot: {
    revision: 0,
    generatedAt: 0,
    providers: [] as Array<{
      key: string;
      kind: 'oauth' | 'custom';
      label: string;
      models: Array<{ id: string; label?: string }>;
    }>,
  },
}));
vi.mock('./modelDirectory', () => ({
  getModelDirectorySnapshot: () => directoryMock.snapshot,
  onModelDirectoryChanged: () => () => {},
}));

import {
  accountProxiesForWorker,
  accountProxyFromSettings,
  agentTypeRegistrySnapshot,
  asModelRef,
  configuredAgentTypes,
  customProvidersForWorker,
  expectedAgentTypeToolIds,
  readSettingsState,
  rememberParentToolProfile,
  resolveAgentTypeSpawnConfig,
  resolveApprovalReviewer,
  resolveModelSelection,
  resolvePresetSystemPrompt,
  resolveShellLimitsSetting,
  resolveSubagentModelSelection,
  resolveWebSearchConfig,
  setMemberAgentTypeSource,
  toSessionMcpConfig,
} from './agentHost';
import { setNativeAgentTypeSource } from './pluginRuntime';

describe('resolveWebSearchConfig', () => {
  const custom: ModelProvider = {
    id: 'p',
    name: 'P',
    api: 'anthropic-messages',
    baseUrl: 'https://gateway.example',
    apiKey: 'secret',
    enabled: true,
    models: [{ id: 'm' }],
  };
  it.each([
    { ...custom, enabled: false },
    { ...custom, models: [] },
    { ...custom, models: [{ id: 'm', enabled: false }] },
    { ...custom, apiKey: undefined },
  ])('does not resolve disabled, removed or malformed providers/models', (provider) => {
    settingsMock.value = {
      'enso-settings': {
        state: {
          providers: [provider],
          webSearchChain: [{ providerId: 'p', modelId: 'm' }],
        },
      },
    };
    expect(resolveWebSearchConfig()).toEqual({ chain: [], configured: true });
  });
  it('distinguishes no configuration from an unavailable configured chain', () => {
    settingsMock.value = {
      'enso-settings': { state: { providers: [custom], webSearchChain: [] } },
    };
    expect(resolveWebSearchConfig()).toEqual({ chain: [], configured: false });
    settingsMock.value = {
      'enso-settings': {
        state: { providers: [], webSearchChain: [{ providerId: 'gone', modelId: 'm' }] },
      },
    };
    expect(resolveWebSearchConfig()).toEqual({ chain: [], configured: true });
  });
  it('自定义 provider 使用 worker 注册指纹，OAuth 保留精确账号身份', () => {
    const provider: ModelProvider = {
      id: 'custom-uuid',
      name: 'Gateway',
      api: 'openai-responses',
      baseUrl: 'https://gateway.example/v1',
      apiKey: 'custom-secret',
      enabled: true,
      models: [{ id: 'gpt-shared' }],
    };
    settingsMock.value = {
      'enso-settings': {
        state: {
          providers: [
            provider,
            {
              ...provider,
              id: 'oauth-uuid',
              oauthAccountKey: 'anthropic#2',
              models: [{ id: 'claude-shared' }],
            },
          ],
          webSearchChain: [
            { providerId: provider.id, modelId: 'gpt-shared' },
            { providerId: 'oauth-uuid', modelId: 'claude-shared' },
          ],
        },
      },
    };
    const host = createHash('sha256')
      .update(`${provider.api}\0${provider.baseUrl}`)
      .digest('hex')
      .slice(0, 12);
    const key = createHash('sha256').update(provider.apiKey).digest('hex').slice(0, 8);
    expect(resolveWebSearchConfig().chain).toEqual([
      { providerId: `enso-${host}-${key}`, modelId: 'gpt-shared' },
      { providerId: 'anthropic#2', modelId: 'claude-shared' },
    ]);
  });

  it('带独立代理的 API Key 供应商：spawn 配置与 worker 注册身份都带上代理', () => {
    const provider: ModelProvider = {
      id: 'direct-uuid',
      name: 'Intranet',
      api: 'openai-completions',
      baseUrl: 'http://10.0.0.2/v1',
      apiKey: 'intranet-secret',
      enabled: true,
      models: [{ id: 'local-model' }],
      proxy: { mode: 'none' },
    };
    settingsMock.value = {
      'enso-settings': {
        state: {
          providers: [provider],
          webSearchChain: [{ providerId: provider.id, modelId: 'local-model' }],
        },
      },
    };
    const selected = resolveModelSelection(provider.id, 'local-model', new Set());
    expect(selected.ok && selected.selection.config.proxy).toEqual({ mode: 'none' });
    expect(resolveWebSearchConfig().chain[0]?.providerId).toBe(providerKeyFor(provider));
    expect(providerKeyFor(provider)).not.toBe(providerKeyFor({ ...provider, proxy: undefined }));

    settingsMock.value = {
      'enso-settings': {
        state: { providers: [{ ...provider, proxy: { mode: 'custom', url: 'bad' } }] },
      },
    };
    const degraded = resolveModelSelection(provider.id, 'local-model', new Set());
    // 坏代理整单拒绝，不能静默退回全局代理
    expect(degraded.ok).toBe(false);
    expect(customProvidersForWorker()).toEqual([]);
  });
});

describe('订阅条目的独立代理', () => {
  const keys = new Set(['qoder-cn']);
  const oauthProvider = (proxy?: unknown): ModelProvider => ({
    id: 'qoder-cn-entry',
    name: 'Qoder-CN',
    // 订阅条目的 api 字段不参与路由（runtime 用 oauthAccountKey），取目录缺省值
    api: 'openai-completions',
    baseUrl: 'https://gateway.qoder.com.cn',
    apiKey: '',
    enabled: true,
    oauthAccountKey: 'qoder-cn',
    models: [],
    ...(proxy === undefined ? {} : { proxy: proxy as ModelProvider['proxy'] }),
  });

  beforeEach(() => {
    directoryMock.snapshot = {
      revision: 1,
      generatedAt: 1,
      providers: [
        { key: 'qoder-cn', kind: 'oauth', label: 'Qoder-CN', models: [{ id: 'qwen3-max' }] },
      ],
    };
  });

  afterEach(() => {
    directoryMock.snapshot = { revision: 0, generatedAt: 0, providers: [] };
  });

  it('spawn 配置与 worker 推送都带上订阅条目的代理', () => {
    settingsMock.value = {
      'enso-settings': { version: 99, state: { providers: [oauthProvider({ mode: 'none' })] } },
    };
    const selected = resolveModelSelection('qoder-cn-entry', 'qwen3-max', keys);
    expect(selected.ok).toBe(true);
    if (selected.ok) {
      expect(selected.selection.config).toMatchObject({
        oauthAccountKey: 'qoder-cn',
        proxy: { mode: 'none' },
      });
    }
    expect(accountProxiesForWorker()).toEqual({ 'qoder-cn': { mode: 'none' } });
  });

  it('跟随全局不推送代理表；坏代理整单拒绝且不推送', () => {
    settingsMock.value = {
      'enso-settings': { version: 99, state: { providers: [oauthProvider()] } },
    };
    expect(accountProxiesForWorker()).toEqual({});
    expect(resolveModelSelection('qoder-cn-entry', 'qwen3-max', keys)).toMatchObject({
      ok: true,
    });

    settingsMock.value = {
      'enso-settings': {
        version: 99,
        state: { providers: [oauthProvider({ mode: 'custom', url: 'socks5://h:1' })] },
      },
    };
    expect(resolveModelSelection('qoder-cn-entry', 'qwen3-max', keys)).toEqual({
      ok: false,
      error: 'Model provider proxy configuration is invalid.',
    });
    expect(accountProxiesForWorker()).toEqual({});
  });

  it('Main 侧按账号现查设置：只有带合法代理的单账号订阅条目生效', () => {
    const withProviders = (providers: unknown[]) => {
      settingsMock.value = { 'enso-settings': { version: 99, state: { providers } } };
    };
    const custom = { mode: 'custom', url: 'http://127.0.0.1:7890' };

    withProviders([oauthProvider(custom)]);
    expect(accountProxyFromSettings('qoder-cn')).toEqual(custom);
    expect(accountProxyFromSettings('qoder-cn#2')).toBeUndefined();

    // 改成直连后立刻按新设置生效
    withProviders([oauthProvider({ mode: 'none' })]);
    expect(accountProxyFromSettings('qoder-cn')).toEqual({ mode: 'none' });

    // 旧配置（没有代理字段）跟随全局
    withProviders([oauthProvider()]);
    expect(accountProxyFromSettings('qoder-cn')).toBeUndefined();

    // 坏代理不降级成别的出口
    withProviders([oauthProvider({ mode: 'custom', url: 'socks5://h:1' })]);
    expect(accountProxyFromSettings('qoder-cn')).toBeUndefined();

    // 顺序池条目走自己的账号路由
    withProviders([{ ...oauthProvider(custom), oauthAccountPool: { accountKeys: ['qoder-cn'] } }]);
    expect(accountProxyFromSettings('qoder-cn')).toBeUndefined();

    // API Key 条目即使 id 与账号 key 同名也不参与
    const { oauthAccountKey: _key, ...apiKeyEntry } = oauthProvider(custom);
    withProviders([{ ...apiKeyEntry, id: 'qoder-cn', apiKey: 'sk-test' }]);
    expect(accountProxyFromSettings('qoder-cn')).toBeUndefined();
  });
});

describe('agentHost session MCP config', () => {
  it('deferred 带 loadMode 与缓存工具名，direct 与缺省保持原样', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-session-mcp-'));
    const catalog = new McpToolCatalogStore(path.join(dir, 'catalog.json'));
    const entry = (loadMode?: McpServerEntry['loadMode']): McpServerEntry => ({
      id: 's1',
      name: 'search',
      transport: 'stdio',
      command: 'search-mcp',
      source: 'manual',
      enabled: true,
      ...(loadMode ? { loadMode } : {}),
    });
    expect(toSessionMcpConfig(entry('deferred'), catalog)).toEqual({
      id: 's1',
      name: 'search',
      transport: 'stdio',
      command: 'search-mcp',
      loadMode: 'deferred',
    });
    catalog.record(entry(), ['find']);
    expect(toSessionMcpConfig(entry('deferred'), catalog)).toMatchObject({ toolNames: ['find'] });
    for (const config of [
      toSessionMcpConfig(entry('direct'), catalog),
      toSessionMcpConfig(entry(), catalog),
    ]) {
      expect(config).not.toHaveProperty('loadMode');
      expect(config).not.toHaveProperty('toolNames');
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('description 去空白后下发，空白不下发', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-session-mcp-'));
    const catalog = new McpToolCatalogStore(path.join(dir, 'catalog.json'));
    const entry = (description?: string): McpServerEntry => ({
      id: 's1',
      name: 'search',
      transport: 'stdio',
      command: 'search-mcp',
      source: 'manual',
      enabled: true,
      ...(description !== undefined ? { description } : {}),
    });
    expect(toSessionMcpConfig(entry('  Team wiki  '), catalog)).toMatchObject({
      description: 'Team wiki',
    });
    expect(toSessionMcpConfig(entry('   '), catalog)).not.toHaveProperty('description');
    rmSync(dir, { recursive: true, force: true });
  });

  it('http/sse 下发自定义请求头，丢弃非字符串值；stdio 不下发（#177）', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-session-mcp-'));
    const catalog = new McpToolCatalogStore(path.join(dir, 'catalog.json'));
    const remote = {
      id: 'r1',
      name: 'fofa',
      transport: 'http',
      url: 'https://example.test/mcp',
      headers: { Authorization: 'Bearer t', 'X-Bad': 1, '': 'x' },
      source: 'manual',
      enabled: true,
    } as unknown as McpServerEntry;
    expect(toSessionMcpConfig(remote, catalog)).toMatchObject({
      headers: { Authorization: 'Bearer t' },
    });
    expect(toSessionMcpConfig({ ...remote, transport: 'sse' }, catalog)).toMatchObject({
      headers: { Authorization: 'Bearer t' },
    });
    expect(toSessionMcpConfig({ ...remote, headers: {} }, catalog)).not.toHaveProperty('headers');
    expect(
      toSessionMcpConfig({ ...remote, transport: 'stdio', command: 'x', url: undefined }, catalog)
    ).not.toHaveProperty('headers');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('agentHost agent type tool filtering', () => {
  it('all 按编辑模式只期望一套写工具，readonly 不开放写工具', () => {
    expect(
      expectedAgentTypeToolIds('all', { editMode: 'apply_patch', isolatedSandbox: false })
    ).toEqual([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
      'apply_patch',
      'task_output',
      'task_stop',
      'task_settle',
      'remind_me',
      'reminder_list',
      'reminder_cancel',
      'message_main_agent',
      'message_coworker',
    ]);
    expect(
      expectedAgentTypeToolIds('all', { editMode: 'replace', isolatedSandbox: false })
    ).toEqual([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
      'edit',
      'write',
      'task_output',
      'task_stop',
      'task_settle',
      'remind_me',
      'reminder_list',
      'reminder_cancel',
      'message_main_agent',
      'message_coworker',
    ]);
    expect(expectedAgentTypeToolIds('readonly', { isolatedSandbox: false })).not.toContain(
      'apply_patch'
    );
  });

  it('proof 使用父会话 spawn 时的工具档，而不是后来的全局设置', () => {
    rememberParentToolProfile('parent-snapshot', {
      editMode: 'replace',
      isolatedSandbox: false,
      exploreFold: false,
    });
    expect(expectedAgentTypeToolIds('all', { parentSessionId: 'parent-snapshot' })).toEqual([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
      'edit',
      'write',
      'task_output',
      'task_stop',
      'task_settle',
      'remind_me',
      'reminder_list',
      'reminder_cancel',
      'message_main_agent',
      'message_coworker',
    ]);
    expect(
      expectedAgentTypeToolIds('readonly', { parentSessionId: 'parent-snapshot' })
    ).not.toContain('bash');
  });
});

describe('agentHost preset system prompt authority', () => {
  it('无引用沿用默认，引用正文读取失败时明确拒绝 spawn 所需配置', () => {
    expect(resolvePresetSystemPrompt()).toEqual({ ok: true });
    expect(
      resolvePresetSystemPrompt({ systemPromptId: '11111111-1111-4111-8111-111111111111' })
    ).toEqual({ ok: false });
  });
});

describe('readSettingsState', () => {
  it('settings.json 的 shell 段经 resolveShellLimits 解析，坏值逐项回落默认', () => {
    settingsMock.value = {
      'enso-settings': { version: 14, state: { shell: { taskWaitMaxMs: 5000, maxTasks: 'x' } } },
    };
    expect(resolveShellLimitsSetting()).toMatchObject({ taskWaitMaxMs: 5000, maxTasks: 20 });
    settingsMock.value = { 'enso-settings': { version: 14, state: { shell: 'broken' } } };
    expect(resolveShellLimitsSetting()).toMatchObject({ taskWaitMaxMs: 30_000, maxTasks: 20 });
    settingsMock.value = undefined;
    expect(resolveShellLimitsSetting().taskWaitMaxMs).toBe(30_000);
  });

  it('磁盘仍是迁移前版本时 computer 按默认关闭读出', () => {
    settingsMock.value = {
      'enso-settings': {
        version: 13,
        state: {
          disabledBuiltinTools: ['memory'],
          projects: [{ id: 'p', disabledBuiltinTools: [] }],
        },
      },
    };
    expect(readSettingsState()).toEqual({
      disabledBuiltinTools: ['memory', 'computer'],
      projects: [{ id: 'p', disabledBuiltinTools: ['computer'] }],
    });
    settingsMock.value = { 'enso-settings': { version: 14, state: { disabledBuiltinTools: [] } } };
    expect(readSettingsState()).toEqual({ disabledBuiltinTools: [] });
  });
});

describe('resolveModelSelection 虚拟模型', () => {
  it('TypeSafe cannot be chat, delegated, probed or a virtual fast/fallback member', async () => {
    const ts: ModelProvider = {
      id: 'ts',
      name: 'TypeSafe',
      api: 'openai-completions',
      baseUrl: 'https://api.typesafe.ai/v1/',
      apiKey: 'fixture',
      enabled: true,
      models: [{ id: 'jev-latest' }],
    };
    const chat: ModelProvider = {
      ...ts,
      id: 'chat',
      name: 'Chat',
      baseUrl: 'https://api.example.com/v1',
      models: [{ id: 'chat-model' }],
    };
    const tsRef = { providerId: 'ts', modelId: 'jev-latest' };
    const chatRef = { providerId: 'chat', modelId: 'chat-model' };
    const state = {
      providers: [ts, chat],
      defaultModel: tsRef,
      virtualModels: [
        {
          id: 'auto',
          name: 'Auto',
          enabled: true,
          primary: chatRef,
          fast: tsRef,
          fallbacks: [tsRef],
        },
      ],
    };
    settingsMock.value = { 'enso-settings': { version: 99, state } };
    expect(resolveModelSelection('ts', 'jev-latest', new Set())).toEqual({
      ok: false,
      error: 'Model is unavailable: classifier-only',
    });
    expect(
      pickSubagentModelRefs(
        [
          { ...tsRef, id: 'ts-entry', description: '' },
          { ...chatRef, id: 'chat-entry', description: '' },
        ],
        [ts, chat],
        []
      ).map((entry) => entry.modelId)
    ).toEqual(['chat-model']);
    const resolved = resolveModelSelection('enso-virtual', 'auto', new Set(), {
      allowVirtual: true,
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error('expected virtual config');
    expect(resolved.selection.config.virtual).toMatchObject({
      primary: { modelId: 'chat-model' },
      fallbacks: [],
    });
    expect(resolved.selection.config.virtual?.fast).toBeUndefined();
    const complete = vi.fn(async () => 'OK');
    const probe = createModelProbe({
      settings: () => state,
      credentials: async () => new Set(),
      isWorkerReady: () => true,
      complete,
      resolve: (ref, keys) => {
        const result = resolveModelSelection(ref.providerId, ref.modelId, keys, {
          allowVirtual: true,
        });
        return result.ok ? { ok: true, config: result.selection.config } : result;
      },
    });
    expect(await probe(tsRef)).toMatchObject({ ok: false });
    expect(complete).not.toHaveBeenCalled();
    state.defaultModel = chatRef;
    expect(await probe(tsRef)).toMatchObject({ ok: true, fallback: { model: chatRef } });
    expect(complete.mock.calls).toHaveLength(1);
  });
  const provider = (id: string, models: string[], extra: Record<string, unknown> = {}) => ({
    id,
    name: id,
    api: 'anthropic-messages',
    apiKey: `key-${id}`,
    baseUrl: `https://${id}.test`,
    enabled: true,
    models: models.map((model) => ({ id: model })),
    ...extra,
  });
  const auto = {
    id: 'auto',
    name: 'Auto',
    enabled: true,
    primary: { providerId: 'p1', modelId: 'strong' },
    fast: { providerId: 'p1', modelId: 'weak' },
    fallbacks: [
      { providerId: 'p2', modelId: 'other' },
      { providerId: 'gone', modelId: 'x' },
      { providerId: 'cur', modelId: 'composer' },
    ],
  };
  const setSettings = (virtualModels: unknown[]) => {
    settingsMock.value = {
      'enso-settings': {
        version: 99,
        state: {
          providers: [
            provider('p1', ['strong', 'weak']),
            provider('p2', ['other']),
            provider('cur', ['composer'], { apiKey: '', baseUrl: '', oauthAccountKey: 'cursor' }),
          ],
          virtualModels,
        },
      },
    };
  };
  const keys = new Set(['cursor']);

  it('会话主模型下发虚拟配置：成员带各自凭证，跳过不可用与 Cursor 成员', () => {
    setSettings([auto]);
    const result = resolveModelSelection('enso-virtual', 'auto', keys, { allowVirtual: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.selection.ref).toEqual({ providerId: 'enso-virtual', modelId: 'auto' });
    const config = result.selection.config;
    expect(config).toMatchObject({ settingsProviderId: 'enso-virtual', modelId: 'auto' });
    expect(config.virtual?.primary).toMatchObject({ modelId: 'strong', apiKey: 'key-p1' });
    expect(config.virtual?.fast).toMatchObject({ modelId: 'weak' });
    expect(config.virtual?.fallbacks.map((item) => item.modelId)).toEqual(['other']);
  });

  it('不接受虚拟模型的场景落到快模型；快模型失效回落主模型', () => {
    setSettings([auto]);
    const direct = resolveModelSelection('enso-virtual', 'auto', keys);
    expect(direct.ok && direct.selection.ref).toEqual({ providerId: 'p1', modelId: 'weak' });
    setSettings([{ ...auto, fast: { providerId: 'gone', modelId: 'x' } }]);
    const fallback = resolveModelSelection('enso-virtual', 'auto', keys);
    expect(fallback.ok && fallback.selection.ref).toEqual({ providerId: 'p1', modelId: 'strong' });
  });

  it('分类器：有快模型才下发；judge 带裁判配置，pi 分类器只带 provider 与 key', () => {
    setSettings([
      {
        ...auto,
        classifier: {
          source: 'judge',
          model: { providerId: 'p1', modelId: 'weak' },
          timeoutMs: 3000,
        },
      },
    ]);
    const judge = resolveModelSelection('enso-virtual', 'auto', keys, { allowVirtual: true });
    expect(judge.ok && judge.selection.config.virtual?.classifier).toMatchObject({
      source: 'judge',
      timeoutMs: 3000,
      model: { modelId: 'weak', apiKey: 'key-p1' },
    });
    settingsMock.value = {
      'enso-settings': {
        version: 99,
        state: {
          providers: [
            provider('p1', ['strong', 'weak']),
            provider('or', ['x'], { baseUrl: 'https://openrouter.ai/api/v1' }),
          ],
          virtualModels: [
            {
              ...auto,
              fallbacks: [],
              classifier: {
                source: 'pi-classifier',
                model: { providerId: 'or', modelId: 'typesafe/jev-1.13' },
                timeoutMs: 3000,
              },
            },
          ],
        },
      },
    };
    const pi = resolveModelSelection('enso-virtual', 'auto', keys, { allowVirtual: true });
    expect(pi.ok && pi.selection.config.virtual?.classifier).toEqual({
      source: 'pi-classifier',
      timeoutMs: 3000,
      classifier: { provider: 'openrouter', modelId: 'typesafe/jev-1.13', apiKey: 'key-or' },
    });
    setSettings([
      {
        ...auto,
        fast: undefined,
        classifier: {
          source: 'judge',
          model: { providerId: 'p1', modelId: 'weak' },
          timeoutMs: 3000,
        },
      },
    ]);
    const noFast = resolveModelSelection('enso-virtual', 'auto', keys, { allowVirtual: true });
    expect(noFast.ok && noFast.selection.config.virtual?.classifier).toBeUndefined();
  });

  it('主模型配置不可用仍下发完整可用备用链', () => {
    setSettings([{ ...auto, primary: { providerId: 'gone', modelId: 'x' } }]);
    const result = resolveModelSelection('enso-virtual', 'auto', keys, { allowVirtual: true });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.selection.config.virtual?.primary.modelId).toBe('other');
  });

  it('条目缺失、停用或整链不可用时拒绝', () => {
    setSettings([]);
    expect(resolveModelSelection('enso-virtual', 'auto', keys, { allowVirtual: true }).ok).toBe(
      false
    );
    setSettings([{ ...auto, enabled: false }]);
    expect(resolveModelSelection('enso-virtual', 'auto', keys, { allowVirtual: true }).ok).toBe(
      false
    );
    setSettings([
      {
        ...auto,
        primary: { providerId: 'cur', modelId: 'composer' },
        fallbacks: [],
        fast: undefined,
      },
    ]);
    expect(resolveModelSelection('enso-virtual', 'auto', keys, { allowVirtual: true })).toEqual({
      ok: false,
      error: '虚拟模型没有可用成员',
    });
  });
});

describe('resolveSubagentModelSelection 虚拟模型', () => {
  it('按虚拟名整包下发，身份保持虚拟引用，条目推理覆盖在顶层', () => {
    settingsMock.value = {
      'enso-settings': {
        version: 99,
        state: {
          subagentModelsEnabled: true,
          providers: [
            {
              id: 'p1',
              name: 'Claude',
              api: 'anthropic-messages',
              apiKey: '',
              baseUrl: '',
              enabled: true,
              oauthAccountKey: 'anthropic',
              models: [{ id: 'strong' }, { id: 'weak' }],
            },
          ],
          virtualModels: [
            {
              id: 'auto',
              name: 'Auto',
              enabled: true,
              primary: { providerId: 'p1', modelId: 'strong' },
              fast: { providerId: 'p1', modelId: 'weak' },
              fallbacks: [],
            },
          ],
          subagentModels: [
            {
              id: 'e1',
              providerId: 'enso-virtual',
              modelId: 'auto',
              description: '按难度路由',
              reasoning: 'off',
              thinkingLevel: 'low',
            },
          ],
        },
      },
    };
    const selected = resolveSubagentModelSelection('Auto', new Set(['anthropic']));
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(selected.selection.config.virtual).toMatchObject({
      primary: { modelId: 'strong' },
      fast: { modelId: 'weak' },
    });
    expect(selected.selection.config.settingsProviderId).toBe('enso-virtual');
    expect(selected.selection.config.modelId).toBe('auto');
    expect(selected.selection.config.reasoning).toBe('off');
    expect(selected.selection.config.thinkingLevel).toBe('low');
    expect(selected.selection.config.virtual?.primary).not.toHaveProperty('reasoning');
    expect(selected.selection.ref).toEqual({ providerId: 'enso-virtual', modelId: 'auto' });
    expect(selected.selection.runtimeRef).toEqual({
      providerId: 'enso-virtual',
      modelId: 'auto',
    });
  });
});

describe('agentHost 成员 agent type', () => {
  const BOT_ID = '33333333-3333-4333-8333-333333333333';
  const member = (name: string, id = BOT_ID) =>
    botToAgentType(
      {
        id,
        name,
        title: 'Reviewer',
        scope: 'Reviews code',
        avatar: { color: '#888' },
        approvalMode: 'full',
        engine: { providerId: 'p1', modelId: 'strong' },
        tools: 'readonly',
        skillIds: [],
        mcpServerIds: [],
        delegation: { canDelegateTo: 'any', acceptFrom: 'any' },
        memory: { enabled: true },
        createdAt: 1,
        updatedAt: 1,
        version: 1,
      },
      'Be strict.'
    );
  const setSettings = () => {
    settingsMock.value = {
      'enso-settings': {
        version: 99,
        state: {
          providers: [
            {
              id: 'p1',
              name: 'p1',
              api: 'anthropic-messages',
              apiKey: 'key',
              baseUrl: 'https://p1.test',
              enabled: true,
              models: [{ id: 'strong' }, { id: 'weak' }],
            },
          ],
        },
      },
    };
  };

  it('registry、@ 派发与 worker 工具列表都带上成员；与内置同名的成员被跳过', () => {
    setSettings();
    setMemberAgentTypeSource(() => [
      member('Alice'),
      member('scout', '44444444-4444-4444-8444-444444444444'),
    ]);
    try {
      const candidates = agentTypeRegistrySnapshot().candidates;
      expect(candidates.filter((entry) => entry.source === 'bot')).toMatchObject([
        { typeKey: `bot:${BOT_ID}`, displayName: 'Alice', description: 'Reviewer — Reviews code' },
      ]);
      expect(candidates.find((entry) => entry.typeKey === 'builtin:scout')).toBeDefined();

      const parent = resolveModelSelection('p1', 'weak', new Set());
      if (!parent.ok) throw new Error(parent.error);
      const resolved = resolveAgentTypeSpawnConfig(`bot:${BOT_ID}`, parent.selection, new Set());
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;
      expect(resolved.config).toMatchObject({
        typeKey: `bot:${BOT_ID}`,
        displayName: 'Alice',
        tools: 'readonly',
      });
      expect(resolved.config.systemPrompt).toContain('Be strict.');
      expect(resolved.expectedModel).toEqual({ providerId: 'p1', modelId: 'strong' });
      expect(resolved.expectedToolIds).not.toContain('bash');
      expect(
        resolveAgentTypeSpawnConfig(
          'bot:44444444-4444-4444-8444-444444444444',
          parent.selection,
          new Set()
        ).ok
      ).toBe(false);

      const workerTypes = configuredAgentTypes(new Set());
      const bots = workerTypes.filter((entry) => entry.name.startsWith('bot:'));
      expect(bots).toHaveLength(1);
      expect(bots[0]).toMatchObject({
        name: `bot:${BOT_ID}`,
        description: 'Member "Alice" — Reviewer — Reviews code',
        tools: 'readonly',
        allowModelOverride: false,
        model: { modelId: 'strong' },
      });
      expect(bots[0]?.systemPrompt).toContain('Be strict.');
    } finally {
      setMemberAgentTypeSource(() => []);
    }
  });

  it('原生插件的子代理类型进入 registry 与 worker 列表；显式传空（Bot 会话）时不下发', () => {
    setSettings();
    setNativeAgentTypeSource({
      list: () => [
        {
          pluginId: 'example.demo',
          name: 'demo:reviewer',
          description: '只读审查',
          systemPrompt: 'you review',
          tools: 'readonly',
          skillPaths: ['/plugins/example.demo/skills/review'],
        },
      ],
    });
    try {
      expect(
        agentTypeRegistrySnapshot().candidates.some((c) => c.displayName === 'demo:reviewer')
      ).toBe(true);
      const native = configuredAgentTypes(new Set(), false).find(
        (entry) => entry.name === 'demo:reviewer'
      );
      expect(native).toMatchObject({
        description: '只读审查',
        systemPrompt: 'you review',
        tools: 'readonly',
        allowModelOverride: false,
        // 插件声明的 skill 在前，随后是生效中的内置 skill（electron 桩的 userData）
        skillPaths: [
          '/plugins/example.demo/skills/review',
          path.join('/tmp/enso-code-test/userData', 'builtin-skills', 'enso-config'),
        ],
      });
      expect(
        configuredAgentTypes(new Set(), false, []).some((entry) => entry.name === 'demo:reviewer')
      ).toBe(false);
    } finally {
      setNativeAgentTypeSource(null);
    }
  });

  it('原生插件类型声明 agent_pick：配置了子代理模型才允许选模型，否则跟随会话', () => {
    setSettings();
    const picker = [
      {
        pluginId: 'example.demo',
        name: 'demo:picker',
        description: 'd',
        systemPrompt: 'p',
        tools: 'all' as const,
        skillPaths: [],
        modelMode: 'agent_pick' as const,
      },
    ];
    const find = (hasModels: boolean) =>
      configuredAgentTypes(new Set(), hasModels, picker).find(
        (entry) => entry.name === 'demo:picker'
      );
    expect(find(true)?.allowModelOverride).toBe(true);
    expect(find(false)?.allowModelOverride).toBe(false);
  });
});

describe('resolveModelSelection OAuth 目录物化', () => {
  const keys = new Set(['google-antigravity']);
  const provider = (models: Array<{ id: string; enabled?: boolean }>) => ({
    id: 'ga',
    name: 'Antigravity',
    api: 'google-generative-ai',
    apiKey: '',
    baseUrl: '',
    enabled: true,
    oauthAccountKey: 'google-antigravity',
    models,
  });
  const entry = {
    id: 'e1',
    providerId: 'ga',
    modelId: 'gemini-3.8-flash',
    description: '新静态模型',
  };

  const useDirectory = (models: Array<{ id: string; enabled?: boolean }>) => {
    directoryMock.snapshot = {
      revision: 1,
      generatedAt: 1,
      providers: [
        {
          key: 'google-antigravity',
          kind: 'oauth',
          label: 'Antigravity',
          models: [{ id: 'gemini-3.8-flash', label: 'Flash' }],
        },
      ],
    };
    settingsMock.value = {
      'enso-settings': {
        version: 99,
        state: {
          subagentModelsEnabled: true,
          subagentModels: [entry],
          providers: [provider(models)],
        },
      },
    };
  };

  it('稀疏覆盖为空时，目录里的新模型仍能通过选型与子代理校验', () => {
    useDirectory([]);
    try {
      const selected = resolveModelSelection('ga', 'gemini-3.8-flash', keys);
      expect(selected.ok).toBe(true);
      if (selected.ok) {
        expect(selected.selection.ref).toEqual({
          providerId: 'ga',
          modelId: 'gemini-3.8-flash',
        });
      }
      const subagent = resolveSubagentModelSelection('Antigravity/gemini-3.8-flash', keys);
      expect(subagent.ok).toBe(true);
      if (subagent.ok) expect(subagent.selection.config.modelId).toBe('gemini-3.8-flash');
    } finally {
      directoryMock.snapshot = { revision: 0, generatedAt: 0, providers: [] };
    }
  });

  it('物化视图保留 enabled:false 覆盖，停用的目录模型不能通过校验', () => {
    useDirectory([{ id: 'gemini-3.8-flash', enabled: false }]);
    try {
      expect(resolveModelSelection('ga', 'gemini-3.8-flash', keys)).toEqual({
        ok: false,
        error: 'Model is unavailable: model-disabled',
      });
      expect(resolveSubagentModelSelection('Antigravity/gemini-3.8-flash', keys).ok).toBe(false);
    } finally {
      directoryMock.snapshot = { revision: 0, generatedAt: 0, providers: [] };
    }
  });

  it('OAuth 稀疏行上的用户覆盖（thinkingLevel）进入 spawn 配置', () => {
    // 统一目录后 OAuth 行只承载用户意图；spawnModelConfig 不能再按 oauthAccountKey 丢弃行覆盖
    directoryMock.snapshot = {
      revision: 1,
      generatedAt: 1,
      providers: [
        {
          key: 'google-antigravity',
          kind: 'oauth',
          label: 'Antigravity',
          models: [{ id: 'gemini-3.8-flash', label: 'Flash' }],
        },
      ],
    };
    settingsMock.value = {
      'enso-settings': {
        version: 99,
        state: {
          providers: [
            {
              id: 'ga',
              name: 'Antigravity',
              api: 'google-generative-ai',
              apiKey: '',
              baseUrl: '',
              enabled: true,
              oauthAccountKey: 'google-antigravity',
              models: [{ id: 'gemini-3.8-flash', thinkingLevel: 'high' }],
            },
          ],
        },
      },
    };
    try {
      const selected = resolveModelSelection('ga', 'gemini-3.8-flash', keys);
      expect(selected.ok).toBe(true);
      if (selected.ok) {
        expect(selected.selection.config).toMatchObject({ thinkingLevel: 'high' });
      }
    } finally {
      directoryMock.snapshot = { revision: 0, generatedAt: 0, providers: [] };
    }
  });
});

describe('resolveAgentTypeSpawnConfig 类型级推理预设', () => {
  const TYPE_ID = '66666666-6666-4666-8666-666666666666';
  const setTypeSettings = (extra: Record<string, unknown>) => {
    settingsMock.value = {
      'enso-settings': {
        version: 99,
        state: {
          providers: [
            {
              id: 'p1',
              name: 'p1',
              api: 'anthropic-messages',
              apiKey: 'key-p1',
              baseUrl: 'https://p1.test',
              enabled: true,
              models: [{ id: 'strong' }],
            },
          ],
          agentTypes: [
            {
              id: TYPE_ID,
              name: 'deep-scout',
              description: 'Deep scout',
              systemPrompt: 'Be thorough.',
              tools: 'readonly',
              providerId: 'p1',
              modelId: 'strong',
              ...extra,
            },
          ],
        },
      },
    };
  };

  it('fixed 模型类型的 reasoning/thinkingLevel 透传进 resolved config', () => {
    setTypeSettings({ reasoning: 'on', thinkingLevel: 'xhigh' });
    const parent = resolveModelSelection('p1', 'strong', new Set());
    if (!parent.ok) throw new Error(parent.error);
    const resolved = resolveAgentTypeSpawnConfig(`custom:${TYPE_ID}`, parent.selection, new Set());
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.config).toMatchObject({ reasoning: 'on', thinkingLevel: 'xhigh' });
  });

  it('子代理类型残留已删除的旧 mcpServerIds / skillIds 时静默跳过，不阻塞派发', () => {
    setTypeSettings({
      skillIds: ['deleted-skill-id'],
      mcpServerIds: ['deleted-mcp-id'],
    });
    const parent = resolveModelSelection('p1', 'strong', new Set());
    if (!parent.ok) throw new Error(parent.error);
    const resolved = resolveAgentTypeSpawnConfig(`custom:${TYPE_ID}`, parent.selection, new Set());
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.config.mcpServers).toEqual([]);
  });

  it('非法取值不透传（与 configuredAgentTypes 同口径）', () => {
    setTypeSettings({ reasoning: 'auto', thinkingLevel: 'extreme' });
    const parent = resolveModelSelection('p1', 'strong', new Set());
    if (!parent.ok) throw new Error(parent.error);
    const resolved = resolveAgentTypeSpawnConfig(`custom:${TYPE_ID}`, parent.selection, new Set());
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.config).not.toHaveProperty('reasoning');
    expect(resolved.config).not.toHaveProperty('thinkingLevel');
  });

  it('自定义只读类型重名 browser 时仍是只读档，只有内置 browser 才拿浏览器档', () => {
    setTypeSettings({ name: 'browser' });
    const parent = resolveModelSelection('p1', 'strong', new Set());
    if (!parent.ok) throw new Error(parent.error);
    // worker 按 typeKey 装配：custom 类型落只读档（文件只读 + 联网），proof 必须与之一致
    const custom = resolveAgentTypeSpawnConfig(`custom:${TYPE_ID}`, parent.selection, new Set());
    expect(custom.ok).toBe(true);
    if (!custom.ok) return;
    expect(custom.expectedToolIds).toEqual(expect.arrayContaining(['read', 'grep', 'web_fetch']));
    expect(custom.expectedToolIds).not.toContain('browser_navigate');

    setTypeSettings({});
    const builtin = resolveAgentTypeSpawnConfig('builtin:browser', parent.selection, new Set());
    expect(builtin.ok).toBe(true);
    if (!builtin.ok) return;
    expect(builtin.expectedToolIds).toContain('browser_navigate');
    expect(builtin.expectedToolIds).not.toContain('read');
  });

  it('follow 不绑模型，类型级思考档仍下发，模型用父会话的', () => {
    settingsMock.value = {
      'enso-settings': {
        version: 99,
        state: {
          providers: [
            {
              id: 'p1',
              name: 'p1',
              api: 'anthropic-messages',
              apiKey: 'key-p1',
              baseUrl: 'https://p1.test',
              enabled: true,
              models: [{ id: 'strong' }],
            },
          ],
          agentTypes: [
            {
              id: TYPE_ID,
              name: 'cheap-scout',
              description: 'Cheap scout',
              systemPrompt: 'Be quick.',
              tools: 'readonly',
              modelMode: 'follow',
              reasoning: 'on',
              thinkingLevel: 'low',
            },
          ],
        },
      },
    };
    const parent = resolveModelSelection('p1', 'strong', new Set());
    if (!parent.ok) throw new Error(parent.error);
    const resolved = resolveAgentTypeSpawnConfig(`custom:${TYPE_ID}`, parent.selection, new Set());
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.expectedModel).toEqual({ providerId: 'p1', modelId: 'strong' });
    expect(resolved.config).toMatchObject({
      reasoning: 'on',
      thinkingLevel: 'low',
      model: { modelId: 'strong' },
    });
    expect(
      configuredAgentTypes(new Set()).find((entry) => entry.name === 'cheap-scout')
    ).toMatchObject({
      reasoning: 'on',
      thinkingLevel: 'low',
      allowModelOverride: false,
    });
    expect(
      configuredAgentTypes(new Set()).find((entry) => entry.name === 'cheap-scout')?.model
    ).toBeUndefined();
  });

  it('agent_pick 里已经存着的思考档下发时不改写', () => {
    setTypeSettings({ modelMode: 'agent_pick', reasoning: 'on', thinkingLevel: 'low' });
    expect(
      configuredAgentTypes(new Set(), true).find((entry) => entry.name === 'deep-scout')
    ).toMatchObject({
      reasoning: 'on',
      thinkingLevel: 'low',
      allowModelOverride: true,
    });
  });
});

describe('resolveAgentTypeSpawnConfig 虚拟模型绑定', () => {
  const TYPE_ID = '77777777-7777-4777-8777-777777777777';
  beforeEach(() => {
    settingsMock.value = {
      'enso-settings': {
        version: 99,
        state: {
          providers: [
            {
              id: 'p1',
              name: 'p1',
              api: 'anthropic-messages',
              apiKey: 'key-p1',
              baseUrl: 'https://p1.test',
              enabled: true,
              models: [{ id: 'strong' }, { id: 'weak' }],
            },
          ],
          virtualModels: [
            {
              id: 'auto',
              name: 'Auto',
              enabled: true,
              primary: { providerId: 'p1', modelId: 'strong' },
              fast: { providerId: 'p1', modelId: 'weak' },
              fallbacks: [],
            },
          ],
          agentTypes: [
            {
              id: TYPE_ID,
              name: 'deep-scout',
              description: 'Deep scout',
              systemPrompt: 'Be thorough.',
              tools: 'readonly',
              modelMode: 'fixed',
              providerId: 'enso-virtual',
              modelId: 'auto',
            },
          ],
        },
      },
    };
  });

  it('fixed 绑定虚拟条目按虚拟配置下发，身份保持虚拟引用', () => {
    const parent = resolveModelSelection('p1', 'strong', new Set());
    if (!parent.ok) throw new Error(parent.error);
    const resolved = resolveAgentTypeSpawnConfig(`custom:${TYPE_ID}`, parent.selection, new Set());
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.expectedModel).toEqual({ providerId: 'enso-virtual', modelId: 'auto' });
    expect(resolved.config.model).toMatchObject({
      settingsProviderId: 'enso-virtual',
      modelId: 'auto',
    });
    expect(resolved.config.model.virtual?.primary).toMatchObject({ modelId: 'strong' });
  });
});

describe('resolveApprovalReviewer', () => {
  const jev: ModelProvider = {
    id: 'jev',
    name: 'Jev',
    api: 'typesafe-system-one',
    baseUrl: 'https://api.typesafe.ai/v1/',
    apiKey: 'jev-key',
    enabled: true,
    models: [{ id: 'jev-latest' }],
  };
  const chat: ModelProvider = {
    id: 'chat',
    name: 'Chat',
    api: 'openai-completions',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'chat-key',
    enabled: true,
    models: [{ id: 'chat-model' }],
  };
  const withReviewer = (providers: ModelProvider[], approvalReviewer: unknown) => {
    settingsMock.value = { 'enso-settings': { state: { providers, approvalReviewer } } };
  };

  it('未选为 null；聊天模型走 model 来源', () => {
    withReviewer([chat], null);
    expect(resolveApprovalReviewer(new Set())).toEqual({ ok: true, source: null });
    withReviewer([chat], { providerId: 'chat', modelId: 'chat-model' });
    const resolved = resolveApprovalReviewer(new Set());
    expect(resolved.ok && resolved.source && 'model' in resolved.source).toBe(true);
  });

  it('分类器专用供应商走 classifier 来源，只带 provider、模型与 key', () => {
    withReviewer([jev], { providerId: 'jev', modelId: 'jev-latest' });
    expect(resolveApprovalReviewer(new Set())).toEqual({
      ok: true,
      source: { classifier: { provider: 'typesafe', modelId: 'jev-latest', apiKey: 'jev-key' } },
    });
  });

  it('分类器供应商的独立代理随凭证下发；坏代理不下发分类器', () => {
    const proxy = { mode: 'custom' as const, url: 'http://127.0.0.1:7890' };
    withReviewer([{ ...jev, proxy }], { providerId: 'jev', modelId: 'jev-latest' });
    expect(resolveApprovalReviewer(new Set())).toMatchObject({
      ok: true,
      source: { classifier: { modelId: 'jev-latest', proxy } },
    });
    withReviewer([{ ...jev, proxy: { mode: 'custom', url: 'socks5://h:1' } as never }], {
      providerId: 'jev',
      modelId: 'jev-latest',
    });
    expect(resolveApprovalReviewer(new Set()).ok).toBe(false);
  });

  it('托管开关只对分类器代审生效', () => {
    settingsMock.value = {
      'enso-settings': {
        state: {
          providers: [jev, chat],
          approvalReviewer: { providerId: 'jev', modelId: 'jev-latest' },
          approvalAutoManage: true,
        },
      },
    };
    expect(resolveApprovalReviewer(new Set())).toMatchObject({
      ok: true,
      source: { classifier: { modelId: 'jev-latest' }, managed: true },
    });
    settingsMock.value = {
      'enso-settings': {
        state: {
          providers: [jev, chat],
          approvalReviewer: { providerId: 'chat', modelId: 'chat-model' },
          approvalAutoManage: true,
        },
      },
    };
    const chatSource = resolveApprovalReviewer(new Set());
    expect(chatSource.ok && chatSource.source).not.toHaveProperty('managed');
    withReviewer([jev], { providerId: 'jev', modelId: 'jev-latest' });
    const off = resolveApprovalReviewer(new Set());
    expect(off.ok && off.source).not.toHaveProperty('managed');
  });

  it('放行阈值只对分类器代审下发，非 0.9 档才带；非法值按 0.9', () => {
    const withThreshold = (reviewer: { providerId: string; modelId: string }, value: unknown) => {
      settingsMock.value = {
        'enso-settings': {
          state: {
            providers: [jev, chat],
            approvalReviewer: reviewer,
            approvalAllowThreshold: value,
          },
        },
      };
      return resolveApprovalReviewer(new Set());
    };
    const jevRef = { providerId: 'jev', modelId: 'jev-latest' };
    expect(withThreshold(jevRef, 0.85)).toMatchObject({
      ok: true,
      source: { allowThreshold: 0.85 },
    });
    for (const value of [0.9, 0.5, '0.85', undefined]) {
      const result = withThreshold(jevRef, value);
      expect(result.ok && result.source).not.toHaveProperty('allowThreshold');
    }
    const chatSource = withThreshold({ providerId: 'chat', modelId: 'chat-model' }, 0.95);
    expect(chatSource.ok && chatSource.source).not.toHaveProperty('allowThreshold');
  });

  it('分类器缺 key 或停用时明确失败，不回退聊天模型', () => {
    for (const provider of [
      { ...jev, apiKey: '' },
      { ...jev, enabled: false },
    ]) {
      withReviewer([provider, chat], { providerId: 'jev', modelId: 'jev-latest' });
      expect(resolveApprovalReviewer(new Set()).ok).toBe(false);
    }
  });
});

describe('asModelRef', () => {
  it('首尾空白在返回前去掉，落盘的引用能对上精确匹配', () => {
    expect(asModelRef({ providerId: ' openai-codex ', modelId: ' gpt-6.1-sol ' })).toEqual({
      providerId: 'openai-codex',
      modelId: 'gpt-6.1-sol',
    });
    expect(asModelRef({ providerId: 'p\t', modelId: '\tgpt-6.1-sol\n' })).toEqual({
      providerId: 'p',
      modelId: 'gpt-6.1-sol',
    });
    expect(asModelRef({ providerId: '\u3000p\u3000', modelId: '\u3000m\u3000' })).toEqual({
      providerId: 'p',
      modelId: 'm',
    });
  });

  it('只有空白的 id 仍然不合法', () => {
    for (const blank of ['', '   ', '\t', '\n', '\u3000']) {
      expect(asModelRef({ providerId: 'p', modelId: blank })).toBeNull();
      expect(asModelRef({ providerId: blank, modelId: 'm' })).toBeNull();
    }
  });

  it('干净的值原样返回，非对象与非字符串一律 null', () => {
    expect(asModelRef({ providerId: 'p', modelId: 'm' })).toEqual({
      providerId: 'p',
      modelId: 'm',
    });
    expect(asModelRef(null)).toBeNull();
    expect(asModelRef('p/m')).toBeNull();
    expect(asModelRef([{ providerId: 'p', modelId: 'm' }])).toBeNull();
    expect(asModelRef({ providerId: 'p' })).toBeNull();
    expect(asModelRef({ providerId: 'p', modelId: 7 })).toBeNull();
  });
});
