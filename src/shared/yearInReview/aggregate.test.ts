import type { UsageRecord } from '@shared/usage/types';
import { describe, expect, it } from 'vitest';
import {
  activeReviewWindowYear,
  aggregateYearOverview,
  buildFallbackYearStory,
  isYearInReviewEligible,
  normalizeYearStory,
} from './aggregate';

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    id: `r-${Math.random().toString(36).slice(2)}`,
    ts: new Date(2026, 9, 18, 14, 0, 0).getTime(),
    model: 'claude-sonnet-4',
    provider: 'anthropic',
    project: 'enso-code',
    sessionId: 's1',
    input: 100_000,
    output: 20_000,
    cacheRead: 300_000,
    cacheWrite: 0,
    reasoning: 0,
    ...overrides,
  };
}

describe('activeReviewWindowYear', () => {
  it('returns target year only during Dec 15 – Jan 15 window', () => {
    expect(activeReviewWindowYear(new Date(2026, 11, 14, 12, 0).getTime())).toBeNull();
    expect(activeReviewWindowYear(new Date(2026, 11, 15, 0, 1).getTime())).toBe(2026);
    expect(activeReviewWindowYear(new Date(2026, 11, 23, 20, 0).getTime())).toBe(2026);
    expect(activeReviewWindowYear(new Date(2027, 0, 10, 9, 0).getTime())).toBe(2026);
    expect(activeReviewWindowYear(new Date(2027, 0, 16, 9, 0).getTime())).toBeNull();
  });
});

describe('isYearInReviewEligible', () => {
  it('requires at least 5 sessions or 3 active days', () => {
    expect(isYearInReviewEligible(2, 1)).toBe(false);
    expect(isYearInReviewEligible(5, 1)).toBe(true);
    expect(isYearInReviewEligible(2, 3)).toBe(true);
  });
});

describe('aggregateYearOverview', () => {
  it('后台辅助调用只计 token，不算进会话、活跃天数、连续天数与深夜', () => {
    const at = (day: number, hour: number) => new Date(2026, 9, day, hour, 0).getTime();
    const records = [
      record({ id: 'chat', ts: at(17, 14), sessionId: 's1' }),
      // 18、19 号凌晨只有记忆整理在跑，用户没用过
      record({ id: 'aux:1', ts: at(18, 3), sessionId: '', project: '', purpose: 'memory-distill' }),
      record({ id: 'aux:2', ts: at(19, 3), sessionId: '', project: '', purpose: 'memory-distill' }),
    ];
    const now = at(20, 12);
    for (const extras of [
      {},
      {
        ownSessions: [{ sessionId: 's1', project: 'enso-code', sentAt: [at(17, 14)] }],
        scannedSessionIds: ['s1'],
      },
    ]) {
      const overview = aggregateYearOverview(records, [], {}, 2026, now, extras);
      expect(overview.totals).toMatchObject({ tokens: 420_000 * 3, sessions: 1, messages: 1 });
      expect(overview.activeDays).toBe(1);
      expect(overview.longestStreakDays).toBe(1);
      expect(overview.lateNightSessions).toBe(0);
      expect(overview.byProject.map((row) => row.project)).toEqual(['enso-code']);
    }
  });

  it('aggregates yearly metrics, streaks, late-night rank and cache savings', () => {
    const pricing = {
      'claude-sonnet-4': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    };
    const records: UsageRecord[] = [
      // 2025 record should populate availableYears but not count toward 2026 totals
      record({ id: 'old', ts: new Date(2025, 5, 1, 10, 0).getTime(), sessionId: 's-old' }),
      // 3-day streak in Oct 2026
      record({ id: 'r1', ts: new Date(2026, 9, 17, 10, 0).getTime(), sessionId: 's1' }),
      record({
        id: 'r2',
        ts: new Date(2026, 9, 18, 23, 40).getTime(),
        sessionId: 's2',
        input: 200_000,
        cacheRead: 600_000,
      }),
      record({
        id: 'r3',
        ts: new Date(2026, 9, 19, 2, 41).getTime(),
        sessionId: 's3',
        project: 'api-gateway',
      }),
    ];
    const activity = [
      {
        sessionId: 's1',
        spans: [
          {
            start: new Date(2026, 9, 17, 10, 0).getTime(),
            end: new Date(2026, 9, 17, 10, 30).getTime(),
          },
        ],
      },
      {
        sessionId: 's2',
        spans: [
          {
            start: new Date(2026, 9, 18, 22, 0).getTime(),
            end: new Date(2026, 9, 18, 23, 45).getTime(),
          },
        ],
      },
    ];

    const overview = aggregateYearOverview(
      records,
      activity,
      pricing,
      2026,
      new Date(2026, 11, 23, 20, 0).getTime()
    );

    expect(overview.availableYears).toEqual([2026, 2025]);
    expect(overview.totals.sessions).toBe(3);
    expect(overview.activeDays).toBe(3);
    expect(overview.longestStreakDays).toBe(3);
    expect(overview.lateNightSessions).toBe(2);
    // 02:41 should rank later than 23:40
    expect(overview.latestNight?.hourLabel).toBe('02:41');
    expect(overview.peakDay?.day).toBe('2026-10-18');
    expect(overview.longestSession?.sessionId).toBe('s2');
    expect(overview.cacheHitRate).toBeCloseTo(0.75, 2);
    expect(overview.cacheSavedCost).toBeGreaterThan(0);
  });
});

