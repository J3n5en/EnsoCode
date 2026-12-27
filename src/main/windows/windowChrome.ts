import {
  REMOTE_SCREEN_TRAFFIC_LIGHT_POSITION,
  WINDOW_TITLE_BAR_HEIGHT,
} from '@shared/windowControls';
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
  dark: boolean,
  /** 远程控屏独立窗口：不放原生窗口按钮，Windows 由渲染层自绘 */
  selfTitleBar = false
): BaseWindowConstructorOptions {
  const color = defaultWindowSurfaceColor(dark);
  if (platform === 'win32') {
    if (selfTitleBar) {
      return { frame: false, thickFrame: true, transparent: false, backgroundColor: color };
    }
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

/** 独立远程控屏窗口：无边框 + 自绘标题栏；macOS 仍用原生红绿灯，位置和 renderer 的 inset 同源 */
export function remoteScreenWindowOptions(
  platform: string,
  dark: boolean
): BaseWindowConstructorOptions {
  return {
    ...windowChromeOptions(platform, false, dark, true),
    ...(platform === 'darwin'
      ? { trafficLightPosition: { ...REMOTE_SCREEN_TRAFFIC_LIGHT_POSITION } }
      : {}),
  };
}
