import type { ModelProvider, OauthProviderInfo } from '@shared/types';
import type { VirtualModelEntry } from '@shared/virtualModels';
import { describe, expect, it } from 'vitest';
import {
  countProviderWorkspaceFilters,
  enabledModelStats,
  filterProviderWorkspace,
  isSameProviderTarget,
  type ProviderMasterTarget,
  resolveProviderTargetForRowId,
  resolveSelectedProviderTarget,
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

describe('countProviderWorkspaceFilters', () => {
  it('counts all, oauth, api, virtual including optional agy entry', () => {
    expect(countProviderWorkspaceFilters(allProviders, virtualModels, false)).toEqual({
      all: 5,
      oauth: 2,
      api: 2,
      virtual: 1,
    });
    expect(countProviderWorkspaceFilters(allProviders, virtualModels, true)).toEqual({
      all: 6,
      oauth: 2,
      api: 2,
      virtual: 1,
    });
    expect(countProviderWorkspaceFilters([], [], false)).toEqual({
      all: 0,
      oauth: 0,
      api: 0,
      virtual: 0,
    });
  });
});

describe('filterProviderWorkspace', () => {
  it('partitions entries by filter pill', () => {
    const all = filterProviderWorkspace({
      providers: allProviders,
      virtualModels,
      agyAdded: true,
      oauthInfos,
      query: '',
      filter: 'all',
    });
    expect(all.showFeatures).toBe(true);
    expect(all.showSubagents).toBe(true);
    expect(all.showAgy).toBe(true);
    expect(all.virtualModels.map((entry) => entry.id)).toEqual(['vm-auto']);
    expect(all.groups.flatMap((group) => group.providers.map((p) => p.id))).toHaveLength(4);

    const oauthOnly = filterProviderWorkspace({
      providers: allProviders,
      virtualModels,
      agyAdded: true,
      oauthInfos,
      query: '',
      filter: 'oauth',
    });
    expect(oauthOnly.showFeatures).toBe(false);
    expect(oauthOnly.showSubagents).toBe(false);
    expect(oauthOnly.showAgy).toBe(false);
    expect(oauthOnly.virtualModels).toEqual([]);
    expect(oauthOnly.groups.flatMap((group) => group.providers.map((p) => p.id))).toEqual([
      'pool-gpt',
      'sub-claude',
    ]);

    const apiOnly = filterProviderWorkspace({
      providers: allProviders,
      virtualModels,
      agyAdded: true,
      oauthInfos,
      query: '',
      filter: 'api',
    });
    expect(apiOnly.groups.flatMap((group) => group.providers.map((p) => p.id))).toEqual([
      'api-ds',
      'cls-ts',
    ]);

    const virtualOnly = filterProviderWorkspace({
      providers: allProviders,
      virtualModels,
      agyAdded: true,
      oauthInfos,
      query: '',
      filter: 'virtual',
    });
    expect(virtualOnly.groups).toEqual([]);
    expect(virtualOnly.virtualModels.map((entry) => entry.id)).toEqual(['vm-auto']);
  });

  it('matches across provider names, vendor labels, baseUrl, account emails, model ids, virtual names, and strategy keywords', () => {
    const run = (query: string) =>
      filterProviderWorkspace({
        providers: allProviders,
        virtualModels,
        agyAdded: true,
        oauthInfos,
        query,
        filter: 'all',
      });

    expect(run('ALICE@ACME.DEV').groups.flatMap((g) => g.providers.map((p) => p.id))).toEqual([
      'sub-claude',
    ]);
    expect(run('team@acme.dev').groups.flatMap((g) => g.providers.map((p) => p.id))).toEqual([
      'pool-gpt',
    ]);
    expect(run('api.deepseek.com').groups.flatMap((g) => g.providers.map((p) => p.id))).toEqual([
      'api-ds',
    ]);
    expect(run('Claude').groups.flatMap((g) => g.providers.map((p) => p.id))).toEqual([
      'sub-claude',
    ]);
    expect(run('jev-latest').groups.flatMap((g) => g.providers.map((p) => p.id))).toEqual([
      'cls-ts',
    ]);
    expect(run('gpt-5-codex').groups.flatMap((g) => g.providers.map((p) => p.id))).toEqual([
      'pool-gpt',
    ]);
    expect(run('Smart Auto').virtualModels.map((entry) => entry.id)).toEqual(['vm-auto']);
    expect(run('failover').groups.flatMap((g) => g.providers.map((p) => p.id))).toEqual([
      'pool-gpt',
    ]);

    const commitHit = run('git commit');
    expect(commitHit.showFeatures).toBe(true);
    expect(commitHit.showSubagents).toBe(false);
    expect(commitHit.groups).toEqual([]);

    const subagentHit = run('coworker');
    expect(subagentHit.showSubagents).toBe(true);
    expect(subagentHit.showFeatures).toBe(false);

    const agyHit = run('acp');
    expect(agyHit.showAgy).toBe(true);
    expect(agyHit.groups).toEqual([]);
  });
});

describe('resolveProviderTargetForRowId', () => {
  it.each([
    'providers.default-model',
    'providers.follow-last-selection',
    'providers.default-image-generation-model',
    'providers.conversation-title-summary',
    'providers.titleSummaryModel',
    'providers.tool-batch-label',
    'providers.assistant-approval-model',
    'providers.auto-manage-approvals',
    'providers.models-used-by-features',
    'providers.gitCommit',
  ])('maps %s to features', (rowId) => {
    expect(resolveProviderTargetForRowId(rowId, allProviders, virtualModels, true)).toEqual({
      target: { kind: 'features' },
    });
  });

  it.each(['providers.let-the-agent-pick-subagent-models', 'providers.subagent-models-disabled'])(
    'maps %s to subagents',
    (rowId) => {
      expect(resolveProviderTargetForRowId(rowId, allProviders, virtualModels, true)).toEqual({
        target: { kind: 'subagents' },
      });
    }
  );

  it.each([
    'providers.virtual-models',
    'providers.name',
    'providers.primary-model',
    'providers.fast-model',
    'providers.fallback-models',
    'providers.difficulty-routing',
  ])('maps %s to the first virtual model when present, else null', (rowId) => {
    expect(resolveProviderTargetForRowId(rowId, allProviders, virtualModels, true)).toEqual({
      target: { kind: 'virtual', id: 'vm-auto' },
    });
    expect(resolveProviderTargetForRowId(rowId, allProviders, [], true)).toBeNull();
  });

  it.each(['providers.agy-cli', 'providers.agy-binary-path', 'providers.agy-skip-permissions'])(
    'maps %s to agy only when agyAdded is true',
    (rowId) => {
      expect(resolveProviderTargetForRowId(rowId, allProviders, virtualModels, true)).toEqual({
        target: { kind: 'agy' },
      });
      expect(resolveProviderTargetForRowId(rowId, allProviders, virtualModels, false)).toBeNull();
    }
  );

  it.each(['providers.advanced', 'providers.proxy', 'providers.proxy-url'])(
    'maps %s to the first non-pool provider on config tab, falling back to first provider',
    (rowId) => {
      expect(
        resolveProviderTargetForRowId(rowId, [poolProvider, oauthProvider, apiProvider], [], false)
      ).toEqual({
        target: { kind: 'provider', id: 'sub-claude' },
        tab: 'config',
      });
      expect(resolveProviderTargetForRowId(rowId, [poolProvider], [], false)).toEqual({
        target: { kind: 'provider', id: 'pool-gpt' },
        tab: 'config',
      });
      expect(resolveProviderTargetForRowId(rowId, [], [], false)).toBeNull();
    }
  );

  it('maps providers.proxy-url to a provider whose proxy URL row is actually rendered', () => {
    const customProxy = makeProvider({
      id: 'api-proxied',
      proxy: { mode: 'custom', url: 'http://127.0.0.1:7890' },
    });
    expect(
      resolveProviderTargetForRowId(
        'providers.proxy-url',
        [oauthProvider, apiProvider, customProxy],
        [],
        false
      )
    ).toEqual({ target: { kind: 'provider', id: 'api-proxied' }, tab: 'config' });
  });

  it('maps providers.request-headers to the first non-OAuth non-Cursor provider on config tab', () => {
    expect(
      resolveProviderTargetForRowId(
        'providers.request-headers',
        [poolProvider, oauthProvider, cursorProvider, apiProvider],
        [],
        false
      )
    ).toEqual({
      target: { kind: 'provider', id: 'api-ds' },
      tab: 'config',
    });
    expect(
      resolveProviderTargetForRowId(
        'providers.request-headers',
        [oauthProvider, cursorProvider],
        [],
        false
      )
    ).toEqual({
      target: { kind: 'provider', id: 'sub-claude' },
      tab: 'config',
    });
    expect(resolveProviderTargetForRowId('providers.request-headers', [], [], false)).toBeNull();
  });

  it('maps providers.<id> to matching provider and returns null for unknown rows', () => {
    expect(
      resolveProviderTargetForRowId('providers.api-ds', allProviders, virtualModels, false)
    ).toEqual({
      target: { kind: 'provider', id: 'api-ds' },
    });
    expect(
      resolveProviderTargetForRowId('providers.missing', allProviders, virtualModels, false)
    ).toBeNull();
    expect(resolveProviderTargetForRowId(null, allProviders, virtualModels, false)).toBeNull();
  });
});

describe('resolveSelectedProviderTarget', () => {
  it('preserves current target while it remains visible in filtered results', () => {
    const filtered = filterProviderWorkspace({
      providers: allProviders,
      virtualModels,
      agyAdded: true,
      oauthInfos,
      query: '',
      filter: 'all',
    });
    const current: ProviderMasterTarget = { kind: 'subagents' };
    expect(resolveSelectedProviderTarget(current, filtered, false)).toEqual(current);
  });

  it('follows fallback order: provider -> virtual -> agy -> features -> subagents -> null', () => {
    const withProvider = filterProviderWorkspace({
      providers: [apiProvider],
      virtualModels,
      agyAdded: true,
      oauthInfos,
      query: '',
      filter: 'all',
    });
    expect(resolveSelectedProviderTarget(null, withProvider, false)).toEqual({
      kind: 'provider',
      id: 'api-ds',
    });

    const virtualOnly = filterProviderWorkspace({
      providers: [apiProvider],
      virtualModels,
      agyAdded: false,
      oauthInfos,
      query: '',
      filter: 'virtual',
    });
    expect(
      resolveSelectedProviderTarget({ kind: 'provider', id: 'api-ds' }, virtualOnly, false)
    ).toEqual({
      kind: 'virtual',
      id: 'vm-auto',
    });

    const agyOnly = filterProviderWorkspace({
      providers: [apiProvider],
      virtualModels: [],
      agyAdded: true,
      oauthInfos,
      query: 'acp',
      filter: 'all',
    });
    expect(resolveSelectedProviderTarget(null, agyOnly, false)).toEqual({ kind: 'agy' });

    const featuresOnly = filterProviderWorkspace({
      providers: [apiProvider],
      virtualModels: [],
      agyAdded: false,
      oauthInfos,
      query: 'git commit',
      filter: 'all',
    });
    expect(resolveSelectedProviderTarget(null, featuresOnly, false)).toEqual({
      kind: 'features',
    });

    const subagentsOnly = filterProviderWorkspace({
      providers: [apiProvider],
      virtualModels: [],
      agyAdded: false,
      oauthInfos,
      query: 'coworker',
      filter: 'all',
    });
    expect(resolveSelectedProviderTarget(null, subagentsOnly, false)).toEqual({
      kind: 'subagents',
    });

    const emptySearch = filterProviderWorkspace({
      providers: [apiProvider],
      virtualModels: [],
      agyAdded: false,
      oauthInfos,
      query: 'does-not-exist',
      filter: 'all',
    });
    expect(resolveSelectedProviderTarget(null, emptySearch, false)).toBeNull();
  });

  it('shows empty state when preferEmptyState is true, but resolves matching routing targets when searching an empty workspace', () => {
    const emptyWorkspace = filterProviderWorkspace({
      providers: [],
      virtualModels: [],
      agyAdded: false,
      oauthInfos: [],
      query: '',
      filter: 'all',
    });
    expect(resolveSelectedProviderTarget(null, emptyWorkspace, true)).toBeNull();
    expect(resolveSelectedProviderTarget({ kind: 'features' }, emptyWorkspace, true)).toEqual({
      kind: 'features',
    });

    const commitQuery = filterProviderWorkspace({
      providers: [],
      virtualModels: [],
      agyAdded: false,
      oauthInfos: [],
      query: 'git commit',
      filter: 'all',
    });
    expect(resolveSelectedProviderTarget(null, commitQuery, false)).toEqual({ kind: 'features' });

    const coworkerQuery = filterProviderWorkspace({
      providers: [],
      virtualModels: [],
      agyAdded: false,
      oauthInfos: [],
      query: 'coworker',
      filter: 'all',
    });
    expect(resolveSelectedProviderTarget(null, coworkerQuery, false)).toEqual({
      kind: 'subagents',
    });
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

describe('isSameProviderTarget', () => {
  it('compares discriminated targets by kind and id', () => {
    expect(isSameProviderTarget({ kind: 'features' }, { kind: 'features' })).toBe(true);
    expect(isSameProviderTarget({ kind: 'provider', id: 'a' }, { kind: 'provider', id: 'a' })).toBe(
      true
    );
    expect(isSameProviderTarget({ kind: 'provider', id: 'a' }, { kind: 'provider', id: 'b' })).toBe(
      false
    );
    expect(isSameProviderTarget({ kind: 'virtual', id: 'a' }, { kind: 'provider', id: 'a' })).toBe(
      false
    );
    expect(isSameProviderTarget(null, null)).toBe(true);
    expect(isSameProviderTarget(null, { kind: 'agy' })).toBe(false);
  });
});
