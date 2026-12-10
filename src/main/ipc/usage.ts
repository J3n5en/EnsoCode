import { ipcMain } from '@platform';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { isUsageRangeDays } from '@shared/usage/types';
import { getProviderMonthlyUsage, getUsageSummary } from '../services/usage/usageService';

const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function readProvider(value: unknown): string | undefined {
  return typeof value === 'string' && PROVIDER_ID.test(value) ? value : undefined;
}

export function registerUsageHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.USAGE_SUMMARY, (_event, days: unknown) => {
    if (!isUsageRangeDays(days)) return { ok: false, error: 'Invalid range' };
    return getUsageSummary(days);
  });
  ipcMain.handle(IPC_CHANNELS.USAGE_PROVIDER_MONTHLY, (_event, provider: unknown) => {
    const id = readProvider(provider);
    if (!id) return { ok: false, error: 'Invalid provider' };
    return getProviderMonthlyUsage(id);
  });
}
