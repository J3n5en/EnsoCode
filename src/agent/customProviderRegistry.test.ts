import { streamSimple as openaiStreamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ModelDirectorySnapshot } from '@shared/modelDirectory';
import { providerKeyFor } from '@shared/providers/providerKey';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  accumulateModelIds,
  installPushedCustomProviders,
  type ModelDirectoryPushState,
  parseModelDirectoryPush,
  parseWorkerCustomProviders,
  previewModelDirectoryPush,
  registerCustomProviderModels,
  resetCustomProviderRegistryForTests,
} from './customProviderRegistry';
import {
  getEffectiveContextWindow,
  recordModelContextRejection,
  resetModelContextCompatForTests,
} from './modelContextCompat';

const snapshot: ModelDirectorySnapshot = { revision: 1, generatedAt: 1, providers: [] };

function provider(models: { id: string; contextWindow?: number }[], apiKey = 'sk-push') {
  return {
    settingsId: 'settings-1',
    name: 'relay',
    api: 'openai-completions',
    baseUrl: 'https://gw.example/v1',
    apiKey,
    models,
  };
}

function mockRuntime() {
  const providers = new Map<string, { id: string; headers?: Record<string, string> }>();
  const registerProvider = vi.fn();
  registerProvider.mockImplementation(
    (id: string, config: { headers?: Record<string, string> }) => {
      providers.set(id, { id, ...config });
    }
  );
  const runtime = {
    getModels: () => [],
    getProvider: (id: string) => providers.get(id),
    registerProvider,
    registerNativeProvider: vi.fn(),
  } as unknown as ModelRuntime;
  return { runtime, registerProvider };
}

function registeredIds(registerProvider: ReturnType<typeof vi.fn>): string[] {
  const last = registerProvider.mock.calls.at(-1)?.[1] as { models?: { id: string }[] } | undefined;
  return (last?.models ?? []).map((model) => model.id);
}

describe('parseModelDirectoryPush', () => {
  it('坏快照、非法 api、models 非数组都拒绝', () => {
    expect(parseModelDirectoryPush({ revision: 'nope' }, [])).toEqual({
      ok: false,
      reason: 'snapshot',
    });
    expect(parseWorkerCustomProviders('nope')).toBeUndefined();
    expect(parseModelDirectoryPush(snapshot, { settingsId: 'a' })).toEqual({
      ok: false,
      reason: 'customProviders',
    });

    const parsed = parseWorkerCustomProviders([
      provider([{ id: 'keep' }]),
      { ...provider([{ id: 'x' }]), api: 'not-an-api' },
      { ...provider([]), models: 'nope' },
      {
        ...provider([]),
        settingsId: 'other',
        models: [{ id: '' }, { id: 'row' }, 'bad'],
      },
    ] as unknown[]);
    expect(parsed?.map((item) => item.settingsId)).toEqual(['settings-1', 'other']);
    expect(parsed?.[0]?.models.map((model) => model.id)).toEqual(['keep']);
    expect(parsed?.[1]?.models.map((model) => model.id)).toEqual(['row']);
  });

  it('收窄请求头：非法名称和换行丢掉，空结果不带键', () => {
    const parsed = parseWorkerCustomProviders([
      {
        ...provider([{ id: 'keep' }]),
        headers: { 'X-Ok': 'one', 'bad name': 'no', 'X-Break': 'a\nb' },
      },
      { ...provider([]), settingsId: 'empty', headers: { nope: 1 } },
    ]);
    expect(parsed?.[0]?.headers).toEqual({ 'X-Ok': 'one' });
    expect(parsed?.[1]).not.toHaveProperty('headers');
  });
});

describe('accumulateModelIds', () => {
  it('只追加没有的 id', () => {
    expect(accumulateModelIds(['a', 'b'], ['b', 'c'])).toEqual(['a', 'b', 'c']);
    expect(accumulateModelIds(['x'], ['a'])).toEqual(['x', 'a']);
  });
});

