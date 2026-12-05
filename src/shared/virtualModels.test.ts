import { describe, expect, it } from 'vitest';
import { assessDefaultModel, modelUsability, resolveChatModel } from './defaultModel';
import type { ModelProvider } from './types';
import {
  canBeVirtualMember,
  classifierBaseUrlFor,
  classifierProviderFor,
  directMemberRef,
  findVirtualModel,
  modelRefUsable,
  moveFallback,
  parseVirtualClassifier,
  parseVirtualModels,
  selectableVirtualModels,
  VIRTUAL_PROVIDER_ID,
  type VirtualModelEntry,
  virtualModelBrokenRefs,
  virtualModelsAffectedByProvider,
  withAffectedVirtualModels,
} from './virtualModels';

const ready = {
  oauthCredentials: { status: 'ready' as const, authenticatedAccountKeys: new Set<string>() },
};
const provider = (
  id: string,
  models: string[],
  extra: Partial<ModelProvider> = {}
): ModelProvider => ({
  id,
  name: id,
  api: 'anthropic-messages',
  apiKey: 'k',
  baseUrl: 'https://x.test',
  enabled: true,
  models: models.map((model) => ({ id: model })),
  ...extra,
});
const providers = [provider('p1', ['strong', 'weak']), provider('p2', ['other'])];
const auto: VirtualModelEntry = {
  id: 'auto',
  name: 'Auto',
  enabled: true,
  primary: { providerId: 'p1', modelId: 'strong' },
  fast: { providerId: 'p1', modelId: 'weak' },
  fallbacks: [{ providerId: 'p2', modelId: 'other' }],
};
const autoRef = { providerId: VIRTUAL_PROVIDER_ID, modelId: 'auto' };

describe('parseVirtualModels', () => {
  it('丢弃非法条目、嵌套虚拟成员与重复 id，空名给默认名，去重备用并钳制分类器超时', () => {
    const parsed = parseVirtualModels([
      {
        id: 'a',
        name: '  Auto  ',
        primary: { providerId: 'p1', modelId: 'strong' },
        fast: { providerId: 'p1', modelId: 'strong' },
        fallbacks: [
          { providerId: 'p1', modelId: 'strong' },
          { providerId: 'p2', modelId: 'other' },
          { providerId: 'p2', modelId: 'other' },
          autoRef,
          'junk',
        ],
        classifier: {
          source: 'judge',
          model: { providerId: 'p1', modelId: 'weak' },
          timeoutMs: 99,
        },
      },
      { id: 'a', name: 'dup', primary: { providerId: 'p1', modelId: 'weak' } },
      { id: 'b', name: 'nested', primary: autoRef },
      { id: 'c', name: '', primary: { providerId: 'p1', modelId: 'weak' } },
      {
        id: 'd',
        name: 'bad classifier',
        primary: { providerId: 'p1', modelId: 'weak' },
        classifier: { source: 'x' },
      },
      null,
    ]);
    expect(parsed).toEqual([
      {
        id: 'a',
        name: 'Auto',
        enabled: true,
        primary: { providerId: 'p1', modelId: 'strong' },
        fallbacks: [{ providerId: 'p2', modelId: 'other' }],
        classifier: {
          source: 'judge',
          model: { providerId: 'p1', modelId: 'weak' },
          timeoutMs: 500,
        },
      },
      {
        id: 'c',
        name: 'Auto',
        enabled: true,
        primary: { providerId: 'p1', modelId: 'weak' },
        fallbacks: [],
      },
      {
        id: 'd',
        name: 'bad classifier',
        enabled: true,
        primary: { providerId: 'p1', modelId: 'weak' },
        fallbacks: [],
      },
    ]);
    expect(parseVirtualModels('nope')).toEqual([]);
  });

  it('辅助场景取快模型，没有快模型取主模型', () => {
    expect(directMemberRef(auto)).toEqual(auto.fast);
    expect(directMemberRef({ ...auto, fast: undefined })).toEqual(auto.primary);
    expect(findVirtualModel([auto], autoRef)).toBe(auto);
    expect(findVirtualModel([auto], { providerId: 'p1', modelId: 'auto' })).toBeUndefined();
  });

  it('Cursor 订阅不能做成员', () => {
    expect(canBeVirtualMember({ oauthAccountKey: 'cursor' })).toBe(false);
    expect(canBeVirtualMember({ oauthAccountKey: 'anthropic#2' })).toBe(true);
    expect(canBeVirtualMember({})).toBe(true);
    // agy cli 与 cursor-sdk 只在会话里经 bridge 跑，不能当路由成员
    expect(canBeVirtualMember({ id: 'agy-cli' })).toBe(false);
    expect(canBeVirtualMember({ api: 'cursor-sdk' })).toBe(false);
  });

  it('可选虚拟模型要求条目启用且主模型行存在并启用', () => {
    const disabledRow = provider('p2', ['other'], {
      models: [{ id: 'other', enabled: false }],
    });
    const listed = selectableVirtualModels(
      [
        auto,
        { ...auto, id: 'off', enabled: false },
        { ...auto, id: 'missing', primary: { providerId: 'p1', modelId: 'gone' } },
        { ...auto, id: 'row-off', primary: { providerId: 'p2', modelId: 'other' } },
      ],
      [providers[0]!, disabledRow]
    );
    expect(listed.map((entry) => entry.id)).toEqual(['auto']);
    expect(selectableVirtualModels(undefined, providers)).toEqual([]);
  });
});

