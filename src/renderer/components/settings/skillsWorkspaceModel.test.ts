import type { SkillEntry } from '@shared/types';
import { describe, expect, it } from 'vitest';
import {
  type BuiltinSkillSummary,
  buildUnifiedSkills,
  captureSkillOrder,
  filterSkills,
  resolveSelectedSkillId,
  skillScopeCounts,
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
