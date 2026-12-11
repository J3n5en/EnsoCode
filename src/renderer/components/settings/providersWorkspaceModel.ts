import { isClassifierOnlyProvider } from '@shared/providerCatalog';
import {
  CUSTOM_VENDOR_ID,
  groupProviders,
  type ProviderGroup,
  vendorLabel,
  vendorOf,
} from '@shared/providerGroups';
import { normalizeProviderProxy } from '@shared/providers/providerProxy';
import type { ModelProvider, OauthProviderInfo } from '@shared/types';
import type { VirtualModelEntry } from '@shared/virtualModels';

export type ProviderWorkspaceFilter = 'all' | 'oauth' | 'api' | 'virtual';

export type ProviderMasterTarget =
  | { kind: 'features' }
  | { kind: 'subagents' }
  | { kind: 'virtual'; id: string }
  | { kind: 'provider'; id: string }
  | { kind: 'agy' };

export type ProviderInspectorTab = 'models' | 'config';

export interface ResolvedProviderRowTarget {
  target: ProviderMasterTarget;
  tab?: ProviderInspectorTab;
}

export interface FilteredProviderWorkspace {
  showFeatures: boolean;
  showSubagents: boolean;
  virtualModels: VirtualModelEntry[];
  groups: ProviderGroup[];
  showAgy: boolean;
}

const FEATURE_ROW_IDS = new Set([
  'providers.default-model',
  'providers.follow-last-selection',
  'providers.default-image-generation-model',
  'providers.conversation-title-summary',
  'providers.titleSummaryModel',
  'providers.tool-batch-label',
  'providers.assistant-approval-model',
  'providers.auto-manage-approvals',
  'providers.auto-allow-threshold',
  'providers.models-used-by-features',
  'providers.gitCommit',
  'providers.gitCommitModel',
  'providers.gitCommitPrompt',
]);

const SUBAGENT_ROW_IDS = new Set([
  'providers.let-the-agent-pick-subagent-models',
  'providers.subagent-models-disabled',
]);

const VIRTUAL_ROW_IDS = new Set([
  'providers.virtual-models',
  'providers.name',
  'providers.primary-model',
  'providers.fast-model',
  'providers.fallback-models',
  'providers.difficulty-routing',
]);

const AGY_ROW_IDS = new Set([
  'providers.agy-cli',
  'providers.agy-binary-path',
  'providers.agy-skip-permissions',
]);

const PROVIDER_PROXY_ROW_IDS = new Set([
  'providers.advanced',
  'providers.proxy',
  'providers.proxy-url',
]);

const REQUEST_HEADERS_ROW_ID = 'providers.request-headers';

const FEATURE_KEYWORDS = [
  'feature models',
  'models used by features',
  'defaults & routing',
  'default model',
  'follow last selection',
  'image generation',
  'title summary',
  'tool batch',
  'approval reviewer',
  'assistant approval',
  'git commit',
];

const SUBAGENT_KEYWORDS = [
  'subagent model pool',
  'subagent',
  'coworker',
  'defaults & routing',
  'fallback',
];

const AGY_KEYWORDS = ['agy', 'agy cli', 'acp', 'experimental', 'local cli'];

const VIRTUAL_KEYWORDS = ['virtual', 'routing', 'fallback', 'difficulty', 'classifier', 'auto'];

export function isSameProviderTarget(
  a: ProviderMasterTarget | null,
  b: ProviderMasterTarget | null
): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'features':
    case 'subagents':
    case 'agy':
      return true;
    case 'provider':
      return b.kind === 'provider' && a.id === b.id;
    case 'virtual':
      return b.kind === 'virtual' && a.id === b.id;
    default: {
      const _exhaustive: never = a;
      return _exhaustive;
    }
  }
}

export function countProviderWorkspaceFilters(
  providers: readonly ModelProvider[],
  virtualModels: readonly VirtualModelEntry[],
  agyAdded: boolean
): Record<ProviderWorkspaceFilter, number> {
  let oauth = 0;
  let api = 0;
  for (const provider of providers) {
    if (provider.oauthAccountKey) oauth += 1;
    else api += 1;
  }
  return {
    all: providers.length + virtualModels.length + (agyAdded ? 1 : 0),
    oauth,
    api,
    virtual: virtualModels.length,
  };
}

