// @vitest-environment jsdom
import { ZOOM_BANNER_DISMISSED_KEY } from '@shared/zoomBanner';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZoomBanner } from './ZoomBanner';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params
        ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name] ?? ''))
        : key,
  }),
}));

vi.mock('@/lib/keybindings', () => ({
  formatBinding: (binding: string) => binding,
}));

vi.mock('@/lib/motion', () => ({
  heightVariants: {},
  heightVariantsReduced: {},
  usePrefersReducedMotion: () => true,
}));

describe('ZoomBanner', () => {
  let root: Root | null = null;
  let container: HTMLElement;
  let zoomPercentValue: number;
  let resetZoomMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    zoomPercentValue = 91;
    resetZoomMock = vi.fn();
    localStorage.clear();
    window.electronAPI = {
      env: { platform: 'darwin' },
      window: {
        getZoomPercent: () => zoomPercentValue,
        resetZoom: resetZoomMock,
      },
    } as unknown as Window['electronAPI'];
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('awaits async resetZoom IPC before clearing dismissed state and hiding banner', async () => {
    localStorage.setItem(ZOOM_BANNER_DISMISSED_KEY, '125');
    let resolveReset!: () => void;
    resetZoomMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveReset = () => {
            zoomPercentValue = 100;
            resolve();
          };
        })
    );

    await act(async () => {
      root!.render(<ZoomBanner />);
    });

    const restoreButton = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Restore 100%')
    );
    expect(restoreButton).toBeTruthy();

    await act(async () => {
      restoreButton!.click();
    });
    expect(resetZoomMock).toHaveBeenCalledTimes(1);
    // IPC 尚未完成：不提前清掉关闭记忆，横幅仍可见
    expect(localStorage.getItem(ZOOM_BANNER_DISMISSED_KEY)).toBe('125');
    expect(container.textContent).toContain('91%');

    await act(async () => {
      resolveReset();
      await Promise.resolve();
    });

    expect(localStorage.getItem(ZOOM_BANNER_DISMISSED_KEY)).toBeNull();
    expect(container.textContent).not.toContain('91%');
  });

  it('keeps banner and dismissed state untouched if resetZoom rejects', async () => {
    localStorage.setItem(ZOOM_BANNER_DISMISSED_KEY, '125');
    resetZoomMock.mockRejectedValueOnce(new Error('ipc failed'));

    await act(async () => {
      root!.render(<ZoomBanner />);
    });

    const restoreButton = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Restore 100%')
    );
    expect(restoreButton).toBeTruthy();

    await act(async () => {
      restoreButton!.click();
      await Promise.resolve();
    });

    expect(resetZoomMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(ZOOM_BANNER_DISMISSED_KEY)).toBe('125');
    expect(container.textContent).toContain('91%');
  });
});
