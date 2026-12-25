import { describe, expect, it, vi } from 'vitest';
import { RemoteIdempotencyCache } from './idempotency';

describe('RemoteIdempotencyCache', () => {
  it('相同 pairId + clientMsgId 在 TTL 内只执行一次并返回缓存结果', async () => {
    let now = 1_000;
    const cache = new RemoteIdempotencyCache({ maxEntries: 10, ttlMs: 5_000, now: () => now });
    const run = vi.fn(async () => ({ ok: true, seq: 1 }));

    const first = await cache.execute('pair-1', 'msg-1', run);
    expect(first).toEqual({ data: { ok: true, seq: 1 }, deduplicated: false });
    expect(run).toHaveBeenCalledTimes(1);

    now += 2_000;
    const second = await cache.execute('pair-1', 'msg-1', run);
    expect(second).toEqual({ data: { ok: true, seq: 1 }, deduplicated: true });
    expect(run).toHaveBeenCalledTimes(1);

    // 不同设备同名 clientMsgId 隔离
    const otherPair = await cache.execute('pair-2', 'msg-1', run);
    expect(otherPair.deduplicated).toBe(false);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('并发同键请求合并为一次执行，共享最终结果', async () => {
    let release!: (v: { ok: true; id: string }) => void;
    const gate = new Promise<{ ok: true; id: string }>((resolve) => {
      release = resolve;
    });
    const run = vi.fn(() => gate);
    const cache = new RemoteIdempotencyCache();

    const p1 = cache.execute('pair-1', 'msg-race', run);
    const p2 = cache.execute('pair-1', 'msg-race', run);
    expect(run).toHaveBeenCalledTimes(1);

    release({ ok: true, id: 'turn-1' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ data: { ok: true, id: 'turn-1' }, deduplicated: false });
    expect(r2).toEqual({ data: { ok: true, id: 'turn-1' }, deduplicated: true });
  });

  it('抛错或返回 { ok: false } 不固化为已投递，允许后续重试成功', async () => {
    const cache = new RemoteIdempotencyCache();
    let attempt = 0;
    const run = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('transient');
      if (attempt === 2) return { ok: false, error: 'detached' };
      return { ok: true };
    });

    await expect(cache.execute('p1', 'm1', run)).rejects.toThrow('transient');
    const r2 = await cache.execute('p1', 'm1', run);
    expect(r2).toEqual({ data: { ok: false, error: 'detached' }, deduplicated: false });
    const r3 = await cache.execute('p1', 'm1', run);
    expect(r3).toEqual({ data: { ok: true }, deduplicated: false });
    const r4 = await cache.execute('p1', 'm1', run);
    expect(r4).toEqual({ data: { ok: true }, deduplicated: true });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('超过 maxEntries 按 LRU 淘汰最久未命中项，超过 TTL 自动过期，clearPair 清指定设备', async () => {
    let now = 0;
    const cache = new RemoteIdempotencyCache({ maxEntries: 2, ttlMs: 1_000, now: () => now });
    const run = vi.fn(async () => ({ ok: true }));

    await cache.execute('p1', 'm1', run);
    await cache.execute('p1', 'm2', run);
    // touch m1 -> m2 becomes LRU
    await cache.execute('p1', 'm1', run);
    await cache.execute('p1', 'm3', run);
    expect(cache.size).toBe(2);

    // m2 已被淘汰 -> 重新执行
    const r2 = await cache.execute('p1', 'm2', run);
    expect(r2.deduplicated).toBe(false);

    // 超过 TTL -> 重新执行
    now = 2_000;
    const expired = await cache.execute('p1', 'm2', run);
    expect(expired.deduplicated).toBe(false);

    // clearPair 只清该设备
    await cache.execute('p2', 'm9', run);
    cache.clearPair('p1');
    expect((await cache.execute('p2', 'm9', run)).deduplicated).toBe(true);
    expect((await cache.execute('p1', 'm2', run)).deduplicated).toBe(false);
  });

  it('桌面重启后收到手机发件箱重发的同一条消息，仍不重复执行', async () => {
    let now = 1_000;
    let file = '[]';
    const open = () =>
      new RemoteIdempotencyCache({
        now: () => now,
        store: {
          load: () => JSON.parse(file),
          save: (entries) => {
            file = JSON.stringify(entries);
          },
        },
      });
    const run = vi.fn(async () => ({ ok: true }));
    await open().execute('p1', 'm1', run);

    now += 7 * 24 * 60 * 60_000;
    expect(await open().execute('p1', 'm1', run)).toEqual({
      data: { ok: true },
      deduplicated: true,
    });
    expect(run).toHaveBeenCalledTimes(1);

    // 失败的投递不落盘，重启后可以重试
    await open().execute('p1', 'm2', async () => ({ ok: false }));
    expect((await open().execute('p1', 'm2', run)).deduplicated).toBe(false);
  });

  it('落盘文件损坏时照常工作', async () => {
    const cache = new RemoteIdempotencyCache({
      store: {
        load: () => {
          throw new SyntaxError('bad json');
        },
        save: () => {
          throw new Error('disk full');
        },
      },
    });
    const run = vi.fn(async () => ({ ok: true }));
    await cache.execute('p1', 'm1', run);
    expect((await cache.execute('p1', 'm1', run)).deduplicated).toBe(true);
  });
});
