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

export type ExternalSkillItem = Extract<UnifiedSkillItem, { kind: 'external' }>;

/** 分组只依赖技能目录路径：设置页的技能条目与秘书页的可分配技能都满足这一形状 */
export interface SkillCollectionItem {
  path: string;
}

/** 兜底组：不属于任何合集的技能（直接装在 skills 根目录下） */
export const UNGROUPED_SKILL_GROUP_ID = '__ungrouped__';

export interface SkillCollectionSection<T extends SkillCollectionItem = SkillCollectionItem> {
  /** `collection:<合集名>` 或 UNGROUPED_SKILL_GROUP_ID */
  id: string;
  /** 合集名；兜底组为 null */
  collection: string | null;
  items: T[];
}

/**
 * 技能来源根目录名。本应用扫描的根目录（~/.claude/skills、~/.codex/skills、
 * ~/.cursor/skills、~/.agents/skills）都叫 skills，父目录叫 skills 的技能是平铺安装，不在合集里
 */
const SKILL_ROOT_DIR_NAMES: ReadonlySet<string> = new Set(['skills']);

/** 合集至少要有这么多技能才单独成组，避免一个零散父目录生成单行分组 */
const MIN_COLLECTION_SIZE = 2;

/** 技能所属合集名（技能目录的父目录）；平铺安装或没有父目录时为 null */
export function skillCollectionOf(path: string): string | null {
  const segments = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  const parents = segments.slice(0, -1);
  if (parents.length < 2) return null;
  const parentName = parents[parents.length - 1];
  if (!parentName || SKILL_ROOT_DIR_NAMES.has(parentName)) return null;
  // 技能目录本身就叫 skills：它是根目录（根目录自带 SKILL.md 时也按技能登记），不在合集里
  const skillDirName = segments[segments.length - 1];
  if (!skillDirName || SKILL_ROOT_DIR_NAMES.has(skillDirName)) return null;
  return parentName;
}

/**
 * 按合集分组技能：合集按首次出现排序，组内保持输入顺序，兜底组永远在最后。
 * 设置 → 技能与设置 → 秘书 → 全局技能共用这一处判定，两处不各写一份。
 */
export function groupSkillsByCollection<T extends SkillCollectionItem>(
  items: readonly T[]
): SkillCollectionSection<T>[] {
  const collections = items.map((item) => skillCollectionOf(item.path));
  const byCollection = new Map<string, T[]>();
  items.forEach((item, index) => {
    const collection = collections[index];
    if (collection === null) return;
    const members = byCollection.get(collection);
    if (members) members.push(item);
    else byCollection.set(collection, [item]);
  });

  const sections: SkillCollectionSection<T>[] = [];
  const groupedCollections = new Set<string>();
  for (const [collection, members] of byCollection) {
    if (members.length < MIN_COLLECTION_SIZE) continue;
    groupedCollections.add(collection);
    sections.push({ id: `collection:${collection}`, collection, items: members });
  }
  const ungrouped = items.filter((_, index) => {
    const collection = collections[index];
    return collection === null || !groupedCollections.has(collection);
  });
  if (ungrouped.length > 0) {
    sections.push({ id: UNGROUPED_SKILL_GROUP_ID, collection: null, items: ungrouped });
  }
  return sections;
}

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
