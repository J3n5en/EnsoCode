import { app, ipcMain } from '@platform';
import type { AppIconResult } from '@shared/appIcon';
import { IPC_CHANNELS } from '@shared/types/ipc';
import {
  readAppIconState,
  resetCustomAppIcon,
  setCustomAppIconFromPath,
} from '../services/appIcon';
import { broadcastToRenderers, isMainRenderer } from '../services/renderers';

const NOT_MAIN: AppIconResult = { ok: false, reason: 'unsupported-host' };

function announce(result: AppIconResult): AppIconResult {
  if (result.ok) broadcastToRenderers(IPC_CHANNELS.APP_ICON_CHANGED);
  return result;
}

/** SET 会让 Main 读本地路径并改宿主图标，只接受主窗口 */
export function registerAppIconHandlers(): void {
  const dir = app.getPath('userData');

  ipcMain.handle(IPC_CHANNELS.APP_ICON_GET, () => readAppIconState(dir));

  ipcMain.handle(IPC_CHANNELS.APP_ICON_SET, (event, sourcePath: unknown) => {
    if (!isMainRenderer(event.sender.id)) return NOT_MAIN;
    return announce(setCustomAppIconFromPath(dir, sourcePath));
  });

  ipcMain.handle(IPC_CHANNELS.APP_ICON_RESET, (event) => {
    if (!isMainRenderer(event.sender.id)) return NOT_MAIN;
    return announce(resetCustomAppIcon(dir));
  });
}
