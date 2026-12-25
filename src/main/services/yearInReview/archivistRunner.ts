import { formatCost, formatDurationMs, formatTokens } from '@shared/usage/format';
import {
  buildFallbackYearStory,
  isUsableYearStory,
  normalizeYearStory,
} from '@shared/yearInReview/aggregate';
import type {
  YearInReviewOverview,
  YearInReviewProgressEvent,
  YearInReviewStory,
  YearInReviewTone,
} from '@shared/yearInReview/types';
import { type CompleteMessage, looseParse } from '../memory/distill';
import { findHabitPhrases } from './moments';
import {
  type LongestSession,
  longestSessions,
  readAroundMoment,
  sampleUserMessages,
  type YearSessionArchive,
} from './sessionArchive';
import { keepEvidencedStory } from './storyEvidence';

export interface ArchivistRunnerDeps {
  complete: (input: {
    systemPrompt: string;
    userText: string;
    messages?: CompleteMessage[];
    signal?: AbortSignal;
    maxTokens?: number;
    /** 到目前为止收到的全文 */
    onText?: (text: string) => void;
  }) => Promise<string>;
  onProgress?: (event: YearInReviewProgressEvent) => void;
}

export interface ArchivistRunInput {
  requestId: string;
  overview: YearInReviewOverview;
  archive: YearSessionArchive;
  tone: YearInReviewTone;
  allowHistory: boolean;
  locale: 'en' | 'zh';
  modelId: string;
  providerId: string;
  signal?: AbortSignal;
}

/** 模型没交出可用终稿。调用方要告诉用户，不能拿本地统计版冒充 AI 故事 */
export class UnusableStoryError extends Error {}

/** 首稿不可用时只再要一次 */
const MAX_ATTEMPTS = 2;
const MOMENT_CONTEXT_CHARS = 1400;
const LONGEST_SESSIONS = 6;
/** 过了这么久模型还没任何回应，就提示可以换一个 */
const SLOW_RESPONSE_SECONDS = 20;
/** 每多收到这么多字符更新一次进度 */
const PROGRESS_STEP_CHARS = 60;
/** 中文终稿 JSON 约三四千 token，给少了会被截断、丢掉年终信 */
const MAX_REPLY_TOKENS = 6000;

const TONE_GUIDES: Record<YearInReviewTone, { zh: string; en: string }> = {
  roast: {
    zh: '熟人毒舌吐槽风：像陪用户写了一整年代码的老搭档，爱翻真实黑历史、捕捉嘴硬心软的反差，幽默有梗但不刻薄，结尾暖心收住。',
    en: 'Playful close-friend roast: witty, affectionate teasing about real coding habits and late-night spirals, ending on a warm note.',
  },
  warm: {
    zh: '纪录片导演走心风：克制、有画面感、真诚，把琐碎的调试和交付串联成一部属于创作者的年度纪录片。',
    en: 'Documentary filmmaker tone: observant, warm, restrained, weaving real sessions into a personal year-in-craft narrative.',
  },
  rpg: {
    zh: '赛博副本编年史风：把真实项目、漫长排错和工具调用写成冒险日志与 BOSS 战战报，中二但紧扣真实数据。',
    en: 'RPG adventure chronicle: frame real projects, marathon debugs, and tool habits as quests, boss battles, and passives grounded in real facts.',
  },
};

