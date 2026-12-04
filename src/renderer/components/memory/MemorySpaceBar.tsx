import {
  computeSpaceActivity,
  type MemoryV2SpaceSortMode,
  type MemoryV2SpaceSummary,
  sortMemorySpaces,
} from '@shared/memory/v2';
import { ChevronDown, ChevronUp, Flame, Pin, Search, X } from 'lucide-react';
import * as React from 'react';
import { cn } from '@/lib/utils';

export type SpaceFilterGroup = 'all' | 'project' | 'group' | 'member';

const HOT_SPACE_LIMIT = 6;
const COMPACT_INLINE_THRESHOLD = 7;

/** 按 Main 的空间前缀分组：bot: 是成员私有空间，chat: 是群共享空间，秘书/临时会话属于 proj: */
export function classifySpaceGroup(
  sp: Pick<MemoryV2SpaceSummary, 'kind'>
): Exclude<SpaceFilterGroup, 'all'> | 'global' {
  if (sp.kind === 'bot') return 'member';
  if (sp.kind === 'chat') return 'group';
  return sp.kind;
}

export function buildDuplicateSubLabels(
  spaces: readonly Pick<MemoryV2SpaceSummary, 'spaceId' | 'label'>[]
): Map<string, string> {
  const countByLabel = new Map<string, number>();
  for (const sp of spaces) {
    countByLabel.set(sp.label, (countByLabel.get(sp.label) ?? 0) + 1);
  }
  const subLabels = new Map<string, string>();
  for (const sp of spaces) {
    if ((countByLabel.get(sp.label) ?? 0) > 1) {
      const idx = sp.spaceId.indexOf(':');
      const raw = idx >= 0 ? sp.spaceId.slice(idx + 1) : sp.spaceId;
      subLabels.set(sp.spaceId, raw.slice(0, 8));
    }
  }
  return subLabels;
}

function formatRelativeAge(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const diffMin = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  if (diffMin < 2) return '刚刚';
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHours = Math.round(diffMin / 60);
  if (diffHours < 24) return `${diffHours}小时前`;
  const diffDays = Math.round(diffHours / 24);
  if (diffDays < 365) return `${diffDays}天前`;
  return `${Math.round(diffDays / 365)}年前`;
}

const SORT_LABELS: readonly { id: MemoryV2SpaceSortMode; label: string }[] = [
  { id: 'activity', label: '活跃度' },
  { id: 'recent', label: '最近' },
  { id: 'docs', label: '笔记数' },
];

const GROUP_LABELS: readonly { id: SpaceFilterGroup; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'project', label: '项目' },
  { id: 'group', label: '群聊' },
  { id: 'member', label: '成员' },
];

/**
 * Memory Studio 单行空间切换条 + 可搜索分组弹层：
 * - 空间数 ≤7 时直接单行平铺，零多余按钮；
 * - 空间数 >7 时顶部始终保持 1 行（全局 + 若选了冷门空间临时置顶 + 活跃 Top 6），
 *   右侧「全部 N」展开搜索、按类型筛选与排序切换（活跃度 / 最近 / 笔记数）；
 * - 空间数 ≤7 但窄宽度放不下时，同样给出「全部 N」入口；
 * - 排序切换只作用于弹层列表，单行热空间始终按活跃度。
 */
