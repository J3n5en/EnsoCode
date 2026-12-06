import {
  isDatedLogMemoryPath,
  isMemoryVerificationFresh,
  type MemoryV2Category,
} from '@shared/memory/v2';
import { ArrowRight, ArrowUpRight, Flame, Loader2, ShieldAlert, Sparkles, Tag } from 'lucide-react';
import * as React from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { buildMemoryLayeredMap, type MemoryLayeredEdge } from './memoryGraphLayout';
import {
  CATEGORY_THEME,
  formatShortTime,
  SOURCE_META,
  type SpaceDocSummary,
} from './memoryPalette';

export interface MemoryLayeredMapProps {
  docs: readonly SpaceDocSummary[];
  groupBy: 'folder' | 'space';
  filterCategory: MemoryV2Category | 'all';
  consolidatingDatedLogs?: boolean;
  onConsolidateDatedLogs?: (spaceIds: string[]) => void;
  onOpenDoc: (spaceId: string, relPath: string) => void;
  onSearchKeyword: (keyword: string) => void;
}

interface EdgePath {
  key: string;
  d: string;
  kind: MemoryLayeredEdge['kind'];
  highlighted: boolean;
  dimmed: boolean;
}

const MAX_IDLE_EDGES = 110;

export function MemoryLayeredMap({
  docs,
  groupBy,
  filterCategory,
  consolidatingDatedLogs = false,
  onConsolidateDatedLogs,
  onOpenDoc,
  onSearchKeyword,
}: MemoryLayeredMapProps) {
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const cardRefs = React.useRef<Map<string, HTMLButtonElement>>(new Map());
  const [hoveredId, setHoveredId] = React.useState<string | null>(null);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [edgePaths, setEdgePaths] = React.useState<EdgePath[]>([]);
  const [svgSize, setSvgSize] = React.useState<{ w: number; h: number }>({ w: 0, h: 0 });

  const data = React.useMemo(
    () => buildMemoryLayeredMap(docs, { groupBy, filterCategory }),
    [docs, groupBy, filterCategory]
  );

  const docById = React.useMemo(() => {
    const map = new Map<string, SpaceDocSummary>();
    for (const d of docs) map.set(d.id, d);
    return map;
  }, [docs]);

  const focusId = hoveredId ?? selectedId;
  const focusNeighbors = React.useMemo(
    () => (focusId ? (data.neighborsById.get(focusId) ?? new Set<string>()) : null),
    [focusId, data.neighborsById]
  );
  const selectedDoc = selectedId ? (docById.get(selectedId) ?? null) : null;

  const setCardRef = React.useCallback(
    (id: string) => (el: HTMLButtonElement | null) => {
      if (el) cardRefs.current.set(id, el);
      else cardRefs.current.delete(id);
    },
    []
  );

  const recomputeEdges = React.useCallback(() => {
    const host = containerRef.current;
    if (!host) return;
    const hostRect = host.getBoundingClientRect();
    if (hostRect.width === 0 || hostRect.height === 0) return;

    const rects = new Map<string, { cx: number; cy: number; top: number; bottom: number }>();
    for (const [id, el] of cardRefs.current) {
      const r = el.getBoundingClientRect();
      rects.set(id, {
        cx: r.left - hostRect.left + r.width / 2,
        cy: r.top - hostRect.top + r.height / 2,
        top: r.top - hostRect.top,
        bottom: r.bottom - hostRect.top,
      });
    }

    const activeEdges = focusId ? data.edges : data.edges.slice(0, MAX_IDLE_EDGES);

    const next: EdgePath[] = [];
    for (const edge of activeEdges) {
      const a = rects.get(edge.sourceId);
      const b = rects.get(edge.targetId);
      if (!a || !b) continue;
      const connectedToFocus =
        focusId !== null && (edge.sourceId === focusId || edge.targetId === focusId);
      if (focusId !== null && !connectedToFocus && next.length >= MAX_IDLE_EDGES) continue;

      const dx = b.cx - a.cx;
      const dy = b.cy - a.cy;
      // 跨层连线走平滑垂直 S 曲线，同层横跨走轻弧线，视觉清爽不杂乱
      const d =
        Math.abs(dy) >= 40
          ? `M ${a.cx.toFixed(1)} ${a.cy.toFixed(1)} C ${a.cx.toFixed(1)} ${(a.cy + dy * 0.48).toFixed(1)}, ${b.cx.toFixed(1)} ${(b.cy - dy * 0.48).toFixed(1)}, ${b.cx.toFixed(1)} ${b.cy.toFixed(1)}`
          : `M ${a.cx.toFixed(1)} ${a.cy.toFixed(1)} Q ${((a.cx + b.cx) / 2).toFixed(1)} ${(Math.min(a.cy, b.cy) - Math.min(36, Math.abs(dx) * 0.14 + 12)).toFixed(1)}, ${b.cx.toFixed(1)} ${b.cy.toFixed(1)}`;
      next.push({
        key: edge.key,
        d,
        kind: edge.kind,
        highlighted: connectedToFocus,
        dimmed: focusId !== null && !connectedToFocus,
      });
    }

    setSvgSize({ w: Math.ceil(hostRect.width), h: Math.ceil(hostRect.height) });
    setEdgePaths(next);
  }, [data.edges, focusId]);

  React.useLayoutEffect(() => {
    recomputeEdges();
    const host = containerRef.current;
    if (!host || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => recomputeEdges());
    observer.observe(host);
    return () => observer.disconnect();
  }, [recomputeEdges]);

  const cardStateClass = (id: string) => {
    if (!focusId) return '';
    if (id === focusId) return 'ring-2 ring-teal-500/80 shadow-sm z-10';
    if (focusNeighbors?.has(id)) return 'ring-2 ring-amber-500/60 shadow-xs z-10';
    return 'opacity-35';
  };

  const totalRendered =
    data.domainColumns.reduce((sum, c) => sum + c.docs.length, 0) +
    data.governanceDocs.length +
    data.deprecatedDocs.length;

  if (totalRendered === 0) {
    return (
      <div className="flex min-h-[360px] items-center justify-center rounded-xl bg-muted/15 text-[12px] text-muted-foreground ring-1 ring-inset ring-border/75">
        当前筛选条件下暂无记忆笔记
      </div>
    );
  }

  const colGridClass =
    data.domainColumns.length <= 1
      ? 'grid-cols-1'
      : data.domainColumns.length === 2
        ? 'grid-cols-1 md:grid-cols-2'
        : data.domainColumns.length === 3
          ? 'grid-cols-1 md:grid-cols-3'
          : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-4';

  return (
    <div className="space-y-3" data-enso="memory-layered-map">
      <div
        ref={containerRef}
        className="relative overflow-hidden rounded-xl bg-muted/15 p-4 ring-1 ring-inset ring-border/75"
      >
        {/* 底层 SVG 连线（悬停任意卡片高亮关联链路） */}
        {svgSize.w > 0 && svgSize.h > 0 && edgePaths.length > 0 && (
          <svg
            aria-hidden="true"
            width={svgSize.w}
            height={svgSize.h}
            viewBox={`0 0 ${svgSize.w} ${svgSize.h}`}
            className="pointer-events-none absolute inset-0 z-0"
          >
            {edgePaths.map((edge) => {
              const stroke =
                edge.kind === 'supersedes'
                  ? '#e11d48'
                  : edge.kind === 'governance'
                    ? '#d97706'
                    : '#64748b';
              const dashed = edge.kind !== 'wiki';
              const opacity = edge.highlighted
                ? 0.9
                : edge.dimmed
                  ? 0.06
                  : edge.kind === 'wiki'
                    ? 0.22
                    : 0.36;
              return (
                <path
                  key={edge.key}
                  d={edge.d}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={edge.highlighted ? 1.8 : 1.1}
                  strokeOpacity={opacity}
                  strokeDasharray={dashed ? '4 3' : undefined}
                />
              );
            })}
          </svg>
        )}

        <div className="relative z-10 space-y-5">
          {/* 1. 核心主题域分列 */}
          {data.domainColumns.length > 0 && (
            <div className={cn('grid gap-3.5', colGridClass)}>
              {data.domainColumns.map((col) => (
                <div key={col.key} className="min-w-0 space-y-2">
                  <div className="flex items-center justify-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                    <span className="truncate">{col.label}</span>
                    <span className="font-mono text-[10px] opacity-70">{col.docs.length}</span>
                  </div>
                  <div className="space-y-2">
                    {col.docs.map((doc) => {
                      const verified = isMemoryVerificationFresh(doc);
                      const dated = isDatedLogMemoryPath(doc.relPath);
                      const hot = doc.usageCount > 0;
                      const dotColor = dated
                        ? 'bg-amber-500'
                        : verified || hot
                          ? 'bg-emerald-600 dark:bg-emerald-400'
                          : 'bg-slate-600 dark:bg-slate-400';
                      const borderTone = dated
                        ? 'ring-amber-500/35 bg-amber-500/[0.03]'
                        : verified || hot
                          ? 'ring-emerald-600/35 bg-background/95'
                          : 'ring-border/80 bg-background/95';
                      return (
                        <button
                          key={doc.id}
                          ref={setCardRef(doc.id)}
                          type="button"
                          onMouseEnter={() => setHoveredId(doc.id)}
                          onMouseLeave={() =>
                            setHoveredId((prev) => (prev === doc.id ? null : prev))
                          }
                          onClick={() => setSelectedId((prev) => (prev === doc.id ? null : doc.id))}
                          onDoubleClick={() => onOpenDoc(doc.spaceId, doc.relPath)}
                          className={cn(
                            'group relative flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left ring-1 ring-inset transition-all hover:bg-background',
                            borderTone,
                            cardStateClass(doc.id)
                          )}
                          title={`${doc.title} (${doc.relPath})\n双击打开编辑`}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', dotColor)} />
                            <span className="truncate text-[11.5px] font-medium text-foreground">
                              {doc.title}
                            </span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1">
                            {dated && (
                              <span className="rounded bg-amber-500/12 px-1 py-0.2 text-[9px] text-amber-700 dark:text-amber-300">
                                流水账
                              </span>
                            )}
                            {hot && (
                              <span className="inline-flex items-center gap-0.5 font-mono text-[9.5px] text-emerald-700 dark:text-emerald-300">
                                <Flame className="h-2.5 w-2.5" />
                                {doc.usageCount}
                              </span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* 2. 横向治理与常驻规范层（profile + preferences） */}
          {data.governanceDocs.length > 0 && (
            <div className="space-y-2 pt-1">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                <span>横向治理与常驻规范（{data.governanceDocs.length} 张）</span>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                {data.governanceDocs.map((doc) => (
                  <button
                    key={doc.id}
                    ref={setCardRef(doc.id)}
                    type="button"
                    onMouseEnter={() => setHoveredId(doc.id)}
                    onMouseLeave={() => setHoveredId((prev) => (prev === doc.id ? null : prev))}
                    onClick={() => setSelectedId((prev) => (prev === doc.id ? null : doc.id))}
                    onDoubleClick={() => onOpenDoc(doc.spaceId, doc.relPath)}
                    className={cn(
                      'flex w-full items-center justify-between gap-2 rounded-lg bg-amber-500/[0.04] px-2.5 py-2 text-left ring-1 ring-inset ring-amber-500/40 transition-all hover:bg-amber-500/[0.09]',
                      cardStateClass(doc.id)
                    )}
                    title={`${doc.title} (${doc.relPath})\n双击打开编辑`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-600 dark:bg-amber-400" />
                      <span className="truncate text-[11.5px] font-medium text-foreground">
                        {doc.title}
                      </span>
                    </span>
                    {doc.usageCount > 0 && (
                      <span className="shrink-0 font-mono text-[9.5px] text-amber-700 dark:text-amber-300">
                        {doc.usageCount}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 3. 废弃降权库（deprecated · 0.25x 降权并指向替代活笔记） */}
          {data.deprecatedDocs.length > 0 && (
            <div className="space-y-2 pt-1">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-rose-700 dark:text-rose-300">
                <span>
                  废弃降权库（{data.deprecatedDocs.length} 张 · 0.25× 降权并指向替代活笔记）
                </span>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
                {data.deprecatedDocs.map((doc) => (
                  <button
                    key={doc.id}
                    ref={setCardRef(doc.id)}
                    type="button"
                    onMouseEnter={() => setHoveredId(doc.id)}
                    onMouseLeave={() => setHoveredId((prev) => (prev === doc.id ? null : prev))}
                    onClick={() => setSelectedId((prev) => (prev === doc.id ? null : doc.id))}
                    onDoubleClick={() => onOpenDoc(doc.spaceId, doc.relPath)}
                    className={cn(
                      'flex w-full items-center justify-between gap-1.5 rounded-lg bg-rose-500/[0.03] px-2.5 py-1.5 text-left ring-1 ring-inset ring-rose-500/35 transition-all hover:bg-rose-500/[0.08]',
                      cardStateClass(doc.id)
                    )}
                    title={
                      doc.supersededBy
                        ? `${doc.title}（已由 ${doc.supersededBy} 替代）`
                        : `${doc.title}（已废弃）`
                    }
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-500" />
                      <span className="truncate text-[11px] text-muted-foreground line-through">
                        {doc.title}
                      </span>
                    </span>
                    {doc.supersededBy && (
                      <ArrowRight className="h-3 w-3 shrink-0 text-rose-600/70 dark:text-rose-400/70" />
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 存量流水账提示（如有，提供一键自动归并按钮） */}
          {data.datedLogCount > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-500/[0.06] px-3 py-2 text-[11px] text-amber-800 ring-1 ring-inset ring-amber-500/20 dark:text-amber-300">
              <span className="flex min-w-0 items-center gap-1.5">
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                <span>
                  检测到 {data.datedLogCount} 篇历史按日期命名的流水账笔记（分布在{' '}
                  {data.datedLogSpaceIds.length} 个空间）：AI
                  可自动提炼归并到正式主题，并将旧日记无损移入废弃降权库（全程可撤回）。
                </span>
              </span>
              {onConsolidateDatedLogs && data.datedLogSpaceIds.length > 0 && (
                <button
                  type="button"
                  disabled={consolidatingDatedLogs}
                  onClick={() => onConsolidateDatedLogs(data.datedLogSpaceIds)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-teal-600 px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:bg-teal-700 disabled:opacity-50 dark:bg-teal-600 dark:hover:bg-teal-500"
                >
                  {consolidatingDatedLogs ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Sparkles className="h-3 w-3" />
                  )}
                  <span>{consolidatingDatedLogs ? '归并整理中…' : 'AI 自动归并流水账'}</span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 底部选中卡片详情条 */}
      {selectedDoc && (
        <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl bg-background px-4 py-3 ring-1 ring-inset ring-border/75">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={cn(
                  'rounded-full px-2 py-0.5 text-[10px] font-medium',
                  CATEGORY_THEME[selectedDoc.category].pillClass
                )}
              >
                {CATEGORY_THEME[selectedDoc.category].shortLabel}
              </span>
              <span
                className={cn(
                  'rounded-full px-2 py-0.5 text-[10px]',
                  SOURCE_META[selectedDoc.source].className
                )}
              >
                {SOURCE_META[selectedDoc.source].label}
              </span>
              <span className="text-[12.5px] font-semibold text-foreground">
                {selectedDoc.title}
              </span>
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                {selectedDoc.relPath}
              </code>
              <span className="font-mono text-[10.5px] text-muted-foreground">
                精读 {selectedDoc.usageCount} · 曝光 {selectedDoc.appearances ?? 0} ·{' '}
                {formatShortTime(selectedDoc.updatedAt)}
              </span>
            </div>
            <p className="text-[11.5px] text-muted-foreground">{selectedDoc.abstract}</p>
            {selectedDoc.keywords && selectedDoc.keywords.length > 0 && (
              <div className="flex flex-wrap items-center gap-1 pt-0.5">
                <Tag className="h-3 w-3 text-muted-foreground" />
                {selectedDoc.keywords.slice(0, 8).map((kw) => (
                  <button
                    key={kw}
                    type="button"
                    onClick={() => onSearchKeyword(kw)}
                    className="rounded-full bg-muted/70 px-2 py-0.5 text-[10px] text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    #{kw}
                  </button>
                ))}
              </div>
            )}
          </div>
          <Button
            size="sm"
            variant="outline"
            className="h-7 shrink-0 gap-1 text-[11px]"
            onClick={() => onOpenDoc(selectedDoc.spaceId, selectedDoc.relPath)}
          >
            <span>打开编辑</span>
            <ArrowUpRight className="h-3 w-3" />
          </Button>
        </div>
      )}
    </div>
  );
}
