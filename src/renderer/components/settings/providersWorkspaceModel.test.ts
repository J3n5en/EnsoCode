import type { ModelProvider, OauthProviderInfo } from '@shared/types';
import type { VirtualModelEntry } from '@shared/virtualModels';
import { describe, expect, it } from 'vitest';
import {
  countProviderListFilters,
  enabledModelStats,
  filterProviderList,
  resolveModelCenterReveal,
} from './providersWorkspaceModel';

const makeProvider = (over: Partial<ModelProvider> = {}): ModelProvider => ({
  id: 'p-1',
  name: 'OpenAI API',
  api: 'openai-completions',
  apiKey: 'sk-test',
  baseUrl: 'https://api.openai.com/v1',
  enabled: true,
  models: [{ id: 'gpt-5', enabled: true }],
  ...over,
});

const oauthProvider: ModelProvider = makeProvider({
  id: 'sub-claude',
  name: 'Anthropic (alice@acme.dev)',
  api: 'anthropic-messages',
  apiKey: '',
  baseUrl: '',
  oauthAccountKey: 'anthropic',
  models: [],
});

const poolProvider: ModelProvider = makeProvider({
  id: 'pool-gpt',
  name: 'ChatGPT (automatic failover)',
  api: 'openai-completions',
  apiKey: '',
  baseUrl: '',
  oauthAccountKey: 'openai-codex',
  oauthAccountPool: { accountKeys: ['openai-codex', 'openai-codex#2'] },
  models: [],
});

const cursorProvider: ModelProvider = makeProvider({
  id: 'cursor-1',
  name: 'Cursor',
  catalogId: 'cursor',
  api: 'cursor-sdk',
  baseUrl: 'https://api.cursor.com',
  models: [{ id: 'composer-2.5', enabled: true }],
});

const apiProvider: ModelProvider = makeProvider({
  id: 'api-ds',
  name: 'DeepSeek Direct',
  api: 'openai-completions',
  baseUrl: 'https://api.deepseek.com/v1',
  models: [
    { id: 'deepseek-reasoner', label: 'R1', enabled: true },
    { id: 'deepseek-chat', enabled: false },
  ],
});

const classifierProvider: ModelProvider = makeProvider({
  id: 'cls-ts',
  name: 'TypeSafe',
  catalogId: 'typesafe',
  api: 'typesafe-system-one',
  baseUrl: 'https://api.typesafe.ai/v1',
  models: [{ id: 'jev-latest', enabled: true }],
});

const oauthInfos: OauthProviderInfo[] = [
  {
    id: 'anthropic',
    name: 'Claude',
    supportsMultipleAccounts: true,
    accounts: [{ key: 'anthropic', providerId: 'anthropic', email: 'alice@acme.dev', plan: 'max' }],
    models: ['claude-opus-4-6'],
  },
  {
    id: 'openai-codex',
    name: 'ChatGPT',
    supportsMultipleAccounts: true,
    accounts: [
      { key: 'openai-codex', providerId: 'openai-codex', email: 'bob@acme.dev', plan: 'plus' },
      { key: 'openai-codex#2', providerId: 'openai-codex', email: 'team@acme.dev', plan: 'pro' },
    ],
    models: ['gpt-5-codex'],
  },
];

const virtualModels: VirtualModelEntry[] = [
  {
    id: 'vm-auto',
    name: 'Smart Auto',
    enabled: true,
    primary: { providerId: 'api-ds', modelId: 'deepseek-reasoner' },
    fast: { providerId: 'api-ds', modelId: 'deepseek-chat' },
    fallbacks: [{ providerId: 'sub-claude', modelId: 'claude-opus-4-6' }],
  },
];

const allProviders = [oauthProvider, poolProvider, apiProvider, classifierProvider];

describe('countProviderListFilters', () => {
  it('counts all, oauth, and api providers with optional agy inclusion', () => {
    expect(countProviderListFilters(allProviders)).toEqual({
      all: 4,
      oauth: 2,
      api: 2,
    });
    expect(countProviderListFilters(allProviders, true)).toEqual({
      all: 5,
      oauth: 2,
      api: 2,
    });
    expect(countProviderListFilters([])).toEqual({
      all: 0,
      oauth: 0,
      api: 0,
    });
  });
});

