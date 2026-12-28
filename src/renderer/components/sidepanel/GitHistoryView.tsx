import { sortGitGraphReferences } from '@shared/gitRefs';
import type {
  GitGraphHistoryEntry,
  GitGraphRefs,
  GitHistoryEntry,
  GitRequest,
} from '@shared/types/git';
import { ChevronDown, Copy, FileDiff, GitCommit, Loader2 } from 'lucide-react';
import {
  type ReactElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuItem,
  ContextMenuPopup,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { addToast } from '@/components/ui/toast';
import { Tooltip, TooltipPopup, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { GitDiffPreview } from './GitDiffPreview';
import { GitFileList, GitFileViewToggle } from './GitFileList';
import { GitFileRow } from './GitFileRow';
import {
  GitHistoryGraphStrip,
  GitHistoryGraphTail,
  GitHistoryGraphThrough,
} from './GitHistoryGraphLanes';
import { GitHistoryRefBadges } from './GitHistoryRefBadges';
import { GitPanelLayout } from './GitPanelLayout';
import {
  buildGitGraph,
  EMPTY_GIT_GRAPH_REFS,
  type GitGraphRow,
  hasHeadRef,
} from './gitHistoryGraph';
import {
  GIT_REF_ICONS,
  GIT_REF_TOOLTIP_COLOR_CLASSES,
  getGitHistoryRefColor,
  gitHistoryRefToReference,
} from './gitHistoryRefDisplay';
import { useCommitData } from './useCommitData';
import { virtualSlots, virtualWindow } from './virtualWindow';

/** 还没量到的行按这个高度估：列表收起行约 43，图表收起行 26.25（h-7 24.5 + pb-0.5 1.75） */
const ROW_HEIGHT_ESTIMATES = { list: 43, graph: 26.25 } as const;
/** 可视窗口上下各多渲染几行：快速滚动时新行已经在 DOM 里，不会闪出空白 */
const ROW_OVERSCAN = 6;

type Viewport = { scrollTop: number; height: number };

/** 提交行右键菜单：只做复制完整 SHA（Revert / Reset 不在产品范围内） */
function CommitContextMenu({
  commit,
  open,
  onOpenChange,
  onCopySha,
  children,
}: {
  commit: GitHistoryEntry;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCopySha: (hash: string) => void;
  children: ReactElement;
}) {
  const { t } = useI18n();
  return (
    <ContextMenu open={open} onOpenChange={onOpenChange}>
      <ContextMenuTrigger
        key="trigger"
        render={children as ReactElement<Record<string, unknown>>}
      />
      <ContextMenuPopup key="popup" className="min-w-40">
        <ContextMenuItem
          key={commit.hash}
          data-git-copy-sha={commit.hash}
          onClick={() => onCopySha(commit.hash)}
        >
          <Copy aria-hidden="true" className="size-3.5" />
          {t('Copy full SHA')}
        </ContextMenuItem>
      </ContextMenuPopup>
    </ContextMenu>
  );
}

/** 行高按「提交 + 视图 + 是否展开」记：各视图、展开/收起之间不会互相盖掉量到的高度 */
const heightKey = (hash: string, view: 'list' | 'graph', expanded: boolean) =>
  `${hash}:${view}:${expanded ? 'open' : 'closed'}`;

/** 图表行的悬停提示，格式对齐 EnsoAI 的提交图提示 */
export function GitHistoryTooltipContent({
  commit,
  references,
  graphRefs,
}: {
  commit: GitHistoryEntry;
  references?: GitGraphHistoryEntry['references'];
  graphRefs?: GitGraphRefs | null;
}) {
  const { t, locale } = useI18n();
  const commitReferences =
    references ??
    ('references' in commit ? (commit as GitGraphHistoryEntry).references : undefined);
  const refs = sortGitGraphReferences(
    commitReferences ?? commit.refs.map(gitHistoryRefToReference),
    graphRefs
  );
  return (
    <div className="space-y-1.5 whitespace-pre-wrap text-xs">
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">{t('Hash:')}</span>
        <span className="font-mono">{commit.hash.slice(0, 8)}</span>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">{t('Author:')}</span>
        <span>{commit.author}</span>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">{t('Date:')}</span>
        <span>{new Date(commit.date).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US')}</span>
      </div>
      <div className="mt-1 border-border/50 border-t pt-1.5">
        <span className="text-muted-foreground">{t('Message:')}</span>
        <p
          data-git-commit-message=""
          className="mt-0.5 max-h-60 overflow-y-auto whitespace-pre-wrap break-words"
        >
          {commit.fullMessage || commit.subject}
        </p>
      </div>
      {refs.length > 0 && (
        <div className="mt-1 border-border/50 border-t pt-1.5">
          <span className="text-muted-foreground">{t('References:')}</span>
          <div className="mt-1 flex flex-wrap gap-1">
            {refs.map((reference) => {
              const Icon = GIT_REF_ICONS[reference.kind];
              const color = getGitHistoryRefColor(reference, graphRefs);
              const colorClass =
                color === null
                  ? 'text-muted-foreground'
                  : (GIT_REF_TOOLTIP_COLOR_CLASSES[color] ?? 'text-muted-foreground');
              return (
                <span
                  key={reference.id}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-sm bg-muted/60 px-1 py-0.5',
                    colorClass
                  )}
                >
                  <Icon aria-hidden="true" className="h-3 w-3 shrink-0" />
                  <span>{reference.name}</span>
                </span>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export function GitHistoryView({
  request,
  head,
  tree,
  onToggleTree,
  selectedCommit,
  onSelectCommit,
  commitPath,
  onSelectCommitPath,
  onOpenCommitDiff,
  view,
  onViewChange,
}: {
  request: GitRequest;
  head: string | null;
  tree: boolean;
  onToggleTree: () => void;
  /** 当前选中的提交（与 Changes 的 commit 模式共用这一份状态） */
  selectedCommit: GitHistoryEntry | null;
  onSelectCommit: (commit: GitHistoryEntry | null) => void;
  /** 选中提交里正在看的文件 */
  commitPath: string | null;
  onSelectCommitPath: (path: string | null) => void;
  /** 在 Changes 面板打开这个提交的 diff */
  onOpenCommitDiff: (commit: GitHistoryEntry) => void;
  /** History 列表/图表标签，由 Changes 面板持有，切走再回来保持不变 */
  view: 'list' | 'graph';
  onViewChange: (view: 'list' | 'graph') => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const [rowWidth, setRowWidth] = useState(0);
  const [commits, setCommits] = useState<GitHistoryEntry[]>([]);
  const [skip, setSkip] = useState(0);
  const [retry, setRetry] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [graphEntries, setGraphEntries] = useState<GitGraphHistoryEntry[]>([]);
  const [graphRefs, setGraphRefs] = useState<GitGraphRefs>(EMPTY_GIT_GRAPH_REFS);
  const [graphMergeBase, setGraphMergeBase] = useState<string | null>(null);
  const [graphSkip, setGraphSkip] = useState(0);
  const [graphHasMore, setGraphHasMore] = useState(false);
  const [graphLoading, setGraphLoading] = useState(false);
  const [graphLoaded, setGraphLoaded] = useState(false);
  const [graphError, setGraphError] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ hash: string; view: 'list' | 'graph' } | null>(null);
  const graphLoadedRef = useRef(false);
  const graphLoadedKeyRef = useRef('');
  const graphLoadedCountRef = useRef(0);
  const graphHasMoreRef = useRef(false);
  const { files, filesLoading, filesError, diff, diffLoading } = useCommitData(
    request,
    selectedCommit?.hash ?? null,
    commitPath
  );
  // 图表使用独立的 graph 查询：远端/基准分支的提交只进图表，不污染列表。
  // 分页追加后整段重算，已加载行的泳道不会跳变。
  const graph = useMemo(
    () => buildGitGraph(graphEntries, { refs: graphRefs, mergeBase: graphMergeBase }),
    [graphEntries, graphRefs, graphMergeBase]
  );
  const graphCommitByHash = useMemo(
    () => new Map(graphEntries.map((entry) => [entry.hash, entry])),
    [graphEntries]
  );
  /** 所有行共用一份最大列数，泳道列宽才不会每行抖动 */
  const maxColumns = useMemo(
    () => graph.reduce((max, row) => Math.max(max, row.columns), 0),
    [graph]
  );
  const estimate = ROW_HEIGHT_ESTIMATES[view];

  // 虚拟滚动：只渲染可视窗口，行高靠量。列表和图表共用同一套计算，
  // 切标签不动滚动位置；两边的估算行高不同（列表 43 / 图表 30），行高按视图分开记。
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
  const rowObserver = useRef<ResizeObserver | null>(null);
  const [rowHeights, setRowHeights] = useState<ReadonlyMap<string, number>>(new Map());
  const [viewport, setViewport] = useState<Viewport>({ scrollTop: 0, height: 0 });
  // 拿着焦点的行即使滚出窗口也要留在 DOM 里，否则焦点会随节点卸载掉到 body
  const [focusedHash, setFocusedHash] = useState<string | null>(null);

  // 展开某一行后它变高，量到的新高度写回来，它后面的行位置跟着重算
  const measureRow = useCallback((node: HTMLDivElement | null) => {
    if (!node || typeof ResizeObserver === 'undefined') return;
    rowObserver.current ??= new ResizeObserver((entries) => {
      setRowHeights((previous) => {
        let next: Map<string, number> | null = null;
        for (const entry of entries) {
          const hash = (entry.target as HTMLElement).dataset.heightKey;
          const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
          if (!hash || !(height > 0)) continue;
          // 差不到半像素就不改，免得量出来的小数让整段高度反复重算
          if (Math.abs((previous.get(hash) ?? 0) - height) < 0.5) continue;
          next ??= new Map(previous);
          next.set(hash, height);
        }
        return next ?? previous;
      });
    });
    rowObserver.current.observe(node);
    return () => rowObserver.current?.unobserve(node);
  }, []);

  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const sync = () => {
      setMenu(null);
      setViewport((previous) => {
        // 面板收起 / 切走时量到 0，别把已知高度清掉，否则整段历史又会全铺进 DOM
        const height = node.clientHeight > 0 ? node.clientHeight : previous.height;
        return previous.height === height && previous.scrollTop === node.scrollTop
          ? previous
          : { height, scrollTop: node.scrollTop };
      });
    };
    sync();
    node.addEventListener('scroll', sync, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(sync);
      observer.observe(node);
    }
    const syncWidth = () => {
      const width = node.clientWidth;
      setRowWidth((previous) => (previous === width ? previous : width));
    };
    syncWidth();
    node.addEventListener('scroll', syncWidth, { passive: true });
    return () => {
      node.removeEventListener('scroll', sync);
      node.removeEventListener('scroll', syncWidth);
      observer?.disconnect();
    };
  }, []);

  useEffect(() => () => rowObserver.current?.disconnect(), []);

  const copySha = useCallback(
    async (hash: string) => {
      try {
        await navigator.clipboard.writeText(hash);
        addToast({ type: 'success', title: t('SHA copied') });
      } catch {
        addToast({ type: 'error', title: t('Copy failed') });
      }
    },
    [t]
  );

  const displayCount = view === 'graph' ? graph.length : commits.length;
  const heights = useMemo(() => {
    if (view === 'graph') {
      return graph.map((row) => {
        const expanded =
          row.kind !== 'incoming' && row.kind !== 'outgoing' && selectedCommit?.hash === row.hash;
        return rowHeights.get(heightKey(row.hash, 'graph', expanded));
      });
    }
    return commits.map((commit) =>
      rowHeights.get(heightKey(commit.hash, 'list', selectedCommit?.hash === commit.hash))
    );
  }, [view, graph, commits, rowHeights, selectedCommit]);
  const focusedIndex = focusedHash
    ? view === 'graph'
      ? graph.findIndex((row) => row.hash === focusedHash)
      : commits.findIndex((commit) => commit.hash === focusedHash)
    : -1;
  const selectedHash = selectedCommit?.hash ?? null;
  const selectedIndex = selectedHash
    ? view === 'graph'
      ? graph.findIndex((row) => row.hash === selectedHash)
      : commits.findIndex((commit) => commit.hash === selectedHash)
    : -1;
  // 只在这次挂载时恢复一次初始选中的提交（从 Changes 切回 History）；
  // 之后用户在本面板里点别的行不抢滚动位置
  const restoreHashRef = useRef(selectedHash);
  const restoredRef = useRef(false);
  const visible = virtualWindow({
    count: displayCount,
    heights,
    estimate,
    scrollTop: viewport.scrollTop,
    viewport: viewport.height,
    overscan: ROW_OVERSCAN,
    keep: focusedIndex === -1 ? undefined : focusedIndex,
  });

  useEffect(() => {
    void retry;
    let alive = true;
    setLoading(true);
    setError(null);
    void window.electronAPI.git
      .history({ ...request, head: head ?? undefined, skip, limit: 20 })
      .then((result) => {
        if (!alive) return;
        if (result.ok) {
          setCommits((prev) => (skip === 0 ? result.commits : [...prev, ...result.commits]));
          setHasMore(result.hasMore);
        } else setError(result.error);
      })
      .catch(() => {
        if (alive) setError('Could not load Git history.');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [request, head, skip, retry]);

  useEffect(() => {
    if (view !== 'graph') return;
    // 已加载到该偏移（例如切回图表标签）或已经确认没有更多时，不重复请求造成重复行。
    const requestKey = `${request.conversationId}:${request.projectId}`;
    if (
      graphLoadedRef.current &&
      graphLoadedKeyRef.current === requestKey &&
      (graphSkip < graphLoadedCountRef.current ||
        (graphSkip === graphLoadedCountRef.current && !graphHasMoreRef.current))
    ) {
      return;
    }
    void retry;
    let alive = true;
    setGraphLoading(true);
    setGraphError(null);
    void window.electronAPI.git
      .graphHistory({ ...request, skip: graphSkip, limit: 20 })
      .then((result) => {
        if (!alive) return;
        if (result.ok) {
          graphLoadedRef.current = true;
          graphLoadedKeyRef.current = requestKey;
          graphLoadedCountRef.current =
            graphSkip === 0
              ? result.entries.length
              : graphLoadedCountRef.current + result.entries.length;
          graphHasMoreRef.current = result.hasMore;
          setGraphEntries((prev) =>
            graphSkip === 0 ? result.entries : [...prev, ...result.entries]
          );
          setGraphRefs(result.refs);
          setGraphMergeBase(result.mergeBase);
          setGraphHasMore(result.hasMore);
          setGraphLoaded(true);
        } else setGraphError(result.error);
      })
      .catch(() => {
        if (alive) setGraphError('Could not load Git history.');
      })
      .finally(() => {
        if (alive) setGraphLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [request, view, graphSkip, retry]);

  const activeLoading = view === 'graph' ? graphLoading || (!graphLoaded && !graphError) : loading;
  const activeError = view === 'graph' ? graphError : error;
  const activeHasMore = view === 'graph' ? graphHasMore : hasMore;
  const activeInitialLoading = activeLoading && displayCount === 0 && !activeError;
  const loadMore = useCallback(() => {
    if (!activeHasMore || activeLoading || activeError) return;
    if (view === 'graph') setGraphSkip(graphEntries.length);
    else setSkip(commits.length);
  }, [activeHasMore, activeLoading, activeError, view, graphEntries.length, commits.length]);

  // 滚动接近底部时自动加载下一页；按钮仍保留作兜底入口。
  // 只在可加载时观察 sentinel，加载中/卸载时断开，避免重复触发和泄漏。
  useEffect(() => {
    const sentinel = loadMoreSentinelRef.current;
    const root = scrollRef.current;
    if (!sentinel || !root || typeof IntersectionObserver !== 'function') return;
    if (!activeHasMore || activeLoading || activeError) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadMore();
      },
      { root, rootMargin: '80px' }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [activeHasMore, activeLoading, activeError, loadMore]);

  // 选中提交还在后面的分页里（比如从 Changes 回到 History 且选中行不在第一页）：
  // 继续按已有的分页请求往后翻，直到它出现或没有更多为止
  useEffect(() => {
    if (!selectedHash || selectedIndex !== -1 || activeLoading || activeError || !activeHasMore)
      return;
    // 图表会带出远端/基准分支独有的提交，列表历史里永远找不到它们；不要为这种选中项翻完整个列表
    if (view === 'list' && graphCommitByHash.has(selectedHash)) return;
    loadMore();
  }, [
    selectedHash,
    selectedIndex,
    activeLoading,
    activeError,
    activeHasMore,
    view,
    graphCommitByHash,
    loadMore,
  ]);

  // 回到 History 时选中行可能已经被虚拟窗口裁掉：把它滚回可视区
  useEffect(() => {
    if (!selectedHash || selectedHash !== restoreHashRef.current || restoredRef.current) return;
    if (selectedIndex === -1 || viewport.height <= 0) return;
    restoredRef.current = true;
    let top = 0;
    for (let index = 0; index < selectedIndex; index += 1) top += heights[index] ?? estimate;
    const height = heights[selectedIndex] ?? estimate;
    const bottom = viewport.scrollTop + viewport.height;
    if (top >= viewport.scrollTop && top + height <= bottom) return;
    const node = scrollRef.current;
    if (!node) return;
    const next = Math.max(0, top - Math.floor(viewport.height / 3));
    node.scrollTop = next;
    setViewport((previous) => ({ ...previous, scrollTop: next }));
  }, [selectedHash, selectedIndex, viewport, heights, estimate]);

  return (
    <GitPanelLayout
      title={t('History')}
      hasSelection={commitPath !== null}
      actions={<GitFileViewToggle tree={tree} onToggle={onToggleTree} />}
      navigation={
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div
            className="flex shrink-0 items-center gap-1 border-b px-2 py-1"
            role="tablist"
            aria-label={t('History views')}
          >
            <Button
              role="tab"
              aria-selected={view === 'list'}
              variant={view === 'list' ? 'secondary' : 'ghost'}
              size="xs"
              onClick={() => {
                setMenu(null);
                onViewChange('list');
              }}
            >
              {t('History list')}
            </Button>
            <Button
              role="tab"
              aria-selected={view === 'graph'}
              variant={view === 'graph' ? 'secondary' : 'ghost'}
              size="xs"
              onClick={() => {
                setMenu(null);
                onViewChange('graph');
              }}
            >
              {t('History graph')}
            </Button>
          </div>
          <div
            ref={scrollRef}
            className="relative min-h-0 flex-1 overflow-y-auto px-1 pb-1"
            onFocus={(event) => {
              const row = (event.target as HTMLElement).closest<HTMLElement>('[data-commit-hash]');
              setFocusedHash(row?.dataset.commitHash ?? null);
            }}
            onBlur={(event) => {
              const next = event.relatedTarget as Node | null;
              if (!next || !event.currentTarget.contains(next)) setFocusedHash(null);
            }}
          >
            {/* 滚出窗口的行换成等高占位，滚动条长度和位置跟全量渲染时一致 */}
            {virtualSlots(visible).map((slot) => {
              if (slot.kind === 'gap')
                return <div key={slot.key} aria-hidden="true" style={{ height: slot.height }} />;
              const index = slot.index;
              let commit: GitHistoryEntry | undefined;
              let row: GitGraphRow | null = null;
              if (view === 'graph') {
                const graphRow = graph[index];
                if (!graphRow) return null;
                if (graphRow.kind === 'incoming' || graphRow.kind === 'outgoing') {
                  const label =
                    graphRow.kind === 'incoming' ? t('Incoming Changes') : t('Outgoing Changes');
                  return (
                    <div
                      key={graphRow.hash}
                      ref={measureRow}
                      data-height-key={heightKey(graphRow.hash, 'graph', false)}
                      data-git-graph-virtual={graphRow.kind}
                      className="relative pb-0.5"
                    >
                      <GitHistoryGraphThrough row={graphRow} />
                      <div className="flex h-7 min-w-0 items-center gap-1.5 px-2 text-xs text-muted-foreground">
                        <GitHistoryGraphStrip
                          row={graphRow}
                          maxColumns={maxColumns}
                          isSelected={false}
                        />
                        <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
                          <span className="shrink-0">{label}</span>
                          {graphRow.referenceName && (
                            <span className="min-w-0 truncate">{graphRow.referenceName}</span>
                          )}
                        </span>
                      </div>
                    </div>
                  );
                }
                row = graphRow;
                commit = graphCommitByHash.get(graphRow.hash);
              } else {
                commit = commits[index];
              }
              if (!commit) return null;
              const expanded = selectedCommit?.hash === commit.hash;
              const toggle = () => onSelectCommit(expanded ? null : commit);
              const graphButtonProps = {
                type: 'button' as const,
                'aria-expanded': expanded,
                'aria-controls': expanded ? `${id}-${commit.hash}` : undefined,
                className: cn(
                  'group flex h-7 min-w-0 flex-1 items-center gap-1.5 px-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring',
                  expanded ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/50'
                ),
                onClick: toggle,
              };
              const graphStrip = row ? (
                <GitHistoryGraphStrip
                  row={row}
                  maxColumns={maxColumns}
                  isHead={row.kind === 'HEAD' || hasHeadRef(commit.refs)}
                  isSelected={expanded}
                />
              ) : null;
              const graphRowContent = (
                <>
                  {graphStrip}
                  <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-xs">
                    <GitHistoryRefBadges
                      refs={commit.refs}
                      references={
                        row && 'references' in commit
                          ? (commit as GitGraphHistoryEntry).references
                          : undefined
                      }
                      graphRefs={row ? graphRefs : undefined}
                      rowWidth={rowWidth}
                    />
                    <span className="min-w-0 flex-1 truncate">{commit.subject}</span>
                  </span>
                </>
              );
              const filesContent = filesLoading ? (
                <p className="px-2 py-3 text-xs text-muted-foreground">{t('Loading...')}</p>
              ) : filesError ? (
                <p role="alert" className="px-2 py-3 text-xs text-destructive">
                  {t(filesError)}
                </p>
              ) : files.length === 0 ? (
                <p className="px-2 py-3 text-xs text-muted-foreground">
                  {t('No file changes in this commit.')}
                </p>
              ) : (
                <GitFileList key={commit.hash} files={files} tree={tree}>
                  {(file) => (
                    <GitFileRow
                      file={file}
                      showDirectory={!tree}
                      selected={commitPath === file.path}
                      onSelect={() => {
                        if (commitPath === file.path) return;
                        onSelectCommitPath(file.path);
                      }}
                    />
                  )}
                </GitFileList>
              );
              return (
                <div
                  key={commit.hash}
                  ref={measureRow}
                  data-commit-hash={commit.hash}
                  data-height-key={heightKey(commit.hash, view, expanded)}
                  className={row ? 'relative pb-0.5' : undefined}
                >
                  {/* 穿行整行的线要盖住下面展开的改动文件，所以挂在行容器上 */}
                  {row && <GitHistoryGraphThrough row={row} />}
                  <div className="flex min-w-0 items-stretch">
                    {row ? (
                      <Tooltip>
                        <CommitContextMenu
                          key="menu"
                          commit={commit}
                          open={menu?.hash === commit.hash && menu.view === view}
                          onOpenChange={(open) =>
                            setMenu(open ? { hash: commit.hash, view } : null)
                          }
                          onCopySha={copySha}
                        >
                          <TooltipTrigger key={commit.hash} {...graphButtonProps}>
                            {graphRowContent}
                          </TooltipTrigger>
                        </CommitContextMenu>
                        <TooltipPopup
                          key="tooltip"
                          className="max-w-md"
                          side="right"
                          align="start"
                          sideOffset={4}
                        >
                          <GitHistoryTooltipContent commit={commit} graphRefs={graphRefs} />
                        </TooltipPopup>
                      </Tooltip>
                    ) : (
                      <Tooltip>
                        <CommitContextMenu
                          key="menu"
                          commit={commit}
                          open={menu?.hash === commit.hash && menu.view === view}
                          onOpenChange={(open) =>
                            setMenu(open ? { hash: commit.hash, view } : null)
                          }
                          onCopySha={copySha}
                        >
                          <TooltipTrigger
                            key={commit.hash}
                            type="button"
                            aria-expanded={expanded}
                            aria-controls={expanded ? `${id}-${commit.hash}` : undefined}
                            className={cn(
                              'flex min-w-0 items-start gap-1.5 rounded-md px-2 py-1.5 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring',
                              'flex-1',
                              expanded && 'bg-brand/10 dark:bg-brand/15'
                            )}
                            onClick={toggle}
                          >
                            <ChevronDown
                              key="chevron"
                              aria-hidden="true"
                              className={cn(
                                'mt-0.5 size-3.5 shrink-0 text-muted-foreground',
                                !expanded && '-rotate-90'
                              )}
                            />
                            <span key="content" className="flex min-w-0 flex-1 flex-col gap-0.5">
                              <span className="flex min-w-0 items-center gap-1.5 text-xs">
                                <GitHistoryRefBadges refs={commit.refs} rowWidth={rowWidth} />
                                <span className="min-w-0 flex-1 truncate">{commit.subject}</span>
                              </span>
                              <span className="flex min-w-0 gap-2 text-[11px] text-muted-foreground">
                                <span className="shrink-0 font-mono">
                                  {commit.hash.slice(0, 7)}
                                </span>
                                <span className="min-w-0 flex-1 truncate">{commit.author}</span>
                                <time className="shrink-0" dateTime={commit.date}>
                                  {new Date(commit.date).toLocaleDateString()}
                                </time>
                              </span>
                            </span>
                          </TooltipTrigger>
                        </CommitContextMenu>
                        <TooltipPopup
                          key="tooltip"
                          className="max-w-md"
                          side="right"
                          align="start"
                          sideOffset={4}
                        >
                          <GitHistoryTooltipContent commit={commit} />
                        </TooltipPopup>
                      </Tooltip>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="mr-1 self-center text-muted-foreground"
                      aria-label={t('View diff in Changes')}
                      title={t('View diff in Changes')}
                      data-git-open-diff={commit.hash}
                      onClick={() => onOpenCommitDiff(commit)}
                    >
                      <FileDiff aria-hidden="true" className="size-3.5" />
                    </Button>
                  </div>
                  {expanded &&
                    (row ? (
                      <div className="relative px-3 pb-2">
                        <GitHistoryGraphTail row={row} />
                        <div
                          id={`${id}-${commit.hash}`}
                          className="mt-1 space-y-0.5 rounded-sm bg-muted/30 p-1"
                        >
                          {filesContent}
                        </div>
                      </div>
                    ) : (
                      <div className="relative py-1">
                        <div id={`${id}-${commit.hash}`} className="ml-3 border-l pl-1">
                          {filesContent}
                        </div>
                      </div>
                    ))}
                </div>
              );
            })}
            {activeInitialLoading && (
              <div
                className="flex h-full items-center justify-center"
                data-git-history-loading="initial"
              >
                <Loader2
                  className="h-5 w-5 animate-spin text-muted-foreground"
                  aria-label={t('Loading...')}
                />
              </div>
            )}
            {activeError && (
              <p role="alert" className="px-2 py-3 text-xs text-destructive">
                {t(activeError)}
              </p>
            )}
            {!activeInitialLoading && !activeLoading && !activeError && displayCount === 0 && (
              <div
                className="flex h-full min-h-[120px] flex-col items-center justify-center text-muted-foreground"
                data-git-history-empty
              >
                <GitCommit aria-hidden="true" className="mb-2 h-10 w-10 opacity-50" />
                <p className="text-sm">{t('No commits yet.')}</p>
              </div>
            )}
            {!activeInitialLoading && !activeError && (activeHasMore || activeLoading) && (
              <div
                ref={loadMoreSentinelRef}
                className="flex flex-col items-center justify-center gap-1 py-2"
                data-git-history-sentinel
              >
                {activeLoading ? (
                  <Loader2
                    className="h-5 w-5 animate-spin text-muted-foreground"
                    aria-label={t('Loading...')}
                  />
                ) : activeHasMore ? (
                  <Button variant="ghost" size="xs" className="w-full" onClick={loadMore}>
                    {t('Load more commits')}
                  </Button>
                ) : null}
              </div>
            )}
            {activeError && (
              <Button
                variant="ghost"
                size="xs"
                className="w-full"
                onClick={() => setRetry((value) => value + 1)}
              >
                {t('Retry')}
              </Button>
            )}
          </div>
        </div>
      }
    >
      {selectedCommit && commitPath && (
        <div
          className="shrink-0 truncate border-b px-3 py-1 text-[11px] text-muted-foreground"
          title={`${selectedCommit.subject} · ${commitPath}`}
        >
          {selectedCommit.hash.slice(0, 7)} · {commitPath}
        </div>
      )}
      <GitDiffPreview result={diff} loading={diffLoading} />
    </GitPanelLayout>
  );
}
