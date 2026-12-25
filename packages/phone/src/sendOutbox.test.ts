import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildOutboxReplayPayload,
  OUTBOX_TTL_MS,
  outboxStorageKey,
  parseOutboxPromptPayload,
  SendOutbox,
  type StorageLike,
} from './sendOutbox';

function memoryStorage(): StorageLike & { raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return {
    raw,
    getItem: (key) => raw.get(key) ?? null,
    setItem: (key, value) => {
      raw.set(key, value);
    },
    removeItem: (key) => {
      raw.delete(key);
    },
  };
}

describe('SendOutbox', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('按 pairId 与 sessionId 持久化入队，跨重启恢复并将崩溃残留的 sending 重置为 pending', () => {
    const storage = memoryStorage();
    const now = 1_000_000;
    const outbox1 = new SendOutbox('pair-a', { storage, now: () => now });
    const e1 = outbox1.enqueue({ clientMsgId: 'm1', sessionId: 's1', text: 'first' });
    const e2 = outbox1.enqueue({ clientMsgId: 'm2', sessionId: 's2', text: 'second' });
    // 同 clientMsgId 幂等入队不重复
    expect(outbox1.enqueue({ clientMsgId: 'm1', sessionId: 's1', text: 'dup' }).clientMsgId).toBe(
      'm1'
    );
    outbox1.markSending(e1.clientMsgId);
    expect(outbox1.list('s1')).toHaveLength(1);
    expect(outbox1.list('s2').map((e) => e.clientMsgId)).toEqual([e2.clientMsgId]);

    // 模拟 App 被杀后重新打开
    const outbox2 = new SendOutbox('pair-a', { storage, now: () => now + 5_000 });
    expect(outbox2.list().map((e) => ({ id: e.clientMsgId, status: e.status }))).toEqual([
      { id: 'm1', status: 'pending' },
      { id: 'm2', status: 'pending' },
    ]);

    // 另一台设备隔离
    const other = new SendOutbox('pair-b', { storage, now: () => now + 5_000 });
    expect(other.list()).toEqual([]);
  });

  it('自动清理超过 7 天的过期条目，并受 maxEntries 与 maxBytes 约束', () => {
    const storage = memoryStorage();
    let now = 10_000;
    const outbox1 = new SendOutbox('pair-a', {
      storage,
      now: () => now,
      maxEntries: 3,
      maxBytes: 2048,
    });
    outbox1.enqueue({ clientMsgId: 'old', sessionId: 's1', text: 'expired' });
    now += OUTBOX_TTL_MS + 1;
    outbox1.enqueue({ clientMsgId: 'k1', sessionId: 's1', text: 'a' });
    outbox1.enqueue({ clientMsgId: 'k2', sessionId: 's1', text: 'b' });
    outbox1.enqueue({ clientMsgId: 'k3', sessionId: 's1', text: 'c' });
    outbox1.enqueue({ clientMsgId: 'k4', sessionId: 's1', text: 'd' });

    // old 因超时被清，k1 因 maxEntries=3 被淘汰
    expect(outbox1.list().map((e) => e.clientMsgId)).toEqual(['k2', 'k3', 'k4']);
    expect(storage.raw.get(outboxStorageKey('pair-a'))).toBeDefined();
  });

  it('重连后按 FIFO 顺序自动冲洗，确认后删除，失败按退避重试直至上限转 failed 并支持手动重试与丢弃', async () => {
    const storage = memoryStorage();
    let now = 10_000;
    const outbox = new SendOutbox('pair-a', {
      storage,
      now: () => now,
      maxAttempts: 2,
      retryDelayMs: (attempt) => attempt * 1_000,
    });
    outbox.enqueue({ clientMsgId: 'm1', sessionId: 's1', text: 'one' });
    outbox.enqueue({ clientMsgId: 'm2', sessionId: 's1', text: 'two' });
    outbox.enqueue({ clientMsgId: 'm3', sessionId: 's2', text: 'other-session' });

    // 离线时不消耗重试次数
    const offlineSummary = await outbox.flush(async () => ({ ok: true }), {
      isOnline: () => false,
    });
    expect(offlineSummary).toEqual({ sent: 0, failed: 0, deferred: 0, remaining: 3 });

    // m1 失败一次（同会话 s1 的 m2 保持顺序暂缓，s2 的 m3 正常发出）
    const attempts: string[] = [];
    const sender = vi.fn(async (entry: { clientMsgId: string }) => {
      attempts.push(entry.clientMsgId);
      if (entry.clientMsgId === 'm1') {
        return { ok: false as const, error: 'timeout', retryable: true };
      }
      return { ok: true as const };
    });

    const first = await outbox.flush(sender, { isOnline: () => true });
    expect(attempts).toEqual(['m1', 'm3']);
    expect(first).toEqual({ sent: 1, failed: 0, deferred: 2, remaining: 2 });
    expect(outbox.get('m1')).toMatchObject({
      status: 'pending',
      attempts: 1,
      lastError: 'timeout',
    });

    // 退避 1s 到期自动触发第 2 次重试 -> 达到 maxAttempts=2 转 failed
    now += 1_000;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(outbox.get('m1')).toMatchObject({ status: 'failed', attempts: 2 });

    // 手动重试 m1 并让它成功 -> 随后 m2 按 FIFO 顺序紧跟着成功并清空存储
    outbox.retry('m1');
    const summary = await outbox.flush(async () => ({ ok: true }), { isOnline: () => true });
    expect(summary).toEqual({ sent: 2, failed: 0, deferred: 0, remaining: 0 });
    expect(outbox.list()).toEqual([]);
    expect(storage.raw.has(outboxStorageKey('pair-a'))).toBe(false);

    // 手动丢弃
    outbox.enqueue({ clientMsgId: 'm-drop', sessionId: 's1', text: 'cancel me' });
    expect(outbox.discard('m-drop')).toBe(true);
    expect(outbox.list()).toEqual([]);
    outbox.dispose();
  });

  it('在途发送恰逢断线时不扣重试次数，下次上线立即重发', async () => {
    const storage = memoryStorage();
    const outbox = new SendOutbox('pair-a', { storage, maxAttempts: 1 });
    outbox.enqueue({ clientMsgId: 'm-mid', sessionId: 's1', text: 'in-flight' });
    let online = true;
    await outbox.flush(
      async () => {
        online = false;
        return { ok: false, error: 'remote-session-lost', retryable: true };
      },
      { isOnline: () => online }
    );
    expect(outbox.get('m-mid')).toMatchObject({ status: 'pending', attempts: 0 });

    online = true;
    const recovered = await outbox.flush(async () => ({ ok: true }), { isOnline: () => online });
    expect(recovered.sent).toBe(1);
    expect(outbox.list()).toEqual([]);
    outbox.dispose();
  });

  it('解析 agent:prompt 负载并在超限负载时退化为纯文本重放负载', () => {
    const payload = JSON.stringify(['sess-1', 'hello', { $enso: 'undef' }, 'deliv-99']);
    expect(parseOutboxPromptPayload(payload)).toEqual({
      sessionId: 'sess-1',
      text: 'hello',
      deliveryId: 'deliv-99',
    });
    expect(parseOutboxPromptPayload('not-json')).toBeNull();
    expect(parseOutboxPromptPayload(JSON.stringify(['', 'hi']))).toBeNull();

    const storage = memoryStorage();
    const outbox = new SendOutbox('pair-a', { storage, maxEntryPayloadBytes: 600 });
    const huge = outbox.enqueue({
      clientMsgId: 'm-big',
      sessionId: 'sess-1',
      text: 'with big image',
      channel: 'agent:prompt',
      payload: JSON.stringify(['sess-1', 'with big image', [{ data: 'A'.repeat(2000) }], 'm-big']),
    });
    expect(huge.payload).toBeUndefined();
    expect(JSON.parse(buildOutboxReplayPayload(huge))).toEqual([
      'sess-1',
      'with big image',
      { $enso: 'undef' },
      'm-big',
    ]);
  });
});
