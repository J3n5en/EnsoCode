import { createRequire } from 'node:module';
import { basename } from 'node:path';
import type { AxTreeNode } from '@shared/computer/axTree';
import type { RemoteScreenWindowFailure, SourceRect } from '@shared/computer/remoteScreen';
import type { ComputerWindowInfo } from '@shared/computer/types';
import type { WindowOwner } from './appAuthorization';
import { AX_WORKER_TIMEOUT_MS } from './axWalkBudget';
import type { AxWorkerRequest } from './axWorkerClient';
import { createAxWorkerClient, spawnAxWorker } from './axWorkerClient';
import axWorkerPath from './axWorkerThread?modulePath';
import {
  sameWindowRect,
  sameWindowSize,
  type WindowPlacementOptions,
  type WindowPlacementResult,
} from './windowPlacement';
import {
  absoluteMouseCoords,
  INPUT_SIZE,
  KEYEVENTF_EXTENDEDKEY,
  KEYEVENTF_KEYUP,
  MOUSEEVENTF_ABSOLUTE,
  MOUSEEVENTF_HWHEEL,
  MOUSEEVENTF_MOVE,
  MOUSEEVENTF_VIRTUALDESK,
  MOUSEEVENTF_WHEEL,
  mouseButtonFlags,
  typeTextKeys,
  type WinKeyEvent,
  wheelSteps,
  writeKeyboardInput,
  writeMouseInput,
} from './winInput';
import { splitWinChord, type WinVk } from './winKey';
import { lockServiceClient } from './winLock';

export interface WinClickOptions {
  button?: string;
  count?: number;
  modifiers?: string[];
}

/** 坐标一律是物理像素（Electron 进程按 Per-Monitor V2 感知 DPI，与 GetWindowRect/SendInput 同一空间） */
export interface Win32Native {
  windows(): Promise<ComputerWindowInfo[]>;
  /** 以下三个不受 windows() 的过滤影响：弹框、无标题、最小化的窗口也算。认不出返回空数组 */
  windowOwners(windowId: string): WindowOwner[];
  foregroundOwners(): WindowOwner[];
  ownersAt(x: number, y: number): WindowOwner[];
  /** 进程及其窗口；给出屏幕点且有窗口盖住它时，只算这些窗口 */
  processOwners(pid: number, point?: { x: number; y: number }): WindowOwner[];
  virtualScreen(): { x: number; y: number; width: number; height: number };
  /** 当前会话是否切到了 Windows UAC 安全桌面（winsta0\Winlogon） */
  isSecureDesktopActive(): boolean;
  click(x: number, y: number, opts?: WinClickOptions): Promise<void>;
  move(x: number, y: number): Promise<void>;
  drag(points: Array<{ x: number; y: number }>): Promise<void>;
  dragStep(step: 'press' | 'move' | 'release', x: number, y: number): Promise<void>;
  scroll(x: number, y: number, dx: number, dy: number): Promise<void>;
  typeText(text: string): Promise<void>;
  /** 在前台窗口的布局上按出这个字符，由它的输入法处理；一个键打不出时返回 false，什么都不发 */
  typeKey(char: string): Promise<boolean>;
  keyChord(keys: string[]): Promise<void>;
  raise(windowId: string): Promise<void>;
  placeWindow(
    windowId: string,
    rect: SourceRect,
    opts?: WindowPlacementOptions
  ): Promise<WindowPlacementResult>;
  closeWindow(windowId: string): boolean;
  /** 一次 run 结束：让尚未发完的逐字输入立刻停下 */
  endInput(): void;
  axSnapshot(target: string, maxDepth: number): Promise<AxTreeNode[]>;
  axQuery(
    target: string,
    query: { role?: string; title?: string; value?: string; description?: string; limit?: number }
  ): Promise<AxTreeNode[]>;
  axElementAt(x: number, y: number): Promise<AxTreeNode | null>;
  axFocused(pid?: number): Promise<AxTreeNode | null>;
  axNode(handle: string): Promise<AxTreeNode>;
  axAttributes(handle: string): Promise<Array<[string, string]>>;
  axChildren(handle: string): Promise<AxTreeNode[]>;
  axPerform(handle: string, action: string): Promise<void>;
  axSetValue(handle: string, value: string): Promise<void>;
  axFocus(handle: string): Promise<void>;
}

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

