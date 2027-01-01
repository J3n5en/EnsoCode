import { botBrowserChatId } from '@shared/bots/browser';
import { resolveSideQuestionTitle } from '@shared/btw';
import { projectDisplayName } from '@shared/projectName';
import type {
  BrowserSearchTab,
  GlobalSearchCategory,
  SearchActionEntry,
  SettingsSearchEntry,
} from '@shared/searchAnything';
import {
  parseGlobalSearchQuery,
  recentBrowserTabs,
  SEARCH_ANYTHING_SETTINGS_LIMIT,
  searchActionEntries,
  searchBrowserTabs,
  searchProjectEntries,
  searchSettingsEntries,
} from '@shared/searchAnything';
import type { FilesSearchNameHit } from '@shared/types';
import type { WorkspaceSearchHit, WorkspaceSearchScope } from '@shared/workspaceSearch';
import {
  cycleWorkspaceSearchScope,
  highlightWorkspaceMatches,
  mergeWorkspaceHits,
  prepareWorkspaceSearchDoc,
  searchPreparedWorkspaceDocs,
} from '@shared/workspaceSearch';
import {
  Bot,
  FileText,
  Folder,
  Globe,
  type LucideIcon,
  MessageCircle,
  MessageCircleQuestion,
  Plus,
  Settings as SettingsIcon,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { requestOpenChatFind } from '@/components/chat/ChatFindBar';
import { settingsEntryPath } from '@/components/settings/settingsCategories';
import { Badge } from '@/components/ui/badge';
import {
  Command,
  CommandDialog,
  CommandDialogPopup,
  CommandEmpty,
  CommandFooter,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
  CommandPanel,
  CommandShortcut,
} from '@/components/ui/command';
import { Kbd, KbdGroup } from '@/components/ui/kbd';
import { useSettingsCatalog } from '@/hooks/useSettingsCatalog';
import { useI18n } from '@/i18n';
import { effectiveKeybindings, formatBinding } from '@/lib/keybindings';
import { addSidePanelBrowser, openSidePanelFile, openSideQuestionTab } from '@/lib/sidePanelDock';
import { formatRelativeTime } from '@/lib/time';
import {
  conversationActivityAt,
  conversationToSearchDoc,
  isDraftEmptyConversation,
  projectPrimaryConversations,
  recentConversations,
  sideQuestionOwnMessages,
} from '@/lib/workspaceSearchDocs';
import { openSettings } from '@/stores/appView';
import { useSessionsStore } from '@/stores/sessions';
import { useSettingsStore } from '@/stores/settings';
import { openYearInReview, reviewYearOf, useYearInReviewStore } from '@/stores/yearInReview';
import { SearchDialogResizeHandles } from './SearchDialogResizeHandles';
import {
  readStoredSearchDialogSize,
  resizeSearchDialogSize,
  resolveSearchDialogSize,
  SEARCH_DIALOG_DEFAULT_SIZE,
  type SearchDialogResizeEdge,
  type SearchDialogSize,
  type SearchDialogViewport,
  writeStoredSearchDialogSize,
} from './searchDialogSize';
import {
  WorkspaceSearchPreview,
  type WorkspaceSearchPreviewTarget,
} from './WorkspaceSearchPreview';

const NO_HITS: WorkspaceSearchHit[] = [];
const NO_FILE_HITS: FilesSearchNameHit[] = [];

const SCOPE_LABELS: Record<WorkspaceSearchScope, string> = {
  project: 'This project',
  all: 'All projects',
  'all-including-archived': 'Include archived',
};

const CATEGORY_TABS: ReadonlyArray<{ id: GlobalSearchCategory; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'conversations', label: 'Conversations' },
  { id: 'files', label: 'Files' },
  { id: 'projects', label: 'Projects' },
  { id: 'browser', label: 'Browser' },
  { id: 'settings', label: 'Settings' },
  { id: 'actions', label: 'Actions' },
];

const ALL_VIEW_GROUP_LIMIT = 4;
const TOP_HITS_LIMIT = 3;

function readViewport(): SearchDialogViewport {
  if (typeof window === 'undefined') return { width: 0, height: 0 };
  return { width: window.innerWidth, height: window.innerHeight };
}

