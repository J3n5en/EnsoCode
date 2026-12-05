import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const createdWindows: MockPreviewWindow[] = [];

  class MockPreviewWindow {
    destroyed = false;
    visible = false;
    bounds = { x: 0, y: 0, width: 320, height: 228 };
    listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    webContents = {
      isLoading: () => false,
      executeJavaScript: vi.fn(async () => undefined),
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
    };
    setAlwaysOnTop = vi.fn();
    setContentProtection = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    setBounds = vi.fn((next: { x: number; y: number; width: number; height: number }) => {
      this.bounds = next;
    });
    getBounds = () => this.bounds;
    loadFile = vi.fn();
    showInactive = vi.fn(() => {
      this.visible = true;
    });
    hide = vi.fn(() => {
      this.visible = false;
    });
    destroy = vi.fn(() => {
      this.destroyed = true;
      this.visible = false;
    });
    isDestroyed = () => this.destroyed;
    isVisible = () => this.visible;
    on = (event: string, listener: (...args: unknown[]) => void) => {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    };
    constructor(_options?: unknown) {
      createdWindows.push(this);
    }
  }

  return { createdWindows, MockPreviewWindow };
});

vi.mock('node:fs', () => ({
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
}));
vi.mock('electron', () => ({
  app: {
    isReady: () => true,
    getLocale: () => 'en-US',
    getPath: () => '/tmp/enso-test',
  },
  BrowserWindow: mocks.MockPreviewWindow,
  nativeImage: {
    createThumbnailFromPath: vi.fn(async () => ({ toDataURL: () => 'data:image/png;base64,AA' })),
  },
  screen: {
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
  },
  session: {
    fromPartition: () => ({
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
    }),
  },
}));
vi.mock('../appQuitWatchdog', () => ({ isAppQuitting: () => false }));
vi.mock('./floatingWindow', () => ({ showOnAllSpaces: vi.fn() }));

import { createAppPreview } from './appPreview';

describe('appPreview auto-destroy after hide', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    mocks.createdWindows.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  });

  it('destroys hidden preview BrowserWindow 25s after hide and cancels timer on re-show', async () => {
    const preview = createAppPreview({ enabled: () => true });
    const target = {
      owner: 'run-1',
      windowId: '12345',
      pid: 42,
      app: 'Safari',
      path: '/Applications/Safari.app',
      size: async () => ({ width: 800, height: 600 }),
    };
    try {
      await preview.activity(target);
      expect(mocks.createdWindows).toHaveLength(1);
      const firstWin = mocks.createdWindows[0];

      // runEnd 后 10s hideDelayMs 隐藏
      preview.runEnd(target.owner);
      vi.advanceTimersByTime(10_000);
      expect(firstWin.hide).toHaveBeenCalledTimes(1);
      expect(firstWin.destroy).not.toHaveBeenCalled();

      // 未满 25s 再次活跃 -> 取消销毁并复用原窗口
      vi.advanceTimersByTime(20_000);
      await preview.activity(target);
      preview.runEnd(target.owner);
      vi.advanceTimersByTime(10_000);
      expect(firstWin.hide).toHaveBeenCalledTimes(2);
      expect(firstWin.destroy).not.toHaveBeenCalled();

      // 完整空闲 25s 后销毁
      vi.advanceTimersByTime(25_000);
      expect(firstWin.destroy).toHaveBeenCalledTimes(1);

      // 销毁后再次活跃会重建新窗口
      await preview.activity(target);
      expect(mocks.createdWindows).toHaveLength(2);
    } finally {
      preview.dispose();
    }
  });
});
