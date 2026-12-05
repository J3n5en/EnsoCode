export const BROWSER_HOLE_ACTIVE_CLASS = 'enso-browser-hole-active';

let lastActive: boolean | null = null;

/**
 * 内嵌浏览器挖孔激活时才将主壳 HTML 与工作区 WebContentsView 切为透明，
 * 无挖孔时保持不透明以消除全屏 alpha 合成带来的额外 GPU 内存开销。
 */
export function syncBrowserHoleTransparency(active: boolean): void {
  if (typeof document !== 'undefined') {
    document.documentElement.classList.toggle(BROWSER_HOLE_ACTIVE_CLASS, active);
  }
  if (lastActive === active) return;
  lastActive = active;
  if (typeof window === 'undefined') return;
  const setTransparent = window.electronAPI?.window?.setWorkbenchTransparent;
  if (typeof setTransparent === 'function') {
    void setTransparent(active);
  }
}

export function resetBrowserHoleTransparencyForTest(): void {
  lastActive = null;
  if (typeof document !== 'undefined') {
    document.documentElement.classList.remove(BROWSER_HOLE_ACTIVE_CLASS);
  }
}
