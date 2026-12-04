import {
  type FileChangeHunk,
  PROJECTED_FILE_HUNKS_LIMIT,
  PROJECTED_FILE_TEXT_LIMIT,
} from '@shared/types/fileChanges';
import { structuredPatch } from 'diff';

const HUNK_CONTEXT = 3;
/** Myers 每步都看这个时限；整份重写会在这里放弃，小改动用不到。 */
const HUNK_TIMEOUT_MS = 100;
const HUNK_MAX_EDIT_LENGTH = 4_096;

/**
 * 只给会被 32K 预览截断的 update 用。超限、超时或 diff 失败都返回 undefined，
 * 调用方保持现有截断提示。
 */
export function fileChangeHunks(oldText: string, newText: string): FileChangeHunk[] | undefined {
  if (oldText.length <= PROJECTED_FILE_TEXT_LIMIT && newText.length <= PROJECTED_FILE_TEXT_LIMIT) {
    return undefined;
  }
  try {
    const options = {
      context: HUNK_CONTEXT,
      timeout: HUNK_TIMEOUT_MS,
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
