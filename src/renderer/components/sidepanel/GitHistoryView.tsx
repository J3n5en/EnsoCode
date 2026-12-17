import type { GitHistoryEntry, GitRequest } from '@shared/types/git';
import { ChevronDown, FileDiff, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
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
import { buildGitGraph, hasHeadRef } from './gitHistoryGraph';
import { useCommitData } from './useCommitData';
import { virtualSlots, virtualWindow } from './virtualWindow';

/** 还没量到的行按这个高度估：列表收起行约 43，图表收起行 26.25（h-7 24.5 + pb-0.5 1.75） */
const ROW_HEIGHT_ESTIMATES = { list: 43, graph: 26.25 } as const;
/** 可视窗口上下各多渲染几行：快速滚动时新行已经在 DOM 里，不会闪出空白 */
const ROW_OVERSCAN = 6;

type Viewport = { scrollTop: number; height: number };

/** 行高按「提交 + 视图 + 是否展开」记：各视图、展开/收起之间不会互相盖掉量到的高度 */
const heightKey = (hash: string, view: 'list' | 'graph', expanded: boolean) =>
  `${hash}:${view}:${expanded ? 'open' : 'closed'}`;

/** 图表行的悬停提示，格式对齐 EnsoAI 的提交图提示 */
export function GitHistoryTooltipContent({ commit }: { commit: GitHistoryEntry }) {
  const { t } = useI18n();
  return (
    <div className="space-y-1.5 whitespace-pre-wrap text-xs">
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">Hash:</span>
        <span className="font-mono">{commit.hash.slice(0, 8)}</span>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">Author:</span>
        <span>{commit.author}</span>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">Date:</span>
        <span>{new Date(commit.date).toLocaleString()}</span>
      </div>
      <div className="mt-1 border-border/50 border-t pt-1.5">
        <span className="text-muted-foreground">{t('Message')}:</span>
        <p className="mt-0.5 break-words">{commit.subject}</p>
      </div>
      {commit.refs.length > 0 && (
        <div className="mt-1 border-border/50 border-t pt-1.5">
          <span className="text-muted-foreground">References:</span>
          <div className="mt-1 flex flex-wrap gap-1">
            {commit.refs.map((ref) => (
              <span
                key={`${ref.kind}:${ref.name}`}
                className="inline-flex items-center gap-1 rounded-sm bg-muted/60 px-1 py-0.5"
              >
                <span>{ref.name}</span>
              </span>
            ))}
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
  const { files, filesLoading, filesError, diff, diffLoading } = useCommitData(
    request,
    selectedCommit?.hash ?? null,
    commitPath
  );
  // 分页追加到 commits 后整段重算：算法只看向前的历史，所以每页已有行的泳道不会变
  const graph = useMemo(() => buildGitGraph(commits), [commits]);
  /** 所有行共用一份最大列数，泳道列宽才不会每行抖动 */
  const maxColumns = useMemo(
    () => graph.reduce((max, row) => Math.max(max, row.columns), 0),
    [graph]
  );
  const estimate = ROW_HEIGHT_ESTIMATES[view];

  // 虚拟滚动：只渲染可视窗口，行高靠量。列表和图表共用同一套计算，
  // 切标签不动滚动位置；两边的估算行高不同（列表 43 / 图表 30），行高按视图分开记。
  const scrollRef = useRef<HTMLDivElement | null>(null);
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
    const sync = () =>
      setViewport((previous) => {
        // 面板收起 / 切走时量到 0，别把已知高度清掉，否则整段历史又会全铺进 DOM
        const height = node.clientHeight > 0 ? node.clientHeight : previous.height;
        return previous.height === height && previous.scrollTop === node.scrollTop
          ? previous
          : { height, scrollTop: node.scrollTop };
      });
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

  const heights = useMemo(
    () =>
      commits.map((commit) =>
        rowHeights.get(heightKey(commit.hash, view, selectedCommit?.hash === commit.hash))
      ),
    [commits, rowHeights, selectedCommit, view]
  );
  const focusedIndex = focusedHash
    ? commits.findIndex((commit) => commit.hash === focusedHash)
    : -1;
  const selectedHash = selectedCommit?.hash ?? null;
  const selectedIndex = selectedHash
    ? commits.findIndex((commit) => commit.hash === selectedHash)
    : -1;
  // 只在这次挂载时恢复一次初始选中的提交（从 Changes 切回 History）；
  // 之后用户在本面板里点别的行不抢滚动位置
  const restoreHashRef = useRef(selectedHash);
  const restoredRef = useRef(false);
  const visible = virtualWindow({
    count: commits.length,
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

  // 选中提交还在后面的分页里（比如从 Changes 回到 History 且选中行不在第一页）：
  // 继续按已有的分页请求往后翻，直到它出现或没有更多为止
  useEffect(() => {
    if (!selectedHash || selectedIndex !== -1 || loading || error || !hasMore) return;
    setSkip(commits.length);
  }, [selectedHash, selectedIndex, loading, error, hasMore, commits.length]);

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
              onClick={() => onViewChange('list')}
            >
              {t('History list')}
            </Button>
            <Button
              role="tab"
              aria-selected={view === 'graph'}
              variant={view === 'graph' ? 'secondary' : 'ghost'}
              size="xs"
              onClick={() => onViewChange('graph')}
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
              const commit = commits[index];
              const expanded = selectedCommit?.hash === commit.hash;
              const row = view === 'graph' ? graph[index] : null;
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
                  isHead={hasHeadRef(commit.refs)}
                  isSelected={expanded}
                />
              ) : null;
              const graphRowContent = (
                <>
                  {graphStrip}
                  <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-xs">
                    <GitHistoryRefBadges refs={commit.refs} rowWidth={rowWidth} />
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
                        <TooltipTrigger {...graphButtonProps}>{graphRowContent}</TooltipTrigger>
                        <TooltipPopup
                          className="max-w-md"
                          side="right"
                          align="start"
                          sideOffset={4}
                        >
                          <GitHistoryTooltipContent commit={commit} />
                        </TooltipPopup>
                      </Tooltip>
                    ) : (
                      <button
                        type="button"
                        aria-expanded={expanded}
                        aria-controls={expanded ? `${id}-${commit.hash}` : undefined}
                        className={cn(
                          'flex min-w-0 items-start gap-1.5 rounded-md px-2 py-1.5 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring',
                          'flex-1',
                          expanded && 'bg-brand/10 dark:bg-brand/15'
                        )}
                        title={`${commit.subject}\n${commit.hash}\n${commit.author} · ${commit.date}`}
                        onClick={toggle}
                      >
                        <ChevronDown
                          aria-hidden="true"
                          className={cn(
                            'mt-0.5 size-3.5 shrink-0 text-muted-foreground',
                            !expanded && '-rotate-90'
                          )}
                        />
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex min-w-0 items-center gap-1.5 text-xs">
                            <GitHistoryRefBadges refs={commit.refs} rowWidth={rowWidth} />
                            <span className="min-w-0 flex-1 truncate">{commit.subject}</span>
                          </span>
                          <span className="flex min-w-0 gap-2 text-[11px] text-muted-foreground">
                            <span className="shrink-0 font-mono">{commit.hash.slice(0, 7)}</span>
                            <span className="min-w-0 flex-1 truncate">{commit.author}</span>
                            <time className="shrink-0" dateTime={commit.date}>
                              {new Date(commit.date).toLocaleDateString()}
                            </time>
                          </span>
                        </span>
                      </button>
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
            {loading && (
              <div className="flex justify-center p-3">
                <Loader2 className="size-4 animate-spin" aria-label={t('Loading...')} />
              </div>
            )}
            {error && (
              <p role="alert" className="px-2 py-3 text-xs text-destructive">
                {t(error)}
              </p>
            )}
            {!loading && !error && commits.length === 0 && (
              <p className="m-1 rounded-md border border-dashed px-2 py-5 text-center text-xs text-muted-foreground">
                {t('No commits yet.')}
              </p>
            )}
            {hasMore && !loading && !error && (
              <Button
                variant="ghost"
                size="xs"
                className="w-full"
                onClick={() => setSkip(commits.length)}
              >
                {t('Load more commits')}
              </Button>
            )}
            {error && (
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
