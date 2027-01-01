// @vitest-environment jsdom
import { DEFAULT_NATIVE_LIQUID_GLASS, DEFAULT_UI_STYLE } from '@shared/uiStyle';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('./AppIconSection', () => ({ AppIconSection: () => null }));
vi.mock('./ThemeGallery', () => ({ ThemeGallery: () => null }));

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn(() => ({
    matches: false,
    media: '',
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});

Object.defineProperty(window, 'ResizeObserver', {
  writable: true,
  value: class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
});

Object.assign(window, {
  electronAPI: {
    env: { platform: 'win32' },
    settings: {
      read: vi.fn(async () => null),
      writeKey: vi.fn(async () => true),
      onChanged: vi.fn(),
    },
    sourceAuthority: {
      read: vi.fn(async () => ({ projects: [], conversations: [] })),
      onChanged: vi.fn(() => vi.fn()),
    },
    instructions: { delete: vi.fn(async () => ({ ok: true })) },
    appearance: {
      openUserCss: vi.fn(async () => ({ ok: true })),
    },
    dialog: {
      selectDirectory: vi.fn(async () => null),
      selectFile: vi.fn(async () => null),
    },
  },
});

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

const { useSettingsStore } = await import('@/stores/settings');
const { AppearanceSettings } = await import('./AppearanceSettings');

let container: HTMLElement;
let root: Root;

function rowSwitch(rowId: string): HTMLElement {
  const row = container.querySelector(`[data-settings-row="${rowId}"]`);
  const toggle = row?.querySelector<HTMLElement>('[role="switch"]');
  if (!toggle) throw new Error(`Missing switch in row ${rowId}`);
  return toggle;
}

beforeEach(async () => {
  await useSettingsStore.persist.rehydrate();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<AppearanceSettings />);
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  useSettingsStore.getState().setUiStyle(DEFAULT_UI_STYLE);
  useSettingsStore.getState().setNativeLiquidGlass(DEFAULT_NATIVE_LIQUID_GLASS);
  Object.assign(window.electronAPI.env, { platform: 'win32', nativeLiquidGlass: false });
});

describe('AppearanceSettings Experimental UI Styles switches', () => {
  it('默认打开液态玻璃，能切回经典或选择圆相·墨', async () => {
    const classic = () => rowSwitch('appearance.uiStyle.classic');
    const glass = () => rowSwitch('appearance.uiStyle.liquidGlass');
    const sumi = () => rowSwitch('appearance.uiStyle.ensoSumi');

    expect(classic().getAttribute('aria-checked')).toBe('false');
    expect(glass().getAttribute('aria-checked')).toBe('true');
    expect(sumi().getAttribute('aria-checked')).toBe('false');
    expect(document.documentElement.dataset.uiStyle).toBe('liquid-glass');

    // 直接点击经典界面开关切换回经典界面
    await act(async () => {
      classic().click();
    });
    expect(useSettingsStore.getState().uiStyle).toBe('default');
    expect(classic().getAttribute('aria-checked')).toBe('true');
    expect(glass().getAttribute('aria-checked')).toBe('false');
    expect(sumi().getAttribute('aria-checked')).toBe('false');
    expect(document.documentElement.getAttribute('data-ui-style')).toBeNull();

    // Enable Liquid Glass
    await act(async () => {
      glass().click();
    });
    expect(useSettingsStore.getState().uiStyle).toBe('liquid-glass');
    expect(classic().getAttribute('aria-checked')).toBe('false');
    expect(glass().getAttribute('aria-checked')).toBe('true');
    expect(sumi().getAttribute('aria-checked')).toBe('false');
    expect(document.documentElement.getAttribute('data-ui-style')).toBe('liquid-glass');

    // Enable Ensō Sumi Ink -> automatically turns Liquid Glass off
    await act(async () => {
      sumi().click();
    });
    expect(useSettingsStore.getState().uiStyle).toBe('enso-sumi');
    expect(classic().getAttribute('aria-checked')).toBe('false');
    expect(glass().getAttribute('aria-checked')).toBe('false');
    expect(sumi().getAttribute('aria-checked')).toBe('true');
    expect(document.documentElement.getAttribute('data-ui-style')).toBe('enso-sumi');

    // 关闭圆相·墨同样恢复经典界面。
    await act(async () => {
      sumi().click();
    });
    expect(useSettingsStore.getState().uiStyle).toBe('default');
    expect(classic().getAttribute('aria-checked')).toBe('true');
    expect(glass().getAttribute('aria-checked')).toBe('false');
    expect(sumi().getAttribute('aria-checked')).toBe('false');
    expect(document.documentElement.getAttribute('data-ui-style')).toBeNull();
  });

  it('disables native liquid glass switch on non-macOS platforms', () => {
    const nativeGlass = rowSwitch('appearance.uiStyle.nativeLiquidGlass');
    expect(nativeGlass.getAttribute('aria-disabled')).toBe('true');
    expect(nativeGlass.getAttribute('aria-checked')).toBe('false');
  });

  it('enables and toggles native liquid glass by default on macOS 26+', async () => {
    Object.assign(window.electronAPI.env, { platform: 'darwin', nativeLiquidGlass: true });
    await act(async () => {
      root.render(<AppearanceSettings />);
    });

    const nativeGlass = () => rowSwitch('appearance.uiStyle.nativeLiquidGlass');
    expect(nativeGlass().getAttribute('aria-disabled')).toBeNull();
    expect(nativeGlass().getAttribute('aria-checked')).toBe('true');
    expect(useSettingsStore.getState().nativeLiquidGlass).toBe(true);

    await act(async () => {
      nativeGlass().click();
    });
    expect(useSettingsStore.getState().nativeLiquidGlass).toBe(false);
    expect(nativeGlass().getAttribute('aria-checked')).toBe('false');
    expect(document.documentElement.dataset.nativeGlassPref).toBe('0');

    await act(async () => {
      nativeGlass().click();
    });
    expect(useSettingsStore.getState().nativeLiquidGlass).toBe(true);
    expect(nativeGlass().getAttribute('aria-checked')).toBe('true');
    expect(document.documentElement.dataset.nativeGlassPref).toBe('1');

    // Turning off Liquid Glass style disables the native glass sub-switch
    await act(async () => {
      rowSwitch('appearance.uiStyle.liquidGlass').click();
    });
    expect(nativeGlass().getAttribute('aria-disabled')).toBe('true');
  });

  it('disables native liquid glass switch on older macOS without NSGlassEffectView', async () => {
    Object.assign(window.electronAPI.env, { platform: 'darwin', nativeLiquidGlass: false });
    await act(async () => {
      root.render(<AppearanceSettings />);
    });
    const nativeGlass = rowSwitch('appearance.uiStyle.nativeLiquidGlass');
    expect(nativeGlass.getAttribute('aria-disabled')).toBe('true');
  });
});
