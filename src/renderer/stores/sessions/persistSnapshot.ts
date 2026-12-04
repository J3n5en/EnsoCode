import type { Conversation } from './index';

type PersistableConversation = {
  messages: { timestamp?: number }[];
  lastActiveAt?: number;
  createdAt: number;
  started: boolean;
  sessionFile?: string;
  status?: string;
} & Partial<Record<keyof Conversation, unknown>>;

export interface SessionsPersistSlice {
  conversations: Record<string, PersistableConversation>;
  order: string[];
  activeId: string | null;
}

export const RUNTIME_CONVERSATION_KEYS = [
  'messages',
  'priorGenerations',
  'requestBody',
  'historyBaseIndex',
  'commands',
  'customEntries',
  'dispatchMainEvents',
  'generation',
  'lastSeq',
  'spawning',
  'error',
  'spawnRejection',
  'started',
  'status',
  'runStartedAt',
  'lastOutputAt',
  'toolOutputs',
  'toolStartedAt',
  'toolDeadlineAt',
  'toolEnded',
  'toolTodos',
  'pendingApprovals',
  'pendingAsks',
  'historyOnly',
  'historyLoadAttempted',
  'historyLoading',
  'syncStalled',
  'reloading',
  'backgroundTasks',
  'subagents',
  'activeTabId',
  'draftText',
  'worktreeMissing',
  'workspaceMigrating',
  'abortRequested',
  'compaction',
  'compactionError',
  'rewinding',
  'restoringFiles',
  // 标题总结的运行态：在飞 Map 随重启作废，失败与摘要都不值得跨重启保留
  'titleSummaryPending',
  'titleSummaryError',
  'lastTurnDigest',
] as const;

/**
 * 照常持久化、但运行中每回合都在变的元数据：只有它们变了时晚些落盘（与下一次实质变化一起写，
 * 或慢窗口到期、进托盘 / 更新 / 卸载页面时写）。崩溃至多丢最后一个慢窗口里的这几项：
 * 活跃时刻只影响重启后的排序，计时随新一代归零，用量与占用在会话再 spawn 时由 worker 重发。
 */
const VOLATILE_PERSIST_KEYS = ['lastActiveAt', 'activeMs', 'usageTotals', 'occupancy'] as const;
/** 实质变化（归档、改名、新会话、排队消息……）：空闲后第一笔立即写，之后 1 秒内的变化合并 */
const STABLE_WRITE_INTERVAL_MS = 1_000;
/** 只有上面几项变化时的落盘间隔 */
const VOLATILE_WRITE_INTERVAL_MS = 30_000;

function persistOne(conversation: PersistableConversation): PersistableConversation {
  const kept: PersistableConversation = { ...conversation };
  for (const key of RUNTIME_CONVERSATION_KEYS) Reflect.deleteProperty(kept, key);
  // 逐项条目占整份会话记录的大半（每条都列一遍工具清单），远程界面启动要整份下载；会话再跑起来 worker 会重发
  const occupancy = conversation.occupancy as { parts?: unknown } | undefined;
  if (occupancy && typeof occupancy === 'object' && 'parts' in occupancy) {
    const { parts: _parts, ...totals } = occupancy;
    kept.occupancy = totals;
  }
  return {
    ...kept,
    lastActiveAt:
      conversation.messages.at(-1)?.timestamp ??
      conversation.lastActiveAt ??
      conversation.createdAt,
    messages: [],
    priorGenerations: undefined,
    historyBaseIndex: undefined,
    commands: [],
    customEntries: [],
    dispatchMainEvents: {},
    generation: undefined,
    lastSeq: 0,
    spawning: false,
    error: undefined,
    ...(conversation.started && !conversation.sessionFile
      ? { status: 'failed', error: 'Session ended — history not restored' }
      : // 被应用退出打断的会话重启后仍是 interrupted：用户要能看到原因再决定重试
        { status: conversation.status === 'interrupted' ? 'interrupted' : 'idle' }),
    started: false,
    runStartedAt: undefined,
    lastOutputAt: undefined,
    toolOutputs: {},
    toolStartedAt: {},
    toolDeadlineAt: {},
    toolEnded: {},
    toolTodos: {},
    pendingApprovals: [],
    pendingAsks: [],
    historyOnly: undefined,
    historyLoadAttempted: undefined,
    historyLoading: undefined,
    syncStalled: undefined,
    reloading: undefined,
    backgroundTasks: [],
    subagents: [],
    activeTabId: undefined,
    draftText: undefined,
    worktreeMissing: undefined,
    workspaceMigrating: undefined,
    abortRequested: undefined,
    compaction: undefined,
    compactionError: undefined,
    rewinding: undefined,
    restoringFiles: undefined,
    titleSummaryPending: undefined,
    titleSummaryError: undefined,
    lastTurnDigest: undefined,
  };
}

