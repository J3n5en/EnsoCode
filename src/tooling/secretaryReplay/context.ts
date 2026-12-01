import type { InboundTurn } from '../secretaryAudit/types';
import type { ReplayAssistantPart, ReplayMessage, ReplayTool } from './types';

export const HISTORY_TURNS = 10;
export const HISTORY_TOKEN_LIMIT = 15_000;
/** 历史里单个工具结果的字符上限：真实会话也会被 microcompact 收窄，回放不把大结果原样塞满预算 */
export const HISTORY_TOOL_RESULT_CHARS = 4_000;

/** 粗估 token：ASCII 约 4 字符 1 token，非 ASCII（中文等）按 1 字符 1 token，偏保守 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (const ch of text) {
    if ((ch.codePointAt(0) ?? 0) < 128) ascii += 1;
    else other += 1;
  }
  return Math.ceil(ascii / 4) + other;
}

export function messageTokens(message: ReplayMessage): number {
  if (message.role === 'user') return estimateTokens(message.content) + 4;
  if (message.role === 'toolResult')
    return message.content.reduce((sum, part) => sum + estimateTokens(part.text), 8);
  return message.content.reduce((sum, part) => {
    if (part.type === 'text') return sum + estimateTokens(part.text);
    if (part.type === 'thinking') return sum;
    return sum + estimateTokens(part.name + JSON.stringify(part.arguments ?? {})) + 8;
  }, 4);
}

export function toolsTokens(tools: readonly ReplayTool[]): number {
  return tools.reduce(
    (sum, tool) =>
      sum +
      estimateTokens(tool.name + tool.description + JSON.stringify(tool.parameters ?? {})) +
      8,
    0
  );
}

function clip(text: string, max: number): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}\n…(truncated ${text.length - max} chars)`;
}

function asArgs(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 一个录制回合 → 用户消息 + 交替的 assistant(toolCall/text) 与 toolResult 消息 */
export function turnToMessages(turn: InboundTurn): ReplayMessage[] {
  const messages: ReplayMessage[] = [{ role: 'user', content: turn.rawText, timestamp: turn.tsMs }];
  let pending: ReplayAssistantPart[] = [];
  let pendingAt = turn.tsMs;
  let results: ReplayMessage[] = [];
  const flush = () => {
    if (pending.length > 0)
      messages.push({ role: 'assistant', content: pending, timestamp: pendingAt });
    messages.push(...results);
    pending = [];
    results = [];
  };
  for (const step of turn.steps) {
    if (step.type === 'text') {
      if (results.length > 0) flush();
      if (pending.length === 0) pendingAt = step.atMs;
      pending.push({ type: 'text', text: step.text });
      continue;
    }
    const call = step.call;
    if (results.length > 0 && pending.length === 0) flush();
    if (pending.length === 0) pendingAt = call.atMs;
    pending.push({ type: 'toolCall', id: call.id, name: call.name, arguments: asArgs(call.args) });
    results.push({
      role: 'toolResult',
      toolCallId: call.id,
      toolName: call.name,
      content: [
        {
          type: 'text',
          text: clip(call.resultText ?? '(no result recorded)', HISTORY_TOOL_RESULT_CHARS),
        },
      ],
      isError: call.isError,
      timestamp: call.atMs,
    });
    // 同一条 assistant 里的多个工具调用共用一组结果；下一段文字或下一次独立调用时落盘
    flush();
  }
  flush();
  // 录制里只有静默、没有文字时补一条空 assistant 会被供应商拒绝，这里不补
  return messages;
}

export interface HistorySelection {
  turns: InboundTurn[];
  messages: ReplayMessage[];
  tokens: number;
  droppedTurns: number;
}

/**
 * 事件前最近 N 个回合，合计超过 token 上限时从最旧的整回合开始丢；
 * 最新一个回合本身就超限时也丢掉（宁可少给，不截半个回合造成工具调用无结果）。
 */
export function selectHistory(
  history: readonly InboundTurn[],
  maxTurns = HISTORY_TURNS,
  tokenLimit = HISTORY_TOKEN_LIMIT
): HistorySelection {
  const recent = history.slice(Math.max(0, history.length - maxTurns));
  const blocks = recent.map((turn) => {
    const messages = turnToMessages(turn);
    return { turn, messages, tokens: messages.reduce((s, m) => s + messageTokens(m), 0) };
  });
  let total = blocks.reduce((s, b) => s + b.tokens, 0);
  let start = 0;
  while (start < blocks.length && total > tokenLimit) {
    total -= (blocks[start] as (typeof blocks)[number]).tokens;
    start += 1;
  }
  const kept = blocks.slice(start);
  return {
    turns: kept.map((b) => b.turn),
    messages: kept.flatMap((b) => b.messages),
    tokens: total,
    droppedTurns: start + (history.length - recent.length),
  };
}

export interface ReplayContext {
  system: string;
  tools: ReplayTool[];
  messages: ReplayMessage[];
  historyTurns: number;
  historyTokens: number;
  /** 前缀（系统提示 + 工具 + 简报）与本样本独有部分的 token 估算，dry-run 估成本用 */
  prefixTokens: number;
  sampleTokens: number;
}

export function buildReplayContext(input: {
  system: string;
  tools: ReplayTool[];
  brief: string | null;
  history: readonly InboundTurn[];
  turn: InboundTurn;
  maxTurns?: number;
  tokenLimit?: number;
}): ReplayContext {
  const selection = selectHistory(input.history, input.maxTurns, input.tokenLimit);
  const messages: ReplayMessage[] = [];
  if (input.brief)
    messages.push({ role: 'user', content: input.brief, timestamp: input.turn.tsMs - 1 });
  messages.push(...selection.messages);
  messages.push({ role: 'user', content: input.turn.rawText, timestamp: input.turn.tsMs });
  // 共享前缀只算系统提示与工具（同成员跨样本走缓存）；简报随代变化，按样本独有部分算（偏保守）
  const prefixTokens = estimateTokens(input.system) + toolsTokens(input.tools);
  const sampleTokens =
    (input.brief ? estimateTokens(input.brief) : 0) +
    selection.tokens +
    estimateTokens(input.turn.rawText);
  return {
    system: input.system,
    tools: input.tools,
    messages: mergeAdjacentUsers(messages),
    historyTurns: selection.turns.length,
    historyTokens: selection.tokens,
    prefixTokens,
    sampleTokens,
  };
}

/** 简报与首个历史用户消息相邻时合并：部分供应商要求 user/assistant 交替 */
function mergeAdjacentUsers(messages: ReplayMessage[]): ReplayMessage[] {
  const out: ReplayMessage[] = [];
  for (const message of messages) {
    const last = out[out.length - 1];
    if (last && last.role === 'user' && message.role === 'user') {
      out[out.length - 1] = { ...last, content: `${last.content}\n\n${message.content}` };
      continue;
    }
    out.push(message);
  }
  return out;
}
