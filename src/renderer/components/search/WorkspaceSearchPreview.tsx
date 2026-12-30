import { projectDisplayName } from '@shared/projectName';
import type {
  BrowserSearchTab,
  ProjectSearchEntry,
  SearchActionEntry,
  SettingsSearchEntry,
} from '@shared/searchAnything';
import type { FilesSearchNameHit } from '@shared/types';
import type {
  AgentSessionCustomEntry,
  PriorGenerationEntry,
  ProjectedMessage,
} from '@shared/types/agent';
import type { WorkspaceSearchHit } from '@shared/workspaceSearch';
import { highlightWorkspaceMatches } from '@shared/workspaceSearch';
import {
  ArrowRight,
  FileText,
  Folder,
  Globe,
  MessageCircle,
  MessageCircleQuestion,
  Settings as SettingsIcon,
  Sparkles,
  Zap,
} from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type ChatHost, ChatHostContext } from '@/components/chat/chatHost';
import { ChatSearchHighlightContext } from '@/components/chat/highlightQuery';
import { TimelineRow } from '@/components/chat/TimelineRow';
import { ThinkingCollapseProvider } from '@/components/chat/thinkingCollapse';
import { settingsEntryPath } from '@/components/settings/settingsCategories';
import { Badge } from '@/components/ui/badge';
import { Kbd } from '@/components/ui/kbd';
import { useI18n } from '@/i18n';
import { formatRelativeTime } from '@/lib/time';
import { sideQuestionOwnMessages } from '@/lib/workspaceSearchDocs';
import { buildTimeline, foldTimeline, type TimelineItem } from '@/stores/sessions/timeline';

const PREVIEW_TAIL_ITEMS = 16;
const PREVIEW_MATCH_WINDOW = 5;
const EMPTY_GROUP_KEYS: ReadonlySet<string> = new Set();

export type WorkspaceSearchPreviewTarget =
  | {
      kind: 'conversation';
      key: string;
      hit: WorkspaceSearchHit;
      projectName: string;
      projectPath?: string;
      secretarySession?: boolean;
      lastActiveAt?: number;
      parentTitle?: string;
      messages?: ProjectedMessage[];
      btwBoundaryIndex?: number;
      onOpen: () => void;
    }
  | {
      kind: 'file';
      key: string;
      file: FilesSearchNameHit;
      projectName: string;
      onOpen: () => void;
    }
  | {
      kind: 'project';
      key: string;
      project: ProjectSearchEntry;
      sessionsCount: number;
      latestTitle?: string;
      latestAt?: number;
      onOpen: () => void;
    }
  | {
      kind: 'browser';
      key: string;
      tab: BrowserSearchTab;
      onOpen: () => void;
    }
  | {
      kind: 'setting';
      key: string;
      entry: SettingsSearchEntry;
      onOpen: () => void;
    }
  | {
      kind: 'action';
      key: string;
      action: SearchActionEntry;
      onOpen: () => void;
    };

function HighlightedText({ text, query }: { text: string; query: string }) {
  let offset = 0;
  return highlightWorkspaceMatches(text, query).map((part) => {
    const key = offset;
    offset += part.text.length;
    return part.match ? (
      <mark key={key} className="rounded-[3px] bg-brand/14 text-foreground">
        {part.text}
      </mark>
    ) : (
      <span key={key}>{part.text}</span>
    );
  });
}

function timelineItemSearchText(item: TimelineItem): string {
  switch (item.kind) {
    case 'user':
    case 'text':
    case 'thinking':
    case 'error':
    case 'plugin-message':
    case 'reminder-turn':
      return item.text;
    case 'tool':
      return [
        item.name,
        item.summary,
        item.output,
        item.sentMessage,
        item.memoryContent,
        item.writeContent,
        item.plan?.title,
        item.plan?.text,
      ]
        .filter(Boolean)
        .join(' ');
    case 'tool-group':
      return [
        item.summary,
        item.explore?.goal,
        item.explore?.report,
        ...item.children.map(timelineItemSearchText),
      ]
        .filter(Boolean)
        .join(' ');
    case 'task-note':
      return `${item.summary} ${item.detail}`;
    case 'compaction':
    case 'compaction-notice':
      return item.summary;
    case 'resumed-reply':
      return [item.text, item.thinking, ...item.tools.map((tool) => `${tool.name} ${tool.summary}`)]
        .filter(Boolean)
        .join(' ');
    default:
      return '';
  }
}

