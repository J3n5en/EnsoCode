/**
 * 通用对冲拨号（Hedged Dial / RFC 8305 风格错峰竞速）：
 * - 按错峰间隔（staggerMs 或单次 delayMs）依次拉起候选尝试；
 * - 若当前所有在途尝试都失败，不等剩余错峰直接提前拉起下一路；
 * - 任一路成功即胜出，立刻取消其余在途尝试，并对晚到/并发落地的输家调用 onDiscard；
 * - 全部尝试失败立刻早退（不白等外层 deadline），超时或外部取消时统一中止所有在途尝试。
 */

export interface HedgedDialAttempt<T> {
  readonly id?: string;
  /** 相对拨号起点的延迟启动毫秒数；缺省按 index * staggerMs 计算 */
  readonly delayMs?: number;
  /** 单路自身超时上限（ms，从该路启动时算起） */
  readonly timeoutMs?: number;
  dial(signal: AbortSignal): Promise<T>;
}

export interface HedgedDialOptions<T> {
  /** 未指定单路 delayMs 时的默认错峰间隔（ms） */
  readonly staggerMs?: number;
  /** 整次拨号的严格外层截止时间（ms） */
  readonly deadlineMs: number;
  /** 外部取消信号 */
  readonly signal?: AbortSignal;
  /** 某路在已有胜者或整体已结束之后才兑现时调用，用于关闭多余连接 */
  readonly onDiscard?: (value: T, attemptIndex: number) => void;
  /** 单路失败时的观测钩子（记录诊断或冷却） */
  readonly onAttemptError?: (error: unknown, attemptIndex: number) => void;
}

export type HedgedDialErrorCode = 'deadline' | 'aborted' | 'all-failed';

export class HedgedDialError extends Error {
  readonly code: HedgedDialErrorCode;
  readonly errors: readonly unknown[];

  constructor(code: HedgedDialErrorCode, message: string, errors: readonly unknown[] = []) {
    super(message);
    this.name = 'HedgedDialError';
    this.code = code;
    this.errors = errors;
  }
}

export interface HedgedDialResult<T> {
  readonly value: T;
  readonly attemptIndex: number;
  readonly attemptId?: string;
  /** 本次成功前实际启动过的尝试数（> 1 表示发生过并行竞速或回落） */
  readonly startedCount: number;
}

export function hedgedDial<T>(
  attempts: readonly HedgedDialAttempt<T>[],
  options: HedgedDialOptions<T>
): Promise<HedgedDialResult<T>> {
  if (attempts.length === 0) {
    return Promise.reject(new HedgedDialError('all-failed', 'no dial attempts provided'));
  }
  if (options.signal?.aborted) {
    return Promise.reject(new HedgedDialError('aborted', 'dial aborted'));
  }

  const staggerMs = Math.max(0, options.staggerMs ?? 0);
  const deadlineMs = Math.max(0, options.deadlineMs);

  return new Promise<HedgedDialResult<T>>((resolve, reject) => {
    let settled = false;
    let startedCount = 0;
    let inflightCount = 0;
    let failedCount = 0;

    const started = new Array<boolean>(attempts.length).fill(false);
    const errors: unknown[] = new Array(attempts.length);
    const controllers = new Map<number, AbortController>();
    const launchTimers = new Map<number, ReturnType<typeof setTimeout>>();
    const attemptTimers = new Map<number, ReturnType<typeof setTimeout>>();
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (winnerIndex?: number): void => {
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      for (const timer of launchTimers.values()) clearTimeout(timer);
      launchTimers.clear();
      for (const timer of attemptTimers.values()) clearTimeout(timer);
      attemptTimers.clear();
      options.signal?.removeEventListener('abort', onOuterAbort);
      for (const [idx, ctrl] of controllers) {
        if (idx === winnerIndex) continue;
        if (!ctrl.signal.aborted) ctrl.abort();
      }
      controllers.clear();
    };

    const safeDiscard = (value: T, idx: number): void => {
      try {
        options.onDiscard?.(value, idx);
      } catch {}
    };

    const failAll = (code: HedgedDialErrorCode, message: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new HedgedDialError(
          code,
          message,
          errors.filter((e) => e !== undefined)
        )
      );
    };

    const onOuterAbort = (): void => {
      failAll('aborted', 'dial aborted');
    };

    const nextUnstartedIndex = (): number => {
      for (let i = 0; i < attempts.length; i += 1) {
        if (!started[i]) return i;
      }
      return -1;
    };

    const launch = (index: number): void => {
      if (settled || started[index]) return;
      started[index] = true;
      startedCount += 1;
      inflightCount += 1;

      const scheduled = launchTimers.get(index);
      if (scheduled !== undefined) {
        clearTimeout(scheduled);
        launchTimers.delete(index);
      }

      const attempt = attempts[index];
      const ctrl = new AbortController();
      controllers.set(index, ctrl);

      let attemptSettled = false;
      const onAttemptDone = (): void => {
        const timer = attemptTimers.get(index);
        if (timer !== undefined) {
          clearTimeout(timer);
          attemptTimers.delete(index);
        }
        controllers.delete(index);
      };

      const onAttemptFail = (err: unknown): void => {
        if (attemptSettled) return;
        attemptSettled = true;
        onAttemptDone();
        inflightCount -= 1;
        failedCount += 1;
        errors[index] = err;
        try {
          options.onAttemptError?.(err, index);
        } catch {}
        if (settled) return;
        if (failedCount >= attempts.length) {
          failAll('all-failed', 'all dial attempts failed');
          return;
        }
        // 当前在途尝试全部失败时不等剩余错峰，立刻拉起下一路
        if (inflightCount === 0) {
          const next = nextUnstartedIndex();
          if (next !== -1) launch(next);
        }
      };

      if (attempt.timeoutMs !== undefined && attempt.timeoutMs >= 0) {
        const t = setTimeout(() => {
          attemptTimers.delete(index);
          if (settled || attemptSettled) return;
          if (!ctrl.signal.aborted) ctrl.abort();
          onAttemptFail(
            new HedgedDialError(
              'deadline',
              `attempt ${attempt.id ?? index} timed out after ${attempt.timeoutMs}ms`
            )
          );
        }, attempt.timeoutMs);
        attemptTimers.set(index, t);
      }

      let promise: Promise<T>;
      try {
        promise = attempt.dial(ctrl.signal);
      } catch (err) {
        onAttemptFail(err);
        return;
      }

      promise.then(
        (value) => {
          if (settled || attemptSettled || ctrl.signal.aborted) {
            safeDiscard(value, index);
            return;
          }
          attemptSettled = true;
          settled = true;
          onAttemptDone();
          cleanup(index);
          resolve({
            value,
            attemptIndex: index,
            ...(attempt.id !== undefined ? { attemptId: attempt.id } : {}),
            startedCount,
          });
        },
        (err) => {
          onAttemptFail(err);
        }
      );
    };

    options.signal?.addEventListener('abort', onOuterAbort, { once: true });

    deadlineTimer = setTimeout(() => {
      failAll('deadline', `dial exceeded deadline of ${deadlineMs}ms`);
    }, deadlineMs);

    for (let i = 0; i < attempts.length; i += 1) {
      const delay = Math.max(0, attempts[i].delayMs ?? i * staggerMs);
      if (delay === 0) {
        launch(i);
      } else {
        const timer = setTimeout(() => {
          launchTimers.delete(i);
          launch(i);
        }, delay);
        launchTimers.set(i, timer);
      }
    }
  });
}
