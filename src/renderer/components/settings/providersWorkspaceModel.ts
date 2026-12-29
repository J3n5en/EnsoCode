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

export type ModelCenterTab = 'providers' | 'features' | 'virtual' | 'subagents';

export type ProviderListFilter = 'all' | 'oauth' | 'api';

export type ProviderDetailTarget = { kind: 'provider'; id: string } | { kind: 'agy' };

export type ProviderInspectorTab = 'models' | 'config';

export type ModelCenterReveal =
  | { tab: 'providers'; detail?: ProviderDetailTarget; providerTab?: ProviderInspectorTab }
  | { tab: 'features' }
  | { tab: 'virtual'; virtualId?: string }
  | { tab: 'subagents' };

export interface FilteredProviderList {
  providers: ModelProvider[];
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
  'providers.composer-intent-prediction',
  'providers.toolBatchLabelModel',
  'providers.intentPredictionModel',
  'providers.classifier-model',
  'providers.classifier-timeout',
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

const VIRTUAL_LIST_ROW_ID = 'providers.virtual-models';

const VIRTUAL_FIELD_ROW_IDS = new Set([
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
  'providers.agy-takeover-tools',
]);

const PROVIDER_PROXY_ROW_IDS = new Set([
  'providers.advanced',
  'providers.proxy',
  'providers.proxy-url',
]);

const PROVIDER_LIST_ROW_IDS = new Set([
  'providers.providers',
  'providers.create-chatgpt-account-pool',
]);

const REQUEST_HEADERS_ROW_ID = 'providers.request-headers';

const AGY_KEYWORDS = [
  'agy',
  'agy cli',
  'agy cli (experimental)',
  'acp',
  'experimental',
  'local cli',
];

export function countProviderListFilters(
  providers: readonly ModelProvider[],
  agyAdded = false
): Record<ProviderListFilter, number> {
  let oauth = 0;
  let api = 0;
  for (const provider of providers) {
    if (provider.oauthAccountKey) oauth += 1;
    else api += 1;
  }
  return {
    all: providers.length + (agyAdded ? 1 : 0),
    oauth,
    api,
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

export function filterProviderList(input: {
  providers: readonly ModelProvider[];
  oauthInfos: readonly OauthProviderInfo[];
  query: string;
  filter: ProviderListFilter;
  agyAdded?: boolean;
}): FilteredProviderList {
  const query = input.query.trim().toLowerCase();
  const { filter } = input;

  const providers = input.providers.filter((provider) => {
    if (filter === 'oauth' && !provider.oauthAccountKey) return false;
    if (filter === 'api' && provider.oauthAccountKey) return false;
    return providerMatchesQuery(provider, input.oauthInfos, query);
  });

  const showAgy =
    filter === 'all' &&
    Boolean(input.agyAdded) &&
    (!query || AGY_KEYWORDS.some((kw) => kw.includes(query)));

  return {
    providers,
    groups: groupProviders(providers, input.oauthInfos),
    showAgy,
  };
}

function supportsRequestHeaders(provider: ModelProvider): boolean {
  return (
    !provider.oauthAccountKey && provider.api !== 'cursor-sdk' && provider.catalogId !== 'cursor'
  );
}

export function resolveModelCenterReveal(
  rowId: string | null | undefined,
  providers: readonly ModelProvider[],
  virtualModels: readonly VirtualModelEntry[],
  agyAdded: boolean
): ModelCenterReveal | null {
  if (!rowId) return null;
  if (FEATURE_ROW_IDS.has(rowId)) return { tab: 'features' };
  if (SUBAGENT_ROW_IDS.has(rowId)) return { tab: 'subagents' };
  if (rowId === VIRTUAL_LIST_ROW_ID) return { tab: 'virtual' };
  if (VIRTUAL_FIELD_ROW_IDS.has(rowId)) {
    const first = virtualModels[0];
    return first ? { tab: 'virtual', virtualId: first.id } : { tab: 'virtual' };
  }
  if (AGY_ROW_IDS.has(rowId)) {
    return agyAdded ? { tab: 'providers', detail: { kind: 'agy' } } : null;
  }

  if (rowId === REQUEST_HEADERS_ROW_ID) {
    const match = providers.find(supportsRequestHeaders) ?? providers[0];
    return match
      ? { tab: 'providers', detail: { kind: 'provider', id: match.id }, providerTab: 'config' }
      : null;
  }
  if (PROVIDER_PROXY_ROW_IDS.has(rowId)) {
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
    return match
      ? { tab: 'providers', detail: { kind: 'provider', id: match.id }, providerTab: 'config' }
      : null;
  }

  if (PROVIDER_LIST_ROW_IDS.has(rowId)) return { tab: 'providers' };

  if (rowId.startsWith('providers.')) {
    const providerId = rowId.slice('providers.'.length);
    if (providers.some((provider) => provider.id === providerId)) {
      return { tab: 'providers', detail: { kind: 'provider', id: providerId } };
    }
  }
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
