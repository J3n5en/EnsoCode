import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const createdWindows: MockBannerWindow[] = [];

  class MockBannerWindow {
    destroyed = false;
    setAlwaysOnTop = vi.fn();
    setIgnoreMouseEvents = vi.fn();
    setContentProtection = vi.fn();
    setBounds = vi.fn();
    loadURL = vi.fn();
    showInactive = vi.fn();
    hide = vi.fn();
    destroy = vi.fn(() => {
      this.destroyed = true;
    });
    isDestroyed = () => this.destroyed;
    constructor(_options?: unknown) {
      createdWindows.push(this);
    }
  }

  return { createdWindows, MockBannerWindow };
});

vi.mock('electron', () => ({
  app: {
    getLocale: () => 'en-US',
    getName: () => 'EnsoCode',
  },
  BrowserWindow: mocks.MockBannerWindow,
  globalShortcut: {
    register: vi.fn(() => true),
    unregister: vi.fn(),
  },
  screen: {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
  },
}));
vi.mock('./floatingWindow', () => ({ showOnAllSpaces: vi.fn() }));
vi.mock('./occupancyHid', () => ({ hidSecondsSinceLastEvent: () => null }));

import { createElectronOccupancyDeps } from './occupancyOverlay';

describe('occupancyOverlay auto-destroy and dispose', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.createdWindows.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('destroys hidden banner 25s after hide, cancels on re-show, and supports dispose()', () => {
    const deps = createElectronOccupancyDeps();
    expect(mocks.createdWindows).toHaveLength(0);

    deps.show();
    expect(mocks.createdWindows).toHaveLength(1);
    const first = mocks.createdWindows[0];
    expect(first.showInactive).toHaveBeenCalledTimes(1);

    deps.hide();
    expect(first.hide).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(20_000);
    expect(first.destroy).not.toHaveBeenCalled();

    // 重新显示取消销毁计时器
    deps.show();
    vi.advanceTimersByTime(10_000);
    expect(first.destroy).not.toHaveBeenCalled();

    // 隐藏满 25s 自动销毁
    deps.hide();
    vi.advanceTimersByTime(25_000);
    expect(first.destroy).toHaveBeenCalledTimes(1);

    // 再次显示重建窗口，dispose() 立刻销毁
    deps.show();
    expect(mocks.createdWindows).toHaveLength(2);
    const second = mocks.createdWindows[1];
    deps.dispose();
    expect(second.destroy).toHaveBeenCalledTimes(1);
  });
});
