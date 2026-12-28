/** 手机控屏里记住的选项；每台配对的电脑各存一份 */
export const SCREEN_PREFS = [
  'quality',
  'scale-mode',
  'auto-viewport',
  'low-latency',
  'touch-scroll',
  'trackpad',
  'scroll-strip',
  'scroll-ball',
  'display',
  'toolbars',
  'toolbar-handle',
  'pip-position',
  'keyboard',
  'live-input-position',
  'pinned-apps',
  'modifier-map',
  'capture-system-keys',
  'remote-audio',
  'auto-clipboard',
  'privacy-screen',
  'auto-lock-disconnect',
  'auto-link-quality',
  'virtual-density',
] as const;
export type ScreenPref = (typeof SCREEN_PREFS)[number];

/** pairId 为 null：不在手机壳里，或分电脑存之前留下的旧值 */
export function screenPrefKey(name: ScreenPref, pairId: string | null): string {
  const key = `enso-remote-screen-${name}`;
  return pairId ? `${key}:${pairId}` : key;
}
