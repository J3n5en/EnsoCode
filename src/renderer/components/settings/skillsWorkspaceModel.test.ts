import type { SkillEntry } from '@shared/types';
import { describe, expect, it } from 'vitest';
import {
  type BuiltinSkillSummary,
  buildUnifiedSkills,
  captureSkillOrder,
  type ExternalSkillItem,
  filterSkills,
  groupSkillsByCollection,
  resolveSelectedSkillId,
  skillCollectionOf,
  skillScopeCounts,
  UNGROUPED_SKILL_GROUP_ID,
  type UnifiedSkillItem,
} from './skillsWorkspaceModel';

const makeBuiltin = (over: Partial<BuiltinSkillSummary> = {}): BuiltinSkillSummary => ({
  id: 'builtin:enso-config',
  name: 'enso-config',
  description: 'Inspect and update live EnsoCode settings',
  ...over,
});

const makeExternal = (over: Partial<SkillEntry> = {}): SkillEntry => ({
  id: 'ext-1',
  name: 'code-review',
  description: 'Review pull requests thoroughly',
  path: '/Users/dev/.claude/skills/code-review',
  source: 'Claude Code',
  enabled: true,
  ...over,
});

const makeItems = (): UnifiedSkillItem[] =>
  buildUnifiedSkills({
    builtins: [
      makeBuiltin({ id: 'builtin:enso-config', name: 'enso-config' }),
      makeBuiltin({
        id: 'builtin:enso-plugin',
        name: 'enso-plugin',
        description: 'Author and validate an EnsoCode plugin',
      }),
    ],
    disabledBuiltinIds: ['builtin:enso-plugin'],
    externalSkills: [
      makeExternal({ id: 'ext-1', name: 'code-review', enabled: true }),
      makeExternal({
        id: 'ext-2',
        name: 'ship-release',
        description: 'Prepare release notes',
        path: '/Users/dev/.cursor/skills/ship-release',
        source: 'Cursor',
        enabled: false,
      }),
    ],
    builtinSourceLabel: 'Built-in',
  });

describe('buildUnifiedSkills', () => {
  it('orders built-in skills before external skills and reflects disabled builtin ids', () => {
    const items = makeItems();
    expect(items.map((item) => ({ id: item.id, kind: item.kind, enabled: item.enabled }))).toEqual([
      { id: 'builtin:enso-config', kind: 'builtin', enabled: true },
      { id: 'builtin:enso-plugin', kind: 'builtin', enabled: false },
      { id: 'ext-1', kind: 'external', enabled: true },
      { id: 'ext-2', kind: 'external', enabled: false },
    ]);
  });
});

describe('skillScopeCounts', () => {
  it('computes all, enabled, builtin, and external counts in one pass', () => {
    expect(skillScopeCounts(makeItems())).toEqual({
      all: 4,
      enabled: 2,
      builtin: 2,
      external: 2,
    });
    expect(skillScopeCounts([])).toEqual({
      all: 0,
      enabled: 0,
      builtin: 0,
      external: 0,
    });
  });
});

describe('filterSkills', () => {
  const items = makeItems();

  it('filters by scope when query is blank', () => {
    expect(filterSkills(items, { scope: 'all', query: '   ' }).map((i) => i.id)).toEqual([
      'builtin:enso-config',
      'builtin:enso-plugin',
      'ext-1',
      'ext-2',
    ]);
    expect(filterSkills(items, { scope: 'enabled', query: '' }).map((i) => i.id)).toEqual([
      'builtin:enso-config',
      'ext-1',
    ]);
    expect(filterSkills(items, { scope: 'builtin', query: '' }).map((i) => i.id)).toEqual([
      'builtin:enso-config',
      'builtin:enso-plugin',
    ]);
    expect(filterSkills(items, { scope: 'external', query: '' }).map((i) => i.id)).toEqual([
      'ext-1',
      'ext-2',
    ]);
  });

  it('matches name, description, source, path, and built-in tag case-insensitively', () => {
    expect(filterSkills(items, { scope: 'all', query: 'ENSO-PLUGIN' }).map((i) => i.id)).toEqual([
      'builtin:enso-plugin',
    ]);
    expect(filterSkills(items, { scope: 'all', query: 'pull requests' }).map((i) => i.id)).toEqual([
      'ext-1',
    ]);
    expect(filterSkills(items, { scope: 'all', query: 'cursor' }).map((i) => i.id)).toEqual([
      'ext-2',
    ]);
    expect(
      filterSkills(items, { scope: 'all', query: '/.claude/skills/' }).map((i) => i.id)
    ).toEqual(['ext-1']);
    expect(filterSkills(items, { scope: 'all', query: 'built-in' }).map((i) => i.id)).toEqual([
      'builtin:enso-config',
      'builtin:enso-plugin',
    ]);
  });

  it('applies scope and query together', () => {
    expect(filterSkills(items, { scope: 'enabled', query: 'built-in' }).map((i) => i.id)).toEqual([
      'builtin:enso-config',
    ]);
    expect(filterSkills(items, { scope: 'external', query: 'enso-config' })).toEqual([]);
  });
});

