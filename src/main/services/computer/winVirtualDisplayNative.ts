import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import type { SourceRect } from '@shared/computer/remoteScreen';
import type {
  VirtualDisplayModeSpec,
  VirtualDisplaySpec,
} from '@shared/computer/virtualDisplayPlan';
import { applyWinDisplayModeOnDevice, resolveWinDisplayDeviceName } from './remoteScreenPrivacy';
import type { VirtualDisplayHandle, VirtualDisplayNative } from './virtualDisplayNative';

const require = createRequire(import.meta.url);

/**
 * SudoVDA (SudoMaker/SudoVDA, used by Apollo/Sunshine) IOCTL constants.
 * CTL_CODE(FILE_DEVICE_UNKNOWN (0x22), func, METHOD_BUFFERED (0), FILE_ANY_ACCESS (0))
 */
export const SUDOVDA_IOCTL_ADD_DISPLAY = 0x0022_2000; // func 0x800
export const SUDOVDA_IOCTL_REMOVE_DISPLAY = 0x0022_2004; // func 0x801
export const SUDOVDA_IOCTL_GET_WATCHDOG = 0x0022_200c; // func 0x803
export const SUDOVDA_IOCTL_DRIVER_PING = 0x0022_2220; // func 0x888
export const SUDOVDA_IOCTL_GET_PROTOCOL_VERSION = 0x0022_23fc; // func 0x8FF

/** {e5bcc234-1e0c-418a-a0d4-ef8b7501414d} in Windows mixed-endian GUID binary layout */
export const SUDOVDA_INTERFACE_GUID = Buffer.from([
  0x34, 0xc2, 0xbc, 0xe5, 0x0c, 0x1e, 0x8a, 0x41, 0xa0, 0xd4, 0xef, 0x8b, 0x75, 0x01, 0x41, 0x4d,
]);

export const SUDOVDA_PROTOCOL_MIN_MAJOR = 0;
export const SUDOVDA_PROTOCOL_MIN_MINOR = 2;

export function isSudoVdaProtocolCompatible(major: number, minor: number): boolean {
  return major === SUDOVDA_PROTOCOL_MIN_MAJOR && minor >= SUDOVDA_PROTOCOL_MIN_MINOR;
}

/**
 * Encodes `VIRTUAL_DISPLAY_ADD_PARAMS` (56 bytes):
 *   UINT Width (4) + UINT Height (4) + UINT RefreshRate (4, mHz) +
 *   GUID MonitorGuid (16) + CHAR DeviceName[14] + CHAR SerialNumber[14]
 */
export function encodeAddVirtualDisplayParams(input: {
  width: number;
  height: number;
  refreshRateMhz: number;
  monitorGuid: Buffer;
  deviceName: string;
  serialNumber: string;
}): Buffer {
  const buf = Buffer.alloc(56);
  buf.writeUInt32LE(Math.max(2, Math.round(input.width)) >>> 0, 0);
  buf.writeUInt32LE(Math.max(2, Math.round(input.height)) >>> 0, 4);
  buf.writeUInt32LE(Math.max(1000, Math.round(input.refreshRateMhz)) >>> 0, 8);
  input.monitorGuid.copy(buf, 12, 0, Math.min(16, input.monitorGuid.length));
  buf.write(input.deviceName.slice(0, 13), 28, 13, 'ascii');
  buf.write(input.serialNumber.slice(0, 13), 42, 13, 'ascii');
  return buf;
}

export interface WinVirtualDisplayBindings {
  isDriverReady(): boolean;
  addVirtualDisplay(input: {
    width: number;
    height: number;
    refreshRateMhz: number;
    monitorGuid: Buffer;
    deviceName: string;
    serialNumber: string;
  }): boolean;
  removeVirtualDisplay(monitorGuid: Buffer): boolean;
  getWatchdogTimeoutSec(): number | null;
  pingDriver(): boolean;
  onlineDisplayIds(): number[];
  applyDisplayMode(displayId: number, width: number, height: number): boolean;
  closeDevice?(): void;
}

