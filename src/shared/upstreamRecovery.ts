import {
  GOOGLE_AI_ULTRA_MONTHLY_QUOTA_ERROR_KEY,
  matchGoogleAiUltraMonthlyQuotaError,
} from './providers/googleAiUltra';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export type UpstreamErrorKind = 'transient' | 'quota' | 'permanent';

export type UpstreamPermanentReason = 'ip-blocked' | 'auth' | 'model' | 'bad-request' | 'unknown';

export interface UpstreamErrorInput {
  error?: string;
  statusCode?: number;
  retryExhausted?: boolean;
}

export interface UpstreamErrorClassification {
  kind: UpstreamErrorKind;
  reason: string;
  /** 面向用户的简短建议（i18n key 或可读文案） */
  hint?: string;
  /** 配额错误附带的重置时间戳（epoch ms） */
  resetAt?: number;
}

export interface GoalUpstreamRetry {
  reason: 'upstream';
  kind: 'transient' | 'quota';
  provider: string;
  attempt: number;
  since: number;
  at: number;
  lastError: string;
  resetAt?: number;
}

export type ProviderHealthState = 'ok' | 'degraded' | 'probing';

export interface ProviderHealthSnapshot {
  provider: string;
  /** 用户可读的供应商名（设置里的 name / 订阅账号标签）；Main 出口处填，可能缺失 */
  providerName?: string;
  state: Exclude<ProviderHealthState, 'ok'>;
  since: number;
  errorKind: 'transient' | 'quota';
  lastError: string;
  probingWaiterId?: string;
  waitingCount: number;
  nextProbeAt?: number;
}

/** 瞬态退避：1、2、5、10、15 分钟，之后维持 15 分钟 */
export const TRANSIENT_BACKOFF_MS = [
  1 * MINUTE_MS,
  2 * MINUTE_MS,
  5 * MINUTE_MS,
  10 * MINUTE_MS,
  15 * MINUTE_MS,
] as const;

/** 瞬态错误总退避上限：6 小时 */
export const TRANSIENT_MAX_WINDOW_MS = 6 * HOUR_MS;

/** 普通会话配额错误无显式重置时间时的渐进退避：5、15、45 分钟 */
export const QUOTA_BACKOFF_MS = [5 * MINUTE_MS, 15 * MINUTE_MS, 45 * MINUTE_MS] as const;

/** 默认配额渐进退避（兼容既有 30 分钟首探约定，后续递增至 45 / 60 分钟） */
export const QUOTA_DEFAULT_BACKOFF_MS = [30 * MINUTE_MS, 45 * MINUTE_MS, 60 * MINUTE_MS] as const;

/** 配额错误默认首探间隔：30 分钟 */
export const QUOTA_RETRY_INTERVAL_MS = 30 * MINUTE_MS;

/** 无显式重置时间时配额错误总退避上限：24 小时 */
export const QUOTA_MAX_WINDOW_MS = 24 * HOUR_MS;

/** 已知显式重置时间（如周/月配额）时的安全退避上限：35 天 */
export const QUOTA_EXPLICIT_RESET_MAX_WINDOW_MS = 35 * 24 * HOUR_MS;

/** Provider 给出重置时间时额外留 30 秒缓冲，避免时钟偏差 */
export const QUOTA_RESET_BUFFER_MS = 30_000;

/** 待派发 / 排队启动瞬态失败最多重试 5 次 */
export const PENDING_DISPATCH_MAX_RETRIES = 5;
export const PENDING_DISPATCH_BACKOFF_MS = [
  30_000,
  1 * MINUTE_MS,
  2 * MINUTE_MS,
  5 * MINUTE_MS,
  10 * MINUTE_MS,
] as const;

