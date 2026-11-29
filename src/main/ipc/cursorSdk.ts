import { ipcMain } from '@platform';
import { CURSOR_SDK_PACKAGES } from '@shared/cursorSdk/constants';
import type { CursorSdkActionResult, CursorSdkStatus } from '@shared/types/cursorSdk';
import { IPC_CHANNELS } from '@shared/types/ipc';
import {
  cursorSdkAgentDataDir,
  cursorSdkStatus,
  installCursorSdk,
  uninstallCursorSdk,
} from '../services/cursorSdkInstall';
import { isMainRenderer } from '../services/renderers';

const toErrorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const UNTRUSTED: CursorSdkStatus = {
  supported: false,
  installed: false,
  version: CURSOR_SDK_PACKAGES.version,
};

const isTrusted = (id: number) => isMainRenderer(id);

let installing: Promise<CursorSdkActionResult> | null = null;

export function registerCursorSdkHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.CURSOR_SDK_STATUS,
    (event): CursorSdkStatus =>
      isTrusted(event.sender.id) ? cursorSdkStatus(cursorSdkAgentDataDir()) : UNTRUSTED
  );

  ipcMain.handle(IPC_CHANNELS.CURSOR_SDK_INSTALL, (event): Promise<CursorSdkActionResult> => {
    if (!isTrusted(event.sender.id)) {
      return Promise.resolve({ ok: false, status: UNTRUSTED });
    }
    const agentDataDir = cursorSdkAgentDataDir();
    installing ??= installCursorSdk({ agentDataDir })
      .then(() => ({ ok: true, status: cursorSdkStatus(agentDataDir) }))
      .catch((error: unknown) => ({
        ok: false,
        status: cursorSdkStatus(agentDataDir),
        error: toErrorMessage(error),
      }))
      .finally(() => {
        installing = null;
      });
    return installing;
  });

  ipcMain.handle(
    IPC_CHANNELS.CURSOR_SDK_UNINSTALL,
    async (event): Promise<CursorSdkActionResult> => {
      const agentDataDir = cursorSdkAgentDataDir();
      if (!isTrusted(event.sender.id) || installing) {
        return { ok: false, status: cursorSdkStatus(agentDataDir) };
      }
      try {
        await uninstallCursorSdk(agentDataDir);
        return { ok: true, status: cursorSdkStatus(agentDataDir) };
      } catch (error) {
        return {
          ok: false,
          status: cursorSdkStatus(agentDataDir),
          error: toErrorMessage(error),
        };
      }
    }
  );
}