type PersistedEntry = {
  value: PersistableConversation;
  json: string;
  /** 去掉易变元数据后的序列化，用来判断这次变化是否只动了易变元数据 */
  stableJson: string;
  /** queuedStart 的对象身份。同一会话对象上删掉它时必须重算，不能把旧值写回去 */
  queuedStamp: unknown;
};

// 每次 set 都会 partialize：按会话对象身份缓存，流式时只有活跃会话重算，其余几百个直接复用
const entries = new WeakMap<PersistableConversation, PersistedEntry>();
let cached: {
  entries: Map<string, PersistedEntry>;
  order: string[];
  value: SessionsPersistSlice;
} | null = null;
/** 实质内容的版本号：只有易变元数据之外的部分变了才递增 */
let stableRevision = 0;
const revisions = new WeakMap<SessionsPersistSlice, number>();

function stableJsonOf(value: PersistableConversation): string {
  const stable: Record<string, unknown> = { ...value };
  for (const key of VOLATILE_PERSIST_KEYS) delete stable[key];
  return JSON.stringify(stable);
}

function entryOf(conversation: PersistableConversation): PersistedEntry {
  const queuedStamp = conversation.queuedStart;
  let entry = entries.get(conversation);
  if (entry && entry.queuedStamp !== queuedStamp) entry = undefined;
  if (!entry) {
    const value = persistOne(conversation);
    entry = { value, json: JSON.stringify(value), stableJson: stableJsonOf(value), queuedStamp };
    entries.set(conversation, entry);
  }
  return entry;
}

export function cachedPartializeSessions(state: SessionsPersistSlice): SessionsPersistSlice {
  const keep = (id: string): boolean =>
    Boolean(state.conversations[id]) && !state.conversations[id]?.btwParentId;
  const listed = (id: string): boolean => keep(id) && !state.conversations[id]?.parentId;
  const previous = cached;
  const next = new Map<string, PersistedEntry>();
  let changed = !previous;
  let stableChanged = !previous;
  for (const [id, conversation] of Object.entries(state.conversations)) {
    if (conversation.btwParentId) continue;
    let entry = entryOf(conversation);
    const old = previous?.entries.get(id);
    if (old && old !== entry && old.json === entry.json) {
      old.queuedStamp = conversation.queuedStart;
      entry = old;
      entries.set(conversation, old);
    }
    if (old !== entry) changed = true;
    if (old?.stableJson !== entry.stableJson) stableChanged = true;
    next.set(id, entry);
  }
  const order = state.order.filter(listed);
  const activeParent = state.activeId ? state.conversations[state.activeId]?.parentId : undefined;
  const activeRoot =
    typeof activeParent === 'string' && listed(activeParent) ? activeParent : state.activeId;
  const activeId = activeRoot && listed(activeRoot) ? activeRoot : (order[0] ?? null);
  if (
    previous &&
    !changed &&
    previous.entries.size === next.size &&
    previous.value.activeId === activeId &&
    previous.order.length === order.length &&
    previous.order.every((id, index) => order[index] === id)
  ) {
    return previous.value;
  }
  const value: SessionsPersistSlice = {
    conversations: Object.fromEntries([...next].map(([id, entry]) => [id, entry.value])),
    order,
    activeId,
  };
  const sameShape =
    previous &&
    previous.entries.size === next.size &&
    previous.value.activeId === activeId &&
    previous.order.length === order.length &&
    previous.order.every((id, index) => order[index] === id);
  if (stableChanged || !sameShape) stableRevision++;
  revisions.set(value, stableRevision);
  cached = { entries: next, order, value };
  return value;
}

/** 会话表两次写回之间的最小间隔：上次写出之后只动了易变元数据就走慢窗口 */
export function sessionsWriteIntervalMs(
  previous: SessionsPersistSlice | undefined,
  next: SessionsPersistSlice
): number {
  const before = previous && revisions.get(previous);
  return before !== undefined && before === revisions.get(next)
    ? VOLATILE_WRITE_INTERVAL_MS
    : STABLE_WRITE_INTERVAL_MS;
}
