import { createHash } from 'node:crypto';
import {
  type Api,
  type AssistantMessage,
  createAssistantMessageEventStream,
  type Model,
  type Provider,
  type ProviderRequestOptions,
} from '@earendil-works/pi-ai';
import { classifyCodexPoolFailure } from '@shared/oauthAccountPool';
import type { ProviderProxyConfig } from '@shared/providers/providerProxy';
import { Agent, type Dispatcher, ProxyAgent } from 'undici';

/** 请求体达到或超过 256 KiB 时自动降级到独立 HTTP/1.1 传输，规避反代 H2 流控窗口过小导致的上传卡死。 */
export const LARGE_REQUEST_HTTP1_THRESHOLD_BYTES = 256 * 1024;
/** 遇到 H2 流控或上传超时后，按 origin 记忆 HTTP/1.1 降级 30 分钟，过期自动恢复。 */
export const HTTP1_ORIGIN_MEMORY_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_REMEMBERED_ORIGINS = 256;

const DEFAULT_MAX_CONCURRENCY = 8;
const DEFAULT_MIN_CONCURRENCY = 1;
const DEFAULT_SUCCESSES_TO_INCREASE = 5;
const DEFAULT_DECREASE_COOLDOWN_MS = 1_000;
const MAX_RETRY_AFTER_MS = 60_000;
const MAX_TRACKED_CREDENTIALS = 256;

const TIMEOUTS = { headersTimeout: 0, bodyTimeout: 0 } as const;
const MAX_HTTP1_PROXY_DISPATCHERS = 16;

// pi-ai 这两个适配器在 fetch 不是 globalThis.fetch 时直接抛错，不能覆盖 options.fetch。
const NATIVE_TRANSPORT_APIS = new Set<string>(['google-generative-ai', 'google-vertex']);

const H2_ERROR_CODES = new Set<string>([
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'ERR_HTTP2_STREAM_ERROR',
  'ERR_HTTP2_SESSION_ERROR',
  'ERR_HTTP2_GOAWAY_SESSION',
  'ERR_HTTP2_STREAM_CANCEL',
  'ERR_HTTP2_INVALID_SESSION',
  'ERR_HTTP2_FLOW_CONTROL',
  'NGHTTP2_FLOW_CONTROL_ERROR',
  'NGHTTP2_ENHANCE_YOUR_CALM',
  'NGHTTP2_INTERNAL_ERROR',
  'ETIMEDOUT',
]);

const H2_CONTEXT_PATTERN = /http\/?2|\bh2\b|nghttp2/i;
const H2_FAILURE_PATTERN =
  /flow.?control|window|stream|goaway|rst_stream|timeout|timed?\s*out|stall|reset|closed|cancel/i;
const DIRECT_UPLOAD_TIMEOUT_PATTERN =
  /flow.?control|window.?size|upload.?timeout|body.?timeout|headers.?timeout|UND_ERR_(?:BODY|HEADERS)_TIMEOUT/i;

const CONCURRENCY_LIMIT_PATTERN =
  /\b429\b|too many concurrent|concurrency.?limit|concurrent.?request|max.?concurrency|rate.?limit|too many requests|overloaded_error|throttl/i;

export function normalizeOrigin(input: string | URL | undefined): string | undefined {
  if (!input) return undefined;
  try {
    const url = input instanceof URL ? input : new URL(input);
    if (!url.origin || url.origin === 'null') return undefined;
    return url.origin.toLowerCase();
  } catch {
    return undefined;
  }
}

function readHeaderValue(headers: unknown, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  if (Array.isArray(headers)) {
    // undici raw headers: [k1, v1, k2, v2, ...] 或 [[k, v], ...]
    if (headers.length > 0 && Array.isArray(headers[0])) {
      for (const entry of headers) {
        if (
          Array.isArray(entry) &&
          typeof entry[0] === 'string' &&
          entry[0].toLowerCase() === target &&
          typeof entry[1] === 'string'
        ) {
          return entry[1];
        }
      }
      return undefined;
    }
    for (let i = 0; i + 1 < headers.length; i += 2) {
      const k = headers[i];
      const v = headers[i + 1];
      if (typeof k === 'string' && k.toLowerCase() === target && typeof v === 'string') {
        return v;
      }
    }
    return undefined;
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
      if (k.toLowerCase() !== target) continue;
      if (typeof v === 'string') return v;
      if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
    }
  }
  return undefined;
}

