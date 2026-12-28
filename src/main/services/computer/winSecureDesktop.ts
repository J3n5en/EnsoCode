import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const DESKTOP_READOBJECTS = 0x0001;
const ERROR_ACCESS_DENIED = 5;

let secureDesktopProbe: (() => boolean) | null | undefined;

/**
 * 判断交互式用户会话当前是否处于 UAC 安全桌面（winsta0\Winlogon）：
 * 普通权限进程在 Default 桌面下 OpenInputDesktop 返回有效句柄；
 * 切到 Winlogon 安全桌面后返回 0 且 GetLastError() === ERROR_ACCESS_DENIED (5)。
 */
export function isWinSecureDesktopActive(): boolean {
  if (process.platform !== 'win32') return false;
  if (secureDesktopProbe === undefined) {
    try {
      const koffi = require('koffi') as typeof import('koffi');
      const user32 = koffi.load('user32.dll');
      const kernel32 = koffi.load('kernel32.dll');
      const OpenInputDesktop = user32.func(
        'intptr __stdcall OpenInputDesktop(uint32 flags, bool inherit, uint32 access)'
      );
      const CloseDesktop = user32.func('bool __stdcall CloseDesktop(intptr desk)');
      const GetLastError = kernel32.func('uint32 __stdcall GetLastError()');
      secureDesktopProbe = () => {
        const h = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
        if (h && BigInt(h as number | bigint) !== 0n) {
          CloseDesktop(h);
          return false;
        }
        return Number(GetLastError()) === ERROR_ACCESS_DENIED;
      };
    } catch {
      secureDesktopProbe = null;
    }
  }
  try {
    return secureDesktopProbe ? secureDesktopProbe() : false;
  } catch {
    return false;
  }
}
