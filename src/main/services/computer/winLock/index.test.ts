import { afterEach, describe, expect, it, vi } from 'vitest';

const client = vi.hoisted(() => ({ active: false, state: vi.fn(async () => 'ready' as const) }));
const isInstalledOutdated = vi.hoisted(() => vi.fn(async () => false));
vi.mock('./client', () => ({
  LockServiceClient: vi.fn(function Client() {
    return client;
  }),
}));
vi.mock('./setup', () => ({
  createLockServiceSetup: () => ({ change: vi.fn(), isInstalledOutdated }),
}));

const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  isInstalledOutdated.mockResolvedValue(false);
});

describe('锁屏组件状态', () => {
  it('opening the settings page does not start the service while the switch is off', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const { lockServiceStatus } = await import('./index');
    expect(await lockServiceStatus()).toBe('missing');
    expect(client.state).not.toHaveBeenCalled();
    client.active = true;
    expect(await lockServiceStatus()).toBe('ready');

    // 协议号一致但已安装二进制哈希落后于当前安装包时，返回 outdated 触发升级横幅
    isInstalledOutdated.mockResolvedValueOnce(true);
    expect(await lockServiceStatus()).toBe('outdated');
  });
});
