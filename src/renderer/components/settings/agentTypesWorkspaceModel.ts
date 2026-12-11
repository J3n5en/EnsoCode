import type { AgentTypeEntry } from '@shared/types';
import { BUILTIN_AGENT_TYPES } from '@shared/types/assets';

export type AgentTypeFilter = 'all' | 'builtin' | 'custom' | 'readonly';
export type AgentTypeEditorTab = 'general' | 'prompt' | 'abilities';

export const AGENT_TYPE_FILTERS: readonly AgentTypeFilter[] = [
  'all',
  'builtin',
  'custom',
  'readonly',
];

export const AGENT_TYPE_EDITOR_TABS: readonly AgentTypeEditorTab[] = [
  'general',
  'prompt',
  'abilities',
];

export type AgentTypeListItem =
  | { kind: 'general'; id: 'general' }
  | { kind: 'builtin'; id: string; builtin: Omit<AgentTypeEntry, 'id'> }
  | { kind: 'custom'; id: string; entry: AgentTypeEntry; overridesBuiltin: boolean };

export type AgentTypeDetailRoute =
  | { kind: 'list' }
  | { kind: 'item'; id: string }
  | { kind: 'create'; defaults?: Omit<AgentTypeEntry, 'id'> };

export type AgentTypeInspectorView =
  | { kind: 'general' }
  | { kind: 'builtin'; builtin: Omit<AgentTypeEntry, 'id'> }
  | { kind: 'custom'; entry: AgentTypeEntry; overridesBuiltin: boolean; tab: AgentTypeEditorTab }
  | { kind: 'create'; defaults?: Omit<AgentTypeEntry, 'id'>; tab: AgentTypeEditorTab };

function normalizedAgentTypeName(name: string): string {
  return name.trim().toLowerCase();
}

export function builtinAgentTypeId(name: string): string {
  return `builtin:${normalizedAgentTypeName(name)}`;
}

export function buildAgentTypeList(
  agentTypes: readonly AgentTypeEntry[],
  builtins: readonly Omit<AgentTypeEntry, 'id'>[] = BUILTIN_AGENT_TYPES
): AgentTypeListItem[] {
  const overriddenNames = new Set(agentTypes.map((entry) => normalizedAgentTypeName(entry.name)));
  const builtinNames = new Set(builtins.map((type) => normalizedAgentTypeName(type.name)));

  const general: AgentTypeListItem = { kind: 'general', id: 'general' };
  const visibleBuiltins: AgentTypeListItem[] = builtins
    .filter((type) => !overriddenNames.has(normalizedAgentTypeName(type.name)))
    .map((builtin) => ({
      kind: 'builtin',
      id: builtinAgentTypeId(builtin.name),
      builtin,
    }));
  const custom: AgentTypeListItem[] = agentTypes.map((entry) => ({
    kind: 'custom',
    id: entry.id,
    entry,
    overridesBuiltin: builtinNames.has(normalizedAgentTypeName(entry.name)),
  }));

  return [general, ...visibleBuiltins, ...custom];
}

function isReadonlyItem(item: AgentTypeListItem): boolean {
  switch (item.kind) {
    case 'general':
      return false;
    case 'builtin':
      return item.builtin.tools === 'readonly';
    case 'custom':
      return item.entry.tools === 'readonly';
    default: {
      const _exhaustive: never = item;
      return _exhaustive;
    }
  }
}

function matchesAgentTypeFilter(item: AgentTypeListItem, filter: AgentTypeFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'builtin':
      return item.kind === 'general' || item.kind === 'builtin';
    case 'custom':
      return item.kind === 'custom';
    case 'readonly':
      return isReadonlyItem(item);
    default: {
      const _exhaustive: never = filter;
      return _exhaustive;
    }
  }
}

function searchableFields(item: AgentTypeListItem): readonly string[] {
  switch (item.kind) {
    case 'general':
      return ['general', 'built-in', 'follows the conversation model, full toolset'];
    case 'builtin':
      return [item.builtin.name, item.builtin.description, item.builtin.systemPrompt];
    case 'custom':
      return [item.entry.name, item.entry.description, item.entry.systemPrompt];
    default: {
      const _exhaustive: never = item;
      return _exhaustive;
    }
  }
}

export function countAgentTypeFilters(
  items: readonly AgentTypeListItem[]
): Record<AgentTypeFilter, number> {
  let builtin = 0;
  let custom = 0;
  let readonlyCount = 0;

  for (const item of items) {
    if (item.kind === 'custom') custom += 1;
    else builtin += 1;
    if (isReadonlyItem(item)) readonlyCount += 1;
  }

  return {
    all: items.length,
    builtin,
    custom,
    readonly: readonlyCount,
  };
}

export function filterAgentTypeList(
  items: readonly AgentTypeListItem[],
  query: string,
  filter: AgentTypeFilter
): AgentTypeListItem[] {
  const normalized = query.trim().toLowerCase();
  return items.filter((item) => {
    if (!matchesAgentTypeFilter(item, filter)) return false;
    if (!normalized) return true;
    return searchableFields(item).some((field) => field.toLowerCase().includes(normalized));
  });
}

export function groupAgentTypeList(items: readonly AgentTypeListItem[]): {
  builtin: Extract<AgentTypeListItem, { kind: 'general' | 'builtin' }>[];
  custom: Extract<AgentTypeListItem, { kind: 'custom' }>[];
} {
  const builtin: Extract<AgentTypeListItem, { kind: 'general' | 'builtin' }>[] = [];
  const custom: Extract<AgentTypeListItem, { kind: 'custom' }>[] = [];

  for (const item of items) {
    switch (item.kind) {
      case 'general':
      case 'builtin':
        builtin.push(item);
        break;
      case 'custom':
        custom.push(item);
        break;
      default: {
        const _exhaustive: never = item;
        void _exhaustive;
      }
    }
  }

  return { builtin, custom };
}

export function resolveAgentTypeDetailView(
  route: AgentTypeDetailRoute,
  allItems: readonly AgentTypeListItem[],
  tab: AgentTypeEditorTab
): AgentTypeInspectorView | null {
  switch (route.kind) {
    case 'list':
      return null;
    case 'create':
      return route.defaults !== undefined
        ? { kind: 'create', defaults: route.defaults, tab }
        : { kind: 'create', tab };
    case 'item': {
      const item = allItems.find((candidate) => candidate.id === route.id);
      if (!item) return null;
      switch (item.kind) {
        case 'general':
          return { kind: 'general' };
        case 'builtin':
          return { kind: 'builtin', builtin: item.builtin };
        case 'custom':
          return {
            kind: 'custom',
            entry: item.entry,
            overridesBuiltin: item.overridesBuiltin,
            tab,
          };
        default: {
          const _exhaustive: never = item;
          return _exhaustive;
        }
      }
    }
    default: {
      const _exhaustive: never = route;
      return _exhaustive;
    }
  }
}
