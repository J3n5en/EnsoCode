import type { PresetImportDraft } from '@shared/presetImport';
import { DEFAULT_PRESET_ID, type Preset } from '@shared/types';
import type { PluginPresetOption } from '@/plugins/usePluginPresets';

export type PresetEditorTab = 'capabilities' | 'prompts' | 'overlays';

export type PresetListItem =
  | { kind: 'builtin'; id: 'default'; name: string }
  | { kind: 'custom'; id: string; preset: Preset }
  | { kind: 'plugin'; id: string; preset: PluginPresetOption };

export type PresetInspectorView =
  | { kind: 'create'; draft: PresetImportDraft | null; tab: PresetEditorTab }
  | { kind: 'builtin' }
  | { kind: 'custom'; preset: Preset; tab: PresetEditorTab }
  | { kind: 'plugin'; preset: PluginPresetOption };

export function buildPresetList(
  presets: readonly Preset[],
  pluginPresets: readonly PluginPresetOption[],
  builtinName = 'Global'
): PresetListItem[] {
  const builtin: PresetListItem = { kind: 'builtin', id: DEFAULT_PRESET_ID, name: builtinName };
  const custom: PresetListItem[] = presets
    .filter((preset) => preset.id !== DEFAULT_PRESET_ID)
    .map((preset) => ({ kind: 'custom', id: preset.id, preset }));
  const plugin: PresetListItem[] = pluginPresets.map((preset) => ({
    kind: 'plugin',
    id: preset.id,
    preset,
  }));
  return [builtin, ...custom, ...plugin];
}

function searchableFields(item: PresetListItem): readonly string[] {
  switch (item.kind) {
    case 'builtin':
      return [item.name, 'global', item.id];
    case 'custom':
      return [item.preset.name];
    case 'plugin':
      return [item.preset.name, item.preset.pluginName];
    default: {
      const _exhaustive: never = item;
      return _exhaustive;
    }
  }
}

export function filterPresetList(
  items: readonly PresetListItem[],
  query: string
): PresetListItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...items];
  return items.filter((item) =>
    searchableFields(item).some((field) => field.toLowerCase().includes(normalized))
  );
}

export function resolveSelectedPresetId(
  items: readonly PresetListItem[],
  currentId: string | null
): string {
  if (currentId !== null && items.some((item) => item.id === currentId)) return currentId;
  if (items.some((item) => item.id === DEFAULT_PRESET_ID)) return DEFAULT_PRESET_ID;
  return items[0]?.id ?? DEFAULT_PRESET_ID;
}

export function groupPresetList(items: readonly PresetListItem[]): {
  builtin: Extract<PresetListItem, { kind: 'builtin' }>[];
  custom: Extract<PresetListItem, { kind: 'custom' }>[];
  plugin: Extract<PresetListItem, { kind: 'plugin' }>[];
} {
  const builtin: Extract<PresetListItem, { kind: 'builtin' }>[] = [];
  const custom: Extract<PresetListItem, { kind: 'custom' }>[] = [];
  const plugin: Extract<PresetListItem, { kind: 'plugin' }>[] = [];
  for (const item of items) {
    switch (item.kind) {
      case 'builtin':
        builtin.push(item);
        break;
      case 'custom':
        custom.push(item);
        break;
      case 'plugin':
        plugin.push(item);
        break;
      default: {
        const _exhaustive: never = item;
        void _exhaustive;
      }
    }
  }
  return { builtin, custom, plugin };
}

export function availablePresetEditorTabs(hasOverlays: boolean): PresetEditorTab[] {
  return hasOverlays ? ['capabilities', 'prompts', 'overlays'] : ['capabilities', 'prompts'];
}

export function resolvePresetEditorTab(
  current: PresetEditorTab,
  available: readonly PresetEditorTab[]
): PresetEditorTab {
  if (available.includes(current)) return current;
  return available[0] ?? 'capabilities';
}

export function resolvePresetInspectorView(input: {
  creating: boolean;
  draft: PresetImportDraft | null;
  selectedItem: PresetListItem | null;
  tab: PresetEditorTab;
  hasOverlays: boolean;
}): PresetInspectorView | null {
  const tabs = availablePresetEditorTabs(input.hasOverlays);
  const resolvedTab = resolvePresetEditorTab(input.tab, tabs);
  if (input.creating) {
    return { kind: 'create', draft: input.draft, tab: resolvedTab };
  }
  if (input.selectedItem === null) return null;
  switch (input.selectedItem.kind) {
    case 'builtin':
      return { kind: 'builtin' };
    case 'custom':
      return { kind: 'custom', preset: input.selectedItem.preset, tab: resolvedTab };
    case 'plugin':
      return { kind: 'plugin', preset: input.selectedItem.preset };
    default: {
      const _exhaustive: never = input.selectedItem;
      return _exhaustive;
    }
  }
}
