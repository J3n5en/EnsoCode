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
    focus = vi.fn();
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
    isPackaged: false,
    getActiveAppIconPng: vi.fn((): Buffer | null => null),
    createFromBuffer: vi.fn((): { isEmpty: () => boolean } => ({ isEmpty: () => false })),
    MockBaseWindow,
    MockBrowserWindow,
    MockView,
  };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp',
    get isPackaged() {
      return mocks.isPackaged;
    },
    getAppPath: () => '/tmp',
    getName: () => 'EnsoCode',
  },
  BaseWindow: mocks.MockBaseWindow,
  BrowserWindow: mocks.MockBrowserWindow,
  Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
  nativeImage: { createFromBuffer: mocks.createFromBuffer },
  nativeTheme: mocks.theme,
  screen: {
    getAllDisplays: () => [],
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
    on: () => {},
    removeListener: () => {},
  },
  WebContentsView: mocks.MockView,
}));

vi.mock('../services/appIcon', () => ({
  getActiveAppIconPng: () => mocks.getActiveAppIconPng(),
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
    mocks.isPackaged = false;
    mocks.getActiveAppIconPng.mockClear();
    mocks.createFromBuffer.mockClear();
    mocks.getActiveAppIconPng.mockReturnValue(null);
    mocks.createFromBuffer.mockReturnValue({ isEmpty: () => false });
  });

  it('uses sandboxed preload-free BrowserWindow on macOS and native BaseWindow on Linux/Windows for pinWorkbenchView', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    const created: unknown[] = [];
    const unsubscribe = onAppWindowCreated((win) => created.push(win));
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      const macWin = createAppWindow({
        entry: 'index',
        width: 1200,
        height: 800,
        pinWorkbenchView: true,
      });

      expect(mocks.browserWindows).toHaveLength(1);
      expect(mocks.baseWindows).toHaveLength(0);
      expect(
        (mocks.browserWindows[0]?.options.webPreferences as { preload?: string; sandbox?: boolean })
          ?.preload
      ).toBeUndefined();
      expect(
        (mocks.browserWindows[0]?.options.webPreferences as { sandbox?: boolean })?.sandbox
      ).toBe(true);
      expect(created).toEqual([macWin]);

      const view = getWorkbenchView(macWin);
      expect(view).toBeDefined();
      expect(view?.setBackgroundColor).toHaveBeenCalledWith('#ffffff');
      expect(getWindowWebContents(macWin)).toBe(view?.webContents);
      expect(windowFromWebContents(view!.webContents)).toBe(macWin);

      // 动态切换透明与恢复不透明（含去重）
      setWorkbenchTransparent(macWin, true);
      setWorkbenchTransparent(macWin, true);
      expect(view?.setBackgroundColor).toHaveBeenCalledTimes(2);
      expect(view?.setBackgroundColor).toHaveBeenLastCalledWith('#00000000');

      // 透明期间更新主题底色不会覆盖透明，关闭挖孔后恢复到新底色
      setWindowSurfaceColor(macWin, '#18181b');
      expect(view?.setBackgroundColor).toHaveBeenCalledTimes(2);

      setWorkbenchTransparent(macWin, false);
      expect(view?.setBackgroundColor).toHaveBeenCalledTimes(3);
      expect(view?.setBackgroundColor).toHaveBeenLastCalledWith('#18181b');

      // 非 macOS 继续用原生 BaseWindow 消除外层空渲染进程
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      const linuxWin = createAppWindow({
        entry: 'index',
        width: 1200,
        height: 800,
        pinWorkbenchView: true,
      });
      expect(mocks.baseWindows).toHaveLength(1);
      expect(created).toEqual([macWin, linuxWin]);
    } finally {
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
      unsubscribe();
    }
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'ENSO_VERIFY_SHOW=1 时 %s 主窗口以 show:false 创建，建好后再 show，不聚焦',
    (platform) => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      process.env.ENSO_VERIFY = '1';
      process.env.ENSO_VERIFY_SHOW = '1';
      try {
        const win = createAppWindow({
          entry: 'index',
          width: 1200,
          height: 800,
          pinWorkbenchView: true,
        });
        // macOS 用 BrowserWindow 外壳，Linux/Windows 用 BaseWindow。断言落在实际创建的那扇上。
        const constructed = platform === 'darwin' ? mocks.browserWindows : mocks.baseWindows;
        expect(constructed).toHaveLength(1);
        const created = constructed[0];
        expect(created).toBe(win);
        expect(created.options.show).toBe(false);
        expect(win.show).toHaveBeenCalledTimes(1);
        expect(win.focus).not.toHaveBeenCalled();
      } finally {
        delete process.env.ENSO_VERIFY;
        delete process.env.ENSO_VERIFY_SHOW;
        if (original) Object.defineProperty(process, 'platform', original);
      }
    }
  );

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

  it('用户选过图标时新窗口用它，即使解析不到默认图标文件', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const custom = { isEmpty: () => false };
    mocks.createFromBuffer.mockReturnValue(custom);
    mocks.getActiveAppIconPng.mockReturnValue(Buffer.from('custom-icon-png'));
    try {
      createAppWindow({ entry: 'index', width: 1200, height: 800 });

      expect(mocks.getActiveAppIconPng).toHaveBeenCalled();
      expect(mocks.browserWindows[0]?.setIcon).toHaveBeenCalledWith(custom);
    } finally {
      if (original) Object.defineProperty(process, 'platform', original);
    }
  });

  it('打包版 Windows 不给窗口设自定义图标，沿用 exe 内嵌图标', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    mocks.isPackaged = true;
    mocks.getActiveAppIconPng.mockReturnValue(Buffer.from('custom-icon-png'));
    try {
      createAppWindow({ entry: 'index', width: 1200, height: 800 });

      expect(mocks.createFromBuffer).not.toHaveBeenCalled();
      expect(mocks.browserWindows[0]?.setIcon).not.toHaveBeenCalled();
    } finally {
      if (original) Object.defineProperty(process, 'platform', original);
    }
  });
});
