import type { MemoryV2DiffOp } from '@shared/memory/v2';
import { ChevronDown, ChevronRight, FileDiff as FileDiffIcon, Loader2 } from 'lucide-react';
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

function opKey(diffId: string, op: MemoryV2DiffOp, index: number): string {
  return `${diffId}:${index}:${op.op}:${op.spaceId}:${op.relPath}`;
}

/**
 * 记忆整理变更详情列表（供「整理记录」弹窗与「链路与统计」时间轴共用）：
 * - 每条操作展示 +新增 / ~更新 / -删除 徽标、路径、标题、增删行数统计与原因；
 * - 点击单条或右上「展开全部 Diff」可展开基于 @pierre/diffs 的词级高亮 Diff（含新增全文与删除全文）。
 */
export function MemoryDiffOperationsList({
  diffId,
  operations,
  labels,
}: {
  diffId: string;
  operations: readonly MemoryV2DiffOp[];
  labels?: { add: string; update: string; delete: string };
}) {
  const [expandedKeys, setExpandedKeys] = React.useState<Record<string, boolean>>({});
  const opLabels = labels ?? { add: '+新增', update: '~更新', delete: '-删除' };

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
        const stats = hasSnapshot
          ? computeMemoryDiffStats(op.beforeMarkdown, op.afterMarkdown)
          : null;
        const snapshot = {
          oldText: op.beforeMarkdown ?? '',
          newText: op.afterMarkdown ?? '',
        };

        return (
          <div
            key={key}
            className="overflow-hidden rounded-lg bg-background/80 ring-1 ring-inset ring-border/60"
          >
            <button
              type="button"
              disabled={!hasSnapshot}
              aria-expanded={expanded}
              onClick={() => hasSnapshot && toggleOne(key)}
              className={cn(
                'flex w-full flex-col gap-1 px-2.5 py-2 text-left transition-colors',
                hasSnapshot ? 'cursor-pointer hover:bg-muted/45' : 'cursor-default opacity-85'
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
                <code className="font-mono text-[10.5px] text-muted-foreground">{op.relPath}</code>
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                  {op.title}
                </span>
                {stats && (
                  <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 font-mono text-[10.5px]">
                    {stats.added > 0 && (
                      <span className="text-emerald-700 dark:text-emerald-400">+{stats.added}</span>
                    )}
                    {stats.removed > 0 && (
                      <span className="text-red-600 dark:text-red-400">-{stats.removed}</span>
                    )}
                    {stats.added === 0 && stats.removed === 0 && (
                      <span className="text-muted-foreground">0 行变动</span>
                    )}
                  </span>
                )}
              </div>
              {op.reason && (
                <div className="pl-5 text-[11px] leading-snug text-muted-foreground">
                  — {op.reason}
                </div>
              )}
            </button>

            {expanded && hasSnapshot && (
              <div
                data-enso="memory-diff-viewer"
                className="max-h-[340px] overflow-auto bg-background text-xs"
              >
                <React.Suspense
                  fallback={
                    <div className="flex items-center gap-1.5 border-t border-border/60 px-3 py-2 text-[11px] text-muted-foreground">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      加载 Diff…
                    </div>
                  }
                >
                  <LazyEditDiff path={op.relPath} blocks={[snapshot]} snapshot={snapshot} />
                </React.Suspense>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
