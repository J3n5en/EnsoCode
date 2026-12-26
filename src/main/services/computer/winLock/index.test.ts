import { afterEach, describe, expect, it, vi } from 'vitest';

const client = vi.hoisted(() => ({ active: false, state: vi.fn(async () => 'ready' as const) }));
vi.mock('./client', () => ({
  LockServiceClient: vi.fn(function Client() {
    return client;
  }),
}));
vi.mock('./setup', () => ({ createLockServiceSetup: () => ({ change: vi.fn() }) }));

const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
afterEach(() => Object.defineProperty(process, 'platform', platform));

describe('锁屏组件状态', () => {
  it('opening the settings page does not start the service while the switch is off', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const { lockServiceStatus } = await import('./index');
    expect(await lockServiceStatus()).toBe('missing');
    expect(client.state).not.toHaveBeenCalled();
    client.active = true;
    expect(await lockServiceStatus()).toBe('ready');
  });
});
