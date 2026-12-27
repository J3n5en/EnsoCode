import {
  REMOTE_SCREEN_TRAFFIC_LIGHT_INSET,
  REMOTE_SCREEN_TRAFFIC_LIGHT_POSITION,
} from '@shared/windowControls';
import { describe, expect, it } from 'vitest';
import {
  defaultWindowSurfaceColor,
  remoteScreenWindowOptions,
  windowChromeOptions,
} from './windowChrome';

describe('windowChromeOptions', () => {
  it('keeps the Windows host opaque and exposes native caption buttons for a pinned workbench', () => {
    expect(windowChromeOptions('win32', true, false)).toMatchObject({
      frame: false,
      titleBarStyle: 'hidden',
      thickFrame: true,
      transparent: false,
      backgroundColor: '#ffffff',
      titleBarOverlay: { color: '#ffffff', symbolColor: '#111111', height: 44 },
    });
  });

  it('uses a dark initial surface for native controls and normal Windows windows', () => {
    expect(windowChromeOptions('win32', false, true)).toMatchObject({
      backgroundColor: '#202020',
      titleBarOverlay: { color: '#202020', symbolColor: '#ffffff', height: 44 },
    });
  });

  it.each(['darwin', 'linux'])(
    'uses an opaque theme surface for pinned workbenches on %s to avoid full-screen transparency GPU bloat',
    (platform) => {
      const light = windowChromeOptions(platform, true, false);
      expect(light.transparent).toBe(false);
      expect(light.backgroundColor).toBe(defaultWindowSurfaceColor(false));
      expect(light.titleBarOverlay).toBeUndefined();
      expect(light.frame).toBe(platform === 'darwin');
      expect(light.titleBarStyle).toBe(platform === 'darwin' ? 'hiddenInset' : 'hidden');

      const dark = windowChromeOptions(platform, true, true);
      expect(dark.transparent).toBe(false);
      expect(dark.backgroundColor).toBe(defaultWindowSurfaceColor(true));
    }
  );

  it('keeps Linux controls in the renderer with opaque surface', () => {
    expect(windowChromeOptions('linux', false, false)).toEqual({
      frame: false,
      titleBarStyle: 'hidden',
      transparent: false,
      backgroundColor: '#ffffff',
    });
  });

  it('独立控屏窗口在 Windows 上自绘按钮，不再挂原生 caption 覆盖层', () => {
    const options = remoteScreenWindowOptions('win32', true);
    expect(options).toMatchObject({
      frame: false,
      thickFrame: true,
      transparent: false,
      backgroundColor: '#202020',
    });
    expect(options.titleBarOverlay).toBeUndefined();
  });

  it('独立控屏窗口在 macOS 上保留原生红绿灯，位置与 renderer 的 inset 同源', () => {
    expect(remoteScreenWindowOptions('darwin', false)).toEqual({
      frame: true,
      titleBarStyle: 'hiddenInset',
      transparent: false,
      backgroundColor: '#ffffff',
      trafficLightPosition: REMOTE_SCREEN_TRAFFIC_LIGHT_POSITION,
    });
    expect(REMOTE_SCREEN_TRAFFIC_LIGHT_INSET).toBeGreaterThan(
      REMOTE_SCREEN_TRAFFIC_LIGHT_POSITION.x + 12 * 3
    );
  });

  it('独立控屏窗口在 Linux 上是无边框自绘', () => {
    expect(remoteScreenWindowOptions('linux', true)).toMatchObject({
      frame: false,
      backgroundColor: '#202020',
    });
  });
});
