import { type ActivitySpan, localDayKey, type SessionActivity } from '@shared/usage/aggregate';
import { formatTokens } from '@shared/usage/format';
import { costOf, type PricingTable, resolvePricing } from '@shared/usage/pricing';
import type { UsageModelRow, UsageProjectRow, UsageRecord, UsageTotals } from '@shared/usage/types';
import {
  lateNightRank,
  summarizeOwnActivity,
  toLatestNight,
  type YearOwnSession,
} from './ownActivity';
import type {
  YearDailyActivity,
  YearFirstMessage,
  YearInReviewOverview,
  YearInReviewStory,
  YearInReviewTone,
  YearLatestNight,
  YearLongestSession,
  YearPeakDay,
  YearPhraseStat,
  YearPromptEvolution,
  YearStoryChapter,
  YearStoryLineItem,
  YearStoryQuirk,
  YearStoryQuiz,
  YearStoryQuote,
  YearToolStat,
} from './types';

export interface YearArchiveExtras {
  firstMessage?: YearFirstMessage | null;
  topTools?: YearToolStat[];
  topPhrases?: YearPhraseStat[];
  promptEvolution?: YearPromptEvolution | null;
  projectFolders?: Record<string, string[]>;
  /** 用户亲自说过话的会话；缺省或为空时退回按账本统计 */
  ownSessions?: readonly YearOwnSession[];
  /** 能判断归属的会话；其余（文件已删、账本又没记发言时间）分不清是谁开的，计入会话数 */
  scannedSessionIds?: readonly string[];
}

/**
 * 年底轻引导窗口：每年 12 月 15 日 ～ 次年 1 月 15 日。
 * 窗口内返回应回顾的目标年份（12 月返回当年，1 月返回上一年），窗口外返回 null。
 */
export function activeReviewWindowYear(now = Date.now()): number | null {
  const d = new Date(now);
  const month = d.getMonth() + 1;
  const day = d.getDate();
  if (month === 12 && day >= 15) return d.getFullYear();
  if (month === 1 && day <= 15) return d.getFullYear() - 1;
  return null;
}

/** 窗口外点击常驻入口时默认打开的年份 */
export function defaultReviewYear(
  now = Date.now(),
  availableYears: readonly number[] = []
): number {
  const windowYear = activeReviewWindowYear(now);
  if (windowYear !== null) return windowYear;
  const currentYear = new Date(now).getFullYear();
  if (availableYears.includes(currentYear)) return currentYear;
  return availableYears[0] ?? currentYear;
}

/** 外层弱引导的数据门槛：避免给刚装软件的新用户弹空白年度总结 */
export function isYearInReviewEligible(sessions: number, activeDays: number): boolean {
  return sessions >= 5 || activeDays >= 3;
}

function emptyTotals(): UsageTotals {
  return {
    cost: null,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    tokens: 0,
    sessions: 0,
    messages: 0,
    activeMs: 0,
  };
}

function tokensOf(r: UsageRecord): number {
  return r.input + r.output + r.cacheRead + r.cacheWrite;
}

/** 同一模型走不同渠道会带前缀（max/claude-opus-5-5），排行按模型名合并 */
export function yearModelName(model: string): string {
  return model.slice(model.lastIndexOf('/') + 1) || model;
}

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** 临时会话的工作目录以会话 id 命名，不是项目名 */
export function yearProjectName(project: string): string {
  return UUID_RE.test(project) ? '' : project;
}

function addCost(current: number | null, delta: number | null): number | null {
  if (delta === null) return current;
  return (current ?? 0) + delta;
}

/** 估算 Prompt Cache 读命中相较全价 input 省下的费用 */
function cacheSavingsOf(r: UsageRecord, pricing: PricingTable): number | null {
  if (r.cacheRead <= 0) return null;
  const p = resolvePricing(r.model, pricing);
  if (!p || p.input <= p.cacheRead) return null;
  return (r.cacheRead * (p.input - p.cacheRead)) / 1_000_000;
}

function computeLongestStreak(sortedActiveDays: readonly string[]): number {
  if (sortedActiveDays.length === 0) return 0;
  let best = 1;
  let cur = 1;
  let prevMs = Date.parse(`${sortedActiveDays[0]}T00:00:00Z`);
  for (let i = 1; i < sortedActiveDays.length; i++) {
    const ms = Date.parse(`${sortedActiveDays[i]}T00:00:00Z`);
    const diffDays = Math.round((ms - prevMs) / 86_400_000);
    if (diffDays === 1) {
      cur += 1;
      if (cur > best) best = cur;
    } else if (diffDays > 1) {
      cur = 1;
    }
    prevMs = ms;
  }
  return best;
}

