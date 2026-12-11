import type { NodeStatus } from '@shared/types/agent';

/** 空闲这么久的父会话从 worker 释放（jsonl 留盘，再次查看时 renderer 自动 resume）。
 *  比 renderer 正文缓存（5 分钟）长得多：resume 要重跑 runtime/skill/MCP/回放，代价数秒。 */
export const IDLE_SESSION_TTL_MS = 30 * 60_000;
/** 只预热（打字触发的冷恢复）、还没开过回合的会话：正在查看也按这个空闲时长释放，与 MCP 空闲回收对齐 */
export const PREWARM_SESSION_TTL_MS = 5 * 60_000;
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
  /** 本次 spawn/resume 之后还没开过任何回合（prompt、steer、follow-up、唤醒都算） */
  warmOnly: boolean;
}

/** 挑出可安全 release 的父会话 id。子会话从不单独回收，随父会话一起释放。
 *  pin 只保护开过回合的会话：只预热的会话正在查看也会在 PREWARM_SESSION_TTL_MS 后释放。 */
export function selectEvictable(
  candidates: readonly EvictionCandidate[],
  pinned: ReadonlySet<string>,
  now: number,
  ttl = IDLE_SESSION_TTL_MS
): string[] {
  return candidates
    .filter(
      (c) =>
        !c.isChild &&
        c.status === 'idle' &&
        !c.hasPendingWork &&
        !c.hasChildren &&
        (c.warmOnly
          ? now - c.lastActivityAt >= PREWARM_SESSION_TTL_MS
          : !pinned.has(c.sessionId) && now - c.lastActivityAt >= ttl)
    )
    .map((c) => c.sessionId);
}
