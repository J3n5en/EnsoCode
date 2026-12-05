import type { Conversation } from './index';

type PersistableConversation = {
  messages?: { timestamp?: number }[];
  lastActiveAt?: number;
  createdAt: number;
  started?: boolean;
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

function persistOne(conversation: PersistableConversation): PersistableConversation {
  const kept: PersistableConversation = { ...conversation };
  for (const key of RUNTIME_CONVERSATION_KEYS) Reflect.deleteProperty(kept, key);
  // 逐项条目占整份会话记录的大半（每条都列一遍工具清单），远程界面启动要整份下载；会话再跑起来 worker 会重发
  const occupancy = conversation.occupancy as { parts?: unknown } | undefined;
  if (occupancy && typeof occupancy === 'object' && 'parts' in occupancy) {
    const { parts: _parts, ...totals } = occupancy;
    kept.occupancy = totals;
  }
  const orphaned = conversation.started === true && !conversation.sessionFile;
  kept.lastActiveAt =
    conversation.messages?.at(-1)?.timestamp ?? conversation.lastActiveAt ?? conversation.createdAt;
  if (orphaned) {
    kept.status = 'failed';
    kept.error = 'Session ended — history not restored';
  } else {
    // 被应用退出打断的会话重启后仍是 interrupted：用户要能看到原因再决定重试
    kept.status = conversation.status === 'interrupted' ? 'interrupted' : 'idle';
  }
  return kept;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 水合时补齐持久化省略的运行态默认集合，避免 1000+ 会话落盘/缓存重复携带空数组与空对象。
 */
export function hydratePersistedConversation<T extends Record<string, unknown>>(
  conversation: T
): T {
  const c = conversation as Record<string, unknown>;
  return {
    ...conversation,
    messages: Array.isArray(c.messages) ? c.messages : [],
    commands: Array.isArray(c.commands) ? c.commands : [],
    customEntries: Array.isArray(c.customEntries) ? c.customEntries : [],
    dispatchMainEvents: isPlainRecord(c.dispatchMainEvents) ? c.dispatchMainEvents : {},
    lastSeq: typeof c.lastSeq === 'number' ? c.lastSeq : 0,
    spawning: typeof c.spawning === 'boolean' ? c.spawning : false,
    started: typeof c.started === 'boolean' ? c.started : false,
    status: typeof c.status === 'string' ? c.status : 'idle',
    toolOutputs: isPlainRecord(c.toolOutputs) ? c.toolOutputs : {},
    toolStartedAt: isPlainRecord(c.toolStartedAt) ? c.toolStartedAt : {},
    toolDeadlineAt: isPlainRecord(c.toolDeadlineAt) ? c.toolDeadlineAt : {},
    toolEnded: isPlainRecord(c.toolEnded) ? c.toolEnded : {},
    toolTodos: isPlainRecord(c.toolTodos) ? c.toolTodos : {},
    pendingApprovals: Array.isArray(c.pendingApprovals) ? c.pendingApprovals : [],
    pendingAsks: Array.isArray(c.pendingAsks) ? c.pendingAsks : [],
    backgroundTasks: Array.isArray(c.backgroundTasks) ? c.backgroundTasks : [],
    subagents: Array.isArray(c.subagents) ? c.subagents : [],
  };
}

export function hydratePersistedSessions(persisted: unknown): unknown {
  if (!isPlainRecord(persisted) || !isPlainRecord(persisted.conversations)) return persisted;
  const hydrated: Record<string, unknown> = {};
  for (const [id, row] of Object.entries(persisted.conversations)) {
    hydrated[id] = isPlainRecord(row) ? hydratePersistedConversation(row) : row;
  }
  return { ...persisted, conversations: hydrated };
}

/** 结构化浅/深相等，按 JSON 语义忽略 undefined 值，免去为 1000+ 会话常驻整份 JSON.stringify 字符串 */
function persistedValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!persistedValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  let countA = 0;
  for (const key of Object.keys(objA)) {
    const valA = objA[key];
    if (valA === undefined) continue;
    countA += 1;
    if (!persistedValuesEqual(valA, objB[key])) return false;
  }
  let countB = 0;
  for (const key of Object.keys(objB)) {
    if (objB[key] !== undefined) countB += 1;
  }
  return countA === countB;
}

type PersistedEntry = {
  value: PersistableConversation;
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

function entryOf(conversation: PersistableConversation): PersistedEntry {
  const queuedStamp = conversation.queuedStart;
  let entry = entries.get(conversation);
  if (entry && entry.queuedStamp !== queuedStamp) entry = undefined;
  if (!entry) {
    entry = { value: persistOne(conversation), queuedStamp };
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
  for (const [id, conversation] of Object.entries(state.conversations)) {
    if (conversation.btwParentId) continue;
    let entry = entryOf(conversation);
    const old = previous?.entries.get(id);
    if (old && old !== entry && persistedValuesEqual(old.value, entry.value)) {
      old.queuedStamp = conversation.queuedStart;
      entry = old;
      entries.set(conversation, old);
    }
    if (old !== entry) changed = true;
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
  cached = { entries: next, order, value };
  return value;
}