/**
 * Windows SudoVDA 安全物理分辨率上限：
 * SudoVDA 创建的是 1× 物理显示器而非 macOS 2× Retina 缓冲，传入 1768×3836 / 3840×2400 等超限尺寸
 * 会直接触发部分核显驱动（如 AMD Radeon 780M `amdxx64.dll`）在 WGC/硬编切源时访问违例崩溃甚至拖死整机。
 */
const WIN_VD_MAX_WIDTH = 2560;
const WIN_VD_MAX_HEIGHT = 2160;
const WIN_VD_MIN_DIM = 240;

export function resolveWinVirtualDisplaySize(spec: VirtualDisplaySpec): {
  width: number;
  height: number;
} {
  const primary = spec.modes[0];
  let w = primary?.width ?? spec.logicalWidth;
  let h = primary?.height ?? spec.logicalHeight;
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { width: 1280, height: 800 };
  }
  if (w > WIN_VD_MAX_WIDTH || h > WIN_VD_MAX_HEIGHT) {
    const scale = Math.min(WIN_VD_MAX_WIDTH / w, WIN_VD_MAX_HEIGHT / h);
    w *= scale;
    h *= scale;
  }
  const width = Math.max(WIN_VD_MIN_DIM, Math.min(WIN_VD_MAX_WIDTH, Math.round(w / 2) * 2));
  const height = Math.max(WIN_VD_MIN_DIM, Math.min(WIN_VD_MAX_HEIGHT, Math.round(h / 2) * 2));
  return { width, height };
}

interface WinVdInternalHandle {
  monitorGuid: Buffer;
  displayId: number;
  width: number;
  height: number;
}

export interface WinVirtualDisplayNativeOptions {
  onlineTimeoutMs?: number;
  offlineTimeoutMs?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  randomGuid?: () => Buffer;
}

