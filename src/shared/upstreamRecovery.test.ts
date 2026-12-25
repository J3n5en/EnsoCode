import { describe, expect, it } from 'vitest';
import {
  classifyUpstreamError,
  formatRetryClock,
  isRegularSessionQuotaWaitable,
  nextPendingRetryDelayMs,
  nextRegularQuotaRetryAt,
  nextUpstreamRetryAt,
  PENDING_DISPATCH_MAX_RETRIES,
  QUOTA_BACKOFF_MS,
  QUOTA_DEFAULT_BACKOFF_MS,
  QUOTA_EXPLICIT_RESET_MAX_WINDOW_MS,
  QUOTA_MAX_WINDOW_MS,
  QUOTA_RESET_BUFFER_MS,
  QUOTA_RETRY_INTERVAL_MS,
  sessionUpstreamContinuationText,
  TRANSIENT_BACKOFF_MS,
  TRANSIENT_MAX_WINDOW_MS,
} from './upstreamRecovery';

const MIN = 60_000;
const HOUR = 60 * MIN;

describe('classifyUpstreamError', () => {
  it('classifies real transient errors including 503 No available accounts and 502', () => {
    expect(classifyUpstreamError({ statusCode: 503, error: 'No available accounts' }).kind).toBe(
      'transient'
    );
    expect(
      classifyUpstreamError({ error: '503 Service Unavailable: No available accounts' }).kind
    ).toBe('transient');
    // 不带 503 状态码的 No available accounts 也必须判瞬态
    expect(classifyUpstreamError({ error: 'No available accounts' }).kind).toBe('transient');
    expect(
      classifyUpstreamError({ error: 'No available ChatGPT OAuth accounts in this activity.' }).kind
    ).toBe('transient');
    expect(
      classifyUpstreamError({
        statusCode: 502,
        error: 'Upstream service temporarily unavailable',
      }).kind
    ).toBe('transient');
    expect(
      classifyUpstreamError({ error: '502 Bad Gateway: Upstream service temporarily unavailable' })
        .kind
    ).toBe('transient');
  });

  it('classifies 5xx, 429, network, timeout, overloaded, and retryExhausted as transient', () => {
    for (const sample of [
      { statusCode: 429, error: 'Rate limit exceeded, please retry later' },
      { error: 'HTTP 429 Too Many Requests' },
      { statusCode: 500, error: 'Internal server error' },
      { statusCode: 504, error: 'Gateway timeout' },
      { error: 'overloaded_error: Overloaded' },
      { error: 'fetch failed: ECONNRESET' },
      { error: 'request timed out after 60000ms (ETIMEDOUT)' },
      { error: 'socket hang up' },
      { error: 'stream ended unexpectedly' },
      { error: 'unknown transient blip', retryExhausted: true },
    ]) {
      expect(classifyUpstreamError(sample).kind, JSON.stringify(sample)).toBe('transient');
    }
  });

  it('classifies real 403 weekly usage limit exceeded and billing/quota errors as quota', () => {
    const weekly = classifyUpstreamError({
      statusCode: 403,
      error: 'weekly usage limit exceeded',
    });
    expect(weekly.kind).toBe('quota');
    expect(weekly.hint).toBeTruthy();

    for (const sample of [
      { error: '403 Forbidden: weekly usage limit exceeded' },
      { error: 'daily usage limit exceeded' },
      { error: 'usage_limit_reached' },
      {
        statusCode: 429,
        error:
          'You exceeded your current quota, please check your plan and billing details (insufficient_quota)',
      },
      { statusCode: 402, error: 'Payment required' },
      { error: 'Your credit balance is too low to access the API' },
      { error: 'billing hard limit has been reached' },
    ]) {
      expect(classifyUpstreamError(sample).kind, JSON.stringify(sample)).toBe('quota');
    }
  });

  it('extracts resetAt when quota error includes ISO timestamp or relative duration', () => {
    const now = Date.parse('2026-05-01T10:00:00Z');
    const iso = classifyUpstreamError(
      {
        statusCode: 403,
        error: 'weekly usage limit exceeded. Resets at 2026-05-01T14:00:00Z',
      },
      now
    );
    expect(iso.kind).toBe('quota');
    expect(iso.resetAt).toBe(Date.parse('2026-05-01T14:00:00Z'));

    const rel = classifyUpstreamError(
      {
        error: 'daily usage limit exceeded, try again in 2 hours',
      },
      now
    );
    expect(rel.kind).toBe('quota');
    expect(rel.resetAt).toBe(now + 2 * HOUR);

    const zhRel = classifyUpstreamError({ error: '配额已用尽，请于 2小时后 重试' }, now);
    expect(zhRel.kind).toBe('quota');
    expect(zhRel.resetAt).toBe(now + 2 * HOUR);
  });

  it('识别中文配额/限流错误文案为 quota，并支持普通会话自动等待判定', () => {
    for (const error of [
      '余额不足，请充值后重试',
      '当前账号额度已用完',
      '本月配额已用尽',
      '请求超出配额限制',
    ]) {
      const classified = classifyUpstreamError({ error });
      expect(classified.kind, error).toBe('quota');
      expect(isRegularSessionQuotaWaitable({ error }), error).toBe(true);
    }

    expect(isRegularSessionQuotaWaitable({ statusCode: 429, error: 'Rate limit exceeded' })).toBe(
      true
    );
    expect(isRegularSessionQuotaWaitable({ statusCode: 500, error: 'Internal server error' })).toBe(
      false
    );
    expect(isRegularSessionQuotaWaitable({ statusCode: 401, error: 'Invalid API key' })).toBe(
      false
    );
    expect(sessionUpstreamContinuationText()).toContain('<upstream-continuation>');
  });

  it('「请求过于频繁」是按分钟的限流：走 1 分钟起的瞬态退避，不当成配额用尽等半小时', () => {
    const input = { statusCode: 429, error: '请求过于频繁，请稍后再试' };
    expect(classifyUpstreamError(input).kind).toBe('transient');
    expect(classifyUpstreamError({ error: input.error }).kind).toBe('transient');
    expect(isRegularSessionQuotaWaitable({ error: input.error })).toBe(true);
  });

  it('钟点写法（14时30分）不当成还要等 14 小时 30 分', () => {
    const now = Date.parse('2026-05-01T06:00:00Z');
    expect(
      classifyUpstreamError({ error: '配额已用尽，将于 14时30分 重置' }, now).resetAt
    ).toBeUndefined();
    expect(classifyUpstreamError({ error: '配额已用尽，3小时20分钟后重置' }, now).resetAt).toBe(
      now + 200 * 60_000
    );
    expect(classifyUpstreamError({ error: '配额已用尽，3天5小时后重置' }, now).resetAt).toBe(
      now + 77 * 60 * 60_000
    );
  });

  it('等待跨天时重试时刻带上日期，不会被看成今天', () => {
    const now = new Date(2026, 4, 1, 9, 0).getTime();
    expect(formatRetryClock(new Date(2026, 4, 1, 14, 5).getTime(), now)).toBe('14:05');
    expect(formatRetryClock(new Date(2026, 4, 6, 14, 5).getTime(), now)).toBe('05-06 14:05');
  });

  it('classifies real 403 IP recorded, 401 auth, 404 model, and 400 param errors as permanent with actionable hints', () => {
    const ipBlocked = classifyUpstreamError({
      statusCode: 403,
      error: 'Your IP 203.0.113.42 has been recorded and blocked',
    });
    expect(ipBlocked.kind).toBe('permanent');
    expect(ipBlocked.reason).toBe('ip-blocked');
    expect(ipBlocked.hint).toBeTruthy();

    const ipTextOnly = classifyUpstreamError({
      error: '403 Your IP 198.51.100.7 is recorded',
    });
    expect(ipTextOnly.kind).toBe('permanent');
    expect(ipTextOnly.reason).toBe('ip-blocked');

    const auth = classifyUpstreamError({ statusCode: 401, error: 'Invalid API key provided' });
    expect(auth.kind).toBe('permanent');
    expect(auth.reason).toBe('auth');
    expect(auth.hint).toBeTruthy();

    const model = classifyUpstreamError({
      statusCode: 404,
      error: 'model_not_found: The model `gpt-99` does not exist',
    });
    expect(model.kind).toBe('permanent');
    expect(model.reason).toBe('model');
    expect(model.hint).toBeTruthy();

    const badReq = classifyUpstreamError({
      statusCode: 400,
      error: 'invalid_request_error: messages must not be empty',
    });
    expect(badReq.kind).toBe('permanent');
    expect(badReq.reason).toBe('bad-request');

    const unknown = classifyUpstreamError({ error: 'something totally unrecognized' });
    expect(unknown.kind).toBe('permanent');
  });

  it('does not misclassify permanent 401/403 IP block even if retryExhausted is set', () => {
    expect(
      classifyUpstreamError({
        statusCode: 403,
        error: 'Your IP 1.2.3.4 has been recorded',
        retryExhausted: true,
      }).kind
    ).toBe('permanent');
    expect(
      classifyUpstreamError({
        statusCode: 401,
        error: 'invalid_api_key',
        retryExhausted: true,
      }).kind
    ).toBe('permanent');
  });

  it('把 Google AI Ultra 月度额度用完的 429 标成 quota，并解析紧凑重置时间', () => {
    const now = Date.parse('2026-09-04T00:00:00Z');
    const monthly = classifyUpstreamError(
      {
        statusCode: 429,
        error:
          "429 You've reached your monthly Google AI Ultra allowance in third-party apps. Resets in 12d 4h. Learn more: https://ai.dev/connect",
      },
      now
    );
    expect(monthly.kind).toBe('quota');
    expect(monthly.reason).toBe('google-ai-ultra-monthly-allowance');
    expect(monthly.hint).toBe(
      'Monthly Google AI Ultra third-party allowance is exhausted. Switch to a Gemini API key to continue.'
    );
    expect(monthly.resetAt).toBe(now + (12 * 24 + 4) * HOUR);

    const synthesized = classifyUpstreamError(
      {
        error:
          '429 Monthly Google AI Ultra allowance reached (resets in 5h 18m). Use a Gemini API key until then. Learn more: https://ai.dev/connect',
      },
      now
    );
    expect(synthesized.kind).toBe('quota');
    expect(synthesized.reason).toBe('google-ai-ultra-monthly-allowance');
    expect(synthesized.resetAt).toBe(now + 5 * HOUR + 18 * MIN);

    const minutes = classifyUpstreamError(
      {
        error: '429 Monthly Google AI Ultra allowance reached (resets in 7m).',
      },
      now
    );
    expect(minutes.kind).toBe('quota');
    expect(minutes.resetAt).toBe(now + 7 * MIN);
  });

  it('按分钟突发 429 和计划外模型 429 不标成月度额度用完', () => {
    for (const error of [
      '429 Resource has been exhausted (e.g. check quota).',
      '429 Rate limit exceeded',
      '429 Too Many Requests',
      '429 gemini-4-neon is not available on the Google AI Ultra plan. Choose another model.',
    ]) {
      const result = classifyUpstreamError({ statusCode: 429, error });
      expect(result.kind, error).toBe('transient');
      expect(result.reason, error).not.toBe('google-ai-ultra-monthly-allowance');
    }
  });
});

