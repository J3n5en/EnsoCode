import type * as React from 'react';
import { useSettingsStore } from '@/stores/settings';
import { useSidePanelStore } from '@/stores/sidePanel';

/**
 * Ambient rice-paper grain & subtle zen desk texture rendered inside `[data-enso="canvas"]`
 * when `uiStyle === 'enso-sumi'`.
 *
 * - Always `aria-hidden="true"` and `pointer-events: none` so it never intercepts clicks,
 *   window drags, or screen-reader navigation.
 * - Suppressed when the user enables a custom background image so wallpaper art stays clean.
 * - Suppressed while embedded browser-hole mode is active so native guest WebContentsViews
 *   cut out underneath remain unobstructed.
 */
export function EnsoSumiChrome(): React.ReactElement | null {
  const customBackgroundEnabled = useSettingsStore((s) => s.backgroundImageEnabled);
  const hasBrowserHole = useSidePanelStore((s) => Object.keys(s.browserHoles).length > 0);

  if (customBackgroundEnabled || hasBrowserHole) {
    return null;
  }

  return (
    <div
      aria-hidden="true"
      data-ui-slot="enso-sumi-chrome"
      className="pointer-events-none fixed inset-0 overflow-hidden select-none"
    >
      <div
        aria-hidden="true"
        data-ui-slot="enso-sumi-ambient"
        className="pointer-events-none absolute inset-0"
      />
      <div
        aria-hidden="true"
        data-ui-slot="enso-sumi-grain"
        className="pointer-events-none absolute inset-0"
      />
    </div>
  );
}