const QUOTA_PATTERNS: readonly RegExp[] = [
  /\b(?:weekly|daily|monthly|hourly)\s+usage\s+limit(?:\s+exceeded|\s+reached)?\b/i,
  /\busage[_\s-]+limit(?:[_\s-]+(?:exceeded|reached))?\b/i,
  /\binsufficient[_\s-]+quota\b/i,
  /\b(?:exceeded\s+your\s+current\s+quota|quota[_\s-]+exceeded)\b/i,
  /\bbilling[_\s-]+(?:hard[_\s-]+limit|not[_\s-]+active|limit|error)\b/i,
  /\b(?:credit\s+balance\s+is\s+too\s+low|out\s+of\s+credits?|payment\s+required)\b/i,
  /余额不足/,
  /额度已用完/,
  /配额已用尽/,
  /配额已用完/,
  /超出配额/,
  /配额不足/,
  /额度不足/,
  /超出(?:使用)?限额/,
];

const RATE_LIMIT_PATTERNS: readonly RegExp[] = [
  /\btoo\s+many\s+requests\b/i,
  /\brate[_\s-]+limit(?:ed|\s+exceeded)?\b/i,
  /\bthrottl(?:ed|ing)\b/i,
  /请求过于频繁/,
];

const IP_BLOCKED_PATTERNS: readonly RegExp[] = [
  /\byour\s+ip\b[^\n]{0,80}\b(?:recorded|blocked|banned|restricted|denied|blacklisted)\b/i,
  /\bip(?:\s+address)?\b[^\n]{0,60}\b(?:recorded|blocked|banned|restricted|blacklisted)\b/i,
  /\baccess\s+denied\b[^\n]{0,60}\bip\b/i,
];

const AUTH_PATTERNS: readonly RegExp[] = [
  /\binvalid[_\s-]+api[_\s-]+key\b/i,
  /\bincorrect[_\s-]+api[_\s-]+key\b/i,
  /\bapi[_\s-]+key\s+(?:expired|revoked|invalid|missing)\b/i,
  /\bauthentication[_\s-]+(?:error|failed)\b/i,
  /\bunauthorized\b/i,
  /\binvalid[_\s-]+(?:token|credentials|auth)\b/i,
];

const MODEL_PATTERNS: readonly RegExp[] = [
  /\bmodel[_\s-]+not[_\s-]+found\b/i,
  /\bmodel\b[^.\n]{0,60}\b(?:does\s+not\s+exist|not\s+found|is\s+not\s+supported|unavailable\s+for\s+your)\b/i,
  /\binvalid[_\s-]+model\b/i,
];

const BAD_REQUEST_PATTERNS: readonly RegExp[] = [
  /\binvalid[_\s-]+request[_\s-]+error\b/i,
  /\bcontext[_\s-]+length[_\s-]+exceeded\b/i,
  /\bmaximum\s+context\s+length\b/i,
  /\bprompt\s+is\s+too\s+long\b/i,
  /\bbad\s+request\b/i,
];

const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /\bno\s+available(?:\s+\w+){0,4}\s+accounts?\b/i,
  /\bupstream\s+service\s+temporarily\s+unavailable\b/i,
  /\bservice\s+temporarily\s+unavailable\b/i,
  /\btemporarily\s+unavailable\b/i,
  /\bservice\s+unavailable\b/i,
  /\bbad\s+gateway\b/i,
  /\bgateway\s+timeout\b/i,
  /\binternal\s+server\s+error\b/i,
  /\bserver[_\s-]+error\b/i,
  /\boverloaded(?:[_\s-]+error)?\b/i,
  /\btoo\s+many\s+requests\b/i,
  /\brate[_\s-]+limit(?:ed|\s+exceeded)?\b/i,
  /\bthrottl(?:ed|ing)\b/i,
  /请求过于频繁/,
  /\b(?:econnreset|etimedout|econnrefused|enotfound|eai_again|epipe|ehostunreach)\b/i,
  /\bsocket\s+hang\s+up\b/i,
  /\bfetch\s+failed\b/i,
  /\bnetwork\s+error\b/i,
  /\b(?:timed?\s*out|timeout)\b/i,
  /\bstream\s+ended\s+unexpectedly\b/i,
  /\bpremature\s+close\b/i,
  /\bconnection\s+(?:reset|closed|refused|terminated)\b/i,
];

const TRANSIENT_STATUS_CODES = new Set([
  408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529,
]);