function activeSpansBySession(
  activity: readonly SessionActivity[],
  start: number,
  end: number
): Map<string, ActivitySpan[]> {
  const map = new Map<string, ActivitySpan[]>();
  for (const entry of activity) {
    if (map.has(entry.sessionId)) continue;
    const clipped: ActivitySpan[] = [];
    for (const span of entry.spans) {
      const s = Math.max(span.start, start);
      const e = Math.min(span.end, end);
      if (e > s) clipped.push({ start: s, end: e });
    }
    if (clipped.length > 0) map.set(entry.sessionId, clipped);
  }
  return map;
}

/** 按自然年聚合本机用量账本（纯函数，无 IO） */
export function aggregateYearOverview(
  records: readonly UsageRecord[],
  activity: readonly SessionActivity[],
  pricing: PricingTable,
  year: number,
  now = Date.now(),
  extras: YearArchiveExtras = {}
): YearInReviewOverview {
  const yearStart = new Date(year, 0, 1, 0, 0, 0, 0).getTime();
  const yearEnd = new Date(year + 1, 0, 1, 0, 0, 0, 0).getTime();

  const yearsSet = new Set<number>();
  const inYear: UsageRecord[] = [];
  for (const r of records) {
    const ry = new Date(r.ts).getFullYear();
    if (ry >= 2020 && ry <= 2100) yearsSet.add(ry);
    if (r.ts >= yearStart && r.ts < yearEnd) inYear.push(r);
  }
  const availableYears = [...yearsSet].sort((a, b) => b - a);
  if (!availableYears.includes(year)) availableYears.unshift(year);

  const spansBySession = activeSpansBySession(activity, yearStart, yearEnd);
  const totals = emptyTotals();
  let cacheSavedCost: number | null = null;
  let firstSessionAt: number | null = null;
  let lastSessionAt: number | null = null;

  const sessionSet = new Set<string>();
  const lateNightSessionSet = new Set<string>();
  let latestNight: (YearLatestNight & { rank: number }) | null = null;

  const monthlyTokens = new Array<number>(12).fill(0);
  const hourlyMessages = new Array<number>(24).fill(0);

  // 生成当年所有日历日（今年截到今天，往年完整 365/366 天）
  const nowDate = new Date(now);
  const lastCalDay =
    nowDate.getFullYear() === year
      ? new Date(year, nowDate.getMonth(), nowDate.getDate(), 0, 0, 0, 0)
      : new Date(year, 11, 31, 0, 0, 0, 0);
  const daily: YearDailyActivity[] = [];
  const dayIndex = new Map<string, number>();
  const daySessions = new Map<string, Set<string>>();
  for (
    let cursor = new Date(year, 0, 1, 0, 0, 0, 0);
    cursor.getTime() <= lastCalDay.getTime();
    cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1)
  ) {
    const key = localDayKey(cursor.getTime());
    dayIndex.set(key, daily.length);
    daily.push({ day: key, tokens: 0, sessions: 0, activeMs: 0 });
  }

  const byModel = new Map<string, UsageModelRow>();
  const byProject = new Map<string, UsageProjectRow & { sessionIds: Set<string> }>();
  const sessionMeta = new Map<
    string,
    { project: string; messages: number; firstDay: string; firstTs: number }
  >();

  for (const record of inYear) {
    const r = { ...record, project: yearProjectName(record.project) };
    const tok = tokensOf(r);
    const c = costOf(r, pricing);
    totals.input += r.input;
    totals.output += r.output;
    totals.cacheRead += r.cacheRead;
    totals.cacheWrite += r.cacheWrite;
    totals.tokens += tok;
    totals.cost = addCost(totals.cost, c);
    cacheSavedCost = addCost(cacheSavedCost, cacheSavingsOf(r, pricing));

    const d = new Date(r.ts);
    monthlyTokens[d.getMonth()] += tok;

    const modelName = yearModelName(r.model);
    const modelRow = byModel.get(modelName) ?? {
      model: modelName,
      cost: null,
      tokens: 0,
      messages: 0,
      share: 0,
      pricing: resolvePricing(r.model, pricing),
    };
    modelRow.tokens += tok;
    modelRow.messages += 1;
    modelRow.cost = addCost(modelRow.cost, c);
    byModel.set(modelName, modelRow);

    // 记忆整理、标题总结等后台调用只计用量：用户没在用，不算会话、活跃天数与深夜
    if (r.purpose) continue;

    totals.messages += 1;
    sessionSet.add(r.sessionId);
    if (firstSessionAt === null || r.ts < firstSessionAt) firstSessionAt = r.ts;
    if (lastSessionAt === null || r.ts > lastSessionAt) lastSessionAt = r.ts;

    hourlyMessages[d.getHours()] += 1;

    const dayKey = localDayKey(r.ts);
    const idx = dayIndex.get(dayKey);
    if (idx !== undefined) {
      daily[idx].tokens += tok;
      let set = daySessions.get(dayKey);
      if (!set) {
        set = new Set<string>();
        daySessions.set(dayKey, set);
      }
      set.add(r.sessionId);
    }

    const nightRank = lateNightRank(r.ts);
    if (nightRank !== null) {
      lateNightSessionSet.add(r.sessionId);
      if (!latestNight || nightRank > latestNight.rank) {
        latestNight = { ...toLatestNight(r.ts, r.project, r.sessionId), rank: nightRank };
      }
    }

    const sm = sessionMeta.get(r.sessionId);
    if (!sm) {
      sessionMeta.set(r.sessionId, {
        project: r.project,
        messages: 1,
        firstDay: dayKey,
        firstTs: r.ts,
      });
    } else {
      sm.messages += 1;
      if (r.ts < sm.firstTs) {
        sm.firstTs = r.ts;
        sm.firstDay = dayKey;
      }
      if (!sm.project && r.project) sm.project = r.project;
    }

    const projectRow = byProject.get(r.project) ?? {
      project: r.project,
      cost: null,
      tokens: 0,
      sessions: 0,
      sessionIds: new Set<string>(),
    };
    projectRow.tokens += tok;
    projectRow.cost = addCost(projectRow.cost, c);
    projectRow.sessionIds.add(r.sessionId);
    byProject.set(r.project, projectRow);
  }

  // 把活跃时长归属到对应会话与自然日
  let longestSession: YearLongestSession | null = null;
  for (const [sessionId, spans] of spansBySession) {
    let sessionMs = 0;
    for (const span of spans) {
      const dur = span.end - span.start;
      sessionMs += dur;
      const key = localDayKey(span.start);
      const idx = dayIndex.get(key);
      if (idx !== undefined) daily[idx].activeMs += dur;
    }
    totals.activeMs += sessionMs;
    const meta = sessionMeta.get(sessionId);
    if (meta && (!longestSession || sessionMs > longestSession.activeMs)) {
      longestSession = {
        sessionId,
        project: meta.project,
        activeMs: sessionMs,
        messages: meta.messages,
        day: meta.firstDay,
      };
    }
  }

  const own = summarizeOwnActivity(
    (extras.ownSessions ?? []).map((s) => ({
      ...s,
      project: yearProjectName(s.project),
      sentAt: s.sentAt.filter((ts) => ts >= yearStart && ts < yearEnd),
    }))
  );
  const identified = new Set(extras.scannedSessionIds);
  const countUnidentified = (ids: Iterable<string> | undefined): number => {
    let count = 0;
    for (const id of ids ?? []) if (!identified.has(id)) count += 1;
    return count;
  };
  const ledgerDays: string[] = [];
  let peakDay: YearPeakDay | null = null;
  for (const point of daily) {
    const ledgerSessions = daySessions.get(point.day)?.size ?? 0;
    point.sessions = own
      ? (own.daily.get(point.day)?.sessions ?? 0) + countUnidentified(daySessions.get(point.day))
      : ledgerSessions;
    if (own) point.activeMs = own.daily.get(point.day)?.activeMs ?? 0;
    if (point.tokens > 0 || ledgerSessions > 0) {
      ledgerDays.push(point.day);
      if (!peakDay || point.tokens > peakDay.tokens) {
        peakDay = {
          day: point.day,
          tokens: point.tokens,
          activeMs: point.activeMs,
          sessions: point.sessions,
        };
      }
    }
  }

  totals.sessions = sessionSet.size;
  if (own) {
    totals.sessions = own.sessions + countUnidentified(sessionSet);
    totals.messages = own.messages;
    totals.activeMs = own.activeMs;
    firstSessionAt = Math.min(firstSessionAt ?? own.firstAt, own.firstAt);
  }
  const activeDayKeys = own
    ? [...new Set([...own.days, ...daily.filter((d) => d.sessions > 0).map((d) => d.day)])].sort()
    : ledgerDays;
  const totalInputAndCache = totals.input + totals.cacheRead;
  const cacheHitRate = totalInputAndCache > 0 ? totals.cacheRead / totalInputAndCache : 0;

  const modelRows = [...byModel.values()]
    .sort((a, b) => b.tokens - a.tokens)
    .map((row) => ({
      ...row,
      share: totals.tokens > 0 ? row.tokens / totals.tokens : 0,
    }));

  const projectRows: UsageProjectRow[] = [...byProject.values()]
    .map(({ sessionIds, ...rest }) => ({
      ...rest,
      sessions: own
        ? (own.sessionsByProject.get(rest.project) ?? 0) + countUnidentified(sessionIds)
        : sessionIds.size,
    }))
    .sort((a, b) => b.tokens - a.tokens);

  return {
    year,
    moments: [],
    availableYears,
    firstSessionAt,
    lastSessionAt,
    firstMessage: extras.firstMessage ?? null,
    totals,
    activeDays: activeDayKeys.length,
    longestStreakDays: computeLongestStreak(activeDayKeys),
    lateNightSessions: own ? own.lateNightSessions : lateNightSessionSet.size,
    latestNight: own
      ? own.latestNight
      : latestNight && toLatestNight(latestNight.ts, latestNight.project, latestNight.sessionId),
    peakDay,
    longestSession: own ? own.longestSession : longestSession,
    cacheHitRate,
    cacheSavedCost,
    monthlyTokens,
    hourlyMessages: own ? own.hourlyMessages : hourlyMessages,
    daily,
    byModel: modelRows,
    byProject: projectRows,
    topTools: extras.topTools ?? [],
    topPhrases: extras.topPhrases ?? [],
    promptEvolution: extras.promptEvolution ?? null,
    projectFolders: extras.projectFolders ?? {},
  };
}