function buildSystemPrompt(
  tone: YearInReviewTone,
  locale: 'en' | 'zh',
  allowHistory: boolean
): string {
  const langRule =
    locale === 'zh'
      ? '所有面向用户的文案必须使用自然、生动、不油腻的简体中文。'
      : 'Write all user-facing copy in crisp, natural English.';

  return [
    'You are the EnsoCode Year-in-Review Archivist & Director.',
    'You receive evidence from the user’s real local year history and direct an unforgettable, deeply personal short Year in Review.',
    `Style: ${TONE_GUIDES[tone][locale]}`,
    langRule,
    '',
    'All the evidence is in the user message; there are no tools. Reply once, with a single strict JSON object and no prose outside it:',
    '{"type":"submit","story":{...}}',
    '',
    'Rules:',
    '- Never fabricate dates, project names, or quotes. Only quote phrases that appear in the evidence, verbatim.',
    '- Use numbers exactly as given. sessions excludes only the ones known to be background agents, so call them sessions, never conversations the user personally held. activeDuration and late-night counts cover only sessions still on disk: present them as “at least”. tokens and estimatedCost include background agents, so never describe them as time or effort the user spent.',
    ...(allowHistory
      ? []
      : [
          '- You have not seen anything the user wrote. Do not quote, paraphrase or guess their words; the schema omits every field that would need them.',
        ]),
    '- Be brief: every commentary, aside and description is one sentence, a chapter summary is 2-3 short sentences, `closingLetter` is 2-3 sentences.',
    '',
    'What makes this good:',
    '- The evidence contains `moments`: things that really happened, found by code. kind "tiny-ask" = a few words set off `count` tool calls; "again" = within two hours they said `count` times it was still not right; "late-then-back" = their latest night, and they were back `count` hours later; "long-absence" = first words after `count` days away.',
    '- `chapters` are 3 scenes, each built on ONE different moment (set `momentId`). Tell what happened and why it is funny or touching: setup, then turn. The app prints the date and the quote next to your text, so do not repeat them. If there are fewer than 3 moments, build the rest on one of `longestSessions` and set `momentId` to its id, never on a monthly summary.',
    ...(allowHistory
      ? [
          '- `around` holds what was said right before and after each moment. Read it closely: the joke is in what happened next, not in the number.',
        ]
      : []),
    '- Choose one small concrete thing (a phrase, a habit, an object) as a running gag. Plant it early, let it return once in the middle, and pay it off in `closingLetter`. Never announce that it is a running gag.',
    '- Every joke needs a specific detail from the evidence. If a sentence would fit any developer, cut it. No generic praise, no "code and coffee", no lists of statistics in prose.',
    '- Each number appears in one place only. Do not restate sessions, days or tokens that the screens already show.',
    '- Tease habits, never ability. Do not joke about health, private life, or the subject matter of a project.',
    ...(allowHistory
      ? [
          '- `habitPhrases` are fragments that keep coming back inside longer sentences. Most are ordinary; pick the one or two that sound like a person and use them in `quirks`.',
          '- Pick up to 3 `memorableQuotes` from `userMessages`, from different months. Do not reuse the first message of the year or a quote from your chapters.',
        ]
      : []),
    '- `quizAside`: the quiz asks how many tool calls the first "tiny-ask" moment set off. Write one line shown after the answer.',
    '- Make `quirks` (3 habits), `posterReceiptLines` (5 items) and `posterDossierRows` (3 observations) specific to THIS user. Chapter titles must not contain act numbers.',
    '',
    'Required `story` JSON schema:',
    JSON.stringify({
      movieTitle: 'Short memorable title, e.g. 《凌晨两点的 1px》',
      movieSubtitle: 'Witty subtitle',
      ...(allowHistory
        ? { firstMessageCommentary: 'Commentary on their first message of the year' }
        : {}),
      peakMonthCommentary: 'Commentary on their busiest month & streak',
      chapters: [
        {
          momentId: 'm1',
          title: 'Scene title',
          summary: '2-3 sentences: setup, then turn',
        },
      ],
      quizAside: 'One line shown after the quiz answer',
      lateNightCommentary: 'Commentary on their late-night coding rhythm',
      ...(allowHistory
        ? {
            memorableQuotes: [{ quote: 'verbatim quote', aiAside: 'witty inner OS' }],
            evolutionHeadline: 'Headline comparing how they prompted when they started vs recently',
            evolutionCommentary: 'Short insightful observation',
          }
        : {}),
      quirks: [
        {
          title: 'Personalized quirk name',
          metricTag: 'e.g. 19 sessions',
          description: 'Specific evidence-backed observation',
        },
      ],
      closingLetter: 'Warm, personal year-end letter from you as their coding partner',
      posterReceiptLines: [{ label: 'Witty line item', value: 'Metric' }],
      posterDossierRows: [{ label: 'Observation dimension', value: 'Sharp insight' }],
    }),
  ].join('\n');
}

/** 一次备齐全部素材：让模型自己一条条查，每查一条都要多等一整轮回复 */
async function gatherEvidence(
  overview: YearInReviewOverview,
  archive: YearSessionArchive,
  longest: readonly LongestSession[],
  allowHistory: boolean
): Promise<string> {
  const peakMonthIdx = overview.monthlyTokens.reduce(
    (best, val, idx, arr) => (val > arr[best] ? idx : best),
    0
  );
  const around = allowHistory
    ? await Promise.all(
        overview.moments.map((m) =>
          readAroundMoment(archive, m.sessionId, m.ts, MOMENT_CONTEXT_CHARS)
        )
      )
    : [];
  return JSON.stringify({
    year: overview.year,
    activeDays: overview.activeDays,
    longestStreakDays: overview.longestStreakDays,
    sessions: overview.totals.sessions,
    activeDuration: formatDurationMs(overview.totals.activeMs),
    tokens: formatTokens(overview.totals.tokens),
    estimatedCost: formatCost(overview.totals.cost),
    cacheHitPct: Math.round(overview.cacheHitRate * 100),
    cacheSaved: overview.cacheSavedCost !== null ? formatCost(overview.cacheSavedCost) : null,
    peakMonth: peakMonthIdx + 1,
    peakDay: overview.peakDay,
    longestSessions: longest,
    lateNightSessions: overview.lateNightSessions,
    latestNight: overview.latestNight,
    dataFrom: overview.firstSessionAt ? new Date(overview.firstSessionAt).toDateString() : null,
    topProjects: overview.byProject.slice(0, 6).map((p) => ({
      project: p.project,
      sessions: p.sessions,
      tokens: formatTokens(p.tokens),
    })),
    topModels: overview.byModel.slice(0, 5).map((m) => ({
      model: m.model,
      sharePct: Math.round(m.share * 100),
      messages: m.messages,
    })),
    topTools: overview.topTools.slice(0, 6),
    moments: overview.moments.map(({ id, kind, dateLabel, project, count, quote, later }, i) => ({
      id,
      kind,
      date: dateLabel,
      project,
      count,
      ...(later ? { laterDate: later.dateLabel } : {}),
      ...(allowHistory ? { quote, laterQuote: later?.quote, around: around[i] } : {}),
    })),
    // 用户原话只在允许读取对话时发给模型
    ...(allowHistory
      ? {
          firstMessage: overview.firstMessage,
          topPhrases: overview.topPhrases.slice(0, 6),
          habitPhrases: findHabitPhrases(archive.utterances),
          promptEvolution: overview.promptEvolution,
          userMessages: sampleUserMessages(archive),
        }
      : {}),
  });
}

