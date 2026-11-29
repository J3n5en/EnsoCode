import { afterEach, describe, expect, it, vi } from 'vitest';

const sendNotification = vi.hoisted(() => vi.fn(async () => ({})));

vi.mock('web-push', () => ({ default: { sendNotification } }));
vi.mock('@platform', () => ({ app: { getPath: () => '/nonexistent' } }));
vi.mock('../ipc/settings', () => ({ readSettings: () => ({}) }));
vi.mock('./secureFile', () => ({
  SecureJsonFile: class {
    get() {
      return {
        vapid: { publicKey: 'pub', privateKey: 'priv' },
        subscriptions: {
          p1: { endpoint: 'https://push.test/x', keys: { p256dh: 'a', auth: 'b' } },
        },
      };
    }
    async set() {}
    async ready() {}
  },
}));

import { sendPush } from './pushNotifier';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sendPush 日志', () => {
  it('不把通知标题写进日志，只记长度', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const title = '私密项目 · 用户邮箱 alice@example.com';
    await sendPush('p1', { title, body: '正文', sessionId: '', pending: false });
    expect(sendNotification).toHaveBeenCalledTimes(1);
    const lines = log.mock.calls.map((args) => args.join(' '));
    expect(lines.some((l) => l.includes('[push] sent'))).toBe(true);
    expect(lines.join('\n')).not.toContain('alice@example.com');
    expect(lines.join('\n')).not.toContain('私密项目');
  });
});
