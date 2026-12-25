import type { MemoryV2DiffOpWithProvenance, MemoryV2UndoConflict } from '@shared/memory/trust';
import type { MemoryV2DiffOp } from '@shared/memory/v2';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FileDiff as FileDiffIcon,
  Loader2,
  RotateCcw,
} from 'lucide-react';
import * as React from 'react';
import { cn } from '@/lib/utils';

const LazyEditDiff = React.lazy(() =>
  import('@/components/chat/EditDiff').then((mod) => ({ default: mod.EditDiff }))
);

export interface MemoryDiffLineStats {
  added: number;
  removed: number;
}

function splitNonEmptyLines(text: string | null | undefined): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return trimmed === '' ? [] : trimmed.split('\n');
}

/** 计算变更前后文本的新增/删除行数（中等规模走精确 LCS，超长文本回退行频次统计） */
export function computeMemoryDiffStats(
  before: string | null | undefined,
  after: string | null | undefined
): MemoryDiffLineStats {
  const a = splitNonEmptyLines(before);
  const b = splitNonEmptyLines(after);
  if (a.length === 0) return { added: b.length, removed: 0 };
  if (b.length === 0) return { added: 0, removed: a.length };

  // 剥离共同前后缀以加速 LCS
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  if (midA.length === 0 && midB.length === 0) return { added: 0, removed: 0 };

  if (midA.length * midB.length <= 160_000) {
    const m = midA.length;
    const n = midB.length;
    let prev = new Uint32Array(n + 1);
    let curr = new Uint32Array(n + 1);
    for (let i = 1; i <= m; i++) {
      const lineA = midA[i - 1];
      for (let j = 1; j <= n; j++) {
        curr[j] =
          lineA === midB[j - 1] ? prev[j - 1] + 1 : prev[j] >= curr[j - 1] ? prev[j] : curr[j - 1];
      }
      const tmp = prev;
      prev = curr;
      curr = tmp;
      curr.fill(0);
    }
    const common = prev[n];
    return { added: n - common, removed: m - common };
  }

  // 超长文档回退：按行出现频次交集估算
  const freq = new Map<string, number>();
  for (const line of midA) freq.set(line, (freq.get(line) ?? 0) + 1);
  let shared = 0;
  for (const line of midB) {
    const c = freq.get(line) ?? 0;
    if (c > 0) {
      shared += 1;
      freq.set(line, c - 1);
    }
  }
  return { added: midB.length - shared, removed: midA.length - shared };
}

/** 标题行的 +N -M 行数；设置页变更记录与对话记忆卡片共用 */
export function MemoryDiffStats({
  before,
  after,
  emptyLabel,
}: {
  before: string | null;
  after: string | null;
  emptyLabel: string;
}) {
  const stats = React.useMemo(() => computeMemoryDiffStats(before, after), [before, after]);
  return (
    <span
      data-enso="memory-diff-stats"
      className="ml-auto inline-flex shrink-0 items-center gap-1.5 font-mono text-[10.5px]"
    >
      {stats.added > 0 && (
        <span className="text-emerald-700 dark:text-emerald-400">+{stats.added}</span>
      )}
      {stats.removed > 0 && (
        <span className="text-red-600 dark:text-red-400">-{stats.removed}</span>
      )}
      {stats.added === 0 && stats.removed === 0 && (
        <span className="text-muted-foreground">{emptyLabel}</span>
      )}
    </span>
  );
}

/** 一次变更前后全文的逐行 diff，超高时在区域内滚动；设置页变更记录与对话记忆卡片共用 */
export function MemoryDiffViewer({
  relPath,
  before,
  after,
  loadingLabel,
  diffStyle,
}: {
  relPath: string;
  before: string | null;
  after: string | null;
  loadingLabel: string;
  diffStyle?: 'split' | 'unified';
}) {
  // EditDiff 按引用判断内容变化：每次渲染都换新对象会让它重新加载并丢掉滚动位置
  const blocks = React.useMemo(
    () => [{ oldText: before ?? '', newText: after ?? '' }],
    [before, after]
  );
  return (
    <div
      data-enso="memory-diff-viewer"
      className="max-h-[340px] overflow-auto bg-background text-xs"
    >
      <React.Suspense
        fallback={
          <div className="flex items-center gap-1.5 border-t border-border/60 px-3 py-2 text-[11px] text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin" />
            {loadingLabel}
          </div>
        }
      >
        <LazyEditDiff path={relPath} blocks={blocks} snapshot={blocks[0]} diffStyle={diffStyle} />
      </React.Suspense>
    </div>
  );
}

