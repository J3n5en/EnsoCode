import type { MemoryGovernor, MemorySweepLevel } from '@shared/memoryGovernor';
import type { NodeStatus } from '@shared/types/agent';

/** 空闲这么久的父会话从 worker 释放（jsonl 留盘，再次查看时 renderer 自动 resume）。
 *  比 renderer 正文缓存（5 分钟）长得多：resume 要重跑 runtime/skill/MCP/回放，代价数秒。 */
export const IDLE_SESSION_TTL_MS = 30 * 60_000;
/** 内存压力下更激进的父会话空闲 TTL（5 分钟），仍绝不驱逐活跃运行或有挂起任务的会话。 */
export const PRESSURE_SESSION_TTL_MS = 5 * 60_000;
export const EVICTION_SWEEP_INTERVAL_MS = 60_000;

export interface EvictionCandidate {
  sessionId: string;
  isChild: boolean;
  status: NodeStatus;
  lastActivityAt: number;
  /** 挂起的 approval / ask / capability / 后台任务 / 待投递提醒 / 进行中的轮次 */
  hasPendingWork: boolean;
  /** 仍有 coworker / subagent / 子会话挂在树上 */
  hasChildren: boolean;
}

export interface PressureEvictionOptions {
  /** 压力回收空闲阈值，默认 PRESSURE_SESSION_TTL_MS（5 分钟） */
  ttl?: number;
  /** 单次压力回收上限，默认不限 */
  maxEvict?: number;
}

export type SessionEvictionAction =
  | ((sessionIds: string[], level: MemorySweepLevel) => number)
  | ((sessionIds: string[], level: MemorySweepLevel) => void);

export interface SessionEvictionGovernorOptions {
  getCandidates: () => readonly EvictionCandidate[];
  getPinned: () => ReadonlySet<string>;
  evict: SessionEvictionAction;
  name?: string;
  idleTtlMs?: number;
  pressureTtlMs?: number;
  pressureMaxEvict?: number;
  now?: () => number;
}

function isSafelyEvictableParent(c: EvictionCandidate, pinned: ReadonlySet<string>): boolean {
  return (
    !c.isChild &&
    !pinned.has(c.sessionId) &&
    c.status === 'idle' &&
    !c.hasPendingWork &&
    !c.hasChildren
  );
}

/** 挑出可安全 release 的父会话 id。子会话从不单独回收，随父会话一起释放。 */
export function selectEvictable(
  candidates: readonly EvictionCandidate[],
  pinned: ReadonlySet<string>,
  now: number,
  ttl = IDLE_SESSION_TTL_MS
): string[] {
  return candidates
    .filter((c) => isSafelyEvictableParent(c, pinned) && now - c.lastActivityAt >= ttl)
    .map((c) => c.sessionId);
}

/**
 * 内存压力下的激进父会话驱逐策略：
 * - 缩短空闲 TTL（默认 5 分钟），并按最久未活跃优先排序；
 * - 严格守住安全边界：绝不驱逐活跃运行中（非 idle）、有挂起任务、有子会话或 pinned 的会话。
 */
export function selectPressureEvictable(
  candidates: readonly EvictionCandidate[],
  pinned: ReadonlySet<string>,
  now: number,
  options: PressureEvictionOptions = {}
): string[] {
  const ttl = options.ttl ?? PRESSURE_SESSION_TTL_MS;
  const eligible = candidates
    .filter((c) => isSafelyEvictableParent(c, pinned) && now - c.lastActivityAt >= ttl)
    .sort((a, b) => a.lastActivityAt - b.lastActivityAt)
    .map((c) => c.sessionId);
  if (options.maxEvict !== undefined) {
    return eligible.slice(0, Math.max(0, options.maxEvict));
  }
  return eligible;
}

/** 将会话驱逐接入 MemoryGovernor：onIdle 沿用常规空闲驱逐，onPressure 启用压力级驱逐。 */
export function registerSessionEviction(
  governor: Pick<MemoryGovernor, 'register'>,
  options: SessionEvictionGovernorOptions
): () => void {
  const name = options.name ?? 'agent:session-eviction';
  const idleTtlMs = options.idleTtlMs ?? IDLE_SESSION_TTL_MS;
  const pressureTtlMs = options.pressureTtlMs ?? PRESSURE_SESSION_TTL_MS;
  const now = options.now ?? Date.now;

  const runEviction = (ids: string[], level: MemorySweepLevel): number => {
    if (ids.length === 0) return 0;
    const result = options.evict(ids, level);
    return typeof result === 'number' && Number.isFinite(result) && result >= 0
      ? result
      : ids.length;
  };

  return governor.register(name, {
    onIdle: () => {
      const ids = selectEvictable(options.getCandidates(), options.getPinned(), now(), idleTtlMs);
      return runEviction(ids, 'idle');
    },
    onPressure: () => {
      const ids = selectPressureEvictable(options.getCandidates(), options.getPinned(), now(), {
        ttl: pressureTtlMs,
        maxEvict: options.pressureMaxEvict,
      });
      return runEviction(ids, 'pressure');
    },
  });
}
