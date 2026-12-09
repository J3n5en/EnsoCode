import { IPC_CHANNELS } from '@shared/types/ipc';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  order: [] as string[],
  detect: vi.fn(),
  revalidate: vi.fn(),
  cachedModels: vi.fn(),
  push: vi.fn(),
  broadcast: vi.fn(),
  cachedAuth: { status: 'unknown' } as unknown,
}));

vi.mock('@platform', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) =>
      mocks.handlers.set(channel, fn),
  },
}));
vi.mock('./settings', () => ({ readSettingsState: () => ({ agy: { binaryPath: '/opt/agy' } }) }));
vi.mock('../services/agyProbe', () => ({
  detectAgyAuth: (...args: unknown[]) => mocks.detect(...args),
  revalidateAgyAuth: (...args: unknown[]) => mocks.revalidate(...args),
  cachedAgyModels: () => mocks.cachedModels(),
  cachedAgyAuth: () => mocks.cachedAuth,
}));
vi.mock('../services/agentHost', () => ({ pushAgyConfig: () => mocks.push() }));
vi.mock('../services/renderers', () => ({
  broadcastToRenderers: (...args: unknown[]) => mocks.broadcast(...args),
}));

const { registerAgyHandlers } = await import('./agy');
registerAgyHandlers();

function handler(channel: string) {
  const fn = mocks.handlers.get(channel);
  if (!fn) throw new Error(`missing handler ${channel}`);
  return fn;
}

beforeEach(() => {
  mocks.order.length = 0;
  mocks.detect.mockReset();
  mocks.revalidate.mockReset();
  mocks.cachedModels.mockReset();
  mocks.push.mockReset();
  mocks.broadcast.mockReset();
  mocks.cachedAuth = { status: 'unknown' };
  mocks.push.mockImplementation(() => mocks.order.push('push'));
});

describe('agy IPC', () => {
  it('探测结束后把新清单推给 worker', async () => {
    const status = { status: 'signed-in', version: '1.5.18', models: [{ id: 'm', name: 'M' }] };
    mocks.detect.mockImplementation(async () => {
      mocks.order.push('detect');
      return status;
    });
    await expect(handler(IPC_CHANNELS.AGY_AUTH_STATUS)({}, true)).resolves.toEqual(status);
    expect(mocks.detect).toHaveBeenCalledWith('/opt/agy', true);
    expect(mocks.order).toEqual(['detect', 'push']);
  });

  it('refresh 只认 true', async () => {
    mocks.detect.mockResolvedValue({ status: 'unknown' });
    await handler(IPC_CHANNELS.AGY_AUTH_STATUS)({}, 'yes');
    expect(mocks.detect).toHaveBeenCalledWith('/opt/agy', false);
  });

  it('聚焦重检走 revalidate，不走会在缓存未知时探测的 detect', async () => {
    const status = { status: 'signed-in', version: '1.5.18', models: [{ id: 'm', name: 'M' }] };
    mocks.revalidate.mockResolvedValue(status);
    await expect(handler(IPC_CHANNELS.AGY_AUTH_STATUS)({}, 'revalidate')).resolves.toEqual(status);
    expect(mocks.revalidate).toHaveBeenCalledWith('/opt/agy');
    expect(mocks.detect).not.toHaveBeenCalled();
    expect(mocks.broadcast).toHaveBeenCalledWith(IPC_CHANNELS.AGY_AUTH_CHANGED, status);
  });

  it('缓存清单通道只读缓存，不探测也不推送', async () => {
    const models = [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro' }];
    mocks.cachedModels.mockReturnValue(models);
    await expect(
      Promise.resolve(handler(IPC_CHANNELS.AGY_CACHED_MODELS)({}, 'ignored'))
    ).resolves.toEqual(models);
    expect(mocks.detect).not.toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it('探测结果与上次缓存不同时推送给全部窗口，detect → push 顺序不变', async () => {
    mocks.cachedAuth = { status: 'unknown' };
    const status = { status: 'signed-in', version: '1.5.18', models: [{ id: 'm', name: 'M' }] };
    mocks.detect.mockImplementation(async () => {
      mocks.order.push('detect');
      return status;
    });
    await handler(IPC_CHANNELS.AGY_AUTH_STATUS)({}, false);
    expect(mocks.order).toEqual(['detect', 'push']);
    expect(mocks.broadcast).toHaveBeenCalledWith(IPC_CHANNELS.AGY_AUTH_CHANGED, status);
  });

  it('结果没变化时不重复推送', async () => {
    mocks.cachedAuth = { status: 'signed-out', version: '1.5.18' };
    mocks.detect.mockResolvedValue({ status: 'signed-out', version: '1.5.18' });
    await handler(IPC_CHANNELS.AGY_AUTH_STATUS)({}, true);
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it('换账号（版本相同、模型清单不同）也算变化', async () => {
    mocks.cachedAuth = {
      status: 'signed-in',
      version: '1.5.18',
      models: [{ id: 'old', name: 'Old' }],
    };
    const status = {
      status: 'signed-in',
      version: '1.5.18',
      models: [{ id: 'new', name: 'New' }],
    };
    mocks.detect.mockResolvedValue(status);
    await handler(IPC_CHANNELS.AGY_AUTH_STATUS)({}, false);
    expect(mocks.broadcast).toHaveBeenCalledWith(IPC_CHANNELS.AGY_AUTH_CHANGED, status);
  });

  it('广播抛错不影响探测返回值', async () => {
    mocks.cachedAuth = { status: 'unknown' };
    const status = { status: 'signed-in', version: '1.5.18', models: [] };
    mocks.detect.mockResolvedValue(status);
    mocks.broadcast.mockImplementation(() => {
      throw new Error('renderer gone');
    });
    await expect(handler(IPC_CHANNELS.AGY_AUTH_STATUS)({}, false)).resolves.toEqual(status);
  });
});
