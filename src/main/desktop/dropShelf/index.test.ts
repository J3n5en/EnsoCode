import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const createdWindows: MockShelfWindow[] = [];
  const probe = {
    count: 0,
    mouseDownValue: false,
    hasFilesValue: true,
    paths: ['/tmp/example.txt'] as string[] | null,
    changeCount: () => probe.count,
    mouseDown: () => probe.mouseDownValue,
    hasFiles: () => probe.hasFilesValue,
    filePaths: () => probe.paths,
  };

  class MockShelfWindow {
    destroyed = false;
    visible = false;
    listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    webContents = {
      id: 10,
      isLoading: () => false,
      send: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
      setWindowOpenHandler: vi.fn(),
    };
    setAlwaysOnTop = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    setBounds = vi.fn();
    getBounds = vi.fn(() => ({ x: 0, y: 0, width: 300, height: 100 }));
    loadURL = vi.fn();
    showInactive = vi.fn(() => {
      this.visible = true;
    });
    hide = vi.fn(() => {
      this.visible = false;
    });
    destroy = vi.fn(() => {
      this.destroyed = true;
      this.visible = false;
      for (const listener of this.listeners.get('closed') ?? []) listener();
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

  return { createdWindows, probe, MockShelfWindow };
});

vi.mock('electron', () => ({
  app: { focus: vi.fn() },
  BaseWindow: { getFocusedWindow: () => null },
  BrowserWindow: mocks.MockShelfWindow,
  screen: {
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
  },
  systemPreferences: { getAccentColor: () => '007affff' },
}));
vi.mock('@platform', () => ({
  ipcMain: { on: vi.fn(), handle: vi.fn() },
}));
vi.mock('node:fs/promises', () => ({
  stat: vi.fn(async () => ({ isDirectory: () => false })),
}));
vi.mock('../../ipc/settings', () => ({ readLocale: () => 'en' }));
vi.mock('../../services/appServerMode', () => ({
  isServerMode: () => false,
  leaveServerMode: vi.fn(),
}));
vi.mock('../../services/renderers', () => ({ localMainContents: () => null }));
vi.mock('../../windows/createAppWindow', () => ({ sendToWindow: vi.fn() }));
vi.mock('../../windows/MainWindow', () => ({
  focusMainWindow: vi.fn(),
  getMainWindow: () => null,
}));
vi.mock('./macDragProbe', () => ({
  loadDragProbe: vi.fn(async () => mocks.probe),
}));

import { syncDropShelf } from './index';

describe('dropShelf lazy-create and idle auto-destroy', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    mocks.createdWindows.length = 0;
    mocks.probe.count = 0;
    mocks.probe.mouseDownValue = false;
    mocks.probe.hasFilesValue = true;
    mocks.probe.paths = ['/tmp/example.txt'];
  });

  afterEach(() => {
    syncDropShelf(false);
    vi.useRealTimers();
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  });

  it('does not create BrowserWindow on startup; creates on first drag and destroys 20s after hide', async () => {
    syncDropShelf(true);
    await vi.advanceTimersByTimeAsync(0);
    // 启动时只注册轮询，不提前创建隐藏窗口
    expect(mocks.createdWindows).toHaveLength(0);

    // 首次拖拽触发 present() 才懒创建浮窗
    mocks.probe.count = 1;
    mocks.probe.mouseDownValue = true;
    await vi.advanceTimersByTimeAsync(90);
    expect(mocks.createdWindows).toHaveLength(1);
    const win = mocks.createdWindows[0];
    expect(win.showInactive).toHaveBeenCalledTimes(1);

    // 松手结束拖拽 -> 400ms grace + 170ms leave -> hide()
    mocks.probe.mouseDownValue = false;
    await vi.advanceTimersByTimeAsync(90 + 400 + 170);
    expect(win.hide).toHaveBeenCalledTimes(1);
    expect(win.destroy).not.toHaveBeenCalled();

    // 隐藏后空闲 20s 自动销毁窗口
    await vi.advanceTimersByTimeAsync(19_999);
    expect(win.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(win.destroy).toHaveBeenCalledTimes(1);
  });
});