const DEFAULT_ONLINE_TIMEOUT_MS = 4_000;
const DEFAULT_OFFLINE_TIMEOUT_MS = 2_500;
const DEFAULT_POLL_INTERVAL_MS = 50;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function createWinVirtualDisplayNative(
  bindings: WinVirtualDisplayBindings,
  options?: WinVirtualDisplayNativeOptions
): VirtualDisplayNative {
  const onlineTimeoutMs = options?.onlineTimeoutMs ?? DEFAULT_ONLINE_TIMEOUT_MS;
  const offlineTimeoutMs = options?.offlineTimeoutMs ?? DEFAULT_OFFLINE_TIMEOUT_MS;
  const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const sleep = options?.sleep ?? defaultSleep;
  const now = options?.now ?? Date.now;
  const randomGuid = options?.randomGuid ?? (() => randomBytes(16));

  const activeHandles = new Map<WinVdInternalHandle, number>();
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;

  const ensureWatchdog = () => {
    if (watchdogTimer) return;
    const timeoutSec = bindings.getWatchdogTimeoutSec();
    if (!timeoutSec || timeoutSec <= 0) return;
    const intervalMs = Math.max(1_000, Math.floor((timeoutSec * 1_000) / 3));
    bindings.pingDriver();
    watchdogTimer = setInterval(() => {
      if (activeHandles.size === 0) {
        stopWatchdog();
        return;
      }
      bindings.pingDriver();
    }, intervalMs);
    watchdogTimer.unref?.();
  };

  const stopWatchdog = () => {
    if (!watchdogTimer) return;
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  };

  /** 没有活动虚拟屏时释放探测/创建失败留下的设备句柄，避免驱动卸载因句柄被占用而失败或延迟到重启 */
  const releaseIdleDevice = () => {
    if (activeHandles.size === 0) bindings.closeDevice?.();
  };

  const onlineDisplayIds = (): number[] => bindings.onlineDisplayIds();
  const isOnline = (displayId: number): boolean =>
    displayId !== 0 && onlineDisplayIds().includes(displayId);

  const waitForNewDisplay = async (before: ReadonlySet<number>): Promise<number | null> => {
    const deadline = now() + Math.max(0, onlineTimeoutMs);
    while (true) {
      const added = onlineDisplayIds().find((id) => !before.has(id));
      if (added !== undefined) return added;
      const remaining = deadline - now();
      if (remaining <= 0) return null;
      await sleep(Math.min(pollIntervalMs, remaining));
    }
  };

  const waitUntilOffline = async (displayId: number): Promise<void> => {
    const deadline = now() + Math.max(0, offlineTimeoutMs);
    while (isOnline(displayId)) {
      const remaining = deadline - now();
      if (remaining <= 0) return;
      await sleep(Math.min(pollIntervalMs, remaining));
    }
  };

  return {
    isSupported: () => {
      const ready = bindings.isDriverReady();
      if (ready) releaseIdleDevice();
      return ready;
    },
    onlineDisplayIds,
    isOnline,

    async create(spec: VirtualDisplaySpec): Promise<VirtualDisplayHandle | null> {
      if (spec.modes.length === 0 || !bindings.isDriverReady()) return null;

      const serial = spec.serialCandidates[0] ?? 1;
      const beforeIds = new Set(onlineDisplayIds());
      const monitorGuid = randomGuid();
      const targetSize = resolveWinVirtualDisplaySize(spec);
      const topRefreshHz = Math.max(30, Math.round(spec.modes[0]?.refreshRate ?? 60));
      const refreshRateMhz = topRefreshHz * 1_000;

      ensureWatchdog();
      const added = bindings.addVirtualDisplay({
        width: targetSize.width,
        height: targetSize.height,
        refreshRateMhz,
        monitorGuid,
        deviceName: 'EnsoCode',
        serialNumber: `enso-${serial}`,
      });
      if (!added) {
        if (activeHandles.size === 0) {
          stopWatchdog();
          releaseIdleDevice();
        }
        return null;
      }

      const displayId = await waitForNewDisplay(beforeIds);
      if (displayId === null) {
        bindings.removeVirtualDisplay(monitorGuid);
        if (activeHandles.size === 0) {
          stopWatchdog();
          releaseIdleDevice();
        }
        return null;
      }

      const handle: WinVdInternalHandle = {
        monitorGuid,
        displayId,
        width: targetSize.width,
        height: targetSize.height,
      };
      activeHandles.set(handle, displayId);
      return { displayId, serial, handle };
    },

    applyModes(
      handle: unknown,
      modes: readonly VirtualDisplayModeSpec[],
      _hiDPI: boolean
    ): boolean {
      const entry = handle as WinVdInternalHandle | null;
      if (!entry || !activeHandles.has(entry) || modes.length === 0) return false;
      const primary = modes[0];
      if (primary.width === entry.width && primary.height === entry.height) return true;
      const applied = bindings.applyDisplayMode(entry.displayId, primary.width, primary.height);
      if (applied) {
        entry.width = primary.width;
        entry.height = primary.height;
      }
      return applied;
    },

    async destroy(handle: unknown): Promise<void> {
      const entry = handle as WinVdInternalHandle | null;
      if (!entry || !activeHandles.has(entry)) return;
      activeHandles.delete(entry);
      bindings.removeVirtualDisplay(entry.monitorGuid);
      await waitUntilOffline(entry.displayId);
      if (activeHandles.size === 0) {
        stopWatchdog();
        releaseIdleDevice();
      }
    },
  };
}

export interface WinVirtualDisplayHostAdapters {
  getOnlineDisplayIds: () => number[];
  getDisplayBounds: (displayId: number) => SourceRect | null;
}

export interface WinVirtualDisplayNativeLoadOptions {
  platform?: NodeJS.Platform;
  loadKoffi?: () => typeof import('koffi');
}

function loadKoffiModule(): typeof import('koffi') {
  return require('koffi') as typeof import('koffi');
}

const DIGCF_PRESENT = 0x0000_0002;
const DIGCF_DEVICEINTERFACE = 0x0000_0010;
const GENERIC_READ = 0x8000_0000;
const GENERIC_WRITE = 0x4000_0000;
const FILE_SHARE_READ = 0x0000_0001;
const FILE_SHARE_WRITE = 0x0000_0002;
const OPEN_EXISTING = 3;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const INVALID_HANDLE = -1n;