function queryTokensOf(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

function findTimelineMatchIndex(items: readonly TimelineItem[], tokens: readonly string[]): number {
  if (tokens.length === 0) return -1;
  const lowers = items.map((item) => timelineItemSearchText(item).toLowerCase());
  if (tokens.length > 1) {
    const allHit = lowers.findIndex((lower) => tokens.every((token) => lower.includes(token)));
    if (allHit >= 0) return allHit;
  }
  return lowers.findIndex((lower) => tokens.some((token) => lower.includes(token)));
}

export function sliceTimelineForPreview(
  items: readonly TimelineItem[],
  query: string
): TimelineItem[] {
  if (items.length === 0) return [];
  if (items.length <= PREVIEW_TAIL_ITEMS) return [...items];
  const tokens = queryTokensOf(query);
  if (tokens.length > 0) {
    const hitIndex = findTimelineMatchIndex(items, tokens);
    if (hitIndex >= 0) {
      const start = Math.max(0, hitIndex - PREVIEW_MATCH_WINDOW);
      const end = Math.min(items.length, hitIndex + PREVIEW_MATCH_WINDOW + 1);
      return items.slice(start, end);
    }
  }
  return items.slice(-PREVIEW_TAIL_ITEMS);
}

interface LoadedPreviewHistory {
  messages: ProjectedMessage[];
  baseIndex: number;
  customEntries: AgentSessionCustomEntry[];
  priorGenerations?: readonly PriorGenerationEntry[];
  fromCold: boolean;
}

function useConversationPreviewMessages(
  conversationId: string | undefined,
  hotMessages: ProjectedMessage[] | undefined
): { history: LoadedPreviewHistory | null; loading: boolean } {
  const [cache, setCache] = useState<Record<string, LoadedPreviewHistory>>({});
  const [failedId, setFailedId] = useState<string | null>(null);
  const inflightRef = useRef(new Map<string, Promise<LoadedPreviewHistory | null>>());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hasHot = Boolean(hotMessages && hotMessages.length > 0);
  const cached = conversationId ? cache[conversationId] : undefined;
  const hasCached = cached !== undefined;
  const hasReader = Boolean(window.electronAPI?.agent?.readParentHistoryTail);

  useEffect(() => {
    setFailedId(null);
    if (!conversationId || hasHot || hasCached) return;
    const readTail = window.electronAPI?.agent?.readParentHistoryTail;
    if (!readTail) return;
    let cancelled = false;
    const attach = (request: Promise<LoadedPreviewHistory | null>) => {
      void request.then((entry) => {
        if (!mountedRef.current) return;
        if (entry) {
          setCache((prev) => (prev[conversationId] ? prev : { ...prev, [conversationId]: entry }));
        } else if (!cancelled) {
          setFailedId(conversationId);
        }
      });
    };
    const existing = inflightRef.current.get(conversationId);
    if (existing) {
      attach(existing);
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      const inFlight = inflightRef.current.get(conversationId);
      if (inFlight) {
        attach(inFlight);
        return;
      }
      const request = Promise.resolve(readTail(conversationId))
        .then((result): LoadedPreviewHistory | null => {
          if (!result?.ok) return null;
          return {
            messages: Array.isArray(result.messages) ? result.messages : [],
            baseIndex: typeof result.baseIndex === 'number' ? result.baseIndex : 0,
            customEntries: Array.isArray(result.customEntries) ? result.customEntries : [],
            priorGenerations: result.priorGenerations?.pages,
            fromCold: true,
          };
        })
        .catch(() => null)
        .finally(() => {
          if (inflightRef.current.get(conversationId) === request) {
            inflightRef.current.delete(conversationId);
          }
        });
      inflightRef.current.set(conversationId, request);
      attach(request);
    }, 50);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [conversationId, hasHot, hasCached]);

  if (hasHot && hotMessages) {
    return {
      history: { messages: hotMessages, baseIndex: 0, customEntries: [], fromCold: false },
      loading: false,
    };
  }
  if (!conversationId) return { history: null, loading: false };
  if (cached) return { history: cached, loading: false };
  if (failedId === conversationId || !hasReader) return { history: null, loading: false };
  return { history: null, loading: true };
}

export function WorkspaceSearchPreview({
  target,
  query,
}: {
  target: WorkspaceSearchPreviewTarget | null;
  query: string;
}) {
  const { t, locale } = useI18n();
  const now = Date.now();
  const scrollRef = useRef<HTMLDivElement>(null);

  const convTarget = target?.kind === 'conversation' ? target : null;
  const convId = convTarget?.hit.conversationId;
  const [expandedGroupsByConv, setExpandedGroupsByConv] = useState<{
    id: string;
    keys: ReadonlySet<string>;
  } | null>(null);
  const expandedGroups =
    convId && expandedGroupsByConv?.id === convId ? expandedGroupsByConv.keys : EMPTY_GROUP_KEYS;
  const toggleGroup = useCallback(
    (key: string) => {
      if (!convId) return;
      setExpandedGroupsByConv((prev) => {
        const next = new Set(prev?.id === convId ? prev.keys : undefined);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return { id: convId, keys: next };
      });
    },
    [convId]
  );

  const { history: resolvedHistory, loading: loadingHistory } = useConversationPreviewMessages(
    convTarget?.hit.conversationId,
    convTarget?.messages
  );

  const { timelineItems, timelineMatchedQuery } = useMemo(() => {
    if (!convTarget || !resolvedHistory) {
      return { timelineItems: [] as TimelineItem[], timelineMatchedQuery: false };
    }
    const messages =
      resolvedHistory.fromCold && convTarget.hit.sideQuestionParentId
        ? sideQuestionOwnMessages({
            btwParentId: convTarget.hit.sideQuestionParentId,
            btwBoundaryIndex: convTarget.btwBoundaryIndex,
            historyBaseIndex: resolvedHistory.baseIndex,
            customEntries: resolvedHistory.customEntries,
            messages: resolvedHistory.messages,
          })
        : resolvedHistory.messages;
    const hasPrior = Boolean(resolvedHistory.priorGenerations?.length);
    if (messages.length === 0 && !hasPrior) {
      return { timelineItems: [] as TimelineItem[], timelineMatchedQuery: false };
    }
    const built = buildTimeline(
      messages,
      false,
      resolvedHistory.customEntries,
      convTarget.projectPath,
      {
        historyBaseIndex: resolvedHistory.baseIndex,
        secretarySession: convTarget.secretarySession,
        priorGenerations: resolvedHistory.priorGenerations,
      }
    );
    const folded = foldTimeline(built, false, expandedGroups, {
      compact: true,
      collapseCompletedActivity: true,
      readableToolCards: convTarget.secretarySession,
    });
    const tokens = queryTokensOf(query);
    const matched = tokens.length > 0 && findTimelineMatchIndex(folded, tokens) >= 0;
    return {
      timelineItems: sliceTimelineForPreview(folded, query),
      timelineMatchedQuery: matched,
    };
  }, [convTarget, expandedGroups, query, resolvedHistory]);

  const previewHost = useMemo<ChatHost | null>(
    () =>
      convId
        ? {
            sessionId: convId,
            canRewind: false,
            canRetry: false,
            canFork: false,
          }
        : null,
    [convId]
  );

  const highlightValue = useMemo(
    () => ({ query: query.trim(), activeKey: '', activeNth: -1 }),
    [query]
  );

  const targetKey = target?.key ?? null;
  const isConversation = Boolean(convTarget);
  const hasTimeline = timelineItems.length > 0;
  const trimmedQuery = query.trim();
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !targetKey) return;
    // 无搜索词浏览最近会话时默认滚动到底部看最新一轮；带搜索词时从命中窗口顶部开始看
    if (isConversation && hasTimeline && !trimmedQuery) {
      el.scrollTop = el.scrollHeight;
    } else {
      el.scrollTop = 0;
    }
  }, [isConversation, hasTimeline, targetKey, trimmedQuery]);

  if (!target) {
    return (
      <div className="hidden min-w-0 flex-1 flex-col items-center justify-center bg-muted/20 p-6 text-center text-muted-foreground text-xs sm:flex">
        <Sparkles className="mb-2 size-5 opacity-50" />
        <p className="font-medium text-foreground text-sm">{t('Select a result to preview')}</p>
        <p className="mt-1 max-w-56">
          {t('Preview conversation context, project details, browser tabs, and settings here')}
        </p>
      </div>
    );
  }

  let openLabel = t('Open');
  let body: ReactNode = null;

  if (target.kind === 'conversation') {
    const { hit, projectName, lastActiveAt, parentTitle, secretarySession } = target;
    const isSideQuestion = Boolean(hit.sideQuestionParentId);
    const HeaderIcon = isSideQuestion ? MessageCircleQuestion : MessageCircle;
    openLabel = isSideQuestion
      ? t('Open side question')
      : hit.field === 'body' || hit.field === 'tool'
        ? t('Jump to match')
        : t('Open conversation');
    const showMatchedExcerpt =
      Boolean(query.trim()) &&
      (hit.field === 'body' || hit.field === 'tool') &&
      !timelineMatchedQuery &&
      Boolean((hit.nearby && hit.nearby.length > 0) || hit.snippet);
    const excerptBlock =
      hit.nearby && hit.nearby.length > 0 ? (
        <div className="space-y-2">
          {hit.nearby.map((line) => (
            <div
              key={line}
              className="rounded-lg border border-brand/30 bg-popover p-2.5 text-foreground text-xs leading-relaxed"
            >
              <HighlightedText text={line} query={query} />
            </div>
          ))}
        </div>
      ) : hit.snippet ? (
        <div className="rounded-lg border border-brand/30 bg-popover p-2.5 text-foreground text-xs leading-relaxed">
          <HighlightedText text={hit.snippet} query={query} />
        </div>
      ) : null;
    body = (
      <>
        <div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-muted-foreground text-xs">
          <HeaderIcon className="size-3.5 text-brand" />
          <span>{isSideQuestion ? t('Side Questions') : t('Conversations')}</span>
          {projectName && (
            <>
              <span>·</span>
              <span className="truncate">{projectName}</span>
            </>
          )}
          {lastActiveAt && (
            <>
              <span>·</span>
              <span>{formatRelativeTime(lastActiveAt, locale, now)}</span>
            </>
          )}
          {hit.isCurrent && (
            <Badge size="sm" className="bg-brand/10 text-brand">
              {t('Current')}
            </Badge>
          )}
          {hit.archived && (
            <Badge variant="outline" size="sm">
              {t('Archived')}
            </Badge>
          )}
        </div>
        <h3 className="mb-3 font-semibold text-foreground text-sm leading-snug">
          {parentTitle && (
            <span className="font-normal text-muted-foreground">{parentTitle} › </span>
          )}
          <HighlightedText text={hit.title || t('New conversation')} query={query} />
        </h3>
        {timelineItems.length > 0 ? (
          <div className="space-y-3">
            {showMatchedExcerpt && excerptBlock}
            <ChatHostContext.Provider value={previewHost}>
              <ThinkingCollapseProvider key={hit.conversationId} items={timelineItems}>
                <ChatSearchHighlightContext.Provider value={highlightValue}>
                  <div className="space-y-1 text-xs">
                    {timelineItems.map((item) => (
                      <TimelineRow
                        key={item.key}
                        item={item}
                        conversationId={hit.conversationId}
                        secretarySession={secretarySession}
                        onToggleGroup={toggleGroup}
                      />
                    ))}
                  </div>
                </ChatSearchHighlightContext.Provider>
              </ThinkingCollapseProvider>
            </ChatHostContext.Provider>
          </div>
        ) : loadingHistory ? (
          <p className="py-6 text-center text-muted-foreground text-xs">{t('Loading…')}</p>
        ) : excerptBlock ? (
          excerptBlock
        ) : (
          <p className="text-muted-foreground text-xs">{t('No preview snippet available')}</p>
        )}
      </>
    );
  } else if (target.kind === 'file') {
    const { file, projectName } = target;
    openLabel = t('Open file');
    body = (
      <>
        <div className="mb-1.5 flex items-center gap-1.5 text-muted-foreground text-xs">
          <FileText className="size-3.5 text-brand" />
          <span>{t('Files')}</span>
          {projectName && (
            <>
              <span>·</span>
              <span className="truncate">{projectName}</span>
            </>
          )}
        </div>
        <h3 className="mb-3 font-semibold text-foreground text-sm">
          <HighlightedText text={file.name} query={query} />
        </h3>
        <div className="rounded-lg border border-border bg-popover p-2.5 font-mono text-[11px] text-muted-foreground break-all">
          <HighlightedText text={file.relativePath} query={query} />
        </div>
      </>
    );
  } else if (target.kind === 'project') {
    const { project, sessionsCount, latestTitle, latestAt } = target;
    openLabel = t('Switch project');
    body = (
      <>
        <div className="mb-1.5 flex items-center gap-1.5 text-muted-foreground text-xs">
          <Folder className="size-3.5 text-brand" />
          <span>{t('Projects')}</span>
        </div>
        <h3 className="mb-3 font-semibold text-foreground text-sm">
          <HighlightedText text={projectDisplayName(project)} query={query} />
        </h3>
        <div className="mb-3 divide-y divide-border rounded-lg border border-border bg-popover text-xs">
          <div className="flex items-center justify-between gap-3 px-3 py-2">
            <span className="text-muted-foreground">{t('Path')}</span>
            <span className="truncate font-mono text-[11px] text-foreground">
              <HighlightedText text={project.path} query={query} />
            </span>
          </div>
          <div className="flex items-center justify-between gap-3 px-3 py-2">
            <span className="text-muted-foreground">{t('Conversations')}</span>
            <span className="text-foreground">{sessionsCount}</span>
          </div>
        </div>
        {latestTitle && (
          <div className="rounded-lg border border-border bg-popover p-2.5">
            <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground">
              <span>{t('Recent')}</span>
              {latestAt && <span>{formatRelativeTime(latestAt, locale, now)}</span>}
            </div>
            <p className="truncate text-foreground text-xs">{latestTitle}</p>
          </div>
        )}
      </>
    );
  } else if (target.kind === 'browser') {
    const { tab } = target;
    openLabel = t('Open tab');
    body = (
      <>
        <div className="mb-1.5 flex items-center gap-1.5 text-muted-foreground text-xs">
          <Globe className="size-3.5 text-brand" />
          <span>{t('Browser')}</span>
          {tab.live && (
            <Badge size="sm" className="bg-brand/10 text-brand">
              {t('Live')}
            </Badge>
          )}
        </div>
        <h3 className="mb-3 font-semibold text-foreground text-sm leading-snug">
          <HighlightedText text={tab.title || tab.url} query={query} />
        </h3>
        <div className="rounded-lg border border-border bg-popover p-2.5 text-xs">
          <p className="break-all font-mono text-[11px] text-muted-foreground">
            <HighlightedText text={tab.url} query={query} />
          </p>
        </div>
      </>
    );
  } else if (target.kind === 'setting') {
    const { entry } = target;
    openLabel = t('Open setting');
    body = (
      <>
        <div className="mb-1.5 flex items-center gap-1.5 text-muted-foreground text-xs">
          <SettingsIcon className="size-3.5 text-brand" />
          <span>{settingsEntryPath(entry, t)}</span>
        </div>
        <h3 className="mb-3 font-semibold text-foreground text-sm">
          <HighlightedText text={t(entry.title)} query={query} />
        </h3>
        {entry.description && (
          <div className="mb-3 rounded-lg border border-border bg-popover p-2.5 text-foreground text-xs leading-relaxed">
            <HighlightedText text={t(entry.description)} query={query} />
          </div>
        )}
        <div className="rounded-lg border border-border bg-popover px-3 py-2 font-mono text-[11px] text-muted-foreground">
          {entry.id}
        </div>
      </>
    );
  } else if (target.kind === 'action') {
    const { action } = target;
    openLabel = t('Run action');
    body = (
      <>
        <div className="mb-1.5 flex items-center gap-1.5 text-muted-foreground text-xs">
          <Zap className="size-3.5 text-brand" />
          <span>{t('Actions')}</span>
          {action.shortcut && <Kbd className="ms-auto">{action.shortcut}</Kbd>}
        </div>
        <h3 className="mb-3 font-semibold text-foreground text-sm">
          <HighlightedText text={t(action.title)} query={query} />
        </h3>
        {action.description && (
          <div className="rounded-lg border border-border bg-popover p-2.5 text-foreground text-xs leading-relaxed">
            <HighlightedText text={t(action.description)} query={query} />
          </div>
        )}
      </>
    );
  }

  return (
    <div className="hidden min-w-0 flex-1 flex-col bg-muted/20 sm:flex">
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto p-4">
        {body}
      </div>
      <div className="flex shrink-0 items-center justify-between border-t border-border bg-popover/80 px-3.5 py-2 text-muted-foreground text-xs">
        <span className="truncate">{t('Press Enter to open')}</span>
        <button
          type="button"
          onClick={target.onOpen}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-brand/30 bg-brand/10 px-2.5 py-1 font-medium text-foreground text-xs transition-colors hover:bg-brand/18"
        >
          <span>{openLabel}</span>
          <ArrowRight className="size-3" />
        </button>
      </div>
    </div>
  );
}
