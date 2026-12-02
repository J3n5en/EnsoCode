/**
 * 会话历史的一次性统计投影：复用 computeStats 的轮次与 token 口径，
 * 在同一趟遍历里加上工具调用分布、压缩次数与最近活跃度。
 * 秘书 session_stats 用；运行中会话同时按 toolCallId 去重合并尚未落盘的实时活动，
 * 避免延迟落盘的桥接会话（cursor-sdk / agy-acp / cursor）被误判为 0 工具调用空转。
 */
import { computeStats, type SessionStats } from '@shared/sessionStats';
import type { ProjectedMessage } from '@shared/types/agent';
import type { LiveSessionActivitySnapshot } from './sessionActivity';

export const RECENT_ACTIVITY_WINDOW_MS = 60_000;

export interface ToolCallCount {
  name: string;
  count: number;
}

export interface SessionHistoryStats extends SessionStats {
  /** 工具调用总数（assistant 消息里的 toolCall part 计数） */
  toolCalls: number;
  /** 按调用次数降序的工具分布；同次数按名字排序，保证稳定输出 */
  topTools: ToolCallCount[];
  /** 当前分支上的压缩次数（jsonl compaction 条目投影为 compactionSummary） */
  compactions: number;
  /** 最近一次压缩前的上下文 token 数；没压缩过为 null */
  lastCompactionTokensBefore: number | null;
  /** 全部分支消息里最新的时间戳；空历史为 null */
  lastActivityAt: number | null;
  /** 最近 RECENT_ACTIVITY_WINDOW_MS 内的助手步 + 工具结果条数：判断空转用 */
  recentEvents: number;
}

export function projectSessionHistoryStats(
  messages: readonly ProjectedMessage[],
  now: number = Date.now(),
  live?: LiveSessionActivitySnapshot
): SessionHistoryStats {
  const base = computeStats([...messages]);
  const tools = new Map<string, number>();
  const persistedToolCallIds = new Set<string>();
  let steps = base.steps;
  let toolCalls = 0;
  let compactions = 0;
  let lastCompactionTokensBefore: number | null = null;
  let lastActivityAt: number | null = null;
  let recentEvents = 0;
  let lastPersistedRole: ProjectedMessage['role'] | undefined;

  for (const message of messages) {
    lastPersistedRole = message.role;
    if (typeof message.timestamp === 'number') {
      lastActivityAt =
        lastActivityAt === null ? message.timestamp : Math.max(lastActivityAt, message.timestamp);
      if (
        (message.role === 'assistant' || message.role === 'toolResult') &&
        now - message.timestamp >= 0 &&
        now - message.timestamp < RECENT_ACTIVITY_WINDOW_MS
      ) {
        recentEvents += 1;
      }
    }
    if (message.role === 'compactionSummary') {
      compactions += 1;
      if (typeof message.tokensBefore === 'number')
        lastCompactionTokensBefore = message.tokensBefore;
      continue;
    }
    if (message.role !== 'assistant') continue;
    for (const part of message.content) {
      if (part.type !== 'toolCall') continue;
      if (part.id) persistedToolCallIds.add(part.id);
      toolCalls += 1;
      tools.set(part.name, (tools.get(part.name) ?? 0) + 1);
    }
  }

  if (live) {
    const persistedLastAt = lastActivityAt;
    let unpersistedNamedCalls = 0;
    for (const liveCall of live.calls) {
      const callAt = liveCall.endedAt ?? liveCall.startedAt;
      lastActivityAt = lastActivityAt === null ? callAt : Math.max(lastActivityAt, callAt);
      if (!liveCall.name || persistedToolCallIds.has(liveCall.id)) continue;
      unpersistedNamedCalls += 1;
      toolCalls += 1;
      tools.set(liveCall.name, (tools.get(liveCall.name) ?? 0) + 1);
    }
    if (
      unpersistedNamedCalls > 0 ||
      (live.hasAssistantOutput && lastPersistedRole !== 'assistant')
    ) {
      steps += 1;
    }
    if (live.lastActivityAt !== null) {
      lastActivityAt =
        lastActivityAt === null
          ? live.lastActivityAt
          : Math.max(lastActivityAt, live.lastActivityAt);
    }
    let liveRecentAdded = 0;
    for (const ts of live.recentEventTimestamps) {
      if (
        (persistedLastAt === null || ts > persistedLastAt) &&
        now - ts >= 0 &&
        now - ts < RECENT_ACTIVITY_WINDOW_MS
      ) {
        liveRecentAdded += 1;
      }
    }
    if (
      liveRecentAdded === 0 &&
      live.recentEventTimestamps.length === 0 &&
      live.lastActivityAt !== null &&
      (persistedLastAt === null || live.lastActivityAt > persistedLastAt) &&
      now - live.lastActivityAt >= 0 &&
      now - live.lastActivityAt < RECENT_ACTIVITY_WINDOW_MS
    ) {
      liveRecentAdded = 1;
    }
    recentEvents += liveRecentAdded;
  }

  const topTools = [...tools.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name));

  return {
    ...base,
    steps,
    toolCalls,
    topTools,
    compactions,
    lastCompactionTokensBefore,
    lastActivityAt,
    recentEvents,
  };
}
