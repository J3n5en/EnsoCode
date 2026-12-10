import { IPC_CHANNELS } from '@shared/types/ipc';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  getUsageSummary: vi.fn(async () => ({ ok: true, summary: {} })),
  getProviderMonthlyUsage: vi.fn(async () => ({
    ok: true,
    usage: { provider: 'google-ai-ultra' },
  })),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    }),
  },
}));

vi.mock('../services/usage/usageService', () => ({
  getUsageSummary: mocks.getUsageSummary,
  getProviderMonthlyUsage: mocks.getProviderMonthlyUsage,
}));

import { registerUsageHandlers } from './usage';

function summaryHandler(): (...args: unknown[]) => unknown {
  const handler = mocks.handlers.get(IPC_CHANNELS.USAGE_SUMMARY);
  if (!handler) throw new Error('usage summary handler not registered');
  return handler;
}

beforeAll(() => {
  registerUsageHandlers();
});

beforeEach(() => {
  mocks.getUsageSummary.mockClear();
  mocks.getProviderMonthlyUsage.mockClear();
});

describe('usage:summary 参数校验', () => {
  it.each([['7'], [365], [null], [{}], [undefined], [7.5]])(
    '非法 days=%j 时直接拒绝，不调用 service',
    async (days) => {
      expect(await summaryHandler()({}, days)).toEqual({ ok: false, error: 'Invalid range' });
      expect(mocks.getUsageSummary).not.toHaveBeenCalled();
    }
  );

  it('合法 days 透传给 service 并原样返回结果', async () => {
    const result = await summaryHandler()({}, 7);
    expect(mocks.getUsageSummary).toHaveBeenCalledWith(7);
    expect(result).toEqual({ ok: true, summary: {} });
  });
});

describe('usage:provider-monthly 参数校验', () => {
  function monthlyHandler(): (...args: unknown[]) => unknown {
    expect(IPC_CHANNELS.USAGE_PROVIDER_MONTHLY).toBe('usage:provider-monthly');
    const handler = mocks.handlers.get(IPC_CHANNELS.USAGE_PROVIDER_MONTHLY);
    expect(handler, 'provider monthly handler').toEqual(expect.any(Function));
    return handler as (...args: unknown[]) => unknown;
  }

  it.each([
    [''],
    [' '],
    ['google ai'],
    ['../x'],
    ['-nope'],
    ['a'.repeat(65)],
    [7],
    [null],
    [undefined],
    [{}],
  ])('非法 provider=%j 时直接拒绝，不调用 service', async (provider) => {
    expect(await monthlyHandler()({}, provider)).toEqual({
      ok: false,
      error: 'Invalid provider',
    });
    expect(mocks.getProviderMonthlyUsage).not.toHaveBeenCalled();
  });

  it('合法 provider 透传给 service 并原样返回结果', async () => {
    const result = await monthlyHandler()({}, 'google-ai-ultra');
    expect(mocks.getProviderMonthlyUsage).toHaveBeenCalledWith('google-ai-ultra');
    expect(result).toEqual({ ok: true, usage: { provider: 'google-ai-ultra' } });
  });
});
