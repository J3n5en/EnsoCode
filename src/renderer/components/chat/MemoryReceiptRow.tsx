import {
  extractSessionReceiptItems,
  type MemorySessionReceiptItem,
  type MemoryV2DiffRecordWithProvenance,
  type MemoryV2UndoConflict,
} from '@shared/memory/trust';
import { parseMemoryMarkdown } from '@shared/memory/v2';
import type { ProjectedMessage } from '@shared/types/agent';
import { AlertTriangle, Brain, ChevronRight, ExternalLink, Loader2, RotateCcw } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MemoryDiffStats, MemoryDiffViewer } from '@/components/memory/MemoryDiffOperationsList';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { openSettings } from '@/stores/appView';
import { useAnchoredToggle } from './timelineFollow';

function itemKey(diffId: string, opIndex: number): string {
  return `${diffId}:${opIndex}`;
}

function conflictMessageKey(reason: MemoryV2UndoConflict['reason']): string {
  if (reason === 'deleted_since_diff') return 'Note was deleted after this change; undo skipped.';
  if (reason === 'recreated_since_diff') {
    return 'A new note was created at this path after deletion; undo skipped.';
  }
  return 'Note was modified after this change; undo skipped to preserve your edits.';
}

/**
 * 从会话消息的 memory_write 工具结果中提取 diffId（只读展示用途，绝不修改消息或注入模型上下文）。
 */
export function extractMemoryWriteDiffIdsFromMessages(
  messages: readonly ProjectedMessage[] | undefined
): string[] {
  if (!messages || messages.length === 0) return [];
  const ids = new Set<string>();
  for (const msg of messages) {
    if (msg.role !== 'toolResult' || msg.toolName !== 'memory_write' || msg.isError) continue;
    for (const part of msg.content) {
      if (part.type !== 'text' || typeof part.text !== 'string') continue;
      if (!part.text.includes('"diffId"')) continue;
      const match = /"diffId"\s*:\s*"([^"]+)"/.exec(part.text);
      if (match?.[1]) ids.add(match[1]);
    }
  }
  return [...ids];
}

export interface MemoryReceiptBarProps {
  items: readonly MemorySessionReceiptItem[];
  conflictsByKey?: Readonly<Record<string, MemoryV2UndoConflict>>;
  undoingKey?: string | null;
  undoingAll?: boolean;
  defaultOpen?: boolean;
  onUndoItem: (item: MemorySessionReceiptItem, opts?: { force?: boolean }) => void;
  onUndoAll: () => void;
  onOpenMemory: () => void;
}

/** 双栏 diff 每栏还能放下约 30 个等宽字的最小宽度（px），再窄就改单栏 */
const SPLIT_DIFF_MIN_WIDTH = 560;

function hasPreview(item: MemorySessionReceiptItem): boolean {
  return Boolean(item.beforeMarkdown?.trim() || item.afterMarkdown?.trim());
}

function MemoryReceiptPreview({
  item,
  onOpenMemory,
}: {
  item: MemorySessionReceiptItem;
  onOpenMemory: () => void;
}) {
  const { t } = useI18n();
  const { beforeMarkdown, afterMarkdown, relPath } = item;
  const rootRef = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  const abstract = useMemo(() => {
    const markdown = afterMarkdown?.trim() ? afterMarkdown : beforeMarkdown;
    return markdown?.trim() ? parseMemoryMarkdown(markdown, relPath).frontmatter.abstract : '';
  }, [beforeMarkdown, afterMarkdown, relPath]);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => setWide(el.clientWidth >= SPLIT_DIFF_MIN_WIDTH);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={rootRef}
      data-enso="memory-receipt-item-preview"
      className="space-y-1.5 border-t border-border/50 px-2.5 py-2"
    >
      {abstract && (
        <p
          data-enso="memory-receipt-item-abstract"
          className="text-[11px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]"
        >
          {abstract}
        </p>
      )}
      {hasPreview(item) ? (
        <div className="-mx-2.5">
          <MemoryDiffViewer
            relPath={relPath}
            before={beforeMarkdown}
            after={afterMarkdown}
            loadingLabel={t('Loading diff…')}
            diffStyle={wide ? 'split' : 'unified'}
          />
        </div>
      ) : (
        <p className="text-[11px]">{t('No content to preview')}</p>
      )}
      <button
        type="button"
        data-enso="memory-receipt-item-open-memory"
        onClick={onOpenMemory}
        className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-teal-700 hover:underline dark:text-teal-300"
      >
        <span>{t('Open Memory')}</span>
        <ExternalLink className="h-3 w-3" />
      </button>
    </div>
  );
}

