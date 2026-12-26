import { type ScreenPref, screenPrefKey } from '@shared/computer/screenPrefKeys';
import { remoteImagePrefix } from '@/lib/remoteImage';

/** 手机存储写不进去时先记在内存里，至少撑到 App 关闭 */
const unsaved = new Map<string, string>();

/** 当前打开的是哪台配对的电脑，取自 /desk/li/<pairId>/；没有配对时那一段是 _ */
function currentPairId(): string | null {
  const encoded = /\/li\/([^/]+)\/$/.exec(remoteImagePrefix() ?? '')?.[1];
  return encoded && encoded !== '_' ? decodeURIComponent(encoded) : null;
}

export function readScreenPref(name: ScreenPref): string | null {
  const key = screenPrefKey(name, currentPairId());
  const kept = unsaved.get(key);
  if (kept !== undefined) return kept;
  try {
    return localStorage.getItem(key) ?? localStorage.getItem(screenPrefKey(name, null));
  } catch {
    return null;
  }
}

/** 只存用户亲手选的；临时回落和自动降档不要写进来 */
export function writeScreenPref(name: ScreenPref, value: string): void {
  const key = screenPrefKey(name, currentPairId());
  try {
    localStorage.setItem(key, value);
    unsaved.delete(key);
  } catch {
    unsaved.set(key, value);
  }
}
