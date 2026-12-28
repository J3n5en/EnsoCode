import { useLayoutEffect, useState } from 'react';

export interface ScreenInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface ScreenSafeArea {
  insets: ScreenInsets;
  /** 当前可见的整块屏幕，包括刘海和底部横条后面 */
  screen: { width: number; height: number };
  /** 键盘收起时整屏安全区的大小；键盘开着时旋转过屏幕就量不到，为 null */
  size: { width: number; height: number } | null;
}

export const NO_INSETS: ScreenInsets = { top: 0, right: 0, bottom: 0, left: 0 };

const COMPACT_MAX_PX = 640;

/**
 * 手机（横竖屏都算）和窄窗口用省地方的布局。横屏手机看设备短边，不看当前高度：
 * 软键盘会把平板的窗口压矮，这时换布局会重建输入框，键盘跟着关掉。
 */
export function isCompactScreen(viewportWidth: number): boolean {
  const deviceShortSide = Math.min(window.screen.width, window.screen.height);
  return (
    viewportWidth < COMPACT_MAX_PX || (deviceShortSide > 0 && deviceShortSide < COMPACT_MAX_PX)
  );
}

const EXPANDED_CLASS = 'enso-edge-to-edge';
const STYLE_ID = 'enso-edge-to-edge-style';

/**
 * 手机页面（packages/phone/index.html）用 #frames 避开刘海和底部横条，界面在里面的 iframe 里。
 * 从界面这边把自己的 iframe 撑到屏幕边，已装的旧 App 不用更新也能铺满。
 * 键盘弹起时 #frames 已经不留底部安全区，不能再往下撑。
 */
const STYLE = `
#frames iframe.${EXPANDED_CLASS} {
  inset: auto;
  top: calc(-1 * env(safe-area-inset-top));
  left: calc(-1 * env(safe-area-inset-left));
  width: calc(100% + env(safe-area-inset-left) + env(safe-area-inset-right));
  height: calc(100% + env(safe-area-inset-top) + env(safe-area-inset-bottom));
}
html.kb-open #frames iframe.${EXPANDED_CLASS} {
  height: calc(100% + env(safe-area-inset-top));
}`;

function shellFrame(): HTMLElement | null {
  try {
    return window.frameElement as HTMLElement | null;
  } catch {
    return null;
  }
}

export function expandFrame(frame: HTMLElement): () => void {
  if (!frame.closest('#frames')) return () => {};
  const doc = frame.ownerDocument;
  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE;
    doc.head.appendChild(style);
  }
  frame.classList.add(EXPANDED_CLASS);
  return () => frame.classList.remove(EXPANDED_CLASS);
}

function parseInsetPx(raw: string): number {
  const value = Number.parseFloat(raw.trim());
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function readCssSafeArea(doc: Document | null | undefined): ScreenInsets {
  const root = doc?.documentElement;
  if (!root) return NO_INSETS;
  const view = doc.defaultView;
  const read = (name: string) =>
    parseInsetPx(
      root.style.getPropertyValue(name) || view?.getComputedStyle(root).getPropertyValue(name) || ''
    );
  return {
    top: read('--enso-safe-top'),
    right: read('--enso-safe-right'),
    bottom: read('--enso-safe-bottom'),
    left: read('--enso-safe-left'),
  };
}

export function readSafeArea(frame: HTMLElement | null): ScreenInsets {
  const box = frame?.closest('#frames')?.getBoundingClientRect();
  if (!frame || !box) return NO_INSETS;
  const outer = frame.getBoundingClientRect();
  const gap = (value: number) => Math.max(0, Math.round(value));
  const frameDoc =
    (frame as HTMLIFrameElement).contentDocument ??
    (typeof document !== 'undefined' ? document : null);
  const css = readCssSafeArea(frameDoc);
  return {
    top: Math.max(gap(box.top - outer.top), css.top),
    right: Math.max(gap(outer.right - box.right), css.right),
    bottom: Math.max(gap(outer.bottom - box.bottom), css.bottom),
    left: Math.max(gap(box.left - outer.left), css.left),
  };
}

export function readArea(
  frame: HTMLElement | null,
  previous: ScreenSafeArea | null
): ScreenSafeArea {
  const insets = readSafeArea(frame);
  const width = window.innerWidth - insets.left - insets.right;
  const height = window.innerHeight - insets.top - insets.bottom;
  const shellRoot = frame?.ownerDocument.documentElement;
  const nativeImeBottom = shellRoot
    ? parseInsetPx(
        shellRoot.style.getPropertyValue('--enso-ime-bottom') ||
          frame?.ownerDocument.defaultView
            ?.getComputedStyle(shellRoot)
            .getPropertyValue('--enso-ime-bottom') ||
          ''
      )
    : 0;
  const keyboardOpen = shellRoot?.classList.contains('kb-open') === true || nativeImeBottom > 0;
  return {
    insets,
    screen: { width: window.innerWidth, height: window.innerHeight },
    size: keyboardOpen
      ? previous?.size?.width === width
        ? previous.size
        : null
      : { width, height },
  };
}

/** 全屏控屏期间让界面占满手机屏幕，并给出刘海、底部横条占掉的边距 */
export function useScreenSafeArea(active: boolean): ScreenSafeArea {
  const [area, setArea] = useState<ScreenSafeArea>(() => readArea(null, null));

  useLayoutEffect(() => {
    if (!active) return;
    const frame = shellFrame();
    const restore = frame ? expandFrame(frame) : undefined;
    const update = () =>
      setArea((prev) => {
        const next = readArea(frame, prev);
        return JSON.stringify(next) === JSON.stringify(prev) ? prev : next;
      });
    update();
    window.addEventListener('resize', update);
    const shellWin = frame?.ownerDocument.defaultView;
    shellWin?.addEventListener('enso:insets', update);
    // 旋转或原生异步下发安全区时，及时同步
    const box = frame?.closest('#frames');
    const observer =
      box && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    if (box) observer?.observe(box);
    const attrObserver =
      typeof MutationObserver !== 'undefined' ? new MutationObserver(update) : null;
    attrObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'class'],
    });
    return () => {
      window.removeEventListener('resize', update);
      shellWin?.removeEventListener('enso:insets', update);
      observer?.disconnect();
      attrObserver?.disconnect();
      restore?.();
    };
  }, [active]);

  return area;
}
