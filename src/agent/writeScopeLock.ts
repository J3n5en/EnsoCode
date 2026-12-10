import {
  normalizeWriteScopePrefixes,
  writeScopePrefixesOverlap,
  writeScopesOverlap,
} from './writeScope';

export {
  normalizeWriteScopePrefix,
  normalizeWriteScopePrefixes,
  writeScopePrefixesOverlap,
  writeScopesOverlap,
} from './writeScope';

export type WriteScopeLockErrorCode = 'WRITE_SCOPE_LOCK_ABORTED' | 'WRITE_SCOPE_LOCK_TIMEOUT';

export class WriteScopeLockError extends Error {
  readonly code: WriteScopeLockErrorCode;
  readonly prefixes: readonly string[];
  readonly ownerId?: string;

  constructor(
    code: WriteScopeLockErrorCode,
    message: string,
    prefixes: readonly string[],
    ownerId?: string
  ) {
    super(message);
    this.name = 'WriteScopeLockError';
    this.code = code;
    this.prefixes = prefixes;
    this.ownerId = ownerId;
  }
}

export interface WriteScopeLockAcquireOptions {
  /** 允许写入的路径/glob 列表；缺省或为空表示全工作区可写 */
  writeScope?: readonly string[];
  /** 只读子代理不参与互斥，直接并行放行 */
  readOnly?: boolean;
  /** 等待锁期间收到 abort 立即取消排队并释放监听 */
  signal?: AbortSignal;
  /** 等待锁的最大毫秒数；省略表示不设超时 */
  timeoutMs?: number;
  /** 可选调用方标识，用于错误提示与快照观测 */
  ownerId?: string;
}

export interface WriteScopeLease {
  readonly prefixes: readonly string[];
  readonly readOnly: boolean;
  readonly waited: boolean;
  readonly ownerId?: string;
  /** 幂等释放持有的写范围租约，唤醒后续可并行的排队者 */
  release(): void;
}

export interface WriteScopeLockSnapshot {
  activeCount: number;
  waitingCount: number;
  activeScopes: readonly (readonly string[])[];
}

interface ActiveLease {
  readonly prefixes: readonly string[];
  readonly ownerId?: string;
  released: boolean;
}

interface Waiter {
  readonly prefixes: readonly string[];
  readonly ownerId?: string;
  readonly resolve: (lease: WriteScopeLease) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
  settled: boolean;
}

function prefixSetsOverlap(a: readonly string[], b: readonly string[]): boolean {
  for (const left of a) {
    for (const right of b) {
      if (writeScopePrefixesOverlap(left, right)) return true;
    }
  }
  return false;
}

function formatPrefixes(prefixes: readonly string[]): string {
  return prefixes.map((prefix) => (prefix === '' ? '*' : prefix)).join(', ');
}

/**
 * 多子代理写范围并发锁：
 * - `readOnly` 永远不阻塞、也不阻塞他人
 * - 规范化后的 `writeScope` 前缀不相交时保持并行
 * - 重叠的写范围按 FIFO 排队串行，避免宽范围写入者饥饿
 * - 支持 `AbortSignal` 与 `timeoutMs` 取消等待，并确保异常必释放
 */
export class WriteScopeLock {
  private readonly active = new Set<ActiveLease>();
  private readonly waiters: Waiter[] = [];

