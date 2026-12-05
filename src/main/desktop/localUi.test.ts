import { describe, expect, it, vi } from 'vitest';

/**
 * 主窗口已迁移为 BaseWindow（无 win.webContents），UI 跑在独立的 WebContentsView 里。
 * 核心层经 LocalUi 广播与窗口关闭监听必须正确解析 pinned UI webContents。
 */
const mocks = vi.hoisted(() => {
  const shell = { id: 1, isDestroyed: () => false, send: vi.fn() };
  const ui = { id: 2, isDestroyed: () => false, send: vi.fn() };
  const baseWin = { isDestroyed: () => false, isFocused: () => false };
  const appListeners = new Map<string, (...args: unknown[]) => void>();
  const createdListeners = new Set<(win: unknown) => void>();
  return { shell, ui, baseWin, appListeners, createdListeners };
});

vi.mock('electron', () => ({
  app: {
    on: (event: string, listener: (...args: unknown[]) => void) =>
      mocks.appListeners.set(event, listener),
    isPackaged: false,
  },
  BaseWindow: { getAllWindows: () => [mocks.baseWin] },
  BrowserWindow: { getAllWindows: () => [] },
  powerMonitor: { getSystemIdleTime: () => 0 },
  session: { fromPartition: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}));
vi.mock('../windows/createAppWindow', () => ({
  getWindowWebContents: () => mocks.ui,
  getWorkbenchView: () => ({ webContents: mocks.ui }),
  onAppWindowCreated: (listener: (win: unknown) => void) => {
    mocks.createdListeners.add(listener);
    return () => mocks.createdListeners.delete(listener);
  },
}));
vi.mock('../windows/MainWindow', () => ({
  getMainWindow: () => mocks.baseWin,
  focusMainWindow: vi.fn(),
}));
vi.mock('../services/appServerMode', () => ({ isServerMode: () => false }));

describe('desktop LocalUi', () => {
  it('resolves BaseWindow to its UI webContents without accessing win.webContents', async () => {
    const { installDesktopLocalUi } = await import('./localUi');
    const { broadcastToRenderers, isMainRenderer, sendToLocalMain } = await import(
      '../services/renderers'
    );
    const { localUi } = await import('../services/uiHost');
    installDesktopLocalUi();

    broadcastToRenderers('ch:all', 1);
    sendToLocalMain('ch:main', 2);

    expect(mocks.ui.send).toHaveBeenCalledWith('ch:all', 1);
    expect(mocks.ui.send).toHaveBeenCalledWith('ch:main', 2);
    expect(mocks.shell.send).not.toHaveBeenCalled();
    expect(isMainRenderer(mocks.ui.id)).toBe(true);
    expect(isMainRenderer(mocks.shell.id)).toBe(false);
    expect(localUi()?.windowContentIds()).toEqual([mocks.ui.id]);
  });

  // 真实场景：locked Enso child 的能力询问未回答时把主窗口关到托盘（窗口被 destroy）。
  // BaseWindow 不会触发 browser-window-created，必须通过 onAppWindowCreated 注册关闭监听。
  it('BaseWindow 关闭时通过 onAppWindowCreated 上报 UI webContents 的 id', async () => {
    const { installDesktopLocalUi } = await import('./localUi');
    const { localUi } = await import('../services/uiHost');
    installDesktopLocalUi();
    const closedIds: number[] = [];
    localUi()?.onWindowClosed((id) => closedIds.push(id));

    let emitClosed = () => {};
    const baseWindow = {
      once: (event: string, listener: () => void) => {
        if (event === 'closed') emitClosed = listener;
      },
    };
    for (const listener of mocks.createdListeners) listener(baseWindow);
    emitClosed();

    expect(closedIds).toContain(mocks.ui.id);
  });

  it('BrowserWindow 关闭时依然上报外壳与 UI webContents 的 id', async () => {
    const { installDesktopLocalUi } = await import('./localUi');
    const { localUi } = await import('../services/uiHost');
    installDesktopLocalUi();
    const closedIds: number[] = [];
    localUi()?.onWindowClosed((id) => closedIds.push(id));

    let emitClosed = () => {};
    const window = {
      webContents: mocks.shell,
      once: (event: string, listener: () => void) => {
        if (event === 'closed') emitClosed = listener;
      },
    };
    mocks.appListeners.get('browser-window-created')?.({}, window);
    emitClosed();

    expect(closedIds).toContain(mocks.shell.id);
    expect(closedIds).toContain(mocks.ui.id);
  });
});