function MemoryReceiptItem({
  item,
  conflict,
  isUndoing,
  onUndoItem,
  onOpenMemory,
}: {
  item: MemorySessionReceiptItem;
  conflict: MemoryV2UndoConflict | undefined;
  isUndoing: boolean;
} & Pick<MemoryReceiptBarProps, 'onUndoItem' | 'onOpenMemory'>) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const anchoredToggle = useAnchoredToggle();
  return (
    <div className="overflow-hidden rounded-md border border-border/60 bg-background/80">
      <div className="flex items-center">
        <button
          type="button"
          data-enso="memory-receipt-item-toggle"
          aria-expanded={open}
          onClick={(event) => anchoredToggle(event.currentTarget, () => setOpen(!open))}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-left"
        >
          <ChevronRight
            className={cn('h-3 w-3 shrink-0 transition-transform', open && 'rotate-90')}
          />
          <span
            className={cn(
              'shrink-0 rounded px-1 py-0.2 font-mono text-[9.5px] font-semibold',
              item.op === 'add'
                ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                : item.op === 'update'
                  ? 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                  : 'bg-orange-500/12 text-orange-700 dark:text-orange-300'
            )}
          >
            {item.op === 'add' ? '+' : item.op === 'update' ? '~' : '-'}
          </span>
          <span
            className={cn(
              'truncate font-medium text-foreground',
              item.reverted && 'line-through opacity-60'
            )}
          >
            {item.title}
          </span>
          <code className="hidden truncate font-mono text-[10px] text-muted-foreground sm:inline">
            {item.relPath}
          </code>
          {hasPreview(item) && (
            <MemoryDiffStats
              before={item.beforeMarkdown}
              after={item.afterMarkdown}
              emptyLabel={t('No line changes')}
            />
          )}
        </button>

        {item.reverted ? (
          <span className="mr-2.5 shrink-0 rounded-full bg-muted px-1.5 py-0.2 text-[10px] text-muted-foreground">
            {t('Reverted')}
          </span>
        ) : (
          <button
            type="button"
            data-enso="memory-receipt-item-undo"
            disabled={isUndoing}
            onClick={() => onUndoItem(item)}
            className="mr-2.5 inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-muted-foreground ring-1 ring-inset ring-border hover:bg-muted hover:text-foreground disabled:opacity-50"
          >
            {isUndoing ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <RotateCcw className="h-3 w-3" />
            )}
            <span>{t('Undo')}</span>
          </button>
        )}
      </div>

      {conflict && !item.reverted && (
        <div
          data-enso="memory-receipt-item-conflict"
          className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-500/25 bg-amber-500/8 px-2.5 py-1 text-[10.5px] text-amber-800 dark:text-amber-300"
        >
          <span className="inline-flex items-center gap-1">
            <AlertTriangle className="h-3 w-3 shrink-0" />
            <span>{t(conflictMessageKey(conflict.reason))}</span>
          </span>
          <button
            type="button"
            data-enso="memory-receipt-item-force-undo"
            disabled={isUndoing}
            onClick={() => onUndoItem(item, { force: true })}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-900 hover:bg-amber-500/25 disabled:opacity-50 dark:text-amber-200"
          >
            <RotateCcw className="h-2.5 w-2.5" />
            <span>{t('Force undo')}</span>
          </button>
        </div>
      )}
      {open && <MemoryReceiptPreview item={item} onOpenMemory={onOpenMemory} />}
    </div>
  );
}

/**
 * 对话内纯展示记忆回执条（"Remembered N items from this conversation · View · Undo"）。
 * 仅用于渲染层可见性与一键安全撤回，永远不会进入 LLM 上下文。
 */
