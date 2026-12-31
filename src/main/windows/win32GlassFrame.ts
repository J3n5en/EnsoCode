import { createRequire } from 'node:module';
import { release } from 'node:os';
import { type BaseWindow, screen } from 'electron';

const GWL_STYLE = -16;
const WS_CAPTION = 0x00c00000;
const WS_THICKFRAME = 0x00040000;
const FRAME_BITS = WS_CAPTION | WS_THICKFRAME;
const SWP_FRAMECHANGED = 0x0020;
const SWP_NOSIZE = 0x0001;
const SWP_NOMOVE = 0x0002;
const SWP_KEEP_FOCUS = 0x0004 | 0x0010;
const RGN_OR = 2;
export const GLASS_FRAME_RADIUS = 18;

/** 11 起由 DWM 负责抗锯齿圆角。10 上 Electron 的 roundedCorners 不生效。 */
export function needsGlassRegion(platform: string, version: string): boolean {
  return platform === 'win32' && Number(version.split('.')[2]) < 22000;
}

function loadNative() {
  // 仅旧版 Windows 主窗口首次选中液态玻璃才加载。不在其他系统加载原生库。
  const koffi: typeof import('koffi') = createRequire(import.meta.url)('koffi');
  const user = koffi.load('user32.dll');
  const gdi = koffi.load('gdi32.dll');
  const dwm = koffi.load('dwmapi.dll');
  const getStyle = user.func('int __stdcall GetWindowLongW(void *, int)');
  const setStyle = user.func('int __stdcall SetWindowLongW(void *, int, int)');
  const reposition = user.func(
    'int __stdcall SetWindowPos(void *, void *, int, int, int, int, int)'
  );
  const windowRect = user.func('int __stdcall GetWindowRect(void *, void *)');
  const clientRect = user.func('int __stdcall GetClientRect(void *, void *)');
  const clientToScreen = user.func('int __stdcall ClientToScreen(void *, void *)');
  const setRegion = user.func('int __stdcall SetWindowRgn(void *, void *, int)');
  const round = gdi.func('void * __stdcall CreateRoundRectRgn(int, int, int, int, int, int)');
  const rect = gdi.func('void * __stdcall CreateRectRgn(int, int, int, int)');
  const combine = gdi.func('int __stdcall CombineRgn(void *, void *, void *, int)');
  const free = gdi.func('int __stdcall DeleteObject(void *)');
  const composite = dwm.func('int __stdcall DwmEnableBlurBehindWindow(void *, void *)');
  const blurBehind = koffi.struct({
    flags: 'uint32',
    enabled: 'int',
    region: 'void *',
    transitionOnMaximized: 'int',
  });

  // 这里全用物理像素。Electron.getBounds() 在 125% 缩放下往返取整，
  // 切换几次风格后客户区就会越变越大。
  function measure(hwnd: bigint) {
    const outer = Buffer.alloc(16);
    const client = Buffer.alloc(16);
    const origin = Buffer.alloc(8);
    if (!windowRect(hwnd, outer) || !clientRect(hwnd, client) || !clientToScreen(hwnd, origin)) {
      throw new Error('Cannot measure Windows glass frame');
    }
    return {
      left: origin.readInt32LE(0),
      top: origin.readInt32LE(4),
      x: origin.readInt32LE(0) - outer.readInt32LE(0),
      y: origin.readInt32LE(4) - outer.readInt32LE(4),
      w: client.readInt32LE(8),
      h: client.readInt32LE(12),
      width: outer.readInt32LE(8) - outer.readInt32LE(0),
      height: outer.readInt32LE(12) - outer.readInt32LE(4),
    };
  }

  return {
    frame(hwnd: bigint, bits: number) {
      const style = getStyle(hwnd, GWL_STYLE);
      if ((style & FRAME_BITS) !== bits) {
        const before = measure(hwnd);
        const refresh = SWP_FRAMECHANGED | SWP_KEEP_FOCUS | SWP_NOMOVE | SWP_NOSIZE;
        if (!setStyle(hwnd, GWL_STYLE, (style & ~FRAME_BITS) | bits)) {
          throw new Error('SetWindowLongW failed');
        }
        try {
          if (!reposition(hwnd, null, 0, 0, 0, 0, refresh)) throw new Error('Frame refresh failed');
          const after = measure(hwnd);
          const bounds = [
            before.left - after.x,
            before.top - after.y,
            before.w + after.width - after.w,
            before.h + after.height - after.h,
          ];
          if (!reposition(hwnd, null, ...bounds, SWP_KEEP_FOCUS)) {
            throw new Error('Cannot restore glass window bounds');
          }
        } catch (error) {
          setStyle(hwnd, GWL_STYLE, style);
          reposition(hwnd, null, 0, 0, 0, 0, refresh);
          throw error;
        }
      }
      return style & FRAME_BITS;
    },
    // 使客户区外的缩放热区透明。模糊区域放在窗外，不处理窗口内的壁纸。
    composite(hwnd: bigint, enabled: boolean) {
      const region = enabled ? rect(-1, -1, 0, 0) : null;
      if (enabled && !region) throw new Error('CreateRectRgn failed');
      try {
        const options = Buffer.alloc(blurBehind.size);
        koffi.encode(options, blurBehind, {
          flags: enabled ? 3 : 1,
          enabled: Number(enabled),
          region,
          transitionOnMaximized: 0,
        });
        if (composite(hwnd, options) !== 0) throw new Error('DwmEnableBlurBehindWindow failed');
      } finally {
        if (region) free(region);
      }
    },
    clip(hwnd: bigint, radius: number) {
      if (!radius) {
        setRegion(hwnd, null, 1);
        return;
      }
      // Electron 的 getBounds 是 DIP 客户区。SetWindowRgn 从包含隐藏缩放边的 HWND
      // 左上角开始，以物理像素计量；直接传 getBounds 会把右边和底部切掉。
      const { x, y, w, h, width, height } = measure(hwnd);
      if (w < radius * 2 || h < radius * 2) return;
      const region = round(x, y, x + w + 1, y + h + 1, radius * 2, radius * 2);
      if (!region) throw new Error('CreateRoundRectRgn failed');
      let transferred = false;
      try {
        // 保留非客户区缩放热区，包括底部两角的斜向拖动。不能与客户区相交，
        // 否则会把刚裁掉的角又填成直角。
        const inset = Math.ceil(radius / 2);
        for (const bounds of [
          [0, y + inset, x, height - inset],
          [x + w, y + inset, width, height - inset],
          [inset, y + h, width - inset, height],
        ]) {
          if (bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) continue;
          const grip = rect(...bounds);
          try {
            if (!grip || !combine(region, region, grip, RGN_OR))
              throw new Error('CombineRgn failed');
          } finally {
            if (grip) free(grip);
          }
        }
        transferred = Boolean(setRegion(hwnd, region, 1));
        if (!transferred) throw new Error('SetWindowRgn failed');
      } finally {
        // 成功后 HRGN 归 Windows，失败才由调用者释放。
        if (!transferred) free(region);
      }
    },
  };
}

