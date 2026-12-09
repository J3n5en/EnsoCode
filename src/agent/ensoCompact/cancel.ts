import { calculateContextTokens } from '../contextUsage';
import { DEFAULT_CONTEXT_WINDOW } from './budget';
import type { CompactBranchEntry } from './types';

export interface CompactCancel {
  reason: 'uncompressible' | 'no_saving';
  budget: number;
  estimatedAfter: number;
  tokensBefore: number;
  contextWindow?: number;
}

/** pi 对扩展取消只给 aborted、不带原因；钩子按会话暂存，supervisor 在 compaction_end 取走 */
const pending = new WeakMap<object, CompactCancel>();

/** 上一次取消时会话所在的位置：之后的回复都还在 threshold 之上，才算同一段卡顿 */
interface CancelCheckpoint {
  leafId: string | undefined;
  contextWindow: number | undefined;
  threshold: number;
}
/** 报过取消原因、之后还没放行过压缩的会话 */
const checkpoints = new WeakMap<object, CancelCheckpoint>();

export interface CancelSite {
  trigger: 'manual' | 'threshold' | 'overflow';
  branch: CompactBranchEntry[];
  /** pi 自动压缩的阈值：窗口 − reserveTokens */
  threshold: number;
}

/**
 * pi 的阈值检查没有冷却：会话停在阈值之上压不动时，每轮开跑前、跑完后都会再发起一次，
 * 每次的原因都会弹成「压缩失败」。阈值触发的取消只报这一段里的第一次；手动和溢出照报。
 * 回落到阈值以下、回退了分支或换了窗口，就是新的一段。
 */
export function recordCompactCancel(
  sessionManager: object,
  cancel: CompactCancel,
  site: CancelSite
): void {
  const last = checkpoints.get(sessionManager);
  checkpoints.set(sessionManager, {
    leafId: site.branch.at(-1)?.id,
    contextWindow: cancel.contextWindow,
    threshold: site.threshold,
  });
  if (site.trigger === 'threshold' && last && stillStuck(last, cancel.contextWindow, site.branch)) {
    return;
  }
  pending.set(sessionManager, cancel);
}

function stillStuck(
  last: CancelCheckpoint,
  contextWindow: number | undefined,
  branch: CompactBranchEntry[]
): boolean {
  if (last.leafId === undefined || last.contextWindow !== contextWindow) return false;
  const since = branch.findIndex((entry) => entry.id === last.leafId);
  if (since < 0) return false;
  return branch.slice(since + 1).every((entry) => {
    const usage = entry.message?.role === 'assistant' ? entry.message.usage : undefined;
    if (!usage) return true;
    const tokens = calculateContextTokens({
      input: usage.input ?? 0,
      output: usage.output ?? 0,
      cacheRead: usage.cacheRead ?? 0,
      cacheWrite: usage.cacheWrite ?? 0,
      totalTokens: usage.totalTokens,
      contextTokens: usage.contextTokens,
    });
    // 0 是错误回复之类没有账单的消息，不能当作回落
    return tokens === 0 || tokens > last.threshold;
  });
}

/** 钩子放行了一次压缩：之后再压不动时重新报 */
export function resetCompactCancel(sessionManager: object): void {
  checkpoints.delete(sessionManager);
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
