import { randomUUID } from 'node:crypto';

/**
 * 实时消息对象到稳定 messageId 的映射：
 * pi 在通知 listener 之后才把 message_end 落盘并分配 entry id，实时路径先用这里分配的 id，
 * 之后 transcript/投影按原始对象身份回取同一个 id，压缩插入摘要后行 key 也不会变化。
 * 冷启动从 jsonl 恢复的消息没有实时对象，统一回落到 branch entry id。
 */
const liveMessageIds = new WeakMap<object, string>();

export function newLiveMessageId(): string {
  return randomUUID();
}

export function bindLiveMessageId(raw: unknown, id: string): void {
  if (!raw || typeof raw !== 'object') return;
  liveMessageIds.set(raw as object, id);
}

export function liveMessageIdOf(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  return liveMessageIds.get(raw as object);
}

export function rememberLiveMessageId(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const key = raw as object;
  let id = liveMessageIds.get(key);
  if (!id) {
    id = newLiveMessageId();
    liveMessageIds.set(key, id);
  }
  return id;
}
