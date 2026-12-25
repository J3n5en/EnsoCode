import { localDayKey } from '@shared/usage/aggregate';
import type { YearLatestNight, YearLongestSession } from './types';

/** 用户亲自说过话的会话；sentAt 为每条消息的时间，升序 */
export interface YearOwnSession {
  sessionId: string;
  project: string;
  sentAt: readonly number[];
}

export interface YearOwnActivity {
  sessions: number;
  messages: number;
  activeMs: number;
  /** 说过话的日子，升序 */
  days: string[];
  daily: Map<string, { sessions: number; activeMs: number }>;
  hourlyMessages: number[];
  sessionsByProject: Map<string, number>;
  lateNightSessions: number;
  latestNight: YearLatestNight | null;
  longestSession: YearLongestSession | null;
  firstAt: number;
}

/** 两条消息隔得比这久，中间就当人不在 */
const PRESENT_GAP_MS = 30 * 60_000;

/** 深夜“晚”的排序分值：22:00..23:59 -> 0..119，00:00..04:59 -> 120..419；白天为 null */
export function lateNightRank(ts: number): number | null {
  const d = new Date(ts);
  const h = d.getHours();
  if (h >= 22) return (h - 22) * 60 + d.getMinutes();
  if (h < 5) return (h + 2) * 60 + d.getMinutes();
  return null;
}

function eachPresentGap(sentAt: readonly number[], on: (start: number, ms: number) => void): void {
  for (let i = 1; i < sentAt.length; i++) {
    const gap = sentAt[i] - sentAt[i - 1];
    if (gap > 0 && gap <= PRESENT_GAP_MS) on(sentAt[i - 1], gap);
  }
}

export function presentMs(sentAt: readonly number[]): number {
  let total = 0;
  eachPresentGap(sentAt, (_start, ms) => {
    total += ms;
  });
  return total;
}

export function toLatestNight(ts: number, project: string, sessionId: string): YearLatestNight {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    ts,
    hourLabel: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
    dateLabel: `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`,
    project,
    sessionId,
  };
}

/**
 * 只按用户自己发消息的时间统计。用量账本里大半是子代理和后台任务，
 * 拿它算「你聊了多少、熬到几点」会得出一天 21 小时这种数字。
 */
export function summarizeOwnActivity(sessions: readonly YearOwnSession[]): YearOwnActivity | null {
  // 分叉会话带着原会话的消息；原会话删掉后只剩账本里的时间，靠时间去重
  const seen = new Set<number>();
  const own = sessions.flatMap((s) => {
    const sentAt = s.sentAt.filter((ts) => !seen.has(ts));
    for (const ts of sentAt) seen.add(ts);
    return sentAt.length > 0 ? [{ ...s, sentAt }] : [];
  });
  if (own.length === 0) return null;

  const daySessions = new Map<string, Set<string>>();
  const hourlyMessages = new Array<number>(24).fill(0);
  const sessionsByProject = new Map<string, number>();
  let lateNightSessions = 0;
  let latest: { rank: number; night: YearLatestNight } | null = null;
  let longestSession: YearLongestSession | null = null;

  for (const { sessionId, project, sentAt } of own) {
    sessionsByProject.set(project, (sessionsByProject.get(project) ?? 0) + 1);
    let late = false;
    for (const ts of sentAt) {
      hourlyMessages[new Date(ts).getHours()] += 1;
      const day = localDayKey(ts);
      daySessions.set(day, (daySessions.get(day) ?? new Set()).add(sessionId));
      const rank = lateNightRank(ts);
      if (rank === null) continue;
      late = true;
      if (!latest || rank > latest.rank) {
        latest = { rank, night: toLatestNight(ts, project, sessionId) };
      }
    }
    if (late) lateNightSessions += 1;
    const activeMs = presentMs(sentAt);
    if (!longestSession || activeMs > longestSession.activeMs) {
      longestSession = {
        sessionId,
        project,
        activeMs,
        messages: sentAt.length,
        day: localDayKey(sentAt[0]),
      };
    }
  }

  const daily = new Map(
    [...daySessions].map(([day, ids]) => [day, { sessions: ids.size, activeMs: 0 }])
  );
  // 所有会话的消息放在一条时间线上算，几个会话同时开着不重复计时
  const timeline = own.flatMap((s) => s.sentAt).sort((a, b) => a - b);
  eachPresentGap(timeline, (start, ms) => {
    const day = daily.get(localDayKey(start));
    if (day) day.activeMs += ms;
  });

  return {
    sessions: own.length,
    messages: timeline.length,
    activeMs: presentMs(timeline),
    days: [...daySessions.keys()].sort(),
    daily,
    hourlyMessages,
    sessionsByProject,
    lateNightSessions,
    latestNight: latest?.night ?? null,
    longestSession,
    firstAt: timeline[0],
  };
}
