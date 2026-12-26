import type { RemoteScreenPointerMode } from '@shared/computer/screenTouchGesture';

/** 手势不随电脑变，看过一次整部手机都算；所以不放进按电脑保存的 SCREEN_PREFS */
const seenKey = (mode: RemoteScreenPointerMode) => `enso-touch-guide-seen:${mode}`;

/** 手机存储写不进去时先记在内存里，免得每次断线重连都弹 */
const unsaved = new Set<RemoteScreenPointerMode>();

export function isTouchGuideSeen(mode: RemoteScreenPointerMode): boolean {
  if (unsaved.has(mode)) return true;
  try {
    return localStorage.getItem(seenKey(mode)) !== null;
  } catch {
    return false;
  }
}

export function markTouchGuideSeen(mode: RemoteScreenPointerMode): void {
  try {
    localStorage.setItem(seenKey(mode), '1');
  } catch {
    unsaved.add(mode);
  }
}
