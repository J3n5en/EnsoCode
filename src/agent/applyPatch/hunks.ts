import {
  type FileChangeHunk,
  PROJECTED_FILE_HUNKS_LIMIT,
  PROJECTED_FILE_TEXT_LIMIT,
} from '@shared/types/fileChanges';
import { structuredPatch } from 'diff';

const HUNK_CONTEXT = 3;
/** Myers 每步都看这个时限；整份重写会在这里放弃，小改动用不到。 */
const HUNK_TIMEOUT_MS = 100;
/** 同一次 result() 里所有截断 update 共用。100 个文件各 100ms 会堵住 worker 约 10 秒。 */
const HUNK_RESULT_BUDGET_MS = 250;
const HUNK_MAX_EDIT_LENGTH = 4_096;

/**
 * 只给会被 32K 预览截断的 update 用。超限、超时或 diff 失败都返回 undefined，
 * 调用方保持现有截断提示。
 */
export function fileChangeHunks(
  oldText: string,
  newText: string,
  timeoutMs: number = HUNK_TIMEOUT_MS
): FileChangeHunk[] | undefined {
  if (timeoutMs <= 0) return undefined;
  if (oldText.length <= PROJECTED_FILE_TEXT_LIMIT && newText.length <= PROJECTED_FILE_TEXT_LIMIT) {
    return undefined;
  }
  try {
    const options = {
      context: HUNK_CONTEXT,
      timeout: timeoutMs,
      maxEditLength: HUNK_MAX_EDIT_LENGTH,
    };
    const patch = structuredPatch('a', 'b', oldText, newText, '', '', options);
    if (!patch || patch.hunks.length === 0) return undefined;
    let chars = 0;
    const hunks = patch.hunks.map((hunk) => {
      const lines = hunk.lines.slice();
      for (const line of lines) chars += line.length;
      return {
        oldStart: hunk.oldStart,
        oldLines: hunk.oldLines,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
        lines,
      };
    });
    return chars > PROJECTED_FILE_HUNKS_LIMIT ? undefined : hunks;
  } catch {
    return undefined;
  }
}

/**
 * 按文件顺序分同一笔预算。now 在开始时读一次，每个截断 update 再读一次。
 * 剩余 ≤ 0 时该项不带 hunks。未截断的变更不占预算。
 */
export function fileChangeHunksWithinBudget(
  changes: readonly { type: string; oldText: string; newText: string }[],
  now: () => number = Date.now
): (FileChangeHunk[] | undefined)[] {
  const deadline = now() + HUNK_RESULT_BUDGET_MS;
  return changes.map((change) => {
    const truncated =
      change.type === 'update' &&
      (change.oldText.length > PROJECTED_FILE_TEXT_LIMIT ||
        change.newText.length > PROJECTED_FILE_TEXT_LIMIT);
    if (!truncated) return undefined;
    const remaining = deadline - now();
    if (remaining <= 0) return undefined;
    return fileChangeHunks(change.oldText, change.newText, Math.min(HUNK_TIMEOUT_MS, remaining));
  });
}
