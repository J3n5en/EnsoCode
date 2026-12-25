/**
 * 桌面端远端消息幂等去重表（按 pairId + clientMsgId，有界 LRU + TTL）：
 * 手机在发送中途断连或强杀重启后，Outbox 会携同一 clientMsgId 重发（换了新的 cid/req id）。
 * - 正在处理中的同键并发请求合并复用同一执行结果，不重复投递；
 * - 已成功投递的请求在 TTL 窗口内直接返回缓存结果，避免重复生成用户回合；
 * - 已送达的键落盘：手机发件箱会保留消息 7 天以上，桌面重启后重发也不能再执行一遍；
 * - 抛错或显式返回 { ok: false } 的失败结果不固化为已投递，允许后续合法重试。
 */

export const DEFAULT_IDEMPOTENCY_MAX_ENTRIES = 2048;
/** 必须长于手机发件箱保留消息的时间（7 天，过期后手动重试会再续） */
export const DEFAULT_IDEMPOTENCY_TTL_MS = 30 * 24 * 60 * 60_000;

interface CachedResult<T> {
  readonly data: T;
  readonly at: number;
}

export interface IdempotencyCacheOptions {
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
  /** 已送达键的落盘位置；不给则只在内存里去重 */
  readonly store?: {
    load(): unknown;
    save(entries: readonly (readonly [key: string, at: number])[]): void;
  };
}

function isFailedActionResult(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { ok?: unknown }).ok === false
  );
}

export class RemoteIdempotencyCache {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly store: IdempotencyCacheOptions['store'];
  private readonly completed = new Map<string, CachedResult<unknown>>();
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(options: IdempotencyCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_IDEMPOTENCY_MAX_ENTRIES);
    this.ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS);
    this.now = options.now ?? Date.now;
    this.store = options.store;
    this.restore();
  }

  private restore(): void {
    let saved: unknown;
    try {
      saved = this.store?.load();
    } catch {}
    if (!Array.isArray(saved)) return;
    for (const item of saved) {
      if (!Array.isArray(item) || typeof item[0] !== 'string' || !Number.isFinite(item[1]))
        continue;
      this.completed.set(item[0], { data: { ok: true }, at: item[1] });
    }
  }

  private save(): void {
    try {
      this.store?.save([...this.completed].map(([k, entry]) => [k, entry.at] as const));
    } catch (error) {
      console.warn('[remote] failed to save delivered message ids', error);
    }
  }

  private key(pairId: string, clientMsgId: string): string {
    return `${pairId}\u0000${clientMsgId}`;
  }

  private pruneExpired(currentTime: number): void {
    for (const [k, entry] of this.completed) {
      if (currentTime - entry.at > this.ttlMs) {
        this.completed.delete(k);
      }
    }
  }

  private recordCompleted(k: string, data: unknown): void {
    const currentTime = this.now();
    this.pruneExpired(currentTime);
    this.completed.delete(k);
    this.completed.set(k, { data, at: currentTime });
    while (this.completed.size > this.maxEntries) {
      const oldest = this.completed.keys().next().value;
      if (oldest === undefined) break;
      this.completed.delete(oldest);
    }
    this.save();
  }

  async execute<T>(
    pairId: string,
    clientMsgId: string,
    run: () => Promise<T>
  ): Promise<{ data: T; deduplicated: boolean }> {
    const k = this.key(pairId, clientMsgId);
    const currentTime = this.now();
    const cached = this.completed.get(k);
    if (cached) {
      if (currentTime - cached.at <= this.ttlMs) {
        // LRU touch
        this.completed.delete(k);
        this.completed.set(k, cached);
        return { data: cached.data as T, deduplicated: true };
      }
      this.completed.delete(k);
    }

    const pending = this.inflight.get(k);
    if (pending) {
      return { data: (await pending) as T, deduplicated: true };
    }

    const task = run().then((result) => {
      if (!isFailedActionResult(result)) {
        this.recordCompleted(k, result);
      }
      return result;
    });
    let tracked: Promise<T> | undefined;
    tracked = task.finally(() => {
      if (this.inflight.get(k) === tracked) {
        this.inflight.delete(k);
      }
    });

    this.inflight.set(k, tracked);
    return { data: await tracked, deduplicated: false };
  }

  clearPair(pairId: string): void {
    const prefix = `${pairId}\u0000`;
    for (const k of [...this.completed.keys()]) {
      if (k.startsWith(prefix)) this.completed.delete(k);
    }
    this.save();
  }

  clear(): void {
    this.completed.clear();
    this.inflight.clear();
  }

  get size(): number {
    return this.completed.size;
  }
}