function createWinKoffiBindings(
  adapters: WinVirtualDisplayHostAdapters,
  options?: WinVirtualDisplayNativeLoadOptions
): WinVirtualDisplayBindings | null {
  if ((options?.platform ?? process.platform) !== 'win32') return null;
  try {
    const koffi = (options?.loadKoffi ?? loadKoffiModule)();
    const setupapi = koffi.load('setupapi.dll');
    const kernel32 = koffi.load('kernel32.dll');

    const SetupDiGetClassDevsW = setupapi.func(
      'intptr __stdcall SetupDiGetClassDevsW(uint8 *classGuid, uintptr enumerator, uintptr hwndParent, uint32 flags)'
    );
    const SetupDiEnumDeviceInterfaces = setupapi.func(
      'bool __stdcall SetupDiEnumDeviceInterfaces(intptr devInfo, uintptr devInfoData, uint8 *interfaceGuid, uint32 memberIndex, _Inout_ uint8 *outData)'
    );
    const SetupDiGetDeviceInterfaceDetailW = setupapi.func(
      'bool __stdcall SetupDiGetDeviceInterfaceDetailW(intptr devInfo, uint8 *ifaceData, _Out_ uint8 *detailData, uint32 detailSize, _Out_ uint32 *reqSize, uintptr devInfoData)'
    );
    const SetupDiDestroyDeviceInfoList = setupapi.func(
      'bool __stdcall SetupDiDestroyDeviceInfoList(intptr devInfo)'
    );
    const CreateFileW = kernel32.func(
      'intptr __stdcall CreateFileW(uint8 *fileName, uint32 access, uint32 share, uintptr sec, uint32 disp, uint32 flags, uintptr tmpl)'
    );
    const DeviceIoControl = kernel32.func(
      'bool __stdcall DeviceIoControl(intptr handle, uint32 ioctl, uint8 *inBuf, uint32 inSize, _Out_ uint8 *outBuf, uint32 outSize, _Out_ uint32 *bytesReturned, uintptr overlapped)'
    );
    const CloseHandle = kernel32.func('bool __stdcall CloseHandle(intptr handle)');

    let deviceHandle: bigint | null = null;
    const isValidHandle = (h: unknown): h is bigint | number => {
      try {
        const v = BigInt(h as number | bigint);
        return v !== 0n && v !== INVALID_HANDLE;
      } catch {
        return false;
      }
    };

    const openSudoVdaDevice = (): bigint | null => {
      if (deviceHandle !== null) return deviceHandle;
      const devInfo = SetupDiGetClassDevsW(
        SUDOVDA_INTERFACE_GUID,
        0,
        0,
        DIGCF_PRESENT | DIGCF_DEVICEINTERFACE
      );
      if (!isValidHandle(devInfo)) return null;
      try {
        // SP_DEVICE_INTERFACE_DATA: cbSize(4) + InterfaceClassGuid(16) + Flags(4) + Reserved(8 on x64) = 32 bytes
        const ifaceData = Buffer.alloc(32);
        ifaceData.writeUInt32LE(32, 0);
        for (let idx = 0; idx < 16; idx += 1) {
          if (!SetupDiEnumDeviceInterfaces(devInfo, 0, SUDOVDA_INTERFACE_GUID, idx, ifaceData)) {
            break;
          }
          const reqSize = [0];
          SetupDiGetDeviceInterfaceDetailW(devInfo, ifaceData, null, 0, reqSize, 0);
          const needed = reqSize[0] ?? 0;
          if (needed < 8 || needed > 4096) continue;
          const detailBuf = Buffer.alloc(needed);
          // On 64-bit Windows, sizeof(SP_DEVICE_INTERFACE_DETAIL_DATA_W) = 8 (DWORD cbSize + WCHAR[1] + padding)
          detailBuf.writeUInt32LE(process.arch === 'ia32' ? 6 : 8, 0);
          if (
            !SetupDiGetDeviceInterfaceDetailW(devInfo, ifaceData, detailBuf, needed, reqSize, 0)
          ) {
            continue;
          }
          // DevicePath starts at byte offset 4 (UTF-16LE null-terminated)
          const pathBuf = detailBuf.subarray(4);
          const handle = CreateFileW(
            pathBuf,
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            0,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            0
          );
          if (isValidHandle(handle)) {
            const hVal = BigInt(handle);
            // Verify protocol compatibility before accepting handle
            const verOut = Buffer.alloc(8);
            const returned = [0];
            const ok = DeviceIoControl(
              hVal,
              SUDOVDA_IOCTL_GET_PROTOCOL_VERSION,
              null,
              0,
              verOut,
              verOut.length,
              returned,
              0
            );
            if (ok && isSudoVdaProtocolCompatible(verOut[0], verOut[1])) {
              deviceHandle = hVal;
              return deviceHandle;
            }
            CloseHandle(hVal);
          }
        }
        return null;
      } finally {
        SetupDiDestroyDeviceInfoList(devInfo);
      }
    };

    const closeDevice = () => {
      if (deviceHandle !== null) {
        try {
          CloseHandle(deviceHandle);
        } catch {}
        deviceHandle = null;
      }
    };

    return {
      isDriverReady() {
        const h = openSudoVdaDevice();
        return h !== null;
      },
      addVirtualDisplay(input) {
        const h = openSudoVdaDevice();
        if (h === null) return false;
        const inBuf = encodeAddVirtualDisplayParams(input);
        const outBuf = Buffer.alloc(16); // VIRTUAL_DISPLAY_ADD_OUT: LUID(8) + UINT(4)
        const returned = [0];
        return Boolean(
          DeviceIoControl(
            h,
            SUDOVDA_IOCTL_ADD_DISPLAY,
            inBuf,
            inBuf.length,
            outBuf,
            outBuf.length,
            returned,
            0
          )
        );
      },
      removeVirtualDisplay(monitorGuid) {
        const h = openSudoVdaDevice();
        if (h === null) return false;
        const returned = [0];
        return Boolean(
          DeviceIoControl(h, SUDOVDA_IOCTL_REMOVE_DISPLAY, monitorGuid, 16, null, 0, returned, 0)
        );
      },
      getWatchdogTimeoutSec() {
        const h = openSudoVdaDevice();
        if (h === null) return null;
        const outBuf = Buffer.alloc(8); // Timeout(4) + Countdown(4)
        const returned = [0];
        if (!DeviceIoControl(h, SUDOVDA_IOCTL_GET_WATCHDOG, null, 0, outBuf, 8, returned, 0)) {
          return null;
        }
        return outBuf.readUInt32LE(0);
      },
      pingDriver() {
        const h = openSudoVdaDevice();
        if (h === null) return false;
        const returned = [0];
        return Boolean(
          DeviceIoControl(h, SUDOVDA_IOCTL_DRIVER_PING, null, 0, null, 0, returned, 0)
        );
      },
      onlineDisplayIds: () => adapters.getOnlineDisplayIds(),
      applyDisplayMode(displayId, width, height) {
        const bounds = adapters.getDisplayBounds(displayId);
        const deviceName = resolveWinDisplayDeviceName(bounds);
        return applyWinDisplayModeOnDevice(deviceName, width, height) !== null;
      },
      closeDevice,
    };
  } catch (error) {
    console.warn('[remote-screen] failed to initialize SudoVDA native bindings', error);
    return null;
  }
}

