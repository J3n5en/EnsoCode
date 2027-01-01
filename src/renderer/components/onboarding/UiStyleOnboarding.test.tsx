// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const envMock = vi.hoisted(() => {
  const env = { platform: 'darwin', nativeLiquidGlass: true };
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  Object.defineProperty(window, 'electronAPI', {
    writable: true,
    value: {
      env,
      settings: {
        read: vi.fn().mockResolvedValue(null),
        readKey: vi.fn().mockResolvedValue(null),
        write: vi.fn().mockResolvedValue(true),
        writeKey: vi.fn().mockResolvedValue(true),
        onChanged: vi.fn(() => () => {}),
      },
      sourceAuthority: {
        onChanged: vi.fn(() => () => {}),
        read: vi.fn().mockResolvedValue({ projects: [] }),
      },
    },
  });
  return env;
});

import { useSettingsStore } from '@/stores/settings';
import { UiStyleOnboarding } from './UiStyleOnboarding';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('UiStyleOnboarding', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  const mount = () => {
    act(() => {
      root = createRoot(container);
      root.render(<UiStyleOnboarding />);
    });
  };

  const unmount = () => {
    if (!root) return;
    act(() => {
      root?.unmount();
    });
    root = null;
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    envMock.platform = 'darwin';
    envMock.nativeLiquidGlass = true;
    useSettingsStore.setState({
      language: 'zh',
      uiStyle: 'liquid-glass',
      nativeLiquidGlass: true,
      uiStyleOnboarded: false,
    });
  });

  afterEach(() => {
    unmount();
    container.remove();
    vi.restoreAllMocks();
  });

  it('点击风格卡片实时切换 uiStyle，点确认后标记 uiStyleOnboarded', () => {
    mount();

    const sumiCard = container.querySelector<HTMLButtonElement>('[data-style-option="enso-sumi"]');
    expect(sumiCard).not.toBeNull();
    act(() => {
      sumiCard?.click();
    });
    expect(useSettingsStore.getState().uiStyle).toBe('enso-sumi');
    expect(useSettingsStore.getState().uiStyleOnboarded).toBe(false);

    const confirmBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '使用圆相·墨'
    );
    expect(confirmBtn).toBeDefined();
    act(() => {
      confirmBtn?.click();
    });
    expect(useSettingsStore.getState().uiStyle).toBe('enso-sumi');
    expect(useSettingsStore.getState().uiStyleOnboarded).toBe(true);
  });

  it('按 Esc 或点关闭按钮会恢复打开前的风格与原生液态玻璃开关并标记已引导', () => {
    mount();

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-style-option="enso-sumi"]')?.click();
    });
    expect(useSettingsStore.getState().uiStyle).toBe('enso-sumi');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(useSettingsStore.getState().uiStyle).toBe('liquid-glass');
    expect(useSettingsStore.getState().nativeLiquidGlass).toBe(true);
    expect(useSettingsStore.getState().uiStyleOnboarded).toBe(true);

    // 再次验证关闭按钮同样恢复
    unmount();
    useSettingsStore.setState({ uiStyle: 'default', uiStyleOnboarded: false });
    mount();
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-style-option="liquid-glass"]')?.click();
    });
    expect(useSettingsStore.getState().uiStyle).toBe('liquid-glass');
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click();
    });
    expect(useSettingsStore.getState().uiStyle).toBe('default');
    expect(useSettingsStore.getState().uiStyleOnboarded).toBe(true);
  });

  it('支持方向键切换风格与 Enter 确认，且按住看全屏在松手后恢复', () => {
    mount();
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(useSettingsStore.getState().uiStyle).toBe('enso-sumi');

    const peekBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('按住看全屏')
    );
    expect(peekBtn).toBeDefined();
    act(() => {
      peekBtn?.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(dialog?.className).toContain('bg-transparent');
    act(() => {
      window.dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    expect(dialog?.className).not.toContain('bg-transparent');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(useSettingsStore.getState().uiStyle).toBe('enso-sumi');
    expect(useSettingsStore.getState().uiStyleOnboarded).toBe(true);
  });

  it('仅在 macOS 26+ 且选中液态玻璃时显示原生液态玻璃开关', () => {
    mount();
    expect(container.querySelector('[role="switch"][aria-label="原生液态玻璃"]')).not.toBeNull();

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-style-option="default"]')?.click();
    });
    expect(container.querySelector('[role="switch"][aria-label="原生液态玻璃"]')).toBeNull();

    unmount();
    envMock.platform = 'win32';
    envMock.nativeLiquidGlass = false;
    useSettingsStore.setState({ uiStyle: 'liquid-glass' });
    mount();
    expect(container.querySelector('[role="switch"][aria-label="原生液态玻璃"]')).toBeNull();
  });
});