/** 估算请求体 UTF-8 / 二进制字节数；流式未知长度时回退到 content-length 头。 */
export function estimateBodyBytes(body: unknown, headers?: unknown): number | undefined {
  if (body === null || body === undefined) return 0;
  if (typeof body === 'string') return Buffer.byteLength(body, 'utf8');
  if (Buffer.isBuffer(body)) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (typeof Blob !== 'undefined' && body instanceof Blob) return body.size;
  if (body instanceof URLSearchParams) return Buffer.byteLength(body.toString(), 'utf8');
  const contentLength = readHeaderValue(headers, 'content-length');
  if (contentLength !== undefined) {
    const parsed = Number.parseInt(contentLength.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

/** 识别 HTTP/2 流控卡死、H2 会话/流错误与上传超时错误（不误伤用户主动 AbortError）。 */
export function isH2FlowControlOrUploadTimeoutError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth++) {
    if (typeof current === 'string') {
      if (
        DIRECT_UPLOAD_TIMEOUT_PATTERN.test(current) ||
        (H2_CONTEXT_PATTERN.test(current) && H2_FAILURE_PATTERN.test(current))
      ) {
        return true;
      }
      return false;
    }
    if (typeof current !== 'object') return false;
    const record = current as {
      name?: unknown;
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (record.name === 'AbortError') return false;
    if (record.name === 'TimeoutError') return true;
    if (typeof record.code === 'string' && H2_ERROR_CODES.has(record.code)) return true;
    if (typeof record.message === 'string') {
      if (
        DIRECT_UPLOAD_TIMEOUT_PATTERN.test(record.message) ||
        (H2_CONTEXT_PATTERN.test(record.message) && H2_FAILURE_PATTERN.test(record.message))
      ) {
        return true;
      }
    }
    current = record.cause;
  }
  return false;
}

export interface Http1DowngradeTrackerOptions {
  thresholdBytes?: number;
  ttlMs?: number;
  maxOrigins?: number;
  now?: () => number;
}

/**
 * 大请求自动降级 HTTP/1.1 与按 origin 记忆（默认 30 分钟 TTL，过期自动恢复）。
 */
export class Http1DowngradeTracker {
  readonly thresholdBytes: number;
  readonly ttlMs: number;
  private readonly maxOrigins: number;
  private readonly now: () => number;
  private readonly origins = new Map<string, number>();

  constructor(options: Http1DowngradeTrackerOptions = {}) {
    this.thresholdBytes = options.thresholdBytes ?? LARGE_REQUEST_HTTP1_THRESHOLD_BYTES;
    this.ttlMs = options.ttlMs ?? HTTP1_ORIGIN_MEMORY_TTL_MS;
    this.maxOrigins = Math.max(1, options.maxOrigins ?? DEFAULT_MAX_REMEMBERED_ORIGINS);
    this.now = options.now ?? Date.now;
  }

  private pruneExpired(now: number): void {
    for (const [origin, expiresAt] of this.origins) {
      if (expiresAt <= now) this.origins.delete(origin);
    }
  }

  isOriginDowngraded(originOrUrl: string | URL | undefined): boolean {
    const origin = normalizeOrigin(originOrUrl);
    if (!origin) return false;
    const expiresAt = this.origins.get(origin);
    if (expiresAt === undefined) return false;
    if (expiresAt <= this.now()) {
      this.origins.delete(origin);
      return false;
    }
    return true;
  }

  shouldUseHttp1(originOrUrl: string | URL | undefined, bodyBytes?: number): boolean {
    if (typeof bodyBytes === 'number' && bodyBytes >= this.thresholdBytes) return true;
    return this.isOriginDowngraded(originOrUrl);
  }

  rememberOrigin(originOrUrl: string | URL | undefined): boolean {
    const origin = normalizeOrigin(originOrUrl);
    if (!origin) return false;
    const now = this.now();
    this.pruneExpired(now);
    this.origins.delete(origin);
    this.origins.set(origin, now + this.ttlMs);
    while (this.origins.size > this.maxOrigins) {
      const oldest = this.origins.keys().next().value;
      if (oldest === undefined) break;
      this.origins.delete(oldest);
    }
    return true;
  }

  recordTransportError(originOrUrl: string | URL | undefined, error: unknown): boolean {
    if (!isH2FlowControlOrUploadTimeoutError(error)) return false;
    return this.rememberOrigin(originOrUrl);
  }

  forgetOrigin(originOrUrl: string | URL | undefined): void {
    const origin = normalizeOrigin(originOrUrl);
    if (origin) this.origins.delete(origin);
  }

  clear(): void {
    this.origins.clear();
  }

  size(): number {
    this.pruneExpired(this.now());
    return this.origins.size;
  }
}

let http1DirectDispatcher: Agent | undefined;
const http1CustomDispatchers = new Map<string, ProxyAgent>();

/** 为单服务商代理提供独立的 HTTP/1.1-only undici dispatcher（allowH2: false）。 */
export function http1ProxyDispatcher(proxy: ProviderProxyConfig): Dispatcher {
  if (proxy.mode === 'none') {
    http1DirectDispatcher ??= new Agent({ ...TIMEOUTS, allowH2: false });
    return http1DirectDispatcher;
  }
  const cached = http1CustomDispatchers.get(proxy.url);
  if (cached) {
    http1CustomDispatchers.delete(proxy.url);
    http1CustomDispatchers.set(proxy.url, cached);
    return cached;
  }
  const agent = new ProxyAgent({ uri: proxy.url, ...TIMEOUTS, allowH2: false });
  http1CustomDispatchers.set(proxy.url, agent);
  if (http1CustomDispatchers.size > MAX_HTTP1_PROXY_DISPATCHERS) {
    const oldest = http1CustomDispatchers.entries().next().value as
      | [string, ProxyAgent]
      | undefined;
    if (oldest) {
      http1CustomDispatchers.delete(oldest[0]);
      void oldest[1].close().catch(() => {});
    }
  }
  return agent;
}

/** 包装 undici DispatchHandler，通过 Proxy 保持私有字段绑定并记录 H2 流控/上传超时错误。 */
export function wrapDispatchHandlerForH2Detection(
  handler: Dispatcher.DispatchHandler,
  origin: string | URL | undefined,
  tracker: Http1DowngradeTracker
): Dispatcher.DispatchHandler {
  if (!origin) return handler;
  return new Proxy(handler, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (prop === 'onResponseError') {
        return (controller: Dispatcher.DispatchController, error: Error) => {
          tracker.recordTransportError(origin, error);
          return value.call(target, controller, error);
        };
      }
      if (prop === 'onError') {
        return (error: Error) => {
          tracker.recordTransportError(origin, error);
          return value.call(target, error);
        };
      }
      return value.bind(target);
    },
  });
}