describe('filterSkills enabled-first ordering', () => {
  // 输入顺序里停用项排在启用项之前，排序后同类内启用在前、各自保持原相对顺序
  const makeMixed = (overrides: Record<string, boolean> = {}): UnifiedSkillItem[] => {
    const enabled = (id: string, fallback: boolean) => overrides[id] ?? fallback;
    return buildUnifiedSkills({
      builtins: [
        makeBuiltin({ id: 'b-off', name: 'alpha-off' }),
        makeBuiltin({ id: 'b-on', name: 'beta-on' }),
      ],
      disabledBuiltinIds: ['b-off', 'b-on'].filter((id) => !enabled(id, id === 'b-on')),
      externalSkills: [
        makeExternal({ id: 'e-off1', name: 'gamma-off', enabled: enabled('e-off1', false) }),
        makeExternal({ id: 'e-on1', name: 'delta-on', enabled: enabled('e-on1', true) }),
        makeExternal({ id: 'e-off2', name: 'epsilon-off', enabled: enabled('e-off2', false) }),
        makeExternal({ id: 'e-on2', name: 'zeta-on', enabled: enabled('e-on2', true) }),
      ],
      builtinSourceLabel: 'Built-in',
    });
  };

  it('puts enabled skills first within each kind for every scope', () => {
    const items = makeMixed();
    expect(filterSkills(items, { scope: 'all', query: '' }).map((i) => i.id)).toEqual([
      'b-on',
      'b-off',
      'e-on1',
      'e-on2',
      'e-off1',
      'e-off2',
    ]);
    expect(filterSkills(items, { scope: 'builtin', query: '' }).map((i) => i.id)).toEqual([
      'b-on',
      'b-off',
    ]);
    expect(filterSkills(items, { scope: 'external', query: '' }).map((i) => i.id)).toEqual([
      'e-on1',
      'e-on2',
      'e-off1',
      'e-off2',
    ]);
  });

  it('orders search results enabled-first too', () => {
    const items = makeMixed();
    expect(filterSkills(items, { scope: 'all', query: 'BUILT-IN' }).map((i) => i.id)).toEqual([
      'b-on',
      'b-off',
    ]);
    expect(filterSkills(items, { scope: 'external', query: 'pull' }).map((i) => i.id)).toEqual([
      'e-on1',
      'e-on2',
      'e-off1',
      'e-off2',
    ]);
  });

  it('keeps rows in place after a toggle until the order is captured again', () => {
    const before = makeMixed();
    const order = captureSkillOrder(before);
    const shown = filterSkills(before, { scope: 'all', query: '', order }).map((i) => i.id);

    const toggled = makeMixed({ 'e-off2': true, 'e-on1': false, 'b-on': false });
    expect(filterSkills(toggled, { scope: 'all', query: '', order }).map((i) => i.id)).toEqual(
      shown
    );

    expect(
      filterSkills(toggled, { scope: 'all', query: '', order: captureSkillOrder(toggled) }).map(
        (i) => i.id
      )
    ).toEqual(['b-off', 'b-on', 'e-off2', 'e-on2', 'e-off1', 'e-on1']);
  });

  it('orders skills missing from the snapshot by their current state', () => {
    const order = captureSkillOrder(makeMixed().filter((item) => item.id !== 'e-off2'));
    const withNew = makeMixed({ 'e-off2': true });
    expect(filterSkills(withNew, { scope: 'external', query: '', order }).map((i) => i.id)).toEqual(
      ['e-on1', 'e-off2', 'e-on2', 'e-off1']
    );
  });
});

