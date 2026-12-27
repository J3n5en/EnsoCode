import { useCallback, useEffect, useState } from 'react';

export interface WindowFullscreen {
  available: boolean;
  on: boolean;
  toggle: () => void;
}

/** 原生窗口全屏（不是浏览器 DOM 全屏）：独立控屏窗口用它铺满整块屏幕 */
export function useWindowFullscreen(enabled: boolean): WindowFullscreen {
  const [on, setOn] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    const api = window.electronAPI?.window;
    if (!api) return;
    let disposed = false;
    void api.isFullScreen().then(
      (value) => {
        if (!disposed) setOn(value);
      },
      () => {}
    );
    const off = api.onFullScreenChange((value) => setOn(value));
    return () => {
      disposed = true;
      off();
    };
  }, [enabled]);

  const toggle = useCallback(() => {
    void window.electronAPI?.window.toggleFullScreen().catch(() => {});
  }, []);

  return { available: enabled, on, toggle };
}