describe('成员引用解析时 trim', () => {
  it('主模型、快模型、备用与分类器引用的首尾空白都不进配置', () => {
    const parsed = parseVirtualModels([
      {
        id: 'trimmed',
        name: 'Trimmed',
        primary: { providerId: ' p1 ', modelId: ' gpt-6.1-sol ' },
        fast: { providerId: 'p2\t', modelId: '\tother' },
        fallbacks: [
          { providerId: 'p1\n', modelId: 'weak\n' },
          { providerId: 'p1', modelId: 'weak' },
        ],
        classifier: {
          source: 'judge',
          model: { providerId: 'p1', modelId: ' gpt-6.1-sol\t' },
        },
      },
    ]);
    expect(parsed).toEqual([
      {
        id: 'trimmed',
        name: 'Trimmed',
        enabled: true,
        primary: { providerId: 'p1', modelId: 'gpt-6.1-sol' },
        fast: { providerId: 'p2', modelId: 'other' },
        // 去掉空白后与另一条备用重复，只留一条
        fallbacks: [{ providerId: 'p1', modelId: 'weak' }],
        classifier: {
          source: 'judge',
          model: { providerId: 'p1', modelId: 'gpt-6.1-sol' },
          timeoutMs: 3000,
        },
      },
    ]);
  });

  it('只有空白（含制表符、换行、全角空格）的 id 仍不合法', () => {
    for (const blank of ['', '   ', '\t', '\n', '\u3000']) {
      expect(
        parseVirtualModels([{ id: 'x', primary: { providerId: 'p1', modelId: blank } }])
      ).toEqual([]);
      expect(
        parseVirtualModels([{ id: 'x', primary: { providerId: blank, modelId: 'strong' } }])
      ).toEqual([]);
      expect(
        parseVirtualClassifier({ source: 'judge', model: { providerId: 'p1', modelId: blank } })
      ).toBeUndefined();
    }
  });

  it('没有空白的引用原样保留', () => {
    expect(
      parseVirtualModels([{ id: 'plain', primary: { providerId: 'p1', modelId: 'strong' } }])
    ).toEqual([
      {
        id: 'plain',
        name: 'Auto',
        enabled: true,
        primary: { providerId: 'p1', modelId: 'strong' },
        fallbacks: [],
      },
    ]);
  });
});