export function MemoryReceiptBar({
  items,
  conflictsByKey = {},
  undoingKey = null,
  undoingAll = false,
  defaultOpen = false,
  onUndoItem,
  onUndoAll,
  onOpenMemory,
}: MemoryReceiptBarProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(defaultOpen);
  const anchoredToggle = useAnchoredToggle();
  const activeItems = useMemo(() => items.filter((it) => !it.reverted), [items]);
  const hasConflicts = useMemo(
    () =>
      items.some((it) => !it.reverted && Boolean(conflictsByKey[itemKey(it.diffId, it.opIndex)])),
    [items, conflictsByKey]
  );

  useEffect(() => {
    if (hasConflicts) setExpanded(true);
  }, [hasConflicts]);

  if (items.length === 0) return null;

  const headline =
    activeItems.length > 0
      ? activeItems.length === 1
        ? t('Remembered {{count}} item from this conversation', { count: 1 })
        : t('Remembered {{count}} items from this conversation', { count: activeItems.length })
      : t('All {{count}} memory item(s) from this conversation undone', { count: items.length });

  return (
    <aside
      data-enso="memory-session-receipt"
      data-quote-skip=""
      className="mt-2 rounded-lg border border-border/60 bg-muted/25 px-3 py-1.5 text-[11.5px] text-muted-foreground"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-foreground/85">
          <Brain className="h-3.5 w-3.5 shrink-0 text-teal-600 dark:text-teal-400" />
          <span className="truncate">{headline}</span>
        </span>
        <span aria-hidden="true" className="opacity-50">
          ·
        </span>
        <button
          type="button"
          data-enso="memory-receipt-view"
          aria-expanded={expanded}
          onClick={(event) => anchoredToggle(event.currentTarget, () => setExpanded(!expanded))}
          className="cursor-pointer font-medium text-teal-700 hover:underline dark:text-teal-300"
        >
          {expanded ? t('Hide details') : t('View')}
        </button>
        {activeItems.length > 0 && (
          <>
            <span aria-hidden="true" className="opacity-50">
              ·
            </span>
            <button
              type="button"
              data-enso="memory-receipt-undo-all"
              disabled={undoingAll}
              onClick={onUndoAll}
              className="inline-flex cursor-pointer items-center gap-1 font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
            >
              {undoingAll ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <RotateCcw className="h-3 w-3" />
              )}
              <span>{t('Undo')}</span>
            </button>
          </>
        )}
      </div>

      {expanded && (
        <div
          data-enso="memory-receipt-details"
          className="mt-2 space-y-1.5 border-t border-border/50 pt-2"
        >
          {items.map((item) => {
            const key = itemKey(item.diffId, item.opIndex);
            const conflict = conflictsByKey[key];
            const isUndoing = undoingAll || undoingKey === key;
            return (
              <MemoryReceiptItem
                key={key}
                item={item}
                conflict={conflict}
                isUndoing={isUndoing}
                onUndoItem={onUndoItem}
                onOpenMemory={onOpenMemory}
              />
            );
          })}

          <div className="flex justify-end pt-0.5">
            <button
              type="button"
              data-enso="memory-receipt-open-memory"
              onClick={onOpenMemory}
              className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-teal-700 hover:underline dark:text-teal-300"
            >
              <span>{t('Open Memory')}</span>
              <ExternalLink className="h-3 w-3" />
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}

/**
 * 会话级记忆回执连接器：按 sessionId（及本会话 memory_write 产出的 diffIds）拉取记忆变更，
 * 订阅 memory:changed 实时刷新，并接入 F1 安全单条撤回。
 */
export function SessionMemoryReceiptRow({
  sessionId,
  extraDiffIds = [],
}: {
  sessionId: string | null | undefined;
  extraDiffIds?: readonly string[];
}) {
  const { t } = useI18n();
  const [diffs, setDiffs] = useState<MemoryV2DiffRecordWithProvenance[]>([]);
  const [conflictsByKey, setConflictsByKey] = useState<Record<string, MemoryV2UndoConflict>>({});
  const [undoingKey, setUndoingKey] = useState<string | null>(null);
  const [undoingAll, setUndoingAll] = useState(false);

  const extraDiffKey = extraDiffIds.join(',');
  const extraDiffSet = useMemo(
    () => new Set(extraDiffKey ? extraDiffKey.split(',') : []),
    [extraDiffKey]
  );

  const refresh = useCallback(async () => {
    const trimmed = sessionId?.trim() ?? '';
    const v2 = window.electronAPI?.memory?.v2;
    if ((!trimmed && extraDiffSet.size === 0) || typeof v2?.diffs !== 'function') {
      setDiffs([]);
      return;
    }
    try {
      const list = await v2.diffs({
        limit: 20,
        ...(trimmed ? { sessionId: trimmed } : {}),
        ...(extraDiffSet.size > 0 ? { diffIds: [...extraDiffSet] } : {}),
      });
      setDiffs(Array.isArray(list) ? list : []);
    } catch {
      setDiffs([]);
    }
  }, [sessionId, extraDiffSet]);

  useEffect(() => {
    void refresh();
    const unsub = window.electronAPI?.memory?.onChanged?.(() => {
      void refresh();
    });
    return () => {
      unsub?.();
    };
  }, [refresh]);

  const items = useMemo(
    () => extractSessionReceiptItems(diffs, sessionId ?? '', extraDiffSet),
    [diffs, sessionId, extraDiffSet]
  );

  const handleUndoItem = useCallback(
    async (item: MemorySessionReceiptItem, opts?: { force?: boolean }) => {
      const key = itemKey(item.diffId, item.opIndex);
      setUndoingKey(key);
      try {
        const res = await window.electronAPI.memory.v2.undoDiff(item.diffId, {
          opIndex: item.opIndex,
          ...(opts?.force ? { force: true } : {}),
        });
        if (res.conflicts && res.conflicts.length > 0) {
          setConflictsByKey((prev) => ({ ...prev, [key]: res.conflicts![0] }));
          addToast({
            type: 'warning',
            title: t('Skipped {{count}} modified note(s) to preserve edits', {
              count: res.conflicts.length,
            }),
            description: res.error,
          });
        } else if (res.ok) {
          setConflictsByKey((prev) => {
            if (!prev[key]) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
          await refresh();
        } else {
          addToast({ type: 'error', title: t('Undo failed'), description: res.error });
        }
      } finally {
        setUndoingKey(null);
      }
    },
    [refresh, t]
  );

  const handleUndoAll = useCallback(async () => {
    // 从最后一次改动往前撤（diffs 已按新到旧排列），同一篇笔记被改多次时才对得上
    const diffOrder = new Map(diffs.map((diff, index) => [diff.id, index]));
    const active = items
      .filter((it) => !it.reverted)
      .sort(
        (a, b) =>
          (diffOrder.get(a.diffId) ?? 0) - (diffOrder.get(b.diffId) ?? 0) || b.opIndex - a.opIndex
      );
    if (active.length === 0) return;
    setUndoingAll(true);
    let restoredTotal = 0;
    const errors: string[] = [];
    const nextConflicts: Record<string, MemoryV2UndoConflict> = {};
    try {
      for (const item of active) {
        const key = itemKey(item.diffId, item.opIndex);
        const res = await window.electronAPI.memory.v2.undoDiff(item.diffId, {
          opIndex: item.opIndex,
        });
        restoredTotal += res.restored;
        if (res.conflicts && res.conflicts.length > 0) {
          nextConflicts[key] = res.conflicts[0];
        } else if (!res.ok) {
          errors.push(res.error ?? item.relPath);
        }
      }
      if (errors.length > 0) {
        addToast({
          type: 'error',
          title: t('Undo failed'),
          description: [...new Set(errors)].join('\n'),
        });
      }
      if (Object.keys(nextConflicts).length > 0) {
        setConflictsByKey((prev) => ({ ...prev, ...nextConflicts }));
        const skipped = Object.keys(nextConflicts).length;
        addToast({
          type: 'warning',
          title:
            restoredTotal > 0
              ? t('Restored {{restored}}, skipped {{skipped}} modified note(s)', {
                  restored: restoredTotal,
                  skipped,
                })
              : t('Skipped {{count}} modified note(s) to preserve edits', { count: skipped }),
        });
      }
      await refresh();
    } finally {
      setUndoingAll(false);
    }
  }, [diffs, items, refresh, t]);

  if (items.length === 0) return null;

  return (
    <MemoryReceiptBar
      items={items}
      conflictsByKey={conflictsByKey}
      undoingKey={undoingKey}
      undoingAll={undoingAll}
      onUndoItem={(item, opts) => void handleUndoItem(item, opts)}
      onUndoAll={() => void handleUndoAll()}
      onOpenMemory={() => openSettings({ category: 'memory', rowId: 'memory.root' })}
    />
  );
}