const HTTP_STATUS_RE =
  /(?:^|[^\d])(400|401|402|403|404|408|429|500|502|503|504|520|521|522|523|524|529)(?:[^\d]|$)/;

function extractStatusCode(input: UpstreamErrorInput): number | undefined {
  if (typeof input.statusCode === 'number' && Number.isInteger(input.statusCode)) {
    return input.statusCode;
  }
  if (!input.error) return undefined;
  const match = HTTP_STATUS_RE.exec(input.error);
  return match ? Number(match[1]) : undefined;
}

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

function parseResetAt(text: string, now: number): number | undefined {
  const iso =
    /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/i.exec(text);
  if (iso) {
    const parsed = Date.parse(iso[1]!);
    if (Number.isFinite(parsed)) return parsed;
  }
  const compound =
    /\b(?:try\s+again|resets?|available|retry)\s+in\s+(?:(\d+)\s*d\s+(\d+)\s*h|(\d+)\s*h\s+(\d+)\s*m|(\d+)\s*m)\b/i.exec(
      text
    );
  if (compound) {
    if (compound[1] && compound[2]) {
      return now + Number(compound[1]) * 24 * HOUR_MS + Number(compound[2]) * HOUR_MS;
    }
    if (compound[3] && compound[4]) {
      return now + Number(compound[3]) * HOUR_MS + Number(compound[4]) * MINUTE_MS;
    }
    if (compound[5]) return now + Number(compound[5]) * MINUTE_MS;
  }
  const rel =
    /\b(?:try\s+again|resets?|available|retry)\s+in\s+(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)\b/i.exec(
      text
    );
  if (rel) {
    const value = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    if (Number.isFinite(value) && value > 0) {
      const multiplier = unit.startsWith('s')
        ? 1_000
        : unit.startsWith('m')
          ? MINUTE_MS
          : unit.startsWith('h')
            ? HOUR_MS
            : 24 * HOUR_MS;
      return now + value * multiplier;
    }
  }
  // 不带「天」时只认「小时」：「14时30分」是钟点，不是还要等多久
  const zhCompound = /(?:(\d+)\s*天\s*(\d+)\s*(?:小时|时)|(\d+)\s*小时\s*(\d+)\s*分(?:钟)?)/.exec(
    text
  );
  if (zhCompound) {
    if (zhCompound[1] && zhCompound[2]) {
      return now + Number(zhCompound[1]) * 24 * HOUR_MS + Number(zhCompound[2]) * HOUR_MS;
    }
    if (zhCompound[3] && zhCompound[4]) {
      return now + Number(zhCompound[3]) * HOUR_MS + Number(zhCompound[4]) * MINUTE_MS;
    }
  }
  const zhRel = /(\d+)\s*(秒|分钟|分|小时|天)(?:后|之后)/.exec(text);
  if (zhRel) {
    const value = Number(zhRel[1]);
    const unit = zhRel[2]!;
    if (Number.isFinite(value) && value > 0) {
      const multiplier =
        unit === '秒'
          ? 1_000
          : unit === '分钟' || unit === '分'
            ? MINUTE_MS
            : unit === '小时'
              ? HOUR_MS
              : 24 * HOUR_MS;
      return now + value * multiplier;
    }
  }
  return undefined;
}

