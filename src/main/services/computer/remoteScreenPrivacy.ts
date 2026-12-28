import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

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

/** 一次成功的切换；restore 把它变回切之前的样子，release 只是放掉记录 */
export interface AppliedDisplayMode {
  restore(): void;
  /** 同一块屏已经记过最早的原模式时，这份记录只释放不还原 */
  release(): void;
}

export type DisplayModeApply = (
  displayId: string,
  width: number,
  height: number
) => AppliedDisplayMode | null;

/**
 * 每块屏各记一份原模式，断开时逐块还原。
 * 同一块屏切了第二次，原模式仍然是第一次之前的那个（第二次拿到的「原模式」释放掉）。
 */
export function createDisplayModeController(
  applyMode: DisplayModeApply
): HostDisplayModeController {
  const saved = new Map<string, { mode: AppliedDisplayMode; width: number; height: number }>();

  return {
    async setResolution(displayId, width, height) {
      const prev = saved.get(displayId);
      if (prev && prev.width === width && prev.height === height) return true;
      const applied = applyMode(displayId, width, height);
      if (!applied) return false;
      if (prev) {
        prev.width = width;
        prev.height = height;
        try {
          applied.release();
        } catch {}
      } else {
        saved.set(displayId, { mode: applied, width, height });
      }
      return true;
    },
    async restore() {
      const entries = [...saved.values()];
      saved.clear();
      for (const entry of entries) {
        try {
          entry.mode.restore();
        } catch {}
      }
    },
  };
}

export interface DisplayModeCandidate {
  width: number;
  height: number;
  refreshRate?: number;
  bitsPerPel?: number;
  /** 可选索引或句柄，用于回溯原始系统模式对象 */
  index?: number;
}

/**
 * 从系统枚举出的显示器模式中挑选最贴合目标宽高的一项：
 * 1. 有精确宽高匹配时直接选刷新率最高的一档；
 * 2. 否则按“长宽比最接近 > 像素面积最接近 > 刷新率更高”打分，让免驱动模式也能自适应客户端窗口比例。
 */
export function pickBestDisplayMode<T extends DisplayModeCandidate>(
  modes: readonly T[],
  targetW: number,
  targetH: number
): T | null {
  if (modes.length === 0 || targetW <= 0 || targetH <= 0) return null;
  const maxBpp = modes.reduce((best, m) => Math.max(best, m.bitsPerPel ?? 0), 0);
  const pool = maxBpp >= 32 ? modes.filter((m) => (m.bitsPerPel ?? 32) >= 32) : [...modes];

  const exact = pool.filter((m) => m.width === targetW && m.height === targetH);
  if (exact.length > 0) {
    return exact.sort((a, b) => (b.refreshRate ?? 0) - (a.refreshRate ?? 0))[0];
  }

  const usable = pool.filter((m) => m.width >= 640 && m.height >= 480);
  const candidates = usable.length > 0 ? usable : pool;
  const targetAspect = targetW / targetH;
  const targetArea = targetW * targetH;

  let best: T | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const mode of candidates) {
    if (mode.width <= 0 || mode.height <= 0) continue;
    const aspectErr = Math.abs(Math.log(mode.width / mode.height / targetAspect));
    const areaErr = Math.abs(Math.log((mode.width * mode.height) / targetArea));
    // 优先贴合长宽比减少黑边，再尽量接近目标像素面积；同档优先高刷
    const score = aspectErr * 4 + areaErr * 0.5 - Math.min(mode.refreshRate ?? 0, 240) * 0.0001;
    if (score < bestScore) {
      bestScore = score;
      best = mode;
    }
  }
  return best;
}

/** 跨平台临时分辨率切换与断开自动复原（macOS CoreGraphics / Windows ChangeDisplaySettingsExW） */
export function createPlatformDisplayModeController(
  resolveDisplayBounds?: (
    displayId: string
  ) => { x: number; y: number; width: number; height: number } | null
): HostDisplayModeController {
  return createDisplayModeController((displayId, width, height) => {
    if (process.platform === 'darwin') return applyMacDisplayResolution(displayId, width, height);
    if (process.platform === 'win32') {
      const bounds = resolveDisplayBounds?.(displayId) ?? null;
      return applyWinDisplayResolution(bounds, width, height);
    }
    return null;
  });
}