/** 答案落在第几个由次数决定，几个选项始终从小到大排 */
const TOOL_COUNT_SCALES = [
  [1, 2.2, 4.5, 9],
  [0.35, 1, 2.4, 5],
  [0.1, 0.35, 1, 2.6],
  [0.05, 0.15, 0.4, 1],
] as const;

/** 猜后来发生了什么：最短的一句话引出了多少次工具调用 */
function tinyAskQuizOf(overview: YearInReviewOverview, zh: boolean): YearStoryQuiz | null {
  const ask = overview.moments.find((m) => m.kind === 'tiny-ask');
  if (!ask) return null;
  const answerIndex = ask.count % TOOL_COUNT_SCALES.length;
  const counts = TOOL_COUNT_SCALES[answerIndex].map((scale) => Math.round(ask.count * scale));
  const label = (count: number) => (zh ? `${count} 次` : `${count} times`);
  return {
    question: zh
      ? `你说了一句“${ask.quote}”，猜它接着调用了多少次工具？`
      : `You said "${ask.quote}". How many tool calls followed?`,
    options: counts.map(label),
    answerIndex,
    rightReaction: zh ? `答对了，${label(ask.count)}。` : `Right, ${label(ask.count)}.`,
    wrongReaction: zh ? `其实是 ${label(ask.count)}。` : `It was ${label(ask.count)}.`,
  };
}