/** 根据 provider / baseUrl / apiKey 生成稳定的非明文凭据键，供多会话/多子代理共享限流状态。 */
export function deriveCredentialKey(params: {
  credentialKey?: string;
  provider?: string;
  baseUrl?: string;
  apiKey?: string;
}): string {
  const explicit = params.credentialKey?.trim();
  if (explicit) return explicit;
  const scope = params.provider?.trim() || normalizeOrigin(params.baseUrl) || 'default';
  const apiKey = params.apiKey?.trim();
  if (!apiKey) return scope;
  const digest = createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
  return `${scope}:key:${digest}`;
}

/**
 * 硬额度用既有 codex 分类（usage_limit_reached），不用文案。
 * 分类器要求账号 key，这里只借它对响应体的判定，不采用返回的账号。
 */
const USAGE_QUOTA_CLASSIFY_KEY = 'openai-codex';

function isHardUsageQuota(status: number, bodyText: string | undefined): boolean {
  if (!bodyText) return false;
  try {
    return (
      classifyCodexPoolFailure(status, JSON.parse(bodyText), USAGE_QUOTA_CLASSIFY_KEY)?.reason ===
      'quota-exhausted'
    );
  } catch {
    return false;
  }
}

async function responseTextSnippet(response: Response): Promise<string | undefined> {
  try {
    return (await response.clone().text()).slice(0, 2048);
  } catch {
    return undefined;
  }
}

export function isConcurrencyLimitStatus(status: number, bodyText?: string): boolean {
  if (status === 429) return !isHardUsageQuota(status, bodyText);
  if ((status === 503 || status === 529 || status === 400 || status === 403) && bodyText) {
    return CONCURRENCY_LIMIT_PATTERN.test(bodyText);
  }
  return false;
}

