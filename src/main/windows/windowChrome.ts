import { WINDOW_TITLE_BAR_HEIGHT } from '@shared/windowControls';
import type { BaseWindowConstructorOptions } from 'electron';

export function defaultWindowSurfaceColor(dark: boolean): string {
  return dark ? '#202020' : '#ffffff';
}

/**
 * 所有平台顶层窗口保持不透明，避免 macOS/Linux 全屏透明合成造成的额外 GPU 开销；
 * 内嵌浏览器需要挖孔时再动态将工作区 WebContentsView 切为透明。
 */
export function windowChromeOptions(
  platform: string,
  _pinnedWorkbench: boolean,
  dark: boolean
): BaseWindowConstructorOptions {
  const color = defaultWindowSurfaceColor(dark);
  if (platform === 'win32') {
    return {
      frame: false,
      titleBarStyle: 'hidden',
      thickFrame: true,
      transparent: false,
      backgroundColor: color,
      titleBarOverlay: {
        color,
        symbolColor: dark ? '#ffffff' : '#111111',
        height: WINDOW_TITLE_BAR_HEIGHT,
      },
    };
  }
  return {
    frame: platform === 'darwin',
    titleBarStyle: platform === 'darwin' ? 'hiddenInset' : 'hidden',
    transparent: false,
    backgroundColor: color,
  };
}
