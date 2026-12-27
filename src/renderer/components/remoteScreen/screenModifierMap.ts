import type {
  RemoteScreenModifier,
  RemoteScreenModifierMapMode,
} from '@shared/computer/remoteScreen';

const SMART_EDIT_KEYS: ReadonlySet<string> = new Set([
  'a',
  'b',
  'c',
  'f',
  'i',
  'k',
  'l',
  'n',
  'o',
  'p',
  'r',
  's',
  't',
  'u',
  'v',
  'w',
  'x',
  'y',
  'z',
  'Backspace',
  'ForwardDelete',
  'Enter',
]);

export function detectLocalPlatform(): 'darwin' | 'win32' | 'other' {
  if (typeof navigator === 'undefined') return 'other';
  const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`;
  if (/Mac|iPhone|iPad|iPod/i.test(ua)) return 'darwin';
  if (/Win/i.test(ua)) return 'win32';
  return 'other';
}

/**
 * 跨平台修饰键映射：
 * - direct：原样直通
 * - swap：全局互换 cmd ↔ ctrl
 * - smart：仅在 Mac ↔ Win/Linux 跨平台控屏时，把常用编辑快捷键（C/V/X/A/Z/S/F/W/T/R 等）
 *   自动映射为目标系统习惯，同时保留 Mac→Win 的 Ctrl+C（终端中断）不误改
 */
export function remapKeyboardModifiers(
  mods: readonly RemoteScreenModifier[],
  key: string,
  options: {
    mode: RemoteScreenModifierMapMode;
    localPlatform: 'darwin' | 'win32' | 'other';
    remotePlatform: string;
  }
): RemoteScreenModifier[] {
  if (mods.length === 0 || options.mode === 'direct') return [...mods];

  const swap = (list: readonly RemoteScreenModifier[]): RemoteScreenModifier[] => {
    const out: RemoteScreenModifier[] = [];
    for (const m of list) {
      const next: RemoteScreenModifier = m === 'cmd' ? 'ctrl' : m === 'ctrl' ? 'cmd' : m;
      if (!out.includes(next)) out.push(next);
    }
    return out;
  };

  if (options.mode === 'swap') return swap(mods);

  const localMac = options.localPlatform === 'darwin';
  const remoteMac = options.remotePlatform === 'darwin';
  if (localMac === remoteMac) return [...mods];

  const normalizedKey = key.length === 1 ? key.toLowerCase() : key;
  if (!SMART_EDIT_KEYS.has(normalizedKey)) return [...mods];

  if (localMac && !remoteMac) {
    // Mac 控 Windows/Linux：Cmd+C → Ctrl+C，但物理 Ctrl+C 保留给终端中断
    if (mods.includes('cmd') && !mods.includes('ctrl')) {
      return mods.map((m) => (m === 'cmd' ? 'ctrl' : m));
    }
    return [...mods];
  }

  // Windows/Linux 控 Mac：Ctrl+C → Cmd+C
  if (!localMac && remoteMac) {
    if (mods.includes('ctrl') && !mods.includes('cmd')) {
      return mods.map((m) => (m === 'ctrl' ? 'cmd' : m));
    }
  }
  return [...mods];
}

const SYSTEM_LOCK_CODES = [
  'Escape',
  'Tab',
  'MetaLeft',
  'MetaRight',
  'AltLeft',
  'AltRight',
  'KeyW',
  'KeyT',
  'KeyN',
  'KeyR',
  'Space',
];

interface NavigatorKeyboardLock {
  lock?(keyCodes?: string[]): Promise<void>;
  unlock?(): void;
}

export function acquireSystemKeyboardLock(): () => void {
  const kb =
    typeof navigator !== 'undefined'
      ? ((navigator as Navigator & { keyboard?: NavigatorKeyboardLock }).keyboard ?? null)
      : null;
  if (!kb || typeof kb.lock !== 'function') return () => {};
  let active = true;
  void Promise.resolve(kb.lock(SYSTEM_LOCK_CODES)).catch(() => undefined);
  return () => {
    if (!active) return;
    active = false;
    try {
      kb.unlock?.();
    } catch {}
  };
}
