import { createRequire } from 'node:module';
import { release } from 'node:os';
import { supportsNativeLiquidGlass } from '@shared/uiStyle';
import type { BaseWindow } from 'electron';

const NS_WINDOW_BELOW = -1;
// NSViewWidthSizable (2) | NSViewHeightSizable (16)
const NS_VIEW_WIDTH_HEIGHT_SIZABLE = 18;
// NSGlassEffectViewStyleRegular
const NS_GLASS_STYLE_REGULAR = 0;

export interface MacNativeGlassApi {
  hasGlassClass(): boolean;
  attach(nativeHandle: Buffer, width: number, height: number, dark?: boolean): unknown | null;
  detach(nativeHandle: Buffer, glassView: unknown): void;
  setAppearance?(nativeHandle: Buffer, dark?: boolean): void;
}

let cachedApi: MacNativeGlassApi | null | undefined;

function loadNative(): MacNativeGlassApi | null {
  if (cachedApi !== undefined) return cachedApi;
  if (!supportsNativeLiquidGlass(process.platform, release())) {
    cachedApi = null;
    return null;
  }
  try {
    const koffi: typeof import('koffi') = createRequire(import.meta.url)('koffi');
    const objc = koffi.load('/usr/lib/libobjc.A.dylib');
    koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit');

    const getClass = objc.func('objc_getClass', 'void *', ['str']);
    const sel = objc.func('sel_registerName', 'void *', ['str']);
    const NSRect = koffi.struct('ENSO_NSRect', {
      x: 'double',
      y: 'double',
      width: 'double',
      height: 'double',
    });

    const msgId = objc.func('objc_msgSend', 'void *', ['void *', 'void *']);
    const msgIdRect = objc.func('objc_msgSend', 'void *', ['void *', 'void *', NSRect]);
    const msgVoid = objc.func('objc_msgSend', 'void', ['void *', 'void *']);
    const msgVoidBool = objc.func('objc_msgSend', 'void', ['void *', 'void *', 'uint8']);
    const msgIdId = objc.func('objc_msgSend', 'void *', ['void *', 'void *', 'void *']);
    const msgIdStr = objc.func('objc_msgSend', 'void *', ['void *', 'void *', 'str']);
    const msgVoidId = objc.func('objc_msgSend', 'void', ['void *', 'void *', 'void *']);
    const msgVoidU64 = objc.func('objc_msgSend', 'void', ['void *', 'void *', 'uint64']);
    const msgVoidI64 = objc.func('objc_msgSend', 'void', ['void *', 'void *', 'int64']);
    const msgVoidSub = objc.func('objc_msgSend', 'void', [
      'void *',
      'void *',
      'void *',
      'int64',
      'void *',
    ]);

    const glassClass = getClass('NSGlassEffectView');
    if (!glassClass) {
      cachedApi = null;
      return null;
    }
    const nsColorClass = getClass('NSColor');
    const nsAppearanceClass = getClass('NSAppearance');
    const nsStringClass = getClass('NSString');

    const SEL_WINDOW = sel('window');
    const SEL_ALLOC = sel('alloc');
    const SEL_INIT_WITH_FRAME = sel('initWithFrame:');
    const SEL_SET_AUTORESIZING = sel('setAutoresizingMask:');
    const SEL_SET_STYLE = sel('setStyle:');
    const SEL_CLEAR_COLOR = sel('clearColor');
    const SEL_SET_OPAQUE = sel('setOpaque:');
    const SEL_SET_BG_COLOR = sel('setBackgroundColor:');
    const SEL_SET_APPEARANCE = sel('setAppearance:');
    const SEL_APPEARANCE_NAMED = sel('appearanceNamed:');
    const SEL_STR_UTF8 = sel('stringWithUTF8String:');
    const SEL_ADD_SUBVIEW = sel('addSubview:positioned:relativeTo:');
    const SEL_REMOVE_FROM_SUPERVIEW = sel('removeFromSuperview');
    const SEL_RELEASE = sel('release');

    const applyAppearance = (nsWindow: unknown, dark?: boolean) => {
      if (dark === undefined) {
        msgVoidId(nsWindow, SEL_SET_APPEARANCE, null);
        return;
      }
      const name = dark ? 'NSAppearanceNameDarkAqua' : 'NSAppearanceNameAqua';
      const nsName = msgIdStr(nsStringClass, SEL_STR_UTF8, name);
      const appearance = nsName ? msgIdId(nsAppearanceClass, SEL_APPEARANCE_NAMED, nsName) : null;
      if (appearance) msgVoidId(nsWindow, SEL_SET_APPEARANCE, appearance);
    };

    cachedApi = {
      hasGlassClass: () => Boolean(glassClass),
      attach(nativeHandle, width, height, dark) {
        const contentView = koffi.decode(nativeHandle, 'void *');
        if (!contentView) return null;
        const nsWindow = msgId(contentView, SEL_WINDOW);
        if (!nsWindow) return null;
        const glassView = msgIdRect(msgId(glassClass, SEL_ALLOC), SEL_INIT_WITH_FRAME, {
          x: 0,
          y: 0,
          width,
          height,
        });
        if (!glassView) return null;
        msgVoidU64(glassView, SEL_SET_AUTORESIZING, NS_VIEW_WIDTH_HEIGHT_SIZABLE);
        msgVoidI64(glassView, SEL_SET_STYLE, NS_GLASS_STYLE_REGULAR);
        const clearColor = msgId(nsColorClass, SEL_CLEAR_COLOR);
        msgVoidBool(nsWindow, SEL_SET_OPAQUE, 0);
        if (clearColor) msgVoidId(nsWindow, SEL_SET_BG_COLOR, clearColor);
        applyAppearance(nsWindow, dark);
        msgVoidSub(contentView, SEL_ADD_SUBVIEW, glassView, NS_WINDOW_BELOW, null);
        return glassView;
      },
      detach(nativeHandle, glassView) {
        msgVoid(glassView, SEL_REMOVE_FROM_SUPERVIEW);
        msgVoid(glassView, SEL_RELEASE);
        const contentView = koffi.decode(nativeHandle, 'void *');
        if (!contentView) return;
        const nsWindow = msgId(contentView, SEL_WINDOW);
        if (nsWindow) {
          msgVoidBool(nsWindow, SEL_SET_OPAQUE, 1);
          applyAppearance(nsWindow, undefined);
        }
      },
      setAppearance(nativeHandle, dark) {
        const contentView = koffi.decode(nativeHandle, 'void *');
        if (!contentView) return;
        const nsWindow = msgId(contentView, SEL_WINDOW);
        if (nsWindow) applyAppearance(nsWindow, dark);
      },
    };
    return cachedApi;
  } catch (error) {
    console.warn('[window] macOS native glass unavailable:', error);
    cachedApi = null;
    return null;
  }
}

