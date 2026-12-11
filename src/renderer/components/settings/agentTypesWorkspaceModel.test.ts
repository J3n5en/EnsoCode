import type { AgentTypeEntry } from '@shared/types';
import { BUILTIN_AGENT_TYPES } from '@shared/types/assets';
import { describe, expect, it } from 'vitest';
import {
  buildAgentTypeList,
  builtinAgentTypeId,
  countAgentTypeFilters,
  filterAgentTypeList,
  groupAgentTypeList,
  resolveAgentTypeInspectorView,
  resolveSelectedAgentTypeId,
} from './agentTypesWorkspaceModel';

const makeCustom = (
  id: string,
  name: string,
  overrides: Partial<Omit<AgentTypeEntry, 'id' | 'name'>> = {}
): AgentTypeEntry => ({
  id,
  name,
  description: overrides.description ?? `${name} description`,
  systemPrompt: overrides.systemPrompt ?? `You are ${name}.`,
  tools: overrides.tools ?? 'all',
  modelMode: overrides.modelMode ?? 'follow',
  ...overrides,
});

describe('agentTypesWorkspaceModel', () => {
  it('orders general first, hides overridden built-ins case-insensitively, and flags overrides', () => {
    const scoutOverride = makeCustom('c-scout', '  SCOUT  ', {
      tools: 'readonly',
      description: 'Custom fast recon',
    });
    const docsAgent = makeCustom('c-docs', 'docs-writer', {
      description: 'Writes clear documentation',
    });

    const items = buildAgentTypeList([scoutOverride, docsAgent]);

    expect(items[0]).toEqual({ kind: 'general', id: 'general' });
    const builtinNames = items
      .filter((item) => item.kind === 'builtin')
      .map((item) => item.builtin.name);
    expect(builtinNames).not.toContain('scout');
    expect(builtinNames).toEqual(
      BUILTIN_AGENT_TYPES.filter((type) => type.name !== 'scout').map((type) => type.name)
    );

    const customItems = items.filter((item) => item.kind === 'custom');
    expect(customItems).toEqual([
      { kind: 'custom', id: 'c-scout', entry: scoutOverride, overridesBuiltin: true },
      { kind: 'custom', id: 'c-docs', entry: docsAgent, overridesBuiltin: false },
    ]);
  });

  it('counts all, builtin, custom, and readonly filter buckets accurately', () => {
    const readonlyCustom = makeCustom('c-ro', 'auditor', { tools: 'readonly' });
    const fullCustom = makeCustom('c-full', 'builder', { tools: 'all' });
    const items = buildAgentTypeList([readonlyCustom, fullCustom]);

    const builtinReadonlyCount = BUILTIN_AGENT_TYPES.filter(
      (type) => type.tools === 'readonly'
    ).length;

    expect(countAgentTypeFilters(items)).toEqual({
      all: 1 + BUILTIN_AGENT_TYPES.length + 2,
      builtin: 1 + BUILTIN_AGENT_TYPES.length,
      custom: 2,
      readonly: builtinReadonlyCount + 1,
    });
  });

  it('filters by pill and matches name, description, and systemPrompt case-insensitively', () => {
    const custom = makeCustom('c-sql', 'sql-expert', {
      description: 'Optimizes queries',
      systemPrompt: 'Focus on PostgreSQL index scans.',
      tools: 'readonly',
    });
    const fullCustom = makeCustom('c-fix', 'refactorer', {
      description: 'Cleans up modules',
      systemPrompt: 'Keep commits minimal.',
      tools: 'all',
    });
    const items = buildAgentTypeList([custom, fullCustom]);

    expect(filterAgentTypeList(items, '', 'custom').map((item) => item.id)).toEqual([
      'c-sql',
      'c-fix',
    ]);
    expect(filterAgentTypeList(items, '', 'builtin').every((item) => item.kind !== 'custom')).toBe(
      true
    );
    expect(filterAgentTypeList(items, '', 'readonly').map((item) => item.id)).toContain('c-sql');
    expect(filterAgentTypeList(items, '', 'readonly').map((item) => item.id)).not.toContain(
      'general'
    );
    expect(filterAgentTypeList(items, '', 'readonly').map((item) => item.id)).not.toContain(
      'c-fix'
    );

    expect(filterAgentTypeList(items, '  postgresql ', 'all').map((item) => item.id)).toEqual([
      'c-sql',
    ]);
    expect(filterAgentTypeList(items, 'OPTIMIZES', 'readonly').map((item) => item.id)).toEqual([
      'c-sql',
    ]);
    expect(filterAgentTypeList(items, 'postgresql', 'builtin')).toEqual([]);
    expect(filterAgentTypeList(items, 'general', 'builtin').map((item) => item.id)).toEqual([
      'general',
    ]);
    expect(filterAgentTypeList(items, 'reconnaissance', 'all').map((item) => item.id)).toContain(
      builtinAgentTypeId('scout')
    );
  });

  it('groups general and built-ins together and custom entries separately', () => {
    const custom = makeCustom('c-1', 'helper');
    const items = buildAgentTypeList([custom]);
    const grouped = groupAgentTypeList(items);

    expect(grouped.builtin[0]?.id).toBe('general');
    expect(grouped.builtin).toHaveLength(1 + BUILTIN_AGENT_TYPES.length);
    expect(grouped.custom.map((item) => item.id)).toEqual(['c-1']);
  });

  it('prefers currentId when present, else first builtin, else general, else first item or null', () => {
    const custom = makeCustom('c-1', 'helper');
    const items = buildAgentTypeList([custom]);

    expect(resolveSelectedAgentTypeId(items, 'c-1')).toBe('c-1');
    expect(resolveSelectedAgentTypeId(items, null)).toBe(builtinAgentTypeId('scout'));
    expect(resolveSelectedAgentTypeId(items, 'deleted-id')).toBe(builtinAgentTypeId('scout'));

    const allBuiltinsOverridden = buildAgentTypeList(
      BUILTIN_AGENT_TYPES.map((type, index) => makeCustom(`ov-${index}`, type.name))
    );
    expect(resolveSelectedAgentTypeId(allBuiltinsOverridden, null)).toBe('general');

    const customOnly = filterAgentTypeList(items, '', 'custom');
    expect(resolveSelectedAgentTypeId(customOnly, 'general')).toBe('c-1');

    expect(resolveSelectedAgentTypeId([], 'c-1')).toBeNull();
  });

  it('resolves inspector view for create, general, builtin, custom, and empty selection', () => {
    const custom = makeCustom('c-1', 'scout');
    const items = buildAgentTypeList([custom]);
    const generalItem = items.find((item) => item.kind === 'general') ?? null;
    const workerItem = items.find((item) => item.id === builtinAgentTypeId('worker')) ?? null;
    const customItem = items.find((item) => item.id === 'c-1') ?? null;

    expect(
      resolveAgentTypeInspectorView({
        creating: true,
        selectedItem: workerItem,
        tab: 'prompt',
      })
    ).toEqual({ kind: 'create', tab: 'prompt' });

    expect(
      resolveAgentTypeInspectorView({
        creating: true,
        createDefaults: BUILTIN_AGENT_TYPES[0],
        selectedItem: workerItem,
        tab: 'general',
      })
    ).toEqual({ kind: 'create', defaults: BUILTIN_AGENT_TYPES[0], tab: 'general' });

    expect(
      resolveAgentTypeInspectorView({
        creating: false,
        selectedItem: generalItem,
        tab: 'abilities',
      })
    ).toEqual({ kind: 'general' });

    expect(
      resolveAgentTypeInspectorView({
        creating: false,
        selectedItem: workerItem,
        tab: 'general',
      })
    ).toEqual({
      kind: 'builtin',
      builtin: BUILTIN_AGENT_TYPES.find((type) => type.name === 'worker'),
    });

    expect(
      resolveAgentTypeInspectorView({
        creating: false,
        selectedItem: customItem,
        tab: 'abilities',
      })
    ).toEqual({
      kind: 'custom',
      entry: custom,
      overridesBuiltin: true,
      tab: 'abilities',
    });

    expect(
      resolveAgentTypeInspectorView({
        creating: false,
        selectedItem: null,
        tab: 'general',
      })
    ).toBeNull();
  });
});
