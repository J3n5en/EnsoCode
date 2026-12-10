import { describe, expect, it } from 'vitest';
import * as aggregate from './aggregate';
import type { UsageRecord } from './types';

type MonthlyFn = (
  records: readonly UsageRecord[],
  opts: { provider: string; now?: number }
) => {
  month: string;
  monthStart: number;
  monthEnd: number;
  totals: {
    input: number;
    cacheRead: number;
    output: number;
    reasoning: number;
    tokens: number;
    messages: number;
  };
  byModel: { model: string; tokens: number; messages: number }[];
};

function monthly(): MonthlyFn {
  const fn = (aggregate as { aggregateProviderMonthlyUsage?: MonthlyFn })
    .aggregateProviderMonthlyUsage;
  expect(fn, 'aggregateProviderMonthlyUsage').toEqual(expect.any(Function));
  return fn as MonthlyFn;
}

function record(overrides: Partial<UsageRecord> & { ts: number; provider: string }): UsageRecord {
  return {
    id: `r-${overrides.provider}-${overrides.ts}-${overrides.model ?? 'm'}`,
    model: 'gemini-4-neon',
    project: 'demo',
    sessionId: 's1',
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    ...overrides,
  };
}

describe('aggregateProviderMonthlyUsage', () => {
  const now = new Date(2026, 8, 15, 12, 0, 0, 0).getTime();
  const monthStart = new Date(2026, 8, 1, 0, 0, 0, 0).getTime();
  const monthEnd = new Date(2026, 9, 1, 0, 0, 0, 0).getTime();

  it('只累计本自然月的 google-ai-ultra，按模型拆分且 output 已含 reasoning 时不重复加', () => {
    const usage = monthly()(
      [
        record({
          ts: monthStart,
          provider: 'google-ai-ultra',
          model: 'gemini-4-neon',
          input: 100,
          cacheRead: 20,
          cacheWrite: 5,
          output: 40,
          reasoning: 10,
        }),
        record({
          ts: monthEnd - 1,
          provider: 'google-ai-ultra#2',
          model: 'gemini-4-hydrogen',
          input: 50,
          cacheRead: 0,
          output: 0,
          reasoning: 15,
        }),
        record({
          ts: monthStart,
          provider: 'google-ai-ultra',
          model: 'gemini-4-flash',
          input: 10,
          output: 30,
          reasoning: 30,
        }),
        record({
          ts: monthStart,
          provider: 'google-ai-ultra',
          model: 'gemini-4-flash',
          input: 1,
          output: 4,
          reasoning: 0,
        }),
        record({ ts: monthStart - 1, provider: 'google-ai-ultra', input: 999 }),
        record({ ts: monthEnd, provider: 'google-ai-ultra', input: 999 }),
        record({ ts: monthStart, provider: 'google', input: 999 }),
        record({ ts: monthStart, provider: 'google-antigravity', input: 999 }),
        record({ ts: monthStart, provider: 'anthropic', input: 999 }),
        record({ ts: monthStart, provider: 'openai-codex', input: 999 }),
        record({ ts: monthStart, provider: 'google-ai-ultra-extra', input: 999 }),
      ],
      { provider: 'google-ai-ultra', now }
    );

    expect(usage.month).toBe('2026-09');
    expect(usage.monthStart).toBe(monthStart);
    expect(usage.monthEnd).toBe(monthEnd);
    expect(usage.totals).toMatchObject({
      input: 161,
      cacheRead: 20,
      output: 74,
      reasoning: 55,
      // 100+20+5+40 与 50+15 与 10+30 与 1+4；reasoning 已含在 output 里的不另加
      tokens: 275,
      messages: 4,
    });
    expect(usage.byModel.map((row) => [row.model, row.tokens, row.messages])).toEqual([
      ['gemini-4-neon', 165, 1],
      ['gemini-4-hydrogen', 65, 1],
      ['gemini-4-flash', 45, 2],
    ]);
  });

  it('同 token 数按模型名升序，跨年只留一月', () => {
    const january = new Date(2026, 0, 2, 8, 0, 0, 0).getTime();
    const usage = monthly()(
      [
        record({
          ts: new Date(2026, 0, 1, 0, 0, 0, 0).getTime(),
          provider: 'google-ai-ultra',
          model: 'zeta',
          input: 10,
        }),
        record({
          ts: new Date(2026, 0, 31, 23, 0, 0, 0).getTime(),
          provider: 'google-ai-ultra',
          model: 'alpha',
          input: 10,
        }),
        record({
          ts: new Date(2025, 11, 31, 23, 59, 0, 0).getTime(),
          provider: 'google-ai-ultra',
          input: 999,
        }),
        record({
          ts: new Date(2026, 1, 1, 0, 0, 0, 0).getTime(),
          provider: 'google-ai-ultra',
          input: 999,
        }),
      ],
      { provider: 'google-ai-ultra', now: january }
    );
    expect(usage.month).toBe('2026-01');
    expect(usage.monthStart).toBe(new Date(2026, 0, 1, 0, 0, 0, 0).getTime());
    expect(usage.monthEnd).toBe(new Date(2026, 1, 1, 0, 0, 0, 0).getTime());
    expect(usage.totals.tokens).toBe(20);
    expect(usage.totals.messages).toBe(2);
    expect(usage.byModel.map((row) => row.model)).toEqual(['alpha', 'zeta']);
  });

  it('本月没有该通道记录时各计数为 0', () => {
    const usage = monthly()([record({ ts: monthStart, provider: 'anthropic', input: 5 })], {
      provider: 'google-ai-ultra',
      now,
    });
    expect(usage.totals).toEqual({
      input: 0,
      cacheRead: 0,
      output: 0,
      reasoning: 0,
      tokens: 0,
      messages: 0,
    });
    expect(usage.byModel).toEqual([]);
  });
});
