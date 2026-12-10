import type {
  ExtensionPluginInstallPreview,
  ExtensionPluginSummary,
} from '@shared/extensionPlugins/types';

export type PluginWorkspaceMode = 'installed' | 'market';

export type InstalledInspectorTab = 'overview' | 'config' | 'logs' | 'artifacts' | 'guide';

export type PluginStatusTone = 'crashed' | 'pending' | 'update' | 'enabled' | 'disabled';

export type InspectorState =
  | {
      kind: 'install-preview';
      preview: ExtensionPluginInstallPreview;
      origin: PluginWorkspaceMode;
    }
  | {
      kind: 'installed';
      plugin: ExtensionPluginSummary;
      tab: InstalledInspectorTab;
    }
  | { kind: 'market' }
  | { kind: 'empty-installed' };

export function pluginStatusTone(plugin: ExtensionPluginSummary): PluginStatusTone {
  if (plugin.state === 'crashed') return 'crashed';
  if (plugin.pendingVersion !== undefined) return 'pending';
  if (plugin.availableVersion !== undefined) return 'update';
  return plugin.state === 'enabled' ? 'enabled' : 'disabled';
}

export function countAttentionPlugins(plugins: readonly ExtensionPluginSummary[]): number {
  let count = 0;
  for (const plugin of plugins) {
    if (
      plugin.state === 'crashed' ||
      plugin.pendingVersion !== undefined ||
      plugin.availableVersion !== undefined
    ) {
      count += 1;
    }
  }
  return count;
}

export function filterInstalledPlugins(
  plugins: readonly ExtensionPluginSummary[],
  query: string
): ExtensionPluginSummary[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...plugins];
  return plugins.filter((plugin) =>
    [plugin.id, plugin.name, plugin.description].some((field) =>
      field.toLowerCase().includes(normalized)
    )
  );
}

export function resolveSelectedId<T extends { id: string }>(
  items: readonly T[],
  currentId: string | null,
  preferredId?: string | null
): string | null {
  if (preferredId && items.some((item) => item.id === preferredId)) return preferredId;
  if (currentId && items.some((item) => item.id === currentId)) return currentId;
  return items[0]?.id ?? null;
}

export function availableInstalledTabs(
  plugin: ExtensionPluginSummary,
  hasExternalSettingsPage: boolean
): InstalledInspectorTab[] {
  const tabs: InstalledInspectorTab[] = ['overview'];
  if (plugin.configurable && !hasExternalSettingsPage) tabs.push('config');
  tabs.push('logs', 'artifacts', 'guide');
  return tabs;
}

export function resolveInstalledTab(
  current: InstalledInspectorTab,
  available: readonly InstalledInspectorTab[]
): InstalledInspectorTab {
  if (available.includes(current)) return current;
  return available[0] ?? 'overview';
}

export function resolveInspectorState(input: {
  mode: PluginWorkspaceMode;
  preview: ExtensionPluginInstallPreview | null;
  previewOrigin: PluginWorkspaceMode;
  selectedPlugin: ExtensionPluginSummary | null;
  tab: InstalledInspectorTab;
  hasExternalSettingsPage: boolean;
}): InspectorState {
  if (input.preview !== null) {
    return {
      kind: 'install-preview',
      preview: input.preview,
      origin: input.previewOrigin,
    };
  }
  if (input.mode === 'market') return { kind: 'market' };
  if (input.selectedPlugin !== null) {
    const tabs = availableInstalledTabs(input.selectedPlugin, input.hasExternalSettingsPage);
    return {
      kind: 'installed',
      plugin: input.selectedPlugin,
      tab: resolveInstalledTab(input.tab, tabs),
    };
  }
  return { kind: 'empty-installed' };
}