describe('resolveSelectedSkillId', () => {
  const items = makeItems();

  it('keeps currentId when still present, otherwise falls back to first item or null', () => {
    expect(resolveSelectedSkillId(items, 'ext-2')).toBe('ext-2');
    expect(resolveSelectedSkillId(items, 'missing')).toBe('builtin:enso-config');
    expect(resolveSelectedSkillId(items, null)).toBe('builtin:enso-config');
    expect(resolveSelectedSkillId([], 'ext-1')).toBeNull();
  });
});

describe('skillCollectionOf', () => {
  it('returns null for a skill installed flat under a skills root', () => {
    expect(skillCollectionOf('/Users/dev/.claude/skills/code-review')).toBeNull();
    expect(skillCollectionOf('~/.claude/skills/code-review')).toBeNull();
  });

  it('returns the parent folder for a skill inside a collection', () => {
    expect(skillCollectionOf('~/.claude/skills/some-repo/skill-a')).toBe('some-repo');
    expect(skillCollectionOf('/Users/dev/.claude/skills/mattpocock/tdd')).toBe('mattpocock');
  });

  it('handles Windows paths', () => {
    expect(skillCollectionOf('C:\\Users\\dev\\.agents\\skills\\repo\\skill-a')).toBe('repo');
    expect(skillCollectionOf('C:\\Users\\dev\\.agents\\skills\\skill-a')).toBeNull();
  });

  it('tolerates trailing separators', () => {
    expect(skillCollectionOf('/Users/dev/.claude/skills/some-repo/skill-a/')).toBe('some-repo');
    expect(skillCollectionOf('C:\\Users\\dev\\.agents\\skills\\repo\\skill-a\\')).toBe('repo');
    expect(skillCollectionOf('/Users/dev/.claude/skills/code-review/')).toBeNull();
  });

  it('returns null when the path has no parent folder', () => {
    expect(skillCollectionOf('skill-a')).toBeNull();
    expect(skillCollectionOf('/skills-only')).toBeNull();
    expect(skillCollectionOf('')).toBeNull();
  });

  it('returns null for a skill whose directory is itself a skills root', () => {
    expect(skillCollectionOf('/Users/dev/.claude/skills')).toBeNull();
    expect(skillCollectionOf('/Users/dev/.harness/skills/')).toBeNull();
  });
});