function matchesAny(fields: readonly (string | undefined)[], query: string): boolean {
  return fields.some((field) => field?.toLowerCase().includes(query));
}

function providerMatchesQuery(
  provider: ModelProvider,
  oauthInfos: readonly OauthProviderInfo[],
  query: string
): boolean {
  if (!query) return true;
  const vendorId = vendorOf(provider);
  const label = vendorId === CUSTOM_VENDOR_ID ? 'custom' : vendorLabel(vendorId, oauthInfos);
  const oauthInfo = oauthInfos.find((info) => info.id === vendorId);
  const accountEmails: string[] = [];
  const accountPlans: string[] = [];
  if (provider.oauthAccountPool) {
    for (const key of provider.oauthAccountPool.accountKeys) {
      accountEmails.push(key);
      const account = oauthInfo?.accounts.find((item) => item.key === key);
      if (account?.email) accountEmails.push(account.email);
      if (account?.plan) accountPlans.push(account.plan);
    }
  } else if (provider.oauthAccountKey) {
    const account = oauthInfo?.accounts.find((item) => item.key === provider.oauthAccountKey);
    if (account?.email) accountEmails.push(account.email);
    if (account?.plan) accountPlans.push(account.plan);
  }

  const strategyKeywords: string[] = [];
  if (provider.oauthAccountPool) strategyKeywords.push('pool', 'failover', 'subscription', 'oauth');
  else if (provider.oauthAccountKey) strategyKeywords.push('subscription', 'oauth');
  else strategyKeywords.push('api', 'api key');
  if (isClassifierOnlyProvider(provider)) strategyKeywords.push('classifier', 'classification');

  const fields: Array<string | undefined> = [
    provider.name,
    provider.id,
    provider.catalogId,
    provider.baseUrl,
    provider.api,
    provider.importedFrom,
    provider.oauthAccountKey,
    vendorId === CUSTOM_VENDOR_ID ? undefined : vendorId,
    label,
    ...accountEmails,
    ...accountPlans,
    ...strategyKeywords,
    ...provider.models.flatMap((model) => [model.id, model.label]),
    ...(provider.oauthAccountKey && oauthInfo ? oauthInfo.models : []),
  ];
  return matchesAny(fields, query);
}

function virtualModelMatchesQuery(entry: VirtualModelEntry, query: string): boolean {
  if (!query) return true;
  const fields: Array<string | undefined> = [
    entry.name,
    entry.id,
    entry.primary.modelId,
    entry.primary.providerId,
    entry.fast?.modelId,
    entry.fast?.providerId,
    entry.classifier?.source,
    entry.classifier?.model.modelId,
    ...entry.fallbacks.flatMap((ref) => [ref.modelId, ref.providerId]),
    ...VIRTUAL_KEYWORDS,
  ];
  return matchesAny(fields, query);
}

export function filterProviderWorkspace(input: {
  providers: readonly ModelProvider[];
  virtualModels: readonly VirtualModelEntry[];
  agyAdded: boolean;
  oauthInfos: readonly OauthProviderInfo[];
  query: string;
  filter: ProviderWorkspaceFilter;
}): FilteredProviderWorkspace {
  const query = input.query.trim().toLowerCase();
  const { filter } = input;

  const showFeatures =
    filter === 'all' && (!query || FEATURE_KEYWORDS.some((kw) => kw.includes(query)));
  const showSubagents =
    filter === 'all' && (!query || SUBAGENT_KEYWORDS.some((kw) => kw.includes(query)));
  const showAgy =
    filter === 'all' && input.agyAdded && (!query || AGY_KEYWORDS.some((kw) => kw.includes(query)));

  const virtualModels =
    filter === 'all' || filter === 'virtual'
      ? input.virtualModels.filter((entry) => virtualModelMatchesQuery(entry, query))
      : [];

  let groups: ProviderGroup[] = [];
  if (filter !== 'virtual') {
    const filteredProviders = input.providers.filter((provider) => {
      if (filter === 'oauth' && !provider.oauthAccountKey) return false;
      if (filter === 'api' && provider.oauthAccountKey) return false;
      return providerMatchesQuery(provider, input.oauthInfos, query);
    });
    groups = groupProviders(filteredProviders, input.oauthInfos);
  }

  return {
    showFeatures,
    showSubagents,
    virtualModels,
    groups,
    showAgy,
  };
}