export function isConcurrencyLimitError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth++) {
    if (typeof current === 'string') {
      return CONCURRENCY_LIMIT_PATTERN.test(current);
    }
    if (typeof current !== 'object') return false;
    const record = current as {
      status?: unknown;
      statusCode?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (record.status === 429 || record.statusCode === 429) return true;
    if (typeof record.message === 'string' && CONCURRENCY_LIMIT_PATTERN.test(record.message)) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

export function parseRetryAfterMs(headers: unknown, now = Date.now()): number | undefined {
  const msHeader = readHeaderValue(headers, 'retry-after-ms');
  if (msHeader !== undefined) {
    const parsed = Number(msHeader.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.round(parsed));
    }
  }
  const raw = readHeaderValue(headers, 'retry-after');
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1000));
    }
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(timestamp - now)));
  }
  return undefined;
}

export interface ConcurrencyLease {
  readonly credentialKey: string;
  /** 请求成功：推进连续成功计数以探测恢复并发上限，并释放槽位（幂等）。 */
  reportSuccess(): void;
  /** 命中上游 429 / concurrency limit：缩减并发上限、可选冷却，并释放槽位（幂等）。 */
  reportConcurrencyLimit(options?: { retryAfterMs?: number }): void;
  /** 中性释放槽位（如主动取消、非限流错误），不改变当前上限（幂等）。 */
  release(): void;
}

export interface CredentialConcurrencySnapshot {
  limit: number;
  inFlight: number;
  queued: number;
  consecutiveSuccesses: number;
  cooldownUntil: number;
}

export interface CredentialConcurrencyLimiterOptions {
  maxConcurrency?: number;
  minConcurrency?: number;
  initialConcurrency?: number;
  successesToIncrease?: number;
  decreaseCooldownMs?: number;
  maxCredentials?: number;
  now?: () => number;
}

interface Waiter {
  resolve: (lease: ConcurrencyLease) => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface CredentialBucket {
  limit: number;
  inFlight: number;
  consecutiveSuccesses: number;
  lastDecreaseAt: number;
  cooldownUntil: number;
  cooldownTimer?: ReturnType<typeof setTimeout>;
  queue: Waiter[];
}

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Request aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * 按凭据维度的 AIMD 自适应并发限流器：
 * - 上游报 429 / concurrency limit 时本地缩减并发槽位并排队等待（含同波次防抖与可选 Retry-After 冷却）；
 * - 持续成功达到阈值后逐步 +1 探测恢复上限，避免狂刷重试。
 */
export class CredentialConcurrencyLimiter {
  readonly maxConcurrency: number;
  readonly minConcurrency: number;
  readonly initialConcurrency: number;
  readonly successesToIncrease: number;
  private readonly decreaseCooldownMs: number;
  private readonly maxCredentials: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, CredentialBucket>();

  constructor(options: CredentialConcurrencyLimiterOptions = {}) {
    this.minConcurrency = Math.max(
      1,
      Math.floor(options.minConcurrency ?? DEFAULT_MIN_CONCURRENCY)
    );
    this.maxConcurrency = Math.max(
      this.minConcurrency,
      Math.floor(options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY)
    );
    this.initialConcurrency = Math.min(
      this.maxConcurrency,
      Math.max(this.minConcurrency, Math.floor(options.initialConcurrency ?? this.maxConcurrency))
    );
    this.successesToIncrease = Math.max(
      1,
      Math.floor(options.successesToIncrease ?? DEFAULT_SUCCESSES_TO_INCREASE)
    );
    this.decreaseCooldownMs = Math.max(
      0,
      Math.floor(options.decreaseCooldownMs ?? DEFAULT_DECREASE_COOLDOWN_MS)
    );
    this.maxCredentials = Math.max(1, options.maxCredentials ?? MAX_TRACKED_CREDENTIALS);
    this.now = options.now ?? Date.now;
  }

  private getOrCreate(key: string): CredentialBucket {
    let bucket = this.buckets.get(key);
    if (bucket) return bucket;
    this.pruneIdleBuckets();
    bucket = {
      limit: this.initialConcurrency,
      inFlight: 0,
      consecutiveSuccesses: 0,
      lastDecreaseAt: -Infinity,
      cooldownUntil: 0,
      queue: [],
    };
    this.buckets.set(key, bucket);
    return bucket;
  }

  private pruneIdleBuckets(): void {
    if (this.buckets.size < this.maxCredentials) return;
    const now = this.now();
    for (const [key, bucket] of this.buckets) {
      if (
        bucket.inFlight === 0 &&
        bucket.queue.length === 0 &&
        bucket.limit === this.initialConcurrency &&
        bucket.cooldownUntil <= now
      ) {
        if (bucket.cooldownTimer) clearTimeout(bucket.cooldownTimer);
        this.buckets.delete(key);
        if (this.buckets.size < this.maxCredentials) return;
      }
    }
  }