describe('失效的成员引用', () => {
  it('服务商被删、模型被禁用或不在列表里都不可用；enabled 缺省视为启用', () => {
    const disabledRow = provider('p1', [], {
      models: [
        { id: 'strong', enabled: true },
        { id: 'weak', enabled: false },
      ],
    });
    expect(modelRefUsable(auto.primary, [disabledRow, providers[1]!])).toBe(true);
    expect(modelRefUsable(auto.fast ?? auto.primary, [disabledRow])).toBe(false);
    expect(modelRefUsable({ providerId: 'gone', modelId: 'strong' }, providers)).toBe(false);
    expect(modelRefUsable({ providerId: 'p2', modelId: 'missing' }, providers)).toBe(false);
    expect(modelRefUsable({ providerId: 'p2', modelId: 'other' }, providers)).toBe(true);
  });

  it('只标失效的引用；快模型失效但主模型可用时选择器仍列出该条目', () => {
    const entry: VirtualModelEntry = {
      ...auto,
      fallbacks: [
        { providerId: 'p2', modelId: 'other' },
        { providerId: 'gone', modelId: 'x' },
        { providerId: 'p1', modelId: 'weak' },
      ],
    };
    const disabledFast = provider('p1', [], {
      models: [
        { id: 'strong', enabled: true },
        { id: 'weak', enabled: false },
      ],
    });
    expect(virtualModelBrokenRefs(entry, [disabledFast, providers[1]!])).toEqual({
      primary: false,
      fast: true,
      fallbacks: [false, true, true],
    });
    expect(
      selectableVirtualModels([entry], [disabledFast, providers[1]!]).map((item) => item.id)
    ).toEqual(['auto']);
    expect(virtualModelBrokenRefs({ ...auto, fast: undefined }, providers)).toEqual({
      primary: false,
      fast: false,
      fallbacks: [false],
    });
  });

  it('删除服务商时，主模型、快模型或备用引用了它即受影响，模型是否启用不论', () => {
    const onlyFast: VirtualModelEntry = {
      ...auto,
      id: 'fast-only',
      name: 'Fast only',
      primary: { providerId: 'p2', modelId: 'other' },
      fast: { providerId: 'p1', modelId: 'weak' },
      fallbacks: [],
    };
    const onlyFallback: VirtualModelEntry = {
      ...auto,
      id: 'fb',
      name: 'Fallback',
      primary: { providerId: 'p2', modelId: 'other' },
      fast: undefined,
      fallbacks: [{ providerId: 'p1', modelId: 'strong' }],
    };
    const untouched: VirtualModelEntry = {
      ...auto,
      id: 'other',
      name: 'Other',
      primary: { providerId: 'p2', modelId: 'other' },
      fast: undefined,
      fallbacks: [],
    };
    expect(
      virtualModelsAffectedByProvider([auto, onlyFast, onlyFallback, untouched], 'p1').map(
        (entry) => entry.id
      )
    ).toEqual(['auto', 'fast-only', 'fb']);
    expect(virtualModelsAffectedByProvider([untouched], 'missing')).toEqual([]);
    const disabled = provider('p1', [], {
      models: [{ id: 'strong', enabled: false }, { id: 'weak' }],
    });
    expect(virtualModelBrokenRefs(auto, [disabled, providers[1]!]).primary).toBe(true);
    expect(virtualModelsAffectedByProvider([auto], 'p1').map((entry) => entry.name)).toEqual([
      'Auto',
    ]);
    expect(modelRefUsable(auto.primary, [disabled, providers[1]!])).toBe(false);
    expect(modelRefUsable(auto.fast ?? auto.primary, providers)).toBe(true);
    expect(virtualModelsAffectedByProvider([auto], 'p1')).toEqual([auto]);
  });

  it('删除确认在有受影响虚拟模型时附上名字，没有则保持原文', () => {
    // 名字数组交给调用方拼接：分隔符随界面语言（中文「、」/ 英文「, 」）
    const line = (names: string[]) =>
      `Virtual models affected: ${names.join(', ')}. They are kept as-is; re-pick their models afterward.`;
    expect(
      withAffectedVirtualModels(
        'This permanently deletes the "p1" provider configuration.',
        [auto, { name: 'Coder' }],
        line
      )
    ).toBe(
      'This permanently deletes the "p1" provider configuration. Virtual models affected: Auto, Coder. They are kept as-is; re-pick their models afterward.'
    );
    expect(withAffectedVirtualModels('base', [], line)).toBe('base');
    const zhLine = (names: string[]) => `受影响的虚拟模型：${names.join('、')}。`;
    expect(withAffectedVirtualModels('base', [auto, { name: 'Coder' }], zhLine)).toBe(
      'base 受影响的虚拟模型：Auto、Coder。'
    );
  });
});

