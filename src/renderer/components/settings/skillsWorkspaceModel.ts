import type { BuiltinSkillDefinition } from '@shared/builtinSkills';
import type { SkillEntry } from '@shared/types';

export type BuiltinSkillSummary = BuiltinSkillDefinition;

export type SkillFilterScope = 'all' | 'enabled' | 'builtin' | 'external';

/** 列表上次排序时每个技能的启用状态（id → enabled） */
export type SkillOrderSnapshot = ReadonlyMap<string, boolean>;

export type UnifiedSkillItem =
  | {
      kind: 'builtin';
      id: string;
      name: string;
      description: string;
      source: string;
      enabled: boolean;
      builtin: BuiltinSkillSummary;
    }
  | {
      kind: 'external';
      id: string;
      name: string;
      description: string;
      path: string;
      source: string;
      enabled: boolean;
      entry: SkillEntry;
    };

export type SkillDocumentState =
  | { kind: 'loading'; skillId: string }
  | { kind: 'loaded'; skillId: string; filePath: string; body: string }
  | { kind: 'error'; skillId: string; message: string };

export const SKILL_FILTER_SCOPES: readonly SkillFilterScope[] = [
  'all',
  'enabled',
  'builtin',
  'external',
];

export function buildUnifiedSkills(input: {
  builtins: readonly BuiltinSkillSummary[];
  disabledBuiltinIds: readonly string[];
  externalSkills: readonly SkillEntry[];
  builtinSourceLabel: string;
}): UnifiedSkillItem[] {
  const disabledSet = new Set(input.disabledBuiltinIds);
  const builtinItems: UnifiedSkillItem[] = input.builtins.map((builtin) => ({
    kind: 'builtin',
    id: builtin.id,
    name: builtin.name,
    description: builtin.description,
    source: input.builtinSourceLabel,
    enabled: !disabledSet.has(builtin.id),
    builtin,
  }));
  const externalItems: UnifiedSkillItem[] = input.externalSkills.map((entry) => ({
    kind: 'external',
    id: entry.id,
    name: entry.name,
    description: entry.description,
    path: entry.path,
    source: entry.source,
    enabled: entry.enabled,
    entry,
  }));
  return [...builtinItems, ...externalItems];
}

function matchesScope(item: UnifiedSkillItem, scope: SkillFilterScope): boolean {
  switch (scope) {
    case 'all':
      return true;
    case 'enabled':
      return item.enabled;
    case 'builtin':
      return item.kind === 'builtin';
    case 'external':
      return item.kind === 'external';
    default: {
      const _exhaustive: never = scope;
      return _exhaustive;
    }
  }
}

function searchableFields(item: UnifiedSkillItem): readonly string[] {
  switch (item.kind) {
    case 'builtin':
      return [item.name, item.description, item.source, 'built-in'];
    case 'external':
      return [item.name, item.source, item.description, item.path];
    default: {
      const _exhaustive: never = item;
      return _exhaustive;
    }
  }
}

export function captureSkillOrder(items: readonly UnifiedSkillItem[]): SkillOrderSnapshot {
  return new Map(items.map((item) => [item.id, item.enabled]));
}

/** 筛选后同类内启用在前；按快照里的状态排，切换开关不让行跳动，快照缺的 id 用当前状态 */
export function filterSkills(
  items: readonly UnifiedSkillItem[],
  options: { scope: SkillFilterScope; query: string; order?: SkillOrderSnapshot }
): UnifiedSkillItem[] {
  const normalized = options.query.trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (!matchesScope(item, options.scope)) return false;
    if (!normalized) return true;
    return searchableFields(item).some((field) => field.toLowerCase().includes(normalized));
  });
  const rank = (item: UnifiedSkillItem) =>
    (item.kind === 'builtin' ? 0 : 2) + ((options.order?.get(item.id) ?? item.enabled) ? 0 : 1);
  return filtered.sort((a, b) => rank(a) - rank(b));
}

export function skillScopeCounts(
  items: readonly UnifiedSkillItem[]
): Record<SkillFilterScope, number> {
  let enabled = 0;
  let builtin = 0;
  let external = 0;
  for (const item of items) {
    if (item.enabled) enabled += 1;
    if (item.kind === 'builtin') builtin += 1;
    else external += 1;
  }
  return {
    all: items.length,
    enabled,
    builtin,
    external,
  };
}

export function resolveSelectedSkillId(
  items: readonly UnifiedSkillItem[],
  currentId: string | null
): string | null {
  if (currentId !== null && items.some((item) => item.id === currentId)) return currentId;
  return items[0]?.id ?? null;
}