  private createLease(key: string, bucket: CredentialBucket): ConcurrencyLease {
    let settled = false;
    const finish = (outcome: 'success' | 'limit' | 'neutral', retryAfterMs?: number): void => {
      if (settled) return;
      settled = true;
      const observedInFlight = bucket.inFlight;
      bucket.inFlight = Math.max(0, bucket.inFlight - 1);
      if (outcome === 'success') {
        this.applySuccess(bucket);
      } else if (outcome === 'limit') {
        this.applyLimit(bucket, observedInFlight, retryAfterMs);
      }
      this.drain(key, bucket);
    };
    return {
      credentialKey: key,
      reportSuccess: () => finish('success'),
      reportConcurrencyLimit: (opts) => finish('limit', opts?.retryAfterMs),
      release: () => finish('neutral'),
    };
  }

  private applySuccess(bucket: CredentialBucket): void {
    if (bucket.limit >= this.maxConcurrency) {
      bucket.consecutiveSuccesses = 0;
      return;
    }
    bucket.consecutiveSuccesses += 1;
    if (bucket.consecutiveSuccesses >= this.successesToIncrease) {
      bucket.limit = Math.min(this.maxConcurrency, bucket.limit + 1);
      bucket.consecutiveSuccesses = 0;
    }
  }

  private applyLimit(
    bucket: CredentialBucket,
    observedInFlight: number,
    retryAfterMs?: number
  ): void {
    const now = this.now();
    bucket.consecutiveSuccesses = 0;
    if (now - bucket.lastDecreaseAt >= this.decreaseCooldownMs) {
      const basis = observedInFlight > 0 ? Math.min(bucket.limit, observedInFlight) : bucket.limit;
      bucket.limit = Math.max(this.minConcurrency, Math.floor(basis / 2));
      bucket.lastDecreaseAt = now;
    }
    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      const clamped = Math.min(MAX_RETRY_AFTER_MS, Math.round(retryAfterMs));
      bucket.cooldownUntil = Math.max(bucket.cooldownUntil, now + clamped);
    }
  }

  private scheduleCooldownDrain(key: string, bucket: CredentialBucket): void {
    if (bucket.queue.length === 0) {
      if (bucket.cooldownTimer) {
        clearTimeout(bucket.cooldownTimer);
        bucket.cooldownTimer = undefined;
      }
      return;
    }
    const remaining = bucket.cooldownUntil - this.now();
    if (remaining <= 0) return;
    if (bucket.cooldownTimer) clearTimeout(bucket.cooldownTimer);
    bucket.cooldownTimer = setTimeout(() => {
      bucket.cooldownTimer = undefined;
      this.drain(key, bucket);
    }, remaining);
    bucket.cooldownTimer.unref?.();
  }

  private drain(key: string, bucket: CredentialBucket): void {
    const now = this.now();
    if (bucket.cooldownUntil > now) {
      this.scheduleCooldownDrain(key, bucket);
      return;
    }
    if (bucket.cooldownTimer) {
      clearTimeout(bucket.cooldownTimer);
      bucket.cooldownTimer = undefined;
    }
    while (bucket.inFlight < bucket.limit && bucket.queue.length > 0) {
      const waiter = bucket.queue.shift();
      if (!waiter) break;
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      if (waiter.signal?.aborted) {
        waiter.reject(createAbortError(waiter.signal));
        continue;
      }
      bucket.inFlight += 1;
      waiter.resolve(this.createLease(key, bucket));
    }
  }

  /** 同步快路径：当前有空闲槽位且不在冷却期时立即返回租约，否则返回 undefined。 */
  tryAcquire(credentialKey: string): ConcurrencyLease | undefined {
    const bucket = this.getOrCreate(credentialKey);
    if (
      bucket.queue.length === 0 &&
      bucket.inFlight < bucket.limit &&
      bucket.cooldownUntil <= this.now()
    ) {
      bucket.inFlight += 1;
      return this.createLease(credentialKey, bucket);
    }
    return undefined;
  }

