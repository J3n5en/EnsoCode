import type { FilesLinkQuery, FilesLinkResolution } from '@shared/types';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

/**
 * 聊天文件链接「在哪、能不能打开」的批量判定与缓存。
 * - 同一 50ms 窗口内的请求按会话合并成一次 IPC，单批 ≤ 200 条；
 * - 缓存按「工作区 + 查询」：能打开的到下一次进入会话（epoch 递增）前有效，
 *   打不开的 30 秒后过期；过期条目先照旧显示，重新挂载时后台复查。
 */
export interface FileLinkScope {
  conversationId: string;
  projectId: string;
  cwd?: string;
}

export type FileLinkState =
  | {
      status: 'ok';
      rel: string;
      kind: 'file' | 'dir';
      /** 命中另一个已注册项目（含其 worktree）：打开前要先切到那个工作区 */
      projectId?: string;
      worktreeConversationId?: string;
    }
  /** 多个项目都有这个相对路径，Main 不猜 */
  | { status: 'ambiguous'; projectIds: string[] }
  | { status: 'missing' };

const BATCH_DELAY_MS = 50;
export const FILE_LINK_BATCH_MAX = 200;
export const FILE_LINK_CACHE_MAX = 2000;
const MISSING_TTL_MS = 30_000;
const MISSING: FileLinkState = { status: 'missing' };

interface Entry {
  state: FileLinkState;
  epoch: number;
  at: number;
}

const cache = new Map<string, Entry>();
const listeners = new Map<string, Set<() => void>>();
const inflight = new Set<string>();
const pending = new Map<string, { scope: FileLinkScope; queries: Map<string, FilesLinkQuery> }>();
let timer: ReturnType<typeof setTimeout> | null = null;
let epoch = 0;

/** 实测用：累计 IPC 批次、路径数与往返耗时 */
export const fileLinkStats = { batches: 0, paths: 0, ms: 0 };

const workspaceOf = (scope: FileLinkScope) => scope.cwd ?? `conversation:${scope.conversationId}`;
const queryKeyOf = (query: FilesLinkQuery) =>
  'rel' in query ? `rel\0${query.rel}` : `abs\0${query.abs}`;
const keyOf = (scope: FileLinkScope, query: FilesLinkQuery) =>
  `${workspaceOf(scope)}\0${queryKeyOf(query)}`;

function fresh(entry: Entry | undefined): boolean {
  if (!entry) return false;
  return entry.state.status === 'missing'
    ? Date.now() - entry.at < MISSING_TTL_MS
    : entry.epoch === epoch;
}

function sameState(previous: FileLinkState | undefined, state: FileLinkState): boolean {
  if (!previous || previous.status !== state.status) return false;
  if (state.status === 'missing') return true;
  if (state.status === 'ambiguous')
    return (
      previous.status === 'ambiguous' &&
      previous.projectIds.join('\0') === state.projectIds.join('\0')
    );
  return (
    previous.status === 'ok' &&
    previous.rel === state.rel &&
    previous.kind === state.kind &&
    previous.projectId === state.projectId &&
    previous.worktreeConversationId === state.worktreeConversationId
  );
}