function Highlighted({ text, query }: { text: string; query: string }) {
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

function ResultRow({
  icon: Icon,
  title,
  badges,
  detail,
  meta,
}: {
  icon: LucideIcon;
  title: ReactNode;
  badges?: ReactNode;
  detail?: ReactNode;
  meta?: ReactNode;
}) {
  return (
    <>
      <Icon className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate">{title}</span>
          {badges}
        </div>
        {detail && <p className="truncate text-muted-foreground text-xs">{detail}</p>}
      </div>
      {meta && (
        <span className="max-w-48 shrink-0 truncate text-muted-foreground text-xs">{meta}</span>
      )}
    </>
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

export function WorkspaceSearchDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<WorkspaceSearchScope>('all');
  const [category, setCategory] = useState<GlobalSearchCategory>('all');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [preferredSize, setPreferredSize] = useState<SearchDialogSize>(() =>
    readStoredSearchDialogSize()
  );
  const [viewport, setViewport] = useState<SearchDialogViewport>(() => readViewport());
  const [activeResizeEdge, setActiveResizeEdge] = useState<SearchDialogResizeEdge | null>(null);
  const dialogSize = useMemo(
    () => resolveSearchDialogSize(preferredSize, viewport),
    [preferredSize, viewport]
  );
  const dragCleanupRef = useRef<(() => void) | null>(null);
  // 冷结果带上发起时的查询键，查询变化后旧结果立即失效，不混进新查询
  const [cold, setCold] = useState<{ key: string; hits: WorkspaceSearchHit[] }>();
  const [browserTabs, setBrowserTabs] = useState<BrowserSearchTab[]>([]);
  const [sshConnections, setSshConnections] = useState<Array<{ id: string; name: string }>>([]);
  const [coldLoading, setColdLoading] = useState(false);
  const [fileResult, setFileResult] = useState<{ key: string; hits: FilesSearchNameHit[] }>();
  const conversations = useSessionsStore((state) => state.conversations);
  const activeId = useSessionsStore((state) => state.activeId);
  const projects = useSettingsStore((state) => state.projects);
  const scratchSessionsEnabled = useSettingsStore((state) => state.scratchSessionsEnabled);
  const keybindings = useSettingsStore((state) => state.keybindings);
  const currentProjectId =
    (activeId ? conversations[activeId]?.projectId : undefined) ?? projects[0]?.id ?? '';
  const parsedQuery = useMemo(() => parseGlobalSearchQuery(query), [query]);
  const activeCategory: GlobalSearchCategory = parsedQuery.forcedCategory ?? category;
  const effectiveQuery = parsedQuery.cleanQuery;
  const hasQuery = effectiveQuery.length > 0 || parsedQuery.forcedCategory !== null;
  const reviewYear = useYearInReviewStore(reviewYearOf);
  const coldKey = `${scope}\n${currentProjectId}\n${effectiveQuery}`;
  const coldHits = cold?.key === coldKey ? cold.hits : NO_HITS;
  const fileKey = `${activeId ?? ''}\n${currentProjectId}\n${effectiveQuery}`;
  const fileHits = fileResult?.key === fileKey ? fileResult.hits : NO_FILE_HITS;
  const bindings = effectiveKeybindings(keybindings);

  useEffect(() => {
    const update = () => setViewport(readViewport());
    window.addEventListener('resize', update);
    window.visualViewport?.addEventListener('resize', update);
    return () => {
      window.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('resize', update);
    };
  }, []);

  useEffect(() => {
    if (open) return;
    dragCleanupRef.current?.();
    dragCleanupRef.current = null;
    setActiveResizeEdge(null);
  }, [open]);

  useEffect(
    () => () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    },
    []
  );

  const docs = useMemo(() => {
    if (!open) return [];
    const viewed = activeId ? conversations[activeId] : undefined;
    const viewedChild = viewed?.activeTabId;
    const currentId = viewedChild && conversations[viewedChild] ? viewedChild : activeId;
    return Object.values(conversations)
      .map((conversation) => {
        const project = projects.find((item) => item.id === conversation.projectId);
        if (project?.kind === 'secretary') return null;
        if (!scratchSessionsEnabled && project?.kind === 'scratch') return null;
        const sideQuestionParent = conversation.btwParentId
          ? conversations[conversation.btwParentId]
          : undefined;
        // 支线提问仅在父会话仍存在且非空草稿时参与搜索
        if (
          conversation.btwParentId &&
          (!sideQuestionParent || isDraftEmptyConversation(conversation))
        ) {
          return null;
        }
        const title = conversation.btwParentId
          ? resolveSideQuestionTitle(sideQuestionParent, conversation.id, conversation.title, '')
          : conversation.title;
        return conversationToSearchDoc({
          conversationId: conversation.id,
          projectId: conversation.projectId,
          projectName: project ? projectDisplayName(project) : conversation.projectId,
          title,
          lastActiveAt: conversationActivityAt(conversation),
          archived: conversation.archived || sideQuestionParent?.archived,
          isDraftEmpty: isDraftEmptyConversation(conversation),
          isCurrent: conversation.id === currentId,
          parentConversationId: conversation.parentId,
          coworkerId: conversation.parentId ? conversation.id : undefined,
          sideQuestionParentId: conversation.btwParentId,
          messages: sideQuestionOwnMessages(conversation),
        });
      })
      .filter((doc): doc is NonNullable<typeof doc> => doc !== null);
  }, [activeId, conversations, open, projects, scratchSessionsEnabled]);

  const preparedDocs = useMemo(() => docs.map(prepareWorkspaceSearchDoc), [docs]);
  const hotConversationIdsKey = useMemo(
    () =>
      docs
        .filter((doc) =>
          doc.fields.some((field) => field.field === 'body' && field.text.length > 0)
        )
        .map((doc) => doc.conversationId)
        .slice(0, 2000)
        .join('\0'),
    [docs]
  );

  const hotHits = useMemo(
    () =>
      effectiveQuery
        ? searchPreparedWorkspaceDocs(preparedDocs, effectiveQuery, { currentProjectId, scope })
        : NO_HITS,
    [currentProjectId, effectiveQuery, preparedDocs, scope]
  );

  const recent = useMemo(
    () =>
      open ? recentConversations(Object.values(conversations), { scope, currentProjectId }) : [],
    [conversations, currentProjectId, open, scope]
  );

  const settingsCatalog = useSettingsCatalog(sshConnections);

  const settingsHits = useMemo(() => {
    if (effectiveQuery) {
      return searchSettingsEntries(settingsCatalog, effectiveQuery, {
        translate: (text) => t(text),
      });
    }
    return activeCategory === 'settings'
      ? settingsCatalog.slice(0, SEARCH_ANYTHING_SETTINGS_LIMIT)
      : [];
  }, [activeCategory, effectiveQuery, settingsCatalog, t]);

  const browserHits = useMemo(
    () =>
      effectiveQuery
        ? searchBrowserTabs(browserTabs, effectiveQuery)
        : activeCategory === 'browser'
          ? recentBrowserTabs(browserTabs, 20)
          : [],
    [activeCategory, browserTabs, effectiveQuery]
  );

  const projectHits = useMemo(() => {
    const list = projects
      .filter((project) => project.kind !== 'secretary' && project.kind !== 'scratch')
      .map((project) => ({
        id: project.id,
        name: project.name,
        path: project.path,
        ...(project.alias ? { alias: project.alias } : {}),
      }));
    if (!effectiveQuery) return activeCategory === 'projects' ? list : [];
    return searchProjectEntries(list, effectiveQuery);
  }, [activeCategory, effectiveQuery, projects]);

  const actionEntries = useMemo<SearchActionEntry[]>(
    () => [
      {
        id: 'new-conversation',
        title: 'New conversation',
        description: 'Start a fresh conversation in the current project',
        keywords: ['new', 'chat', 'create', '新建', '会话'],
        shortcut: formatBinding(bindings['new-conversation']),
      },
      {
        id: 'open-settings',
        title: 'Open settings',
        description: 'Configure providers, proxy, MCP servers, skills, and shortcuts',
        keywords: ['settings', 'preferences', 'config', '设置', '偏好'],
        shortcut: formatBinding(bindings['open-settings']),
      },
      {
        id: 'open-year-in-review',
        title: t('{{year}} Year in Review', { year: reviewYear }),
        description: 'Interactive AI story, yearly coding footprint & share posters',
        keywords: [
          'year in review',
          'wrapped',
          'annual',
          '年度总结',
          '年度回顾',
          String(reviewYear),
        ],
      },
    ],
    [bindings, reviewYear, t]
  );

  const actionHits = useMemo(
    () =>
      effectiveQuery || activeCategory === 'actions'
        ? searchActionEntries(actionEntries, effectiveQuery, { translate: (text) => t(text) })
        : [],
    [actionEntries, activeCategory, effectiveQuery, t]
  );

  const recentBrowsers = useMemo(() => recentBrowserTabs(browserTabs), [browserTabs]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onOpenChange(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onOpenChange, open]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setScope('all');
      setCategory('all');
      setSelectedKey(null);
      setCold(undefined);
      setColdLoading(false);
      setFileResult(undefined);
      return;
    }
    void window.electronAPI.browser
      .listSearchableTabs()
      .then((tabs) => setBrowserTabs(tabs.filter((tab) => !botBrowserChatId(tab.conversationId))))
      .catch(() => {
        setBrowserTabs([]);
      });
    void window.electronAPI.sshConnections
      .list()
      .then((list) => {
        setSshConnections(list.map((item) => ({ id: item.id, name: item.name })));
      })
      .catch(() => {
        setSshConnections([]);
      });
  }, [open]);

  useEffect(() => {
    if (!open || !effectiveQuery || !currentProjectId) {
      setColdLoading(false);
      return;
    }
    let cancelled = false;
    setColdLoading(true);
    const timer = window.setTimeout(() => {
      const excludeConversationIds = hotConversationIdsKey ? hotConversationIdsKey.split('\0') : [];
      void window.electronAPI.workspaceSearch
        .query({
          query: effectiveQuery,
          currentProjectId,
          scope,
          ...(excludeConversationIds.length > 0 ? { excludeConversationIds } : {}),
        })
        .then((result) => {
          if (!cancelled) {
            setCold({ key: coldKey, hits: result.hits });
            setColdLoading(false);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setCold({ key: coldKey, hits: [] });
            setColdLoading(false);
          }
        });
    }, 80);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [coldKey, currentProjectId, effectiveQuery, hotConversationIdsKey, open, scope]);

  useEffect(() => {
    if (!open || !effectiveQuery || !currentProjectId || !window.electronAPI.workspaceFiles) {
      setFileResult(undefined);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void window.electronAPI.workspaceFiles
        .search({
          conversationId: activeId ?? '',
          projectId: currentProjectId,
          query: effectiveQuery,
          mode: 'names',
        })
        .then((result) => {
          if (!cancelled) {
            setFileResult({
              key: fileKey,
              hits: result.ok && result.mode === 'names' ? result.hits : [],
            });
          }
        })
        .catch(() => {
          if (!cancelled) setFileResult({ key: fileKey, hits: [] });
        });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeId, currentProjectId, effectiveQuery, fileKey, open]);

  const hits = useMemo(
    () => mergeWorkspaceHits(docs, hotHits, coldHits, effectiveQuery, { currentProjectId, scope }),
    [coldHits, currentProjectId, docs, effectiveQuery, hotHits, scope]
  );

  const conversationHits = useMemo(() => hits.filter((hit) => !hit.sideQuestionParentId), [hits]);
  const sideQuestionHits = useMemo(
    () => hits.filter((hit) => Boolean(hit.sideQuestionParentId)),
    [hits]
  );

  const openHit = (
    hit: Pick<
      WorkspaceSearchHit,
      | 'conversationId'
      | 'parentConversationId'
      | 'coworkerId'
      | 'sideQuestionParentId'
      | 'field'
      | 'snippet'
    > & { title?: string }
  ) => {
    const sessions = useSessionsStore.getState();
    const target = sessions.conversations[hit.conversationId];
    const sideParentId = hit.sideQuestionParentId ?? target?.btwParentId;
    if (sideParentId && sessions.conversations[sideParentId]) {
      sessions.selectConversation(sideParentId);
      openSideQuestionTab(sideParentId, hit.conversationId, { title: hit.title });
      onOpenChange(false);
      return;
    }
    const parentId = hit.parentConversationId ?? target?.parentId;
    if (parentId && sessions.conversations[parentId]) {
      sessions.selectConversation(parentId);
      sessions.selectTab(parentId, hit.coworkerId ?? hit.conversationId);
    } else {
      sessions.selectConversation(hit.conversationId);
    }
    onOpenChange(false);
    if (hit.field === 'body' || hit.field === 'tool') {
      const token = query.trim().split(/\s+/).find(Boolean);
      if (token) window.setTimeout(() => requestOpenChatFind(token), 0);
    }
  };

  const openBrowser = (tab: BrowserSearchTab) => {
    const sessions = useSessionsStore.getState();
    const target = sessions.conversations[tab.conversationId];
    const parentId = target?.parentId;
    if (parentId && sessions.conversations[parentId]) {
      sessions.selectConversation(parentId);
      sessions.selectTab(parentId, tab.conversationId);
    } else {
      sessions.selectConversation(tab.conversationId);
    }
    addSidePanelBrowser({
      conversationId: tab.conversationId,
      tabId: tab.tabId,
      title: tab.title || t('Browser'),
    });
    onOpenChange(false);
  };

  const openSetting = (entry: SettingsSearchEntry) => {
    openSettings({
      category: entry.category as import('@shared/settingsDeepLink').SettingsCategory,
      rowId: entry.id,
    });
    onOpenChange(false);
  };

  const openProject = (projectId: string) => {
    const sessions = useSessionsStore.getState();
    const latest = projectPrimaryConversations(Object.values(sessions.conversations), projectId)[0];
    if (!latest) {
      void sessions.newConversation(projectId);
    } else {
      const parent = latest.parentId ? sessions.conversations[latest.parentId] : undefined;
      if (parent && !parent.archived) {
        sessions.selectConversation(parent.id);
        sessions.selectTab(parent.id, latest.id);
      } else {
        sessions.selectConversation(latest.id);
      }
    }
    onOpenChange(false);
  };

  const openFile = (relativePath: string) => {
    const targetConvId =
      activeId ??
      projectPrimaryConversations(
        Object.values(useSessionsStore.getState().conversations),
        currentProjectId
      )[0]?.id;
    if (targetConvId) openSidePanelFile(targetConvId, relativePath);
    onOpenChange(false);
  };

  const runAction = (actionId: string) => {
    if (actionId === 'new-conversation') {
      if (currentProjectId) void useSessionsStore.getState().newConversation(currentProjectId);
      onOpenChange(false);
      return;
    }
    if (actionId === 'open-settings') {
      openSettings();
      onOpenChange(false);
      return;
    }
    if (actionId === 'open-year-in-review') {
      openYearInReview(reviewYear);
      onOpenChange(false);
    }
  };

  const totalCount =
    hits.length +
    fileHits.length +
    projectHits.length +
    browserHits.length +
    settingsHits.length +
    actionHits.length;
  const categoryCount = (id: GlobalSearchCategory): number => {
    if (id === 'all') return totalCount;
    if (id === 'conversations') return hits.length;
    if (id === 'files') return fileHits.length;
    if (id === 'projects') return projectHits.length;
    if (id === 'browser') return browserHits.length;
    if (id === 'settings') return settingsHits.length;
    return actionHits.length;
  };
  const showResults = hasQuery || activeCategory !== 'all';
  const activeCount =
    activeCategory === 'conversations' && !effectiveQuery
      ? recent.length
      : categoryCount(activeCategory);
  const showColdLoading =
    coldLoading && (activeCategory === 'all' || activeCategory === 'conversations');
  const empty = showResults && activeCount === 0 && !showColdLoading;

  const closeOnEscape = (event: ReactKeyboardEvent | KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    onOpenChange(false);
  };

  const beginResize = (event: ReactMouseEvent<HTMLDivElement>, edge: SearchDialogResizeEdge) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    dragCleanupRef.current?.();
    const startSize = resolveSearchDialogSize(preferredSize, readViewport());
    const startX = event.clientX;
    const startY = event.clientY;
    let latest: SearchDialogSize | null = null;
    function detach() {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      dragCleanupRef.current = null;
    }
    function finish() {
      detach();
      if (latest) writeStoredSearchDialogSize(latest);
      setActiveResizeEdge(null);
    }
    function onMove(moveEvent: MouseEvent) {
      if (!latest) setActiveResizeEdge(edge);
      latest = resizeSearchDialogSize(
        startSize,
        { dx: moveEvent.clientX - startX, dy: moveEvent.clientY - startY },
        edge,
        readViewport()
      );
      setPreferredSize(latest);
    }
    function onUp() {
      finish();
    }
    dragCleanupRef.current = () => {
      detach();
      if (latest) writeStoredSearchDialogSize(latest);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  };

  const resetSize = () => {
    setPreferredSize({ ...SEARCH_DIALOG_DEFAULT_SIZE });
    writeStoredSearchDialogSize(SEARCH_DIALOG_DEFAULT_SIZE);
  };

  const selectCategory = (id: GlobalSearchCategory) => {
    setCategory(id);
    if (parsedQuery.prefix) setQuery(parsedQuery.cleanQuery);
    setSelectedKey(null);
  };

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      closeOnEscape(event);
      return;
    }
    if (event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      setScope((current) => cycleWorkspaceSearchScope(current, event.shiftKey));
      setSelectedKey(null);
      return;
    }
    // 输入框为空时 ←/→ 切分类；有输入时保留光标移动（Cmd/Ctrl/Alt + ←/→ 也是光标导航）
    if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && query.length === 0) {
      event.preventDefault();
      const delta = event.key === 'ArrowLeft' ? -1 : 1;
      const base = parsedQuery.forcedCategory ?? category;
      const index = CATEGORY_TABS.findIndex((tab) => tab.id === base);
      const next =
        CATEGORY_TABS[(index + delta + CATEGORY_TABS.length) % CATEGORY_TABS.length]?.id ?? 'all';
      selectCategory(next);
      return;
    }
    // Cmd/Ctrl + 1..7 一键直达对应分类
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
      const digit = Number(event.key);
      if (digit >= 1 && digit <= CATEGORY_TABS.length) {
        const target = CATEGORY_TABS[digit - 1];
        if (target) {
          event.preventDefault();
          selectCategory(target.id);
        }
      }
    }
  };

  const now = Date.now();
  const projectNameOf = (projectId: string) => {
    const project = projects.find((item) => item.id === projectId);
    return project ? projectDisplayName(project) : '';
  };
  const metaOf = (projectId: string, at?: number) =>
    [projectNameOf(projectId), at ? formatRelativeTime(at, locale, now) : '']
      .filter(Boolean)
      .join(' · ');
  const statusBadges = (current?: boolean, archived?: boolean) => (
    <>
      {current && (
        <Badge size="sm" className="bg-brand/10 text-brand">
          {t('Current')}
        </Badge>
      )}
      {archived && (
        <Badge variant="outline" size="sm">
          {t('Archived')}
        </Badge>
      )}
    </>
  );

  const hitRow = (hit: WorkspaceSearchHit) => {
    const conversation = conversations[hit.conversationId];
    const sideParentId = hit.sideQuestionParentId ?? conversation?.btwParentId;
    const parentId = hit.parentConversationId ?? conversation?.parentId ?? sideParentId;
    let icon: LucideIcon = MessageCircle;
    if (sideParentId) icon = MessageCircleQuestion;
    else if (parentId) icon = conversation?.child?.mode === 'task' ? Zap : Bot;
    const title =
      hit.title ||
      conversation?.child?.agentInstanceName ||
      conversation?.coworkerName ||
      (sideParentId ? t('Side Question') : t('New conversation'));
    const parentTitle = parentId
      ? conversations[parentId]?.title || t('New conversation')
      : undefined;
    const detail =
      hit.field === 'body' || hit.field === 'tool' || hit.field === 'id'
        ? hit.snippet.replace(/\s+/g, ' ').trim()
        : '';
    return (
      <ResultRow
        icon={icon}
        title={
          <>
            {parentTitle && <span className="text-muted-foreground">{parentTitle} › </span>}
            <Highlighted text={title} query={effectiveQuery} />
          </>
        }
        badges={statusBadges(hit.isCurrent, hit.archived)}
        detail={detail && <Highlighted text={detail} query={effectiveQuery} />}
        meta={metaOf(
          hit.projectId,
          conversation ? conversationActivityAt(conversation) : undefined
        )}
      />
    );
  };

  const browserItem = (tab: BrowserSearchTab, key: string) => (
    <CommandItem
      key={key}
      value={key}
      className="gap-2.5"
      onPointerEnter={() => setSelectedKey(key)}
      onFocus={() => setSelectedKey(key)}
      onClick={() => openBrowser(tab)}
    >
      <ResultRow
        icon={Globe}
        title={<Highlighted text={tab.title || tab.url} query={effectiveQuery} />}
        meta={hostOf(tab.url)}
      />
    </CommandItem>
  );

  const recentConversationItem = (conversation: (typeof recent)[number]) => {
    const key = `recent-${conversation.id}`;
    return (
      <CommandItem
        key={conversation.id}
        value={key}
        className="gap-2.5"
        onPointerEnter={() => setSelectedKey(key)}
        onFocus={() => setSelectedKey(key)}
        onClick={() =>
          openHit({
            conversationId: conversation.id,
            field: 'title',
            snippet: conversation.title,
          })
        }
      >
        <ResultRow
          icon={MessageCircle}
          title={conversation.title || t('New conversation')}
          badges={statusBadges(conversation.id === activeId, conversation.archived)}
          meta={metaOf(conversation.projectId, conversationActivityAt(conversation))}
        />
      </CommandItem>
    );
  };

  const previewTargets = (() => {
    const map = new Map<string, WorkspaceSearchPreviewTarget>();
    const order: string[] = [];
    const push = (target: WorkspaceSearchPreviewTarget) => {
      if (map.has(target.key)) return;
      map.set(target.key, target);
      order.push(target.key);
    };
    const pushRecentConversation = (conversation: (typeof recent)[number]) => {
      const key = `recent-${conversation.id}`;
      const project = projects.find((item) => item.id === conversation.projectId);
      push({
        kind: 'conversation',
        key,
        hit: {
          conversationId: conversation.id,
          projectId: conversation.projectId,
          title: conversation.title,
          field: 'title',
          snippet: '',
          isCurrent: conversation.id === activeId,
          archived: conversation.archived,
        },
        projectName: projectNameOf(conversation.projectId),
        projectPath: conversation.worktree?.path ?? project?.path,
        secretarySession: project?.kind === 'secretary',
        lastActiveAt: conversationActivityAt(conversation),
        messages: conversation.messages,
        onOpen: () =>
          openHit({
            conversationId: conversation.id,
            field: 'title',
            snippet: conversation.title,
          }),
      });
    };

    if (!hasQuery && activeCategory === 'all') {
      for (const conversation of recent) {
        pushRecentConversation(conversation);
      }
      for (const tab of recentBrowsers) {
        push({
          kind: 'browser',
          key: `recent-browser-${tab.tabId}`,
          tab,
          onOpen: () => openBrowser(tab),
        });
      }
      for (const action of actionEntries) {
        push({
          kind: 'action',
          key: `action-${action.id}`,
          action,
          onOpen: () => runAction(action.id),
        });
      }
      return { map, order };
    }
    if (!effectiveQuery && activeCategory === 'conversations') {
      for (const conversation of recent) pushRecentConversation(conversation);
    }

    for (const hit of hits) {
      const conversation = conversations[hit.conversationId];
      const parentId =
        hit.parentConversationId ??
        conversation?.parentId ??
        hit.sideQuestionParentId ??
        conversation?.btwParentId;
      const key = `conv-${hit.conversationId}-${hit.field}`;
      const project = projects.find((item) => item.id === hit.projectId);
      push({
        kind: 'conversation',
        key,
        hit,
        projectName: projectNameOf(hit.projectId),
        projectPath: conversation?.worktree?.path ?? project?.path,
        secretarySession: project?.kind === 'secretary',
        lastActiveAt: conversation ? conversationActivityAt(conversation) : undefined,
        parentTitle: parentId ? conversations[parentId]?.title || t('New conversation') : undefined,
        messages: conversation ? sideQuestionOwnMessages(conversation) : undefined,
        btwBoundaryIndex: conversation?.btwBoundaryIndex,
        onOpen: () => openHit(hit),
      });
    }
    for (const file of fileHits) {
      push({
        kind: 'file',
        key: `file-${file.relativePath}`,
        file,
        projectName: projectNameOf(currentProjectId),
        onOpen: () => openFile(file.relativePath),
      });
    }
    for (const project of projectHits) {
      const projectConvs = projectPrimaryConversations(Object.values(conversations), project.id);
      const latest = projectConvs[0];
      push({
        kind: 'project',
        key: `project-${project.id}`,
        project,
        sessionsCount: projectConvs.length,
        latestTitle: latest?.title || (latest ? t('New conversation') : undefined),
        latestAt: latest ? conversationActivityAt(latest) : undefined,
        onOpen: () => openProject(project.id),
      });
    }
    for (const tab of browserHits) {
      push({
        kind: 'browser',
        key: `browser-${tab.tabId}`,
        tab,
        onOpen: () => openBrowser(tab),
      });
    }
    for (const entry of settingsHits) {
      push({
        kind: 'setting',
        key: `settings-${entry.id}`,
        entry,
        onOpen: () => openSetting(entry),
      });
    }
    for (const action of actionHits) {
      push({
        kind: 'action',
        key: `action-${action.id}`,
        action,
        onOpen: () => runAction(action.id),
      });
    }
    return { map, order };
  })();

  const topHitKeys = useMemo(() => {
    if (!hasQuery || activeCategory !== 'all' || !effectiveQuery) return [];
    const candidates: Array<{ key: string; score: number }> = [];
    for (const hit of hits.slice(0, 6)) {
      candidates.push({
        key: `conv-${hit.conversationId}-${hit.field}`,
        score: hit.score ?? 60,
      });
    }
    for (const file of fileHits.slice(0, 3)) {
      candidates.push({ key: `file-${file.relativePath}`, score: 110 });
    }
    for (const project of projectHits.slice(0, 3)) {
      candidates.push({ key: `project-${project.id}`, score: 112 });
    }
    for (const entry of settingsHits.slice(0, 3)) {
      candidates.push({ key: `settings-${entry.id}`, score: 108 });
    }
    for (const action of actionHits.slice(0, 2)) {
      candidates.push({ key: `action-${action.id}`, score: 105 });
    }
    for (const tab of browserHits.slice(0, 2)) {
      candidates.push({ key: `browser-${tab.tabId}`, score: 86 });
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates.slice(0, TOP_HITS_LIMIT).map((c) => c.key);
  }, [
    actionHits,
    activeCategory,
    browserHits,
    effectiveQuery,
    fileHits,
    hasQuery,
    hits,
    projectHits,
    settingsHits,
  ]);

  const topHitKeySet = useMemo(() => new Set(topHitKeys), [topHitKeys]);

  const scopeRelevant = activeCategory === 'all' || activeCategory === 'conversations';
  const prefixLabel =
    parsedQuery.prefix === '>'
      ? `${t('Actions')} >`
      : parsedQuery.prefix === '@'
        ? `${t('Files')} @`
        : parsedQuery.prefix === '#'
          ? `${t('Settings')} #`
          : null;

  const scopeChip = (
    <div className="flex shrink-0 items-center gap-1.5">
      {prefixLabel && (
        <span className="rounded-md border border-brand/30 bg-brand/10 px-1.5 py-0.5 font-medium text-brand text-[11px]">
          {prefixLabel}
        </span>
      )}
      {query.length > 0 && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={t('Clear')}
          className="flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          onClick={() => {
            setQuery('');
            setCategory('all');
            setSelectedKey(null);
          }}
        >
          <X className="size-3.5" />
        </button>
      )}
      <button
        type="button"
        tabIndex={-1}
        data-search-scope={scope}
        title={t('Switch scope')}
        className={`flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2 text-muted-foreground text-xs transition-colors hover:bg-accent hover:text-foreground ${
          scopeRelevant ? '' : 'opacity-45'
        }`}
        onPointerDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setScope((current) => cycleWorkspaceSearchScope(current, event.shiftKey));
          setSelectedKey(null);
        }}
      >
        {t(SCOPE_LABELS[scope])}
        <Kbd className="h-4 min-w-4 text-[10px]">⇥</Kbd>
      </button>
    </div>
  );

  const renderTopHitRow = (key: string) => {
    const target = previewTargets.map.get(key);
    if (!target) return null;
    if (target.kind === 'conversation') {
      return (
        <CommandItem
          key={`top-${key}`}
          value={key}
          className="gap-2.5"
          onPointerEnter={() => setSelectedKey(key)}
          onFocus={() => setSelectedKey(key)}
          onClick={target.onOpen}
        >
          {hitRow(target.hit)}
        </CommandItem>
      );
    }
    if (target.kind === 'file') {
      return (
        <CommandItem
          key={`top-${key}`}
          value={key}
          className="gap-2.5"
          onPointerEnter={() => setSelectedKey(key)}
          onFocus={() => setSelectedKey(key)}
          onClick={target.onOpen}
        >
          <ResultRow
            icon={FileText}
            title={<Highlighted text={target.file.name} query={effectiveQuery} />}
            badges={
              <Badge size="sm" variant="outline">
                {t('Files')}
              </Badge>
            }
            meta={<Highlighted text={target.file.relativePath} query={effectiveQuery} />}
          />
        </CommandItem>
      );
    }
    if (target.kind === 'project') {
      return (
        <CommandItem
          key={`top-${key}`}
          value={key}
          className="gap-2.5"
          onPointerEnter={() => setSelectedKey(key)}
          onFocus={() => setSelectedKey(key)}
          onClick={target.onOpen}
        >
          <ResultRow
            icon={Folder}
            title={<Highlighted text={projectDisplayName(target.project)} query={effectiveQuery} />}
            badges={
              <Badge size="sm" variant="outline">
                {t('Projects')}
              </Badge>
            }
            meta={<Highlighted text={target.project.path} query={effectiveQuery} />}
          />
        </CommandItem>
      );
    }
    if (target.kind === 'setting') {
      return (
        <CommandItem
          key={`top-${key}`}
          value={key}
          className="gap-2.5"
          onPointerEnter={() => setSelectedKey(key)}
          onFocus={() => setSelectedKey(key)}
          onClick={target.onOpen}
        >
          <ResultRow
            icon={SettingsIcon}
            title={<Highlighted text={t(target.entry.title)} query={effectiveQuery} />}
            badges={
              <Badge size="sm" variant="outline">
                {t('Settings')}
              </Badge>
            }
            meta={settingsEntryPath(target.entry, t)}
          />
        </CommandItem>
      );
    }
    if (target.kind === 'action') {
      return (
        <CommandItem
          key={`top-${key}`}
          value={key}
          className="gap-2.5"
          onPointerEnter={() => setSelectedKey(key)}
          onFocus={() => setSelectedKey(key)}
          onClick={target.onOpen}
        >
          <ResultRow
            icon={Zap}
            title={<Highlighted text={t(target.action.title)} query={effectiveQuery} />}
            badges={
              <Badge size="sm" variant="outline">
                {t('Actions')}
              </Badge>
            }
          />
          {target.action.shortcut && <CommandShortcut>{target.action.shortcut}</CommandShortcut>}
        </CommandItem>
      );
    }
    return browserItem(target.tab, key);
  };

  const visibleConvHits =
    activeCategory === 'all'
      ? conversationHits
          .filter((h) => !topHitKeySet.has(`conv-${h.conversationId}-${h.field}`))
          .slice(0, ALL_VIEW_GROUP_LIMIT)
      : activeCategory === 'conversations'
        ? conversationHits
        : [];
  const visibleSideQuestionHits =
    activeCategory === 'all'
      ? sideQuestionHits
          .filter((h) => !topHitKeySet.has(`conv-${h.conversationId}-${h.field}`))
          .slice(0, ALL_VIEW_GROUP_LIMIT)
      : activeCategory === 'conversations'
        ? sideQuestionHits
        : [];
  const visibleFileHits =
    activeCategory === 'all'
      ? fileHits
          .filter((f) => !topHitKeySet.has(`file-${f.relativePath}`))
          .slice(0, ALL_VIEW_GROUP_LIMIT)
      : activeCategory === 'files'
        ? fileHits
        : [];
  const visibleProjectHits =
    activeCategory === 'all'
      ? projectHits
          .filter((p) => !topHitKeySet.has(`project-${p.id}`))
          .slice(0, ALL_VIEW_GROUP_LIMIT)
      : activeCategory === 'projects'
        ? projectHits
        : [];
  const visibleBrowserHits =
    activeCategory === 'all'
      ? browserHits
          .filter((b) => !topHitKeySet.has(`browser-${b.tabId}`))
          .slice(0, ALL_VIEW_GROUP_LIMIT)
      : activeCategory === 'browser'
        ? browserHits
        : [];
  const visibleSettingHits =
    activeCategory === 'all'
      ? settingsHits
          .filter((s) => !topHitKeySet.has(`settings-${s.id}`))
          .slice(0, ALL_VIEW_GROUP_LIMIT)
      : activeCategory === 'settings'
        ? settingsHits
        : [];
  const visibleActionHits =
    activeCategory === 'all'
      ? actionHits.filter((a) => !topHitKeySet.has(`action-${a.id}`)).slice(0, ALL_VIEW_GROUP_LIMIT)
      : activeCategory === 'actions'
        ? actionHits
        : [];

  const visibleOrder: string[] = [];
  if (!hasQuery && activeCategory === 'all') {
    for (const conversation of recent) visibleOrder.push(`recent-${conversation.id}`);
    for (const tab of recentBrowsers) visibleOrder.push(`recent-browser-${tab.tabId}`);
    for (const action of actionEntries) visibleOrder.push(`action-${action.id}`);
  } else {
    visibleOrder.push(...topHitKeys);
    if (!effectiveQuery && activeCategory === 'conversations') {
      for (const conversation of recent) visibleOrder.push(`recent-${conversation.id}`);
    }
    for (const hit of visibleConvHits) visibleOrder.push(`conv-${hit.conversationId}-${hit.field}`);
    for (const hit of visibleSideQuestionHits) {
      visibleOrder.push(`conv-${hit.conversationId}-${hit.field}`);
    }
    for (const file of visibleFileHits) visibleOrder.push(`file-${file.relativePath}`);
    for (const project of visibleProjectHits) visibleOrder.push(`project-${project.id}`);
    for (const tab of visibleBrowserHits) visibleOrder.push(`browser-${tab.tabId}`);
    for (const entry of visibleSettingHits) visibleOrder.push(`settings-${entry.id}`);
    for (const action of visibleActionHits) visibleOrder.push(`action-${action.id}`);
  }
  const visibleKeySet = new Set(visibleOrder);
  const activePreviewKey =
    selectedKey && visibleKeySet.has(selectedKey) ? selectedKey : (visibleOrder[0] ?? null);
  const activePreviewTarget = activePreviewKey
    ? (previewTargets.map.get(activePreviewKey) ?? null)
    : null;

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange}>
      <CommandDialogPopup
        viewportClassName="justify-center p-4 sm:p-4"
        className="workspace-search-dialog max-h-[calc(100vh-2rem)] max-w-[calc(100vw-2rem)]"
        style={{ width: dialogSize.width, height: dialogSize.height }}
        onKeyDown={closeOnEscape}
        decorations={
          open ? (
            <SearchDialogResizeHandles
              size={dialogSize}
              viewport={viewport}
              activeEdge={activeResizeEdge}
              onStart={beginResize}
              onReset={resetSize}
            />
          ) : null
        }
      >
        <Command
          onItemHighlighted={(value) => {
            if (typeof value === 'string') setSelectedKey(value);
          }}
        >
          <CommandInput
            placeholder={t('Search conversations, projects, browser tabs, settings…')}
            value={query}
            onChange={(event) => {
              setQuery(event.currentTarget.value);
              setSelectedKey(null);
            }}
            onKeyDown={onInputKeyDown}
            endAddon={scopeChip}
          />
          <div className="flex items-center gap-1 overflow-x-auto border-border border-t bg-muted/25 px-3 py-1.5">
            {CATEGORY_TABS.map((tab) => {
              const active = activeCategory === tab.id;
              const count = effectiveQuery.length > 0 ? categoryCount(tab.id) : null;
              return (
                <button
                  key={tab.id}
                  type="button"
                  tabIndex={-1}
                  aria-pressed={active}
                  onClick={() => selectCategory(tab.id)}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs transition-colors ${
                    active
                      ? 'border-border bg-popover font-medium text-foreground shadow-2xs'
                      : 'border-transparent text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                >
                  <span>{t(tab.label)}</span>
                  {count !== null && (
                    <span className={active ? 'text-[11px] text-brand' : 'text-[11px] opacity-70'}>
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <CommandPanel className="flex min-h-0 flex-1 flex-row overflow-hidden">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col sm:flex-[0_0_47%] sm:border-border sm:border-r">
              {empty && (
                <CommandEmpty>
                  {t('No matching results')}
                  {scope !== 'all-including-archived' && (
                    <span className="mt-2 flex items-center justify-center gap-1.5 text-xs">
                      <Kbd>⇥</Kbd>
                      {t(scope === 'project' ? 'Search all projects' : 'Include archived')}
                    </span>
                  )}
                </CommandEmpty>
              )}
              {showResults && activeCount === 0 && showColdLoading && (
                <div className="py-8 text-center text-muted-foreground text-xs">
                  {t('Searching history…')}
                </div>
              )}
              <CommandList className="min-h-0 flex-1">
                {!showResults && (
                  <>
                    {recent.length > 0 && (
                      <CommandGroup>
                        <CommandGroupLabel>{t('Recent')}</CommandGroupLabel>
                        {recent.map((conversation) => recentConversationItem(conversation))}
                      </CommandGroup>
                    )}
                    {recentBrowsers.length > 0 && (
                      <CommandGroup>
                        <CommandGroupLabel>{t('Browser')}</CommandGroupLabel>
                        {recentBrowsers.map((tab) =>
                          browserItem(tab, `recent-browser-${tab.tabId}`)
                        )}
                      </CommandGroup>
                    )}
                    <CommandGroup>
                      <CommandGroupLabel>{t('Actions')}</CommandGroupLabel>
                      {actionEntries.map((action) => {
                        const key = `action-${action.id}`;
                        const Icon =
                          action.id === 'new-conversation'
                            ? Plus
                            : action.id === 'open-settings'
                              ? SettingsIcon
                              : Sparkles;
                        return (
                          <CommandItem
                            key={action.id}
                            value={key}
                            className="gap-2.5"
                            onPointerEnter={() => setSelectedKey(key)}
                            onFocus={() => setSelectedKey(key)}
                            onClick={() => runAction(action.id)}
                          >
                            <ResultRow icon={Icon} title={t(action.title)} />
                            {action.shortcut && (
                              <CommandShortcut>{action.shortcut}</CommandShortcut>
                            )}
                          </CommandItem>
                        );
                      })}
                    </CommandGroup>
                  </>
                )}
                {showResults &&
                  !effectiveQuery &&
                  activeCategory === 'conversations' &&
                  recent.length > 0 && (
                    <CommandGroup>
                      <CommandGroupLabel>{t('Recent')}</CommandGroupLabel>
                      {recent.map((conversation) => recentConversationItem(conversation))}
                    </CommandGroup>
                  )}
                {showResults && topHitKeys.length > 0 && (
                  <CommandGroup>
                    <CommandGroupLabel>{t('Top hits')}</CommandGroupLabel>
                    {topHitKeys.map(renderTopHitRow)}
                  </CommandGroup>
                )}
                {showResults && visibleConvHits.length > 0 && (
                  <CommandGroup>
                    <div className="flex items-center justify-between pr-2">
                      <CommandGroupLabel>{t('Conversations')}</CommandGroupLabel>
                      {activeCategory === 'all' &&
                        conversationHits.length > visibleConvHits.length && (
                          <button
                            type="button"
                            tabIndex={-1}
                            onClick={() => selectCategory('conversations')}
                            className="text-[11px] text-brand hover:underline"
                          >
                            {t('View all {{count}}', { count: conversationHits.length })}
                          </button>
                        )}
                    </div>
                    {visibleConvHits.map((hit) => {
                      const key = `conv-${hit.conversationId}-${hit.field}`;
                      return (
                        <CommandItem
                          key={`${hit.conversationId}-${hit.field}`}
                          value={key}
                          className="gap-2.5"
                          onPointerEnter={() => setSelectedKey(key)}
                          onFocus={() => setSelectedKey(key)}
                          onClick={() => openHit(hit)}
                        >
                          {hitRow(hit)}
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                )}
                {showResults && visibleSideQuestionHits.length > 0 && (
                  <CommandGroup>
                    <div className="flex items-center justify-between pr-2">
                      <CommandGroupLabel>{t('Side Questions')}</CommandGroupLabel>
                      {activeCategory === 'all' &&
                        sideQuestionHits.length > visibleSideQuestionHits.length && (
                          <button
                            type="button"
                            tabIndex={-1}
                            onClick={() => selectCategory('conversations')}
                            className="text-[11px] text-brand hover:underline"
                          >
                            {t('View all {{count}}', { count: sideQuestionHits.length })}
                          </button>
                        )}
                    </div>
                    {visibleSideQuestionHits.map((hit) => {
                      const key = `conv-${hit.conversationId}-${hit.field}`;
                      return (
                        <CommandItem
                          key={`sq-${hit.conversationId}-${hit.field}`}
                          value={key}
                          className="gap-2.5"
                          onPointerEnter={() => setSelectedKey(key)}
                          onFocus={() => setSelectedKey(key)}
                          onClick={() => openHit(hit)}
                        >
                          {hitRow(hit)}
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                )}
                {showResults && visibleFileHits.length > 0 && (
                  <CommandGroup>
                    <div className="flex items-center justify-between pr-2">
                      <CommandGroupLabel>{t('Files')}</CommandGroupLabel>
                      {activeCategory === 'all' && fileHits.length > visibleFileHits.length && (
                        <button
                          type="button"
                          tabIndex={-1}
                          onClick={() => selectCategory('files')}
                          className="text-[11px] text-brand hover:underline"
                        >
                          {t('View all {{count}}', { count: fileHits.length })}
                        </button>
                      )}
                    </div>
                    {visibleFileHits.map((file) => {
                      const key = `file-${file.relativePath}`;
                      return (
                        <CommandItem
                          key={file.relativePath}
                          value={key}
                          className="gap-2.5"
                          onPointerEnter={() => setSelectedKey(key)}
                          onFocus={() => setSelectedKey(key)}
                          onClick={() => openFile(file.relativePath)}
                        >
                          <ResultRow
                            icon={FileText}
                            title={<Highlighted text={file.name} query={effectiveQuery} />}
                            meta={<Highlighted text={file.relativePath} query={effectiveQuery} />}
                          />
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                )}
                {showResults && visibleProjectHits.length > 0 && (
                  <CommandGroup>
                    <CommandGroupLabel>{t('Projects')}</CommandGroupLabel>
                    {visibleProjectHits.map((project) => {
                      const key = `project-${project.id}`;
                      const title = projectDisplayName(project);
                      const alias = project.alias?.trim();
                      const detail =
                        alias && title !== project.name && project.name !== project.path
                          ? project.name
                          : undefined;
                      return (
                        <CommandItem
                          key={project.id}
                          value={key}
                          className="gap-2.5"
                          onPointerEnter={() => setSelectedKey(key)}
                          onFocus={() => setSelectedKey(key)}
                          onClick={() => openProject(project.id)}
                        >
                          <ResultRow
                            icon={Folder}
                            title={<Highlighted text={title} query={effectiveQuery} />}
                            detail={detail && <Highlighted text={detail} query={effectiveQuery} />}
                            meta={<Highlighted text={project.path} query={effectiveQuery} />}
                          />
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                )}
                {showResults && visibleBrowserHits.length > 0 && (
                  <CommandGroup>
                    <CommandGroupLabel>{t('Browser')}</CommandGroupLabel>
                    {visibleBrowserHits.map((tab) => browserItem(tab, `browser-${tab.tabId}`))}
                  </CommandGroup>
                )}
                {showResults && visibleSettingHits.length > 0 && (
                  <CommandGroup>
                    <CommandGroupLabel>{t('Settings')}</CommandGroupLabel>
                    {visibleSettingHits.map((entry) => {
                      const key = `settings-${entry.id}`;
                      return (
                        <CommandItem
                          key={entry.id}
                          value={key}
                          className="gap-2.5"
                          onPointerEnter={() => setSelectedKey(key)}
                          onFocus={() => setSelectedKey(key)}
                          onClick={() => openSetting(entry)}
                        >
                          <ResultRow
                            icon={SettingsIcon}
                            title={<Highlighted text={t(entry.title)} query={effectiveQuery} />}
                            detail={
                              entry.description && (
                                <Highlighted text={t(entry.description)} query={effectiveQuery} />
                              )
                            }
                            meta={settingsEntryPath(entry, t)}
                          />
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                )}
                {showResults && visibleActionHits.length > 0 && (
                  <CommandGroup>
                    <CommandGroupLabel>{t('Actions')}</CommandGroupLabel>
                    {visibleActionHits.map((action) => {
                      const key = `action-${action.id}`;
                      return (
                        <CommandItem
                          key={action.id}
                          value={key}
                          className="gap-2.5"
                          onPointerEnter={() => setSelectedKey(key)}
                          onFocus={() => setSelectedKey(key)}
                          onClick={() => runAction(action.id)}
                        >
                          <ResultRow
                            icon={Zap}
                            title={<Highlighted text={t(action.title)} query={effectiveQuery} />}
                            detail={
                              action.description && (
                                <Highlighted text={t(action.description)} query={effectiveQuery} />
                              )
                            }
                          />
                          {action.shortcut && <CommandShortcut>{action.shortcut}</CommandShortcut>}
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                )}
              </CommandList>
            </div>
            <WorkspaceSearchPreview target={activePreviewTarget} query={effectiveQuery} />
          </CommandPanel>
          <CommandFooter>
            <div className="flex items-center gap-4">
              <span className="flex items-center gap-1.5">
                <KbdGroup>
                  <Kbd>↑</Kbd>
                  <Kbd>↓</Kbd>
                </KbdGroup>
                {t('Navigate')}
              </span>
              <span className="flex items-center gap-1.5">
                <Kbd>↵</Kbd>
                {t('Open')}
              </span>
              <span className="flex items-center gap-1.5">
                <Kbd>⇥</Kbd>
                {t('Switch scope')}
              </span>
              <span className="flex items-center gap-1.5">
                <KbdGroup>
                  <Kbd>←</Kbd>
                  <Kbd>→</Kbd>
                </KbdGroup>
                {t('Switch category')}
              </span>
            </div>
            <span className="flex items-center gap-1.5">
              <Kbd>esc</Kbd>
              {t('Close')}
            </span>
          </CommandFooter>
        </Command>
      </CommandDialogPopup>
    </CommandDialog>
  );
}
