import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const baseWindows: MockWindow[] = [];
  const browserWindows: MockWindow[] = [];
  const webContentsViews: MockView[] = [];
  const theme = { shouldUseDarkColors: false };

  class MockWebContents {
    id: number;
    destroyed = false;
    listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    send = vi.fn();
    close = vi.fn(() => {
      this.destroyed = true;
    });
    loadURL = vi.fn();
    loadFile = vi.fn();
    setWindowOpenHandler = vi.fn();
    isDestroyed = () => this.destroyed;
    on = (event: string, listener: (...args: unknown[]) => void) => {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    };
    once = (event: string, listener: (...args: unknown[]) => void) => {
      this.on(event, listener);
    };
    constructor(id: number) {
      this.id = id;
    }
  }

  let nextContentsId = 100;

  class MockView {
    webContents = new MockWebContents(nextContentsId++);
    setBackgroundColor = vi.fn();
    setBounds = vi.fn();
    constructor(_options?: unknown) {
      webContentsViews.push(this);
    }
  }

  class MockWindow {
    options: Record<string, unknown>;
    destroyed = false;
    contentView = { addChildView: vi.fn() };
    listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    setIcon = vi.fn();
    setAppDetails = vi.fn();
    setBackgroundColor = vi.fn();
    maximize = vi.fn();
    show = vi.fn();
    isDestroyed = () => this.destroyed;
    isMinimized = () => false;
    isMaximized = () => false;
    isVisible = () => true;
    getBounds = () => ({ x: 0, y: 0, width: 1200, height: 800 });
    getContentBounds = () => ({ width: 1200, height: 800 });
    on = (event: string, listener: (...args: unknown[]) => void) => {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    };
    once = (event: string, listener: (...args: unknown[]) => void) => {
      this.on(event, listener);
    };
    constructor(options: Record<string, unknown>) {
      this.options = options;
    }
  }

  class MockBaseWindow extends MockWindow {
    static getAllWindows = () => [...baseWindows, ...browserWindows];
    static getFocusedWindow = () => null;
    constructor(options: Record<string, unknown>) {
      super(options);
      baseWindows.push(this);
    }
  }

  class MockBrowserWindow extends MockWindow {
    webContents = new MockWebContents(nextContentsId++);
    static getAllWindows = () => [...browserWindows];
    static fromWebContents = () => null;
    constructor(options: Record<string, unknown>) {
      super(options);
      browserWindows.push(this);
    }
  }

  return {
    baseWindows,
    browserWindows,
    webContentsViews,
    theme,
    MockBaseWindow,
    MockBrowserWindow,
    MockView,
  };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp',
    isPackaged: false,
    getAppPath: () => '/tmp',
    getName: () => 'EnsoCode',
  },
  BaseWindow: mocks.MockBaseWindow,
  BrowserWindow: mocks.MockBrowserWindow,
  Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
  nativeTheme: mocks.theme,
  screen: {
    getAllDisplays: () => [],
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
    on: () => {},
    removeListener: () => {},
  },
  WebContentsView: mocks.MockView,
}));

import {
  createAppWindow,
  getWindowWebContents,
  getWorkbenchView,
  onAppWindowCreated,
  outerWindowWebPreferences,
  setWindowSurfaceColor,
  setWorkbenchTransparent,
  windowFromWebContents,
} from './createAppWindow';

describe('outerWindowWebPreferences', () => {
  it('omits preload and enables sandbox for pinned workbench outer shell', () => {
    const prefs = outerWindowWebPreferences(true);
    expect(prefs.preload).toBeUndefined();
    expect(prefs.sandbox).toBe(true);
    expect(prefs.contextIsolation).toBe(true);
    expect(prefs.nodeIntegration).toBe(false);
  });

  it('attaches preload for regular non-pinned windows', () => {
    const prefs = outerWindowWebPreferences(false);
    expect(typeof prefs.preload).toBe('string');
    expect(prefs.preload).toContain('preload/index.mjs');
    expect(prefs.contextIsolation).toBe(true);
    expect(prefs.nodeIntegration).toBe(false);
  });
});

describe('createAppWindow BaseWindow & dynamic transparency', () => {
  // Electron 运行时恒有 resourcesPath；Node 下没有，Linux/Windows 解析窗口图标时要用
  const resourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  beforeAll(() => {
    Object.defineProperty(process, 'resourcesPath', {
      value: '/tmp/enso-resources',
      configurable: true,
    });
  });
  afterAll(() => {
    if (resourcesPath) Object.defineProperty(process, 'resourcesPath', resourcesPath);
    else Reflect.deleteProperty(process, 'resourcesPath');
  });

  beforeEach(() => {
    mocks.baseWindows.length = 0;
    mocks.browserWindows.length = 0;
    mocks.webContentsViews.length = 0;
    mocks.theme.shouldUseDarkColors = false;
  });

  it('creates a native BaseWindow (no outer BrowserWindow) for pinWorkbenchView with opaque workbench', () => {
    const created: unknown[] = [];
    const unsubscribe = onAppWindowCreated((win) => created.push(win));
    try {
      const win = createAppWindow({
        entry: 'index',
        width: 1200,
        height: 800,
        pinWorkbenchView: true,
      });

      expect(mocks.baseWindows).toHaveLength(1);
      expect(mocks.browserWindows).toHaveLength(0);
      expect(created).toEqual([win]);

      const view = getWorkbenchView(win);
      expect(view).toBeDefined();
      expect(view?.setBackgroundColor).toHaveBeenCalledWith('#ffffff');
      expect(getWindowWebContents(win)).toBe(view?.webContents);
      expect(windowFromWebContents(view!.webContents)).toBe(win);

      // 动态切换透明与恢复不透明（含去重）
      setWorkbenchTransparent(win, true);
      setWorkbenchTransparent(win, true);
      expect(view?.setBackgroundColor).toHaveBeenCalledTimes(2);
      expect(view?.setBackgroundColor).toHaveBeenLastCalledWith('#00000000');

      // 透明期间更新主题底色不会覆盖透明，关闭挖孔后恢复到新底色
      setWindowSurfaceColor(win, '#18181b');
      expect(view?.setBackgroundColor).toHaveBeenCalledTimes(2);

      setWorkbenchTransparent(win, false);
      expect(view?.setBackgroundColor).toHaveBeenCalledTimes(3);
      expect(view?.setBackgroundColor).toHaveBeenLastCalledWith('#18181b');
    } finally {
      unsubscribe();
    }
  });

  it('keeps non-pinned secondary windows as BrowserWindow and registers windowFromWebContents', () => {
    const win = createAppWindow({
      entry: 'pdf',
      width: 900,
      height: 700,
    });

    expect(mocks.browserWindows).toHaveLength(1);
    expect(mocks.baseWindows).toHaveLength(0);
    expect(windowFromWebContents(win.webContents)).toBe(win);
  });

  it.each(['linux', 'win32'] as const)('%s 上解析窗口图标后照常建主窗口与副窗口', (platform) => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    try {
      const main = createAppWindow({
        entry: 'index',
        width: 1200,
        height: 800,
        pinWorkbenchView: true,
      });
      const secondary = createAppWindow({ entry: 'pdf', width: 900, height: 700 });
      expect(mocks.baseWindows).toEqual([main]);
      expect(mocks.browserWindows).toEqual([secondary]);
    } finally {
      if (original) Object.defineProperty(process, 'platform', original);
    }
  });
});
