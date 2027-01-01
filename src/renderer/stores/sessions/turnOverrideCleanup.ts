/**
 * 会话当前仍存在的轮次身份集合，与 buildTimeline 的 user / plugin 轮次 key 规则一致：
 * - user 行优先用 entryId，没有时退回历史绝对下标字符串；
 * - plugin-message 轮次用消息绝对下标字符串；
 * - 乐观回显与 assistant/toolResult 不产生轮次覆盖。
 */
export function validTurnOverrideIds(conversation: {
  messages: readonly {
    role?: string;
    entryId?: string;
    optimistic?: boolean;
    pluginSource?: unknown;
  }[];
  historyBaseIndex?: number;
}): Set<string> {
  const base = conversation.historyBaseIndex ?? 0;
  const ids = new Set<string>();
  conversation.messages.forEach((message, index) => {
    if (message.optimistic) return;
    if (message.role === 'user') {
      ids.add(message.entryId ?? `${base + index}`);
    } else if (message.role === 'custom' && message.pluginSource) {
      ids.add(`${base + index}`);
    }
  });
  return ids;
}
