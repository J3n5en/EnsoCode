import type { UsageModelRow, UsageProjectRow, UsageTotals } from '@shared/usage/types';

export const YEAR_IN_REVIEW_TONES = ['roast', 'warm', 'rpg'] as const;
export type YearInReviewTone = (typeof YEAR_IN_REVIEW_TONES)[number];

export function isYearInReviewTone(value: unknown): value is YearInReviewTone {
  return (YEAR_IN_REVIEW_TONES as readonly string[]).includes(value as string);
}

export interface YearDailyActivity {
  /** YYYY-MM-DD（本地时区） */
  day: string;
  tokens: number;
  sessions: number;
  activeMs: number;
}

export interface YearPeakDay {
  day: string;
  tokens: number;
  activeMs: number;
  sessions: number;
}

export interface YearLongestSession {
  sessionId: string;
  project: string;
  activeMs: number;
  messages: number;
  day: string;
}

export interface YearLatestNight {
  ts: number;
  hourLabel: string;
  dateLabel: string;
  project: string;
  sessionId: string;
}

export interface YearPhraseStat {
  phrase: string;
  count: number;
}

export interface YearToolStat {
  name: string;
  count: number;
}

export type YearMomentKind =
  /** 一句很短的话引出了大量工具调用；count = 调用次数 */
  | 'tiny-ask'
  /** 短时间内反复说没修好；count = 次数 */
  | 'again'
  /** 熬到最晚的一晚，睡一觉又回来；count = 中间隔了几小时 */
  | 'late-then-back'
  /** 消失最久后的第一句；count = 隔了几天 */
  | 'long-absence';

export interface YearMoment {
  id: string;
  kind: YearMomentKind;
  ts: number;
  dateLabel: string;
  project: string;
  sessionId: string;
  quote: string;
  count: number;
  /** 后来的那一句 */
  later?: { ts: number; dateLabel: string; quote: string };
}

export interface YearPromptEvolution {
  earlyAvgChars: number;
  lateAvgChars: number;
  earlySample: string;
  lateSample: string;
}

export interface YearFirstMessage {
  ts: number;
  dateLabel: string;
  project: string;
  text: string;
}

/**
 * tokens、费用、模型、项目占比是全部用量（含子代理与后台任务）；
 * 会话数、活跃天剔除了能确认是子代理或后台任务的会话，分不清的照算；
 * 消息数、时长、深夜只算能确认是用户自己发的消息，会话文件已删的可能缺。
 */
export interface YearInReviewOverview {
  year: number;
  /** 从用户原话里找出的「有戏」的时刻，供故事取材 */
  moments: YearMoment[];
  availableYears: number[];
  firstSessionAt: number | null;
  lastSessionAt: number | null;
  firstMessage: YearFirstMessage | null;
  totals: UsageTotals;
  activeDays: number;
  longestStreakDays: number;
  lateNightSessions: number;
  latestNight: YearLatestNight | null;
  peakDay: YearPeakDay | null;
  longestSession: YearLongestSession | null;
  /** 0..1 */
  cacheHitRate: number;
  /** 基于 cacheRead 与 input 单价差估算的节省金额；无法定价时为 null */
  cacheSavedCost: number | null;
  /** 12 个月 tokens（0 = 1 月） */
  monthlyTokens: number[];
  /** 24 小时消息数（0..23） */
  hourlyMessages: number[];
  /** 当年每日明细，升序 */
  daily: YearDailyActivity[];
  byModel: UsageModelRow[];
  byProject: UsageProjectRow[];
  topTools: YearToolStat[];
  topPhrases: YearPhraseStat[];
  promptEvolution: YearPromptEvolution | null;
  /** 项目显示名 → 与它不同的文件夹名；原话里常出现的是后者，匿名时要一起遮 */
  projectFolders: Record<string, string[]>;
}

export interface YearStoryChapter {
  monthLabel: string;
  title: string;
  summary: string;
  project?: string;
  /** 这一幕围绕的时刻（YearMoment.id） */
  momentId?: string;
  /** 该时刻的用户原话，由代码填入 */
  quote?: string;
}

export interface YearStoryQuote {
  date: string;
  project: string;
  quote: string;
  aiAside: string;
}

export interface YearStoryQuiz {
  question: string;
  options: string[];
  answerIndex: number;
  rightReaction: string;
  wrongReaction: string;
}

export interface YearStoryQuirk {
  title: string;
  metricTag: string;
  description: string;
}

export interface YearStoryLineItem {
  label: string;
  value: string;
}

export interface YearInReviewStory {
  version: 1;
  year: number;
  tone: YearInReviewTone;
  modelId: string;
  providerId: string;
  generatedAt: number;
  usedHistoryTools: boolean;
  /** true 表示离线确定性兜底版，未调用模型 */
  isFallback?: boolean;
  movieTitle: string;
  movieSubtitle: string;
  firstMessageCommentary: string;
  peakMonthCommentary: string;
  chapters: YearStoryChapter[];
  lateNightCommentary: string;
  memorableQuotes: YearStoryQuote[];
  evolutionHeadline: string;
  evolutionCommentary: string;
  evolutionEarlySample: string;
  evolutionLateSample: string;
  /** 由代码按真实数据出题；没有素材时为 null */
  quiz: YearStoryQuiz | null;
  /** 答完题后的一句点评 */
  quizAside: string;
  quirks: YearStoryQuirk[];
  closingLetter: string;
  posterReceiptLines: YearStoryLineItem[];
  posterDossierRows: YearStoryLineItem[];
}

/** 故事与生成它时的统计存在一起：文案里的数字是写死的，图表得用同一份 */
export interface YearReview {
  overview: YearInReviewOverview;
  story: YearInReviewStory;
}

export interface YearInReviewNudgeInfo {
  /** 当前引导目标年份（窗口内为今年或去年；窗口外仍返回今年方便常驻入口） */
  year: number;
  inWindow: boolean;
  eligible: boolean;
  sessions: number;
  activeDays: number;
  /** 用量最高的一天 YYYY-MM-DD */
  peakDay: string | null;
  availableYears: number[];
}

export interface YearInReviewProgressEvent {
  requestId: string;
  step: number;
  tool: string;
  summary: string;
  status: 'running' | 'done';
}

export interface YearInReviewGenerateRequest {
  requestId: string;
  year: number;
  providerId: string;
  modelId: string;
  tone: YearInReviewTone;
  allowHistory: boolean;
  locale: 'en' | 'zh';
}

export type YearInReviewOverviewResult =
  | { ok: true; overview: YearInReviewOverview; cachedReview: YearReview | null }
  | { ok: false; error: string };

export type YearInReviewGenerateResult =
  | { ok: true; review: YearReview; fromCache: boolean }
  | {
      ok: false;
      code:
        | 'aborted'
        | 'model-error'
        | 'model-timeout'
        | 'empty-output'
        | 'invalid-output'
        | 'invalid-request';
      error: string;
    };