export function classifyUpstreamError(
  input: UpstreamErrorInput,
  now = Date.now()
): UpstreamErrorClassification {
  const text = input.error?.trim() ?? '';
  const status = extractStatusCode(input);

  const monthly = matchGoogleAiUltraMonthlyQuotaError(text);
  if (monthly) {
    const resetAt = parseResetAt(text, now);
    return {
      kind: 'quota',
      reason: 'google-ai-ultra-monthly-allowance',
      hint: GOOGLE_AI_ULTRA_MONTHLY_QUOTA_ERROR_KEY,
      ...(resetAt !== undefined ? { resetAt } : {}),
    };
  }

  // 1. 先判配额：避免 403 weekly usage limit 或 429 insufficient_quota 被误归为永久/普通瞬态
  if (status === 402 || matchesAny(text, QUOTA_PATTERNS)) {
    const resetAt = parseResetAt(text, now);
    return {
      kind: 'quota',
      reason: status === 402 ? 'payment-required' : 'usage-limit',
      hint: 'Quota exhausted; wait for reset or switch account/model',
      ...(resetAt !== undefined ? { resetAt } : {}),
    };
  }

  // 2. 再判明确永久错误（即使 retryExhausted 也不误重试）
  if (matchesAny(text, IP_BLOCKED_PATTERNS)) {
    return {
      kind: 'permanent',
      reason: 'ip-blocked',
      hint: 'IP restricted by upstream; switch proxy/node or check network egress',
    };
  }
  if (status === 401 || matchesAny(text, AUTH_PATTERNS)) {
    return {
      kind: 'permanent',
      reason: 'auth',
      hint: 'Authentication failed; check your API key or sign in again',
    };
  }
  if (status === 404 || matchesAny(text, MODEL_PATTERNS)) {
    return {
      kind: 'permanent',
      reason: 'model',
      hint: 'Model or endpoint not found; check your model configuration',
    };
  }
  if (status === 400 || matchesAny(text, BAD_REQUEST_PATTERNS)) {
    return {
      kind: 'permanent',
      reason: 'bad-request',
      hint: 'Request rejected by upstream; inspect parameters or context size',
    };
  }
  if (status === 403 && !matchesAny(text, TRANSIENT_PATTERNS)) {
    return {
      kind: 'permanent',
      reason: 'auth',
      hint: 'Access denied by upstream; check permissions, API key, or network node',
    };
  }

  // 3. 瞬态错误：5xx、429、超时、网络断开、No available accounts、pi 重试耗尽
  if (
    (status !== undefined && TRANSIENT_STATUS_CODES.has(status)) ||
    matchesAny(text, TRANSIENT_PATTERNS) ||
    input.retryExhausted === true
  ) {
    return {
      kind: 'transient',
      reason:
        status !== undefined
          ? `http-${status}`
          : input.retryExhausted
            ? 'retry-exhausted'
            : 'transient',
    };
  }

  // 4. 未知错误按永久处理，避免盲目空转
  return {
    kind: 'permanent',
    reason: 'unknown',
    hint: 'Upstream request failed; check provider status and configuration',
  };
}

export function nextUpstreamRetryAt(input: {
  kind: 'transient' | 'quota';
  attempt: number;
  since: number;
  now: number;
  resetAt?: number;
  /** 无显式 resetAt 时的配额渐进退避序列；缺省沿用 QUOTA_DEFAULT_BACKOFF_MS */
  quotaBackoffMs?: readonly number[];
}): number | null {
  const { kind, attempt, since, now, resetAt, quotaBackoffMs } = input;

  if (kind === 'quota') {
    const explicitDeadline = since + QUOTA_EXPLICIT_RESET_MAX_WINDOW_MS;
    if (resetAt !== undefined && resetAt > now) {
      const candidate = resetAt + QUOTA_RESET_BUFFER_MS;
      return candidate <= explicitDeadline ? candidate : null;
    }
    // 无显式未来重置时间时走渐进退避；若刚跨过早先已知的 resetAt，给其后一个 24h 兜底窗口（不超过 35 天总上限）
    const fallbackBase = resetAt !== undefined && resetAt > since ? resetAt : since;
    const deadline = Math.min(fallbackBase + QUOTA_MAX_WINDOW_MS, explicitDeadline);
    if (now >= deadline) return null;
    const schedule =
      quotaBackoffMs && quotaBackoffMs.length > 0 ? quotaBackoffMs : QUOTA_DEFAULT_BACKOFF_MS;
    const idx = Math.max(0, Math.min(attempt - 1, schedule.length - 1));
    const candidate = now + schedule[idx]!;
    return candidate <= deadline ? candidate : null;
  }

  const deadline = since + TRANSIENT_MAX_WINDOW_MS;
  if (now >= deadline) return null;
  const idx = Math.max(0, Math.min(attempt - 1, TRANSIENT_BACKOFF_MS.length - 1));
  const candidate = now + TRANSIENT_BACKOFF_MS[idx]!;
  if (candidate > deadline) return null;
  return candidate;
}

