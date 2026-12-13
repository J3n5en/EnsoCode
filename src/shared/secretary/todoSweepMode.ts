import type { TodoSweepReason } from './todoExits';

/** 每日待办巡检的三档：自动派发 / 只提醒不派活 / 不跑 */
export const TODO_SWEEP_MODES = ['auto', 'notify', 'off'] as const;
export type TodoSweepMode = (typeof TODO_SWEEP_MODES)[number];
export const DEFAULT_TODO_SWEEP_MODE: TodoSweepMode = 'auto';

/** 一条待办在当前档位下允许巡检做的事 */
export type SweepAction = 'dispatch' | 'notify';

const MODE_SET: readonly string[] = TODO_SWEEP_MODES;

export function isTodoSweepMode(value: unknown): value is TodoSweepMode {
  return typeof value === 'string' && MODE_SET.includes(value);
}

/** 档案里缺字段就是默认档：旧档案升级后行为不变 */
export function todoSweepModeOf(
  profile: { todoSweepMode?: TodoSweepMode } | null | undefined
): TodoSweepMode {
  return profile?.todoSweepMode ?? DEFAULT_TODO_SWEEP_MODE;
}

/** off 不注册系统定时；其余两档都跑，区别在允许的动作 */
export function todoSweepEnabled(mode: TodoSweepMode): boolean {
  return mode !== 'off';
}

/**
 * 该档位下一条待办允许的动作：
 * - off：null（巡检不跑）
 * - notify：一律只提示，不派活
 * - auto：已触发 / 已到点可自动派发；长期未动只提示，等用户点
 */
export function sweepActionFor(reason: TodoSweepReason, mode: TodoSweepMode): SweepAction | null {
  if (!todoSweepEnabled(mode)) return null;
  if (mode === 'notify') return 'notify';
  return reason === 'idle' ? 'notify' : 'dispatch';
}

/** 用户手动点「立即巡检」时用哪一档：关掉的那档按只提醒跑，绝不自动派活 */
export function sweepModeForManual(mode: TodoSweepMode): TodoSweepMode {
  return mode === 'off' ? 'notify' : mode;
}