function catchphraseQuizOf(overview: YearInReviewOverview, zh: boolean): YearStoryQuiz | null {
  const [top, ...rest] = overview.topPhrases.map((item) => item.phrase);
  if (!top) return null;
  const spare = zh
    ? ['跑下测试', '直接改吧', '别动原逻辑']
    : ['run the tests', 'just fix it', 'keep existing behavior'];
  const options = [...new Set([...rest, ...spare])].filter((p) => p !== top).slice(0, 3);
  // 答案位置由短语本身决定：不总在第一个，重开也不变
  const answerIndex = [...top].reduce((sum, ch) => sum + (ch.codePointAt(0) ?? 0), 0) % 4;
  options.splice(answerIndex, 0, top);
  return {
    question: zh
      ? `猜猜 ${overview.year} 年你最常发给我的一句是？`
      : `Guess your most repeated phrase of ${overview.year}:`,
    options,
    answerIndex,
    rightReaction: zh ? `答对了，就是“${top}”。` : `Nailed it: "${top}".`,
    wrongReaction: zh ? `其实是“${top}”。` : `It was "${top}".`,
  };
}

/** 纯本地统计版：用户只看统计，或模型漏写字段时用。只陈述数据里有的事 */
export function buildFallbackYearStory(
  overview: YearInReviewOverview,
  tone: YearInReviewTone,
  locale: 'en' | 'zh',
  modelId = 'local-summary',
  providerId = 'local'
): YearInReviewStory {
  const zh = locale === 'zh';
  const { year, activeDays, longestStreakDays, lateNightSessions, latestNight, peakDay } = overview;
  const sessions = overview.totals.sessions;
  const topProject =
    overview.byProject.find((row) => row.project)?.project || (zh ? '主工作区' : 'Main workspace');
  const topModel = overview.byModel[0]?.model ?? '—';
  const peakMonthIdx = overview.monthlyTokens.reduce(
    (best, val, idx, arr) => (val > arr[best] ? idx : best),
    0
  );
  const peakMonth = peakMonthIdx + 1;
  const peakMonthTokens = formatTokens(overview.monthlyTokens[peakMonthIdx] ?? 0);
  const cachePct = Math.round(overview.cacheHitRate * 100);
  const topPhrase = overview.topPhrases[0]?.phrase;
  const monthLabel = (month: number) => (zh ? `${month} 月` : `M${month}`);
  const days = (count: number) => (zh ? `${count} 天` : `${count} days`);
  const chats = (count: number) => (zh ? `${count} 个会话` : `${count} sessions`);

  const plainTitle = zh ? `《${activeDays} 个发光的编码日夜》` : `"${activeDays} Days of Craft"`;
  const roastTitle = latestNight
    ? zh
      ? latestNight.project
        ? `《${latestNight.hourLabel} 还在改 ${latestNight.project}》`
        : `《${latestNight.hourLabel} 还亮着灯》`
      : `"Still at It at ${latestNight.hourLabel}"`
    : plainTitle;
  const rpgTitle = zh ? `《代码领主：${year} 编年史》` : `"Code Chronicles: Season ${year}"`;

  const chapters: YearStoryChapter[] = [
    {
      monthLabel: monthLabel(new Date(overview.firstSessionAt ?? Date.now()).getMonth() + 1),
      title: zh ? `从这里开始` : `Where It Started`,
      summary: zh
        ? `此后一共有 ${chats(sessions)}，用量最多的项目是 ${topProject}。`
        : `${chats(sessions)} followed, with ${topProject} using the most tokens.`,
      project: topProject,
    },
    {
      monthLabel: monthLabel(peakMonth),
      title: zh ? `全年最忙的一个月` : `Busiest Month`,
      summary: zh
        ? `这个月用掉 ${peakMonthTokens} tokens，全年最高。`
        : `${peakMonthTokens} tokens, the most of any month.`,
    },
    ...(peakDay
      ? [
          {
            monthLabel: peakDay.day.slice(5).replace('-', '/'),
            title: zh ? `全年最忙的一天` : `Busiest Day`,
            summary: zh
              ? `一天用掉 ${formatTokens(peakDay.tokens)} tokens。`
              : `${formatTokens(peakDay.tokens)} tokens in a single day.`,
          },
        ]
      : []),
  ];

  const quirks: YearStoryQuirk[] = [
    {
      title: zh ? '连击推进者' : 'Streak Builder',
      metricTag: zh ? `最长 ${longestStreakDays} 天` : `${longestStreakDays}-day streak`,
      description: zh
        ? `全年活跃 ${activeDays} 天，最长连续 ${longestStreakDays} 天。`
        : `Active on ${activeDays} days, ${longestStreakDays} of them in a row.`,
    },
    {
      title: zh ? '缓存精算师' : 'Cache Optimizer',
      metricTag: `${cachePct}%`,
      description: zh
        ? `上下文缓存命中率 ${cachePct}%。`
        : `${cachePct}% of the context came from cache.`,
    },
    ...(latestNight
      ? [
          {
            title: zh ? '深夜守夜人' : 'Night Owl',
            metricTag: zh ? `最晚 ${latestNight.hourLabel}` : `Latest ${latestNight.hourLabel}`,
            description: zh
              ? `有 ${lateNightSessions} 个会话聊到了 22:00 以后。`
              : `${lateNightSessions} sessions ran past 22:00.`,
          },
        ]
      : []),
  ];

  const evolution = overview.promptEvolution;
  return {
    version: 1,
    year,
    tone,
    modelId,
    providerId,
    generatedAt: Date.now(),
    usedHistoryTools: false,
    isFallback: true,
    movieTitle: tone === 'roast' ? roastTitle : tone === 'rpg' ? rpgTitle : plainTitle,
    movieSubtitle: `${chats(sessions)} · ${days(activeDays)}`,
    firstMessageCommentary: zh
      ? `从这句话开始，${year} 年我们一共有 ${chats(sessions)}。`
      : `That line opened ${chats(sessions)} in ${year}.`,
    peakMonthCommentary: zh
      ? `${peakMonth} 月用量最高，最长连续活跃 ${longestStreakDays} 天。`
      : `Month ${peakMonth} was the busiest, with a best streak of ${longestStreakDays} days.`,
    chapters,
    lateNightCommentary: latestNight
      ? zh
        ? `有 ${lateNightSessions} 个会话聊到了 22:00 以后，最晚一次是 ${latestNight.hourLabel}。`
        : `${lateNightSessions} sessions ran past 22:00, the latest at ${latestNight.hourLabel}.`
      : '',
    memorableQuotes: [],
    evolutionHeadline: zh ? '你的提问，前后有什么变化' : 'How Your Prompts Changed',
    evolutionCommentary: evolution
      ? zh
        ? `刚开始平均每条 ${evolution.earlyAvgChars} 字，最近是 ${evolution.lateAvgChars} 字。`
        : `Average prompt length went from ${evolution.earlyAvgChars} to ${evolution.lateAvgChars} characters.`
      : '',
    evolutionEarlySample: evolution?.earlySample ?? '',
    evolutionLateSample: evolution?.lateSample ?? '',
    quiz: tinyAskQuizOf(overview, zh) ?? catchphraseQuizOf(overview, zh),
    quizAside: '',
    quirks,
    closingLetter: zh
      ? `${year} 年，我们一起走过了 ${activeDays} 个活跃日。新的一年，愿你的每次提交都干净丝滑。`
      : `${activeDays} active days together in ${year}. Here is to clean diffs ahead.`,
    posterReceiptLines: [
      { label: zh ? '全年活跃' : 'ACTIVE DAYS', value: days(activeDays) },
      { label: zh ? '最长连击' : 'BEST STREAK', value: days(longestStreakDays) },
      { label: zh ? '深夜出没' : 'LATE NIGHTS', value: chats(lateNightSessions) },
      {
        label: zh ? `主力仓库 (${topProject})` : 'TOP REPO',
        value: chats(overview.byProject[0]?.sessions ?? 0),
      },
      { label: zh ? '累计 tokens' : 'TOTAL TOKENS', value: formatTokens(overview.totals.tokens) },
    ],
    posterDossierRows: [
      { label: zh ? '主力模型' : 'PRIMARY MODEL', value: topModel },
      topPhrase
        ? { label: zh ? '高频口头禅' : 'TOP PHRASE', value: `“${topPhrase}”` }
        : { label: zh ? '最长连击' : 'BEST STREAK', value: days(longestStreakDays) },
      { label: zh ? '缓存命中率' : 'CACHE HIT RATE', value: `${cachePct}%` },
    ],
  };
}

