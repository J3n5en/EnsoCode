import { pluginInstallSettingsLink } from '@shared/extensionPlugins/pluginProtocol';
import { openFolderPathsFromArgv } from '@shared/openFolder';
import { parseShellIntegration } from '@shared/shellIntegration';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { parseTitleBarAppearance, windowSurfaceColor } from '@shared/windowControls';
import { type BaseWindow, dialog, ipcMain, Menu } from 'electron';
import { readShellIntegrationStatusSync, shellIntegrationAction } from '../desktop/shellCommand';
import { installAppMenu } from '../services/appMenu';
import { sendToNodeViews } from '../services/nodeRemote';
import {
  getWindowWebContents,
  sendToWindow,
  setWindowNativeGlass,
  setWindowSurfaceColor,
  setWorkbenchTransparent,
  TRAFFIC_LIGHT_POSITION,
  windowFromWebContents,
} from '../windows/createAppWindow';
import { shouldRefreshDragRegions } from '../windows/dragRegionRefresh';
import { focusMainWindow, getMainWindow } from '../windows/MainWindow';
import { openSettingsInMainWindow, takeSettingsOpenRequest } from '../windows/mainSettings';
import { setGlassWindowFrame } from '../windows/win32GlassFrame';
import { readLocale } from './settings';

const pendingOpenFolders: string[] = [];

export function noteOpenFolder(folder: string): void {
  if (!pendingOpenFolders.includes(folder)) pendingOpenFolders.push(folder);
}

export function noteOpenFolderArgv(argv: readonly string[]): void {
  for (const folder of openFolderPathsFromArgv(argv)) noteOpenFolder(folder);
}

export function notifyOpenFolderRequested(): void {
  sendToWindow(focusMainWindow(), IPC_CHANNELS.WINDOW_OPEN_FOLDER_REQUESTED);
}

/**
 * 系统用 enso://secretary?conversation=<id>[&proposal=<id>] 唤起后，
 * 聚焦主窗口、选中那个会话，带 proposal 时再定位到那张确认卡。
 */
export function openSecretaryConversationFromProtocol(target: {
  conversationId?: string;
  proposalId?: string;
}): void {
  // 没有会话就没有可定位的东西：只把窗口叫到前面
  if (!target.conversationId) {
    focusMainWindow();
    return;
  }
  sendToWindow(focusMainWindow(), IPC_CHANNELS.SECRETARY_OPEN_CONVERSATION, target);
}

/** 系统用 enso://install-plugin 唤起后，打开插件设置并开始暂存 */
export function openPluginInstallFromProtocol(httpsUrl: string): void {
  openSettingsInMainWindow(pluginInstallSettingsLink(httpsUrl));
}

