import { describe, expect, it } from 'vitest';
import { decodeBundle, encodeBundle, redactBundle, validateBundle } from './codec';
import type { ConfigSyncBundle } from './types';

const minimalBundle = (): ConfigSyncBundle => ({
  format: 'enso-config',
  version: 1,
  createdAt: '2025-09-05T00:00:00.000Z',
  state: {
    providers: [],
    skills: [],
    mcpServers: [],
    instructions: [],
    presets: [],
    agentTypes: [],
    subagentModels: [],
  },
  resources: { skills: [], instructions: [] },
  secretsIncluded: false,
});

const provider = () => ({
  id: 'provider-1',
  name: 'Provider',
  api: 'openai-completions' as const,
  apiKey: 'top-secret',
  baseUrl: 'https://example.test',
  enabled: true,
  models: [{ id: 'model-1' }],
});

const skill = () => ({
  id: 'skill-1',
  name: 'Skill',
  description: '',
  path: '' as const,
  source: 'import',
  enabled: true,
});

describe('config sync codec schema and crypto boundaries', () => {
  it('接受严格且引用完整的最小配置包', () => {
    const input = minimalBundle();
    expect(validateBundle(input)).toEqual(input);
  });

  it('拒绝缺少任何必需的状态数组', () => {
    const requiredStateArrays = [
      'providers',
      'skills',
      'mcpServers',
      'instructions',
      'presets',
      'agentTypes',
      'subagentModels',
    ] as const;

    for (const key of requiredStateArrays) {
      const input = minimalBundle();
      delete (input.state as unknown as Record<string, unknown>)[key];
      expect(() => validateBundle(input), `missing state.${key}`).toThrow();
    }
  });

  it('MCP loadMode 合法值随包往返，非法值拒绝', () => {
    const mcp = (loadMode?: unknown) => ({
      id: 'mcp-1',
      name: 'Search',
      transport: 'stdio',
      command: 'search-mcp',
      source: 'manual',
      enabled: true,
      ...(loadMode === undefined ? {} : { loadMode }),
    });
    for (const loadMode of ['direct', 'deferred']) {
      const input = minimalBundle();
      (input.state as unknown as Record<string, unknown>).mcpServers = [mcp(loadMode)];
      expect(validateBundle(input).state.mcpServers[0]).toMatchObject({ loadMode });
    }
    const invalid = minimalBundle();
    (invalid.state as unknown as Record<string, unknown>).mcpServers = [mcp('lazy')];
    expect(() => validateBundle(invalid)).toThrow(/loadMode/);
  });

  it('MCP description 随包往返，非字符串拒绝', () => {
    const mcp = (description: unknown) => ({
      id: 'mcp-1',
      name: 'Search',
      description,
      transport: 'stdio',
      command: 'search-mcp',
      source: 'manual',
      enabled: true,
    });
    const input = minimalBundle();
    (input.state as unknown as Record<string, unknown>).mcpServers = [mcp('Team wiki')];
    expect(validateBundle(input).state.mcpServers[0]).toMatchObject({ description: 'Team wiki' });
    const invalid = minimalBundle();
    (invalid.state as unknown as Record<string, unknown>).mcpServers = [mcp(42)];
    expect(() => validateBundle(invalid)).toThrow(/description/);
  });

  it('MCP 请求头随包往返，非字符串值拒绝（#177）', () => {
    const mcp = (headers: unknown) => ({
      id: 'mcp-1',
      name: 'Remote',
      transport: 'http',
      url: 'https://example.test/mcp',
      headers,
      source: 'manual',
      enabled: true,
    });
    const input = minimalBundle();
    (input.state as unknown as Record<string, unknown>).mcpServers = [
      mcp({ Authorization: 'Bearer t' }),
    ];
    expect(validateBundle(input).state.mcpServers[0]).toMatchObject({
      headers: { Authorization: 'Bearer t' },
    });
    const invalid = minimalBundle();
    (invalid.state as unknown as Record<string, unknown>).mcpServers = [mcp({ A: 1 })];
    expect(() => validateBundle(invalid)).toThrow(/headers/);
  });

  it('MCP OAuth 客户端名与元数据地址随包往返，坏 URL 拒绝', () => {
    const mcp = (oauthMetadataUrl: string) => ({
      id: 'mcp-1',
      name: 'Remote',
      transport: 'http',
      url: 'https://mcp.test/mcp',
      oauthClientName: 'Known',
      oauthMetadataUrl,
      source: 'manual',
      enabled: true,
    });
    const input = minimalBundle();
    (input.state as unknown as Record<string, unknown>).mcpServers = [
      mcp('https://auth.test/.well-known/oauth-authorization-server'),
    ];
    expect(validateBundle(input).state.mcpServers[0]).toMatchObject({
      oauthClientName: 'Known',
      oauthMetadataUrl: 'https://auth.test/.well-known/oauth-authorization-server',
    });
    const invalid = minimalBundle();
    (invalid.state as unknown as Record<string, unknown>).mcpServers = [mcp('javascript:alert(1)')];
    expect(() => validateBundle(invalid)).toThrow();
  });

  it('接受智能压缩设置并校验模型引用', () => {
    const input = minimalBundle();
    input.state.providers = [provider()];
    input.state.smartCompactEnabled = true;
    input.state.smartCompactModel = { providerId: 'provider-1', modelId: 'model-1' };
    expect(validateBundle(input).state).toMatchObject({
      smartCompactEnabled: true,
      smartCompactModel: { providerId: 'provider-1', modelId: 'model-1' },
    });

    input.state.smartCompactModel = { providerId: 'missing', modelId: 'model-1' };
    expect(() => validateBundle(input)).toThrow(/smartCompactModel|reference/i);
  });

  it('压缩策略与旧 smartCompactEnabled 一起往返，非法策略拒绝', () => {
    const input = minimalBundle();
    input.state.compactStrategy = 'continuous-memory';
    input.state.smartCompactEnabled = false;
    expect(validateBundle(input).state).toMatchObject({
      compactStrategy: 'continuous-memory',
      smartCompactEnabled: false,
    });
    delete input.state.compactStrategy;
    expect(validateBundle(input).state).not.toHaveProperty('compactStrategy');
    (input.state as unknown as Record<string, unknown>).compactStrategy = 'bogus';
    expect(() => validateBundle(input)).toThrow(/compactStrategy/);
  });

  it('后台压缩合法值通过，非法值拒绝，缺省不捏造', () => {
    const input = minimalBundle();
    input.state.backgroundCompaction = { enabled: true, ratio: 0.8, claudeNative: true };
    expect(validateBundle(input).state.backgroundCompaction).toEqual({
      enabled: true,
      ratio: 0.8,
      claudeNative: true,
    });
    delete input.state.backgroundCompaction;
    expect(validateBundle(input).state).not.toHaveProperty('backgroundCompaction');
    (input.state as unknown as Record<string, unknown>).backgroundCompaction = {
      enabled: true,
      ratio: 0.4,
    };
    expect(() => validateBundle(input)).toThrow(/backgroundCompaction/);
  });

  it('编辑模式新枚举优先，旧开关按存在性迁为 canonical 字段，完全缺省则不捏造', () => {
    for (const editMode of ['replace', 'apply_patch'] as const) {
      const input = minimalBundle();
      input.state.editMode = editMode;
      input.state.hashlineEditEnabled = true;
      const state = validateBundle(input).state;
      expect(state.editMode).toBe(editMode);
      expect(state).not.toHaveProperty('hashlineEditEnabled');
    }

    const legacy = minimalBundle();
    legacy.state.hashlineEditEnabled = true;
    expect(validateBundle(legacy).state).toMatchObject({ editMode: 'apply_patch' });
    legacy.state.hashlineEditEnabled = false;
    expect(validateBundle(legacy).state).toMatchObject({ editMode: 'apply_patch' });
    expect(validateBundle(minimalBundle()).state).not.toHaveProperty('editMode');
  });

  it('编辑模式或旧开关类型非法时拒绝整个包', () => {
    for (const [field, value] of [
      ['editMode', 'patch'],
      ['editMode', true],
      ['hashlineEditEnabled', 'true'],
    ] as const) {
      const input = minimalBundle();
      (input.state as unknown as Record<string, unknown>)[field] = value;
      expect(() => validateBundle(input), field).toThrow();
    }
  });

  it('拒绝缺少任何必需的资源数组', () => {
    for (const key of ['skills', 'instructions'] as const) {
      const input = minimalBundle();
      delete (input.resources as unknown as Record<string, unknown>)[key];
      expect(() => validateBundle(input), `missing resources.${key}`).toThrow();
    }
  });

  it('拒绝未知版本和额外顶层字段', () => {
    expect(() => validateBundle({ ...minimalBundle(), version: 2 })).toThrow();
    expect(() => validateBundle({ ...minimalBundle(), extra: true })).toThrow();
  });

  it('拒绝缺少 SKILL.md 或非规范 base64 的技能资源', () => {
    const base = minimalBundle();
    base.state.skills = [skill()];
    base.resources.skills = [{ id: 'skill-1', files: [{ path: 'readme.md', content: '' }] }];
    expect(() => validateBundle(base)).toThrow();

    base.resources.skills = [{ id: 'skill-1', files: [{ path: 'SKILL.md', content: '***' }] }];
    expect(() => validateBundle(base)).toThrow();
  });

  it('拒绝指向包内不存在实体的预设与模型引用', () => {
    const input = minimalBundle();
    input.state.presets = [
      { id: 'preset-1', name: 'Broken', skillIds: ['missing'], mcpServerIds: [] },
    ];
    expect(() => validateBundle(input)).toThrow();

    input.state.presets = [];
    input.state.defaultModel = { providerId: 'missing', modelId: 'missing' };
    expect(() => validateBundle(input)).toThrow();
  });

  it('预设可携带叠加的插件预设 id，格式不对则拒绝', () => {
    const input = minimalBundle();
    input.state.presets = [
      {
        id: 'preset-1',
        name: 'With plugin',
        skillIds: [],
        mcpServerIds: [],
        pluginPresetId: 'plugin:enso.pstack:poteto',
      },
    ];
    expect(() => validateBundle(input)).not.toThrow();

    input.state.presets = [{ ...input.state.presets[0]!, pluginPresetId: 'poteto' }];
    expect(() => validateBundle(input)).toThrow();
  });

  it('预设可携带多个叠加插件预设 id 数组，元素格式不对则拒绝', () => {
    const input = minimalBundle();
    input.state.presets = [
      {
        id: 'preset-1',
        name: 'With plugins',
        skillIds: [],
        mcpServerIds: [],
        pluginPresetIds: ['plugin:enso.pstack:poteto', 'plugin:example.demo:review'],
      },
    ];
    expect(() => validateBundle(input)).not.toThrow();

    input.state.presets = [
      { ...input.state.presets[0]!, pluginPresetIds: ['plugin:enso.pstack:poteto', 'bad'] },
    ];
    expect(() => validateBundle(input)).toThrow();

    input.state.presets = [
      { ...input.state.presets[0]!, pluginPresetIds: 'not-array' as unknown as string[] },
    ];
    expect(() => validateBundle(input)).toThrow();
  });

  it('明文编码拒绝携带技能正文，避免未加密资源泄露', async () => {
    const input = minimalBundle();
    input.state.skills = [skill()];
    input.resources.skills = [
      {
        id: 'skill-1',
        files: [{ path: 'SKILL.md', content: Buffer.from('private').toString('base64') }],
      },
    ];
    await expect(encodeBundle(input)).rejects.toThrow(/plaintext|resource|encrypt/i);
  });

  it('脱敏只移除结构化凭证，不改写技能和指令正文', () => {
    const input = minimalBundle();
    input.state.providers = [provider()];
    input.state.skills = [skill()];
    input.resources.skills = [
      {
        id: 'skill-1',
        files: [
          { path: 'SKILL.md', content: Buffer.from('literal top-secret').toString('base64') },
        ],
      },
    ];
    const redacted = redactBundle(input);
    expect(JSON.stringify(redacted)).not.toContain('"apiKey":"top-secret"');
    expect(JSON.stringify(redacted)).toContain(
      Buffer.from('literal top-secret').toString('base64')
    );
  });

  it('敏感包拒绝过短、缺失和超长密码', async () => {
    const input = { ...minimalBundle(), secretsIncluded: true };
    await expect(encodeBundle(input, 'short')).rejects.toThrow();
    await expect(encodeBundle(input)).rejects.toThrow();
    await expect(encodeBundle(input, 'x'.repeat(1025))).rejects.toThrow();
  });

  it('加密包缺少密码或密文被篡改时拒绝', async () => {
    const encrypted = await encodeBundle(
      { ...minimalBundle(), secretsIncluded: true },
      'correct horse'
    );
    await expect(decodeBundle(encrypted)).rejects.toThrow();
    const outer = JSON.parse(encrypted.toString('utf8')) as { ciphertext: string };
    outer.ciphertext = `${outer.ciphertext.slice(0, -4)}AAAA`;
    await expect(
      decodeBundle(Buffer.from(JSON.stringify(outer)), 'correct horse')
    ).rejects.toThrow();
  });

  it('拒绝伪装内置子代理和保留默认预设', () => {
    const input = minimalBundle();
    input.state.agentTypes = [
      {
        id: 'custom-enso',
        name: 'Enso',
        description: '',
        systemPrompt: '',
        tools: 'readonly',
      },
    ];
    expect(() => validateBundle(input)).toThrow();
    input.state.agentTypes[0] = { ...input.state.agentTypes[0], id: 'builtin:scout', name: 'x' };
    expect(() => validateBundle(input)).toThrow();

    input.state.agentTypes = [];
    input.state.presets = [{ id: 'default', name: 'Fake', skillIds: [], mcpServerIds: [] }];
    expect(() => validateBundle(input)).toThrow();
  });
});
