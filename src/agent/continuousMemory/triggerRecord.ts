import type { CompactAfterTokensMode } from './vendor/config.js';

export interface ContinuousMemoryTriggerRecord {
  estimatedTokens: number;
  threshold: number;
  mode: CompactAfterTokensMode;
  contextWindow?: number;
  /** 用户在 pi settings 的 observational-memory 里自己设了阈值，Enso 设置没有生效 */
  userConfig: boolean;
}

/** pi 把扩展发起的 ctx.compact 记成 manual：触发器按会话暂存来由，supervisor 在 compaction_start 取走 */
const pending = new WeakMap<object, ContinuousMemoryTriggerRecord>();

export function recordContinuousMemoryTrigger(
  sessionManager: object,
  record: ContinuousMemoryTriggerRecord
): void {
  pending.set(sessionManager, record);
}

export function takeContinuousMemoryTrigger(
  sessionManager: object
): ContinuousMemoryTriggerRecord | undefined {
  const record = pending.get(sessionManager);
  pending.delete(sessionManager);
  return record;
}
