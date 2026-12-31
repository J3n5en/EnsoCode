// @vitest-environment jsdom
import type { TitleBarAppearance } from '@shared/windowControls';
import { act, createElement, createRef, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useNativeWindowControls } from './useNativeWindowControls';

const setTitleBarAppearance = vi.fn(async ({ liquidGlass }: TitleBarAppearance) => ({
  ok: true,
  glassRadius: liquidGlass ? 18 : undefined,
}));

function Harness({ headerRef }: { headerRef: RefObject<HTMLElement | null> }) {
  useNativeWindowControls(headerRef);
  return createElement('header', { ref: headerRef, 'data-enso': 'title-bar' });
}

let container: HTMLElement;
let root: Root;
let rafQueue: FrameRequestCallback[] = [];

beforeEach(() => {
  rafQueue = [];
  setTitleBarAppearance.mockClear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  Object.assign(window, {
    electronAPI: {
      window: { setTitleBarAppearance },
    },
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    fillStyle: '',
    getImageData: () => ({
      data: new Uint8ClampedArray(
        document.documentElement.dataset.uiStyle === 'enso-sumi'
          ? [247, 244, 236, 255]
          : [18, 18, 28, 173]
      ),
    }),
  } as unknown as CanvasRenderingContext2D);

  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete document.documentElement.dataset.uiStyle;
  vi.restoreAllMocks();
});

describe('useNativeWindowControls', () => {
  it('re-syncs Windows titleBarOverlay appearance when data-ui-style changes', async () => {
    const headerRef = createRef<HTMLElement | null>();
    await act(async () => {
      root.render(createElement(Harness, { headerRef }));
    });
    const flush = async () => {
      await act(async () => {
        const pending = rafQueue.splice(0);
        for (const cb of pending) cb(0);
      });
    };
    await flush();
    expect(setTitleBarAppearance).toHaveBeenCalledTimes(1);

    await act(async () => {
      document.documentElement.dataset.uiStyle = 'liquid-glass';
      await Promise.resolve();
    });
    await flush();
    // 色值未变也必须触发外框切换。
    expect(setTitleBarAppearance).toHaveBeenLastCalledWith(
      expect.objectContaining({ liquidGlass: true })
    );
    expect(document.documentElement.hasAttribute('data-glass-frame')).toBe(true);
    expect(document.documentElement.style.getPropertyValue('--lg-r-window')).toBe('18px');

    await act(async () => {
      document.documentElement.dataset.uiStyle = 'enso-sumi';
      await Promise.resolve();
    });
    await flush();
    expect(setTitleBarAppearance).toHaveBeenCalledTimes(3);
    expect(setTitleBarAppearance).toHaveBeenLastCalledWith(
      expect.objectContaining({ color: '#f7f4ec', symbolColor: '#f7f4ec', liquidGlass: false })
    );
    expect(document.documentElement.hasAttribute('data-glass-frame')).toBe(false);
  });
});
