import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { aggregateYearOverview } from '@shared/yearInReview/aggregate';
import type { YearInReviewProgressEvent, YearMoment } from '@shared/yearInReview/types';
import { describe, expect, it, vi } from 'vitest';
import { runYearInReviewArchivist, UnusableStoryError } from './archivistRunner';
import type { YearSessionArchive } from './sessionArchive';

const emptyArchive: YearSessionArchive = {
  year: 2026,
  sessions: [],
  utterances: [],
  extras: {},
};

describe('runYearInReviewArchivist', () => {
  const overview = aggregateYearOverview([], [], {}, 2026, new Date(2026, 11, 23).getTime());
  const input = {
    requestId: 'req-1',
    overview,
    archive: emptyArchive,
    tone: 'roast',
    allowHistory: true,
    locale: 'zh',
    modelId: 'm',
    providerId: 'p',
  } as const;
  const reply = JSON.stringify({ type: 'submit', story: { movieTitle: '《深夜重构实录》' } });

  it('writes the story in a single model call and reports live progress', async () => {
    const events: YearInReviewProgressEvent[] = [];
    let calls = 0;
    const story = await runYearInReviewArchivist(input, {
      onProgress: (event) => events.push(event),
      complete: async ({ onText }) => {
        calls += 1;
        onText?.('');
        for (let length = 1; length <= 200; length++) onText?.('x'.repeat(length));
        return reply;
      },
    });
    expect(calls).toBe(1);
    expect(story).toMatchObject({ movieTitle: '《深夜重构实录》', isFallback: false });

    const writing = events.filter((event) => event.step === 3);
    expect(writing.map((event) => event.status)).toEqual([
      'running',
      'running',
      'running',
      'running',
      'done',
    ]);
    expect(writing[0]?.summary).toBe('等待模型回应，0 秒');
    expect(writing[3]?.summary).toContain('180');
  });

  it.each([
    ['prose first', 'Let me look into it.'],
    ['a tool call out of habit', '{"type":"tool","tool":"list_sessions","args":{}}'],
  ])('asks once more after an unusable reply: %s', async (_name, first) => {
    const replies = [first, reply];
    let calls = 0;
    const story = await runYearInReviewArchivist(input, {
      complete: async () => replies[calls++] ?? '',
    });
    expect(calls).toBe(2);
    expect(story.movieTitle).toBe('《深夜重构实录》');
  });

  it('tells a silent model apart from a thinking one while waiting', async () => {
    vi.useFakeTimers();
    try {
      const summaries: string[] = [];
      let onText: ((text: string) => void) | undefined;
      let finish: (text: string) => void = () => {};
      const run = runYearInReviewArchivist(input, {
        onProgress: (event) => {
          if (event.step === 3) summaries.push(event.summary);
        },
        complete: (request) => {
          onText = request.onText;
          return new Promise((resolve) => {
            finish = resolve;
          });
        },
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(summaries.at(-1)).toBe('等待模型回应，5 秒');
      await vi.advanceTimersByTimeAsync(20_000);
      expect(summaries.at(-1)).toContain('可以取消后换个模型');
      onText?.('');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(summaries.at(-1)).toBe('模型正在构思，26 秒');
      onText?.('x'.repeat(80));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(summaries.at(-1)).toBe('正在写故事，已写 80 字');
      finish(reply);
      await run;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops when cancelled while writing', async () => {
    const controller = new AbortController();
    await expect(
      runYearInReviewArchivist(
        { ...input, signal: controller.signal },
        {
          complete: async () => {
            controller.abort();
            return reply;
          },
        }
      )
    ).rejects.toThrow('aborted');
  });
});

describe('unusable model output', () => {
  const run = (reply: string) =>
    runYearInReviewArchivist(
      {
        requestId: 'req-3',
        overview: aggregateYearOverview([], [], {}, 2026, new Date(2026, 11, 23).getTime()),
        archive: emptyArchive,
        tone: 'roast',
        allowHistory: true,
        locale: 'zh',
        modelId: 'm',
        providerId: 'p',
      },
      { complete: async () => reply }
    );

  it.each([
    ['prose', 'Sorry, I cannot do that.'],
    ['empty', ''],
    ['empty story', '{"type":"submit","story":{}}'],
    ['non-object story', '{"type":"submit","story":"done"}'],
    ['endless tool calls', '{"type":"tool","tool":"list_sessions","args":{}}'],
  ])('fails instead of passing local stats off as an AI story: %s', async (_name, reply) => {
    await expect(run(reply)).rejects.toBeInstanceOf(UnusableStoryError);
  });
});

describe('quotes shown as the user’s own words', () => {
  const ts = new Date(2026, 9, 18, 23, 15).getTime();
  const archive: YearSessionArchive = {
    year: 2026,
    sessions: [],
    utterances: [
      {
        ts,
        sessionId: 's',
        project: 'real-repo',
        text: '先别动 “登录” 逻辑，再看看日志。',
        rawLength: 18,
        lateNight: true,
        toolCalls: 0,
      },
    ],
    extras: { topPhrases: [{ phrase: '再看看', count: 9 }] },
  };
  const run = (story: Record<string, unknown>, moments: YearMoment[] = []) =>
    runYearInReviewArchivist(
      {
        requestId: 'req-4',
        overview: { ...aggregateYearOverview([], [], {}, 2026, ts, archive.extras), moments },
        archive,
        tone: 'roast',
        allowHistory: true,
        locale: 'zh',
        modelId: 'm',
        providerId: 'p',
      },
      {
        complete: async () =>
          JSON.stringify({ type: 'submit', story: { movieTitle: '片名', ...story } }),
      }
    );

  it('keeps only quotes found in the history and corrects their date and project', async () => {
    const quote = (text: string) => ({
      quote: text,
      date: '01/01',
      project: 'made-up',
      aiAside: 'x',
    });
    const story = await run({
      memorableQuotes: [quote('先别动"登录"逻辑'), quote('我从没说过这句话'), quote('日志')],
      evolutionEarlySample: '编出来的年初提问',
      evolutionLateSample: '再看看日志',
    });
    expect(story.memorableQuotes).toEqual([
      { quote: '先别动"登录"逻辑', date: '10/18 23:15', project: 'real-repo', aiAside: 'x' },
    ]);
    expect(story.evolutionEarlySample).toBe('');
    expect(story.evolutionLateSample).toBe('再看看日志');
  });

  it('fills in each scene from its real moment, in date order, one scene per moment', async () => {
    const moment = (id: string, day: number, quote: string): YearMoment => ({
      id,
      kind: 'tiny-ask',
      ts: new Date(2026, 9, day).getTime(),
      dateLabel: `10/${day}`,
      project: 'real-repo',
      sessionId: 's',
      quote,
      count: 40,
    });
    const chapter = (momentId: string, title: string) => ({
      momentId,
      title,
      summary: 's',
      monthLabel: '01 月',
      project: 'made-up',
      quote: '模型写的原话',
    });
    const moments = [moment('m1', 20, '看看日志'), moment('m2', 3, '修一下')];
    const both = await run({ chapters: [chapter('m1', '后'), chapter('m2', '先')] }, moments);
    expect(both.chapters).toEqual([
      {
        title: '先',
        summary: 's',
        momentId: 'm2',
        monthLabel: '10/3',
        project: 'real-repo',
        quote: '修一下',
      },
      {
        title: '后',
        summary: 's',
        momentId: 'm1',
        monthLabel: '10/20',
        project: 'real-repo',
        quote: '看看日志',
      },
    ]);
    const bogus = await run(
      { chapters: [chapter('m1', 'a'), chapter('m1', 'b'), chapter('m9', 'c')] },
      moments
    );
    expect(bogus.chapters.map((c) => c.quote)).toEqual(['看看日志', undefined, undefined]);
  });

  it('dates a scene without a moment from the session it names, never from the model', async () => {
    const chapter = (title: string, momentId?: string) => ({
      title,
      summary: 's',
      monthLabel: '01 月',
      project: 'made-up',
      ...(momentId ? { momentId } : {}),
    });
    let evidence = '';
    const story = await runYearInReviewArchivist(
      {
        requestId: 'req-6',
        overview: aggregateYearOverview([], [], {}, 2026, ts, archive.extras),
        archive: {
          ...archive,
          sessions: [
            {
              sessionId: 's',
              filePath: '/nonexistent/s.jsonl',
              project: 'real-repo',
              delegated: false,
              startedAt: ts,
              endedAt: ts,
              durationMs: 60_000,
              userMessages: 1,
              assistantMessages: 1,
              toolCalls: 0,
              lateNight: true,
              firstUserPreview: '',
            },
          ],
        },
        tone: 'roast',
        allowHistory: true,
        locale: 'zh',
        modelId: 'm',
        providerId: 'p',
      },
      {
        complete: async ({ userText }) => {
          evidence = userText;
          const { longestSessions } = JSON.parse(userText.slice(userText.indexOf('{')));
          return JSON.stringify({
            type: 'submit',
            story: {
              movieTitle: '片名',
              chapters: [chapter('有出处', longestSessions[0].id), chapter('没出处')],
            },
          });
        },
      }
    );
    expect(evidence).toContain('10/18 23:15');
    expect(story.chapters[0]).toMatchObject({ monthLabel: '10/18 23:15', project: 'real-repo' });
    expect(story.chapters[1]?.title).toBe('没出处');
    expect(JSON.stringify(story.chapters)).not.toMatch(/made-up|01 月/);
  });

  it('ignores any quiz the model writes', async () => {
    const story = await run({
      quiz: { question: '编的', options: ['a', 'b', 'c'], answerIndex: 0 },
    });
    expect(story.quiz?.options[story.quiz.answerIndex]).toBe('再看看');
  });
});

describe('conversation access switched off', () => {
  it('sends the model none of the user’s words', async () => {
    const ts = new Date(2026, 9, 18, 23, 15).getTime();
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-yir-runner-'));
    const sessionFile = path.join(dir, 's.jsonl');
    writeFileSync(
      sessionFile,
      JSON.stringify({
        type: 'message',
        message: { role: 'user', timestamp: ts, content: 'SECRET spoken nearby' },
      })
    );
    const archive: YearSessionArchive = {
      year: 2026,
      sessions: [
        {
          sessionId: 's',
          filePath: sessionFile,
          project: 'repo',
          delegated: false,
          startedAt: ts,
          endedAt: ts,
          durationMs: 0,
          userMessages: 1,
          assistantMessages: 1,
          toolCalls: 0,
          lateNight: true,
          firstUserPreview: 'SECRET opening',
        },
      ],
      utterances: Array.from({ length: 9 }, () => ({
        ts,
        sessionId: 's',
        project: 'repo',
        text: 'SECRET habit words',
        rawLength: 18,
        lateNight: true,
        toolCalls: 0,
      })),
      extras: {
        firstMessage: { ts, dateLabel: 'd', project: 'repo', text: 'SECRET first' },
        topPhrases: [{ phrase: 'SECRET phrase', count: 9 }],
        promptEvolution: {
          earlyAvgChars: 1,
          lateAvgChars: 2,
          earlySample: 'SECRET early',
          lateSample: 'SECRET late',
        },
      },
    };
    const run = async (allowHistory: boolean) => {
      const sent: string[] = [];
      await runYearInReviewArchivist(
        {
          requestId: 'req-5',
          overview: {
            ...aggregateYearOverview([], [], {}, 2026, ts, archive.extras),
            moments: [
              {
                id: 'm1',
                kind: 'again',
                ts,
                dateLabel: '10/18',
                project: 'repo',
                sessionId: 's',
                quote: 'SECRET moment',
                count: 5,
                later: { ts, dateLabel: '10/19', quote: 'SECRET later' },
              },
            ],
          },
          archive,
          tone: 'roast',
          allowHistory,
          locale: 'zh',
          modelId: 'm',
          providerId: 'p',
        },
        {
          complete: async ({ systemPrompt, userText, messages }) => {
            sent.push(JSON.stringify([systemPrompt, userText, messages]));
            return JSON.stringify({ type: 'submit', story: { movieTitle: 't' } });
          },
        }
      );
      return sent.join('\n');
    };
    const allowed = await run(true);
    for (const text of ['opening', 'moment', 'later', 'spoken nearby'])
      expect(allowed).toContain(`SECRET ${text}`);
    expect(allowed).toMatch(/habitPhrases.*secret habit words/);
    const sent = await run(false);
    expect(sent).toContain('repo');
    expect(sent).toContain('again');
    expect(sent).not.toMatch(/secret/i);
    rmSync(dir, { recursive: true, force: true });
  });
});
