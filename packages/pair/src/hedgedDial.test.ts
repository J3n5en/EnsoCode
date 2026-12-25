import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HedgedDialError, hedgedDial } from './hedgedDial';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('hedgedDial', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('首路在错峰前成功时直接返回，不启动后续备份尝试', async () => {
    const second = vi.fn();
    const first = deferred<string>();
    const resultPromise = hedgedDial(
      [
        { id: 'primary', dial: () => first.promise },
        { id: 'backup', dial: second },
      ],
      { staggerMs: 500, deadlineMs: 5_000 }
    );

    vi.advanceTimersByTime(100);
    first.resolve('ok-1');
    const result = await resultPromise;
    expect(result).toEqual({
      value: 'ok-1',
      attemptIndex: 0,
      attemptId: 'primary',
      startedCount: 1,
    });

    vi.advanceTimersByTime(10_000);
    expect(second).not.toHaveBeenCalled();
  });

  it('首路卡住超过错峰间隔时拉起第二路，胜出后中止输家并丢弃晚到结果', async () => {
    const d1 = deferred<string>();
    const d2 = deferred<string>();
    const aborted: number[] = [];
    const discarded: Array<{ value: string; idx: number }> = [];

    const resultPromise = hedgedDial(
      [
        {
          id: 'slow',
          dial: (sig) => {
            sig.addEventListener('abort', () => aborted.push(0));
            return d1.promise;
          },
        },
        {
          id: 'fast',
          dial: (sig) => {
            sig.addEventListener('abort', () => aborted.push(1));
            return d2.promise;
          },
        },
      ],
      {
        staggerMs: 450,
        deadlineMs: 5_000,
        onDiscard: (value, idx) => discarded.push({ value, idx }),
      }
    );

    vi.advanceTimersByTime(449);
    expect(aborted).toEqual([]);
    vi.advanceTimersByTime(1);

    d2.resolve('winner-2');
    const res = await resultPromise;
    expect(res).toEqual({
      value: 'winner-2',
      attemptIndex: 1,
      attemptId: 'fast',
      startedCount: 2,
    });
    expect(aborted).toEqual([0]);

    // 输家在胜出之后才 resolve -> 必须走 onDiscard 清理，绝不泄露资源
    d1.resolve('late-loser-1');
    await Promise.resolve();
    expect(discarded).toEqual([{ value: 'late-loser-1', idx: 0 }]);
  });

  it('首路快速失败时不等剩余错峰，立刻拉起下一路', async () => {
    const started: number[] = [];
    const d2 = deferred<string>();
    const resultPromise = hedgedDial(
      [
        {
          dial: () => {
            started.push(0);
            return Promise.reject(new Error('conn-refused'));
          },
        },
        {
          dial: () => {
            started.push(1);
            return d2.promise;
          },
        },
      ],
      { staggerMs: 2_000, deadlineMs: 5_000 }
    );

    await Promise.resolve();
    expect(started).toEqual([0, 1]);
    d2.resolve('recovered');
    const res = await resultPromise;
    expect(res.value).toBe('recovered');
    expect(res.attemptIndex).toBe(1);
  });

  it('全部尝试提前失败时立刻以 all-failed 拒绝，不白等 deadline', async () => {
    const errors: unknown[] = [];
    const resultPromise = hedgedDial(
      [
        { dial: () => Promise.reject(new Error('e1')) },
        { dial: () => Promise.reject(new Error('e2')) },
      ],
      {
        staggerMs: 1_000,
        deadlineMs: 30_000,
        onAttemptError: (err) => errors.push(err),
      }
    );

    await expect(resultPromise).rejects.toMatchObject({
      name: 'HedgedDialError',
      code: 'all-failed',
    });
    expect(errors).toHaveLength(2);
  });

  it('外层 deadline 到期后中止全部挂死尝试并拒绝，晚到结果触发 onDiscard', async () => {
    const d1 = deferred<string>();
    const d2 = deferred<string>();
    const aborted: number[] = [];
    const discarded: string[] = [];

    const resultPromise = hedgedDial(
      [
        {
          dial: (sig) => {
            sig.addEventListener('abort', () => aborted.push(0));
            return d1.promise;
          },
        },
        {
          dial: (sig) => {
            sig.addEventListener('abort', () => aborted.push(1));
            return d2.promise;
          },
        },
      ],
      {
        staggerMs: 400,
        deadlineMs: 1_500,
        onDiscard: (v) => discarded.push(v),
      }
    );
    const caught = resultPromise.catch((e) => e);

    vi.advanceTimersByTime(1_500);
    const err = await caught;
    expect(err).toBeInstanceOf(HedgedDialError);
    expect((err as HedgedDialError).code).toBe('deadline');
    expect(aborted).toEqual([0, 1]);

    d1.resolve('too-late');
    await Promise.resolve();
    expect(discarded).toEqual(['too-late']);
  });

  it('支持单路独立 timeoutMs（如 QUIC 1500ms 放弃但 WSS 继续至外层 deadline）', async () => {
    const quic = deferred<string>();
    const ws = deferred<string>();
    const attemptErrors: number[] = [];
    let quicAborted = false;

    const resultPromise = hedgedDial(
      [
        {
          id: 'quic',
          delayMs: 0,
          timeoutMs: 1_500,
          dial: (sig) => {
            sig.addEventListener('abort', () => {
              quicAborted = true;
            });
            return quic.promise;
          },
        },
        {
          id: 'ws',
          delayMs: 450,
          dial: () => ws.promise,
        },
      ],
      {
        deadlineMs: 8_000,
        onAttemptError: (_e, idx) => attemptErrors.push(idx),
      }
    );

    vi.advanceTimersByTime(1_500);
    expect(quicAborted).toBe(true);
    expect(attemptErrors).toEqual([0]);

    vi.advanceTimersByTime(500);
    ws.resolve('ws-open');
    const res = await resultPromise;
    expect(res).toEqual({
      value: 'ws-open',
      attemptIndex: 1,
      attemptId: 'ws',
      startedCount: 2,
    });
  });

  it('外部 AbortSignal 取消时立即中止在途尝试并拒绝为 aborted', async () => {
    const outer = new AbortController();
    const d1 = deferred<string>();
    let innerAborted = false;

    const resultPromise = hedgedDial(
      [
        {
          dial: (sig) => {
            sig.addEventListener('abort', () => {
              innerAborted = true;
            });
            return d1.promise;
          },
        },
      ],
      { deadlineMs: 10_000, signal: outer.signal }
    );
    const caught = resultPromise.catch((e) => e);

    outer.abort();
    const err = await caught;
    expect(err).toBeInstanceOf(HedgedDialError);
    expect((err as HedgedDialError).code).toBe('aborted');
    expect(innerAborted).toBe(true);
  });
});
