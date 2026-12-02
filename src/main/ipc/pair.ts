import { ipcMain } from '@platform';
import { IPC_CHANNELS } from '@shared/types/ipc';
import {
  cancelPairing,
  getPairStatus,
  renameDevice,
  revokeDevice,
  setPairStatusListener,
  setRelayAllowSelfSigned,
  setRelayUrl,
  startPairing,
} from '../services/pairHost';
import { broadcastToRenderers } from '../services/renderers';

export function registerPairHandlers(): void {
  // 状态变化广播回设置页（配对成功、手机上下线、重连）
  setPairStatusListener(() => {
    const status = getPairStatus();
    broadcastToRenderers(IPC_CHANNELS.PAIR_STATUS_CHANGED, status);
  });

  ipcMain.handle(IPC_CHANNELS.PAIR_START, async () => startPairing());
  ipcMain.handle(IPC_CHANNELS.PAIR_CANCEL, () => {
    cancelPairing();
  });
  ipcMain.handle(IPC_CHANNELS.PAIR_REVOKE, async (_event, pairId: unknown) => {
    if (typeof pairId === 'string' && pairId) await revokeDevice(pairId);
  });
  ipcMain.handle(IPC_CHANNELS.PAIR_RENAME, (_event, pairId: unknown, deviceName: unknown) => {
    if (typeof pairId !== 'string' || !pairId || typeof deviceName !== 'string') {
      return { ok: false, error: 'invalid arguments' };
    }
    return renameDevice(pairId, deviceName);
  });
  ipcMain.handle(IPC_CHANNELS.PAIR_STATUS, () => getPairStatus());
  ipcMain.handle(IPC_CHANNELS.PAIR_SET_RELAY, (_event, url: unknown) => {
    if (typeof url === 'string') setRelayUrl(url);
    return getPairStatus();
  });
  ipcMain.handle(IPC_CHANNELS.PAIR_SET_RELAY_TRUST, (_event, allowSelfSigned: unknown) => {
    if (typeof allowSelfSigned === 'boolean') setRelayAllowSelfSigned(allowSelfSigned);
    return getPairStatus();
  });
}
