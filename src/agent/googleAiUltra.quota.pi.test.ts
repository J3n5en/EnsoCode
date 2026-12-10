import type { AssistantMessage } from '@earendil-works/pi-ai';
import { classifyGoogleInteractionsError } from '@earendil-works/pi-ai/api/google-interactions-errors';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
import * as googleAiUltra from '@shared/providers/googleAiUltra';
import { classifyUpstreamError } from '@shared/upstreamRecovery';
import { describe, expect, it } from 'vitest';

const failed = (errorMessage: string): AssistantMessage => ({
  role: 'assistant',
  content: [],
  api: 'google-interactions',
  provider: 'google-ai-ultra',
  model: 'gemini-4-neon',
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: 'error',
  errorMessage,
  timestamp: 1,
});

function google429(
  message: string,
  quota?: { quotaId: string; quotaValue: string },
  retryAfter?: string
) {
  const headers = new Headers();
  if (retryAfter !== undefined) headers.set('retry-after', retryAfter);
  const body = {
    error: {
      message,
      ...(quota
        ? {
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                violations: [quota],
              },
            ],
          }
        : {}),
    },
  };
  return classifyGoogleInteractionsError({
    status: 429,
    headers,
    body: JSON.stringify(body),
    modelId: 'gemini-4-neon',
  });
}

function match(message: string) {
  const fn = (
    googleAiUltra as {
      matchGoogleAiUltraMonthlyQuotaError?: (errorMessage: string) => { resetsIn?: string } | null;
    }
  ).matchGoogleAiUltraMonthlyQuotaError;
  expect(fn, 'matchGoogleAiUltraMonthlyQuotaError').toEqual(expect.any(Function));
  return fn!(message);
}

describe('google-ai-ultra 429：pi 分类与本地月度额度提示', () => {
  it('Google 原文的月度额度 429 不重试，并标成 quota', () => {
    const error = google429(
      "You've reached your monthly Google AI Ultra allowance in third-party apps.",
      { quotaId: 'GenerateContentRequestsPerMonth', quotaValue: '1000' },
      '1051200'
    );
    expect(error.final).toBe(true);
    expect(error.message).toContain('Resets in 12d 4h');
    expect(isRetryableAssistantError(failed(error.message))).toBe(false);
    const classified = classifyUpstreamError({ statusCode: 429, error: error.message });
    expect(classified.kind).toBe('quota');
    expect(classified.reason).toBe('google-ai-ultra-monthly-allowance');
    expect(match(error.message)?.resetsIn).toBe('12d 4h');
  });

  it('pi 合成的月度提示同样不重试；Retry-After 只有 30 秒时也不当成突发限流', () => {
    const explained = google429(
      "You've reached your monthly Google AI Ultra allowance in third-party apps.",
      { quotaId: 'GenerateContentRequestsPerMonth', quotaValue: '1000' },
      '30'
    );
    expect(explained.final).toBe(true);
    expect(explained.message).not.toMatch(/resets in/i);
    expect(isRetryableAssistantError(failed(explained.message))).toBe(false);
    expect(classifyUpstreamError({ error: explained.message }).kind).toBe('quota');
    expect(match(explained.message)).toEqual({});

    const synthesized = google429(
      'Resource has been exhausted (e.g. check quota).',
      { quotaId: 'GenerateContentRequestsPerMonth', quotaValue: '1000' },
      '19080'
    );
    expect(synthesized.final).toBe(true);
    expect(synthesized.message).toContain('Monthly Google AI Ultra allowance reached');
    expect(synthesized.message).toContain('resets in 5h 18m');
    expect(isRetryableAssistantError(failed(synthesized.message))).toBe(false);
    expect(classifyUpstreamError({ error: synthesized.message }).kind).toBe('quota');
    expect(match(synthesized.message)?.resetsIn).toBe('5h 18m');
  });

  it('按分钟突发 429 仍可重试，不标成月度额度用完', () => {
    for (const message of [
      'Resource has been exhausted (e.g. check quota).',
      'Rate limit exceeded',
      'Too Many Requests',
    ]) {
      const error = google429(message, undefined, '30');
      expect(error.final, message).toBe(false);
      expect(isRetryableAssistantError(failed(error.message)), message).toBe(true);
      expect(classifyUpstreamError({ statusCode: 429, error: error.message }).kind, message).toBe(
        'transient'
      );
      expect(match(error.message), message).toBeNull();
    }
  });

  it('计划不含该模型的 429 不是月度额度用完', () => {
    const error = google429('This model is not enabled.', {
      quotaId: 'GenerateRequestsPerMinute',
      quotaValue: '0',
    });
    expect(error.final).toBe(true);
    expect(error.message).toContain('is not available on the Google AI Ultra plan');
    expect(isRetryableAssistantError(failed(error.message))).toBe(false);
    expect(match(error.message)).toBeNull();
    expect(classifyUpstreamError({ error: error.message }).reason).not.toBe(
      'google-ai-ultra-monthly-allowance'
    );
  });
});