export function loadWinVirtualDisplayNative(
  adapters: WinVirtualDisplayHostAdapters,
  options?: WinVirtualDisplayNativeLoadOptions
): Promise<VirtualDisplayNative | null> {
  if ((options?.platform ?? process.platform) !== 'win32') return Promise.resolve(null);
  const bindings = createWinKoffiBindings(adapters, options);
  if (!bindings) return Promise.resolve(null);
  return Promise.resolve(createWinVirtualDisplayNative(bindings));
}

/**
 * 轻量检测本机 Windows 是否已安装并启用兼容版本的 SudoVDA 驱动，探测完立即关闭设备句柄；
 * 原生绑定无法加载或探测抛错时返回 null（未知），避免被误判为“未安装”
 */
export function isSudoVdaDriverInstalled(
  options?: WinVirtualDisplayNativeLoadOptions
): boolean | null {
  if ((options?.platform ?? process.platform) !== 'win32') return false;
  const bindings = createWinKoffiBindings(
    {
      getOnlineDisplayIds: () => [],
      getDisplayBounds: () => null,
    },
    options
  );
  if (!bindings) return null;
  try {
    return bindings.isDriverReady();
  } catch (error) {
    console.warn('[remote-screen] SudoVDA driver installation check failed', error);
    return null;
  } finally {
    bindings.closeDevice?.();
  }
}