describe('nextUpstreamRetryAt', () => {
  it('follows 1, 2, 5, 10, 15 minute backoff then caps at 15 minutes for transient errors', () => {
    const since = 1_700_000_000_000;
    expect(TRANSIENT_BACKOFF_MS).toEqual([1 * MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN]);
    expect(TRANSIENT_MAX_WINDOW_MS).toBe(6 * HOUR);

    expect(nextUpstreamRetryAt({ kind: 'transient', attempt: 1, since, now: since })).toBe(
      since + 1 * MIN
    );
    expect(
      nextUpstreamRetryAt({ kind: 'transient', attempt: 2, since, now: since + 1 * MIN })
    ).toBe(since + 3 * MIN);
    expect(nextUpstreamRetryAt({ kind: 'transient', attempt: 3, since, now: since })).toBe(
      since + 5 * MIN
    );
    expect(nextUpstreamRetryAt({ kind: 'transient', attempt: 4, since, now: since })).toBe(
      since + 10 * MIN
    );
    expect(nextUpstreamRetryAt({ kind: 'transient', attempt: 5, since, now: since })).toBe(
      since + 15 * MIN
    );
    expect(nextUpstreamRetryAt({ kind: 'transient', attempt: 9, since, now: since })).toBe(
      since + 15 * MIN
    );
  });

  it('stops retrying transient errors once the 6-hour total window is exceeded', () => {
    const since = 1_700_000_000_000;
    expect(
      nextUpstreamRetryAt({
        kind: 'transient',
        attempt: 20,
        since,
        now: since + 6 * HOUR - 5 * MIN,
      })
    ).toBeNull();
    expect(
      nextUpstreamRetryAt({
        kind: 'transient',
        attempt: 25,
        since,
        now: since + 6 * HOUR + 1,
      })
    ).toBeNull();
  });

  it('uses progressive backoff without resetAt and +30s buffer up to 35 days with explicit resetAt', () => {
    const since = 1_700_000_000_000;
    const DAY = 24 * HOUR;
    expect(QUOTA_RETRY_INTERVAL_MS).toBe(30 * MIN);
    expect(QUOTA_DEFAULT_BACKOFF_MS).toEqual([30 * MIN, 45 * MIN, 60 * MIN]);
    expect(QUOTA_BACKOFF_MS).toEqual([5 * MIN, 15 * MIN, 45 * MIN]);
    expect(QUOTA_RESET_BUFFER_MS).toBe(30_000);
    expect(QUOTA_MAX_WINDOW_MS).toBe(24 * HOUR);
    expect(QUOTA_EXPLICIT_RESET_MAX_WINDOW_MS).toBe(35 * DAY);

    // 默认渐进退避：首探 30m，随后 45m / 60m
    expect(nextUpstreamRetryAt({ kind: 'quota', attempt: 1, since, now: since })).toBe(
      since + 30 * MIN
    );
    expect(nextUpstreamRetryAt({ kind: 'quota', attempt: 2, since, now: since })).toBe(
      since + 45 * MIN
    );
    expect(nextUpstreamRetryAt({ kind: 'quota', attempt: 3, since, now: since })).toBe(
      since + 60 * MIN
    );
    // 普通会话配额渐进退避：5m / 15m / 45m
    expect(nextRegularQuotaRetryAt({ attempt: 1, since, now: since })).toBe(since + 5 * MIN);
    expect(nextRegularQuotaRetryAt({ attempt: 2, since, now: since })).toBe(since + 15 * MIN);
    expect(nextRegularQuotaRetryAt({ attempt: 3, since, now: since })).toBe(since + 45 * MIN);
    expect(nextRegularQuotaRetryAt({ attempt: 7, since, now: since })).toBe(since + 45 * MIN);
    // 显式 resetAt（3 小时后）：等到 resetAt + 30s
    const resetAt = since + 3 * HOUR;
    expect(nextUpstreamRetryAt({ kind: 'quota', attempt: 1, since, now: since, resetAt })).toBe(
      resetAt + 30_000
    );
    // 显式周/月配额重置时间超过 24h（例如 14 天后）：突破 24h 限制，最长支持 35 天
    const weeklyReset = since + 14 * DAY;
    expect(
      nextUpstreamRetryAt({ kind: 'quota', attempt: 1, since, now: since, resetAt: weeklyReset })
    ).toBe(weeklyReset + 30_000);
    // 超过 35 天安全上限则放弃等待
    const tooFarReset = since + 36 * DAY;
    expect(
      nextUpstreamRetryAt({ kind: 'quota', attempt: 1, since, now: since, resetAt: tooFarReset })
    ).toBeNull();
    // resetAt 已过期则回退到渐进退避（attempt=2 -> 45m / 普通会话 15m）
    expect(
      nextUpstreamRetryAt({ kind: 'quota', attempt: 2, since, now: resetAt + 2 * MIN, resetAt })
    ).toBe(resetAt + 47 * MIN);
    expect(nextRegularQuotaRetryAt({ attempt: 2, since, now: resetAt + 2 * MIN, resetAt })).toBe(
      resetAt + 17 * MIN
    );
    // 无 resetAt 超过 24 小时总上限返回 null
    expect(
      nextUpstreamRetryAt({ kind: 'quota', attempt: 50, since, now: since + 24 * HOUR })
    ).toBeNull();
  });

  it('backs off pending dispatch transient failures up to 5 attempts', () => {
    expect(PENDING_DISPATCH_MAX_RETRIES).toBe(5);
    const delays = [1, 2, 3, 4, 5].map((attempt) => nextPendingRetryDelayMs(attempt));
    expect(delays.every((d) => typeof d === 'number' && d > 0)).toBe(true);
    expect(delays[0]!).toBeLessThanOrEqual(delays[4]!);
    expect(nextPendingRetryDelayMs(6)).toBeNull();
  });
});
