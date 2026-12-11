import type { ProviderDefinition } from '@shared/providerCatalog';
import { availableProviderSetupMethods, type ProviderSetupMethod } from './providerSetup';

export type { ProviderSetupMethod } from './providerSetup';

export type ProviderSetupFilter = 'all' | 'oauth' | 'api-key' | 'cli';

export type ProviderSetupTarget = { kind: 'definition'; id: string } | { kind: 'agy' };

export type ProviderSetupFilterCounts = Record<ProviderSetupFilter, number>;

export interface FilteredProviderSetupCatalog {
  definitions: ProviderDefinition[];
  showAgy: boolean;
}

const AGY_SEARCH_TERMS = [
  'agy',
  'agy cli',
  'agy cli (experimental)',
  'local cli',
  'cli',
  'Uses the agy already signed in on this machine',
] as const;

export function countProviderSetupFilters(
  definitions: readonly ProviderDefinition[]
): ProviderSetupFilterCounts {
  const counts: ProviderSetupFilterCounts = {
    all: definitions.length + 1,
    oauth: 0,
    'api-key': 0,
    cli: 1,
  };
  for (const definition of definitions) {
    const methods = availableProviderSetupMethods(definition);
    if (methods.includes('oauth')) counts.oauth += 1;
    if (methods.includes('api-key')) counts['api-key'] += 1;
  }
  return counts;
}

function matchesFilter(definition: ProviderDefinition, filter: ProviderSetupFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'oauth':
      return availableProviderSetupMethods(definition).includes('oauth');
    case 'api-key':
      return availableProviderSetupMethods(definition).includes('api-key');
    case 'cli':
      return false;
    default: {
      const _exhaustive: never = filter;
      return _exhaustive;
    }
  }
}

function definitionMatchesQuery(
  definition: ProviderDefinition,
  normalizedQuery: string,
  translateLabel: (label: string) => string
): boolean {
  if (!normalizedQuery) return true;
  const methods = availableProviderSetupMethods(definition);
  const fields: string[] = [definition.id, definition.label, translateLabel(definition.label)];
  if (definition.oauthProviderId) fields.push(definition.oauthProviderId);
  if (methods.includes('oauth')) {
    fields.push('oauth', 'subscription', translateLabel('Subscription'));
  }
  if (methods.includes('api-key')) {
    fields.push('api-key', 'api key', translateLabel('API Key'));
  }
  return fields.some((field) => field.toLowerCase().includes(normalizedQuery));
}

function agyMatchesQuery(
  normalizedQuery: string,
  translateLabel: (label: string) => string
): boolean {
  if (!normalizedQuery) return true;
  const fields = [
    ...AGY_SEARCH_TERMS,
    translateLabel('agy cli (experimental)'),
    translateLabel('Local CLI'),
    translateLabel('Uses the agy already signed in on this machine'),
  ];
  return fields.some((field) => field.toLowerCase().includes(normalizedQuery));
}

export function filterProviderSetupCatalog(
  definitions: readonly ProviderDefinition[],
  query: string,
  filter: ProviderSetupFilter,
  translateLabel: (label: string) => string = (label) => label
): FilteredProviderSetupCatalog {
  const normalizedQuery = query.trim().toLowerCase();
  const filteredDefinitions = definitions.filter(
    (definition) =>
      matchesFilter(definition, filter) &&
      definitionMatchesQuery(definition, normalizedQuery, translateLabel)
  );
  const showAgy =
    (filter === 'all' || filter === 'cli') && agyMatchesQuery(normalizedQuery, translateLabel);
  return {
    definitions: filteredDefinitions,
    showAgy,
  };
}

export function resolveProviderSetupTarget(
  current: ProviderSetupTarget | null,
  filtered: FilteredProviderSetupCatalog
): ProviderSetupTarget | null {
  if (current) {
    if (
      current.kind === 'definition' &&
      filtered.definitions.some((definition) => definition.id === current.id)
    ) {
      return current;
    }
    if (current.kind === 'agy' && filtered.showAgy) {
      return current;
    }
  }
  const first = filtered.definitions[0];
  if (first) return { kind: 'definition', id: first.id };
  if (filtered.showAgy) return { kind: 'agy' };
  return null;
}

export function resolveProviderSetupMethod(
  definition: ProviderDefinition,
  preferred: ProviderSetupMethod | null = null
): ProviderSetupMethod | null {
  const methods = availableProviderSetupMethods(definition);
  if (preferred && methods.includes(preferred)) return preferred;
  return methods[0] ?? null;
}
