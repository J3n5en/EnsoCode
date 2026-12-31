// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UiStyleHost } from './UiStyleHost';

const state = {
  uiStyle: 'liquid-glass',
  backgroundImageEnabled: true,
  themeBackground: false,
  backgroundSourceType: 'file',
  backgroundImagePath: 'D:/wallpaper.png',
  browserHoles: {} as Record<string, { x: number; y: number; width: number; height: number }>,
};
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (s: typeof state) => unknown) => select(state),
}));
vi.mock('@/stores/sidePanel', () => ({
  useSidePanelStore: (select: (s: typeof state) => unknown) => select(state),
}));
vi.mock('@/hooks/useBackgroundImage', () => ({
  useEffectiveBackground: () =>
    state.backgroundImageEnabled || state.themeBackground
      ? {
          source: state.backgroundImageEnabled ? 'user' : 'theme',
          opacity: 0.18,
          blur: 0,
          brightness: 1,
          saturation: 1,
          mask: 0,
          size: 'cover',
        }
      : null,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  state.browserHoles = {};
  state.backgroundImageEnabled = true;
  state.themeBackground = false;
  state.uiStyle = 'liquid-glass';
});

describe('液态玻璃底图', () => {
  it('壁纸与暮色互斥，共用浏览器挖孔，切换风格不重新加载壁纸', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'Image',
      class {
        onload?: () => void;
        set src(_url: string) {
          this.onload?.();
        }
      }
    );
    const host = document.createElement('div');
    const root = createRoot(host);
    const render = () => act(async () => root.render(<UiStyleHost />));
    const glass = () => host.querySelector('[data-ui-slot="liquid-glass-backdrop"]');
    const media = () => host.querySelector<HTMLElement>('[data-slot="background-media"]');
    try {
      await render();
      const shell = host.querySelector<HTMLElement>('[data-slot="background-layer"]');
      const wallpaper = media();
      expect(wallpaper).not.toBeNull();
      expect(glass()).toBeNull();
      expect(shell?.firstElementChild).toBe(wallpaper);
      expect(wallpaper?.style.opacity).toBe('0.18');
      expect(wallpaper?.querySelector('div')?.style.filter).toBe('');

      state.browserHoles = { tab: { x: 100, y: 60, width: 500, height: 600 } };
      await render();
      expect(shell?.style.clipPath).toContain('polygon(evenodd');
      expect(glass()).toBeNull();
      expect(media()?.parentElement).toBe(shell);
      state.uiStyle = 'default';
      await render();
      expect(glass()).toBeNull();
      expect(media()).toBe(wallpaper);
      state.uiStyle = 'liquid-glass';
      state.backgroundImageEnabled = false;
      await render();
      expect(media()).toBeNull();
      expect(glass()?.parentElement).toBe(shell);
      expect(glass()?.getAttribute('aria-hidden')).toBe('true');
      expect(glass()?.classList.contains('pointer-events-none')).toBe(true);
      expect(shell?.style.clipPath).toContain('polygon(evenodd');

      state.backgroundImageEnabled = true;
      await render();
      expect(glass()).toBeNull();
      expect(media()?.parentElement).toBe(shell);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('主题自带壁纸时也不叠加暮色，移除壁纸后恢复渐变', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    state.backgroundImageEnabled = false;
    state.themeBackground = true;
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      await act(async () => root.render(<UiStyleHost />));
      expect(host.querySelector('[data-slot="background-media"]')).not.toBeNull();
      expect(host.querySelector('[data-ui-slot="liquid-glass-backdrop"]')).toBeNull();
      state.themeBackground = false;
      await act(async () => root.render(<UiStyleHost />));
      expect(host.querySelector('[data-slot="background-media"]')).toBeNull();
      expect(host.querySelector('[data-ui-slot="liquid-glass-backdrop"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
