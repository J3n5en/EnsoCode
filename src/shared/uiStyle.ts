/** `default` 是已保存的经典界面标识，与新安装时采用的风格分开。 */
export const UI_STYLES = ['default', 'liquid-glass', 'enso-sumi'] as const;

export type UiStyle = (typeof UI_STYLES)[number];

export type ExperimentalUiStyle = Exclude<UiStyle, 'default'>;

export const DEFAULT_UI_STYLE: UiStyle = 'liquid-glass';

export const DEFAULT_NATIVE_LIQUID_GLASS = true;

export function resolveNativeLiquidGlass(value: unknown): boolean {
  return typeof value === 'boolean' ? value : DEFAULT_NATIVE_LIQUID_GLASS;
}

/** macOS 26 (Tahoe, Darwin 25+) 起提供原生 NSGlassEffectView 液态玻璃材质（基于 os.release() 内核版本）。 */
export function supportsNativeLiquidGlass(platform: string, osRelease: string): boolean {
  if (platform !== 'darwin') return false;
  const major = Number.parseInt(osRelease.split('.')[0] ?? '', 10);
  return Number.isFinite(major) && major >= 25;
}

/** 基于 Electron process.getSystemVersion()（macOS 26.x+）判断是否支持原生液态玻璃。 */
export function supportsNativeLiquidGlassSystemVersion(
  platform: string,
  systemVersion: string
): boolean {
  if (platform !== 'darwin') return false;
  const major = Number.parseInt(systemVersion.split('.')[0] ?? '', 10);
  return Number.isFinite(major) && major >= 26;
}

export function parseUiStyle(value: unknown): UiStyle | null {
  return typeof value === 'string' && (UI_STYLES as readonly string[]).includes(value)
    ? (value as UiStyle)
    : null;
}

/** 非法值（外部手改 settings.json / 旧版本载荷）落回默认值 */
export function resolveUiStyle(value: unknown): UiStyle {
  return parseUiStyle(value) ?? DEFAULT_UI_STYLE;
}

/**
 * 互斥切换实验性 UI 风格：
 * - 打开某个风格时立即切到该风格（自动关闭另一个）；
 * - 关闭当前激活风格时恢复经典界面；
 * - 关闭未激活风格时保持现状。
 */
export function toggleUiStyle(
  current: UiStyle,
  target: ExperimentalUiStyle,
  checked: boolean
): UiStyle {
  if (checked) return target;
  return current === target ? 'default' : current;
}
