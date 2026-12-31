import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NATIVE_LIQUID_GLASS,
  DEFAULT_UI_STYLE,
  parseUiStyle,
  resolveNativeLiquidGlass,
  resolveUiStyle,
  supportsNativeLiquidGlass,
  supportsNativeLiquidGlassSystemVersion,
  toggleUiStyle,
} from './uiStyle';

describe('uiStyle', () => {
  it('parses valid UI style keys and rejects unknown values', () => {
    expect(parseUiStyle('default')).toBe('default');
    expect(parseUiStyle('liquid-glass')).toBe('liquid-glass');
    expect(parseUiStyle('enso-sumi')).toBe('enso-sumi');
    expect(parseUiStyle('glass')).toBeNull();
    expect(parseUiStyle('')).toBeNull();
    expect(parseUiStyle(null)).toBeNull();
    expect(parseUiStyle(undefined)).toBeNull();
    expect(parseUiStyle(123)).toBeNull();
  });

  it('新安装与缺失或非法配置使用液态玻璃，保留显式的经典界面', () => {
    expect(DEFAULT_UI_STYLE).toBe('liquid-glass');
    expect(resolveUiStyle('default')).toBe('default');
    expect(resolveUiStyle('liquid-glass')).toBe('liquid-glass');
    expect(resolveUiStyle('enso-sumi')).toBe('enso-sumi');
    expect(resolveUiStyle('unknown')).toBe(DEFAULT_UI_STYLE);
    expect(resolveUiStyle(undefined)).toBe(DEFAULT_UI_STYLE);
  });

  it('两种风格互斥，关掉当前风格后回到经典界面', () => {
    expect(toggleUiStyle('default', 'liquid-glass', true)).toBe('liquid-glass');
    expect(toggleUiStyle('liquid-glass', 'enso-sumi', true)).toBe('enso-sumi');
    expect(toggleUiStyle('enso-sumi', 'liquid-glass', true)).toBe('liquid-glass');
    expect(toggleUiStyle('liquid-glass', 'liquid-glass', false)).toBe('default');
    expect(toggleUiStyle('enso-sumi', 'enso-sumi', false)).toBe('default');
    expect(toggleUiStyle('enso-sumi', 'liquid-glass', false)).toBe('enso-sumi');
    expect(toggleUiStyle('default', 'enso-sumi', false)).toBe('default');
  });

  it('defaults nativeLiquidGlass to true and sanitizes invalid values', () => {
    expect(DEFAULT_NATIVE_LIQUID_GLASS).toBe(true);
    expect(resolveNativeLiquidGlass(true)).toBe(true);
    expect(resolveNativeLiquidGlass(false)).toBe(false);
    expect(resolveNativeLiquidGlass(undefined)).toBe(true);
    expect(resolveNativeLiquidGlass('false')).toBe(true);
    expect(resolveNativeLiquidGlass(null)).toBe(true);
  });

  it('detects native liquid glass support only on macOS 26+ (Darwin 25+)', () => {
    expect(supportsNativeLiquidGlass('darwin', '25.0.0')).toBe(true);
    expect(supportsNativeLiquidGlass('darwin', '26.2.0')).toBe(true);
    expect(supportsNativeLiquidGlass('darwin', '24.6.0')).toBe(false);
    expect(supportsNativeLiquidGlass('darwin', '')).toBe(false);
    expect(supportsNativeLiquidGlass('win32', '10.0.22631')).toBe(false);
    expect(supportsNativeLiquidGlass('linux', '6.11.0')).toBe(false);

    expect(supportsNativeLiquidGlassSystemVersion('darwin', '26.0')).toBe(true);
    expect(supportsNativeLiquidGlassSystemVersion('darwin', '27.2')).toBe(true);
    expect(supportsNativeLiquidGlassSystemVersion('darwin', '15.6.1')).toBe(false);
    expect(supportsNativeLiquidGlassSystemVersion('darwin', '')).toBe(false);
    expect(supportsNativeLiquidGlassSystemVersion('win32', '10.0.22631')).toBe(false);
    expect(supportsNativeLiquidGlassSystemVersion('linux', '6.11.0')).toBe(false);
  });
});
