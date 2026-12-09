import { ipcMain } from '@platform';
import { sameAgyAuth } from '@shared/agy/catalog';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { pushAgyConfig } from '../services/agentHost';
import {
  cachedAgyAuth,
  cachedAgyModels,
  detectAgyAuth,
  revalidateAgyAuth,
} from '../services/agyProbe';
import { broadcastToRenderers } from '../services/renderers';
import { readSettingsState } from './settings';

function binaryPathFromSettings(): string {
  const agy = readSettingsState().agy as { binaryPath?: unknown } | undefined;
  return typeof agy?.binaryPath === 'string' ? agy.binaryPath : '';
}

export function registerAgyHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.AGY_AUTH_STATUS, async (_event, refresh: unknown) => {
    const before = cachedAgyAuth();
    const binaryPath = binaryPathFromSettings();
    const status = await (refresh === 'revalidate'
      ? revalidateAgyAuth(binaryPath)
      : detectAgyAuth(binaryPath, refresh === true));
    // worker 的 agy provider / 子代理模型枚举只认 set-agy-config；探测后立即同步
    pushAgyConfig();
    // 账号或模型清单真的变了才推给全部窗口；renderer 已死不能拖垮探测结果
    if (!sameAgyAuth(before, status)) {
      try {
        broadcastToRenderers(IPC_CHANNELS.AGY_AUTH_CHANGED, status);
      } catch {
        // 推送是尽力而为：下次 focus / 打开设置页还会再探测
      }
    }
    return status;
  });
  // 只读缓存，绝不探测：启动、窗口聚焦都可以调
  ipcMain.handle(IPC_CHANNELS.AGY_CACHED_MODELS, () => {
    return cachedAgyModels();
  });
}
