/**
 * 持久化发送发件箱（Per-Device + Per-Session，localStorage 落盘）：
 * - 手机离线发送或在途断连/强杀 App 时消息不会丢失，重启或重连后按 FIFO 顺序自动补发；
 * - 携带稳定 clientMsgId，配合桌面端幂等表保证重发绝不产生重复用户回合；
 * - 未发出的消息绝不悄悄丢弃：超过 7 天转为失败等用户处理，条数满了拒收新消息并报错；
 * - 完整负载（含图片）始终留在内存里供本次发送；落盘有体积上限，放不下的重启后转为失败，不会只发文字；
 * - 支持重试退避与上限，失败条目暴露给 UI 手动重试或丢弃。
 */

export type OutboxStatus = 'pending' | 'sending' | 'failed';

export interface OutboxEntry {
  readonly clientMsgId: string;
  readonly sessionId: string;
  readonly text: string;
  createdAt: number;
  status: OutboxStatus;
  attempts: number;
  lastError?: string;
  readonly channel?: string;
  readonly payload?: string;
  nextRetryAt?: number;
  /** 落盘时完整负载放不下（如带图片）：重启后只剩文字 */
  incomplete?: true;
}

export interface OutboxEnqueueInput {
  readonly clientMsgId?: string;
  readonly sessionId: string;
  readonly text: string;
  readonly channel?: string;
  readonly payload?: string;
}

export type OutboxSendResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string; readonly retryable?: boolean };

export interface OutboxFlushSummary {
  readonly sent: number;
  readonly failed: number;
  readonly deferred: number;
  readonly remaining: number;
}

export interface OutboxCounts {
  readonly total: number;
  readonly pending: number;
  readonly sending: number;
  readonly failed: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SendOutboxOptions {
  readonly storage?: StorageLike | null;
  readonly now?: () => number;
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxEntryPayloadBytes?: number;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: (attempt: number) => number;
  readonly generateId?: () => string;
}

export const OUTBOX_STORAGE_PREFIX = 'enso-phone-outbox:';
export const OUTBOX_TTL_MS = 7 * 24 * 60 * 60_000;
export const OUTBOX_MAX_ENTRIES = 100;
export const OUTBOX_MAX_BYTES = 256 * 1024;
export const OUTBOX_MAX_ENTRY_PAYLOAD_BYTES = 64 * 1024;
export const OUTBOX_MAX_ATTEMPTS = 5;
const EXPIRED_ERROR = '超过 7 天未能发送';
const INCOMPLETE_ERROR = '附件未能保存，重试只会发送文字';

export function outboxStorageKey(pairId: string): string {
  return `${OUTBOX_STORAGE_PREFIX}${pairId}`;
}

export function defaultOutboxRetryDelayMs(attempt: number): number {
  if (attempt <= 0) return 0;
  return Math.min(30_000, 1_000 * 2 ** (attempt - 1));
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function defaultGenerateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 从远程桌面 invoke 负载中提取 agent:prompt / agent:steer 的会话、正文与 deliveryId */
export function parseOutboxPromptPayload(payload: string): {
  sessionId: string;
  text: string;
  deliveryId?: string;
} | null {
  try {
    const parsed: unknown = JSON.parse(payload);
    if (!Array.isArray(parsed)) return null;
    const sessionId = parsed[0];
    const text = parsed[1];
    if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
    if (typeof text !== 'string') return null;
    const rawDeliveryId = parsed[3];
    const deliveryId =
      typeof rawDeliveryId === 'string' &&
      rawDeliveryId.length > 0 &&
      rawDeliveryId.length <= 64 &&
      /^[\w-]+$/.test(rawDeliveryId)
        ? rawDeliveryId
        : undefined;
    return {
      sessionId: sessionId.trim(),
      text,
      ...(deliveryId ? { deliveryId } : {}),
    };
  } catch {
    return null;
  }
}

/** 构造重放用的 JSON args：优先用原负载；只有用户对丢了附件的条目按重试时才退化为纯文本 */
export function buildOutboxReplayPayload(entry: OutboxEntry): string {
  if (entry.payload) return entry.payload;
  return JSON.stringify([entry.sessionId, entry.text, { $enso: 'undef' }, entry.clientMsgId]);
}

function isValidStatus(value: unknown): value is OutboxStatus {
  return value === 'pending' || value === 'sending' || value === 'failed';
}

function cloneEntry(entry: OutboxEntry): OutboxEntry {
  return { ...entry };
}

function sanitizeStoredEntry(raw: unknown): OutboxEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.clientMsgId !== 'string' ||
    r.clientMsgId.length === 0 ||
    r.clientMsgId.length > 64 ||
    typeof r.sessionId !== 'string' ||
    r.sessionId.length === 0 ||
    typeof r.text !== 'string' ||
    typeof r.createdAt !== 'number' ||
    !Number.isFinite(r.createdAt) ||
    !isValidStatus(r.status) ||
    typeof r.attempts !== 'number' ||
    !Number.isInteger(r.attempts) ||
    r.attempts < 0
  ) {
    return null;
  }
  // 上一次进程崩溃/强杀留下的 sending 状态在启动加载时恢复为 pending，确保能重新投递
  const incomplete = r.incomplete === true;
  const status: OutboxStatus = incomplete
    ? 'failed'
    : r.status === 'sending'
      ? 'pending'
      : r.status;
  const lastError =
    typeof r.lastError === 'string' && r.lastError
      ? r.lastError
      : incomplete
        ? INCOMPLETE_ERROR
        : undefined;
  return {
    clientMsgId: r.clientMsgId,
    sessionId: r.sessionId,
    text: r.text,
    createdAt: r.createdAt,
    status,
    attempts: r.attempts,
    ...(lastError ? { lastError } : {}),
    ...(typeof r.channel === 'string' && r.channel ? { channel: r.channel } : {}),
    ...(typeof r.payload === 'string' && r.payload ? { payload: r.payload } : {}),
    ...(typeof r.nextRetryAt === 'number' && Number.isFinite(r.nextRetryAt)
      ? { nextRetryAt: r.nextRetryAt }
      : {}),
    ...(incomplete ? { incomplete: true as const } : {}),
  };
}