/** 备齐素材后一次写成；拿不到可用终稿时抛 UnusableStoryError */
export async function runYearInReviewArchivist(
  input: ArchivistRunInput,
  deps: ArchivistRunnerDeps
): Promise<YearInReviewStory> {
  const { overview, archive, allowHistory, tone, locale, modelId, providerId, signal } = input;
  const zh = locale === 'zh';
  const emit = (step: number, tool: string, summary: string, status: 'running' | 'done') =>
    deps.onProgress?.({ requestId: input.requestId, step, tool, summary, status });

  emit(
    1,
    `get_year_overview(${overview.year})`,
    zh
      ? `汇总 ${overview.totals.sessions} 个会话与 ${overview.activeDays} 个活跃日`
      : `Loaded ${overview.totals.sessions} sessions across ${overview.activeDays} days`,
    'done'
  );

  const fallback = buildFallbackYearStory(overview, tone, locale, modelId, providerId);
  const systemPrompt = buildSystemPrompt(tone, locale, allowHistory);
  const longest = longestSessions(archive, LONGEST_SESSIONS, allowHistory);
  const evidence = await gatherEvidence(overview, archive, longest, allowHistory);
  if (allowHistory) {
    const count = overview.moments.length;
    emit(
      2,
      `read_moments(${count})`,
      zh ? `回看 ${count} 个时刻前后发生了什么` : `Reread what happened around ${count} moments`,
      'done'
    );
  }

  const writing = (summary: string, status: 'running' | 'done' = 'running') =>
    emit(3, 'write_year_story()', summary, status);
  const written = (chars: number) =>
    zh ? `正在写故事，已写 ${chars} 字` : `Writing the story, ${chars} characters so far`;
  /** 还没出正文时说清在等什么：模型没回应，和模型在思考，是两回事 */
  const waiting = (seconds: number, responded: boolean) => {
    if (responded) return zh ? `模型正在构思，${seconds} 秒` : `The model is thinking, ${seconds}s`;
    const line = zh ? `等待模型回应，${seconds} 秒` : `Waiting for the model, ${seconds}s`;
    if (seconds < SLOW_RESPONSE_SECONDS) return line;
    return zh
      ? `${line}。还没有任何回应，可以取消后换个模型`
      : `${line}. No response yet; you can cancel and try another model`;
  };

  const messages: CompleteMessage[] = [
    { role: 'user', content: `Evidence from the user's ${overview.year}:\n${evidence}` },
  ];
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (signal?.aborted) throw new Error('aborted');
    let responded = false;
    let reported = 0;
    let seconds = 0;
    writing(waiting(seconds, responded));
    const ticker = setInterval(() => {
      seconds += 1;
      if (reported === 0) writing(waiting(seconds, responded));
    }, 1000);
    const raw = await deps
      .complete({
        systemPrompt,
        userText: messages[messages.length - 1].content,
        messages,
        signal,
        maxTokens: MAX_REPLY_TOKENS,
        onText: (text) => {
          responded = true;
          if (Math.abs(text.length - reported) < PROGRESS_STEP_CHARS) return;
          reported = text.length;
          writing(written(reported));
        },
      })
      .finally(() => clearInterval(ticker));
    if (signal?.aborted) throw new Error('aborted');

    const parsed = looseParse(raw) as Record<string, unknown> | null;
    // 兼容模型直接吐出 story 对象而省略外层 wrapper
    const submitted = parsed && typeof parsed === 'object' && parsed.story ? parsed.story : parsed;
    if (isUsableYearStory(submitted)) {
      writing(written(raw.length), 'done');
      const story = normalizeYearStory(submitted, fallback, {
        modelId,
        providerId,
        tone,
        usedHistoryTools: allowHistory,
      });
      return keepEvidencedStory(story, fallback, archive, overview.moments, longest);
    }
    messages.push(
      { role: 'assistant', content: raw.slice(0, 800) || '(empty)' },
      {
        role: 'user',
        content:
          'That was not usable. Reply ONLY with {"type":"submit","story":{...}} containing the complete story (movieTitle is required).',
      }
    );
  }

  throw new UnusableStoryError('The model did not return a usable story.');
}