function applyMacDisplayResolution(
  displayId: string,
  targetW: number,
  targetH: number
): AppliedDisplayMode | null {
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
      return null;
    }

    const candidates: Array<DisplayModeCandidate & { ref: unknown }> = [];
    const count = Number(CFArrayGetCount(modes));
    for (let i = 0; i < count; i += 1) {
      const m = CFArrayGetValueAtIndex(modes, i);
      const pw = Number(CGDisplayModeGetPixelWidth(m));
      const ph = Number(CGDisplayModeGetPixelHeight(m));
      const lw = Number(CGDisplayModeGetWidth(m));
      const lh = Number(CGDisplayModeGetHeight(m));
      if (pw > 0 && ph > 0) candidates.push({ width: pw, height: ph, ref: m });
      if (lw > 0 && lh > 0 && (lw !== pw || lh !== ph)) {
        candidates.push({ width: lw, height: lh, ref: m });
      }
    }
    const picked = pickBestDisplayMode(candidates, targetW, targetH)?.ref ?? null;

    const ok = picked ? Number(CGDisplaySetDisplayMode(did, picked, 0)) === 0 : false;
    CFRelease(modes);
    if (!ok) {
      if (orig) CFRelease(orig);
      return null;
    }
    if (!orig) return { restore: () => {}, release: () => {} };
    return {
      restore: () => {
        CGDisplaySetDisplayMode(did, orig, 0);
        CFRelease(orig);
      },
      release: () => CFRelease(orig),
    };
  } catch {
    return null;
  }
}

const WIN_DEVMODE_BYTES = 220;
const WIN_DISPLAY_DEVICE_W_BYTES = 840;
const DISPLAY_DEVICE_ATTACHED_TO_DESKTOP = 0x1;
const ENUM_CURRENT_SETTINGS = 0xffff_ffff;
const DM_PELSWIDTH = 0x0008_0000;
const DM_PELSHEIGHT = 0x0010_0000;
const DM_DISPLAYFREQUENCY = 0x0040_0000;
const CDS_FULLSCREEN = 4;

function toUtf16NullBuf(text: string): Buffer {
  return Buffer.from(`${text}\0`, 'utf16le');
}

/** 按显示器物理坐标查找对应的 Windows GDI 设备名（如 `\\.\DISPLAY1`） */
export function resolveWinDisplayDeviceName(
  bounds: { x: number; y: number; width: number; height: number } | null
): string | null {
  if (process.platform !== 'win32' || !bounds) return null;
  try {
    const koffi = require('koffi') as typeof import('koffi');
    const user32 = koffi.load('user32.dll');
    const EnumDisplayDevicesW = user32.func(
      'bool __stdcall EnumDisplayDevicesW(uint8 *lpDevice, uint32 iDevNum, _Inout_ uint8 *lpDisplayDevice, uint32 dwFlags)'
    );
    const EnumDisplaySettingsW = user32.func(
      'bool __stdcall EnumDisplaySettingsW(uint8 *lpszDeviceName, uint32 iModeNum, _Inout_ uint8 *lpDevMode)'
    );
    let originMatch: string | null = null;
    for (let i = 0; i < 64; i += 1) {
      const dd = Buffer.alloc(WIN_DISPLAY_DEVICE_W_BYTES);
      dd.writeUInt32LE(WIN_DISPLAY_DEVICE_W_BYTES, 0);
      if (!EnumDisplayDevicesW(null, i, dd, 0)) break;
      // StateFlags offset in DISPLAY_DEVICEW: cb(4) + DeviceName[32](64) + DeviceString[128](256) = 324
      const flags = dd.readUInt32LE(324);
      if ((flags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP) === 0) continue;
      const devName = dd.subarray(4, 68).toString('utf16le').replace(/\0.*$/u, '');
      if (!devName) continue;
      const dm = Buffer.alloc(WIN_DEVMODE_BYTES);
      dm.writeUInt16LE(WIN_DEVMODE_BYTES, 68);
      if (!EnumDisplaySettingsW(toUtf16NullBuf(devName), ENUM_CURRENT_SETTINGS, dm)) continue;
      // DEVMODEW: dmPosition.x @ 76, dmPosition.y @ 80, dmPelsWidth @ 172, dmPelsHeight @ 176
      const x = dm.readInt32LE(76);
      const y = dm.readInt32LE(80);
      const w = dm.readUInt32LE(172);
      const h = dm.readUInt32LE(176);
      if (x === Math.round(bounds.x) && y === Math.round(bounds.y)) {
        if (w === Math.round(bounds.width) && h === Math.round(bounds.height)) return devName;
        originMatch ??= devName;
      }
    }
    return originMatch;
  } catch {
    return null;
  }
}

