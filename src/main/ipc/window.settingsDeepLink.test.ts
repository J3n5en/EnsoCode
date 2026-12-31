import { IPC_CHANNELS } from '@shared/types/ipc';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseLocalCall } from '../services/nodeRemote/boundary';
import { isRemoteChannelAllowed } from '../services/remoteRenderer/channels';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  request: null as unknown,
  openSettingsInMainWindow: vi.fn(),
  windowFromWebContents: vi.fn(),
  setWindowSurfaceColor: vi.fn(),
  setWorkbenchTransparent: vi.fn(),
  getWindowWebContents: vi.fn(),
  getMainWindow: vi.fn(),
  setGlassWindowFrame: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn() },
  dialog: {},
  Menu: {},
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(channel, fn),
  },
}));
vi.mock('../windows/mainSettings', () => ({
  openSettingsInMainWindow: mocks.openSettingsInMainWindow,
  takeSettingsOpenRequest: () => mocks.request,
}));
vi.mock('../windows/createAppWindow', () => ({
  getWindowWebContents: mocks.getWindowWebContents,
  sendToWindow: vi.fn(),
  setWindowSurfaceColor: mocks.setWindowSurfaceColor,
  setWorkbenchTransparent: mocks.setWorkbenchTransparent,
  windowFromWebContents: mocks.windowFromWebContents,
  TRAFFIC_LIGHT_POSITION: { x: 0, y: 0 },
}));
vi.mock('../windows/MainWindow', () => ({
  focusMainWindow: vi.fn(),
  getMainWindow: mocks.getMainWindow,
}));
vi.mock('../windows/win32GlassFrame', () => ({ setGlassWindowFrame: mocks.setGlassWindowFrame }));
vi.mock('../windows/dragRegionRefresh', () => ({ shouldRefreshDragRegions: vi.fn() }));
vi.mock('../desktop/shellCommand', () => ({
  readShellIntegrationStatusSync: vi.fn(),
  shellIntegrationAction: vi.fn(),
}));
vi.mock('../services/appMenu', () => ({ installAppMenu: vi.fn() }));
vi.mock('../services/nodeRemote', () => ({ sendToNodeViews: vi.fn() }));
vi.mock('./settings', () => ({ readLocale: () => 'zh' }));

const { openPluginInstallFromProtocol, registerWindowHandlers } = await import('./window');
registerWindowHandlers();

beforeEach(() => mocks.openSettingsInMainWindow.mockClear());

