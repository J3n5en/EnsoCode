import type { GitErrorCode, GitStatusResult } from '@shared/types/git';
import { useCallback, useEffect, useRef } from 'react';
import { create } from 'zustand';

/**
 * 按会话共享的 Git 状态：Git 面板与文件树读同一份 git status，同一会话只有一个轮询。
 * 任一消费方可见才读；有 Git 写操作在跑时不读，免得和它抢 index.lock。
 */

export type GitStatusSnapshot = Extract<GitStatusResult, { ok: true }>;
export type GitStatusFailure = { code?: GitErrorCode; message: string };

export interface GitStatusEntry {
  /** 读状态时的工作区根；换了根（如迁入 worktree）旧数据作废 */
  scope: string;
  status: GitStatusSnapshot | null;
  failure: GitStatusFailure | null;
  loading: boolean;
}

export const useGitStatusStore = create<{ byConversation: Record<string, GitStatusEntry> }>()(
  () => ({ byConversation: {} })
);

interface GitStatusSource {
  conversationId: string;
  projectId: string;
  scope: string;
}

interface Consumer {
  enabled: boolean;
}

interface Poller {
  source: GitStatusSource;
  consumers: Set<Consumer>;
  timer: number | null;
  onFocus: (() => void) | null;
  /** 在途读取的序号，0 为空闲；序号对不上的结果直接丢弃 */
  inFlight: number;
  sequence: number;
  mutations: number;
}

const POLL_MS = 5000;
/** 只有用户在应用外动手才会变：git init、安装 git、safe.directory。周期轮询不再重试。 */
const STABLE_FAILURES = new Set<GitErrorCode>(['not-repo', 'missing-git', 'dubious-ownership']);
const pollers = new Map<string, Poller>();

function writeEntry(conversationId: string, entry: GitStatusEntry): void {
  useGitStatusStore.setState((state) => ({
    byConversation: { ...state.byConversation, [conversationId]: entry },
  }));
}

function dropEntry(conversationId: string): void {
  useGitStatusStore.setState((state) => {
    if (!(conversationId in state.byConversation)) return state;
    const byConversation = { ...state.byConversation };
    delete byConversation[conversationId];
    return { byConversation };
  });
}

function current(poller: Poller, sequence: number): boolean {
  return pollers.get(poller.source.conversationId) === poller && poller.sequence === sequence;
}

async function read(poller: Poller, force: boolean): Promise<void> {
  if (poller.mutations > 0 || (poller.inFlight !== 0 && !force)) return;
  if (![...poller.consumers].some((consumer) => consumer.enabled)) return;
  const { conversationId, projectId, scope } = poller.source;
  const sequence = ++poller.sequence;
  poller.inFlight = sequence;
  const previous = useGitStatusStore.getState().byConversation[conversationId];
  const known = previous?.scope === scope ? previous : null;
  if (force || !known) {
    writeEntry(conversationId, {
      scope,
      status: known?.status ?? null,
      failure: known?.failure ?? null,
      loading: true,
    });
  }
  let next: GitStatusEntry;
  try {
    const result = await window.electronAPI.git.status({ conversationId, projectId });
    next = result.ok
      ? { scope, status: result, failure: null, loading: false }
      : {
          scope,
          status: null,
          failure: { code: result.code, message: result.error },
          loading: false,
        };
  } catch {
    next = {
      scope,
      status: null,
      failure: { message: 'Could not read Git status.' },
      loading: false,
    };
  } finally {
    if (poller.inFlight === sequence) poller.inFlight = 0;
  }
  if (current(poller, sequence)) writeEntry(conversationId, next);
}

function attach(source: GitStatusSource, consumer: Consumer): Poller {
  let poller = pollers.get(source.conversationId);
  if (!poller) {
    const created: Poller = {
      source,
      consumers: new Set(),
      timer: null,
      onFocus: null,
      inFlight: 0,
      sequence: 0,
      mutations: 0,
    };
    created.onFocus = () => void read(created, false);
    created.timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
      const entry = useGitStatusStore.getState().byConversation[created.source.conversationId];
      const code = entry?.scope === created.source.scope ? entry.failure?.code : undefined;
      if (code && STABLE_FAILURES.has(code)) return;
      void read(created, false);
    }, POLL_MS);
    window.addEventListener('focus', created.onFocus);
    pollers.set(source.conversationId, created);
    poller = created;
  } else if (poller.source.projectId !== source.projectId || poller.source.scope !== source.scope) {
    // 同一会话换了工作区根：以最新的为准，在途结果与旧数据一起作废
    poller.source = source;
    poller.sequence += 1;
    poller.inFlight = 0;
    dropEntry(source.conversationId);
  }
  poller.consumers.add(consumer);
  return poller;
}

function detach(poller: Poller, consumer: Consumer): void {
  poller.consumers.delete(consumer);
  if (poller.consumers.size > 0 || pollers.get(poller.source.conversationId) !== poller) return;
  if (poller.timer !== null) window.clearInterval(poller.timer);
  if (poller.onFocus) window.removeEventListener('focus', poller.onFocus);
  poller.timer = null;
  poller.onFocus = null;
  poller.sequence += 1;
  pollers.delete(poller.source.conversationId);
  dropEntry(poller.source.conversationId);
}

/** Git 写操作开始：在返回的释放函数调用前不读状态，在途读取的结果也不落地 */
export function beginGitStatusMutation(source: {
  conversationId: string;
  projectId: string;
}): () => void {
  const poller = pollers.get(source.conversationId);
  if (!poller) return () => {};
  poller.mutations += 1;
  poller.sequence += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    poller.mutations -= 1;
  };
}

export function useGitStatus({
  conversationId,
  projectId,
  scope,
  enabled,
  refreshKey,
}: {
  conversationId: string;
  projectId: string;
  scope: string;
  enabled: boolean;
  refreshKey?: string;
}): {
  status: GitStatusSnapshot | null;
  failure: GitStatusFailure | null;
  loading: boolean;
  refresh: (visible?: boolean) => void;
} {
  const consumerRef = useRef<Consumer | null>(null);
  if (consumerRef.current === null) consumerRef.current = { enabled: false };
  const consumer = consumerRef.current;
  const pollerRef = useRef<Poller | null>(null);
  /** 上次同步时的 enabled / refreshKey；null 表示轮询刚挂上，还没读过 */
  const seenRef = useRef<{ enabled: boolean; refreshKey?: string } | null>(null);

  useEffect(() => {
    const poller = attach({ conversationId, projectId, scope }, consumer);
    pollerRef.current = poller;
    return () => {
      pollerRef.current = null;
      seenRef.current = null;
      detach(poller, consumer);
    };
  }, [conversationId, projectId, scope, consumer]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 换工作区根要重新同步一次（上面的 effect 刚换了轮询）
  useEffect(() => {
    const poller = pollerRef.current;
    if (!poller) return;
    consumer.enabled = enabled;
    const seen = seenRef.current;
    seenRef.current = { enabled, refreshKey };
    if (enabled && !seen?.enabled) void read(poller, false);
    else if (seen && seen.refreshKey !== refreshKey) void read(poller, true);
  }, [conversationId, projectId, scope, consumer, enabled, refreshKey]);

  const refresh = useCallback((visible = false) => {
    const poller = pollerRef.current;
    if (poller) void read(poller, visible);
  }, []);

  const entry = useGitStatusStore((state) => state.byConversation[conversationId]);
  const own = entry?.scope === scope ? entry : undefined;
  return {
    status: own?.status ?? null,
    failure: own?.failure ?? null,
    loading: own?.loading ?? true,
    refresh,
  };
}