describe('normalizeYearStory', () => {
  it('merges valid AI fields and falls back gracefully on malformed fields', () => {
    const overview = aggregateYearOverview([], [], {}, 2026, new Date(2026, 11, 23).getTime());
    const fallback = buildFallbackYearStory(overview, 'roast', 'zh');
    const normalized = normalizeYearStory(
      {
        movieTitle: '《凌晨两点的 1px》',
        chapters: [
          { monthLabel: '10 月', title: '第一幕 · 拖拽重构', summary: '46 轮拿下' },
          { monthLabel: '11 月', title: 'Act II: Ship it', summary: 's' },
          { monthLabel: '12 月', title: '第三方登录', summary: 's' },
        ],
      },
      fallback,
      { modelId: 'claude-sonnet-4', providerId: 'anthropic', tone: 'roast', usedHistoryTools: true }
    );

    expect(normalized.movieTitle).toBe('《凌晨两点的 1px》');
    expect(normalized.usedHistoryTools).toBe(true);
    expect(normalized.isFallback).toBe(false);
    expect(normalized.chapters.map((c) => c.title)).toEqual(['拖拽重构', 'Ship it', '第三方登录']);
    expect(normalized.closingLetter).toBe(fallback.closingLetter);
  });
});

describe('person-facing numbers count only what the user did', () => {
  const at = (day: number, h: number, m = 0) => new Date(2026, 9, day, h, m).getTime();
  const now = new Date(2026, 11, 23).getTime();
  // 后台任务：10/18 到 10/20 每个钟头都有用量，还一路跑到 04:59
  const background = Array.from({ length: 48 }, (_, i) =>
    record({
      id: `b${i}`,
      sessionId: `agent-${i}`,
      ts: at(18, i, 59),
      model: 'max/claude-sonnet-4',
    })
  );
  const ownSessions = [
    { sessionId: 'a', project: 'enso-code', sentAt: [at(18, 22), at(18, 22, 20), at(19, 9)] },
    // 与 a 同时进行，时长不能重复算
    { sessionId: 'b', project: 'side', sentAt: [at(18, 22, 5), at(18, 22, 15)] },
  ];
  const overview = aggregateYearOverview(
    [...background, record({ id: 'plain' })],
    [{ sessionId: 'agent-1', spans: [{ start: at(18, 0), end: at(19, 23) }] }],
    {},
    2026,
    now,
    { ownSessions, scannedSessionIds: [...background.map((r) => r.sessionId), 's1', 'a', 'b'] }
  );

  it('ignores background sessions, spans and hours', () => {
    expect(overview.totals).toMatchObject({ sessions: 2, messages: 5, activeMs: 20 * 60_000 });
    expect(overview).toMatchObject({ activeDays: 2, longestStreakDays: 2, lateNightSessions: 2 });
    expect(overview.latestNight).toMatchObject({ hourLabel: '22:20', project: 'enso-code' });
    expect(overview.longestSession).toMatchObject({ sessionId: 'a', activeMs: 20 * 60_000 });
    expect(overview.hourlyMessages[22]).toBe(4);
    expect(overview.hourlyMessages[4]).toBe(0);
    expect(overview.byProject.find((p) => p.project === 'enso-code')?.sessions).toBe(1);
  });

  it('counts sessions nobody can identify any more, but not towards time or late nights', () => {
    const gone = record({ id: 'gone', sessionId: 'gone', ts: at(25, 3), project: 'side' });
    const withGone = aggregateYearOverview([...background, gone], [], {}, 2026, now, {
      ownSessions,
      scannedSessionIds: [...background.map((r) => r.sessionId), 'a', 'b'],
    });
    expect(withGone.totals).toMatchObject({ sessions: 3, activeMs: 20 * 60_000 });
    expect(withGone).toMatchObject({ activeDays: 3, lateNightSessions: 2 });
    expect(withGone.latestNight?.hourLabel).toBe('22:20');
    expect(withGone.byProject.find((p) => p.project === 'side')?.sessions).toBe(2);
    expect(withGone.daily.find((d) => d.day === '2026-10-25')?.sessions).toBe(1);
  });

  it('counts a message once when a deleted session and its fork both recorded it', () => {
    const shared = [at(18, 14), at(18, 14, 5)];
    const forked = aggregateYearOverview([], [], {}, 2026, now, {
      ownSessions: [
        { sessionId: 'fork', project: 'side', sentAt: [...shared, at(18, 14, 10)] },
        { sessionId: 'deleted-original', project: 'side', sentAt: shared },
      ],
      scannedSessionIds: ['fork', 'deleted-original'],
    });
    expect(forked.totals).toMatchObject({ messages: 3, activeMs: 10 * 60_000 });
    expect(forked.hourlyMessages[14]).toBe(3);
  });

  it('still counts all usage for tokens, and merges a model reached through a prefix', () => {
    expect(overview.totals.tokens).toBe(49 * 420_000);
    expect(overview.byModel.map((m) => m.model)).toEqual(['claude-sonnet-4']);
  });

  it('falls back to the ledger when no own message is available', () => {
    const ledgerOnly = aggregateYearOverview(background, [], {}, 2026, now, { ownSessions: [] });
    expect(ledgerOnly.totals.sessions).toBe(48);
  });
});