function strOr(value: unknown, fallback: string, maxLen = 400): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : fallback;
}

function normalizeLineItems(
  raw: unknown,
  fallback: YearStoryLineItem[],
  maxCount: number
): YearStoryLineItem[] {
  if (!Array.isArray(raw)) return fallback;
  const parsed: YearStoryLineItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const label = strOr(obj.label, '', 60);
    const value = strOr(obj.value, '', 60);
    if (label && value) parsed.push({ label, value });
    if (parsed.length >= maxCount) break;
  }
  return parsed.length >= 2 ? parsed : fallback;
}

/** 终稿至少要有片名；空对象或跑偏的输出全靠兜底值补齐，不能算 AI 生成成功 */
export function isUsableYearStory(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return false;
  const title = (raw as Record<string, unknown>).movieTitle;
  return typeof title === 'string' && title.trim().length > 0;
}

const ACT_PREFIX_RE = /^(?:第\s*[一二三四1-4]\s*幕|act\s*(?:\d+|[ivx]+)\b)\s*[·•:：.\-—–|]*\s*/i;

/** 校验并归一化模型提交的终稿，缺失或格式异常字段用兜底值平滑补齐 */
export function normalizeYearStory(
  obj: Record<string, unknown>,
  fallback: YearInReviewStory,
  meta: { modelId: string; providerId: string; tone: YearInReviewTone; usedHistoryTools: boolean }
): YearInReviewStory {
  const chapters: YearStoryChapter[] = Array.isArray(obj.chapters)
    ? obj.chapters
        .flatMap((entry): YearStoryChapter[] => {
          if (!entry || typeof entry !== 'object') return [];
          const e = entry as Record<string, unknown>;
          // 界面已经标了第几幕，标题里不再重复
          const title = strOr(e.title, '', 80).replace(ACT_PREFIX_RE, '');
          const summary = strOr(e.summary, '', 220);
          if (!title || !summary) return [];
          return [
            {
              monthLabel: strOr(e.monthLabel, String(fallback.year), 24),
              title,
              summary,
              ...(typeof e.project === 'string' && e.project.trim()
                ? { project: e.project.trim().slice(0, 60) }
                : {}),
              ...(typeof e.momentId === 'string' ? { momentId: e.momentId } : {}),
            },
          ];
        })
        .slice(0, 3)
    : [];

  const memorableQuotes: YearStoryQuote[] = Array.isArray(obj.memorableQuotes)
    ? obj.memorableQuotes
        .flatMap((entry): YearStoryQuote[] => {
          if (!entry || typeof entry !== 'object') return [];
          const e = entry as Record<string, unknown>;
          const quote = strOr(e.quote, '', 180);
          const aiAside = strOr(e.aiAside, '', 220);
          if (!quote || !aiAside) return [];
          return [
            {
              date: strOr(e.date, '', 32),
              project: strOr(e.project, '', 60),
              quote,
              aiAside,
            },
          ];
        })
        .slice(0, 3)
    : [];

  const quirks: YearStoryQuirk[] = Array.isArray(obj.quirks)
    ? obj.quirks
        .flatMap((entry): YearStoryQuirk[] => {
          if (!entry || typeof entry !== 'object') return [];
          const e = entry as Record<string, unknown>;
          const title = strOr(e.title, '', 60);
          const description = strOr(e.description, '', 220);
          if (!title || !description) return [];
          return [
            {
              title,
              metricTag: strOr(e.metricTag, String(fallback.year), 32),
              description,
            },
          ];
        })
        .slice(0, 3)
    : [];

  return {
    version: 1,
    year: fallback.year,
    tone: meta.tone,
    modelId: meta.modelId,
    providerId: meta.providerId,
    generatedAt: Date.now(),
    usedHistoryTools: meta.usedHistoryTools,
    isFallback: false,
    movieTitle: strOr(obj.movieTitle, fallback.movieTitle, 60),
    movieSubtitle: strOr(obj.movieSubtitle, fallback.movieSubtitle, 100),
    firstMessageCommentary: strOr(obj.firstMessageCommentary, fallback.firstMessageCommentary, 260),
    peakMonthCommentary: strOr(obj.peakMonthCommentary, fallback.peakMonthCommentary, 260),
    chapters: chapters.length > 0 ? chapters : fallback.chapters,
    lateNightCommentary: strOr(obj.lateNightCommentary, fallback.lateNightCommentary, 260),
    memorableQuotes: memorableQuotes.length > 0 ? memorableQuotes : fallback.memorableQuotes,
    evolutionHeadline: strOr(obj.evolutionHeadline, fallback.evolutionHeadline, 80),
    evolutionCommentary: strOr(obj.evolutionCommentary, fallback.evolutionCommentary, 260),
    evolutionEarlySample: strOr(obj.evolutionEarlySample, fallback.evolutionEarlySample, 180),
    evolutionLateSample: strOr(obj.evolutionLateSample, fallback.evolutionLateSample, 180),
    quiz: fallback.quiz,
    quizAside: strOr(obj.quizAside, '', 160),
    quirks: quirks.length > 0 ? quirks : fallback.quirks,
    closingLetter: strOr(obj.closingLetter, fallback.closingLetter, 500),
    posterReceiptLines: normalizeLineItems(obj.posterReceiptLines, fallback.posterReceiptLines, 5),
    posterDossierRows: normalizeLineItems(obj.posterDossierRows, fallback.posterDossierRows, 3),
  };
}