/** 普通会话配额等待计算：无显式重置时间时采用 5m / 15m / 45m 渐进退避 */
export function nextRegularQuotaRetryAt(input: {
  attempt: number;
  since: number;
  now: number;
  resetAt?: number;
}): number | null {
  return nextUpstreamRetryAt({
    kind: 'quota',
    ...input,
    quotaBackoffMs: QUOTA_BACKOFF_MS,
  });
}

/** 普通会话（非 goal）遇到配额耗尽或限流（429 / rate limit）时进入自动等待续跑 */
export function isRegularSessionQuotaWaitable(
  input: UpstreamErrorInput,
  now = Date.now()
): boolean {
  const classified = classifyUpstreamError(input, now);
  if (classified.kind === 'quota') return true;
  if (classified.kind !== 'transient') return false;
  const status = extractStatusCode(input);
  if (status === 429) return true;
  const text = input.error?.trim() ?? '';
  return matchesAny(text, RATE_LIMIT_PATTERNS);
}

export function isUpstreamWaitingSession(
  conversation: { upstreamRetry?: GoalUpstreamRetry } | undefined
): conversation is { upstreamRetry: GoalUpstreamRetry } {
  return conversation?.upstreamRetry?.reason === 'upstream';
}

export function nextPendingRetryDelayMs(attempt: number): number | null {
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > PENDING_DISPATCH_MAX_RETRIES) {
    return null;
  }
  const idx = Math.min(attempt - 1, PENDING_DISPATCH_BACKOFF_MS.length - 1);
  return PENDING_DISPATCH_BACKOFF_MS[idx]!;
}

export function isUpstreamWaitingGoal(
  goal: { status?: string; retry?: GoalUpstreamRetry } | undefined
): goal is { status: 'waiting'; retry: GoalUpstreamRetry } {
  return goal?.status === 'waiting' && goal.retry?.reason === 'upstream';
}

export function parseGoalUpstreamRetry(value: unknown): GoalUpstreamRetry | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  if (row.reason !== 'upstream') return undefined;
  if (row.kind !== 'transient' && row.kind !== 'quota') return undefined;
  if (typeof row.provider !== 'string' || !row.provider) return undefined;
  if (typeof row.attempt !== 'number' || !Number.isInteger(row.attempt) || row.attempt < 1) {
    return undefined;
  }
  if (typeof row.since !== 'number' || !Number.isFinite(row.since)) return undefined;
  if (typeof row.at !== 'number' || !Number.isFinite(row.at)) return undefined;
  if (typeof row.lastError !== 'string') return undefined;
  const resetAt =
    typeof row.resetAt === 'number' && Number.isFinite(row.resetAt) ? row.resetAt : undefined;
  return {
    reason: 'upstream',
    kind: row.kind,
    provider: row.provider,
    attempt: row.attempt,
    since: row.since,
    at: row.at,
    lastError: row.lastError,
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
}

export function formatRetryClock(at: number, now = Date.now()): string {
  const d = new Date(at);
  const pad = (value: number) => String(value).padStart(2, '0');
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  // 周 / 月配额会等好几天：不是今天就带上日期
  return d.toDateString() === new Date(now).toDateString()
    ? clock
    : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock}`;
}

export function upstreamContinuationText(objective: string): string {
  return (
    `<goal-continuation>\nUpstream recovered. Continue working toward the session goal: ${objective}\n` +
    'Inspect what was already completed before the interruption and take the next concrete step without repeating finished side effects. ' +
    'When done call goal_complete with evidence; if blocked call goal_blocked; if waiting on something external call goal_wait.\n</goal-continuation>'
  );
}

/** 普通会话配额/限流恢复后的自动续跑提示 */
export function sessionUpstreamContinuationText(): string {
  return (
    '<upstream-continuation>\n' +
    'Upstream quota or rate limit recovered. Continue the interrupted task from where you stopped without repeating already completed side effects.\n' +
    '</upstream-continuation>'
  );
}