let native: ReturnType<typeof loadNative> | undefined;
const attached = new WeakMap<BaseWindow, (enabled: boolean) => void>();
const events = [
  'resize',
  'restore',
  'maximize',
  'unmaximize',
  'enter-full-screen',
  'leave-full-screen',
] as const;

/** 只使用当前工作台的 HWND，不替换窗口或 WebContentsView。 */
export function setGlassWindowFrame(win: BaseWindow, enabled: boolean): number | undefined {
  if (!needsGlassRegion(process.platform, release()) || win.isDestroyed()) return;
  if (enabled && !attached.has(win)) {
    native ??= loadNative();
    attached.set(win, attachGlassFrame(win, native));
  }
  attached.get(win)?.(enabled);
  return enabled ? GLASS_FRAME_RADIUS : undefined;
}

export function attachGlassFrame(win: BaseWindow, api: ReturnType<typeof loadNative>) {
  const handle = win.getNativeWindowHandle();
  const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE());
  const emitter: NodeJS.EventEmitter = win;
  let frameBits: number | undefined;
  let enabled = false;
  let applying = false;
  let clipped = false;

  function detach() {
    attached.delete(win);
    for (const event of events) emitter.removeListener(event, onChange);
    screen.removeListener('display-metrics-changed', onChange);
    win.removeListener('closed', detach);
  }

  function restore() {
    detach();
    if (win.isDestroyed() || frameBits === undefined) return;
    try {
      api.clip(hwnd, 0);
      api.composite(hwnd, false);
    } finally {
      api.frame(hwnd, frameBits);
    }
  }

  function sync() {
    if (applying || win.isDestroyed() || win.isMinimized()) return;
    applying = true;
    try {
      if (win.isMaximized() || win.isFullScreen()) {
        if (clipped) api.clip(hwnd, 0);
        clipped = false;
        // Electron 退出全屏会重放进全屏前的窗口样式，提前恢复会被它覆盖。
        if (!enabled && frameBits === undefined) detach();
        return;
      }
      if (!enabled) {
        restore();
        return;
      }
      const bounds = win.getBounds();
      if (frameBits === undefined) {
        frameBits = api.frame(hwnd, 0);
        api.composite(hwnd, true);
      }
      api.clip(
        hwnd,
        Math.round(GLASS_FRAME_RADIUS * screen.getDisplayMatching(bounds).scaleFactor)
      );
      clipped = true;
    } catch (error) {
      if (enabled) restore();
      throw error;
    } finally {
      applying = false;
    }
  }

  function onChange() {
    try {
      sync();
    } catch (error) {
      console.error('[window] glass frame:', error);
    }
  }

  for (const event of events) emitter.on(event, onChange);
  screen.on('display-metrics-changed', onChange);
  win.once('closed', detach);
  return (next: boolean) => {
    if (enabled === next) return;
    enabled = next;
    sync();
  };
}
