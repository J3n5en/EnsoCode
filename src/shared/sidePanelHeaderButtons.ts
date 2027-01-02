import { isPluginId } from './extensionPlugins/manifest';

/**
 * 右侧面板顶栏 pin 按钮的配置。
 *
 * pinned 是有序列表：只有列表里的面板/插件视图显示为顶栏图标按钮，顺序即从左到右的显示顺序。
 * 默认空列表（顶栏保持只有核心按钮）。
 */

export const SIDE_PANEL_HEADER_BUILTIN_IDS = [
  'terminal',
  'changes',
  'files',
  'artifacts',
  'browser',
  'btw',
  'workflow',
  'secretary',
] as const;

export type SidePanelHeaderBuiltinId = (typeof SIDE_PANEL_HEADER_BUILTIN_IDS)[number];

/** 插件视图按钮键：`plugin:<pluginId>:<viewId>`，与面板 id 同形 */
export type SidePanelHeaderPluginKey = `plugin:${string}:${string}`;

export type SidePanelHeaderButtonId = SidePanelHeaderBuiltinId | SidePanelHeaderPluginKey;

export interface SidePanelHeaderButtonsSettings {
  pinned: SidePanelHeaderButtonId[];
}

export const DEFAULT_SIDE_PANEL_HEADER_BUTTONS: SidePanelHeaderButtonsSettings = {
  pinned: [],
};

const VIEW_ID = /^[a-z][a-z0-9-]{0,31}$/;
const PLUGIN_PREFIX = 'plugin:';

export function sidePanelPluginHeaderKey(
  pluginId: string,
  viewId: string
): SidePanelHeaderPluginKey {
  return `plugin:${pluginId}:${viewId}`;
}

export function parseSidePanelPluginHeaderKey(
  value: unknown
): { pluginId: string; viewId: string } | undefined {
  if (typeof value !== 'string' || !value.startsWith(PLUGIN_PREFIX)) return undefined;
  const rest = value.slice(PLUGIN_PREFIX.length);
  const separator = rest.indexOf(':');
  if (separator <= 0 || separator >= rest.length - 1) return undefined;
  const pluginId = rest.slice(0, separator);
  const viewId = rest.slice(separator + 1);
  if (!isPluginId(pluginId) || !VIEW_ID.test(viewId)) return undefined;
  return { pluginId, viewId };
}

export function isSidePanelHeaderBuiltinId(value: unknown): value is SidePanelHeaderBuiltinId {
  return (SIDE_PANEL_HEADER_BUILTIN_IDS as readonly unknown[]).includes(value);
}

export function isSidePanelHeaderPluginKey(value: unknown): value is SidePanelHeaderPluginKey {
  return parseSidePanelPluginHeaderKey(value) !== undefined;
}

export function isSidePanelHeaderButtonId(value: unknown): value is SidePanelHeaderButtonId {
  return isSidePanelHeaderBuiltinId(value) || isSidePanelHeaderPluginKey(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 宽容归一化（本地存储 / 热更新路径）：
 * 非法 id 丢弃、重复项去重、保留顺序；传入 availablePluginKeys 时同时过滤已卸载/不存在的插件视图。
 */
export function sanitizeSidePanelHeaderButtons(
  raw: unknown,
  availablePluginKeys?: ReadonlySet<string>
): SidePanelHeaderButtonsSettings {
  if (!isPlainRecord(raw) || !Array.isArray(raw.pinned)) {
    return { pinned: [...DEFAULT_SIDE_PANEL_HEADER_BUTTONS.pinned] };
  }
  const seen = new Set<SidePanelHeaderButtonId>();
  const pinned: SidePanelHeaderButtonId[] = [];
  for (const entry of raw.pinned) {
    if (!isSidePanelHeaderButtonId(entry) || seen.has(entry)) continue;
    if (
      availablePluginKeys &&
      isSidePanelHeaderPluginKey(entry) &&
      !availablePluginKeys.has(entry)
    ) {
      continue;
    }
    seen.add(entry);
    pinned.push(entry);
  }
  return { pinned };
}

export function isSidePanelHeaderButtonPinned(
  settings: SidePanelHeaderButtonsSettings,
  id: SidePanelHeaderButtonId
): boolean {
  return settings.pinned.includes(id);
}

export function pinSidePanelHeaderButton(
  settings: SidePanelHeaderButtonsSettings,
  id: SidePanelHeaderButtonId
): SidePanelHeaderButtonsSettings {
  if (settings.pinned.includes(id)) return settings;
  return { pinned: [...settings.pinned, id] };
}

export function unpinSidePanelHeaderButton(
  settings: SidePanelHeaderButtonsSettings,
  id: SidePanelHeaderButtonId
): SidePanelHeaderButtonsSettings {
  if (!settings.pinned.includes(id)) return settings;
  return { pinned: settings.pinned.filter((entry) => entry !== id) };
}

export function reorderSidePanelHeaderButton(
  settings: SidePanelHeaderButtonsSettings,
  id: SidePanelHeaderButtonId,
  targetIndex: number
): SidePanelHeaderButtonsSettings {
  const from = settings.pinned.indexOf(id);
  if (
    from === -1 ||
    !Number.isInteger(targetIndex) ||
    targetIndex < 0 ||
    targetIndex >= settings.pinned.length ||
    from === targetIndex
  )
    return settings;
  const pinned = [...settings.pinned];
  pinned.splice(from, 1);
  pinned.splice(targetIndex, 0, id);
  return { pinned };
}

/** 上移 / 下移一个位置；越界返回原对象 */
export function moveSidePanelHeaderButton(
  settings: SidePanelHeaderButtonsSettings,
  id: SidePanelHeaderButtonId,
  direction: -1 | 1
): SidePanelHeaderButtonsSettings {
  const index = settings.pinned.indexOf(id);
  if (index === -1) return settings;
  return reorderSidePanelHeaderButton(settings, id, index + direction);
}
