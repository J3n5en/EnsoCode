import { execFile } from 'node:child_process';

/** 隐私防窥黑屏控制器：在被控端物理屏盖全黑穿透窗，并标记 contentProtection 使采集流透视底下桌面 */
export interface PrivacyScreenController {
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  dispose(): void;
}

export interface HostPowerController {
  lockScreen(): Promise<boolean>;
  sleepHost(): Promise<boolean>;
}

export interface HostDisplayModeController {
  setResolution(displayId: string, width: number, height: number): Promise<boolean>;
  restore(): Promise<void>;
}

function runCommand(file: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 5_000, windowsHide: true }, (err) => {
      resolve(!err);
    });
  });
}

function lockMacScreenNative(): boolean {
  try {
    const koffi = require('koffi') as typeof import('koffi');
    const login = koffi.load(
      '/System/Library/PrivateFrameworks/login.framework/Versions/Current/login'
    );
    const lockNow = login.func('void SACLockScreenImmediate()');
    lockNow();
    return true;
  } catch {
    return false;
  }
}

function lockWinScreenNative(): boolean {
  try {
    const koffi = require('koffi') as typeof import('koffi');
    const user32 = koffi.load('user32.dll');
    const lockWorkStation = user32.func('bool __stdcall LockWorkStation()');
    return Boolean(lockWorkStation());
  } catch {
    return false;
  }
}

/** 跨平台锁屏与休眠控制器（macOS + Windows；其他平台安全降级返回 false） */
export function createPlatformPowerController(): HostPowerController {
  return {
    async lockScreen() {
      if (process.platform === 'darwin') {
        if (lockMacScreenNative()) return true;
        return runCommand('pmset', ['displaysleepnow']);
      }
      if (process.platform === 'win32') {
        if (lockWinScreenNative()) return true;
        return runCommand('rundll32.exe', ['user32.dll,LockWorkStation']);
      }
      return false;
    },
    async sleepHost() {
      if (process.platform === 'darwin') {
        return runCommand('pmset', ['sleepnow']);
      }
      if (process.platform === 'win32') {
        return runCommand('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0']);
      }
      return false;
    },
  };
}

/** 跨平台临时分辨率切换与断开自动复原（macOS CoreGraphics / Windows ChangeDisplaySettingsW） */
export function createPlatformDisplayModeController(): HostDisplayModeController {
  let savedMac: { displayId: number; modePtr: unknown; release: () => void } | null = null;
  let winChanged = false;

  return {
    async setResolution(displayId, width, height) {
      if (process.platform === 'darwin') {
        return setMacDisplayResolution(displayId, width, height, (prev) => {
          savedMac ??= prev;
        });
      }
      if (process.platform === 'win32') {
        const ok = setWinDisplayResolution(width, height);
        if (ok) winChanged = true;
        return ok;
      }
      return false;
    },
    async restore() {
      if (savedMac) {
        const prev = savedMac;
        savedMac = null;
        try {
          prev.release();
        } catch {}
      }
      if (winChanged && process.platform === 'win32') {
        winChanged = false;
        restoreWinDisplayResolution();
      }
    },
  };
}