function opKey(diffId: string, op: MemoryV2DiffOp, index: number): string {
  return `${diffId}:${index}:${op.op}:${op.spaceId}:${op.relPath}`;
}

function conflictMessageText(reason: MemoryV2UndoConflict['reason']): string {
  if (reason === 'deleted_since_diff') return '该笔记在此次变更后已被删除，已跳过撤回。';
  if (reason === 'recreated_since_diff') {
    return '删除后同路径已新建笔记，已跳过撤回。';
  }
  return '该笔记在此次变更后已被修改，已跳过撤回以保留你的编辑。';
}

/**
 * 记忆整理变更详情列表（供「整理记录」弹窗与「链路与统计」时间轴共用）：
 * - 每条操作展示 +新增 / ~更新 / -删除 徽标、路径、标题、增删行数统计、来源会话血缘与单条安全撤回；
 * - 点击单条或右上「展开全部 Diff」可展开基于 @pierre/diffs 的词级高亮 Diff（含新增全文与删除全文）。
 */
export function MemoryDiffOperationsList({
  diffId,
  operations,
  labels,
  diffReverted = false,
  revertedOpIndices,
  undoingOpIndex = null,
  conflicts,
  onUndoOp,
}: {
  diffId: string;
  operations: readonly MemoryV2DiffOpWithProvenance[];
  labels?: { add: string; update: string; delete: string };
  diffReverted?: boolean;
  revertedOpIndices?: readonly number[];
  undoingOpIndex?: number | null;
  conflicts?: readonly MemoryV2UndoConflict[];
  onUndoOp?: (opIndex: number, opts?: { force?: boolean }) => void;
}) {
  const [expandedKeys, setExpandedKeys] = React.useState<Record<string, boolean>>({});
  const opLabels = labels ?? { add: '+新增', update: '~更新', delete: '-删除' };
  const revertedSet = React.useMemo(() => new Set(revertedOpIndices ?? []), [revertedOpIndices]);
  const conflictByIndex = React.useMemo(() => {
    const map = new Map<number, MemoryV2UndoConflict>();
    for (const c of conflicts ?? []) map.set(c.opIndex, c);
    return map;
  }, [conflicts]);

  const inspectableKeys = React.useMemo(
    () =>
      operations
        .map((op, idx) => ({
          key: opKey(diffId, op, idx),
          hasContent: op.beforeMarkdown !== null || op.afterMarkdown !== null,
        }))
        .filter((item) => item.hasContent)
        .map((item) => item.key),
    [diffId, operations]
  );

  const allExpanded =
    inspectableKeys.length > 0 && inspectableKeys.every((k) => Boolean(expandedKeys[k]));

  const toggleOne = (key: string) => {
    setExpandedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const toggleAll = () => {
    if (allExpanded) {
      setExpandedKeys({});
    } else {
      const next: Record<string, boolean> = {};
      for (const k of inspectableKeys) next[k] = true;
      setExpandedKeys(next);
    }
  };

  return (
    <div className="space-y-1.5 border-t border-border/50 pt-2">
      {inspectableKeys.length > 0 && (
        <div className="flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <FileDiffIcon className="h-3 w-3 opacity-75" />
            点击单条查看逐行增删改 Diff
          </span>
          <button
            type="button"
            data-enso="memory-diff-toggle-all"
            onClick={toggleAll}
            className="text-teal-700 hover:underline dark:text-teal-300"
          >
            {allExpanded ? '收起全部 Diff' : `展开全部 Diff (${inspectableKeys.length})`}
          </button>
        </div>
      )}

      {operations.map((op, index) => {
        const key = opKey(diffId, op, index);
        const hasSnapshot = op.beforeMarkdown !== null || op.afterMarkdown !== null;
        const expanded = Boolean(expandedKeys[key]);
        const isReverted = diffReverted || revertedSet.has(index);
        const conflict = conflictByIndex.get(index);
        const isUndoing = undoingOpIndex === index;
        const sourceSessions =
          op.sourceSessionIds && op.sourceSessionIds.length > 0
            ? op.sourceSessionIds
            : op.sessionId
              ? [op.sessionId]
              : [];

        return (
          <div
            key={key}
            className="overflow-hidden rounded-lg bg-background/80 ring-1 ring-inset ring-border/60"
          >
            <div className="flex items-start gap-1.5 px-2.5 py-2">
              <button
                type="button"
                disabled={!hasSnapshot}
                aria-expanded={expanded}
                onClick={() => hasSnapshot && toggleOne(key)}
                className={cn(
                  'flex min-w-0 flex-1 flex-col gap-1 text-left transition-colors',
                  hasSnapshot ? 'cursor-pointer hover:opacity-85' : 'cursor-default opacity-85'
                )}
              >
                <div className="flex w-full flex-wrap items-center gap-2 text-[11px]">
                  {hasSnapshot ? (
                    expanded ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    )
                  ) : null}
                  <span
                    className={cn(
                      'shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold',
                      op.op === 'add'
                        ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                        : op.op === 'update'
                          ? 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                          : 'bg-orange-500/12 text-orange-700 dark:text-orange-300'
                    )}
                  >
                    {op.op === 'add'
                      ? opLabels.add
                      : op.op === 'update'
                        ? opLabels.update
                        : opLabels.delete}
                  </span>
                  <code className="font-mono text-[10.5px] text-muted-foreground">
                    {op.relPath}
                  </code>
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                    {op.title}
                  </span>
                  {sourceSessions.length > 0 && (
                    <span
                      title={sourceSessions.join(', ')}
                      className="shrink-0 rounded-full bg-muted/80 px-1.5 py-0.2 font-mono text-[9.5px] text-muted-foreground"
                    >
                      {sourceSessions.length === 1
                        ? '1 个来源会话'
                        : `${sourceSessions.length} 个来源会话`}
                    </span>
                  )}
                  {hasSnapshot && (
                    <MemoryDiffStats
                      before={op.beforeMarkdown}
                      after={op.afterMarkdown}
                      emptyLabel="0 行变动"
                    />
                  )}
                </div>
                {op.reason && (
                  <div className="pl-5 text-[11px] leading-snug text-muted-foreground">
                    — {op.reason}
                  </div>
                )}
              </button>

              {isReverted ? (
                <span className="mt-0.5 shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                  已撤回
                </span>
              ) : onUndoOp ? (
                <button
                  type="button"
                  data-enso="memory-diff-op-undo"
                  disabled={isUndoing}
                  title="撤回此项"
                  onClick={() => onUndoOp(index)}
                  className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-muted-foreground ring-1 ring-inset ring-border hover:bg-muted hover:text-foreground disabled:opacity-50"
                >
                  {isUndoing ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <RotateCcw className="h-3 w-3" />
                  )}
                  <span>撤回</span>
                </button>
              ) : null}
            </div>

            {conflict && !isReverted && (
              <div
                data-enso="memory-diff-op-conflict"
                className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-500/25 bg-amber-500/8 px-3 py-1.5 text-[11px] text-amber-800 dark:text-amber-300"
              >
                <span className="inline-flex items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span>{conflictMessageText(conflict.reason)}</span>
                </span>
                {onUndoOp && (
                  <button
                    type="button"
                    data-enso="memory-diff-op-force-undo"
                    disabled={isUndoing}
                    onClick={() => onUndoOp(index, { force: true })}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md bg-amber-500/15 px-2 py-0.5 text-[10.5px] font-medium text-amber-900 hover:bg-amber-500/25 disabled:opacity-50 dark:text-amber-200"
                  >
                    {isUndoing ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <RotateCcw className="h-3 w-3" />
                    )}
                    <span>强制撤回</span>
                  </button>
                )}
              </div>
            )}

            {expanded && hasSnapshot && (
              <MemoryDiffViewer
                relPath={op.relPath}
                before={op.beforeMarkdown}
                after={op.afterMarkdown}
                loadingLabel="加载 Diff…"
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
