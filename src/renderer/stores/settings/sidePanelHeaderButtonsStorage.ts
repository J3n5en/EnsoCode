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
let storageListening = false;

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== null && event.key !== SIDE_PANEL_HEADER_BUTTONS_STORAGE_KEY) return;
  cachedRaw = undefined;
  for (const listener of listeners) listener();
}

function readRawStorage(): { ok: true; raw: string | null } | { ok: false } {
  try {
    return { ok: true, raw: localStorage.getItem(SIDE_PANEL_HEADER_BUTTONS_STORAGE_KEY) };
  } catch {
    return { ok: false };
  }
}

export function readSidePanelHeaderButtons(): SidePanelHeaderButtonsSettings {
  const stored = readRawStorage();
  if (!stored.ok) return cachedState;
  if (stored.raw === cachedRaw) return cachedState;
  cachedRaw = stored.raw;
  try {
    cachedState = stored.raw
      ? sanitizeSidePanelHeaderButtons(JSON.parse(stored.raw))
      : DEFAULT_SIDE_PANEL_HEADER_BUTTONS;
    return cachedState;
  } catch {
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
  cachedState = sanitized;
  try {
    localStorage.setItem(SIDE_PANEL_HEADER_BUTTONS_STORAGE_KEY, serialized);
    cachedRaw = serialized;
  } catch {
    // 隐私模式或配额满时保留内存态，对齐当前盘面值避免紧随其后的读取覆盖内存态
    const stored = readRawStorage();
    cachedRaw = stored.ok ? stored.raw : undefined;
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
  if (
    !storageListening &&
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    window.addEventListener('storage', handleStorageEvent);
    storageListening = true;
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && storageListening && typeof window !== 'undefined') {
      window.removeEventListener('storage', handleStorageEvent);
      storageListening = false;
    }
  };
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