describe('groupSkillsByCollection', () => {
  const externals = (entries: SkillEntry[]): ExternalSkillItem[] =>
    buildUnifiedSkills({
      builtins: [],
      disabledBuiltinIds: [],
      externalSkills: entries,
      builtinSourceLabel: 'Built-in',
    }).filter((item): item is ExternalSkillItem => item.kind === 'external');
  const root = '/Users/dev/.claude/skills';
  const shape = (items: readonly ExternalSkillItem[]) =>
    groupSkillsByCollection(items).map((section) => ({
      id: section.id,
      collection: section.collection,
      ids: section.items.map((item) => item.id),
    }));

  it('groups a collection with two skills and puts flat skills in one ungrouped section last', () => {
    const items = externals([
      makeExternal({ id: 'flat-1', path: `${root}/code-review` }),
      makeExternal({ id: 'mp-a', path: `${root}/mattpocock/tdd` }),
      makeExternal({ id: 'flat-2', path: `${root}/ship-release` }),
      makeExternal({ id: 'mp-b', path: `${root}/mattpocock/grill-me` }),
    ]);
    expect(shape(items)).toEqual([
      { id: 'collection:mattpocock', collection: 'mattpocock', ids: ['mp-a', 'mp-b'] },
      { id: UNGROUPED_SKILL_GROUP_ID, collection: null, ids: ['flat-1', 'flat-2'] },
    ]);
  });

  it('folds a single-skill collection into the ungrouped section in input order', () => {
    const items = externals([
      makeExternal({ id: 'flat-1', path: `${root}/code-review` }),
      makeExternal({ id: 'lone', path: `${root}/stray-folder/only-skill` }),
      makeExternal({ id: 'mp-a', path: `${root}/mattpocock/tdd` }),
      makeExternal({ id: 'mp-b', path: `${root}/mattpocock/grill-me` }),
      makeExternal({ id: 'flat-2', path: `${root}/ship-release` }),
    ]);
    expect(shape(items)).toEqual([
      { id: 'collection:mattpocock', collection: 'mattpocock', ids: ['mp-a', 'mp-b'] },
      { id: UNGROUPED_SKILL_GROUP_ID, collection: null, ids: ['flat-1', 'lone', 'flat-2'] },
    ]);
  });

  it('never produces a one-item group when the only collection holds one skill', () => {
    const items = externals([
      makeExternal({ id: 'lone', path: `${root}/stray-folder/only-skill` }),
      makeExternal({ id: 'flat-1', path: `${root}/code-review` }),
    ]);
    expect(shape(items)).toEqual([
      { id: UNGROUPED_SKILL_GROUP_ID, collection: null, ids: ['lone', 'flat-1'] },
    ]);
    expect(
      shape(externals([makeExternal({ id: 'lone', path: `${root}/stray-folder/only-skill` })]))
    ).toEqual([{ id: UNGROUPED_SKILL_GROUP_ID, collection: null, ids: ['lone'] }]);
  });

  it('orders sections by first appearance, keeps input order inside each, and never sorts', () => {
    const items = externals([
      makeExternal({ id: 'flat-1', path: `${root}/zz-flat` }),
      makeExternal({ id: 'zeta-1', path: `${root}/zeta/b-skill` }),
      makeExternal({ id: 'alpha-1', path: '/Users/dev/.codex/skills/alpha/z-skill' }),
      makeExternal({ id: 'zeta-2', path: `${root}/zeta/a-skill`, enabled: false }),
      makeExternal({ id: 'alpha-2', path: '/Users/dev/.codex/skills/alpha/a-skill' }),
      makeExternal({ id: 'zeta-3', path: `${root}/zeta/c-skill` }),
      makeExternal({ id: 'flat-2', path: `${root}/aa-flat`, enabled: false }),
    ]);
    expect(shape(items)).toEqual([
      { id: 'collection:zeta', collection: 'zeta', ids: ['zeta-1', 'zeta-2', 'zeta-3'] },
      { id: 'collection:alpha', collection: 'alpha', ids: ['alpha-1', 'alpha-2'] },
      { id: UNGROUPED_SKILL_GROUP_ID, collection: null, ids: ['flat-1', 'flat-2'] },
    ]);
  });

  it('omits the ungrouped section when every skill belongs to a collection', () => {
    const items = externals([
      makeExternal({ id: 'mp-a', path: `${root}/mattpocock/tdd` }),
      makeExternal({ id: 'mp-b', path: `${root}/mattpocock/grill-me` }),
    ]);
    expect(shape(items)).toEqual([
      { id: 'collection:mattpocock', collection: 'mattpocock', ids: ['mp-a', 'mp-b'] },
    ]);
  });

  it('returns no sections for empty input', () => {
    expect(groupSkillsByCollection([])).toEqual([]);
  });

  // 秘书页的可分配技能形状不同：没有 kind/enabled，内置技能的 path 是空串。
  // 两处共用这一个函数，所以这里直接用它那批条目跑一遍。
  it('works on the secretary picker shape, where built-in skills have no path', () => {
    const picker = [
      { id: 'builtin:enso-config', name: 'enso-config', source: 'Built-in', path: '' },
      { id: 'mp-a', name: 'tdd', path: `${root}/mattpocock/tdd` },
      { id: 'flat-1', name: 'ship-release', path: `${root}/ship-release` },
      { id: 'mp-b', name: 'grill-me', path: `${root}/mattpocock/grill-me` },
    ];
    expect(
      groupSkillsByCollection(picker).map((section) => ({
        id: section.id,
        ids: section.items.map((item) => item.id),
      }))
    ).toEqual([
      { id: 'collection:mattpocock', ids: ['mp-a', 'mp-b'] },
      { id: UNGROUPED_SKILL_GROUP_ID, ids: ['builtin:enso-config', 'flat-1'] },
    ]);
  });
});
