import { createRequire } from 'node:module';
import type { RemoteScreenCursorShape } from '@shared/computer/remoteScreen';

const require = createRequire(import.meta.url);

export type ReadCursorShapeFn = () => RemoteScreenCursorShape;

export interface CursorShapeWatcher {
  start(onChange: (shape: RemoteScreenCursorShape) => void): void;
  stop(): void;
}

/** 仅在活跃控屏且未锁屏时按节拍读取宿主光标形状，变化时才推送，静止零流量 */
export function createCursorShapeWatcher(
  readShape: ReadCursorShapeFn,
  pollMs = 120
): CursorShapeWatcher {
  let timer: ReturnType<typeof setInterval> | null = null;
  let last: RemoteScreenCursorShape | null = null;

  return {
    start(onChange) {
      this.stop();
      last = null;
      const tick = () => {
        let shape: RemoteScreenCursorShape = 'default';
        try {
          shape = readShape();
        } catch {
          shape = 'default';
        }
        if (shape === last) return;
        last = shape;
        onChange(shape);
      };
      tick();
      timer = setInterval(tick, pollMs);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      last = null;
    },
  };
}

let cachedReader: ReadCursorShapeFn | null | undefined;

/** 懒加载平台原生光标形状读取器（Win32 GetCursorInfo / macOS NSCursor）；失败或不支持时返回 default */
export function getPlatformCursorShapeReader(): ReadCursorShapeFn {
  if (cachedReader !== undefined) return cachedReader ?? (() => 'default');
  if (process.platform === 'win32') {
    cachedReader = createWin32CursorReader();
  } else if (process.platform === 'darwin') {
    cachedReader = createMacosCursorReader();
  } else {
    cachedReader = null;
  }
  return cachedReader ?? (() => 'default');
}

function createWin32CursorReader(): ReadCursorShapeFn | null {
  try {
    const koffi = require('koffi') as typeof import('koffi');
    const user32 = koffi.load('user32.dll');
    const POINT = koffi.struct('ENSO_CURSOR_POINT', { x: 'int32', y: 'int32' });
    const CURSORINFO = koffi.struct('ENSO_CURSORINFO', {
      cbSize: 'uint32',
      flags: 'uint32',
      hCursor: 'uintptr',
      ptScreenPos: POINT,
    });
    const GetCursorInfo = user32.func('bool __stdcall GetCursorInfo(_Inout_ ENSO_CURSORINFO *pci)');
    const LoadCursorW = user32.func(
      'uintptr __stdcall LoadCursorW(uintptr hInstance, uintptr lpCursorName)'
    );
    const known = new Map<bigint | number, RemoteScreenCursorShape>([
      [LoadCursorW(0, 32512), 'default'], // IDC_ARROW
      [LoadCursorW(0, 32513), 'text'], // IDC_IBEAM
      [LoadCursorW(0, 32514), 'wait'], // IDC_WAIT
      [LoadCursorW(0, 32515), 'crosshair'], // IDC_CROSS
      [LoadCursorW(0, 32642), 'nwse-resize'], // IDC_SIZENWSE
      [LoadCursorW(0, 32643), 'nesw-resize'], // IDC_SIZENESW
      [LoadCursorW(0, 32644), 'ew-resize'], // IDC_SIZEWE
      [LoadCursorW(0, 32645), 'ns-resize'], // IDC_SIZENS
      [LoadCursorW(0, 32648), 'not-allowed'], // IDC_NO
      [LoadCursorW(0, 32649), 'pointer'], // IDC_HAND
      [LoadCursorW(0, 32650), 'progress'], // IDC_APPSTARTING
    ]);
    const structSize = koffi.sizeof(CURSORINFO);
    return () => {
      const info = { cbSize: structSize, flags: 0, hCursor: 0, ptScreenPos: { x: 0, y: 0 } };
      if (!GetCursorInfo(info)) return 'default';
      if ((info.flags & 1) === 0) return 'none'; // CURSOR_SHOWING = 1
      return known.get(info.hCursor) ?? 'default';
    };
  } catch {
    return null;
  }
}

function createMacosCursorReader(): ReadCursorShapeFn | null {
  try {
    const koffi = require('koffi') as typeof import('koffi');
    const objc = koffi.load('/usr/lib/libobjc.A.dylib');
    // 确保 AppKit 已加载（Electron Main 进程已加载，此处防御性 dlopen）
    koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit');
    const objc_getClass = objc.func('uintptr objc_getClass(const char *name)');
    const sel_registerName = objc.func('uintptr sel_registerName(const char *name)');
    const msgSendPtr = objc.func('uintptr objc_msgSend(uintptr self, uintptr op)');
    const msgSendBool = objc.func('bool objc_msgSend(uintptr self, uintptr op, uintptr arg)');
    const nsCursorCls = objc_getClass('NSCursor');
    if (!nsCursorCls) return null;
    const selCurrent = sel_registerName('currentSystemCursor');
    const selIsEqual = sel_registerName('isEqual:');
    const pairs: Array<[RemoteScreenCursorShape, bigint | number]> = [];
    const register = (selector: string, shape: RemoteScreenCursorShape) => {
      const sel = sel_registerName(selector);
      const obj = msgSendPtr(nsCursorCls, sel);
      if (obj) pairs.push([shape, obj]);
    };
    register('IBeamCursor', 'text');
    register('pointingHandCursor', 'pointer');
    register('crosshairCursor', 'crosshair');
    register('openHandCursor', 'grab');
    register('closedHandCursor', 'grabbing');
    register('resizeLeftRightCursor', 'ew-resize');
    register('resizeUpDownCursor', 'ns-resize');
    register('operationNotAllowedCursor', 'not-allowed');
    register('arrowCursor', 'default');

    return () => {
      const cur = msgSendPtr(nsCursorCls, selCurrent);
      if (!cur) return 'default';
      for (const [shape, sample] of pairs) {
        if (cur === sample || msgSendBool(cur, selIsEqual, sample)) return shape;
      }
      return 'default';
    };
  } catch {
    return null;
  }
}
