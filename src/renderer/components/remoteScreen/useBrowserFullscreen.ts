import { isStandalone } from '@shared/webPush';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useWindowChromeKind } from '@/components/app/WindowChrome';
import { hasNativeRemoteScreen } from './screenNativeHost';

/** 只有 Chrome 系浏览器有；没有它时 Esc 归浏览器，按一下就退出全屏 */
interface KeyboardLock {
  lock?(keys: string[]): Promise<void>;
  unlock?(): void;
}

const keyboardOf = (view: Window) =>
  (view.navigator as Navigator & { keyboard?: KeyboardLock }).keyboard;

/**
 * 全屏的是最外层页面的 <html>。手机页面把界面放在 iframe 里，安全区和软键盘避让由外层负责；
 * 只全屏 iframe 或控屏那一块，键盘会盖住输入条，挂在 body 上的通知也看不见。
 */
function outerPage(): Window {
  try {
    return window.frameElement?.ownerDocument.defaultView ?? window;
  } catch {
    return window;
  }
}

const isOn = ({ document: doc }: Window) => doc.fullscreenElement === doc.documentElement;

function leave(page: Window): void {
  keyboardOf(page)?.unlock?.();
  if (isOn(page)) void page.document.exitFullscreen().catch(() => undefined);
}

export interface BrowserFullscreen {
  /** 浏览器不支持，或本来就没有地址栏（装到主屏幕、手机 App、桌面端）时为 false */
  available: boolean;
  on: boolean;
  /** 必须在点击里直接调用，否则浏览器会拒绝 */
  toggle: () => void;
}

/**
 * 用浏览器全屏藏掉地址栏；active 变 false 或页面被换掉时一并退出。
 * lockKeys 只在这里锁：Keyboard Lock 只在 JS 全屏里生效，别处调用既拿不到系统键，
 * 又会在自己的清理里 unlock 掉全屏这把锁。
 */
export function useBrowserFullscreen(
  active: boolean,
  onRefused: () => void,
  lockKeys: readonly string[] = ['Escape']
): BrowserFullscreen {
  const inBrowser = useWindowChromeKind() === 'web';
  const [page] = useState(outerPage);
  const nativeRemoteScreen = hasNativeRemoteScreen();
  const [nativeOn, setNativeOn] = useState(false);
  const [supported] = useState(
    () =>
      page.document.fullscreenEnabled === true &&
      typeof page.document.documentElement.requestFullscreen === 'function' &&
      // 装好的 PWA 自己全屏后 display-mode 会变，所以只在进入控屏时判断一次
      !isStandalone()
  );
  const available = inBrowser && (nativeRemoteScreen || supported);

  const subscribe = useCallback(
    (changed: () => void) => {
      page.document.addEventListener('fullscreenchange', changed);
      return () => page.document.removeEventListener('fullscreenchange', changed);
    },
    [page]
  );
  const browserOn = useSyncExternalStore(subscribe, () => isOn(page));
  const on = nativeRemoteScreen ? nativeOn : browserOn;

  const wantedKeys = lockKeys.join(',');
  const lockedKeys = useRef<string | null>(null);
  // 全屏时锁键，全屏期间改了要锁的键（比如关掉「拦截系统快捷键」）就重锁一次：
  // lock() 会用新列表替换旧列表
  useEffect(() => {
    if (nativeRemoteScreen || !browserOn) {
      lockedKeys.current = null;
      return;
    }
    if (!wantedKeys || lockedKeys.current === wantedKeys) return;
    lockedKeys.current = wantedKeys;
    void keyboardOf(page)
      ?.lock?.(wantedKeys.split(','))
      .catch(() => undefined);
  }, [browserOn, nativeRemoteScreen, page, wantedKeys]);

  const activeRef = useRef(false);
  useEffect(() => {
    if (!active || !available) {
      if (nativeRemoteScreen) setNativeOn(false);
      return;
    }
    activeRef.current = true;
    const end = () => {
      activeRef.current = false;
      lockedKeys.current = null;
      if (nativeRemoteScreen) setNativeOn(false);
      else leave(page);
    };
    // 手机页面重连时直接换掉整个 iframe，不会走 React 卸载
    window.addEventListener('pagehide', end);
    return () => {
      window.removeEventListener('pagehide', end);
      end();
    };
  }, [active, available, nativeRemoteScreen, page]);

  const enter = async () => {
    if (nativeRemoteScreen) {
      setNativeOn(true);
      return;
    }
    try {
      await page.document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    } catch {
      if (activeRef.current) onRefused();
      return;
    }
    // 浏览器答应得晚，控屏可能已经关了
    if (!activeRef.current) leave(page);
  };

  const toggle = () => {
    if (nativeRemoteScreen) {
      setNativeOn((prev) => !prev);
      return;
    }
    if (browserOn) leave(page);
    else void enter();
  };

  return { available, on, toggle };
}