function setMacDisplayResolution(
  displayId: string,
  targetW: number,
  targetH: number,
  saveOriginal: (saved: { displayId: number; modePtr: unknown; release: () => void }) => void
): boolean {
  try {
    const koffi = require('koffi') as typeof import('koffi');
    const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
    const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
    const CGMainDisplayID = cg.func('uint32 CGMainDisplayID()');
    const CGDisplayCopyDisplayMode = cg.func('uintptr CGDisplayCopyDisplayMode(uint32 display)');
    const CGDisplayCopyAllDisplayModes = cg.func(
      'uintptr CGDisplayCopyAllDisplayModes(uint32 display, uintptr options)'
    );
    const CGDisplayModeGetWidth = cg.func('size_t CGDisplayModeGetWidth(uintptr mode)');
    const CGDisplayModeGetHeight = cg.func('size_t CGDisplayModeGetHeight(uintptr mode)');
    const CGDisplayModeGetPixelWidth = cg.func('size_t CGDisplayModeGetPixelWidth(uintptr mode)');
    const CGDisplayModeGetPixelHeight = cg.func('size_t CGDisplayModeGetPixelHeight(uintptr mode)');
    const CGDisplaySetDisplayMode = cg.func(
      'int32 CGDisplaySetDisplayMode(uint32 display, uintptr mode, uintptr options)'
    );
    const CFArrayGetCount = cf.func('intptr CFArrayGetCount(uintptr arr)');
    const CFArrayGetValueAtIndex = cf.func('uintptr CFArrayGetValueAtIndex(uintptr arr, intptr i)');
    const CFRelease = cf.func('void CFRelease(uintptr ref)');

    const rawId = Number(displayId.replace(/^display:/, ''));
    const did = Number.isInteger(rawId) && rawId > 0 ? rawId : (CGMainDisplayID() as number);
    const orig = CGDisplayCopyDisplayMode(did);
    const modes = CGDisplayCopyAllDisplayModes(did, 0);
    if (!modes) {
      if (orig) CFRelease(orig);
      return false;
    }

    let picked: unknown = null;
    const count = Number(CFArrayGetCount(modes));
    for (let i = 0; i < count; i += 1) {
      const m = CFArrayGetValueAtIndex(modes, i);
      const pw = Number(CGDisplayModeGetPixelWidth(m));
      const ph = Number(CGDisplayModeGetPixelHeight(m));
      const lw = Number(CGDisplayModeGetWidth(m));
      const lh = Number(CGDisplayModeGetHeight(m));
      if ((pw === targetW && ph === targetH) || (lw === targetW && lh === targetH)) {
        picked = m;
        break;
      }
    }

    let ok = false;
    if (picked) {
      ok = Number(CGDisplaySetDisplayMode(did, picked, 0)) === 0;
      if (ok && orig) {
        saveOriginal({
          displayId: did,
          modePtr: orig,
          release: () => {
            CGDisplaySetDisplayMode(did, orig, 0);
            CFRelease(orig);
          },
        });
      }
    }
    if (!ok && orig) CFRelease(orig);
    CFRelease(modes);
    return ok;
  } catch {
    return false;
  }
}

function setWinDisplayResolution(targetW: number, targetH: number): boolean {
  try {
    const koffi = require('koffi') as typeof import('koffi');
    const user32 = koffi.load('user32.dll');
    const DEVMODE_BYTES = 220;
    const ChangeDisplaySettingsW = user32.func(
      'int32 __stdcall ChangeDisplaySettingsW(uint8 *lpDevMode, uint32 dwFlags)'
    );
    const EnumDisplaySettingsW = user32.func(
      'bool __stdcall EnumDisplaySettingsW(uintptr lpszDeviceName, uint32 iModeNum, _Out_ uint8 *lpDevMode)'
    );
    const buf = Buffer.alloc(DEVMODE_BYTES);
    buf.writeUInt16LE(DEVMODE_BYTES, 68); // dmSize
    if (!EnumDisplaySettingsW(0, 0xffffffff, buf)) return false; // ENUM_CURRENT_SETTINGS
    // DM_PELSWIDTH (0x80000) | DM_PELSHEIGHT (0x100000)
    buf.writeUInt32LE(0x0018_0000, 72); // dmFields
    buf.writeUInt32LE(targetW, 172); // dmPelsWidth
    buf.writeUInt32LE(targetH, 176); // dmPelsHeight
    // CDS_FULLSCREEN = 4：临时切换，不改注册表持久化设置
    return Number(ChangeDisplaySettingsW(buf, 4)) === 0;
  } catch {
    return false;
  }
}

function restoreWinDisplayResolution(): void {
  try {
    const koffi = require('koffi') as typeof import('koffi');
    const user32 = koffi.load('user32.dll');
    const ChangeDisplaySettingsW = user32.func(
      'int32 __stdcall ChangeDisplaySettingsW(uintptr lpDevMode, uint32 dwFlags)'
    );
    ChangeDisplaySettingsW(0, 0);
  } catch {}
}
