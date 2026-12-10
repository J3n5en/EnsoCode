import type { Preset } from '@shared/types';
import { describe, expect, it } from 'vitest';
import type { PluginPresetOption } from '@/plugins/usePluginPresets';
import {
  availablePresetEditorTabs,
  buildPresetList,
  filterPresetList,
  groupPresetList,
  resolvePresetEditorTab,
  resolvePresetInspectorView,
  resolveSelectedPresetId,
} from './presetsWorkspaceModel';

const customPreset = (id: string, name: string): Preset => ({
  id,
  name,
  skillIds: [],
  mcpServerIds: [],
});

const pluginPreset = (id: string, name: string, pluginName: string): PluginPresetOption => ({
  id,
  name,
  pluginName,
  skills: 2,
  mcpServers: 1,
  instruction: true,
});

describe('presetsWorkspaceModel', () => {
  it('orders builtin default first, then custom presets (excluding default), then plugin presets', () => {
    const items = buildPresetList(
      [
        customPreset('default', 'Shadow default'),
        customPreset('alpha', 'Alpha'),
        customPreset('beta', 'Beta'),
      ],
      [pluginPreset('plugin:p1:ops', 'Ops helper', 'Ops Plugin')]
    );

    expect(items.map((item) => [item.kind, item.id])).toEqual([
      ['builtin', 'default'],
      ['custom', 'alpha'],
      ['custom', 'beta'],
      ['plugin', 'plugin:p1:ops'],
    ]);
    expect(items[0]).toEqual({ kind: 'builtin', id: 'default', name: 'Global' });
  });

  it('filters by custom name, plugin name, plugin owner name, and builtin label', () => {
    const items = buildPresetList(
      [customPreset('c1', 'Code Reviewer'), customPreset('c2', 'Docs Writer')],
      [pluginPreset('plugin:sec:audit', 'Security Audit', 'ShieldKit')],
      '全局'
    );

    expect(filterPresetList(items, '')).toHaveLength(4);
    expect(filterPresetList(items, '  review ').map((item) => item.id)).toEqual(['c1']);
    expect(filterPresetList(items, 'shieldkit').map((item) => item.id)).toEqual([
      'plugin:sec:audit',
    ]);
    expect(filterPresetList(items, '全局').map((item) => item.id)).toEqual(['default']);
    expect(filterPresetList(items, 'global').map((item) => item.id)).toEqual(['default']);
    expect(filterPresetList(items, 'nonexistent')).toEqual([]);
  });

  it('resolves selection to current id when present, else default when present, else first item', () => {
    const all = buildPresetList([customPreset('alpha', 'Alpha'), customPreset('beta', 'Beta')], []);
    expect(resolveSelectedPresetId(all, 'beta')).toBe('beta');
    expect(resolveSelectedPresetId(all, null)).toBe('default');
    expect(resolveSelectedPresetId(all, 'removed')).toBe('default');

    const onlyCustom = filterPresetList(all, 'alpha');
    expect(resolveSelectedPresetId(onlyCustom, 'default')).toBe('alpha');
    expect(resolveSelectedPresetId(onlyCustom, null)).toBe('alpha');

    const reordered = [all[1], all[0]];
    expect(resolveSelectedPresetId(reordered, null)).toBe('default');
    expect(resolveSelectedPresetId([], null)).toBe('default');
  });

  it('groups items cleanly by kind', () => {
    const items = buildPresetList(
      [customPreset('alpha', 'Alpha')],
      [pluginPreset('plugin:p1:ops', 'Ops', 'Ops Plugin')]
    );
    const grouped = groupPresetList(items);
    expect(grouped.builtin.map((item) => item.id)).toEqual(['default']);
    expect(grouped.custom.map((item) => item.id)).toEqual(['alpha']);
    expect(grouped.plugin.map((item) => item.id)).toEqual(['plugin:p1:ops']);
  });

  it('resolves inspector view and falls back off overlays tab when unavailable', () => {
    const custom = customPreset('alpha', 'Alpha');
    const items = buildPresetList([custom], []);

    expect(availablePresetEditorTabs(false)).toEqual(['capabilities', 'prompts']);
    expect(availablePresetEditorTabs(true)).toEqual(['capabilities', 'prompts', 'overlays']);
    expect(resolvePresetEditorTab('overlays', ['capabilities', 'prompts'])).toBe('capabilities');

    expect(
      resolvePresetInspectorView({
        creating: true,
        draft: null,
        selectedItem: items[0],
        tab: 'overlays',
        hasOverlays: false,
      })
    ).toEqual({ kind: 'create', draft: null, tab: 'capabilities' });

    expect(
      resolvePresetInspectorView({
        creating: false,
        draft: null,
        selectedItem: items[1],
        tab: 'prompts',
        hasOverlays: true,
      })
    ).toEqual({ kind: 'custom', preset: custom, tab: 'prompts' });

    expect(
      resolvePresetInspectorView({
        creating: false,
        draft: null,
        selectedItem: null,
        tab: 'capabilities',
        hasOverlays: false,
      })
    ).toBeNull();
  });
});
