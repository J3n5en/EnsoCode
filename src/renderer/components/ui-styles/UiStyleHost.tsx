import * as React from 'react';
import { BackgroundLayer } from '@/components/app/BackgroundLayer';
import { useSettingsStore } from '@/stores/settings';
import { EnsoSumiChrome } from './EnsoSumiChrome';
import { LiquidGlassBackdrop } from './LiquidGlassBackdrop';

/** 切换风格时保留同一个壁纸实例，避免视频重播、文件夹重新抽图。 */
export function UiStyleHost(): React.ReactElement {
  const uiStyle = useSettingsStore((s) => s.uiStyle);
  const nativeLiquidGlass = useSettingsStore((s) => s.nativeLiquidGlass);

  React.useEffect(() => {
    const root = document.documentElement;
    const isLocalMac =
      window.electronAPI?.env?.platform === 'darwin' &&
      !window.electronAPI.remote &&
      window.electronAPI.env.nativeLiquidGlass !== false;
    const setAppearance = window.electronAPI?.window?.setTitleBarAppearance;
    if (!isLocalMac || !setAppearance) {
      root.removeAttribute('data-native-glass');
      return;
    }
    let cancelled = false;
    const wantNativeGlass = uiStyle === 'liquid-glass' && nativeLiquidGlass;
    let lastKey = '';
    const sync = () => {
      const isDark = root.classList.contains('dark');
      const key = `${wantNativeGlass ? '1' : '0'}:${isDark ? '1' : '0'}`;
      if (key === lastKey) return;
      lastKey = key;
      void setAppearance({
        color: '#00000000',
        symbolColor: '#ffffff',
        nativeGlass: wantNativeGlass,
        nativeGlassDark: isDark,
      }).then(
        (result) => {
          if (cancelled || lastKey !== key) return;
          if (result.ok && result.nativeGlass) {
            root.setAttribute('data-native-glass', '');
          } else {
            root.removeAttribute('data-native-glass');
          }
        },
        () => {
          if (!cancelled && lastKey === key) root.removeAttribute('data-native-glass');
        }
      );
    };
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    sync();
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [uiStyle, nativeLiquidGlass]);

  return (
    <>
      <BackgroundLayer>{uiStyle === 'liquid-glass' && <LiquidGlassBackdrop />}</BackgroundLayer>
      {uiStyle === 'enso-sumi' && <EnsoSumiChrome />}
    </>
  );
}