export function applyWinDisplayModeOnDevice(
  deviceName: string | null,
  targetW: number,
  targetH: number
): AppliedDisplayMode | null {
  try {
    const koffi = require('koffi') as typeof import('koffi');
    const user32 = koffi.load('user32.dll');
    const ChangeDisplaySettingsExW = user32.func(
      'int32 __stdcall ChangeDisplaySettingsExW(uint8 *lpszDeviceName, uint8 *lpDevMode, uintptr hwnd, uint32 dwFlags, uintptr lParam)'
    );
    const EnumDisplaySettingsW = user32.func(
      'bool __stdcall EnumDisplaySettingsW(uint8 *lpszDeviceName, uint32 iModeNum, _Inout_ uint8 *lpDevMode)'
    );
    const nameBuf = deviceName ? toUtf16NullBuf(deviceName) : null;

    // 枚举当前显示器支持的全部模式，优先精确匹配，其次按视口长宽比和面积自动择优
    const modes: Array<DisplayModeCandidate & { buf: Buffer }> = [];
    for (let idx = 0; idx < 512; idx += 1) {
      const dm = Buffer.alloc(WIN_DEVMODE_BYTES);
      dm.writeUInt16LE(WIN_DEVMODE_BYTES, 68);
      if (!EnumDisplaySettingsW(nameBuf, idx, dm)) break;
      const w = dm.readUInt32LE(172);
      const h = dm.readUInt32LE(176);
      const bpp = dm.readUInt32LE(168);
      const hz = dm.readUInt32LE(184);
      if (w > 0 && h > 0) {
        modes.push({ width: w, height: h, bitsPerPel: bpp, refreshRate: hz, buf: dm });
      }
    }

    const picked = pickBestDisplayMode(modes, targetW, targetH);
    const applyBuf = Buffer.alloc(WIN_DEVMODE_BYTES);
    applyBuf.writeUInt16LE(WIN_DEVMODE_BYTES, 68);
    if (!EnumDisplaySettingsW(nameBuf, ENUM_CURRENT_SETTINGS, applyBuf)) return null;

    const chosenW = picked?.width ?? targetW;
    const chosenH = picked?.height ?? targetH;
    const chosenHz = picked?.refreshRate ?? 0;
    let fields = DM_PELSWIDTH | DM_PELSHEIGHT;
    applyBuf.writeUInt32LE(chosenW, 172);
    applyBuf.writeUInt32LE(chosenH, 176);
    if (chosenHz > 0) {
      fields |= DM_DISPLAYFREQUENCY;
      applyBuf.writeUInt32LE(chosenHz, 184);
    }
    applyBuf.writeUInt32LE(fields, 72);

    // CDS_FULLSCREEN = 4 临时切换不写注册表；个别虚拟屏拒绝 CDS_FULLSCREEN 时退回 flags=0
    let status = Number(ChangeDisplaySettingsExW(nameBuf, applyBuf, 0, CDS_FULLSCREEN, 0));
    if (status !== 0) {
      status = Number(ChangeDisplaySettingsExW(nameBuf, applyBuf, 0, 0, 0));
    }
    if (status !== 0) return null;
    return {
      restore: () => restoreWinDisplayResolution(deviceName),
      release: () => {},
    };
  } catch {
    return null;
  }
}

function applyWinDisplayResolution(
  bounds: { x: number; y: number; width: number; height: number } | null,
  targetW: number,
  targetH: number
): AppliedDisplayMode | null {
  const deviceName = resolveWinDisplayDeviceName(bounds);
  return applyWinDisplayModeOnDevice(deviceName, targetW, targetH);
}

function restoreWinDisplayResolution(deviceName: string | null): void {
  try {
    const koffi = require('koffi') as typeof import('koffi');
    const user32 = koffi.load('user32.dll');
    const ChangeDisplaySettingsExW = user32.func(
      'int32 __stdcall ChangeDisplaySettingsExW(uint8 *lpszDeviceName, uint8 *lpDevMode, uintptr hwnd, uint32 dwFlags, uintptr lParam)'
    );
    const nameBuf = deviceName ? toUtf16NullBuf(deviceName) : null;
    ChangeDisplaySettingsExW(nameBuf, null, 0, 0, 0);
  } catch {}
}
