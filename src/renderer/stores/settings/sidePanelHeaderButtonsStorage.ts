import {
  DEFAULT_SIDE_PANEL_HEADER_BUTTONS,
  type SidePanelHeaderButtonsSettings,
  sanitizeSidePanelHeaderButtons,
} from '@shared/sidePanelHeaderButtons';
import { useSyncExternalStore } from 'react';

export const SIDE_PANEL_HEADER_BUTTONS_STORAGE_KEY = 'enso-side-panel-header-buttons';

let cachedRaw: string | null | undefined;
let cachedState: SidePanelHeaderButtonsSettings = DEFAULT_SIDE_PANEL_HEADER_BUTTONS;
const listeners = new Set<() => void>();

export function readSidePanelHeaderButtons(): SidePanelHeaderButtonsSettings {
  try {
    const raw = localStorage.getItem(SIDE_PANEL_HEADER_BUTTONS_STORAGE_KEY);
    if (raw === cachedRaw) return cachedState;
    cachedRaw = raw;
    cachedState = raw
      ? sanitizeSidePanelHeaderButtons(JSON.parse(raw))
      : DEFAULT_SIDE_PANEL_HEADER_BUTTONS;
    return cachedState;
  } catch {
    cachedRaw = null;
    cachedState = DEFAULT_SIDE_PANEL_HEADER_BUTTONS;
    return cachedState;
  }
}

export function writeSidePanelHeaderButtons(
  next: unknown,
  availablePluginKeys?: ReadonlySet<string>
): void {
  const sanitized = sanitizeSidePanelHeaderButtons(next, availablePluginKeys);
  const serialized = JSON.stringify(sanitized);
  cachedRaw = serialized;
  cachedState = sanitized;
  try {
    localStorage.setItem(SIDE_PANEL_HEADER_BUTTONS_STORAGE_KEY, serialized);
  } catch {
    // 隐私模式或配额满时保留内存态
  }
  for (const listener of listeners) listener();
}

export function updateSidePanelHeaderButtons(
  updater: (prev: SidePanelHeaderButtonsSettings) => SidePanelHeaderButtonsSettings,
  availablePluginKeys?: ReadonlySet<string>
): void {
  writeSidePanelHeaderButtons(updater(readSidePanelHeaderButtons()), availablePluginKeys);
}

/** 插件卸载后把持久化配置里已不存在的插件视图清掉；没有变化时不写盘 */
export function pruneSidePanelHeaderButtons(availablePluginKeys: ReadonlySet<string>): void {
  const current = readSidePanelHeaderButtons();
  const sanitized = sanitizeSidePanelHeaderButtons(current, availablePluginKeys);
  if (JSON.stringify(sanitized) === JSON.stringify(current)) return;
  writeSidePanelHeaderButtons(sanitized, availablePluginKeys);
}

export function subscribeSidePanelHeaderButtons(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSidePanelHeaderButtons(): SidePanelHeaderButtonsSettings {
  return useSyncExternalStore(
    subscribeSidePanelHeaderButtons,
    readSidePanelHeaderButtons,
    () => DEFAULT_SIDE_PANEL_HEADER_BUTTONS
  );
}

/** 测试用：重置内存缓存 */
export function resetSidePanelHeaderButtonsCacheForTest(): void {
  cachedRaw = undefined;
  cachedState = DEFAULT_SIDE_PANEL_HEADER_BUTTONS;
}
