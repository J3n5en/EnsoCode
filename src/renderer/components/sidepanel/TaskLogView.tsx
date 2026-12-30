import { TASK_LOG_DEFAULT_CHUNK_BYTES, type TaskLogSearchMatch, taskLogUri } from '@shared/taskLog';
import {
  ArrowDownToLine,
  ArrowUpToLine,
  CaseSensitive,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  LoaderCircle,
  RefreshCw,
  Regex,
  Search,
  Square,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { stopBackgroundTask, TaskStatusBadge, useNow } from '@/components/chat/backgroundTaskUi';
import { useI18n } from '@/i18n';
import { formatBytes } from '@/lib/toolCards/render';
import { cn } from '@/lib/utils';
import { useSessionsStore } from '@/stores/sessions';
import {
  appendTaskLogPage,
  buildTaskLogLines,
  EMPTY_TASK_LOG_WINDOW,
  prependTaskLogPage,
  replaceTaskLogWindow,
  TASK_LOG_LINE_FOLD_CHARS,
  type TaskLogDisplayLine,
  TaskLogFetchGate,
  type TaskLogWindowState,
} from './taskLogWindow';

const INITIAL_FIRST_ITEM_INDEX = 10_000_000;

interface TaskLogViewProps {
  conversationId: string;
  taskId: string;
}

export function TaskLogView({ conversationId, taskId }: TaskLogViewProps) {
  const { t } = useI18n();
  const task = useSessionsStore((state) =>
    state.conversations[conversationId]?.backgroundTasks?.find((item) => item.taskId === taskId)
  );
  const running = task?.status === 'running';
  const now = useNow(1000);
  const outputBytes = task?.outputBytes ?? 0;

  const [win, setWin] = useState<TaskLogWindowState>(EMPTY_TASK_LOG_WINDOW);
  const [firstItemIndex, setFirstItemIndex] = useState(INITIAL_FIRST_ITEM_INDEX);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState<'before' | 'after' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const [copied, setCopied] = useState(false);
  const [expandedLongLines, setExpandedLongLines] = useState<ReadonlySet<string>>(() => new Set());

  // 搜索状态
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [useRegex, setUseRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [matches, setMatches] = useState<TaskLogSearchMatch[]>([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [activeMatchIdx, setActiveMatchIdx] = useState(-1);
  const [highlightTarget, setHighlightTarget] = useState<{
    byteOffset: number;
    lineNumber: number;
  } | null>(null);

  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const winRef = useRef(win);
  winRef.current = win;
  const followRef = useRef(follow);
  followRef.current = follow;
  const gateRef = useRef(new TaskLogFetchGate());
  const prevStatusRef = useRef(task?.status);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const lines = useMemo(() => buildTaskLogLines(win), [win]);
  const lineCountRef = useRef(lines.length);
  lineCountRef.current = lines.length;

  const loadTail = useCallback(async () => {
    setLoading(true);
    setError(null);
    setHighlightTarget(null);
    try {
      const res = await window.electronAPI.agent.readTaskLog({
        taskId,
        mode: 'tail',
        maxBytes: TASK_LOG_DEFAULT_CHUNK_BYTES,
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setWin(EMPTY_TASK_LOG_WINDOW);
        setError(res.error);
        return;
      }
      const next = replaceTaskLogWindow(res);
      setWin(next);
      setFirstItemIndex(INITIAL_FIRST_ITEM_INDEX);
      setFollow(true);
      requestAnimationFrame(() => {
        const total = buildTaskLogLines(next).length;
        if (total > 0) virtuosoRef.current?.scrollToIndex({ index: total - 1, align: 'end' });
      });
    } catch {
      if (mountedRef.current) setError('unavailable');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [taskId]);

  const loadHead = useCallback(async () => {
    setLoading(true);
    setError(null);
    setHighlightTarget(null);
    setFollow(false);
    try {
      const res = await window.electronAPI.agent.readTaskLog({
        taskId,
        mode: 'forward',
        offset: 0,
        maxBytes: TASK_LOG_DEFAULT_CHUNK_BYTES,
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setWin(replaceTaskLogWindow(res));
      setFirstItemIndex(INITIAL_FIRST_ITEM_INDEX);
      requestAnimationFrame(() => {
        virtuosoRef.current?.scrollToIndex({ index: 0, align: 'start' });
      });
    } catch {
      if (mountedRef.current) setError('unavailable');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [taskId]);

  const loadBefore = useCallback(async () => {
    const current = winRef.current;
    if (!current.hasMoreBefore || current.windowStart <= 0) return;
    if (!gateRef.current.tryAcquire(false)) return;
    setLoadingMore('before');
    setFollow(false);
    try {
      const res = await window.electronAPI.agent.readTaskLog({
        taskId,
        mode: 'backward',
        offset: current.windowStart,
        maxBytes: TASK_LOG_DEFAULT_CHUNK_BYTES,
      });
      if (!mountedRef.current || !res.ok) return;
      const beforeLines = lineCountRef.current;
      const merged = prependTaskLogPage(winRef.current, res);
      const afterLines = buildTaskLogLines(merged).length;
      const added = Math.max(0, afterLines - beforeLines);
      setFirstItemIndex((prev) => prev - added);
      setWin(merged);
    } catch {
      // 读失败保持当前窗口，用户可再点「加载更早」
    } finally {
      // 往前翻时跟读已关闭，排队的跟读不补；回到底部会重新触发
      gateRef.current.release(false);
      if (mountedRef.current) setLoadingMore(null);
    }
  }, [taskId]);

  const loadAfter = useCallback(
    async (opts?: { silent?: boolean }): Promise<TaskLogWindowState | null> => {
      const current = winRef.current;
      if (current.capped && current.windowEnd >= current.fileSize) return current;
      const gate = gateRef.current;
      if (!gate.tryAcquire(opts?.silent === true)) return null;
      let succeeded = false;
      if (!opts?.silent) setLoadingMore('after');
      try {
        const res = await window.electronAPI.agent.readTaskLog({
          taskId,
          mode: 'forward',
          offset: current.windowEnd,
          maxBytes: TASK_LOG_DEFAULT_CHUNK_BYTES,
        });
        if (!mountedRef.current || !res.ok) return null;
        const prevWindowStart = winRef.current.windowStart;
        const prevLineCount = lineCountRef.current;
        const merged = appendTaskLogPage(winRef.current, res);
        if (merged.windowStart > prevWindowStart) {
          // 头部被滑动窗口裁剪：调整 firstItemIndex 保持滚动稳定
          const droppedApprox = Math.max(0, prevLineCount - (buildTaskLogLines(merged).length - 1));
          if (droppedApprox > 0) setFirstItemIndex((prev) => prev + droppedApprox);
        }
        setWin(merged);
        succeeded = true;
        return merged;
      } catch {
        // 静默跟读失败不抛（调用方都是 void），下一次输出增长会再触发
        return null;
      } finally {
        const again = gate.release(succeeded);
        if (mountedRef.current && !opts?.silent) setLoadingMore(null);
        if (mountedRef.current && again) void loadAfter({ silent: true });
      }
    },
    [taskId]
  );

  // 首次加载（切换 taskId 时重置）
  useEffect(() => {
    setMatches([]);
    setActiveMatchIdx(-1);
    setSearchError(null);
    setExpandedLongLines(new Set());
    void loadTail();
  }, [loadTail]);

  // 实时跟读：订阅已有 store 的 outputBytes 增长，零 fs.watch 泄漏
  useEffect(() => {
    if (!running || !follow) return;
    const current = winRef.current;
    if (current.hasMoreAfter || current.capped) return;
    if (outputBytes <= current.windowEnd) return;
    void loadAfter({ silent: true });
  }, [running, follow, outputBytes, loadAfter]);

  // 任务切到终态时补拉一次尾部，确保最后一行完整落盘可见
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = task?.status;
    if (prev !== 'running' || !task || task.status === 'running') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void loadAfter({ silent: true }).then((next) => {
      if (!mountedRef.current || !next || next.capped) return;
      if (task.outputBytes && next.fileSize < task.outputBytes) {
        timer = setTimeout(() => {
          if (mountedRef.current) void loadAfter({ silent: true });
        }, 150);
      }
    });
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [task, loadAfter]);

  const jumpToMatch = useCallback(
    async (match: TaskLogSearchMatch) => {
      setFollow(false);
      setLoading(true);
      setError(null);
      try {
        const res = await window.electronAPI.agent.readTaskLog({
          taskId,
          mode: 'forward',
          offset: match.byteOffset,
          maxBytes: TASK_LOG_DEFAULT_CHUNK_BYTES,
        });
        if (!mountedRef.current || !res.ok) return;
        setWin(replaceTaskLogWindow(res));
        setFirstItemIndex(INITIAL_FIRST_ITEM_INDEX);
        setHighlightTarget({ byteOffset: match.byteOffset, lineNumber: match.lineNumber });
        requestAnimationFrame(() => {
          virtuosoRef.current?.scrollToIndex({ index: 0, align: 'start' });
        });
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    },
    [taskId]
  );

  const runSearch = useCallback(async () => {
    const trimmed = query;
    if (!trimmed) {
      setMatches([]);
      setActiveMatchIdx(-1);
      setSearchError(null);
      setSearchTruncated(false);
      setHighlightTarget(null);
      return;
    }
    setSearching(true);
    setSearchError(null);
    try {
      const res = await window.electronAPI.agent.searchTaskLog({
        taskId,
        query: trimmed,
        regex: useRegex,
        ignoreCase: !caseSensitive,
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setMatches([]);
        setActiveMatchIdx(-1);
        setSearchTruncated(false);
        setSearchError(res.error === 'invalid-query' ? t('Invalid search pattern') : res.error);
        return;
      }
      setMatches(res.matches);
      setSearchTruncated(res.truncated);
      if (res.matches.length > 0) {
        setActiveMatchIdx(0);
        void jumpToMatch(res.matches[0]);
      } else {
        setActiveMatchIdx(-1);
        setHighlightTarget(null);
      }
    } finally {
      if (mountedRef.current) setSearching(false);
    }
  }, [taskId, query, useRegex, caseSensitive, jumpToMatch, t]);

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      if (matches.length === 0) return;
      const nextIdx = (activeMatchIdx + delta + matches.length) % matches.length;
      setActiveMatchIdx(nextIdx);
      void jumpToMatch(matches[nextIdx]);
    },
    [matches, activeMatchIdx, jumpToMatch]
  );

  const copyVisible = useCallback(() => {
    const text = lines.map((line) => line.text).join('\n');
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => {
        if (mountedRef.current) setCopied(false);
      }, 1500);
    });
  }, [lines]);

  const toggleLongLine = useCallback((key: string) => {
    setExpandedLongLines((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const showGutter = lines.length > 0 && lines[0].lineNumber !== null;

  return (
    <div
      data-enso="task-log-view"
      className="flex h-full min-h-0 flex-col bg-background text-foreground"
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
          event.preventDefault();
          setSearchOpen(true);
          requestAnimationFrame(() => searchInputRef.current?.focus());
        } else if (event.key === 'Escape' && searchOpen) {
          setSearchOpen(false);
          setHighlightTarget(null);
        }
      }}
    >
      {/* 顶栏：任务元信息 + 快捷操作 */}
      <div className="flex shrink-0 items-center gap-2 border-b border-border/70 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {task && <TaskStatusBadge task={task} now={now} />}
          <span
            className="min-w-0 truncate font-mono text-[11px] text-foreground/90"
            title={task ? `${task.command}\n${taskLogUri(taskId)}` : taskLogUri(taskId)}
          >
            {task?.command ?? taskId}
          </span>
          <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
            {formatBytes(win.fileSize)}
          </span>
          {task && task.status !== 'running' && task.exitCode !== undefined && (
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
              exit {task.exitCode}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {running && (
            <button
              type="button"
              title={t('Stop task')}
              onClick={() => stopBackgroundTask(conversationId, taskId)}
              className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] text-destructive hover:bg-destructive/10"
            >
              <Square className="h-3 w-3 fill-current" />
              {t('Stop')}
            </button>
          )}
          <button
            type="button"
            title={t('Search full log (Cmd/Ctrl+F)')}
            onClick={() => {
              setSearchOpen((prev) => !prev);
              requestAnimationFrame(() => searchInputRef.current?.focus());
            }}
            className={cn(
              'rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground',
              searchOpen && 'bg-muted text-foreground'
            )}
          >
            <Search className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title={t('Jump to start')}
            onClick={() => void loadHead()}
            className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <ArrowUpToLine className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title={t('Follow latest output')}
            onClick={() => void loadTail()}
            className={cn(
              'rounded p-1 transition-colors hover:bg-muted hover:text-foreground',
              follow && !win.hasMoreAfter ? 'bg-primary/10 text-primary' : 'text-muted-foreground'
            )}
          >
            <ArrowDownToLine className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title={t('Refresh')}
            onClick={() => void (follow ? loadTail() : loadAfter())}
            className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
          </button>
          <button
            type="button"
            title={t('Copy loaded log')}
            onClick={copyVisible}
            className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-green-600" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      </div>

      {/* 全文流式搜索栏 */}
      {searchOpen && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border/70 bg-muted/30 px-3 py-1.5 text-xs">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                if (matches.length > 0 && !searching) {
                  stepMatch(event.shiftKey ? -1 : 1);
                } else {
                  void runSearch();
                }
              }
            }}
            placeholder={t('Search full log… (Enter to search)')}
            className="min-w-0 flex-1 bg-transparent font-mono text-xs outline-none placeholder:text-muted-foreground/60"
          />
          <button
            type="button"
            title={t('Match case')}
            onClick={() => setCaseSensitive((v) => !v)}
            className={cn(
              'rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground',
              caseSensitive && 'bg-primary/15 text-primary'
            )}
          >
            <CaseSensitive className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title={t('Use regular expression')}
            onClick={() => setUseRegex((v) => !v)}
            className={cn(
              'rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground',
              useRegex && 'bg-primary/15 text-primary'
            )}
          >
            <Regex className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void runSearch()}
            disabled={searching}
            className="rounded bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-muted/80 disabled:opacity-50"
          >
            {searching ? <LoaderCircle className="h-3 w-3 animate-spin" /> : t('Find')}
          </button>
          {searchError ? (
            <span className="text-[11px] text-destructive">{searchError}</span>
          ) : matches.length > 0 ? (
            <div className="flex items-center gap-0.5 font-mono text-[11px] text-muted-foreground tabular-nums">
              <span>
                {activeMatchIdx + 1}/{matches.length}
                {searchTruncated ? '+' : ''}
              </span>
              <button
                type="button"
                onClick={() => stepMatch(-1)}
                className="rounded p-0.5 hover:bg-muted hover:text-foreground"
              >
                <ChevronUp className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => stepMatch(1)}
                className="rounded p-0.5 hover:bg-muted hover:text-foreground"
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : query && !searching ? (
            <span className="text-[11px] text-muted-foreground">{t('No matches')}</span>
          ) : null}
          <button
            type="button"
            onClick={() => {
              setSearchOpen(false);
              setHighlightTarget(null);
            }}
            className="rounded p-0.5 text-muted-foreground hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 顶部窗口提示（256MB 截断 / 更早内容加载） */}
      {win.capped && (
        <div className="shrink-0 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-700 dark:text-amber-300">
          {t('Disk log reached size limit; further output is not recorded to disk.')}
        </div>
      )}
      {win.hasMoreBefore && (
        <div className="flex shrink-0 items-center justify-between border-b border-border/50 bg-muted/20 px-3 py-1 text-[11px] text-muted-foreground">
          <span className="font-mono tabular-nums">
            {t('Showing {{from}} – {{to}} of {{total}}', {
              from: formatBytes(win.windowStart),
              to: formatBytes(win.windowEnd),
              total: formatBytes(win.fileSize),
            })}
          </span>
          <button
            type="button"
            disabled={loadingMore === 'before'}
            onClick={() => void loadBefore()}
            className="font-medium text-primary hover:underline disabled:opacity-50"
          >
            {loadingMore === 'before' ? t('Loading…') : t('Load earlier')}
          </button>
        </div>
      )}

      {/* 虚拟滚动日志主体 */}
      <div className="min-h-0 flex-1">
        {loading && lines.length === 0 ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
            <LoaderCircle className="h-4 w-4 animate-spin" />
            <span>{t('Loading…')}</span>
          </div>
        ) : error ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-xs text-muted-foreground">
            <span>{t('Log unavailable ({{error}})', { error })}</span>
            <button
              type="button"
              onClick={() => void loadTail()}
              className="rounded-md border px-2.5 py-1 text-foreground hover:bg-muted"
            >
              {t('Retry')}
            </button>
          </div>
        ) : lines.length === 0 ? (
          <div className="flex h-full items-center justify-center px-6 text-center font-mono text-xs text-muted-foreground">
            {running
              ? t(
                  '(no output yet) — Some programs buffer output without a terminal and flush in blocks or on exit.'
                )
              : t('(no output yet)')}
          </div>
        ) : (
          <Virtuoso
            ref={virtuosoRef}
            style={{ height: '100%' }}
            data={lines}
            firstItemIndex={firstItemIndex}
            followOutput={follow && !win.hasMoreAfter ? 'auto' : false}
            atBottomThreshold={40}
            atBottomStateChange={(atBottom) => {
              if (!atBottom && followRef.current) setFollow(false);
              else if (atBottom && !winRef.current.hasMoreAfter && running) setFollow(true);
            }}
            startReached={() => {
              if (winRef.current.hasMoreBefore && !gateRef.current.inFlight) {
                void loadBefore();
              }
            }}
            endReached={() => {
              if (winRef.current.hasMoreAfter && !gateRef.current.inFlight) {
                void loadAfter();
              }
            }}
            itemContent={(_virtualIdx, line: TaskLogDisplayLine) => {
              const highlighted =
                highlightTarget !== null &&
                ((line.lineNumber !== null && line.lineNumber === highlightTarget.lineNumber) ||
                  (win.windowStart === highlightTarget.byteOffset && line.index === 0));
              const lineKey = `${win.windowStart}:${line.index}`;
              const isLong = line.text.length > TASK_LOG_LINE_FOLD_CHARS;
              const isExpanded = isLong && expandedLongLines.has(lineKey);
              const display =
                isLong && !isExpanded ? line.text.slice(0, TASK_LOG_LINE_FOLD_CHARS) : line.text;
              return (
                <div
                  className={cn(
                    'flex font-mono text-xs leading-5 hover:bg-muted/40',
                    highlighted && 'bg-amber-500/20'
                  )}
                >
                  {showGutter && (
                    <span className="w-14 shrink-0 select-none border-r border-border/40 pr-2 text-right text-[11px] text-muted-foreground/60 tabular-nums">
                      {line.lineNumber}
                    </span>
                  )}
                  <span className="min-w-0 flex-1 whitespace-pre-wrap break-all px-2.5 text-foreground/90 select-text">
                    {display || ' '}
                    {isLong && (
                      <button
                        type="button"
                        onClick={() => toggleLongLine(lineKey)}
                        className="ml-1.5 rounded bg-muted px-1 py-0.5 text-[10px] text-primary hover:bg-muted/80"
                      >
                        {isExpanded
                          ? t('Collapse')
                          : t('… (+{{count}} chars)', {
                              count: line.text.length - TASK_LOG_LINE_FOLD_CHARS,
                            })}
                      </button>
                    )}
                  </span>
                </div>
              );
            }}
          />
        )}
      </div>

      {/* 底部加载更多提示 */}
      {win.hasMoreAfter && (
        <div className="flex shrink-0 items-center justify-between border-t border-border/50 bg-muted/20 px-3 py-1 text-[11px] text-muted-foreground">
          <span className="font-mono tabular-nums">
            {t('{{bytes}} newer bytes not loaded', {
              bytes: formatBytes(Math.max(0, win.fileSize - win.windowEnd)),
            })}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={loadingMore === 'after'}
              onClick={() => void loadAfter()}
              className="font-medium text-primary hover:underline disabled:opacity-50"
            >
              {loadingMore === 'after' ? t('Loading…') : t('Load more')}
            </button>
            <button
              type="button"
              onClick={() => void loadTail()}
              className="font-medium text-primary hover:underline"
            >
              {t('Jump to latest')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