describe('虚拟模型可用性', () => {
  it('按主模型判定；不接受虚拟模型的调用方视为 provider 缺失', () => {
    expect(modelUsability(autoRef, providers, ready, [auto])).toBe('usable');
    expect(modelUsability(autoRef, providers, ready)).toBe('provider-missing');
    expect(modelUsability(autoRef, providers, ready, [])).toBe('model-missing');
    expect(modelUsability(autoRef, providers, ready, [{ ...auto, enabled: false }])).toBe(
      'model-disabled'
    );
    expect(modelUsability(autoRef, [provider('p1', ['weak']), providers[1]!], ready, [auto])).toBe(
      'model-missing'
    );
  });

  it('会话与默认模型可解析到虚拟模型，默认模型校验不会把它洗掉', () => {
    expect(
      resolveChatModel({
        defaultModel: autoRef,
        providers,
        credentials: ready,
        virtualModels: [auto],
      })
    ).toMatchObject({ ...autoRef, source: 'default' });
    expect(
      assessDefaultModel({
        defaultModel: autoRef,
        providers,
        credentials: ready,
        virtualModels: [auto],
      }).status
    ).toBe('unchanged');
    // 虚拟模型条目没了：只标记不可用，不换成 p1/strong
    expect(
      assessDefaultModel({
        defaultModel: autoRef,
        providers,
        credentials: ready,
        virtualModels: [],
      })
    ).toEqual({ status: 'unavailable', defaultModel: autoRef, reason: 'model-missing' });
    // 主模型不可用：虚拟默认原样保留，原因取主模型的
    const primaryDown = providers.map((entry) =>
      entry.id === auto.primary.providerId ? { ...entry, enabled: false } : entry
    );
    expect(
      assessDefaultModel({
        defaultModel: autoRef,
        providers: primaryDown,
        credentials: ready,
        virtualModels: [auto],
      })
    ).toEqual({ status: 'unavailable', defaultModel: autoRef, reason: 'provider-disabled' });
  });
});

describe('parseVirtualClassifier', () => {
  const model = { providerId: 'p', modelId: 'fast' };

  it('用户设的时限照用并带上标记；越界收到 0.5–30s，不报错', () => {
    expect(
      parseVirtualClassifier({ source: 'judge', model, timeoutMs: 3000, timeoutSet: true })
    ).toEqual({ source: 'judge', model, timeoutMs: 3000, timeoutSet: true });
    expect(
      parseVirtualClassifier({ source: 'judge', model, timeoutMs: 100, timeoutSet: true })
    ).toMatchObject({ timeoutMs: 500, timeoutSet: true });
    expect(
      parseVirtualClassifier({ source: 'judge', model, timeoutMs: 60_000, timeoutSet: true })
    ).toMatchObject({ timeoutMs: 30_000, timeoutSet: true });
  });

  it.each([20_000, 30_000])('保留合法的 %i ms 时限', (timeoutMs) => {
    for (const source of ['judge', 'pi-classifier']) {
      expect(parseVirtualClassifier({ source, model, timeoutMs, timeoutSet: true })).toEqual({
        source,
        model,
        timeoutMs,
        timeoutSet: true,
      });
    }
  });

  it('旧配置没有标记；非 true 的标记视为未设置', () => {
    expect(parseVirtualClassifier({ source: 'judge', model, timeoutMs: 3000 })).toEqual({
      source: 'judge',
      model,
      timeoutMs: 3000,
    });
    expect(
      parseVirtualClassifier({ source: 'judge', model, timeoutMs: 3000, timeoutSet: 'yes' })
    ).not.toHaveProperty('timeoutSet');
  });
});