describe('installPushedCustomProviders', () => {
  beforeEach(() => {
    resetCustomProviderRegistryForTests();
  });

  it('先推 a,b 再推 b,c 时注册表保留 a,b,c', () => {
    const { runtime, registerProvider } = mockRuntime();
    installPushedCustomProviders(runtime, [provider([{ id: 'a' }, { id: 'b' }])]);
    installPushedCustomProviders(runtime, [provider([{ id: 'b' }, { id: 'c' }])]);
    expect(registeredIds(registerProvider)).toEqual(['a', 'b', 'c']);
  });

  it('spawn 已注册的模型不会被后续推送顶掉', () => {
    const { runtime, registerProvider } = mockRuntime();
    const endpoint = {
      api: 'openai-completions' as const,
      baseUrl: 'https://gw.example/v1',
      apiKey: 'sk-push',
    };
    registerCustomProviderModels(runtime, endpoint, [{ id: 'x', contextWindow: 1_000 }]);
    const spawnedCall = registerProvider.mock.calls[0]?.[1] as
      | { models: { id: string; contextWindow?: number }[] }
      | undefined;
    const spawned = spawnedCall?.models[0];
    installPushedCustomProviders(runtime, [
      provider([{ id: 'x', contextWindow: 9_000 }, { id: 'a' }]),
    ]);
    const pushedCall = registerProvider.mock.calls.at(-1)?.[1] as
      | { models: { id: string; contextWindow?: number }[] }
      | undefined;
    const models = pushedCall?.models ?? [];
    expect(models.map((model) => model.id)).toEqual(['x', 'a']);
    expect(models[0]).toBe(spawned);
    expect(models[0]?.contextWindow).toBe(1_000);
  });

  it('相同 payload 重复推送不重复注册', () => {
    const { runtime, registerProvider } = mockRuntime();
    const providers = [provider([{ id: 'a' }])];
    let state: ModelDirectoryPushState | undefined;
    const first = previewModelDirectoryPush(state, snapshot, providers);
    expect(first.status).toBe('apply');
    if (first.status !== 'apply') return;
    installPushedCustomProviders(runtime, first.parsed.providers);
    state = first.parsed;
    const again = previewModelDirectoryPush(state, snapshot, providers);
    expect(again.status).toBe('unchanged');
    if (again.status === 'apply') installPushedCustomProviders(runtime, again.parsed.providers);
    expect(registerProvider).toHaveBeenCalledTimes(1);
  });

  it('revision 倒退的晚到旧推送被丢弃', () => {
    const providers = [provider([{ id: 'a' }])];
    const first = previewModelDirectoryPush(undefined, snapshot, providers);
    expect(first.status).toBe('apply');
    if (first.status !== 'apply') return;
    const stale = {
      ...snapshot,
      revision: first.parsed.snapshot.revision - 1,
    };
    const out = previewModelDirectoryPush(first.parsed, stale, providers);
    expect(out).toEqual({ status: 'ignored', reason: 'stale-revision' });
  });
});

