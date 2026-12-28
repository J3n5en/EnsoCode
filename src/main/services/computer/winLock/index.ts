import type { LockServiceChangeResult, LockServiceStatus } from '@shared/computer/remoteScreen';
import { app } from 'electron';
import { LockServiceClient } from './client';
import { createLockServiceSetup, type LockServiceSetup } from './setup';

/** 只在 Windows 上有 */
export const lockServiceClient = process.platform === 'win32' ? new LockServiceClient() : undefined;

let setup: LockServiceSetup | null | undefined;

function getSetup(): LockServiceSetup | null {
  if (!lockServiceClient) return null;
  if (setup === undefined) {
    setup = createLockServiceSetup({
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
      client: process.execPath,
    });
  }
  return setup;
}

/** 这个安装包带不带锁屏组件 */
export function hasLockService(): boolean {
  return getSetup() !== null;
}

export async function lockServiceStatus(): Promise<LockServiceStatus> {
  const current = getSetup();
  if (!lockServiceClient || !current) return 'unsupported';
  // 开关没开就不去启动服务
  if (!lockServiceClient.active) return 'missing';
  const status = await lockServiceClient.state();
  if (status === 'ready' && (await current.isInstalledOutdated())) {
    return 'outdated';
  }
  return status;
}

/** 装或卸锁屏服务；会弹一次 UAC */
export async function changeLockService(on: boolean): Promise<LockServiceChangeResult> {
  const current = getSetup();
  if (!current || !lockServiceClient) return { ok: false, reason: 'failed' };
  const result = await current.change(on);
  // 重装会断开旧连接；开关本来就开着时没有别处会马上重连
  if (result.ok && on) lockServiceClient.keepConnected(true);
  return result;
}
