import { projectDisplayName } from '@shared/projectName';
import type {
  BrowserSearchTab,
  ProjectSearchEntry,
  SearchActionEntry,
  SettingsSearchEntry,
} from '@shared/searchAnything';
import type { FilesSearchNameHit } from '@shared/types';
import type { ProjectedMessage } from '@shared/types/agent';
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
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { type ChatHost, ChatHostContext } from '@/components/chat/chatHost';
import { ChatSearchHighlightContext } from '@/components/chat/highlightQuery';
import { TimelineRow } from '@/components/chat/TimelineRow';
import { ThinkingCollapseProvider } from '@/components/chat/thinkingCollapse';
import { settingsEntryPath } from '@/components/settings/settingsCategories';
import { Badge } from '@/components/ui/badge';
import { Kbd } from '@/components/ui/kbd';
import { useI18n } from '@/i18n';
import { formatRelativeTime } from '@/lib/time';
import { buildTimeline, type TimelineItem } from '@/stores/sessions/timeline';

const PREVIEW_TAIL_ITEMS = 16;
const PREVIEW_MATCH_WINDOW = 5;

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
  if (item.kind === 'user' || item.kind === 'text' || item.kind === 'thinking') return item.text;
  if (item.kind === 'tool') return `${item.name} ${item.output ?? ''}`;
  return '';
}

export function sliceTimelineForPreview(
  items: readonly TimelineItem[],
  query: string
): TimelineItem[] {
  if (items.length <= PREVIEW_TAIL_ITEMS) return [...items];
  const tokens = query
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length > 0) {
    const hitIndex = items.findIndex((item) => {
      const lower = timelineItemSearchText(item).toLowerCase();
      return tokens.some((token) => lower.includes(token));
    });
    if (hitIndex >= 0) {
      const start = Math.max(0, hitIndex - PREVIEW_MATCH_WINDOW);
      const end = Math.min(items.length, hitIndex + PREVIEW_MATCH_WINDOW + 1);
      return items.slice(start, end);
    }
  }
  return items.slice(-PREVIEW_TAIL_ITEMS);
}

function useConversationPreviewMessages(
  conversationId: string | undefined,
  hotMessages: ProjectedMessage[] | undefined
): { messages: ProjectedMessage[]; loading: boolean } {
  const cacheRef = useRef(new Map<string, ProjectedMessage[]>());
  const [loaded, setLoaded] = useState<{ id: string; messages: ProjectedMessage[] } | null>(null);
  const [loadingId, setLoadingId] = useState<string | null>(null);

  const hasHot = Boolean(hotMessages && hotMessages.length > 0);

  useEffect(() => {
    if (!conversationId || hasHot) {
      setLoadingId(null);
      return;
    }
    const cached = cacheRef.current.get(conversationId);
    if (cached) {
      setLoaded({ id: conversationId, messages: cached });
      setLoadingId(null);
      return;
    }
    const readTail = window.electronAPI?.agent?.readParentHistoryTail;
    if (!readTail) {
      setLoadingId(null);
      return;
    }
    let cancelled = false;
    setLoadingId(conversationId);
    const timer = window.setTimeout(() => {
      void readTail(conversationId)
        .then((result) => {
          if (cancelled) return;
          const msgs = result?.ok && Array.isArray(result.messages) ? result.messages : [];
          cacheRef.current.set(conversationId, msgs);
          setLoaded({ id: conversationId, messages: msgs });
          setLoadingId(null);
        })
        .catch(() => {
          if (cancelled) return;
          cacheRef.current.set(conversationId, []);
          setLoaded({ id: conversationId, messages: [] });
          setLoadingId(null);
        });
    }, 50);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [conversationId, hasHot]);

  if (hasHot && hotMessages) {
    return { messages: hotMessages, loading: false };
  }
  if (conversationId && loaded?.id === conversationId) {
    return { messages: loaded.messages, loading: false };
  }
  return {
    messages: [],
    loading: Boolean(conversationId && loadingId === conversationId),
  };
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
  const { messages: resolvedMessages, loading: loadingHistory } = useConversationPreviewMessages(
    convTarget?.hit.conversationId,
    convTarget?.messages
  );

  const timelineItems = useMemo(() => {
    if (!convTarget || resolvedMessages.length === 0) return [];
    const full = buildTimeline(resolvedMessages, false, [], convTarget.projectPath, {
      secretarySession: convTarget.secretarySession,
    });
    return sliceTimelineForPreview(full, query);
  }, [convTarget, query, resolvedMessages]);

  const previewHost = useMemo<ChatHost | null>(
    () =>
      convTarget
        ? {
            sessionId: convTarget.hit.conversationId,
            canRewind: false,
            canRetry: false,
            canFork: false,
          }
        : null,
    [convTarget]
  );

  const highlightValue = useMemo(
    () => ({ query: query.trim(), activeKey: '', activeNth: -1 }),
    [query]
  );

  const scrollTargetKey = convTarget?.key ?? null;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !scrollTargetKey || timelineItems.length === 0) return;
    // 无搜索词浏览最近会话时默认滚动到底部看最新一轮；带搜索词时从命中窗口顶部开始看
    if (!query.trim()) {
      el.scrollTop = el.scrollHeight;
    } else {
      el.scrollTop = 0;
    }
  }, [query, scrollTargetKey, timelineItems.length]);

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
          <ChatHostContext.Provider value={previewHost}>
            <ThinkingCollapseProvider>
              <ChatSearchHighlightContext.Provider value={highlightValue}>
                <div className="space-y-1 text-xs">
                  {timelineItems.map((item) => (
                    <TimelineRow
                      key={item.key}
                      item={item}
                      conversationId={hit.conversationId}
                      secretarySession={secretarySession}
                    />
                  ))}
                </div>
              </ChatSearchHighlightContext.Provider>
            </ThinkingCollapseProvider>
          </ChatHostContext.Provider>
        ) : loadingHistory ? (
          <p className="py-6 text-center text-muted-foreground text-xs">{t('Loading…')}</p>
        ) : hit.nearby && hit.nearby.length > 0 ? (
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