function supportsRequestHeaders(provider: ModelProvider): boolean {
  return (
    !provider.oauthAccountKey && provider.api !== 'cursor-sdk' && provider.catalogId !== 'cursor'
  );
}

export function resolveProviderTargetForRowId(
  rowId: string | null | undefined,
  providers: readonly ModelProvider[],
  virtualModels: readonly VirtualModelEntry[],
  agyAdded: boolean
): ResolvedProviderRowTarget | null {
  if (!rowId) return null;
  if (FEATURE_ROW_IDS.has(rowId)) return { target: { kind: 'features' } };
  if (SUBAGENT_ROW_IDS.has(rowId)) return { target: { kind: 'subagents' } };
  if (VIRTUAL_ROW_IDS.has(rowId)) {
    return virtualModels[0] ? { target: { kind: 'virtual', id: virtualModels[0].id } } : null;
  }
  if (AGY_ROW_IDS.has(rowId)) return agyAdded ? { target: { kind: 'agy' } } : null;

  if (rowId === REQUEST_HEADERS_ROW_ID) {
    const match = providers.find(supportsRequestHeaders) ?? providers[0];
    return match ? { target: { kind: 'provider', id: match.id }, tab: 'config' } : null;
  }
  if (PROVIDER_PROXY_ROW_IDS.has(rowId)) {
    // 代理地址行只在自定义代理模式下渲染，优先落到真有这一行的服务商
    const customProxy =
      rowId === 'providers.proxy-url'
        ? providers.find(
            (provider) =>
              !provider.oauthAccountPool &&
              normalizeProviderProxy(provider.proxy)?.mode === 'custom'
          )
        : undefined;
    const match =
      customProxy ?? providers.find((provider) => !provider.oauthAccountPool) ?? providers[0];
    return match ? { target: { kind: 'provider', id: match.id }, tab: 'config' } : null;
  }

  if (rowId.startsWith('providers.')) {
    const providerId = rowId.slice('providers.'.length);
    if (providers.some((provider) => provider.id === providerId)) {
      return { target: { kind: 'provider', id: providerId } };
    }
  }
  return null;
}

function isTargetValidInFiltered(
  target: ProviderMasterTarget,
  filtered: FilteredProviderWorkspace
): boolean {
  switch (target.kind) {
    case 'features':
      return filtered.showFeatures;
    case 'subagents':
      return filtered.showSubagents;
    case 'agy':
      return filtered.showAgy;
    case 'virtual':
      return filtered.virtualModels.some((entry) => entry.id === target.id);
    case 'provider':
      return filtered.groups.some((group) =>
        group.providers.some((provider) => provider.id === target.id)
      );
    default: {
      const _exhaustive: never = target;
      return _exhaustive;
    }
  }
}

export function resolveSelectedProviderTarget(
  current: ProviderMasterTarget | null,
  filtered: FilteredProviderWorkspace,
  preferEmptyState = false
): ProviderMasterTarget | null {
  if (current !== null && isTargetValidInFiltered(current, filtered)) {
    return current;
  }
  const firstProvider = filtered.groups[0]?.providers[0];
  if (firstProvider) return { kind: 'provider', id: firstProvider.id };
  const firstVirtual = filtered.virtualModels[0];
  if (firstVirtual) return { kind: 'virtual', id: firstVirtual.id };
  if (filtered.showAgy) return { kind: 'agy' };
  if (preferEmptyState) return null;
  if (filtered.showFeatures) return { kind: 'features' };
  if (filtered.showSubagents) return { kind: 'subagents' };
  return null;
}

export function enabledModelStats(
  providers: readonly ModelProvider[],
  materializedProviders: readonly ModelProvider[]
): { enabledProviders: number; enabledModels: number } {
  const materializedById = new Map<string, ModelProvider>();
  for (const entry of materializedProviders) materializedById.set(entry.id, entry);

  let enabledProviders = 0;
  let enabledModels = 0;
  for (const provider of providers) {
    if (!provider.enabled) continue;
    enabledProviders += 1;
    const models = materializedById.get(provider.id)?.models ?? provider.models;
    for (const model of models) {
      if (model.enabled !== false) enabledModels += 1;
    }
  }
  return { enabledProviders, enabledModels };
}