export class SendOutbox {
  private readonly storageKey: string;
  private readonly storage: StorageLike | null;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxEntryPayloadBytes: number;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: (attempt: number) => number;
  private readonly generateId: () => string;

  private entries: OutboxEntry[] = [];
  private listeners = new Set<(entries: readonly OutboxEntry[]) => void>();
  private flushing = false;
  private flushAgain = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFlushSender: ((entry: OutboxEntry) => Promise<OutboxSendResult>) | null = null;
  private lastFlushIsOnline: (() => boolean) | undefined;

  constructor(
    readonly pairId: string,
    options: SendOutboxOptions = {}
  ) {
    this.storageKey = outboxStorageKey(pairId);
    this.storage = options.storage === undefined ? defaultStorage() : options.storage;
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? OUTBOX_TTL_MS;
    this.maxEntries = Math.max(1, options.maxEntries ?? OUTBOX_MAX_ENTRIES);
    this.maxBytes = Math.max(1024, options.maxBytes ?? OUTBOX_MAX_BYTES);
    this.maxEntryPayloadBytes = Math.max(
      512,
      options.maxEntryPayloadBytes ?? OUTBOX_MAX_ENTRY_PAYLOAD_BYTES
    );
    this.maxAttempts = Math.max(1, options.maxAttempts ?? OUTBOX_MAX_ATTEMPTS);
    this.retryDelayMs = options.retryDelayMs ?? defaultOutboxRetryDelayMs;
    this.generateId = options.generateId ?? defaultGenerateId;
    this.load();
  }

