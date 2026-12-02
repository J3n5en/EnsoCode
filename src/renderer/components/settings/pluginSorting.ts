import type { ExtensionPluginSummary } from '@shared/extensionPlugins/types';

// 已安装插件列表的排序偏好：纯展示层偏好，与侧栏手动排序一样存 localStorage，不进 settings store
export type PluginSortKey = 'name' | 'installed' | 'state';
export type PluginSortDirection = 'asc' | 'desc';

export interface PluginSortChoice {
  key: PluginSortKey;
  direction: PluginSortDirection;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

// Main 按注册表顺序返回，即安装先后；默认沿用它，升级后列表不重排
export const DEFAULT_PLUGIN_SORT: PluginSortChoice = { key: 'installed', direction: 'asc' };
export const PLUGIN_SORT_STORAGE_KEY = 'enso-plugin-sort';

// 每个依据先给用户最想看的一端：名称 A→Z、启用在前、最新安装在前
const NATURAL_DIRECTION: Record<PluginSortKey, PluginSortDirection> = {
  name: 'asc',
  installed: 'desc',
  state: 'asc',
};

// 崩溃的插件仍算装着在用，排在启用之后、停用之前
const STATE_RANK: Record<ExtensionPluginSummary['state'], number> = {
  enabled: 0,
  crashed: 1,
  disabled: 2,
};

// numeric 让 "Plugin 2" 排在 "Plugin 10" 前；base 忽略大小写与重音
const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

type Compare = (a: ExtensionPluginSummary, b: ExtensionPluginSummary) => number;

const COMPARE: Record<PluginSortKey, Compare> = {
  name: (a, b) => nameCollator.compare(a.name, b.name),
  installed: (a, b) => a.installedAt - b.installedAt,
  state: (a, b) => STATE_RANK[a.state] - STATE_RANK[b.state],
};

const compareId: Compare = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function naturalDirection(key: PluginSortKey): PluginSortDirection {
  return NATURAL_DIRECTION[key];
}

/** 再点当前依据不重置方向，换依据才取它的自然方向 */
export function withSortKey(choice: PluginSortChoice, key: PluginSortKey): PluginSortChoice {
  return key === choice.key ? choice : { key, direction: naturalDirection(key) };
}

export function toggleSortDirection(choice: PluginSortChoice): PluginSortChoice {
  return { ...choice, direction: choice.direction === 'asc' ? 'desc' : 'asc' };
}

/** 方向只翻转主键；主键相同时固定按名称再按 id，列表刷新时顺序不抖动 */
export function sortPlugins(
  plugins: readonly ExtensionPluginSummary[],
  choice: PluginSortChoice
): ExtensionPluginSummary[] {
  const sign = choice.direction === 'desc' ? -1 : 1;
  const primary = COMPARE[choice.key];
  return [...plugins].sort((a, b) => sign * primary(a, b) || COMPARE.name(a, b) || compareId(a, b));
}

const isSortKey = (value: unknown): value is PluginSortKey =>
  value === 'name' || value === 'installed' || value === 'state';

const isSortDirection = (value: unknown): value is PluginSortDirection =>
  value === 'asc' || value === 'desc';

// 沙箱或隐私模式下读 localStorage 本身就会抛错
function globalStorage(): StorageLike | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readPluginSortChoice(
  storage: StorageLike | null = globalStorage()
): PluginSortChoice {
  try {
    const saved: unknown = JSON.parse(storage?.getItem(PLUGIN_SORT_STORAGE_KEY) ?? 'null');
    if (typeof saved !== 'object' || saved === null) return DEFAULT_PLUGIN_SORT;
    const { key, direction } = saved as Record<string, unknown>;
    return isSortKey(key) && isSortDirection(direction) ? { key, direction } : DEFAULT_PLUGIN_SORT;
  } catch {
    return DEFAULT_PLUGIN_SORT;
  }
}

export function writePluginSortChoice(
  choice: PluginSortChoice,
  storage: StorageLike | null = globalStorage()
): void {
  try {
    storage?.setItem(PLUGIN_SORT_STORAGE_KEY, JSON.stringify(choice));
  } catch {
    // 存不下只是下次回到默认顺序，不该打断设置页
  }
}
