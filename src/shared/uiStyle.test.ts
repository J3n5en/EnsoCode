import { describe, expect, it } from 'vitest';
import { DEFAULT_UI_STYLE, parseUiStyle, resolveUiStyle, toggleUiStyle } from './uiStyle';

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
});