const attached = new WeakMap<BaseWindow, (enabled: boolean, dark?: boolean) => boolean>();

export function attachMacNativeGlass(
  win: BaseWindow,
  api: MacNativeGlassApi
): (enabled: boolean, dark?: boolean) => boolean {
  let glassView: unknown | null = null;

  const set = (enabled: boolean, dark?: boolean): boolean => {
    if (win.isDestroyed()) return false;
    if (enabled) {
      if (glassView) {
        api.setAppearance?.(win.getNativeWindowHandle(), dark);
        return true;
      }
      try {
        const [width, height] = win.getContentSize();
        glassView = api.attach(win.getNativeWindowHandle(), width, height, dark);
        return Boolean(glassView);
      } catch (error) {
        console.error('[window] attach macOS native glass failed:', error);
        glassView = null;
        return false;
      }
    }
    if (!glassView) return false;
    const current = glassView;
    glassView = null;
    try {
      api.detach(win.getNativeWindowHandle(), current);
    } catch (error) {
      console.error('[window] detach macOS native glass failed:', error);
    }
    return false;
  };

  win.once('closed', () => {
    if (!glassView) return;
    const current = glassView;
    glassView = null;
    try {
      api.detach(Buffer.alloc(8), current);
    } catch {}
  });

  return set;
}

/** 切换 macOS 原生液态玻璃；返回当前窗口是否实际处于原生液态玻璃状态。 */
export function setMacNativeGlass(win: BaseWindow, enabled: boolean, dark?: boolean): boolean {
  if (win.isDestroyed()) return false;
  const existing = attached.get(win);
  if (existing) return existing(enabled, dark);
  if (!enabled) return false;
  const api = loadNative();
  if (!api?.hasGlassClass()) return false;
  const controller = attachMacNativeGlass(win, api);
  attached.set(win, controller);
  return controller(true, dark);
}
