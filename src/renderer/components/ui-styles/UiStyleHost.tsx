import type * as React from 'react';
import { BackgroundLayer } from '@/components/app/BackgroundLayer';
import { useSettingsStore } from '@/stores/settings';
import { EnsoSumiChrome } from './EnsoSumiChrome';
import { LiquidGlassBackdrop } from './LiquidGlassBackdrop';

/** 切换风格时保留同一个壁纸实例，避免视频重播、文件夹重新抽图。 */
export function UiStyleHost(): React.ReactElement {
  const uiStyle = useSettingsStore((s) => s.uiStyle);
  return (
    <>
      <BackgroundLayer>{uiStyle === 'liquid-glass' && <LiquidGlassBackdrop />}</BackgroundLayer>
      {uiStyle === 'enso-sumi' && <EnsoSumiChrome />}
    </>
  );
}