  private load(): void {
    if (!this.storage) return;
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(this.storageKey);
    } catch {
      return;
    }
    if (!raw) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(parsed)) return;
    const seen = new Set<string>();
    const loaded: OutboxEntry[] = [];
    let dirty = false;
    for (const item of parsed) {
      const entry = sanitizeStoredEntry(item);
      if (!entry || seen.has(entry.clientMsgId)) {
        dirty = true;
        continue;
      }
      if ((item as { status?: unknown }).status === 'sending') dirty = true;
      seen.add(entry.clientMsgId);
      loaded.push(entry);
    }
    this.entries = loaded;
    const expired = this.expireInternal();
    if (dirty || expired > 0) this.persist();
  }

  /** 过期的待发消息转为失败，由用户决定重试或丢弃；失败条目再放一个周期后清掉 */
  private expireInternal(): number {
    const now = this.now();
    let changed = 0;
    for (const entry of this.entries) {
      if (entry.status !== 'pending' || entry.createdAt >= now - this.ttlMs) continue;
      entry.status = 'failed';
      entry.lastError = EXPIRED_ERROR;
      delete entry.nextRetryAt;
      changed += 1;
    }
    const before = this.entries.length;
    this.entries = this.entries.filter(
      (e) => e.status !== 'failed' || e.createdAt >= now - 2 * this.ttlMs
    );
    return changed + before - this.entries.length;
  }

  /** 在体积预算内从最早的条目起落盘；放不下的先去掉完整负载，再放不下就只留在内存里 */
  private serialize(budget: number): string {
    const parts: string[] = [];
    let size = 2;
    for (const entry of this.entries) {
      const { payload, ...rest } = entry;
      const variants = [
        ...(payload === undefined || payload.length <= this.maxEntryPayloadBytes ? [entry] : []),
        ...(payload === undefined ? [] : [{ ...rest, incomplete: true }]),
      ];
      for (const variant of variants) {
        const json = JSON.stringify(variant);
        if (size + json.length + 1 > budget) continue;
        parts.push(json);
        size += json.length + 1;
        break;
      }
    }
    return `[${parts.join(',')}]`;
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      if (this.entries.length === 0) {
        this.storage.removeItem(this.storageKey);
        return;
      }
    } catch {
      return;
    }
    // 存储配额紧张时缩小落盘体积重试；内存里的条目不动，本次运行仍会全部发出
    for (let budget = this.maxBytes; budget >= 1024; budget = Math.floor(budget / 2)) {
      try {
        this.storage.setItem(this.storageKey, this.serialize(budget));
        return;
      } catch {}
    }
  }

  private notify(): void {
    const snapshot = this.list();
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot);
      } catch {}
    }
  }

  subscribe(listener: (entries: readonly OutboxEntry[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  list(sessionId?: string): OutboxEntry[] {
    const items =
      sessionId === undefined
        ? this.entries
        : this.entries.filter((e) => e.sessionId === sessionId);
    return items.map(cloneEntry);
  }

  get(clientMsgId: string): OutboxEntry | undefined {
    const found = this.entries.find((e) => e.clientMsgId === clientMsgId);
    return found ? cloneEntry(found) : undefined;
  }

  counts(sessionId?: string): OutboxCounts {
    let pending = 0;
    let sending = 0;
    let failed = 0;
    for (const entry of this.entries) {
      if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
      if (entry.status === 'pending') pending += 1;
      else if (entry.status === 'sending') sending += 1;
      else failed += 1;
    }
    return { total: pending + sending + failed, pending, sending, failed };
  }

  prune(): number {
    const changed = this.expireInternal();
    if (changed > 0) {
      this.persist();
      this.notify();
    }
    return changed;
  }

  /** 条数已满时抛错：由调用方把内容退回输入框，不挤掉还没发出的旧消息 */
  enqueue(input: OutboxEnqueueInput): OutboxEntry {
    this.expireInternal();
    const clientMsgId = input.clientMsgId?.trim() || this.generateId();
    const existing = this.entries.find((e) => e.clientMsgId === clientMsgId);
    if (existing && existing.status !== 'failed') return cloneEntry(existing);
    // 同一条失败后又由页面重新发起：以这次的内容为准
    if (existing) this.entries = this.entries.filter((e) => e !== existing);
    if (this.entries.length >= this.maxEntries) {
      throw new Error('待发送消息已满，请联网发送或在设备抽屉里清理后再试');
    }

    const entry: OutboxEntry = {
      clientMsgId,
      sessionId: input.sessionId,
      text: input.text,
      createdAt: this.now(),
      status: 'pending',
      attempts: 0,
      ...(input.channel ? { channel: input.channel } : {}),
      ...(input.payload ? { payload: input.payload } : {}),
    };
    this.entries.push(entry);
    this.persist();
    this.notify();
    return cloneEntry(entry);
  }

  markSending(clientMsgId: string): OutboxEntry | null {
    const entry = this.entries.find((e) => e.clientMsgId === clientMsgId);
    if (!entry) return null;
    entry.status = 'sending';
    delete entry.nextRetryAt;
    this.persist();
    this.notify();
    return cloneEntry(entry);
  }

  ack(clientMsgId: string): boolean {
    const index = this.entries.findIndex((e) => e.clientMsgId === clientMsgId);
    if (index === -1) return false;
    this.entries.splice(index, 1);
    this.persist();
    this.notify();
    return true;
  }

  markRetryOrFail(
    clientMsgId: string,
    error: string,
    opts?: { retryable?: boolean; offlineDrop?: boolean }
  ): OutboxEntry | null {
    const entry = this.entries.find((e) => e.clientMsgId === clientMsgId);
    if (!entry) return null;
    entry.lastError = error.slice(0, 200);
    // 链路已断导致的在途失败不消耗重试配额，等下次重连立刻补发
    if (opts?.offlineDrop) {
      entry.status = 'pending';
      delete entry.nextRetryAt;
      this.persist();
      this.notify();
      return cloneEntry(entry);
    }
    entry.attempts += 1;
    if (opts?.retryable === false || entry.attempts >= this.maxAttempts) {
      entry.status = 'failed';
      delete entry.nextRetryAt;
    } else {
      entry.status = 'pending';
      const delay = this.retryDelayMs(entry.attempts);
      entry.nextRetryAt = delay > 0 ? this.now() + delay : undefined;
    }
    this.persist();
    this.notify();
    return cloneEntry(entry);
  }

  retry(clientMsgId: string): OutboxEntry | null {
    const entry = this.entries.find((e) => e.clientMsgId === clientMsgId);
    if (!entry) return null;
    entry.status = 'pending';
    entry.attempts = 0;
    entry.createdAt = this.now();
    delete entry.incomplete;
    delete entry.lastError;
    delete entry.nextRetryAt;
    this.persist();
    this.notify();
    return cloneEntry(entry);
  }

  discard(clientMsgId: string): boolean {
    return this.ack(clientMsgId);
  }

  clear(): void {
    this.clearRetryTimer();
    if (this.entries.length === 0) return;
    this.entries = [];
    this.persist();
    this.notify();
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleNextRetry(): void {
    this.clearRetryTimer();
    if (!this.lastFlushSender) return;
    const now = this.now();
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of this.entries) {
      if (entry.status !== 'pending' || entry.nextRetryAt === undefined) continue;
      if (entry.nextRetryAt < earliest) earliest = entry.nextRetryAt;
    }
    if (!Number.isFinite(earliest)) return;
    const delay = Math.max(0, earliest - now);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      const sender = this.lastFlushSender;
      if (!sender) return;
      void this.flush(sender, { isOnline: this.lastFlushIsOnline });
    }, delay);
  }

  /** 按 FIFO 顺序逐条投递待发条目；并发 flush 自动合并尾随一次 */
  async flush(
    sender: (entry: OutboxEntry) => Promise<OutboxSendResult>,
    opts: { isOnline?: () => boolean } = {}
  ): Promise<OutboxFlushSummary> {
    this.lastFlushSender = sender;
    this.lastFlushIsOnline = opts.isOnline;
    if (this.flushing) {
      this.flushAgain = true;
      return { sent: 0, failed: 0, deferred: 0, remaining: this.entries.length };
    }
    this.flushing = true;
    this.clearRetryTimer();
    let sent = 0;
    let failed = 0;
    let deferred = 0;
    const isOnline = opts.isOnline ?? (() => true);

    try {
      do {
        this.flushAgain = false;
        this.prune();
        const now = this.now();
        // 严格 FIFO：按队列顺序依次处理；若某条正在退避，跳过它并安排定时器，或同会话保序
        const blockedSessions = new Set<string>();
        const candidates = [...this.entries];
        for (const candidate of candidates) {
          if (!isOnline()) break;
          const live = this.entries.find((e) => e.clientMsgId === candidate.clientMsgId);
          if (!live) continue;
          // 失败的条目等用户处理，不拦住同会话后面的消息
          if (live.status !== 'pending') continue;
          if (blockedSessions.has(live.sessionId)) {
            deferred += 1;
            continue;
          }
          if (live.nextRetryAt !== undefined && live.nextRetryAt > now) {
            blockedSessions.add(live.sessionId);
            deferred += 1;
            continue;
          }

          this.markSending(live.clientMsgId);
          let result: OutboxSendResult;
          try {
            result = await sender(cloneEntry(live));
          } catch (err) {
            result = {
              ok: false,
              retryable: true,
              error: err instanceof Error ? err.message : String(err),
            };
          }

          if (result.ok) {
            this.ack(live.clientMsgId);
            sent += 1;
          } else {
            const offlineDrop = !isOnline() && result.retryable !== false;
            const updated = this.markRetryOrFail(live.clientMsgId, result.error, {
              retryable: result.retryable,
              offlineDrop,
            });
            if (updated?.status === 'failed') {
              failed += 1;
            } else {
              deferred += 1;
              blockedSessions.add(live.sessionId);
            }
            if (offlineDrop) break;
          }
        }
      } while (this.flushAgain && isOnline());
    } finally {
      this.flushing = false;
      if (isOnline()) this.scheduleNextRetry();
    }

    return { sent, failed, deferred, remaining: this.entries.length };
  }

  dispose(): void {
    this.clearRetryTimer();
    this.lastFlushSender = null;
    this.lastFlushIsOnline = undefined;
    this.listeners.clear();
  }
}