describe('filterProviderList', () => {
  it('partitions entries by filter pill and exposes showAgy only on all filter', () => {
    const all = filterProviderList({
      providers: allProviders,
      oauthInfos,
      query: '',
      filter: 'all',
      agyAdded: true,
    });
    expect(all.showAgy).toBe(true);
    expect(all.providers).toHaveLength(4);
    expect(all.groups.flatMap((group) => group.providers.map((p) => p.id))).toHaveLength(4);

    const oauthOnly = filterProviderList({
      providers: allProviders,
      oauthInfos,
      query: '',
      filter: 'oauth',
      agyAdded: true,
    });
    expect(oauthOnly.showAgy).toBe(false);
    expect(oauthOnly.providers.map((p) => p.id)).toEqual(['sub-claude', 'pool-gpt']);
    expect(oauthOnly.groups.flatMap((group) => group.providers.map((p) => p.id))).toEqual([
      'pool-gpt',
      'sub-claude',
    ]);

    const apiOnly = filterProviderList({
      providers: allProviders,
      oauthInfos,
      query: '',
      filter: 'api',
      agyAdded: true,
    });
    expect(apiOnly.showAgy).toBe(false);
    expect(apiOnly.groups.flatMap((group) => group.providers.map((p) => p.id))).toEqual([
      'api-ds',
      'cls-ts',
    ]);
  });

  it('matches across provider names, vendor labels, baseUrl, account emails, model ids, strategy keywords, and agy', () => {
    const run = (query: string) =>
      filterProviderList({
        providers: allProviders,
        oauthInfos,
        query,
        filter: 'all',
        agyAdded: true,
      });

    expect(run('ALICE@ACME.DEV').providers.map((p) => p.id)).toEqual(['sub-claude']);
    expect(run('team@acme.dev').providers.map((p) => p.id)).toEqual(['pool-gpt']);
    expect(run('api.deepseek.com').providers.map((p) => p.id)).toEqual(['api-ds']);
    expect(run('Claude').providers.map((p) => p.id)).toEqual(['sub-claude']);
    expect(run('jev-latest').providers.map((p) => p.id)).toEqual(['cls-ts']);
    expect(run('gpt-5-codex').providers.map((p) => p.id)).toEqual(['pool-gpt']);
    expect(run('failover').providers.map((p) => p.id)).toEqual(['pool-gpt']);

    const agyHit = run('acp');
    expect(agyHit.showAgy).toBe(true);
    expect(agyHit.providers).toEqual([]);
    expect(agyHit.groups).toEqual([]);

    expect(
      filterProviderList({
        providers: allProviders,
        oauthInfos,
        query: 'acp',
        filter: 'all',
        agyAdded: false,
      }).showAgy
    ).toBe(false);
  });
});