describe('classifierProviderFor', () => {
  it('按订阅账号、目录 id 或域名识别分类器 provider', () => {
    expect(classifierProviderFor({ oauthAccountKey: 'openrouter#2', baseUrl: '' })).toBe(
      'openrouter#2'
    );
    expect(classifierProviderFor({ oauthAccountKey: 'anthropic', baseUrl: '' })).toBeUndefined();
    expect(classifierProviderFor({ baseUrl: 'https://openrouter.ai/api/v1' })).toBe('openrouter');
    expect(classifierProviderFor({ baseUrl: 'https://ai-gateway.vercel.sh/v1' })).toBe(
      'vercel-ai-gateway'
    );
    expect(
      classifierProviderFor({ baseUrl: 'https://relay.test', catalogId: 'openrouter' })
    ).toBeUndefined();
    expect(classifierProviderFor({ baseUrl: 'https://opencode.ai/zen/v1' })).toBe('opencode');
    expect(classifierProviderFor({ baseUrl: 'https://evil-openrouter.ai.test' })).toBeUndefined();
    expect(classifierProviderFor({ baseUrl: 'not a url' })).toBeUndefined();
  });
});

describe('备用模型的排序', () => {
  const three = [
    { providerId: 'a', modelId: 'one' },
    { providerId: 'b', modelId: 'two' },
    { providerId: 'c', modelId: 'three' },
  ];

  it('备用模型上移/下移只交换相邻两项，其余顺序不动', () => {
    expect(moveFallback(three, 1, -1).map((ref) => ref.modelId)).toEqual(['two', 'one', 'three']);
    expect(moveFallback(three, 1, 1).map((ref) => ref.modelId)).toEqual(['one', 'three', 'two']);
    // 入参不被改写
    expect(three.map((ref) => ref.modelId)).toEqual(['one', 'two', 'three']);
  });

  it('首项上移、末项下移与越界索引都原样返回', () => {
    expect(moveFallback(three, 0, -1)).toBe(three);
    expect(moveFallback(three, 2, 1)).toBe(three);
    expect(moveFallback(three, -1, 1)).toBe(three);
    expect(moveFallback(three, 3, -1)).toBe(three);
    expect(moveFallback([], 0, 1)).toEqual([]);
  });
});

describe('自定义地址的 System One 分类器', () => {
  const gateway = { api: 'typesafe-system-one' as const, baseUrl: 'https://gw.example.test/v1/' };

  it('显式声明 System One 协议的条目不受域名白名单限制，按自身地址调用', () => {
    expect(classifierProviderFor(gateway)).toBe('typesafe');
    expect(classifierBaseUrlFor(gateway)).toBe('https://gw.example.test/v1');
  });

  it('官方地址与未填地址沿用 pi 内置地址，其它协议的中转地址仍不认', () => {
    expect(
      classifierBaseUrlFor({ api: 'typesafe-system-one', baseUrl: 'https://api.typesafe.ai/v1/' })
    ).toBeUndefined();
    expect(classifierProviderFor({ api: 'typesafe-system-one', baseUrl: '' })).toBe('typesafe');
    expect(classifierBaseUrlFor({ api: 'typesafe-system-one', baseUrl: '' })).toBeUndefined();
    expect(
      classifierProviderFor({ api: 'openai-completions', baseUrl: 'https://gw.example.test/v1' })
    ).toBeUndefined();
    expect(
      classifierProviderFor({ api: 'typesafe-system-one', baseUrl: 'not a url' })
    ).toBeUndefined();
    expect(
      classifierProviderFor({ api: 'typesafe-system-one', baseUrl: 'file:///etc/passwd' })
    ).toBeUndefined();
  });
});