describe('buildFallbackYearStory', () => {
  const now = new Date(2026, 11, 23).getTime();

  it('claims nothing the data does not contain', () => {
    const overview = aggregateYearOverview([record()], [], {}, 2026, now);
    const story = buildFallbackYearStory(overview, 'roast', 'zh');
    expect(story.chapters.map((c) => c.monthLabel)).toEqual(['10 月', '10 月', '10/18']);
    expect(story.quiz).toBeNull();
    expect(story.lateNightCommentary).toBe('');
    expect(JSON.stringify(story)).not.toMatch(/23:30|帮我看下/);
  });

  it('hides the quiz answer among unique options instead of always listing it first', () => {
    const positions = ['继续', '可以', 'hi', '提交推送', '看看'].map((phrase) => {
      const overview = aggregateYearOverview([record()], [], {}, 2026, now, {
        topPhrases: [
          { phrase, count: 9 },
          { phrase: '跑下测试', count: 3 },
        ],
      });
      const quiz = buildFallbackYearStory(overview, 'roast', 'zh').quiz;
      expect(new Set(quiz?.options).size).toBe(4);
      expect(quiz?.options[quiz.answerIndex]).toBe(phrase);
      return quiz?.answerIndex;
    });
    expect(new Set(positions).size).toBeGreaterThan(1);
  });

  it('never shows a scratch session id as a project name', () => {
    const scratch = 'bb44003b-d73f-4665-8647-da5779761abc';
    const night = new Date(2026, 9, 18, 23, 15).getTime();
    const overview = aggregateYearOverview(
      [record({ project: scratch, ts: night })],
      [],
      {},
      2026,
      now
    );
    const story = buildFallbackYearStory(overview, 'roast', 'zh');
    expect(story.movieTitle).toBe('《23:15 还亮着灯》');
    expect(JSON.stringify([overview, story])).not.toContain(scratch);
  });

  it('asks about a real moment, with the true count among distinct, ascending options', () => {
    const base = aggregateYearOverview([record()], [], {}, 2026, now);
    const answers = [20, 21, 22, 23, 153, 99999].map((count) => {
      const moment = {
        id: 'm1',
        kind: 'tiny-ask' as const,
        ts: now,
        dateLabel: '10/18',
        project: 'p',
        sessionId: 's',
        quote: '看看 readme',
        count,
      };
      const { quiz } = buildFallbackYearStory({ ...base, moments: [moment] }, 'roast', 'zh');
      const values = quiz?.options.map((option) => Number.parseInt(option, 10)) ?? [];
      expect(quiz?.question).toContain('看看 readme');
      expect(values[quiz?.answerIndex ?? -1]).toBe(count);
      expect(values).toEqual([...new Set(values)].sort((a, b) => a - b));
      return quiz?.answerIndex;
    });
    expect(new Set(answers).size).toBe(4);
  });
});