export function MemorySpaceBar({
  spaces,
  activeSpaceId,
  onSelect,
  trailingAction,
}: {
  spaces: readonly MemoryV2SpaceSummary[];
  activeSpaceId: string;
  onSelect: (space: MemoryV2SpaceSummary) => void;
  trailingAction?: React.ReactNode;
}) {
  const [sortBy, setSortBy] = React.useState<MemoryV2SpaceSortMode>('activity');
  const [popoverOpen, setPopoverOpen] = React.useState(false);
  const [kindFilter, setKindFilter] = React.useState<SpaceFilterGroup>('all');
  const [filterText, setFilterText] = React.useState('');
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const rowRef = React.useRef<HTMLDivElement | null>(null);
  const toggleRef = React.useRef<HTMLButtonElement | null>(null);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const [rowOverflowing, setRowOverflowing] = React.useState(false);

  const enriched = React.useMemo(
    () =>
      spaces.map((sp) => {
        if (
          typeof sp.activityScore === 'number' &&
          typeof sp.totalUsage === 'number' &&
          sp.lastActiveAt !== undefined
        ) {
          return sp;
        }
        const m = computeSpaceActivity(sp.docs);
        return {
          ...sp,
          totalUsage: m.totalUsage,
          lastActiveAt: m.lastActiveAt,
          activityScore: m.activityScore,
        };
      }),
    [spaces]
  );

  const byActivity = React.useMemo(() => sortMemorySpaces(enriched, 'activity'), [enriched]);
  const sorted = React.useMemo(() => sortMemorySpaces(enriched, sortBy), [enriched, sortBy]);
  const duplicateSubs = React.useMemo(() => buildDuplicateSubLabels(enriched), [enriched]);

  const maxActivity = React.useMemo(() => {
    let max = 0.01;
    for (const sp of sorted) {
      if (sp.spaceId === 'global') continue;
      if ((sp.activityScore ?? 0) > max) max = sp.activityScore ?? 0;
    }
    return max;
  }, [sorted]);

  // 点击外部或按 Esc 收起弹层
  React.useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setPopoverOpen(false);
      toggleRef.current?.focus();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [popoverOpen]);

  React.useEffect(() => {
    if (popoverOpen) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [popoverOpen]);

  const compactMode = byActivity.length > COMPACT_INLINE_THRESHOLD;
  const globalSpace = byActivity.find((s) => s.spaceId === 'global') ?? null;
  const nonGlobal = byActivity.filter((s) => s.spaceId !== 'global');
  const topHot = compactMode ? nonGlobal.slice(0, HOT_SPACE_LIMIT) : nonGlobal;
  const activeSpace = byActivity.find((s) => s.spaceId === activeSpaceId) ?? byActivity[0];
  const isColdSelected =
    compactMode &&
    activeSpace !== undefined &&
    activeSpace.spaceId !== 'global' &&
    !topHot.some((s) => s.spaceId === activeSpace.spaceId);

  const inlineSpaces: MemoryV2SpaceSummary[] = [
    ...(globalSpace ? [globalSpace] : []),
    ...(isColdSelected ? [activeSpace] : []),
    ...topHot,
  ];
  const inlineKey = inlineSpaces.map((s) => s.spaceId).join('|');

  // 单行放不下（窄宽度）时也要露出「全部」入口，否则被裁掉的空间无从点选
  React.useLayoutEffect(() => {
    const el = rowRef.current;
    if (!el || !inlineKey) return;
    const measure = () => setRowOverflowing(el.scrollWidth > el.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [inlineKey]);

  if (!activeSpace) return null;
  const showAllToggle = compactMode || rowOverflowing;

  const groupCounts: Record<SpaceFilterGroup, number> = {
    all: sorted.length,
    project: 0,
    group: 0,
    member: 0,
  };
  for (const sp of sorted) {
    const g = classifySpaceGroup(sp);
    if (g !== 'global') groupCounts[g] += 1;
  }

  const needle = filterText.trim().toLowerCase();
  const filtered = sorted.filter((sp) => {
    if (kindFilter !== 'all' && classifySpaceGroup(sp) !== kindFilter) return false;
    if (!needle) return true;
    return sp.label.toLowerCase().includes(needle) || sp.spaceId.toLowerCase().includes(needle);
  });

  const sections =
    sortBy === 'activity' && kindFilter === 'all' && !needle && filtered.length > 8
      ? [
          { title: '高活跃推荐', items: filtered.slice(0, 8) },
          { title: '其余空间', items: filtered.slice(8) },
        ]
      : [
          {
            title: needle || kindFilter !== 'all' ? `匹配 ${filtered.length} 个空间` : '全部空间',
            items: filtered,
          },
        ];

  const handlePick = (sp: MemoryV2SpaceSummary) => {
    onSelect(sp);
    setPopoverOpen(false);
  };

  return (
    <div
      ref={rootRef}
      data-enso="memory-space-bar"
      className="relative border-b border-border/60 bg-background"
      onBlur={(e) => {
        // 只在焦点明确移到空间条之外时收起；点弹层空白处 relatedTarget 为 null，交给 mousedown 判定
        const next = e.relatedTarget as Node | null;
        if (popoverOpen && next && !e.currentTarget.contains(next)) setPopoverOpen(false);
      }}
    >
      {/* 单行固定空间条 */}
      <div className="flex items-center gap-1.5 px-4 py-2">
        <span className="mr-0.5 shrink-0 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
          空间视角
        </span>

        <div
          ref={rowRef}
          data-enso="memory-space-row"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {inlineSpaces.map((sp) => {
            const active = sp.spaceId === activeSpace.spaceId;
            const pinnedCold = isColdSelected && sp.spaceId === activeSpace.spaceId;
            const sub = duplicateSubs.get(sp.spaceId);
            return (
              <button
                key={sp.spaceId}
                type="button"
                onClick={() => onSelect(sp)}
                title={`${sp.label}${sub ? ` (${sub})` : ''} · ${sp.docCount} 篇 · 命中 ${sp.totalUsage ?? 0} 次 · ${formatRelativeAge(sp.lastActiveAt)}`}
                className={cn(
                  'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors',
                  active
                    ? 'bg-teal-500/12 text-teal-800 dark:text-teal-200 ring-1 ring-inset ring-teal-500/30'
                    : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground'
                )}
              >
                {pinnedCold ? (
                  <Pin className="h-2.5 w-2.5 shrink-0 text-teal-600 dark:text-teal-400" />
                ) : (
                  <span
                    className={cn(
                      'h-1.5 w-1.5 shrink-0 rounded-full',
                      active ? 'bg-teal-600 dark:bg-teal-400' : 'bg-muted-foreground/45'
                    )}
                  />
                )}
                <span className="max-w-[150px] truncate">{sp.label}</span>
                {sub && <span className="font-mono text-[9.5px] opacity-65">{sub}</span>}
                <span className="font-mono text-[10px] opacity-70">{sp.docCount}</span>
              </button>
            );
          })}
        </div>

        {showAllToggle && (
          <button
            ref={toggleRef}
            type="button"
            data-enso="memory-space-all-toggle"
            aria-expanded={popoverOpen}
            onClick={() => setPopoverOpen((v) => !v)}
            className={cn(
              'inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ring-1 ring-inset',
              popoverOpen
                ? 'bg-muted text-foreground ring-border'
                : 'bg-background text-muted-foreground ring-border/75 hover:bg-muted/60 hover:text-foreground'
            )}
          >
            <span>全部 {sorted.length}</span>
            {popoverOpen ? (
              <ChevronUp className="h-3 w-3 opacity-75" />
            ) : (
              <ChevronDown className="h-3 w-3 opacity-75" />
            )}
          </button>
        )}

        {trailingAction}
      </div>

      {/* 可搜索分组弹层 */}
      {showAllToggle && popoverOpen && (
        <div
          data-enso="memory-space-popover"
          className="border-t border-border/60 bg-muted/20 px-4 py-3"
        >
          {/* 搜索 + 排序切换 */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[180px] flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                ref={inputRef}
                type="text"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && filtered[0]) {
                    e.preventDefault();
                    handlePick(filtered[0]);
                  }
                }}
                placeholder={`搜索 ${sorted.length} 个空间…`}
                className="h-7 w-full rounded-md bg-background pl-8 pr-7 text-[12px] text-foreground placeholder:text-muted-foreground ring-1 ring-inset ring-border/80 focus:outline-none focus:ring-teal-500/60"
              />
              {filterText && (
                <button
                  type="button"
                  onClick={() => setFilterText('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  aria-label="清除空间搜索"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            <div
              role="group"
              aria-label="空间排序方式"
              className="inline-flex items-center gap-0.5 rounded-md bg-muted/80 p-0.5 ring-1 ring-inset ring-border/70"
            >
              {SORT_LABELS.map(({ id, label }) => {
                const on = sortBy === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setSortBy(id)}
                    className={cn(
                      'rounded px-2 py-0.5 text-[11px] transition-colors',
                      on
                        ? 'bg-background font-medium text-foreground shadow-2xs ring-1 ring-inset ring-border/70'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 类型筛选胶囊 */}
          <div data-enso="memory-space-filters" className="mt-2 flex flex-wrap items-center gap-1">
            {GROUP_LABELS.filter(({ id }) => id === 'all' || groupCounts[id] > 0).map(
              ({ id, label }) => {
                const on = kindFilter === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setKindFilter(id)}
                    className={cn(
                      'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] transition-colors',
                      on
                        ? 'bg-teal-500/12 font-medium text-teal-800 dark:text-teal-200 ring-1 ring-inset ring-teal-500/30'
                        : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground'
                    )}
                  >
                    <span>{label}</span>
                    <span className="font-mono text-[10px] opacity-70">{groupCounts[id]}</span>
                  </button>
                );
              }
            )}
          </div>

          {/* 分组网格列表 */}
          <div className="mt-2.5 max-h-[260px] space-y-3 overflow-y-auto pr-0.5">
            {filtered.length === 0 ? (
              <div className="py-6 text-center text-[12px] text-muted-foreground">
                没有匹配「{filterText}」的空间
              </div>
            ) : (
              sections.map((section) => (
                <div key={section.title}>
                  <div className="mb-1.5 flex items-center justify-between text-[10.5px] text-muted-foreground">
                    <span className="font-medium">{section.title}</span>
                    <span>活跃度 · 笔记 · 最近</span>
                  </div>
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                    {section.items.map((sp) => {
                      const active = sp.spaceId === activeSpace.spaceId;
                      const sub = duplicateSubs.get(sp.spaceId);
                      const actPct =
                        sp.spaceId === 'global'
                          ? 100
                          : Math.max(8, Math.round(((sp.activityScore ?? 0) / maxActivity) * 100));
                      return (
                        <button
                          key={sp.spaceId}
                          type="button"
                          data-enso="memory-space-option"
                          onClick={() => handlePick(sp)}
                          className={cn(
                            'flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ring-1 ring-inset',
                            active
                              ? 'bg-teal-500/10 text-foreground ring-teal-500/40'
                              : 'bg-background/90 text-foreground ring-border/70 hover:bg-muted/60'
                          )}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-[12px] font-medium">{sp.label}</span>
                              {sub && (
                                <span className="shrink-0 rounded bg-muted px-1 font-mono text-[9.5px] text-muted-foreground">
                                  {sub}
                                </span>
                              )}
                            </div>
                            <div className="mt-1 h-1 w-16 overflow-hidden rounded-full bg-muted">
                              <div
                                className="h-full rounded-full bg-teal-600/80 dark:bg-teal-400/80"
                                style={{ width: `${actPct}%` }}
                              />
                            </div>
                          </div>
                          <div className="shrink-0 text-right font-mono text-[10.5px] leading-tight text-muted-foreground">
                            <div className="inline-flex items-center justify-end gap-1 text-foreground">
                              <span>{sp.docCount} 篇</span>
                              {(sp.totalUsage ?? 0) > 0 && (
                                <span className="inline-flex items-center gap-0.5 text-amber-700 dark:text-amber-300">
                                  <Flame className="h-2.5 w-2.5" />
                                  {sp.totalUsage}
                                </span>
                              )}
                            </div>
                            <div>{formatRelativeAge(sp.lastActiveAt)}</div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
