import type { MemoryV2DiffOp, MemoryV2DiffRecord, MemoryV2Stats } from './v2';

export type MemoryV2UndoConflictReason =
  | 'modified_since_diff'
  | 'deleted_since_diff'
  | 'recreated_since_diff';

export interface MemoryV2UndoConflict {
  opIndex: number;
  spaceId: string;
  relPath: string;
  reason: MemoryV2UndoConflictReason;
}

export interface MemoryV2UndoDiffOptions {
  opIndex?: number;
  relPath?: string;
  force?: boolean;
}

export interface MemoryV2UndoDiffResult {
  ok: boolean;
  error?: string;
  restored: number;
  skipped?: number;
  conflicts?: MemoryV2UndoConflict[];
  revertedOpIndices?: number[];
  fullyReverted?: boolean;
}

export interface MemoryV2DiffOpWithProvenance extends MemoryV2DiffOp {
  /** 会话级精确血缘：仅记录实际贡献该操作的 sessionId */
  sourceSessionIds?: string[];
  /** 单会话直接写入时的会话 ID（如 memory_write） */
  sessionId?: string;
}

export interface MemoryV2DiffRecordWithProvenance extends Omit<MemoryV2DiffRecord, 'operations'> {
  operations: MemoryV2DiffOpWithProvenance[];
  /** 已撤回的 op 下标列表（升序去重） */
  revertedOpIndices?: number[];
}

export interface MemoryV2DiffsQuery {
  limit?: number;
  sessionId?: string;
  /** 给了就只按这些变更 id 查，忽略 limit 与 sessionId */
  diffIds?: string[];
}

export type MemoryV2DreamTrigger = 'auto' | 'manual' | 'idle';

export interface MemoryV2DreamRunRecord {
  id: string;
  ok: boolean;
  mode: 'fast' | 'deep';
  trigger: MemoryV2DreamTrigger;
  reason: string | null;
  error: string | null;
  summary: string;
  sessionsScanned: number;
  stage1Extracted: number;
  stage1Noop: number;
  stage2Applied: number;
  diffId: string | null;
  createdAt: string;
}

export interface MemoryV2StatsWithTrust extends MemoryV2Stats {
  lastDreamRun?: MemoryV2DreamRunRecord | null;
}

export interface MemorySessionReceiptItem {
  diffId: string;
  opIndex: number;
  op: MemoryV2DiffOp['op'];
  spaceId: string;
  relPath: string;
  title: string;
  trigger: MemoryV2DiffRecord['trigger'];
  createdAt: string;
  reverted: boolean;
  /** 这次变更前后的笔记全文（含 frontmatter），不是笔记当前内容；新增没有前者，删除没有后者 */
  beforeMarkdown: string | null;
  afterMarkdown: string | null;
}

/** 从 memory_write 的结果文本里取变更 id；被拒绝、没写成的结果没有 */
export function memoryWriteDiffId(resultText: string): string | null {
  return /"diffId"\s*:\s*"([^"]+)"/.exec(resultText)?.[1] ?? null;
}

export function isDiffOpReverted(
  diff: Pick<MemoryV2DiffRecordWithProvenance, 'revertedAt' | 'revertedOpIndices'>,
  opIndex: number
): boolean {
  if (diff.revertedAt) return true;
  return Array.isArray(diff.revertedOpIndices) && diff.revertedOpIndices.includes(opIndex);
}

/**
 * 从会话相关 Diff 记录中提取精确归属于该 sessionId（或显式 diffIds）的记忆回执条目。
 * 保持每个条目的原始 (diffId, opIndex)，可直接接入 F1 的单条安全撤回。
 */
export function extractSessionReceiptItems(
  diffs: readonly MemoryV2DiffRecordWithProvenance[],
  sessionId: string,
  extraDiffIds?: ReadonlySet<string>
): MemorySessionReceiptItem[] {
  const trimmed = sessionId.trim();
  const items: MemorySessionReceiptItem[] = [];
  for (const diff of diffs) {
    const matchedByDiffId = Boolean(extraDiffIds?.has(diff.id));
    for (let opIndex = 0; opIndex < diff.operations.length; opIndex++) {
      const op = diff.operations[opIndex];
      const matchedBySession =
        Boolean(trimmed) &&
        (op.sessionId === trimmed ||
          (Array.isArray(op.sourceSessionIds) && op.sourceSessionIds.includes(trimmed)));
      if (!matchedBySession && !matchedByDiffId) continue;
      items.push({
        diffId: diff.id,
        opIndex,
        op: op.op,
        spaceId: op.spaceId,
        relPath: op.relPath,
        title: op.title,
        trigger: diff.trigger,
        createdAt: diff.createdAt,
        reverted: isDiffOpReverted(diff, opIndex),
        beforeMarkdown: op.beforeMarkdown,
        afterMarkdown: op.afterMarkdown,
      });
    }
  }
  return items;
}
