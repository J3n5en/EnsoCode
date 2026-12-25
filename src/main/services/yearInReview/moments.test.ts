import type { YearDailyActivity } from '@shared/yearInReview/types';
import { describe, expect, it } from 'vitest';
import { findHabitPhrases, findYearMoments } from './moments';
import { type ArchivedUserUtterance, sampleUserMessages } from './sessionArchive';

const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 9, day, hour, minute).getTime();

function said(
  ts: number,
  text: string,
  extra: Partial<ArchivedUserUtterance> = {}
): ArchivedUserUtterance {
  return {
    ts,
    text,
    sessionId: 's',
    project: 'repo',
    rawLength: text.length,
    lateNight: false,
    toolCalls: 0,
    ...extra,
  };
}

const kinds = (list: ArchivedUserUtterance[], daily: YearDailyActivity[] = []) =>
  findYearMoments(list, daily).map((m) => [m.kind, m.quote, m.count]);

describe('findYearMoments', () => {
  it('finds short asks that set off a lot of work, but not a plain “go on”', () => {
    expect(
      kinds([
        said(at(1, 10), '看看 readme', { toolCalls: 99 }),
        said(at(1, 11), '同一会话里的另一句', { toolCalls: 50 }),
        said(at(2, 10), '继续', { sessionId: 'b', toolCalls: 300 }),
        said(at(2, 11), '已添加，请继续', { sessionId: 'c', toolCalls: 200 }),
        said(at(2, 12), '可以', { sessionId: 'd', toolCalls: 200 }),
        said(at(2, 13), '改个字', { sessionId: 'e', toolCalls: 19 }),
        said(at(2, 14), '这句话太长了所以不算一句很短的要求', { sessionId: 'f', toolCalls: 80 }),
      ])
    ).toEqual([['tiny-ask', '看看 readme', 99]]);
  });

  it('counts “still not right” within two hours of one session only', () => {
    const list = [
      said(at(1, 10), '还是不对'),
      said(at(1, 10, 30), '没生效'),
      said(at(1, 11), '这样不行吗'),
      said(at(1, 11, 10), '再试试', { sessionId: 'other' }),
      said(at(1, 11, 50), '再试试'),
      said(at(1, 14), '不对'),
    ];
    expect(kinds(list)).toEqual([['again', '还是不对', 3]]);
    expect(findYearMoments(list, [])[0]?.later?.quote).toBe('再试试');
    expect(kinds(list.slice(0, 2))).toEqual([]);
  });

  it('pairs the latest night with the first message after sleeping', () => {
    const list = [
      said(at(1, 23, 30), '先到这'),
      said(at(2, 9), '早'),
      said(at(3, 3, 20), '最后一个'),
      said(at(3, 3, 23), '真的最后一个'),
      said(at(3, 9, 10), '又来了'),
    ];
    const [found] = findYearMoments(list, []);
    expect(found).toMatchObject({ kind: 'late-then-back', quote: '真的最后一个', count: 6 });
    expect(found?.later?.quote).toBe('又来了');
  });

  it('claims an absence only when the usage ledger is silent too', () => {
    const list = [said(at(1, 12), '走了'), said(at(10, 13), '回来了')];
    const day = (d: number, tokens: number) => ({
      day: `2026-10-${String(d).padStart(2, '0')}`,
      tokens,
      sessions: 0,
      activeMs: 0,
    });
    expect(kinds(list, [day(1, 5), day(10, 5)])).toEqual([['long-absence', '回来了', 9]]);
    expect(kinds(list, [day(5, 5)])).toEqual([]);
  });

  it('skips pasted text and handles an empty year', () => {
    expect(kinds([said(at(1, 10), 'Error: x', { toolCalls: 99 })])).toEqual([]);
    expect(findYearMoments([], [])).toEqual([]);
  });
});

describe('material handed to the model', () => {
  it('finds catchphrases inside longer sentences and drops their fragments', () => {
    const list = Array.from({ length: 10 }, (_, i) =>
      said(at(1, 10, i), `${'甲乙丙丁戊己庚辛壬癸'[i]}是不是应该${'一二三四五六七八九十'[i]}`)
    );
    expect(findHabitPhrases(list)).toEqual([{ phrase: '是不是应该', count: 10 }]);
    expect(findHabitPhrases(list.slice(0, 5))).toEqual([]);
  });

  it('samples the whole year instead of the last few messages', () => {
    const utterances = Array.from({ length: 300 }, (_, i) =>
      said(new Date(2026, 0, 1 + i, 23).getTime(), `第 ${i} 天终于修好了`, { lateNight: true })
    );
    const samples = sampleUserMessages({ year: 2026, sessions: [], utterances, extras: {} });
    for (const kind of ['lateNight', 'expressive'] as const) {
      const months = samples[kind].map((s) => s.time.slice(0, 2));
      expect(new Set(months).size).toBeGreaterThanOrEqual(9);
    }
  });
});
