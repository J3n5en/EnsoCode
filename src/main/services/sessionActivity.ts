/**
 * 会话最近工具调用的只读投影：合并 jsonl 里已落盘的 toolCall / toolResult 与
 * 运行中会话尚未落盘的实时工具调用（如 cursor-sdk / agy-acp / cursor 桥接回合内工具），
 * 不返回任何工具输出。秘书用它判断一个会话到底在干什么、卡在哪一步。
 */
import type { ProjectedMessage } from '@shared/types/agent';

/** 命令摘要上限：够判断在跑什么，又不至于把整条脚本塞进上下文 */
export const ACTIVITY_COMMAND_MAX = 120;
export const ACTIVITY_LIMIT_DEFAULT = 20;
export const ACTIVITY_LIMIT_MAX = 50;

export interface SessionToolActivity {
  name: string;
  /** 有结果时给出成败；还没有结果（pending）时不给，避免被读成失败 */
  ok?: boolean;
  /** 还没有 toolResult：仍在执行或那一轮被中断 */
  pending?: boolean;
  durationMs?: number;
  at?: number;
  /** bash 一类带命令的工具，只给前 ACTIVITY_COMMAND_MAX 字 */
  command?: string;
}

/** 运行中会话尚未落盘到 jsonl 的单条工具调用记录 */
export interface LiveToolCallRecord {
  id: string;
  name: string;
  command?: string;
  startedAt: number;
  endedAt?: number;
  ok?: boolean;
  durationMs?: number;
}

/** Main 在内存中为运行中会话维护的当轮实时活动快照 */
export interface LiveSessionActivitySnapshot {
  calls: readonly LiveToolCallRecord[];
  /** 当轮真实模型输出或工具活动的最新时间戳（空 message_start 不推进） */
  lastActivityAt: number | null;
  /** 最近活跃窗口内的实时活动时间戳（工具起止 + 节流后的流式更新） */
  recentEventTimestamps: readonly number[];
  /** 当轮是否已经收到过非空 assistant 内容（thinking / text / toolCall） */
  hasAssistantOutput: boolean;
}

interface CallRecord {
  id: string | undefined;
  name: string;
  at?: number;
  command?: string;
}

export function extractActivityCommand(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const command = (args as { command?: unknown }).command;
  if (typeof command !== 'string') return undefined;
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  return trimmed.length > ACTIVITY_COMMAND_MAX
    ? `${trimmed.slice(0, ACTIVITY_COMMAND_MAX)}…`
    : trimmed;
}

/**
 * 按调用顺序列出最近 limit 个工具调用。结果按 toolCallId 匹配，
 * 匹配不到的调用标 pending，而不是当成失败。
 * 传入 live 时，会把当轮尚未落盘到 jsonl 的实时工具调用按 toolCallId 去重合并。
 */
export function projectSessionActivity(
  messages: readonly ProjectedMessage[],
  limit: number = ACTIVITY_LIMIT_DEFAULT,
  live?: LiveSessionActivitySnapshot
): SessionToolActivity[] {
  const calls: CallRecord[] = [];
  const seenCallIds = new Set<string>();
  const results = new Map<string, { isError: boolean; durationMs?: number; at?: number }>();
  for (const message of messages) {
    if (message.role === 'toolResult') {
      if (!message.toolCallId) continue;
      results.set(message.toolCallId, {
        isError: message.isError === true,
        ...(typeof message.toolDurationMs === 'number'
          ? { durationMs: message.toolDurationMs }
          : {}),
        ...(typeof message.timestamp === 'number' ? { at: message.timestamp } : {}),
      });
      continue;
    }
    if (message.role !== 'assistant') continue;
    for (const part of message.content) {
      if (part.type !== 'toolCall') continue;
      if (part.id) seenCallIds.add(part.id);
      const command = extractActivityCommand(part.arguments);
      calls.push({
        id: part.id,
        name: part.name,
        ...(typeof message.timestamp === 'number' ? { at: message.timestamp } : {}),
        ...(command ? { command } : {}),
      });
    }
  }

  if (live) {
    for (const liveCall of live.calls) {
      if (
        liveCall.endedAt !== undefined &&
        liveCall.ok !== undefined &&
        !results.has(liveCall.id)
      ) {
        results.set(liveCall.id, {
          isError: !liveCall.ok,
          ...(liveCall.durationMs === undefined ? {} : { durationMs: liveCall.durationMs }),
          at: liveCall.endedAt,
        });
      }
      if (!liveCall.name || seenCallIds.has(liveCall.id)) continue;
      seenCallIds.add(liveCall.id);
      calls.push({
        id: liveCall.id,
        name: liveCall.name,
        at: liveCall.startedAt,
        ...(liveCall.command ? { command: liveCall.command } : {}),
      });
    }
  }

  const kept = calls.slice(-Math.max(0, Math.floor(limit)));
  return kept.map((call) => {
    const result = call.id ? results.get(call.id) : undefined;
    return {
      name: call.name,
      ...(result ? { ok: !result.isError } : { pending: true }),
      ...(result?.durationMs === undefined ? {} : { durationMs: result.durationMs }),
      ...(result?.at === undefined && call.at === undefined ? {} : { at: result?.at ?? call.at }),
      ...(call.command ? { command: call.command } : {}),
    };
  });
}