  acquire(options: WriteScopeLockAcquireOptions = {}): Promise<WriteScopeLease> {
    const { readOnly = false, signal, timeoutMs, ownerId } = options;
    if (signal?.aborted) {
      const prefixes = readOnly ? [] : normalizeWriteScopePrefixes(options.writeScope);
      return Promise.reject(
        new WriteScopeLockError(
          'WRITE_SCOPE_LOCK_ABORTED',
          `write scope lock aborted before acquire [${formatPrefixes(prefixes)}]`,
          prefixes,
          ownerId
        )
      );
    }

    if (readOnly) {
      return Promise.resolve({
        prefixes: [],
        readOnly: true,
        waited: false,
        ownerId,
        release: () => {},
      });
    }

    const prefixes = normalizeWriteScopePrefixes(options.writeScope);
    if (this.canGrantNow(prefixes, this.waiters.length)) {
      return Promise.resolve(this.grant(prefixes, ownerId, false));
    }

    if (timeoutMs !== undefined && timeoutMs <= 0) {
      return Promise.reject(
        new WriteScopeLockError(
          'WRITE_SCOPE_LOCK_TIMEOUT',
          `write scope lock timed out immediately for [${formatPrefixes(prefixes)}]`,
          prefixes,
          ownerId
        )
      );
    }

    return new Promise<WriteScopeLease>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        this.removeWaiter(waiter);
        waiter.cleanup();
        this.drain();
        reject(
          new WriteScopeLockError(
            'WRITE_SCOPE_LOCK_ABORTED',
            `write scope lock aborted while waiting for [${formatPrefixes(prefixes)}]`,
            prefixes,
            ownerId
          )
        );
      };

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener('abort', onAbort);
      };

      const waiter: Waiter = {
        prefixes,
        ownerId,
        resolve,
        reject,
        cleanup,
        settled: false,
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          this.removeWaiter(waiter);
          waiter.cleanup();
          this.drain();
          reject(
            new WriteScopeLockError(
              'WRITE_SCOPE_LOCK_TIMEOUT',
              `write scope lock timed out after ${timeoutMs}ms for [${formatPrefixes(prefixes)}]`,
              prefixes,
              ownerId
            )
          );
        }, timeoutMs);
      }

      this.waiters.push(waiter);
    });
  }

  async runExclusive<T>(
    options: WriteScopeLockAcquireOptions,
    fn: (lease: WriteScopeLease) => Promise<T> | T
  ): Promise<T> {
    const lease = await this.acquire(options);
    try {
      return await fn(lease);
    } finally {
      lease.release();
    }
  }

  snapshot(): WriteScopeLockSnapshot {
    const activeScopes: (readonly string[])[] = [];
    for (const lease of this.active) {
      activeScopes.push(lease.prefixes);
    }
    return {
      activeCount: this.active.size,
      waitingCount: this.waiters.length,
      activeScopes,
    };
  }

  private canGrantNow(prefixes: readonly string[], beforeWaiterIndex: number): boolean {
    for (const lease of this.active) {
      if (prefixSetsOverlap(prefixes, lease.prefixes)) return false;
    }
    // 公平性：不越过队头已等待的重叠范围请求，防止宽范围写入者长期饥饿
    for (let i = 0; i < beforeWaiterIndex; i++) {
      const earlier = this.waiters[i];
      if (earlier && !earlier.settled && prefixSetsOverlap(prefixes, earlier.prefixes)) {
        return false;
      }
    }
    return true;
  }

  private grant(
    prefixes: readonly string[],
    ownerId: string | undefined,
    waited: boolean
  ): WriteScopeLease {
    const activeLease: ActiveLease = {
      prefixes,
      ownerId,
      released: false,
    };
    this.active.add(activeLease);
    return {
      prefixes,
      readOnly: false,
      waited,
      ownerId,
      release: () => {
        if (activeLease.released) return;
        activeLease.released = true;
        this.active.delete(activeLease);
        this.drain();
      },
    };
  }

  private removeWaiter(target: Waiter): void {
    const index = this.waiters.indexOf(target);
    if (index >= 0) this.waiters.splice(index, 1);
  }

  private drain(): void {
    let index = 0;
    while (index < this.waiters.length) {
      const waiter = this.waiters[index];
      if (!waiter || waiter.settled) {
        this.waiters.splice(index, 1);
        continue;
      }
      if (!this.canGrantNow(waiter.prefixes, index)) {
        index += 1;
        continue;
      }
      waiter.settled = true;
      this.waiters.splice(index, 1);
      waiter.cleanup();
      const lease = this.grant(waiter.prefixes, waiter.ownerId, true);
      waiter.resolve(lease);
    }
  }
}

export { writeScopesOverlap as areWriteScopesOverlapping };