  /** 获取并发槽位；若当前已满或处于冷却期则 FIFO 排队等待，支持 AbortSignal 立即退出队列。 */
  acquire(credentialKey: string, signal?: AbortSignal): Promise<ConcurrencyLease> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }
    const immediate = this.tryAcquire(credentialKey);
    if (immediate) return Promise.resolve(immediate);

    const bucket = this.getOrCreate(credentialKey);
    return new Promise<ConcurrencyLease>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal };
      if (signal) {
        const onAbort = () => {
          const idx = bucket.queue.indexOf(waiter);
          if (idx !== -1) bucket.queue.splice(idx, 1);
          if (bucket.queue.length === 0 && bucket.cooldownTimer) {
            clearTimeout(bucket.cooldownTimer);
            bucket.cooldownTimer = undefined;
          }
          reject(createAbortError(signal));
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      bucket.queue.push(waiter);
      this.scheduleCooldownDrain(credentialKey, bucket);
    });
  }

  recordSuccess(credentialKey: string): void {
    const bucket = this.getOrCreate(credentialKey);
    this.applySuccess(bucket);
    this.drain(credentialKey, bucket);
  }

  recordConcurrencyLimit(credentialKey: string, options?: { retryAfterMs?: number }): void {
    const bucket = this.getOrCreate(credentialKey);
    this.applyLimit(bucket, bucket.inFlight, options?.retryAfterMs);
    this.drain(credentialKey, bucket);
  }

  getState(credentialKey: string): CredentialConcurrencySnapshot {
    const bucket = this.buckets.get(credentialKey);
    if (!bucket) {
      return {
        limit: this.initialConcurrency,
        inFlight: 0,
        queued: 0,
        consecutiveSuccesses: 0,
        cooldownUntil: 0,
      };
    }
    return {
      limit: bucket.limit,
      inFlight: bucket.inFlight,
      queued: bucket.queue.length,
      consecutiveSuccesses: bucket.consecutiveSuccesses,
      cooldownUntil: bucket.cooldownUntil,
    };
  }

  reset(credentialKey?: string): void {
    if (credentialKey !== undefined) {
      const bucket = this.buckets.get(credentialKey);
      if (bucket?.cooldownTimer) clearTimeout(bucket.cooldownTimer);
      this.buckets.delete(credentialKey);
      return;
    }
    for (const bucket of this.buckets.values()) {
      if (bucket.cooldownTimer) clearTimeout(bucket.cooldownTimer);
    }
    this.buckets.clear();
  }
}

export const defaultHttp1DowngradeTracker = new Http1DowngradeTracker();
export const defaultCredentialConcurrencyLimiter = new CredentialConcurrencyLimiter();

/**
 * 「大请求自动降级与并发自适应」。缺省关。
 * 关时 provider 流和大请求都走原来的通道，不排队，也不降到 HTTP/1.1。
 */
let networkResilienceEnabled = false;

export function isNetworkResilienceEnabled(): boolean {
  return networkResilienceEnabled;
}

export function setNetworkResilienceEnabled(enabled: boolean): void {
  networkResilienceEnabled = enabled;
}

export function resetHttpResilienceForTests(): void {
  networkResilienceEnabled = false;
  defaultHttp1DowngradeTracker.clear();
  defaultCredentialConcurrencyLimiter.reset();
  if (http1DirectDispatcher) {
    const stale = http1DirectDispatcher;
    http1DirectDispatcher = undefined;
    void stale.close().catch(() => {});
  }
  for (const agent of http1CustomDispatchers.values()) {
    void agent.close().catch(() => {});
  }
  http1CustomDispatchers.clear();
}

export interface ResilientFetchOptions {
  baseFetch?: typeof fetch;
  http1Fetch?: typeof fetch;
  credentialKey?: string;
  http1Tracker?: Http1DowngradeTracker;
  concurrencyLimiter?: CredentialConcurrencyLimiter;
}

