import type { PairedDevice } from '@enso/pair';
import { SCREEN_PREFS, screenPrefKey } from '@shared/computer/screenPrefKeys';
import { linkDropStorageKey } from './desk/linkDropJournal';
import { migrateStore, type StoredDevice } from './deviceList';
import { outboxStorageKey } from './sendOutbox';
import { requestPersistence, syncPairedMark } from './storageGuard';

/**
 * 配对凭据持久化（多桌面）。含 contentKey，故存 localStorage（浏览器沙箱内），
 * 解绑后远程失效。
 */

/** 旧单配对键：读到即迁移进列表键 */
const LEGACY_KEY = 'enso-phone-pairing';
const DEVICES_KEY = 'enso-phone-devices';
const ACTIVE_KEY = 'enso-phone-active-device';

export function loadDevices(): StoredDevice[] {
  const legacyRaw = localStorage.getItem(LEGACY_KEY);
  const list = migrateStore(localStorage.getItem(DEVICES_KEY), legacyRaw);
  if (legacyRaw && list.length > 0) {
    saveDevices(list);
    localStorage.removeItem(LEGACY_KEY);
    if (!localStorage.getItem(ACTIVE_KEY)) saveActiveDeviceId(list[0].pairId);
  }
  return list;
}

export function saveDevices(devices: StoredDevice[]): void {
  localStorage.setItem(DEVICES_KEY, JSON.stringify(devices));
  // 配对凭据落盘时顺带申请持久存储、更新「配过对」标记（存储被清后据此说明原因）
  void syncPairedMark(devices.length > 0);
  if (devices.length > 0) void requestPersistence();
}

export function loadActiveDeviceId(): string | null {
  return localStorage.getItem(ACTIVE_KEY);
}

export function saveActiveDeviceId(pairId: string | null): void {
  if (pairId) localStorage.setItem(ACTIVE_KEY, pairId);
  else localStorage.removeItem(ACTIVE_KEY);
}

/** 解绑某台：顺带清掉遗留的旧键、发件箱、断链诊断日志与控屏选项 */
export function clearDeviceData(pairId: string): void {
  localStorage.removeItem(`enso-phone-cursors:${pairId}`);
  localStorage.removeItem(`enso-phone-last-session:${pairId}`);
  localStorage.removeItem(`enso-phone-last-bot-chat:${pairId}`);
  localStorage.removeItem(outboxStorageKey(pairId));
  localStorage.removeItem(linkDropStorageKey(pairId));
  for (const name of SCREEN_PREFS) localStorage.removeItem(screenPrefKey(name, pairId));
}

export type { PairedDevice, StoredDevice };
