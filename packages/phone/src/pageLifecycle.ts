import type { NudgeReason } from '@enso/pair';

export interface PageLifecycleHandlers {
  onForeground(reason: NudgeReason, source: string): void;
  onBackground(source: string): void;
  onPageHide?(persisted: boolean): void;
}

/** 同一方向的前后台事件在窗口内（如 visibilitychange + focus + enso:foreground 同时到达）合并一次 */
const DEDUPE_WINDOW_MS = 150;

/**
 * 统一绑定浏览器与 iOS 原生壳的前后台/网络恢复事件，并对同时触发的重复事件去重。
 * 返回清理函数，避免多次挂载或页面切换时遗留监听器。
 */
export function attachPageLifecycle(
  handlers: PageLifecycleHandlers,
  env: { win?: Window; doc?: Document; now?: () => number } = {}
): () => void {
  const win = env.win ?? window;
  const doc = env.doc ?? document;
  const now = env.now ?? Date.now;

  let lastFgAt = -Infinity;
  let lastFgReason: NudgeReason | null = null;
  let lastBgAt = -Infinity;

  const isVisible = () => doc.visibilityState === 'visible';

  const emitForeground = (reason: NudgeReason, source: string) => {
    const t = now();
    // 强理由（online）不被刚触发过的弱理由（visibility）吞掉
    const strongUpgrade = reason === 'online' && lastFgReason !== 'online';
    if (!strongUpgrade && t - lastFgAt < DEDUPE_WINDOW_MS) return;
    lastFgAt = t;
    lastFgReason = reason;
    // 方向变了就清掉对向窗口：前台→后台→前台 连着来时，最后的方向不能被吞
    lastBgAt = -Infinity;
    handlers.onForeground(reason, source);
  };

  const emitBackground = (source: string) => {
    const t = now();
    if (t - lastBgAt < DEDUPE_WINDOW_MS) return;
    lastBgAt = t;
    lastFgAt = -Infinity;
    lastFgReason = null;
    handlers.onBackground(source);
  };

  const onVisibility = () => {
    if (isVisible()) emitForeground('visibility', 'visible');
    else emitBackground('hidden');
  };
  const onOnline = () => {
    if (isVisible()) emitForeground('online', 'online');
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (!isVisible()) return;
    emitForeground(event.persisted ? 'online' : 'visibility', 'pageshow');
  };
  const onFocus = () => {
    if (isVisible()) emitForeground('visibility', 'focus');
  };
  const onPageHide = (event: PageTransitionEvent) => {
    emitBackground('pagehide');
    handlers.onPageHide?.(event.persisted);
  };
  const onNativeForeground = () => {
    emitForeground('visibility', 'native-fg');
  };
  const onNativeBackground = () => {
    emitBackground('native-bg');
  };

  doc.addEventListener('visibilitychange', onVisibility);
  win.addEventListener('online', onOnline);
  win.addEventListener('pageshow', onPageShow);
  win.addEventListener('focus', onFocus);
  win.addEventListener('pagehide', onPageHide);
  win.addEventListener('enso:foreground', onNativeForeground);
  win.addEventListener('enso:background', onNativeBackground);

  return () => {
    doc.removeEventListener('visibilitychange', onVisibility);
    win.removeEventListener('online', onOnline);
    win.removeEventListener('pageshow', onPageShow);
    win.removeEventListener('focus', onFocus);
    win.removeEventListener('pagehide', onPageHide);
    win.removeEventListener('enso:foreground', onNativeForeground);
    win.removeEventListener('enso:background', onNativeBackground);
  };
}
