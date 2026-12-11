import { isClassifierOnlyProvider, type ProviderDefinition } from '@shared/providerCatalog';
import { availableProviderSetupMethods, type ProviderSetupMethod } from './providerSetup';

export type { ProviderSetupMethod } from './providerSetup';

export type ProviderSetupStep = 'picker' | 'configure';

export type ProviderSetupTarget = { kind: 'definition'; id: string } | { kind: 'agy' };

export const PRIMARY_PROVIDER_SETUP_IDS = [
  '__custom',
  'anthropic',
  'openai',
  'cursor',
  'google',
  'xai',
  'deepseek',
  'openrouter',
] as const;

export interface ProviderSetupSearchMatches {
  definitions: ProviderDefinition[];
  showAgy: boolean;
}

export type ProviderSetupCatalogPartition =
  | {
      primary: ProviderDefinition[];
      more: ProviderDefinition[];
      showAgyInMore: true;
      matches: null;
    }
  | {
      primary: [];
      more: [];
      showAgyInMore: false;
      matches: ProviderSetupSearchMatches;
    };

const PRIMARY_RANK = new Map<string, number>(
  PRIMARY_PROVIDER_SETUP_IDS.map((id, index) => [id, index])
);

const AGY_SEARCH_TERMS = [
  'agy',
  'agy cli',
  'agy cli (experimental)',
  'local cli',
  'cli',
  'Uses the agy already signed in on this machine',
] as const;

export function orderProviderSetupDefinitions(
  definitions: readonly ProviderDefinition[]
): ProviderDefinition[] {
  const primarySlots: ProviderDefinition[] = [];
  const rest: ProviderDefinition[] = [];

  for (const definition of definitions) {
    if (PRIMARY_RANK.has(definition.id)) {
      primarySlots.push(definition);
    } else {
      rest.push(definition);
    }
  }

  primarySlots.sort(
    (left, right) =>
      (PRIMARY_RANK.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
      (PRIMARY_RANK.get(right.id) ?? Number.MAX_SAFE_INTEGER)
  );

  return [...primarySlots, ...rest];
}

function definitionMatchesQuery(
  definition: ProviderDefinition,
  normalizedQuery: string,
  translateLabel: (label: string) => string
): boolean {
  const methods = availableProviderSetupMethods(definition);
  const fields: string[] = [definition.id, definition.label, translateLabel(definition.label)];
  if (definition.oauthProviderId) fields.push(definition.oauthProviderId);
  if (methods.includes('oauth')) {
    fields.push('oauth', 'subscription', translateLabel('Subscription'));
  }
  if (methods.includes('api-key')) {
    fields.push('api-key', 'api key', translateLabel('API Key'));
  }
  if (isClassifierOnlyProvider({ catalogId: definition.id })) {
    fields.push(
      'Classification only, not for chat',
      translateLabel('Classification only, not for chat')
    );
  }
  return fields.some((field) => field.toLowerCase().includes(normalizedQuery));
}

function agyMatchesQuery(
  normalizedQuery: string,
  translateLabel: (label: string) => string
): boolean {
  const fields = [
    ...AGY_SEARCH_TERMS,
    translateLabel('agy cli (experimental)'),
    translateLabel('Local CLI'),
    translateLabel('Uses the agy already signed in on this machine'),
  ];
  return fields.some((field) => field.toLowerCase().includes(normalizedQuery));
}

export function partitionProviderSetupCatalog(
  definitions: readonly ProviderDefinition[],
  query: string,
  translateLabel: (label: string) => string = (label) => label
): ProviderSetupCatalogPartition {
  const ordered = orderProviderSetupDefinitions(definitions);
  const normalizedQuery = query.trim().toLowerCase();

  if (normalizedQuery) {
    return {
      primary: [],
      more: [],
      showAgyInMore: false,
      matches: {
        definitions: ordered.filter((definition) =>
          definitionMatchesQuery(definition, normalizedQuery, translateLabel)
        ),
        showAgy: agyMatchesQuery(normalizedQuery, translateLabel),
      },
    };
  }

  const curatedPrimary = ordered.filter((definition) => PRIMARY_RANK.has(definition.id));
  if (curatedPrimary.length > 0) {
    const primary = curatedPrimary.slice(0, PRIMARY_PROVIDER_SETUP_IDS.length);
    const primaryIds = new Set(primary.map((definition) => definition.id));
    return {
      primary,
      more: ordered.filter((definition) => !primaryIds.has(definition.id)),
      showAgyInMore: true,
      matches: null,
    };
  }

  return {
    primary: ordered.slice(0, PRIMARY_PROVIDER_SETUP_IDS.length),
    more: ordered.slice(PRIMARY_PROVIDER_SETUP_IDS.length),
    showAgyInMore: true,
    matches: null,
  };
}

export function resolveProviderSetupTarget(
  current: ProviderSetupTarget | null,
  definitions: readonly ProviderDefinition[],
  options: { allowAgy?: boolean } = {}
): ProviderSetupTarget | null {
  const allowAgy = options.allowAgy ?? true;
  if (current) {
    if (
      current.kind === 'definition' &&
      definitions.some((definition) => definition.id === current.id)
    ) {
      return current;
    }
    if (current.kind === 'agy' && allowAgy) {
      return current;
    }
  }
  const first = definitions[0];
  if (first) return { kind: 'definition', id: first.id };
  if (allowAgy) return { kind: 'agy' };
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