/** 窗口控制：所有 handler 作用于发起 IPC 的窗口，天然支持多窗口 */
export function registerWindowHandlers(): void {
  const senderWindow = (event: Electron.IpcMainInvokeEvent): BaseWindow | null => {
    const win = windowFromWebContents(event.sender);
    return win && !win.isDestroyed() ? win : null;
  };

  ipcMain.handle(IPC_CHANNELS.DIALOG_SELECT_DIRECTORY, async (event): Promise<string | null> => {
    const win = senderWindow(event);
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  // 选单个文件；可选扩展名过滤（不带点，如 ['png','jpg']）
  ipcMain.handle(
    IPC_CHANNELS.DIALOG_SELECT_FILE,
    async (event, extensions: unknown): Promise<string | null> => {
      const win = senderWindow(event);
      if (!win) return null;
      const exts = Array.isArray(extensions)
        ? extensions.filter((ext): ext is string => typeof ext === 'string' && ext.length > 0)
        : [];
      const result = await dialog.showOpenDialog(win, {
        properties: ['openFile'],
        filters: exts.length > 0 ? [{ name: 'Media', extensions: exts }] : undefined,
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    }
  );

  ipcMain.handle(IPC_CHANNELS.WINDOW_MINIMIZE, (event) => {
    senderWindow(event)?.minimize();
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_MAXIMIZE, (event) => {
    const win = senderWindow(event);
    if (!win) return;
    if (win.isMaximized()) {
      win.restore();
    } else {
      win.maximize();
    }
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_CLOSE, (event) => {
    senderWindow(event)?.close();
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_IS_MAXIMIZED, (event) => {
    return senderWindow(event)?.isMaximized() ?? false;
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_IS_FULLSCREEN, (event) => {
    return senderWindow(event)?.isFullScreen() ?? false;
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_TOGGLE_FULLSCREEN, (event) => {
    const win = senderWindow(event);
    if (!win) return;
    win.setFullScreen(!win.isFullScreen());
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_SET_TITLE_BAR_APPEARANCE, (event, raw: unknown) => {
    const appearance = parseTitleBarAppearance(raw);
    const win = senderWindow(event);
    if (!appearance || !win) {
      return { ok: false, error: 'Invalid native title bar appearance' };
    }
    if (getWindowWebContents(win).id !== event.sender.id) {
      return { ok: false, error: 'Only the window renderer may update its title bar' };
    }
    try {
      let glassRadius: number | undefined;
      let nativeGlass: boolean | undefined;
      if (process.platform === 'win32') {
        win.setTitleBarOverlay({ color: appearance.color, symbolColor: appearance.symbolColor });
        if (appearance.liquidGlass !== undefined && win === getMainWindow()) {
          glassRadius = setGlassWindowFrame(win, appearance.liquidGlass);
        }
      } else if (
        process.platform === 'darwin' &&
        appearance.nativeGlass !== undefined &&
        win === getMainWindow()
      ) {
        nativeGlass = setWindowNativeGlass(win, appearance.nativeGlass, appearance.nativeGlassDark);
      }
      // 宿主窗口保持不透明；半透明标题栏没有可用底色时保留原值
      // （macOS 原生液态玻璃激活时，setWindowSurfaceColor 会保留记录但不刷实色）
      const surface = windowSurfaceColor(appearance);
      if (surface) setWindowSurfaceColor(win, surface);
      return {
        ok: true,
        ...(glassRadius && { glassRadius }),
        ...(nativeGlass !== undefined && { nativeGlass }),
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_SET_TRAFFIC_LIGHTS_VISIBLE, (event, visible: unknown) => {
    if (typeof visible !== 'boolean' || process.platform !== 'darwin') return;
    const win = senderWindow(event);
    if (!win) return;
    win.setWindowButtonVisibility(visible);
    // setWindowButtonVisibility 会把按钮位置重置为系统默认，恢复显示时需要重新设置
    if (visible) {
      win.setWindowButtonPosition(TRAFFIC_LIGHT_POSITION);
    }
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_SET_WORKBENCH_TRANSPARENT, (event, transparent: unknown) => {
    if (typeof transparent !== 'boolean') return;
    const win = senderWindow(event);
    if (!win || getWindowWebContents(win).id !== event.sender.id) return;
    setWorkbenchTransparent(win, transparent);
  });

  // macOS 透明窗口的点击形状按已绘制内容缓存。侧栏折叠动画把顶栏按钮移进
  // 红绿灯右侧后，命中区可能停在旧位置，按钮点上去没有任何反应。
  ipcMain.handle(IPC_CHANNELS.WINDOW_REFRESH_DRAG_REGIONS, (event) => {
    const win = senderWindow(event);
    if (
      !win ||
      !shouldRefreshDragRegions(process.platform, event.sender.id, getWindowWebContents(win).id)
    ) {
      return;
    }
    win.invalidateShadow();
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_RESET_ZOOM, (event) => {
    if (event.sender.isDestroyed()) return;
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return;
    const win = senderWindow(event);
    if (!win || getWindowWebContents(win).id !== event.sender.id) return;
    event.sender.setZoomLevel(0);
  });

  ipcMain.handle(IPC_CHANNELS.SETTINGS_DEEP_LINK_CONSUME, () => takeSettingsOpenRequest());

  ipcMain.handle(IPC_CHANNELS.WINDOW_TAKE_OPEN_FOLDERS, (): string[] =>
    pendingOpenFolders.splice(0)
  );

  ipcMain.handle(IPC_CHANNELS.WINDOW_INSTALL_SHELL_INTEGRATION, async (_event, raw: unknown) => {
    const kind = parseShellIntegration(raw);
    if (process.platform !== 'darwin' || !kind) return;
    await shellIntegrationAction(kind, readLocale());
    installAppMenu(readLocale());
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_SHELL_INTEGRATION_STATUS, () => {
    if (process.platform !== 'darwin') {
      return { ensoCommand: false, finderQuickAction: false };
    }
    return readShellIntegrationStatusSync();
  });

  ipcMain.handle(
    IPC_CHANNELS.WINDOW_POPUP_MENU,
    async (event, rawItems: unknown, x: unknown, y: unknown) => {
      const win = senderWindow(event);
      if (!win || !Array.isArray(rawItems)) return null;
      const items = rawItems.flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const rec = item as Record<string, unknown>;
        if (typeof rec.id !== 'string' || typeof rec.label !== 'string' || !rec.id || !rec.label) {
          return [];
        }
        return [{ id: rec.id, label: rec.label }];
      });
      if (items.length === 0) return null;
      const px = typeof x === 'number' && Number.isFinite(x) ? Math.round(x) : undefined;
      const py = typeof y === 'number' && Number.isFinite(y) ? Math.round(y) : undefined;
      return await new Promise<string | null>((resolve) => {
        let chosen: string | null = null;
        const menu = Menu.buildFromTemplate(
          items.map((item) => ({
            label: item.label,
            click: () => {
              chosen = item.id;
            },
          }))
        );
        menu.popup({
          window: win,
          ...(px !== undefined && py !== undefined ? { x: px, y: py } : {}),
          callback: () => resolve(chosen),
        });
      });
    }
  );
}

const stateEventsAttached = new WeakSet<BaseWindow>();

/** 向渲染层同步窗口最大化/全屏状态变化 */
export function attachWindowStateEvents(win: BaseWindow): void {
  if (stateEventsAttached.has(win)) return;
  stateEventsAttached.add(win);
  const send = (channel: string, value: boolean) => {
    sendToWindow(win, channel, value);
    // 节点层按主窗口的标题栏画按钮；控屏窗口自己最大化时不能冒充主窗口的状态
    if (win === getMainWindow()) sendToNodeViews(channel, value);
  };

  win.on('maximize', () => send(IPC_CHANNELS.WINDOW_MAXIMIZED_CHANGED, true));
  win.on('unmaximize', () => send(IPC_CHANNELS.WINDOW_MAXIMIZED_CHANGED, false));
  win.on('enter-full-screen', () => send(IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGED, true));
  win.on('leave-full-screen', () => send(IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGED, false));
}
