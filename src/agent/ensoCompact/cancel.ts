import { DEFAULT_CONTEXT_WINDOW } from './budget';

export interface CompactCancel {
  reason: 'uncompressible' | 'no_saving';
  budget: number;
  estimatedAfter: number;
  tokensBefore: number;
  contextWindow?: number;
}

/** pi 对扩展取消只给 aborted、不带原因；钩子按会话暂存，supervisor 在 compaction_end 取走 */
const pending = new WeakMap<object, CompactCancel>();
/** 报过取消原因、之后还没放行过压缩的会话 */
const reported = new WeakSet<object>();

/**
 * pi 的阈值检查没有冷却：会话停在阈值之上压不动时，每轮开跑前、跑完后都会再发起一次，
 * 每次的原因都会弹成「压缩失败」。阈值触发的取消只报这一段里的第一次；手动和溢出照报。
 */
export function recordCompactCancel(
  sessionManager: object,
  cancel: CompactCancel,
  trigger: 'manual' | 'threshold' | 'overflow'
): void {
  if (trigger === 'threshold' && reported.has(sessionManager)) return;
  reported.add(sessionManager);
  pending.set(sessionManager, cancel);
}

/** 钩子放行了一次压缩：之后再压不动时重新报 */
export function resetCompactCancel(sessionManager: object): void {
  reported.delete(sessionManager);
}

export function takeCompactCancel(sessionManager: object): CompactCancel | undefined {
  const cancel = pending.get(sessionManager);
  pending.delete(sessionManager);
  return cancel;
}

export function formatCompactCancel(cancel: CompactCancel): string {
  const window = cancel.contextWindow ?? `未知，按默认 ${DEFAULT_CONTEXT_WINDOW}`;
  return cancel.reason === 'no_saving'
    ? `压缩已取消（no_saving）：压缩后约 ${cancel.estimatedAfter} tokens，相比压缩前 ${cancel.tokensBefore} 节省不足 10%`
    : `压缩已取消（uncompressible）：最短可保留尾巴约 ${cancel.estimatedAfter} tokens，超过发送预算 ${cancel.budget}（上下文窗口 ${window}，压缩前 ${cancel.tokensBefore}）`;
}