describe('registerCustomProviderModels headers', () => {
  beforeEach(() => {
    resetCustomProviderRegistryForTests();
  });

  it('注册后的 provider 带上 Enso User-Agent，用户头覆盖它，并把 $ 和 ! 转成字面量', () => {
    const { runtime } = mockRuntime();
    const endpoint = {
      api: 'openai-completions' as const,
      baseUrl: 'https://gw.example/v1',
      apiKey: 'sk-push',
    };
    registerCustomProviderModels(runtime, endpoint, [{ id: 'm' }]);
    const plain = runtime.getProvider(providerKeyFor(endpoint));
    expect(plain?.headers?.['User-Agent']).toMatch(/^enso-code\//);

    const custom = {
      ...endpoint,
      headers: { 'user-agent': 'custom', originator: '!rm', 'X-Home': '$HOME' },
    };
    registerCustomProviderModels(runtime, custom, [{ id: 'm' }]);
    expect(runtime.getProvider(providerKeyFor(custom))?.headers).toEqual({
      'user-agent': 'custom',
      originator: '$!rm',
      'X-Home': '$$HOME',
    });
  });

  it('请求头变化不会被当成相同推送', () => {
    const first = previewModelDirectoryPush(undefined, snapshot, [provider([{ id: 'a' }])]);
    expect(first.status).toBe('apply');
    if (first.status !== 'apply') return;
    const next = previewModelDirectoryPush(first.parsed, snapshot, [
      { ...provider([{ id: 'a' }]), headers: { 'X-Trace': '1' } },
    ]);
    expect(next.status).toBe('apply');
  });

  it('订阅条目代理随推送下发：缺省为空表，坏值只丢该账号，非法整表拒绝', () => {
    const legacy = parseModelDirectoryPush(snapshot, [], undefined);
    expect(legacy.ok && legacy.parsed.accountProxies).toEqual({});
    const parsed = parseModelDirectoryPush(snapshot, [], {
      'qoder-cn': { mode: 'none' },
      'anthropic#2': { mode: 'custom', url: 'http://127.0.0.1:7890' },
      broken: { mode: 'custom', url: 'socks5://h:1' },
    });
    expect(parsed.ok && parsed.parsed.accountProxies).toEqual({
      'qoder-cn': { mode: 'none' },
      'anthropic#2': { mode: 'custom', url: 'http://127.0.0.1:7890' },
    });
    expect(parseModelDirectoryPush(snapshot, [], 'nope')).toEqual({
      ok: false,
      reason: 'accountProxies',
    });
  });

  it('只有代理变化也算新推送：目录 revision 不变也要 apply', () => {
    const providers = [provider([{ id: 'a' }])];
    const first = previewModelDirectoryPush(undefined, snapshot, providers, {});
    expect(first.status).toBe('apply');
    if (first.status !== 'apply') return;
    const same = previewModelDirectoryPush(first.parsed, snapshot, providers, {});
    expect(same.status).toBe('unchanged');
    const changed = previewModelDirectoryPush(first.parsed, snapshot, providers, {
      'qoder-cn': { mode: 'none' },
    });
    expect(changed.status).toBe('apply');
  });
});

describe('自定义 provider 的独立代理', () => {
  beforeEach(() => {
    resetCustomProviderRegistryForTests();
  });

  it('解析推送：合法代理透传，坏代理整条丢弃；代理变化不算相同推送', () => {
    const parsed = parseWorkerCustomProviders([
      { ...provider([{ id: 'a' }]), proxy: { mode: 'none' } },
      { ...provider([{ id: 'b' }]), settingsId: 'bad', proxy: { mode: 'custom', url: 'nope' } },
      { ...provider([{ id: 'c' }]), settingsId: 'follow' },
    ]);
    expect(parsed?.map((item) => item.settingsId)).toEqual(['settings-1', 'follow']);
    expect(parsed?.[0]?.proxy).toEqual({ mode: 'none' });
    expect(parsed?.[1]).not.toHaveProperty('proxy');

    const first = previewModelDirectoryPush(undefined, snapshot, [provider([{ id: 'a' }])]);
    if (first.status !== 'apply') throw new Error('expected apply');
    const next = previewModelDirectoryPush(first.parsed, snapshot, [
      { ...provider([{ id: 'a' }]), proxy: { mode: 'custom', url: 'http://127.0.0.1:1' } },
    ]);
    expect(next.status).toBe('apply');
  });

  it('同端点不同代理注册成不同 provider，并只包装带代理的那个', () => {
    const { runtime, registerProvider } = mockRuntime();
    const endpoint = {
      api: 'openai-completions' as const,
      baseUrl: 'https://gw.example/v1',
      apiKey: 'sk-push',
    };
    installPushedCustomProviders(runtime, [
      provider([{ id: 'a' }]),
      { ...provider([{ id: 'a' }]), proxy: { mode: 'none' } },
    ]);
    const ids = registerProvider.mock.calls.map((call) => call[0]);
    expect(ids).toEqual([
      providerKeyFor(endpoint),
      providerKeyFor({ ...endpoint, proxy: { mode: 'none' } }),
    ]);
    expect(new Set(ids).size).toBe(2);
  });
});

describe('自定义模型图片默认能力、显式上下文窗口保护与部分刷新不覆写', () => {
  beforeEach(() => {
    resetCustomProviderRegistryForTests();
    resetModelContextCompatForTests();
  });

  it('自定义模型默认保留 image 输入能力（不提前剥离）', () => {
    const { runtime, registerProvider } = mockRuntime();
    const endpoint = {
      api: 'openai-completions' as const,
      baseUrl: 'https://gw.example/v1',
      apiKey: 'sk-img',
    };
    registerCustomProviderModels(runtime, endpoint, [{ id: 'custom-vlm' }]);
    const call = registerProvider.mock.calls.at(-1)?.[1] as {
      models?: Array<{ id: string; input: string[] }>;
    };
    expect(call?.models?.[0]?.input).toEqual(['text', 'image']);
  });

  it('用户清除能力覆盖后重新 spawn：回到跟随目录，不沿用旧值；仍配置着的窗口不被自动学习覆盖', () => {
    const { runtime, registerProvider } = mockRuntime();
    const endpoint = {
      api: 'openai-completions' as const,
      baseUrl: 'https://gw.example/v1',
      apiKey: 'sk-user-cfg',
    };
    const registered = () => {
      const call = registerProvider.mock.calls.at(-1)?.[1] as {
        models?: Array<{ id: string; contextWindow: number; maxTokens: number }>;
      };
      return call?.models?.find((m) => m.id === 'my-model');
    };
    registerCustomProviderModels(runtime, endpoint, [{ id: 'my-model' }]);
    const followed = registered();

    registerCustomProviderModels(runtime, endpoint, [
      { id: 'my-model', contextWindow: 65_536, maxTokens: 16_384, reasoning: 'on' },
    ]);
    expect(registered()).toMatchObject({ contextWindow: 65_536, maxTokens: 16_384 });
    const providerId = providerKeyFor(endpoint);
    recordModelContextRejection(providerId, 'my-model', 40_000);
    expect(
      getEffectiveContextWindow({ provider: providerId, id: 'my-model', contextWindow: 65_536 })
    ).toBe(65_536);

    // 设置里点「跟随」：ModelEntry 不再带这些字段
    registerCustomProviderModels(runtime, endpoint, [{ id: 'my-model' }]);
    expect(registered()).toEqual(followed);
    recordModelContextRejection(providerId, 'my-model', 40_000);
    expect(
      getEffectiveContextWindow({ provider: providerId, id: 'my-model', contextWindow: 128_000 })
    ).toBe(34_000);
  });

  it('未显式配置 contextWindow 的模型在刷新时保留已学到的有效上下文窗口', () => {
    const { runtime, registerProvider } = mockRuntime();
    const endpoint = {
      api: 'openai-completions' as const,
      baseUrl: 'https://gw.example/v1',
      apiKey: 'sk-learned',
    };
    const providerId = providerKeyFor(endpoint);
    registerCustomProviderModels(runtime, endpoint, [{ id: 'dynamic-model' }]);
    recordModelContextRejection(providerId, 'dynamic-model', 40_000);

    registerCustomProviderModels(runtime, endpoint, [{ id: 'dynamic-model' }]);
    const call = registerProvider.mock.calls.at(-1)?.[1] as {
      models?: Array<{ id: string; contextWindow: number }>;
    };
    expect(call?.models?.[0]?.contextWindow).toBe(34_000);
  });
});

describe('百炼端点的思考开关', () => {
  beforeEach(() => resetCustomProviderRegistryForTests());

  /** 注册后不带思考档位发一次请求（标题总结等辅助调用就是这样），返回实际 payload */
  async function payloadFor(entry: { id: string; thinkingLevel?: 'high' }) {
    const { runtime, registerProvider } = mockRuntime();
    runtime.getModels = () =>
      [
        { id: 'glm-5.3', off: null },
        { id: 'qwen3.6-plus', off: undefined },
      ].map(({ id, off }) => ({
        id,
        provider: 'catalog',
        api: 'openai-completions',
        baseUrl: 'https://catalog.example/v1',
        reasoning: true,
        thinkingLevelMap: { ...(off === null ? { off } : {}), max: 'max' },
      })) as never;
    const baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    registerCustomProviderModels(
      runtime,
      { api: 'openai-completions', baseUrl, apiKey: 'sk-fixture' },
      [entry]
    );
    const config = registerProvider.mock.calls.at(-1)?.[1] as { models: object[] };
    let payload: unknown;
    await openaiStreamSimple(
      { ...config.models[0], api: 'openai-completions', provider: 'bailian', baseUrl } as never,
      { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] } as never,
      {
        apiKey: 'sk-fixture',
        onPayload: (value) => {
          payload = value;
          throw new Error('payload captured');
        },
      }
    ).result();
    return payload;
  }

  it('可关闭思考的模型发 enable_thinking:false', async () => {
    expect(await payloadFor({ id: 'qwen3.6-plus' })).toMatchObject({ enable_thinking: false });
  });

  it.each([
    ['跟随目录', {}],
    ['用户设了最高思考档', { thinkingLevel: 'high' as const }],
  ])('只能思考的模型不发 enable_thinking:false，否则百炼返回 400（%s）', async (_name, extra) => {
    const payload = await payloadFor({ id: 'glm-5.3', ...extra });
    expect(payload).toMatchObject({ model: 'glm-5.3' });
    expect(payload).not.toHaveProperty('enable_thinking');
  });
});