function requestUrlOf(input: string | URL | Request): string | undefined {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/**
 * 组合大请求 HTTP/1.1 降级与按凭据自适应并发限流的独立 fetch 适配器。
 */
export function createResilientFetch(options: ResilientFetchOptions = {}): typeof fetch {
  const baseFetch = options.baseFetch ?? globalThis.fetch.bind(globalThis);
  const http1Fetch = options.http1Fetch;
  const tracker = options.http1Tracker ?? defaultHttp1DowngradeTracker;
  const limiter = options.concurrencyLimiter ?? defaultCredentialConcurrencyLimiter;

  return async (input, init) => {
    if (!networkResilienceEnabled) return baseFetch(input, init);
    const url = requestUrlOf(input);
    const body = init?.body !== undefined ? init.body : undefined;
    const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    const bodyBytes = estimateBodyBytes(body, headers);
    const useHttp1 = tracker.shouldUseHttp1(url, bodyBytes);
    const chosenFetch = useHttp1 && http1Fetch ? http1Fetch : baseFetch;

    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const lease = options.credentialKey
      ? await limiter.acquire(options.credentialKey, signal ?? undefined)
      : undefined;

    try {
      const response = await chosenFetch(input, init);
      if (lease) {
        if (response.status === 429 || response.status === 503 || response.status === 529) {
          const bodyText = await responseTextSnippet(response);
          if (isConcurrencyLimitStatus(response.status, bodyText)) {
            lease.reportConcurrencyLimit({ retryAfterMs: parseRetryAfterMs(response.headers) });
          } else {
            lease.release();
          }
        } else if (response.ok) {
          lease.reportSuccess();
        } else {
          lease.release();
        }
      }
      return response;
    } catch (error) {
      if (!useHttp1) tracker.recordTransportError(url, error);
      if (lease) {
        if (isConcurrencyLimitError(error)) lease.reportConcurrencyLimit();
        else lease.release();
      }
      throw error;
    }
  };
}

export interface WithHttpResilienceOptions {
  http1Tracker?: Http1DowngradeTracker;
  concurrencyLimiter?: CredentialConcurrencyLimiter;
  resolveCredentialKey?: (model: Model<Api>, options?: ProviderRequestOptions) => string;
}

interface RequestEvidence {
  concurrencyLimited: boolean;
  retryAfterMs?: number;
}

const resilientStreams = new WeakSet<object>();

/**
 * 包装链的内层 provider。符号可枚举，Object.assign 和对象展开都会拷走它。
 * 展开拷到的链接指向更内一层：providerChainMarked 最多跳过被展开的那一层
 * （漏检，与没有这条链接相同），不会把另一条链判成已标记。
 * 换掉 stream 的包装仍要自己挂上直接内层，避免这次漏检。
 */
export const providerLayerInner = Symbol('enso.providerLayerInner');

export function linkProviderLayer<T extends object>(wrapper: T, inner: object): T {
  Object.defineProperty(wrapper, providerLayerInner, { value: inner, enumerable: true });
  return wrapper;
}

/** 当前 provider 或其内层的 stream / streamSimple 是否已经进过这个标记集。 */
export function providerChainMarked(provider: object, marks: WeakSet<object>): boolean {
  const seen = new Set<object>();
  let current: object | undefined = provider;
  while (current && !seen.has(current)) {
    seen.add(current);
    const layer = current as { stream?: unknown; streamSimple?: unknown };
    if (
      typeof layer.stream === 'function' &&
      typeof layer.streamSimple === 'function' &&
      marks.has(layer.stream) &&
      marks.has(layer.streamSimple)
    ) {
      return true;
    }
    const inner: unknown = (current as { [providerLayerInner]?: unknown })[providerLayerInner];
    current = typeof inner === 'object' && inner !== null ? (inner as object) : undefined;
  }
  return false;
}

function buildFailureAssistantMessage(
  model: Model<Api>,
  aborted: boolean,
  error: unknown
): AssistantMessage {
  return {
    role: 'assistant',
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [],
    timestamp: Date.now(),
    stopReason: aborted ? 'aborted' : 'error',
    errorMessage:
      error instanceof Error ? error.message : aborted ? 'Request aborted' : 'Model stream failed.',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function settleLeaseFromMessage(
  lease: ConcurrencyLease,
  message: AssistantMessage,
  evidence: RequestEvidence
): void {
  if (evidence.concurrencyLimited) {
    lease.reportConcurrencyLimit({ retryAfterMs: evidence.retryAfterMs });
    return;
  }
  if (message.stopReason === 'aborted') {
    lease.release();
    return;
  }
  if (message.stopReason === 'error') {
    if (isConcurrencyLimitError(message.errorMessage)) {
      lease.reportConcurrencyLimit({ retryAfterMs: evidence.retryAfterMs });
    } else {
      lease.release();
    }
    return;
  }
  lease.reportSuccess();
}

/**
 * 为 pi-ai Provider 接入按凭据自适应并发限流与传输错误观测：
 * - 槽位充足时同步快路径透传原 stream，零额外包装；
 * - 命中 429/concurrency limit 后缩减槽位并排队，支持 AbortSignal；
 * - 遵守 Google native transport 约束，不对 google-generative-ai / google-vertex 覆盖 options.fetch。
 */
export function withHttpResilience(
  provider: Provider,
  config: WithHttpResilienceOptions = {}
): Provider {
  if (providerChainMarked(provider, resilientStreams)) {
    return provider;
  }
  const tracker = config.http1Tracker ?? defaultHttp1DowngradeTracker;
  const limiter = config.concurrencyLimiter ?? defaultCredentialConcurrencyLimiter;
  const resolveKey =
    config.resolveCredentialKey ??
    ((model: Model<Api>, options?: ProviderRequestOptions) =>
      deriveCredentialKey({
        provider: model.provider,
        baseUrl: model.baseUrl,
        apiKey: options?.apiKey,
      }));

  const decorateOptions = <T extends ProviderRequestOptions | undefined>(
    model: Model<Api>,
    options: T,
    evidence: RequestEvidence
  ): T => {
    if (NATIVE_TRANSPORT_APIS.has(model.api)) return options;
    const delegateFetch = options?.fetch ?? globalThis.fetch.bind(globalThis);
    const observedFetch: typeof fetch = async (input, init) => {
      const url = requestUrlOf(input);
      try {
        const response = await delegateFetch(input, init);
        if (response.status === 429 || response.status === 503 || response.status === 529) {
          const bodyText = await responseTextSnippet(response);
          if (isConcurrencyLimitStatus(response.status, bodyText)) {
            evidence.concurrencyLimited = true;
            evidence.retryAfterMs = parseRetryAfterMs(response.headers);
          }
        }
        return response;
      } catch (error) {
        tracker.recordTransportError(url, error);
        if (isConcurrencyLimitError(error)) {
          evidence.concurrencyLimited = true;
        }
        throw error;
      }
    };
    return {
      ...options,
      fetch: observedFetch,
    } as T;
  };

  const wrapStream = <M extends Provider['streamSimple']>(invoke: M): M =>
    ((model, context, options) => {
      if (!networkResilienceEnabled) return invoke(model, context, options);
      const key = resolveKey(model, options);
      const evidence: RequestEvidence = { concurrencyLimited: false };
      const immediate = limiter.tryAcquire(key);
      if (immediate) {
        try {
          const inner = invoke(model, context, decorateOptions(model, options, evidence));
          void inner.result().then(
            (message) => settleLeaseFromMessage(immediate, message, evidence),
            (error) => {
              if (evidence.concurrencyLimited || isConcurrencyLimitError(error)) {
                immediate.reportConcurrencyLimit({ retryAfterMs: evidence.retryAfterMs });
              } else {
                immediate.release();
              }
            }
          );
          return inner;
        } catch (error) {
          if (evidence.concurrencyLimited || isConcurrencyLimitError(error)) {
            immediate.reportConcurrencyLimit({ retryAfterMs: evidence.retryAfterMs });
          } else {
            immediate.release();
          }
          throw error;
        }
      }

      const output = createAssistantMessageEventStream();
      void (async () => {
        let lease: ConcurrencyLease | undefined;
        try {
          lease = await limiter.acquire(key, options?.signal);
          const inner = invoke(model, context, decorateOptions(model, options, evidence));
          for await (const event of inner) {
            if (event.type === 'done') {
              settleLeaseFromMessage(lease, event.message, evidence);
            } else if (event.type === 'error') {
              settleLeaseFromMessage(lease, event.error, evidence);
            }
            output.push(event);
          }
          const finalMessage = await inner.result();
          settleLeaseFromMessage(lease, finalMessage, evidence);
          output.end(finalMessage);
        } catch (error) {
          if (lease) {
            if (evidence.concurrencyLimited || isConcurrencyLimitError(error)) {
              lease.reportConcurrencyLimit({ retryAfterMs: evidence.retryAfterMs });
            } else {
              lease.release();
            }
          }
          const aborted = Boolean(
            options?.signal?.aborted || (error instanceof Error && error.name === 'AbortError')
          );
          const message = buildFailureAssistantMessage(model, aborted, error);
          output.push({
            type: 'error',
            reason: aborted ? 'aborted' : 'error',
            error: message,
          });
          output.end(message);
        }
      })();
      return output;
    }) as M;

  const wrapped: Provider = {
    ...provider,
    stream: wrapStream(
      provider.stream.bind(provider) as Provider['streamSimple']
    ) as Provider['stream'],
    streamSimple: wrapStream(provider.streamSimple.bind(provider)),
  };
  linkProviderLayer(wrapped, provider);
  resilientStreams.add(wrapped.stream);
  resilientStreams.add(wrapped.streamSimple);
  return wrapped;
}
