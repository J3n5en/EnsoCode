import type { PairQueueAction } from '@shared/types/pair';
import type { GoalUpstreamRetry } from '@shared/upstreamRecovery';

export const GOAL_AUTO_TURN_LIMIT = 25;

export interface HeadlessQueuedMessage {
  id: string;
  text: string;
  images?: { data: string; mimeType: string }[];
  /** 谁排的：缺省是用户自己；secretary 表示秘书排的，只有秘书能撤回 */
  origin?: 'secretary';
  /** 排队的秘书会话 id */
  by?: string;
  at?: number;
  /** 用户正在编辑：队列 runner 跳过它，保存/取消时解除 */
  held?: boolean;
}

export interface HeadlessGoal {
  text: string;
  status: 'active' | 'paused' | 'completed' | 'blocked' | 'waiting';
  note?: string;
  autoTurns: number;
  /** 连续无进展轮数；Main 与 renderer 都写进同一行的 goal，3 次暂停 */
  noProgressRuns?: number;
  /** 上一轮最终 assistant 文本的归一化指纹 */
  lastOutput?: string;
  /** 上游瞬态/配额故障自动退避等待元数据；仅 status === 'waiting' 时有值 */
  retry?: GoalUpstreamRetry;
}

export interface HeadlessSessionRuntime {
  status: string;
  started: boolean;
  queued: HeadlessQueuedMessage[];
  goal?: HeadlessGoal;
  pendingApprovals: number;
  pendingAsks: number;
  compaction: boolean;
  abortRequested: boolean;
}

export interface HeadlessDelivery {
  kind: 'prompt' | 'steer';
  text: string;
  images?: HeadlessQueuedMessage['images'];
  /** 出自排队消息时带它的 id：Main 据此拒收别的驱动方已投过的同一条 */
  queuedId?: string;
}

export function emptyHeadlessRuntime(): HeadlessSessionRuntime {
  return {
    status: 'idle',
    started: false,
    queued: [],
    pendingApprovals: 0,
    pendingAsks: 0,
    compaction: false,
    abortRequested: false,
  };
}

function canFlush(runtime: HeadlessSessionRuntime): boolean {
  return (
    runtime.started &&
    runtime.status === 'idle' &&
    !runtime.compaction &&
    runtime.pendingApprovals === 0 &&
    runtime.pendingAsks === 0 &&
    !runtime.abortRequested
  );
}

function takeQueued(
  runtime: HeadlessSessionRuntime,
  messageId?: string
): { runtime: HeadlessSessionRuntime; item: HeadlessQueuedMessage } | null {
  const index = messageId
    ? runtime.queued.findIndex((item) => item.id === messageId && !item.held)
    : runtime.queued.findIndex((item) => !item.held);
  if (index < 0) return null;
  const item = runtime.queued[index];
  return {
    runtime: { ...runtime, queued: runtime.queued.filter((_, i) => i !== index) },
    item,
  };
}

export function goalKickoffText(objective: string): string {
  return (
    `<goal-continuation>\nSession goal: ${objective}\n` +
    'Work toward this goal autonomously. When done call goal_complete with evidence; ' +
    'if blocked call goal_blocked; if waiting on something external call goal_wait.\n</goal-continuation>'
  );
}

export function goalContinueText(objective: string): string {
  return (
    `<goal-continuation>\nSession goal: ${objective}\n` +
    'Continue working toward it. If it is genuinely done, call goal_complete with evidence; ' +
    'if you cannot proceed without the user, call goal_blocked; if waiting on something ' +
    'external, call goal_wait. Otherwise take the next concrete step now.\n</goal-continuation>'
  );
}

export function flushHeadlessQueue(runtime: HeadlessSessionRuntime): {
  runtime: HeadlessSessionRuntime;
  deliver?: HeadlessDelivery;
} {
  if (!canFlush(runtime)) return { runtime };
  const taken = takeQueued(runtime);
  if (!taken) return { runtime };
  return {
    runtime: { ...taken.runtime, status: 'running' },
    deliver: {
      kind: 'prompt',
      text: taken.item.text,
      images: taken.item.images,
      queuedId: taken.item.id,
    },
  };
}

function continueGoal(
  runtime: HeadlessSessionRuntime,
  autoTurnLimit = GOAL_AUTO_TURN_LIMIT
): {
  runtime: HeadlessSessionRuntime;
  deliver?: HeadlessDelivery;
} {
  const goal = runtime.goal;
  if (!canFlush(runtime) || goal?.status !== 'active' || runtime.queued.length > 0) {
    return { runtime };
  }
  if (goal.autoTurns >= autoTurnLimit) {
    return {
      runtime: {
        ...runtime,
        goal: {
          ...goal,
          status: 'paused',
          note: `automatic-turn limit (${autoTurnLimit}) reached`,
        },
      },
    };
  }
  return {
    runtime: {
      ...runtime,
      status: 'running',
      goal: { ...goal, autoTurns: goal.autoTurns + 1 },
    },
    deliver: { kind: 'prompt', text: goalContinueText(goal.text) },
  };
}

