import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const DESKTOP_READOBJECTS = 0x0001;
const ERROR_ACCESS_DENIED = 5;

let desktopStateProbe: (() => boolean | null) | null | undefined;

/**
 * 判断交互式用户会话当前是否处于 Winlogon 桌面（锁屏界面或 UAC 安全桌面）：
 * 普通权限进程在 Default 桌面下 OpenInputDesktop 返回有效句柄；
 * 切到 Winlogon 安全桌面后返回 0 且 GetLastError() === ERROR_ACCESS_DENIED (5)。
 * 其他错误无法判断，返回 null。
 */
export function winDesktopLockedState(): boolean | null {
  if (process.platform !== 'win32') return null;
  if (desktopStateProbe === undefined) {
    try {
      const koffi = require('koffi') as typeof import('koffi');
      const user32 = koffi.load('user32.dll');
      const kernel32 = koffi.load('kernel32.dll');
      const OpenInputDesktop = user32.func(
        'intptr __stdcall OpenInputDesktop(uint32 flags, bool inherit, uint32 access)'
      );
      const CloseDesktop = user32.func('bool __stdcall CloseDesktop(intptr desk)');
      const GetLastError = kernel32.func('uint32 __stdcall GetLastError()');
      desktopStateProbe = () => {
        const h = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
        if (h && BigInt(h as number | bigint) !== 0n) {
          CloseDesktop(h);
          return false;
        }
        const error = Number(GetLastError());
        if (error === ERROR_ACCESS_DENIED) return true;
        return null;
      };
    } catch {
      desktopStateProbe = null;
    }
  }
  try {
    return desktopStateProbe ? desktopStateProbe() : null;
  } catch {
    return null;
  }
}

export function isWinSecureDesktopActive(): boolean {
  return winDesktopLockedState() === true;
}