describe('设置只在主窗口里打开', () => {
  it('enso://install-plugin 在主窗口打开插件页并带上安装地址', () => {
    openPluginInstallFromProtocol('https://example.com/p.zip');
    expect(mocks.openSettingsInMainWindow).toHaveBeenCalledWith({
      category: 'plugins',
      rowId: 'plugins.installUrl',
      pluginInstallUrl: 'https://example.com/p.zip',
    });
  });

  it('主窗口渲染层挂载或收到推送时拉取同一份打开请求', () => {
    mocks.request = { link: { category: 'logs', rowId: 'logs.root' } };
    expect(mocks.handlers.get(IPC_CHANNELS.SETTINGS_DEEP_LINK_CONSUME)?.()).toEqual(mocks.request);
  });

  it('没有任何开独立设置窗口的通道', () => {
    expect(Object.values(IPC_CHANNELS)).not.toContain('window:open-settings');
    expect(Object.values(IPC_CHANNELS)).not.toContain('nodes:open-settings');
    expect([...mocks.handlers.keys()].filter((channel) => /open-settings/.test(channel))).toEqual(
      []
    );
  });

  it('WINDOW_SET_WORKBENCH_TRANSPARENT 只允许窗口主渲染器切换布尔值', () => {
    const win = { isDestroyed: () => false };
    const sender = { id: 42 };
    mocks.windowFromWebContents.mockReturnValue(win);
    mocks.getWindowWebContents.mockReturnValue({ id: 42 });
    mocks.setWorkbenchTransparent.mockClear();

    const handler = mocks.handlers.get(IPC_CHANNELS.WINDOW_SET_WORKBENCH_TRANSPARENT);
    handler?.({ sender }, 'yes');
    expect(mocks.setWorkbenchTransparent).not.toHaveBeenCalled();

    handler?.({ sender }, true);
    expect(mocks.setWorkbenchTransparent).toHaveBeenCalledWith(win, true);

    // 非窗口主渲染器不能切换
    mocks.setWorkbenchTransparent.mockClear();
    handler?.({ sender: { id: 99 } }, false);
    expect(mocks.setWorkbenchTransparent).not.toHaveBeenCalled();
  });

  it('WINDOW_RESET_ZOOM 仅允许窗口主渲染器的 mainFrame 通过 webContents.setZoomLevel(0) 持久化重置缩放', () => {
    expect(IPC_CHANNELS.WINDOW_RESET_ZOOM).toBe('window:reset-zoom');
    expect(isRemoteChannelAllowed(IPC_CHANNELS.WINDOW_RESET_ZOOM, true)).toBe(false);
    expect(isRemoteChannelAllowed(IPC_CHANNELS.WINDOW_RESET_ZOOM, false)).toBe(false);
    expect(parseLocalCall(IPC_CHANNELS.WINDOW_RESET_ZOOM, '[]')).toBeNull();

    const handler = mocks.handlers.get(IPC_CHANNELS.WINDOW_RESET_ZOOM);
    expect(handler).toBeTypeOf('function');

    const win = { isDestroyed: () => false };
    const mainFrame = { frameTreeNodeId: 1 };
    const subFrame = { frameTreeNodeId: 2 };
    const setZoomLevel = vi.fn();
    const sender = { id: 42, isDestroyed: () => false, mainFrame, setZoomLevel };
    mocks.windowFromWebContents.mockReturnValue(win);
    mocks.getWindowWebContents.mockReturnValue({ id: 42 });

    // 子 frame / iframe 或已失效的 senderFrame 不可重置
    handler?.({ sender, senderFrame: subFrame });
    expect(setZoomLevel).not.toHaveBeenCalled();

    handler?.({ sender, senderFrame: null });
    expect(setZoomLevel).not.toHaveBeenCalled();

    // 主渲染器的 mainFrame 放行并置 0
    handler?.({ sender, senderFrame: mainFrame });
    expect(setZoomLevel).toHaveBeenCalledTimes(1);
    expect(setZoomLevel).toHaveBeenCalledWith(0);

    // 非窗口主渲染器不可重置
    setZoomLevel.mockClear();
    handler?.({
      sender: { id: 99, isDestroyed: () => false, mainFrame, setZoomLevel },
      senderFrame: mainFrame,
    });
    expect(setZoomLevel).not.toHaveBeenCalled();

    // 已销毁 sender 不可重置
    setZoomLevel.mockClear();
    handler?.({
      sender: { id: 42, isDestroyed: () => true, mainFrame, setZoomLevel },
      senderFrame: mainFrame,
    });
    expect(setZoomLevel).not.toHaveBeenCalled();

    // 无宿主窗口不可重置
    setZoomLevel.mockClear();
    mocks.windowFromWebContents.mockReturnValue(null);
    handler?.({ sender, senderFrame: mainFrame });
    expect(setZoomLevel).not.toHaveBeenCalled();
  });

  it('液态玻璃仅允许 Windows 主窗口工作台启用，独立窗口与内嵌网页不能改外框', () => {
    const win = { isDestroyed: () => false, setTitleBarOverlay: vi.fn() };
    const sender = { id: 7 };
    const appearance = { color: '#00000000', symbolColor: '#ffffff', liquidGlass: true };
    const handler = mocks.handlers.get(IPC_CHANNELS.WINDOW_SET_TITLE_BAR_APPEARANCE);
    const previous = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      mocks.windowFromWebContents.mockReturnValue(win);
      mocks.getWindowWebContents.mockReturnValue(sender);
      mocks.getMainWindow.mockReturnValue(null);
      handler?.({ sender }, appearance);
      expect(mocks.setGlassWindowFrame).not.toHaveBeenCalled();
      mocks.getMainWindow.mockReturnValue(win);
      expect(handler?.({ sender: { id: 8 } }, appearance)).toMatchObject({ ok: false });
      expect(mocks.setGlassWindowFrame).not.toHaveBeenCalled();
      mocks.setGlassWindowFrame.mockReturnValueOnce(18);
      expect(handler?.({ sender }, appearance)).toEqual({ ok: true, glassRadius: 18 });
      expect(mocks.setGlassWindowFrame).toHaveBeenCalledWith(win, true);
      handler?.({ sender }, { ...appearance, liquidGlass: false });
      expect(mocks.setGlassWindowFrame).toHaveBeenLastCalledWith(win, false);
    } finally {
      Object.defineProperty(process, 'platform', { value: previous });
    }
  });

  it('applies the renderer surface colour on every platform and keeps the caption overlay on Windows', () => {
    const win = {
      isDestroyed: () => false,
      setTitleBarOverlay: vi.fn(),
    };
    const sender = { id: 7 };
    mocks.windowFromWebContents.mockReturnValue(win);
    mocks.getWindowWebContents.mockReturnValue({ id: 7 });
    mocks.setWindowSurfaceColor.mockClear();
    const handler = mocks.handlers.get(IPC_CHANNELS.WINDOW_SET_TITLE_BAR_APPEARANCE);
    const appearance = { color: '#112233cc', symbolColor: '#ffffff', surface: '#18181b' };
    const previous = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      expect(handler?.({ sender }, appearance)).toEqual({ ok: true });
      expect(mocks.setWindowSurfaceColor).toHaveBeenCalledWith(win, '#18181b');
      expect(win.setTitleBarOverlay).not.toHaveBeenCalled();

      Object.defineProperty(process, 'platform', { value: 'linux' });
      mocks.setWindowSurfaceColor.mockClear();
      expect(handler?.({ sender }, appearance)).toEqual({ ok: true });
      expect(mocks.setWindowSurfaceColor).toHaveBeenCalledWith(win, '#18181b');
      expect(win.setTitleBarOverlay).not.toHaveBeenCalled();

      Object.defineProperty(process, 'platform', { value: 'win32' });
      expect(handler?.({ sender }, appearance)).toEqual({ ok: true });
      expect(win.setTitleBarOverlay).toHaveBeenCalledWith({
        color: '#112233cc',
        symbolColor: '#ffffff',
      });
      expect(mocks.setWindowSurfaceColor).toHaveBeenCalledWith(win, '#18181b');
    } finally {
      Object.defineProperty(process, 'platform', { value: previous });
    }
  });
});
