import { translate } from '@shared/i18n';
import { describe, expect, it } from 'vitest';
import * as googleAiUltra from './googleAiUltra';

const MONTHLY_KEY =
  'Monthly Google AI Ultra third-party allowance is exhausted. Switch to a Gemini API key to continue.';
const MONTHLY_RESET_KEY =
  'Monthly Google AI Ultra third-party allowance is exhausted (resets in {{remaining}}). Switch to a Gemini API key to continue.';

type Match = { resetsIn?: string } | null;
type MatchFn = (errorMessage: string | undefined, providerId?: string) => Match;
type FormatFn = (
  errorMessage: string,
  t: (key: string, params?: Record<string, string | number>) => string,
  providerId?: string
) => string;

function matchFn(): MatchFn {
  const fn = (googleAiUltra as { matchGoogleAiUltraMonthlyQuotaError?: MatchFn })
    .matchGoogleAiUltraMonthlyQuotaError;
  expect(fn, 'matchGoogleAiUltraMonthlyQuotaError').toEqual(expect.any(Function));
  return fn as MatchFn;
}

function formatFn(): FormatFn {
  const fn = (googleAiUltra as { formatSessionErrorMessage?: FormatFn }).formatSessionErrorMessage;
  expect(fn, 'formatSessionErrorMessage').toEqual(expect.any(Function));
  return fn as FormatFn;
}

describe('Google AI Ultra 月度额度错误', () => {
  it('认出 Google 原文和 pi 合成提示，并带出重置时间', () => {
    const match = matchFn();
    expect(
      match(
        "429 You've reached your monthly Google AI Ultra allowance in third-party apps. Learn more: https://ai.dev/connect"
      )
    ).toEqual({});
    expect(
      match(
        "429 You've reached today's Google AI Ultra limit. Resets in 12d 4h. Learn more: https://ai.dev/connect"
      )
    ).toEqual({ resetsIn: '12d 4h' });
    expect(
      match(
        '429 Monthly Google AI Ultra allowance reached (resets in 5h 18m). Use a Gemini API key until then.'
      )
    ).toEqual({ resetsIn: '5h 18m' });
    expect(match('429 Monthly Google AI Ultra allowance reached (resets in 7m).')).toEqual({
      resetsIn: '7m',
    });
    expect(match('429 Monthly Google AI Ultra allowance reached (resets in 2 hours).')).toEqual({
      resetsIn: '2 hours',
    });
  });

  it('没有通道名时，只有 provider 是 google-ai-ultra 或文案指向 ai.dev/connect 才算月度额度', () => {
    const match = matchFn();
    const generic = 'You reached your monthly allowance';
    expect(match(generic)).toBeNull();
    expect(match(generic, 'anthropic')).toBeNull();
    expect(match(generic, 'google')).toBeNull();
    expect(match(generic, 'google-ai-ultra')).toEqual({});
    expect(match(generic, 'google-ai-ultra#2')).toEqual({});
    expect(match(`${generic}. Learn more: https://ai.dev/connect`)).toEqual({});
  });

  it('按分钟突发、计划外模型和空文案都不是月度额度用完', () => {
    const match = matchFn();
    expect(match('429 Resource has been exhausted (e.g. check quota).')).toBeNull();
    expect(match('429 Rate limit exceeded')).toBeNull();
    expect(match('429 Too Many Requests')).toBeNull();
    expect(
      match('429 gemini-4-neon is not available on the Google AI Ultra plan. Choose another model.')
    ).toBeNull();
    expect(match(undefined)).toBeNull();
    expect(match('')).toBeNull();
  });

  it('命中时换成可翻译的月度文案，未命中仍走原来的 t()', () => {
    const format = formatFn();
    const t = (key: string, params?: Record<string, string | number>) =>
      translate('zh', key, params);
    expect(
      format("429 You've reached your monthly Google AI Ultra allowance in third-party apps.", t)
    ).toBe('本月 Google AI Ultra 第三方额度已用完，可以改连 Gemini API key 继续。');
    expect(format('429 Monthly Google AI Ultra allowance reached (resets in 12d 4h).', t)).toBe(
      '本月 Google AI Ultra 第三方额度已用完（12d 4h 后重置），可以改连 Gemini API key 继续。'
    );
    expect(format('429 Too Many Requests', t)).toBe('429 Too Many Requests');
    expect(googleAiUltra.GOOGLE_AI_ULTRA_MONTHLY_QUOTA_ERROR_KEY).toBe(MONTHLY_KEY);
    expect(googleAiUltra.GOOGLE_AI_ULTRA_MONTHLY_QUOTA_ERROR_WITH_RESET_KEY).toBe(
      MONTHLY_RESET_KEY
    );
    expect(translate('zh', MONTHLY_KEY)).toBe(
      '本月 Google AI Ultra 第三方额度已用完，可以改连 Gemini API key 继续。'
    );
  });
});