function store(key: string, state: FileLinkState): void {
  const previous = cache.get(key)?.state;
  const same = sameState(previous, state);
  // 内容没变就沿用旧对象，订阅方不重渲染
  if (cache.has(key)) cache.delete(key);
  cache.set(key, { state: same && previous ? previous : state, epoch, at: Date.now() });
  while (cache.size > FILE_LINK_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  if (!same) for (const listener of listeners.get(key) ?? []) listener();
}

function toState(item: FilesLinkResolution | null | undefined): FileLinkState {
  if (!item) return MISSING;
  if (item.scope === 'ambiguous') return { status: 'ambiguous', projectIds: item.projectIds };
  if (item.scope === 'workspace') return { status: 'ok', rel: item.rel, kind: item.kind };
  return {
    status: 'ok',
    rel: item.rel,
    kind: item.kind,
    projectId: item.projectId,
    ...(item.worktreeConversationId ? { worktreeConversationId: item.worktreeConversationId } : {}),
  };
}

async function resolveBatch(
  scope: FileLinkScope,
  queries: FilesLinkQuery[]
): Promise<FileLinkState[]> {
  const started = performance.now();
  try {
    const result = await window.electronAPI.workspaceFiles.resolveLinks({
      conversationId: scope.conversationId,
      projectId: scope.projectId,
      links: queries,
    });
    return queries.map((_, index) => toState(result.ok ? result.items[index] : null));
  } catch {
    return queries.map(() => MISSING);
  } finally {
    fileLinkStats.batches += 1;
    fileLinkStats.paths += queries.length;
    fileLinkStats.ms += performance.now() - started;
  }
}

function flush(): void {
  timer = null;
  const batches = [...pending.values()];
  pending.clear();
  for (const { scope, queries } of batches) {
    const all = [...queries.values()];
    for (let start = 0; start < all.length; start += FILE_LINK_BATCH_MAX) {
      const chunk = all.slice(start, start + FILE_LINK_BATCH_MAX);
      void resolveBatch(scope, chunk).then((states) => {
        chunk.forEach((query, index) => {
          const key = keyOf(scope, query);
          inflight.delete(key);
          store(key, states[index]);
        });
      });
    }
  }
}

function request(scope: FileLinkScope, query: FilesLinkQuery): void {
  const key = keyOf(scope, query);
  const existing = cache.get(key);
  if (inflight.has(key) || fresh(existing)) {
    if (existing) {
      cache.delete(key);
      cache.set(key, existing);
    }
    return;
  }
  inflight.add(key);
  const batchKey = `${scope.conversationId}\0${scope.projectId}`;
  const batch = pending.get(batchKey) ?? { scope, queries: new Map<string, FilesLinkQuery>() };
  batch.queries.set(queryKeyOf(query), query);
  pending.set(batchKey, batch);
  timer ??= setTimeout(flush, BATCH_DELAY_MS);
}

/** 进入会话：能打开的缓存全部视为待复查（显示不变，挂载时后台刷新） */
export function markFileLinksStale(): void {
  epoch += 1;
}

/** 点击前实时确认一次，结果同步回缓存 */
export async function confirmFileLink(
  scope: FileLinkScope,
  query: FilesLinkQuery
): Promise<FileLinkState> {
  const [state] = await resolveBatch(scope, [query]);
  store(keyOf(scope, query), state);
  return state;
}

export function resetFileLinkCache(): void {
  cache.clear();
  inflight.clear();
  pending.clear();
  if (timer) clearTimeout(timer);
  timer = null;
  Object.assign(fileLinkStats, { batches: 0, paths: 0, ms: 0 });
}

/**
 * scope 或 query 为空表示不需要判定（返回 undefined）；enabled=false 时只读缓存不发请求
 * （消息不在视口附近或仍在流式输出）。
 */
export function useFileLink(
  scope: FileLinkScope | null,
  query: FilesLinkQuery | null,
  enabled: boolean
): FileLinkState | undefined {
  const key = scope && query ? keyOf(scope, query) : null;
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!key) return () => {};
      const set = listeners.get(key) ?? new Set<() => void>();
      listeners.set(key, set);
      set.add(onChange);
      return () => {
        set.delete(onChange);
        if (set.size === 0) listeners.delete(key);
      };
    },
    [key]
  );
  const state = useSyncExternalStore(subscribe, () => (key ? cache.get(key)?.state : undefined));
  // biome-ignore lint/correctness/useExhaustiveDependencies: key 已涵盖 scope 与 query
  useEffect(() => {
    if (enabled && scope && query) request(scope, query);
  }, [enabled, key]);
  return state;
}