export function applyHeadlessGoalSignal(
  runtime: HeadlessSessionRuntime,
  kind: 'complete' | 'blocked' | 'wait',
  note: string
): HeadlessSessionRuntime {
  if (!runtime.goal) return runtime;
  const status = kind === 'complete' ? 'completed' : kind === 'blocked' ? 'blocked' : 'waiting';
  return { ...runtime, goal: { ...runtime.goal, status, note, retry: undefined } };
}

/** 轮次收束：先清中断标记，再投队列，最后续跑 goal。 */
export function onHeadlessIdle(
  runtime: HeadlessSessionRuntime,
  /** awaitingReminder：会话挂着自定提醒，由提醒叫醒，goal 先不续跑 */
  options?: { autoTurnLimit?: number; awaitingReminder?: boolean }
): {
  runtime: HeadlessSessionRuntime;
  deliver?: HeadlessDelivery;
} {
  const next = {
    ...runtime,
    status: 'idle',
    compaction: false,
    abortRequested: false,
  };
  if (runtime.abortRequested) return { runtime: next };
  const queued = flushHeadlessQueue(next);
  if (queued.deliver || options?.awaitingReminder) return queued;
  return continueGoal(queued.runtime, options?.autoTurnLimit);
}

export function applyHeadlessQueueAction(
  runtime: HeadlessSessionRuntime,
  action: PairQueueAction,
  newId: () => string
): { runtime: HeadlessSessionRuntime; deliver?: HeadlessDelivery; abort?: boolean } {
  switch (action.type) {
    case 'enqueue': {
      if (!action.text && !action.images?.length) return { runtime };
      const item: HeadlessQueuedMessage = {
        id: newId(),
        text: action.text,
        ...(action.images?.length ? { images: action.images } : {}),
      };
      return flushHeadlessQueue({ ...runtime, queued: [...runtime.queued, item] });
    }
    case 'queue-remove':
      return {
        runtime: {
          ...runtime,
          queued: runtime.queued.filter((item) => item.id !== action.messageId),
        },
      };
    case 'queue-update': {
      const target = runtime.queued.find((item) => item.id === action.messageId);
      if (!target) return { runtime };
      const next: HeadlessSessionRuntime = {
        ...runtime,
        queued: runtime.queued.map((item) => {
          if (item.id !== action.messageId) return item;
          const { held: _held, ...rest } = item;
          return { ...rest, text: action.text };
        }),
      };
      return target.held ? flushHeadlessQueue(next) : { runtime: next };
    }
    case 'queue-send-now': {
      const taken = takeQueued(runtime, action.messageId);
      if (!taken || runtime.compaction) return { runtime };
      const running = runtime.status === 'running';
      return {
        runtime: { ...taken.runtime, status: 'running' },
        deliver: {
          kind: running ? 'steer' : 'prompt',
          text: taken.item.text,
          images: taken.item.images,
          queuedId: taken.item.id,
        },
      };
    }
    case 'queue-interrupt-send': {
      const item = runtime.queued.find(
        (candidate) => candidate.id === action.messageId && !candidate.held
      );
      if (!item) return { runtime };
      if (runtime.status !== 'running') {
        return applyHeadlessQueueAction(runtime, { ...action, type: 'queue-send-now' }, newId);
      }
      const goal =
        runtime.goal?.status === 'active'
          ? { ...runtime.goal, status: 'paused' as const, note: 'stopped by user' }
          : runtime.goal;
      return { runtime: { ...runtime, abortRequested: true, goal }, abort: true };
    }
    case 'goal-pause':
      return runtime.goal
        ? {
            runtime: {
              ...runtime,
              goal: { ...runtime.goal, status: 'paused', retry: undefined },
            },
          }
        : { runtime };
    case 'goal-resume': {
      if (!runtime.goal) return { runtime };
      return continueGoal({
        ...runtime,
        goal: { ...runtime.goal, status: 'active', retry: undefined },
      });
    }
    case 'goal-clear':
      return { runtime: { ...runtime, goal: undefined } };
    case 'goal-set': {
      const goal: HeadlessGoal = {
        text: action.text,
        status: 'active',
        autoTurns: runtime.started ? 1 : 0,
      };
      const next = { ...runtime, goal };
      if (!canFlush(next)) return { runtime: next };
      return {
        runtime: { ...next, status: 'running', goal: { ...goal, autoTurns: 1 } },
        deliver: { kind: 'prompt', text: goalKickoffText(action.text) },
      };
    }
    default:
      return { runtime };
  }
}
