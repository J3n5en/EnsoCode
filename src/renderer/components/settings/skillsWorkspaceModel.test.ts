import type { SkillEntry } from '@shared/types';
import { describe, expect, it } from 'vitest';
import {
  type BuiltinSkillSummary,
  buildUnifiedSkills,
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

describe('resolveSelectedSkillId', () => {
  const items = makeItems();

  it('keeps currentId when still present, otherwise falls back to first item or null', () => {
    expect(resolveSelectedSkillId(items, 'ext-2')).toBe('ext-2');
    expect(resolveSelectedSkillId(items, 'missing')).toBe('builtin:enso-config');
    expect(resolveSelectedSkillId(items, null)).toBe('builtin:enso-config');
    expect(resolveSelectedSkillId([], 'ext-1')).toBeNull();
  });
});
