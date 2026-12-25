import {
  type ConversationsPatch,
  diffConversations,
  mergeConversationOrder,
  parseConversationsPatch,
  type SequencedConversationsPatch,
} from '@shared/conversationsPatch';
import { canRetryHistoryLoad, hasAuthoritativeMessages } from './messageCache';
import { hydratePersistedConversation, RUNTIME_CONVERSATION_KEYS } from './persistSnapshot';

const RUNTIME_KEYS: ReadonlySet<string> = new Set(RUNTIME_CONVERSATION_KEYS);

interface PatchTarget<C> {
  conversations: Record<string, C>;
  order: string[];
  activeId: string | null;
}

/** 换了会话文件，或活跃时间往前走了 */
function hasNewContent(before: object, after: Record<string, unknown>): boolean {
  const prev = before as Record<string, unknown>;
  const time = (value: unknown) => (typeof value === 'number' ? value : 0);
  return (
    (Boolean(after.sessionFile) && after.sessionFile !== prev.sessionFile) ||
    time(after.lastActiveAt) > time(prev.lastActiveAt) ||
    time(after.lastUserPromptAt) > time(prev.lastUserPromptAt)
  );
}

export function applyConversationsPatchToState<C extends object>(
  state: PatchTarget<C>,
  patch: ConversationsPatch
): PatchTarget<C> {
  const conversations = { ...state.conversations };
  for (const id of patch.removes) delete conversations[id];
  for (const [id, row] of Object.entries(patch.upserts)) {
    const current = conversations[id];
    if (!current) {
      // 本地已删/从未有过的会话只收到字段级差量时，拼不出完整会话，丢弃
      if (typeof row.set.id !== 'string') continue;
      // 补丁来自落盘形状：空运行态集合被省略。不补齐的话 customEntries.length / toolOutputs 会抛。
      conversations[id] = hydratePersistedConversation({
        ...row.set,
        messages: [],
      }) as C;
      continue;
    }
    const merged: Record<string, unknown> = Object.fromEntries(Object.entries(current));
    for (const key of row.unset) if (!RUNTIME_KEYS.has(key)) delete merged[key];
    for (const [key, value] of Object.entries(row.set)) {
      if (!RUNTIME_KEYS.has(key)) merged[key] = value;
    }
    // 读空过的会话在别的窗口有了新内容：作废收口，下次打开重读
    if (
      canRetryHistoryLoad(merged) &&
      !hasAuthoritativeMessages(
        (merged.messages ?? []) as { optimistic?: boolean }[],
        merged.priorGenerations as { pages: readonly unknown[] } | undefined
      ) &&
      hasNewContent(current, merged)
    ) {
      delete merged.historyLoadAttempted;
    }
    // 未读是写方按自己的 activeId 判的；本端正在看就是已读，写回会把 false 同步回去
    if (merged.unread === true && id === state.activeId) {
      merged.unread = false;
    }
    conversations[id] = merged as C;
  }
  const exists = (id: string) => id in conversations;
  const base = patch.order
    ? mergeConversationOrder(state.order, patch.order, exists)
    : state.order.filter(exists);
  const listed = new Set(base);
  const added = Object.keys(patch.upserts).filter((id) => exists(id) && !listed.has(id));
  const order = [...added, ...base];
  const activeId = state.activeId && !exists(state.activeId) ? (order[0] ?? null) : state.activeId;
  return { conversations, order, activeId };
}

/**
 * 写回被拒或校对发现磁盘变了：整份重读后以当前内存为基线求差，磁盘上没有的字段在内存里也删掉，
 * 否则旧内存里 Main 已清掉的字段（如 goal）留着，下次写回又被当成本端改动落盘。
 * 只在内存里的会话（btw、刚建还没落盘的）不删；运行态字段不参与比较。
 */
export function resyncConversationsState<C extends object>(
  state: PatchTarget<C>,
  disk: unknown
): PatchTarget<C> {
  const persisted: Record<string, Record<string, unknown>> = {};
  for (const [id, conversation] of Object.entries(state.conversations)) {
    const row: Record<string, unknown> = { ...(conversation as Record<string, unknown>) };
    for (const key of RUNTIME_KEYS) delete row[key];
    persisted[id] = row;
  }
  const patch = diffConversations(
    { state: { conversations: persisted, order: state.order } },
    disk
  );
  return applyConversationsPatchToState(state, { ...patch, removes: [] });
}

/** 已应用补丁的序号，persist 写回时作为确认号上报给 Main */
let appliedSeq = 0;
let hydrated = false;
const buffered: SequencedConversationsPatch[] = [];

export const conversationsAppliedSeq = (): number => appliedSeq;

/** 磁盘读回的序号：之后推送的补丁都还没应用 */
export function resetConversationsAppliedSeq(seq: number): void {
  appliedSeq = seq;
}

/** 先推进确认号再返回新状态：persist 在 setState 的同步回调里读到的确认号与值一致 */
export function applySequencedConversationsPatch<C extends object>(
  state: PatchTarget<C>,
  patch: SequencedConversationsPatch
): PatchTarget<C> {
  if (patch.seq <= appliedSeq) return state;
  appliedSeq = Math.max(appliedSeq, patch.seq);
  return applyConversationsPatchToState(state, patch);
}

/**
 * 水合前的补丁只缓存：水合会用磁盘值盖掉内存，丢弃等于永久丢失 Main 的插入。
 * 水合后返回补丁由调用方立即应用。
 */
export function queueConversationsPatch(value: unknown): SequencedConversationsPatch | null {
  const patch = parseConversationsPatch(value);
  if (!patch) return null;
  if (!hydrated) {
    buffered.push(patch);
    return null;
  }
  return patch;
}

export function flushBufferedConversationsPatches(): SequencedConversationsPatch[] {
  hydrated = true;
  return buffered.splice(0);
}
