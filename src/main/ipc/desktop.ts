import { app, type BaseWindow } from 'electron';
import { registerDropShelfHandlers } from '../desktop/dropShelf';
import { registerNodeRemoteHandlers } from '../services/nodeRemote';
import { onAppWindowCreated } from '../windows/createAppWindow';
import { registerArtifactDesktopHandlers } from './artifacts.desktop';
import { registerBrowserHandlers } from './browser';
import { registerComputerHandlers } from './computer';
import { registerConfigSyncHandlers } from './configSync';
import { registerDevToolsHandlers } from './devTools';
import { registerExtensionPluginDesktopHandlers } from './extensionPlugins.desktop';
import { registerLogHandlers } from './logs.desktop';
import { registerRemoteScreenHandlers } from './remoteScreen';
import { registerUpdaterHandlers } from './updater';
import { attachWindowStateEvents, registerWindowHandlers } from './window';

/** 只有桌面壳有窗口、内嵌浏览器、桌面控制和自动更新。 */
export function registerDesktopIpcHandlers(): void {
  registerWindowHandlers();
  registerDevToolsHandlers();
  registerConfigSyncHandlers();
  registerUpdaterHandlers();
  registerBrowserHandlers();
  registerExtensionPluginDesktopHandlers();
  registerArtifactDesktopHandlers();
  registerComputerHandlers();
  registerRemoteScreenHandlers();
  registerNodeRemoteHandlers();
  registerDropShelfHandlers();
  registerLogHandlers();
  onAppWindowCreated((win) => attachWindowStateEvents(win));
  app.on('browser-window-created', (_event, win: BaseWindow) => {
    attachWindowStateEvents(win);
  });
}