let cached: Promise<Win32Native | null> | undefined;

export function loadWin32Native(): Promise<Win32Native | null> {
  cached ??= load().catch((error) => {
    console.warn('[computer] Windows native bridge unavailable', error);
    return null;
  });
  return cached;
}

type Fn = (...args: unknown[]) => unknown;
interface KoffiApi {
  load(path: string): { func: (name: string, ret: string, args: string[]) => Fn };
  proto(def: string): unknown;
  pointer(type: unknown): unknown;
  register(fn: (...args: never[]) => unknown, type: unknown): unknown;
  unregister(handle: unknown): void;
}

const GW_OWNER = 4;
const GA_ROOT = 2;
const GA_ROOTOWNER = 3;
const GWL_STYLE = -16;
const GWL_EXSTYLE = -20;
const WS_CAPTION = 0x00c00000;
const WS_THICKFRAME = 0x00040000;
const WS_EX_TRANSPARENT = 0x20;
const WS_EX_TOOLWINDOW = 0x80;
const WS_EX_NOACTIVATE = 0x08000000;
const SW_RESTORE = 9;
const SWP_NOZORDER = 0x0004;
const SWP_NOACTIVATE = 0x0010;
const WM_CLOSE = 0x0010;
const MONITOR_DEFAULTTONEAREST = 2;
const DWMWA_EXTENDED_FRAME_BOUNDS = 9;
const DWMWA_CLOAKED = 14;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TOKEN_QUERY = 0x0008;
const TOKEN_ELEVATION_CLASS = 20;
const ELEVATED_CACHE_TTL_MS = 5_000;
const TYPE_CHUNK_EVENTS = 32;
const VK_SHIFT = 0x10;
const VK_CAPITAL = 0x14;
const TOUNICODE_KEEP_STATE = 0x4;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function load(): Promise<Win32Native | null> {
  if (process.platform !== 'win32') return null;
  const koffi = (await import('koffi')).default as unknown as KoffiApi;
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  const advapi32 = koffi.load('advapi32.dll');
  const OpenProcessToken = advapi32.func('OpenProcessToken', 'int', ['intptr', 'uint32', 'void *']);
  const GetTokenInformation = advapi32.func('GetTokenInformation', 'int', [
    'intptr',
    'int',
    'void *',
    'uint32',
    'void *',
  ]);
  let dwmGetWindowAttribute: Fn | undefined;
  try {
    dwmGetWindowAttribute = koffi
      .load('dwmapi.dll')
      .func('DwmGetWindowAttribute', 'int32', ['intptr', 'uint32', 'void *', 'uint32']);
  } catch {
    dwmGetWindowAttribute = undefined;
  }
  // HWND 用 intptr 收发：void * 在 JS 侧是不透明对象，转数字会变 NaN
  const EnumWindowsProc = koffi.proto('int __stdcall EnumWindowsProc(intptr hwnd, intptr lParam)');
  const EnumWindows = user32.func('EnumWindows', 'int', [
    koffi.pointer(EnumWindowsProc) as string,
    'intptr',
  ]);
  const IsWindow = user32.func('IsWindow', 'int', ['intptr']);
  const IsWindowVisible = user32.func('IsWindowVisible', 'int', ['intptr']);
  const IsIconic = user32.func('IsIconic', 'int', ['intptr']);
  const IsZoomed = user32.func('IsZoomed', 'int', ['intptr']);
  const GetWindow = user32.func('GetWindow', 'intptr', ['intptr', 'uint32']);
  const GetAncestor = user32.func('GetAncestor', 'intptr', ['intptr', 'uint32']);
  const GetWindowLongPtrW = user32.func('GetWindowLongPtrW', 'intptr', ['intptr', 'int']);
  const GetWindowTextLengthW = user32.func('GetWindowTextLengthW', 'int', ['intptr']);
  const GetWindowTextW = user32.func('GetWindowTextW', 'int', ['intptr', 'void *', 'int']);
  const GetWindowRect = user32.func('GetWindowRect', 'int', ['intptr', 'void *']);
  const SetWindowPos = user32.func('SetWindowPos', 'int', [
    'intptr',
    'intptr',
    'int',
    'int',
    'int',
    'int',
    'uint32',
  ]);
  const PostMessageW = user32.func('PostMessageW', 'int', [
    'intptr',
    'uint32',
    'uintptr',
    'intptr',
  ]);
  const MonitorFromWindow = user32.func('MonitorFromWindow', 'intptr', ['intptr', 'uint32']);
  const GetMonitorInfoW = user32.func('GetMonitorInfoW', 'int', ['intptr', 'void *']);
  const GetWindowThreadProcessId = user32.func('GetWindowThreadProcessId', 'uint32', [
    'intptr',
    'void *',
  ]);
  const GetForegroundWindow = user32.func('GetForegroundWindow', 'intptr', []);
  // POINT 按值传：两个 int32 正好装进一个 int64
  const WindowFromPoint = user32.func('WindowFromPoint', 'intptr', ['int64']);
  const SetForegroundWindow = user32.func('SetForegroundWindow', 'int', ['intptr']);
  const BringWindowToTop = user32.func('BringWindowToTop', 'int', ['intptr']);
  const ShowWindow = user32.func('ShowWindow', 'int', ['intptr', 'int']);
  const AttachThreadInput = user32.func('AttachThreadInput', 'int', ['uint32', 'uint32', 'int']);
  const SendInput = user32.func('SendInput', 'uint32', ['uint32', 'void *', 'int']);
  const GetSystemMetrics = user32.func('GetSystemMetrics', 'int', ['int']);
  const MapVirtualKeyW = user32.func('MapVirtualKeyW', 'uint32', ['uint32', 'uint32']);
  const GetKeyboardLayout = user32.func('GetKeyboardLayout', 'intptr', ['uint32']);
  const GetKeyState = user32.func('GetKeyState', 'int16', ['int']);
  const VkKeyScanExW = user32.func('VkKeyScanExW', 'int16', ['uint16', 'intptr']);
  const ToUnicodeEx = user32.func('ToUnicodeEx', 'int', [
    'uint32',
    'uint32',
    'void *',
    'void *',
    'int',
    'uint32',
    'intptr',
  ]);
  const GetCurrentThreadId = kernel32.func('GetCurrentThreadId', 'uint32', []);
  const OpenProcess = kernel32.func('OpenProcess', 'intptr', ['uint32', 'int', 'uint32']);
  const CloseHandle = kernel32.func('CloseHandle', 'int', ['intptr']);
  const QueryFullProcessImageNameW = kernel32.func('QueryFullProcessImageNameW', 'int', [
    'intptr',
    'uint32',
    'void *',
    'void *',
  ]);

  const num = (value: unknown) => Number(value);
  let inputEpoch = 0;

  const hwndOf = (id: string): number => {
    const n = Number(id);
    if (!Number.isSafeInteger(n) || n <= 0 || !IsWindow(n)) {
      throw new Error(`window '${id}' not found`);
    }
    return n;
  };

  const readTitle = (hwnd: number): string => {
    const len = num(GetWindowTextLengthW(hwnd));
    if (len <= 0) return '';
    const buf = Buffer.alloc((len + 1) * 2);
    GetWindowTextW(hwnd, buf, len + 1);
    return buf.toString('utf16le').replace(/\0+$/g, '');
  };

  const cloaked = (hwnd: number): boolean => {
    if (!dwmGetWindowAttribute) return false;
    const buf = Buffer.alloc(4);
    return (
      num(dwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, buf, 4)) === 0 && buf.readUInt32LE(0) !== 0
    );
  };

  const rawWindowRect = (hwnd: number): SourceRect | undefined => {
    const buf = Buffer.alloc(16);
    if (num(GetWindowRect(hwnd, buf)) === 0) return undefined;
    const left = buf.readInt32LE(0);
    const top = buf.readInt32LE(4);
    return {
      x: left,
      y: top,
      width: Math.max(0, buf.readInt32LE(8) - left),
      height: Math.max(0, buf.readInt32LE(12) - top),
    };
  };

  // 可见边框：GetWindowRect 含 Win10+ 的透明缩放边，会让截图坐标整体偏几像素
  const frameRect = (hwnd: number): SourceRect | undefined => {
    const buf = Buffer.alloc(16);
    if (
      dwmGetWindowAttribute &&
      num(dwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, buf, 16)) === 0
    ) {
      const left = buf.readInt32LE(0);
      const top = buf.readInt32LE(4);
      return {
        x: left,
        y: top,
        width: Math.max(0, buf.readInt32LE(8) - left),
        height: Math.max(0, buf.readInt32LE(12) - top),
      };
    }
    return rawWindowRect(hwnd);
  };

  const isBorderlessFullscreen = (hwnd: number, rect: SourceRect): boolean => {
    const style = num(GetWindowLongPtrW(hwnd, GWL_STYLE));
    if ((style & WS_CAPTION) === WS_CAPTION) return false;
    const monitor = num(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST));
    if (!monitor) return false;
    // MONITORINFO: cbSize(4) + rcMonitor(16) + rcWork(16) + dwFlags(4) = 40 bytes
    const info = Buffer.alloc(40);
    info.writeUInt32LE(40, 0);
    if (num(GetMonitorInfoW(monitor, info)) === 0) return false;
    const mLeft = info.readInt32LE(4);
    const mTop = info.readInt32LE(8);
    const mW = info.readInt32LE(12) - mLeft;
    const mH = info.readInt32LE(16) - mTop;
    return (
      Math.abs(rect.x - mLeft) <= 2 &&
      Math.abs(rect.y - mTop) <= 2 &&
      rect.width >= mW - 2 &&
      rect.height >= mH - 2
    );
  };

  const processName = (pid: number): string | undefined => {
    const handle = num(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid));
    if (!handle) return undefined;
    try {
      const buf = Buffer.alloc(1024);
      const size = Buffer.alloc(4);
      size.writeUInt32LE(512, 0);
      if (!num(QueryFullProcessImageNameW(handle, 0, buf, size))) return undefined;
      const path = buf.toString('utf16le', 0, size.readUInt32LE(0) * 2);
      return basename(path).replace(/\.exe$/i, '') || undefined;
    } finally {
      CloseHandle(handle);
    }
  };

  const pidOf = (hwnd: number): number => {
    const buf = Buffer.alloc(4);
    GetWindowThreadProcessId(hwnd, buf);
    return buf.readUInt32LE(0);
  };

  /** 窗口自己与它的顶层窗口：UWP 内容窗口属于 app 进程，外框属于 ApplicationFrameHost */
  const ownersOf = (hwnd: number): WindowOwner[] =>
    hwnd && IsWindow(hwnd)
      ? [...new Set([hwnd, num(GetAncestor(hwnd, GA_ROOT)) || hwnd])].map((item) => ({
          app: processName(pidOf(item)) ?? '',
          title: readTitle(item),
        }))
      : [];

  const eachTopWindow = (visit: (hwnd: number) => void) => {
    const cb = koffi.register((raw: unknown) => {
      try {
        visit(num(raw));
      } catch {
        // 单个窗口读不到不影响其余窗口
      }
      return 1;
    }, koffi.pointer(EnumWindowsProc));
    try {
      EnumWindows(cb, 0);
    } finally {
      koffi.unregister(cb);
    }
  };

  const isFront = (hwnd: number): boolean => {
    const fg = num(GetForegroundWindow());
    return fg !== 0 && (fg === hwnd || num(GetAncestor(fg, GA_ROOTOWNER)) === hwnd);
  };

  const virtualScreen = () => ({
    x: num(GetSystemMetrics(76)),
    y: num(GetSystemMetrics(77)),
    width: Math.max(1, num(GetSystemMetrics(78))),
    height: Math.max(1, num(GetSystemMetrics(79))),
  });

  const elevatedCache = new Map<number, { elevated: boolean; at: number }>();
  const isPidElevated = (pid: number): boolean => {
    if (pid <= 0 || pid === process.pid) return false;
    const now = Date.now();
    const cached = elevatedCache.get(pid);
    if (cached && now - cached.at < ELEVATED_CACHE_TTL_MS) return cached.elevated;
    let elevated = false;
    const proc = num(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid));
    if (!proc) {
      elevated = true;
    } else {
      try {
        const tokBuf = Buffer.alloc(8);
        if (!num(OpenProcessToken(proc, TOKEN_QUERY, tokBuf))) {
          // 非管理员进程对管理员进程调用 OpenProcessToken(TOKEN_QUERY) 会被拒绝
          elevated = true;
        } else {
          const tok = Number(tokBuf.readBigUInt64LE(0));
          try {
            const elevBuf = Buffer.alloc(4);
            const retBuf = Buffer.alloc(4);
            if (num(GetTokenInformation(tok, TOKEN_ELEVATION_CLASS, elevBuf, 4, retBuf))) {
              elevated = elevBuf.readUInt32LE(0) !== 0;
            }
          } finally {
            CloseHandle(tok);
          }
        }
      } finally {
        CloseHandle(proc);
      }
    }
    if (elevatedCache.size > 256) elevatedCache.clear();
    elevatedCache.set(pid, { elevated, at: now });
    return elevated;
  };

  const targetIsElevated = (point?: { x: number; y: number }): boolean => {
    if (isWinSecureDesktopActive()) return true;
    const fg = num(GetForegroundWindow());
    if (fg && isPidElevated(pidOf(fg))) return true;
    if (point) {
      const at = num(
        WindowFromPoint(
          BigInt.asIntN(
            64,
            (BigInt(Math.round(point.y)) << 32n) | BigInt.asUintN(32, BigInt(Math.round(point.x)))
          )
        )
      );
      if (at && isPidElevated(pidOf(at))) return true;
    }
    return false;
  };

  const sendMouse = async (
    events: Array<{ x: number; y: number; flags: number; data?: number }>
  ): Promise<void> => {
    if (events.length === 0) return;
    // Windows UIPI 对管理员窗口会静默丢弃普通进程的 SendInput，检测到管理员目标时优先走已授权 SYSTEM 服务
    if (lockServiceClient?.ready && targetIsElevated(events[0])) {
      let ok = true;
      for (const ev of events) {
        if (!(await lockServiceClient.sendDesktopMouse(ev.x, ev.y, ev.flags, ev.data ?? 0))) {
          ok = false;
          break;
        }
      }
      if (ok) return;
    }
    const screen = virtualScreen();
    const buf = Buffer.alloc(INPUT_SIZE * events.length);
    events.forEach((event, index) => {
      const abs = absoluteMouseCoords(event.x, event.y, screen);
      writeMouseInput(
        buf,
        index * INPUT_SIZE,
        abs.dx,
        abs.dy,
        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | event.flags,
        event.data ?? 0
      );
    });
    if (num(SendInput(events.length, buf, INPUT_SIZE)) !== events.length) {
      if (lockServiceClient?.ready) {
        let ok = true;
        for (const ev of events) {
          if (!(await lockServiceClient.sendDesktopMouse(ev.x, ev.y, ev.flags, ev.data ?? 0))) {
            ok = false;
            break;
          }
        }
        if (ok) return;
      }
      throw new Error('SendInput was blocked (the target may run as administrator)');
    }
  };

  const sendKeys = async (events: WinKeyEvent[]): Promise<void> => {
    if (events.length === 0) return;
    if (lockServiceClient?.ready && targetIsElevated()) {
      let ok = true;
      for (const ev of events) {
        if (!(await lockServiceClient.sendDesktopKey(ev.vk, ev.scan, ev.flags))) {
          ok = false;
          break;
        }
      }
      if (ok) return;
    }
    const buf = Buffer.alloc(INPUT_SIZE * events.length);
    events.forEach((event, index) => {
      writeKeyboardInput(buf, index * INPUT_SIZE, event.vk, event.flags, event.scan);
    });
    if (num(SendInput(events.length, buf, INPUT_SIZE)) !== events.length) {
      if (lockServiceClient?.ready) {
        let ok = true;
        for (const ev of events) {
          if (!(await lockServiceClient.sendDesktopKey(ev.vk, ev.scan, ev.flags))) {
            ok = false;
            break;
          }
        }
        if (ok) return;
      }
      throw new Error('SendInput was blocked (the target may run as administrator)');
    }
  };

  const vkEvent = (key: WinVk, up: boolean): WinKeyEvent => ({
    vk: key.vk,
    scan: num(MapVirtualKeyW(key.vk, 0)) & 0xffff,
    flags: (key.extended ? KEYEVENTF_EXTENDEDKEY : 0) | (up ? KEYEVENTF_KEYUP : 0),
  });

  const layoutStroke = (char: string): { vk: number; shift: boolean } | null => {
    const thread = num(GetWindowThreadProcessId(num(GetForegroundWindow()), null));
    const layout = num(GetKeyboardLayout(thread));
    if (!layout) return null;
    const found = num(VkKeyScanExW(char.charCodeAt(0), layout));
    // 高字节是要按住的修饰键：1 = Shift；带 Ctrl/Alt 的是 AltGr 字符
    if (found < 0 || found >> 8 > 1) return null;
    const vk = found & 0xff;
    const shift = found >> 8 === 1;
    // 再正着查一遍：死键、开着的大写锁定都会让这个键打出别的字符
    const state = Buffer.alloc(256);
    if (shift) state[VK_SHIFT] = 0x80;
    state[VK_CAPITAL] = num(GetKeyState(VK_CAPITAL)) & 1;
    const out = Buffer.alloc(8);
    const scan = num(MapVirtualKeyW(vk, 0));
    const units = num(ToUnicodeEx(vk, scan, state, out, 4, TOUNICODE_KEEP_STATE, layout));
    return units === 1 && out.toString('utf16le', 0, 2) === char ? { vk, shift } : null;
  };

  const chordOf = (keys: string[]) => {
    const chord = splitWinChord(keys);
    if (chord.unmapped.length > 0) throw new Error(`unmapped key: ${chord.unmapped.join(', ')}`);
    return chord;
  };

  /** 修饰键按下后执行，无论成败都抬起，避免把 Ctrl/Shift 卡在按下状态 */
  const withModifiers = async (modifiers: WinVk[], fn: () => Promise<void> | void) => {
    await sendKeys(modifiers.map((key) => vkEvent(key, false)));
    try {
      await fn();
    } finally {
      await sendKeys([...modifiers].reverse().map((key) => vkEvent(key, true)));
    }
  };

  let axClient: ReturnType<typeof createAxWorkerClient> | undefined;
  const axCall = async (request: AxWorkerRequest) => {
    axClient ??= createAxWorkerClient({
      timeoutMs: AX_WORKER_TIMEOUT_MS,
      spawn: () => spawnAxWorker(axWorkerPath),
    });
    return axClient.call(request);
  };

  return {
    virtualScreen,
    windowOwners: (windowId) => ownersOf(Number(windowId) || 0),
    foregroundOwners: () => ownersOf(num(GetForegroundWindow())),
    ownersAt: (x, y) =>
      ownersOf(
        num(
          WindowFromPoint(
            BigInt.asIntN(
              64,
              (BigInt(Math.round(y)) << 32n) | BigInt.asUintN(32, BigInt(Math.round(x)))
            )
          )
        )
      ),
    processOwners(pid, point) {
      const app = processName(pid);
      if (!app) return [];
      const all: WindowOwner[] = [];
      const covering: WindowOwner[] = [];
      eachTopWindow((hwnd) => {
        if (pidOf(hwnd) !== pid || !IsWindowVisible(hwnd)) return;
        const owner = { app, title: readTitle(hwnd) };
        all.push(owner);
        const rect = point && frameRect(hwnd);
        if (
          rect &&
          point.x >= rect.x &&
          point.y >= rect.y &&
          point.x < rect.x + rect.width &&
          point.y < rect.y + rect.height
        ) {
          covering.push(owner);
        }
      });
      if (covering.length > 0) return covering;
      return all.length > 0 ? all : [{ app, title: '' }];
    },
    async windows() {
      const fg = num(GetForegroundWindow());
      const fgRoot = fg ? num(GetAncestor(fg, GA_ROOTOWNER)) : 0;
      const names = new Map<number, string | undefined>();
      const windows: ComputerWindowInfo[] = [];
      // EnumWindows 按 Z 序从前到后，与 mac 的 windows() 顺序一致
      eachTopWindow((hwnd) => {
        if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return;
        if (num(GetWindow(hwnd, GW_OWNER))) return;
        const exStyle = num(GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
        if (exStyle & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT)) return;
        if (cloaked(hwnd)) return;
        const title = readTitle(hwnd);
        if (!title) return;
        const rect = frameRect(hwnd);
        if (!rect || rect.width <= 0 || rect.height <= 0) return;
        const pid = pidOf(hwnd);
        if (!names.has(pid)) names.set(pid, processName(pid));
        windows.push({
          id: String(hwnd),
          app: names.get(pid) ?? title,
          title,
          pid,
          focused: hwnd === fg || hwnd === fgRoot,
          ...rect,
        });
      });
      return windows;
    },
    isSecureDesktopActive: isWinSecureDesktopActive,
    async click(x, y, opts) {
      const button = mouseButtonFlags(opts?.button);
      const count = Math.min(3, Math.max(1, Math.round(opts?.count ?? 1)));
      const modifiers = chordOf(opts?.modifiers ?? []).modifiers;
      await sendMouse([{ x, y, flags: 0 }]);
      await withModifiers(modifiers, async () => {
        const events = [];
        for (let i = 0; i < count; i += 1) {
          events.push({ x, y, flags: button.down }, { x, y, flags: button.up });
        }
        await sendMouse(events);
      });
    },
    async move(x, y) {
      await sendMouse([{ x, y, flags: 0 }]);
    },
    async drag(points) {
      if (points.length === 0) return;
      const button = mouseButtonFlags();
      const [first] = points;
      const last = points[points.length - 1];
      await sendMouse([{ ...first, flags: 0 }]);
      await sendMouse([{ ...first, flags: button.down }]);
      try {
        await sleep(30);
        for (const point of points.slice(1)) {
          await sendMouse([{ ...point, flags: 0 }]);
          await sleep(12);
        }
      } finally {
        await sendMouse([{ ...last, flags: button.up }]);
      }
    },
    async dragStep(step, x, y) {
      if (step === 'press') await sendMouse([{ x, y, flags: 0 }]);
      const button = mouseButtonFlags();
      const flags = { press: button.down, move: 0, release: button.up }[step];
      await sendMouse([{ x, y, flags }]);
    },
    async scroll(x, y, dx, dy) {
      await sendMouse([{ x, y, flags: 0 }]);
      // 与 mac 相同：dy>0 向上；mac 的 dx>0 是向左，Windows 水平滚轮正数向右
      await sendMouse([
        ...wheelSteps(dy).map((data) => ({ x, y, flags: MOUSEEVENTF_WHEEL, data })),
        ...wheelSteps(-dx).map((data) => ({ x, y, flags: MOUSEEVENTF_HWHEEL, data })),
      ]);
    },
    async typeText(text) {
      const epoch = inputEpoch;
      const events = typeTextKeys(text);
      for (let i = 0; i < events.length; i += TYPE_CHUNK_EVENTS) {
        if (epoch !== inputEpoch) throw new Error('Computer action aborted');
        await sendKeys(events.slice(i, i + TYPE_CHUNK_EVENTS));
        await sleep(4);
      }
    },
    async typeKey(char) {
      const stroke = layoutStroke(char);
      if (!stroke) return false;
      const key = { vk: stroke.vk, extended: false };
      await withModifiers(stroke.shift ? [{ vk: VK_SHIFT, extended: false }] : [], async () => {
        await sendKeys([vkEvent(key, false), vkEvent(key, true)]);
      });
      return true;
    },
    async keyChord(keys) {
      const chord = chordOf(keys);
      if (chord.modifiers.length + chord.keys.length === 0) throw new Error('empty key chord');
      await withModifiers(chord.modifiers, async () => {
        await sendKeys(chord.keys.flatMap((key) => [vkEvent(key, false), vkEvent(key, true)]));
      });
    },
    async raise(windowId) {
      const hwnd = hwndOf(windowId);
      if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
      if (isFront(hwnd)) return;
      SetForegroundWindow(hwnd);
      if (!isFront(hwnd)) {
        // 前台锁：挂到当前前台线程的输入队列上再切，系统才允许本进程改前台
        const fg = num(GetForegroundWindow());
        const fgThread = fg ? num(GetWindowThreadProcessId(fg, null)) : 0;
        const self = num(GetCurrentThreadId());
        const attached =
          fgThread !== 0 && fgThread !== self && num(AttachThreadInput(self, fgThread, 1)) !== 0;
        try {
          BringWindowToTop(hwnd);
          SetForegroundWindow(hwnd);
        } finally {
          if (attached) AttachThreadInput(self, fgThread, 0);
        }
      }
      for (let i = 0; i < 20 && !isFront(hwnd); i += 1) await sleep(50);
    },
    async placeWindow(windowId, rect, opts) {
      const fail = (reason: RemoteScreenWindowFailure, detail: string): WindowPlacementResult => ({
        ok: false,
        reason,
        detail,
      });
      const n = Number(windowId);
      if (!Number.isSafeInteger(n) || n <= 0 || !num(IsWindow(n))) {
        return fail('closed', `window '${windowId}' is not open`);
      }
      if (num(IsIconic(n)) !== 0) {
        return fail('minimized', 'window is minimized');
      }
      const before = frameRect(n);
      if (!before) return fail('unreachable', 'GetWindowRect failed');
      if (isBorderlessFullscreen(n, before)) {
        return fail('fullscreen', 'window is fullscreen');
      }
      const style = num(GetWindowLongPtrW(n, GWL_STYLE));
      const resizable = (style & WS_THICKFRAME) !== 0;
      if (!resizable && opts?.requireResize && !sameWindowSize(before, rect)) {
        return fail('fixed-size', 'window lacks WS_THICKFRAME');
      }
      if (num(IsZoomed(n)) !== 0) {
        ShowWindow(n, SW_RESTORE);
        await sleep(60);
      }

      // 补偿 Win10+ DWM 透明外框（SetWindowPos 吃的是外框，windows()/frameRect 报的是可见边框）
      const vis = frameRect(n) ?? before;
      const outer = rawWindowRect(n) ?? vis;
      const padLeft = Math.max(0, vis.x - outer.x);
      const padTop = Math.max(0, vis.y - outer.y);
      const padRight = Math.max(0, outer.x + outer.width - (vis.x + vis.width));
      const padBottom = Math.max(0, outer.y + outer.height - (vis.y + vis.height));

      const reqX = Math.round(rect.x) - padLeft;
      const reqY = Math.round(rect.y) - padTop;
      const reqW = Math.max(1, Math.round(rect.width) + padLeft + padRight);
      const reqH = Math.max(1, Math.round(rect.height) + padTop + padBottom);

      const ok =
        num(SetWindowPos(n, 0, reqX, reqY, reqW, reqH, SWP_NOZORDER | SWP_NOACTIVATE)) !== 0;
      if (!ok) {
        return fail('refused', 'SetWindowPos returned false (elevated or protected window)');
      }
      await sleep(80);
      const after = frameRect(n);
      if (!after) return fail('unreachable', 'frameRect unreadable after SetWindowPos');
      if (opts?.requireResize && !sameWindowSize(before, rect) && sameWindowRect(after, before)) {
        return fail('refused', 'window ignored SetWindowPos');
      }
      return { ok: true, bounds: after };
    },
    closeWindow(windowId) {
      const n = Number(windowId);
      if (!Number.isSafeInteger(n) || n <= 0 || !num(IsWindow(n))) return false;
      return num(PostMessageW(n, WM_CLOSE, 0, 0)) !== 0;
    },
    endInput() {
      inputEpoch += 1;
    },
    async axSnapshot(target, maxDepth) {
      return (await axCall({
        op: 'snapshot',
        pid: hwndOf(target),
        maxDepth,
      })) as AxTreeNode[];
    },
    async axQuery(target, query) {
      return (await axCall({
        op: 'query',
        pid: hwndOf(target),
        limit: query.limit ?? 20,
        ...(query.role ? { role: query.role } : {}),
        ...(query.title ? { title: query.title } : {}),
        ...(query.value ? { value: query.value } : {}),
        ...(query.description ? { description: query.description } : {}),
      })) as AxTreeNode[];
    },
    async axElementAt(x, y) {
      return (await axCall({ op: 'elementAt', x, y })) as AxTreeNode | null;
    },
    async axFocused(pid) {
      return (await axCall({ op: 'focused', ...(pid ? { pid } : {}) })) as AxTreeNode | null;
    },
    async axNode(handle) {
      return (await axCall({ op: 'node', handle })) as AxTreeNode;
    },
    async axAttributes(handle) {
      return (await axCall({ op: 'attributes', handle })) as Array<[string, string]>;
    },
    async axChildren(handle) {
      return (await axCall({ op: 'children', handle })) as AxTreeNode[];
    },
    async axPerform(handle, action) {
      await axCall({ op: 'perform', handle, action });
    },
    async axSetValue(handle, value) {
      await axCall({ op: 'setValue', handle, value });
    },
    async axFocus(handle) {
      await axCall({ op: 'focus', handle });
    },
  };
}