describe('resolveModelCenterReveal', () => {
  it.each([
    'providers.default-model',
    'providers.follow-last-selection',
    'providers.default-image-generation-model',
    'providers.conversation-title-summary',
    'providers.titleSummaryModel',
    'providers.tool-batch-label',
    'providers.composer-intent-prediction',
    'providers.toolBatchLabelModel',
    'providers.intentPredictionModel',
    'providers.classifier-model',
    'providers.classifier-timeout',
    'providers.assistant-approval-model',
    'providers.auto-manage-approvals',
    'providers.models-used-by-features',
    'providers.gitCommit',
  ])('maps %s to features tab', (rowId) => {
    expect(resolveModelCenterReveal(rowId, allProviders, virtualModels, true)).toEqual({
      tab: 'features',
    });
  });

  it.each(['providers.let-the-agent-pick-subagent-models', 'providers.subagent-models-disabled'])(
    'maps %s to subagents tab',
    (rowId) => {
      expect(resolveModelCenterReveal(rowId, allProviders, virtualModels, true)).toEqual({
        tab: 'subagents',
      });
    }
  );

  it('maps providers.virtual-models to virtual tab list even when empty', () => {
    expect(
      resolveModelCenterReveal('providers.virtual-models', allProviders, virtualModels, true)
    ).toEqual({ tab: 'virtual' });
    expect(resolveModelCenterReveal('providers.virtual-models', allProviders, [], true)).toEqual({
      tab: 'virtual',
    });
  });

  it.each([
    'providers.name',
    'providers.primary-model',
    'providers.fast-model',
    'providers.fallback-models',
    'providers.difficulty-routing',
  ])('maps %s to first virtual model detail when present, else virtual tab', (rowId) => {
    expect(resolveModelCenterReveal(rowId, allProviders, virtualModels, true)).toEqual({
      tab: 'virtual',
      virtualId: 'vm-auto',
    });
    expect(resolveModelCenterReveal(rowId, allProviders, [], true)).toEqual({
      tab: 'virtual',
    });
  });

  it.each([
    'providers.agy-cli',
    'providers.agy-binary-path',
    'providers.agy-skip-permissions',
    'providers.agy-takeover-tools',
  ])('maps %s to agy detail only when agyAdded is true', (rowId) => {
    expect(resolveModelCenterReveal(rowId, allProviders, virtualModels, true)).toEqual({
      tab: 'providers',
      detail: { kind: 'agy' },
    });
    expect(resolveModelCenterReveal(rowId, allProviders, virtualModels, false)).toBeNull();
  });

  it.each(['providers.advanced', 'providers.proxy', 'providers.proxy-url'])(
    'maps %s to first non-pool provider on config tab, falling back to first provider',
    (rowId) => {
      expect(
        resolveModelCenterReveal(rowId, [poolProvider, oauthProvider, apiProvider], [], false)
      ).toEqual({
        tab: 'providers',
        detail: { kind: 'provider', id: 'sub-claude' },
        providerTab: 'config',
      });
      expect(resolveModelCenterReveal(rowId, [poolProvider], [], false)).toEqual({
        tab: 'providers',
        detail: { kind: 'provider', id: 'pool-gpt' },
        providerTab: 'config',
      });
      expect(resolveModelCenterReveal(rowId, [], [], false)).toBeNull();
    }
  );

  it('maps providers.proxy-url to a provider with custom proxy mode when present', () => {
    const customProxy = makeProvider({
      id: 'api-proxied',
      proxy: { mode: 'custom', url: 'http://127.0.0.1:7890' },
    });
    expect(
      resolveModelCenterReveal(
        'providers.proxy-url',
        [oauthProvider, apiProvider, customProxy],
        [],
        false
      )
    ).toEqual({
      tab: 'providers',
      detail: { kind: 'provider', id: 'api-proxied' },
      providerTab: 'config',
    });
  });

  it('maps providers.request-headers to first non-OAuth non-Cursor provider on config tab', () => {
    expect(
      resolveModelCenterReveal(
        'providers.request-headers',
        [poolProvider, oauthProvider, cursorProvider, apiProvider],
        [],
        false
      )
    ).toEqual({
      tab: 'providers',
      detail: { kind: 'provider', id: 'api-ds' },
      providerTab: 'config',
    });
    expect(
      resolveModelCenterReveal(
        'providers.request-headers',
        [oauthProvider, cursorProvider],
        [],
        false
      )
    ).toEqual({
      tab: 'providers',
      detail: { kind: 'provider', id: 'sub-claude' },
      providerTab: 'config',
    });
    expect(resolveModelCenterReveal('providers.request-headers', [], [], false)).toBeNull();
  });

  it('maps providers.<id> to provider detail and returns null for unknown rows', () => {
    expect(
      resolveModelCenterReveal('providers.api-ds', allProviders, virtualModels, false)
    ).toEqual({
      tab: 'providers',
      detail: { kind: 'provider', id: 'api-ds' },
    });
    expect(
      resolveModelCenterReveal('providers.missing', allProviders, virtualModels, false)
    ).toBeNull();
    expect(resolveModelCenterReveal(null, allProviders, virtualModels, false)).toBeNull();
  });
});

describe('enabledModelStats', () => {
  it('counts enabled providers and materialized enabled models while skipping disabled entries', () => {
    const disabledProvider = makeProvider({
      id: 'off',
      enabled: false,
      models: [{ id: 'm1', enabled: true }],
    });
    const materialized: ModelProvider[] = [
      {
        ...oauthProvider,
        models: [
          { id: 'claude-opus-4-6' },
          { id: 'claude-haiku-4-5', enabled: false },
          { id: 'claude-sonnet-4-6', enabled: true },
        ],
      },
      apiProvider,
      disabledProvider,
    ];
    expect(enabledModelStats([oauthProvider, apiProvider, disabledProvider], materialized)).toEqual(
      {
        enabledProviders: 2,
        enabledModels: 3,
      }
    );
  });
});
