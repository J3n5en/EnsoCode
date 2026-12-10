import type { RendererAgentEvent } from '@shared/types/agent';

export type TraySleepPolicy = 'when-agent-running' | 'never';

export function parseTraySleepPolicy(value: unknown): TraySleepPolicy {
  return value === 'never' ? 'never' : 'when-agent-running';
}

/** 只有用户显式打开才在持锁期间阻止息屏。 */
export function parseTrayPreventDisplaySleep(value: unknown): boolean {
  return value === true;
}

export type PowerSaveBlockerKind = 'prevent-app-suspension' | 'prevent-display-sleep';

export function powerSaveBlockerKind(preventDisplaySleep: boolean): PowerSaveBlockerKind {
  return preventDisplaySleep ? 'prevent-display-sleep' : 'prevent-app-suspension';
}

/** 托盘策略：有 agent 在跑，或用户选了永远不休眠。 */
export function shouldHoldPairPowerKeepAlive(
  policy: TraySleepPolicy,
  runningTaskCount: number
): boolean {
  return policy === 'never' || runningTaskCount > 0;
}

/**
 * 后台子代理租约。键与会话 id 不混用：全量快照会按会话 status 重建集合，
 * 但子代理 Run 在父会话 idle、子会话尚未 running（排队、校验、等后台任务）时仍要占着同一把锁。
 */
const SUBAGENT_LEASE = '\x1f';

function subagentLease(sessionId: string, agentId: string): string {
  return `${SUBAGENT_LEASE}${sessionId}${SUBAGENT_LEASE}${agentId}`;
}

function leaseSessionId(lease: string): string | undefined {
  if (!lease.startsWith(SUBAGENT_LEASE)) return undefined;
  const rest = lease.slice(SUBAGENT_LEASE.length);
  const split = rest.indexOf(SUBAGENT_LEASE);
  if (split <= 0) return undefined;
  return rest.slice(0, split);
}

function dropSessionLeases(ids: Set<string>, sessionId: string): void {
  const prefix = `${SUBAGENT_LEASE}${sessionId}${SUBAGENT_LEASE}`;
  for (const id of [...ids]) if (id.startsWith(prefix)) ids.delete(id);
}

/** 用某父会话当前仍未结束的子代理 Run 替换它的租约。空列表即释放。 */
export function applyPairPowerSubagentRuns(
  runningTaskIds: ReadonlySet<string>,
  sessionId: string,
  runIds: readonly string[]
): Set<string> {
  const next = new Set(runningTaskIds);
  if (!sessionId) return next;
  dropSessionLeases(next, sessionId);
  for (const runId of runIds) {
    if (runId) next.add(subagentLease(sessionId, runId));
  }
  return next;
}

export function applyPairPowerTaskEvent(
  runningTaskIds: ReadonlySet<string>,
  event: RendererAgentEvent
): Set<string> {
  const next = new Set(runningTaskIds);
  switch (event.type) {
    case 'status': {
      const id = event.identity.sessionId;
      if (event.status === 'running') next.add(id);
      else next.delete(id);
      return next;
    }
    case 'subagent-update': {
      const agentId = event.agent?.id;
      if (!agentId) return next;
      const lease = subagentLease(event.identity.sessionId, agentId);
      if (event.agent.status === 'running') next.add(lease);
      else next.delete(lease);
      return next;
    }
    case 'snapshot': {
      const keptLeases = event.partial ? [] : [...next].filter((id) => leaseSessionId(id));
      if (!event.partial) next.clear();
      const authoritative = new Set<string>();
      for (const session of event.sessions) {
        const id = session.identity.sessionId;
        if (session.status === 'running') next.add(id);
        else next.delete(id);
        if (!session.subagents) continue;
        authoritative.add(id);
        dropSessionLeases(next, id);
        for (const agent of session.subagents) {
          if (agent.status === 'running' && agent.id) next.add(subagentLease(id, agent.id));
        }
      }
      if (!event.partial) {
        const present = new Set(event.sessions.map((session) => session.identity.sessionId));
        for (const lease of keptLeases) {
          const sessionId = leaseSessionId(lease);
          if (sessionId && present.has(sessionId) && !authoritative.has(sessionId)) next.add(lease);
        }
      }
      return next;
    }
    case 'worker-exited':
      next.clear();
      return next;
    case 'parent-ended':
    case 'parent-rejected':
    case 'child-ended':
    case 'child-rejected':
      next.delete(event.identity.sessionId);
      dropSessionLeases(next, event.identity.sessionId);
      return next;
    default:
      return next;
  }
}
