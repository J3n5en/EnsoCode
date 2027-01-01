import {
  type CollisionDetection,
  DndContext,
  PointerSensor,
  pointerWithin,
  rectIntersection,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { isMissingHandlerError } from '@shared/computer/remoteScreen';
import { motion, useMotionValue, useTransform } from 'framer-motion';
import {
  FoldHorizontal,
  Menu,
  PanelLeft,
  PanelLeftClose,
  PanelRight,
  Search,
  SquarePen,
  UnfoldHorizontal,
} from 'lucide-react';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { AppTransientDialogs } from '@/components/app/appTransientDialogs';
import { ChatAreaFrame } from '@/components/app/ChatAreaFrame';
import { HeaderSessionTabs } from '@/components/app/HeaderSessionTabs';
import { MemoryMigrationBanner } from '@/components/app/MemoryMigrationBanner';
import { ProjectDropOverlay } from '@/components/app/ProjectDropOverlay';
import { RestartWaitDialog, RestartWaitStrip } from '@/components/app/RestartWaitDialog';
import { TitleBar } from '@/components/app/TitleBar';
import { UpdateBanner } from '@/components/app/UpdateBanner';
import {
  type ShellChrome,
  ShellChromeContext,
  useWindowChromeKind,
} from '@/components/app/WindowChrome';
import { WinHelperUpgradeBanner } from '@/components/app/WinHelperUpgradeBanner';
import { ZoomBanner } from '@/components/app/ZoomBanner';
import { ModeSwitch } from '@/components/bots/ModeSwitch';
import { requestOpenChatFind } from '@/components/chat/ChatFindBar';
import { ChatView } from '@/components/chat/ChatView';
import {
  ingestComposerFiles,
  insertComposerImage,
  insertComposerText,
  requestFocusComposer,
  submitComposerPayload,
} from '@/components/chat/composerMentionBridge';
import { ResizeHandle } from '@/components/chat/ResizeHandle';
import { Sidebar } from '@/components/chat/Sidebar';
import { OauthCredentialBootstrap } from '@/components/oauth/OauthCredentialBootstrap';
import { RemoteScreenButton } from '@/components/remoteScreen/RemoteScreenButton';
import { ScreenLiveHost } from '@/components/remoteScreen/ScreenLiveHost';
import { sidePanelCoversMain } from '@/components/sidepanel/sidePanelCover';
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { addToast, ToastProvider } from '@/components/ui/toast';
import { UiStyleHost } from '@/components/ui-styles/UiStyleHost';
import { useYearInReviewBootstrap } from '@/components/yearInReview/SidebarYearInReviewNudge';
import { useAutoArchiveScan } from '@/hooks/useAutoArchiveScan';
import { useBackgroundImage } from '@/hooks/useBackgroundImage';
import { useDockBadge } from '@/hooks/useDockBadge';
import { settleProgress, useEdgeSwipe } from '@/hooks/useEdgeSwipe';
import { useGenerationStallTimeout } from '@/hooks/useGenerationStallTimeout';
import { useRecoverInterruptedTurns } from '@/hooks/useInterruptedSessionRecovery';
import { useOpenFolderRequests } from '@/hooks/useOpenFolderRequests';
import { isMobileViewport, useIsMobile, useViewportWidth } from '@/hooks/useViewport';
import { useWindowsWindowChrome } from '@/hooks/useWindowsWindowChrome';
import { useI18n } from '@/i18n';
import { clamp01 } from '@/lib/edgeSwipe';
import { effectiveKeybindings, eventToBinding, isEventInSidePanel } from '@/lib/keybindings';
import { bindMainSettingsRequests } from '@/lib/mainSettingsRequests';
import { easeOutLayout, springStandard } from '@/lib/motion';
import { openSecretary } from '@/lib/openSecretary';
import { isRemoteClient } from '@/lib/remoteClient';
import { bindRemoteSystemActions } from '@/lib/remoteSystemActions';
import { latestSecretaryConversation } from '@/lib/secretaryEntry';
import { bindSettingsHistory } from '@/lib/settingsHistory';
import { subscribeSidebarToggle } from '@/lib/sidebarToggle';
import {
  addSidePanelBtw,
  addSidePanelTerminal,
  closeActiveSidePanelTab,
} from '@/lib/sidePanelDock';
import { installInputActivityMonitor } from '@/lib/unsentDraft';
import { cn } from '@/lib/utils';
import {
  createViewTransition,
  prefersReducedMotion,
  type ViewSide,
  viewLayerState,
} from '@/lib/viewTransition';
import { useWorkspaceCovered } from '@/lib/workspaceCovered';
import { Z_INDEX } from '@/lib/z-index';
import { pluginCommands, runPluginCommand } from '@/plugins/commands';
import { prefillDraft } from '@/plugins/draftBridge';
import { resolvePluginKeybindings } from '@/plugins/keybindings';
import { PluginNotices } from '@/plugins/PluginNotices';
import { PluginUiHost } from '@/plugins/PluginUiHost';
import {
  closeSettings,
  openSettings,
  setSettingsMobileDetail,
  settingsHistoryDepth,
  toggleSettings,
  useAppViewStore,
  useSettingsOpen,
} from '@/stores/appView';
import { useBackgroundTasksView } from '@/stores/backgroundTasksView';
import { useBotsStore } from '@/stores/bots';
import {
  isBotModeActive,
  openBotNotification,
  showLocalCodeView,
  useAppModeStore,
  useBotModeActive,
} from '@/stores/bots/mode';
import { useRemoteNodesStore } from '@/stores/remoteNodes';
import { useRemoteScreenView } from '@/stores/remoteScreen';
import { useSecretaryStore } from '@/stores/secretary';
import { useSessionPeek } from '@/stores/sessionPeek';
import { useSessionsStore } from '@/stores/sessions';
import { runSessionClean } from '@/stores/sessions/storageClean';
import { useSettingsStore } from '@/stores/settings';
import { flushElectronPersist } from '@/stores/settings/storage';
import { bindSidePanelFullscreen, useSidePanelShown, useSidePanelStore } from '@/stores/sidePanel';
import { useYearInReviewStore } from '@/stores/yearInReview';

// 右面板含 dockview / xterm / diffs，手机首屏用不到，打开时再加载
const SidePanel = lazy(() =>
  import('@/components/sidepanel/SidePanel').then((m) => ({ default: m.SidePanel }))
);
const SettingsView = lazy(() =>
  import('@/components/settings/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const BotView = lazy(() =>
  import('@/components/bots/BotView').then((m) => ({ default: m.BotView }))
);
const BackgroundTasksPage = lazy(() =>
  import('@/components/backgroundTasks/BackgroundTasksPage').then((m) => ({
    default: m.BackgroundTasksPage,
  }))
);
const Onboarding = lazy(() =>
  import('@/components/onboarding/Onboarding').then((m) => ({ default: m.Onboarding }))
);
const UiStyleOnboarding = lazy(() =>
  import('@/components/onboarding/UiStyleOnboarding').then((m) => ({
    default: m.UiStyleOnboarding,
  }))
);
const SecretaryWelcome = lazy(() =>
  import('@/components/secretary/SecretaryWelcome').then((m) => ({
    default: m.SecretaryWelcome,
  }))
);

import {
  resolveSidePanelWidth,
  SIDE_PANEL_DEFAULT_WIDTH,
  SIDE_PANEL_GAP_WIDTH,
  SIDE_PANEL_HANDLE_WIDTH,
} from '@/stores/sidePanel/width';

/** 碰撞策略:光标所在的落点优先(否则会话行的大矩形会把置顶条/输入框让给重叠面积更大的项目块) */
const dndCollision: CollisionDetection = (args) => {
  const withPointer = pointerWithin(args);
  return withPointer.length > 0 ? withPointer : rectIntersection(args);
};

const WIDTH_KEY = 'enso-sidebar-width';
const COLLAPSED_KEY = 'enso-sidebar-collapsed';

function startNewConversation() {
  const sessions = useSessionsStore.getState();
  const active = sessions.activeId ? sessions.conversations[sessions.activeId] : null;
  const projectId = active?.projectId ?? useSettingsStore.getState().projects[0]?.id;
  if (projectId) void sessions.newConversation(projectId);
}

const TOOLBAR_BUTTON =
  'no-drag flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-[background-color,color,scale,transform] duration-150 hover:bg-muted hover:text-foreground active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100';
const MIN_WIDTH = 200;
const MAX_WIDTH = 420;

export default function App() {
  const onboarded = useSettingsStore((s) => s.onboarded);
  const uiStyleOnboarded = useSettingsStore((s) => s.uiStyleOnboarded);
  // 水合前 onboarded 恒为 false：浏览器版经隧道读设置要好几秒，不能先弹引导
  const settingsHydrated = useSyncExternalStore(
    (onChange) => useSettingsStore.persist?.onFinishHydration?.(onChange) ?? (() => {}),
    () => useSettingsStore.persist?.hasHydrated?.() ?? true
  );
  useBackgroundImage();
  useGenerationStallTimeout();
  useAutoArchiveScan();
  useRecoverInterruptedTurns();
  useOpenFolderRequests();
  useDockBadge();
  useYearInReviewBootstrap(settingsHydrated && onboarded);
  const yearInReviewOpen = useYearInReviewStore((s) => s.open);
  const [searchOpen, setSearchOpen] = useState(false);
  const [closeRequestId, setCloseRequestId] = useState<string | null>(null);
  useWindowsWindowChrome();
  const [width, setWidth] = useState(() => {
    const saved = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(saved) && saved >= MIN_WIDTH ? Math.min(saved, MAX_WIDTH) : 280;
  });
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSED_KEY) === '1');
  // 窄屏下侧栏是抽屉，与桌面折叠状态互不影响
  const isMobile = useIsMobile();
  const viewportWidth = useViewportWidth();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  const drawerWidth = Math.min(320, Math.round(viewportWidth * 0.85));
  // 抽屉开合进度 0..1：按钮/点遮罩走状态 effect，边缘手势直接跟手写入
  const leftProgress = useMotionValue(0);
  const drawerX = useTransform(leftProgress, (p) => `${(clamp01(p) - 1) * 105}%`);
  const backdropOpacity = useTransform(leftProgress, clamp01);
  const backdropVisibility = useTransform(leftProgress, (p) => (p > 0 ? 'visible' : 'hidden'));
  useEffect(() => {
    settleProgress(leftProgress, drawerOpen ? 1 : 0, springStandard);
  }, [drawerOpen, leftProgress]);
  useEffect(() => {
    if (!isMobile) setDrawerOpen(false);
  }, [isMobile]);
  useEffect(
    () =>
      useSessionsStore.subscribe((state, prev) => {
        if (state.activeId !== prev.activeId) setDrawerOpen(false);
      }),
    []
  );
  const { t } = useI18n();
  const chatWide = useSettingsStore((s) => s.chatWide);
  const glass = useSettingsStore((s) => s.uiStyle === 'liquid-glass');
  const activeConversationId = useSessionsStore((s) => s.activeId);
  const sideOpen = useSidePanelShown(activeConversationId);
  const rightProgress = useMotionValue(sideOpen ? 1 : 0);
  const sideWidth = useSidePanelStore(
    (s) => s.uiByConversation[activeConversationId ?? '']?.width ?? s.lastWidth
  );
  const sideFullscreen = useSidePanelStore((s) => s.fullscreen);
  const toggleSidePanel = useSidePanelStore((s) => s.toggleOpen);
  const botPanelOpen = useBotsStore((s) => s.panelOpen);
  const toggleBotPanel = useBotsStore((s) => s.togglePanel);
  useEffect(() => {
    if (sideFullscreen && !sideOpen) useSidePanelStore.getState().setFullscreen(false);
  }, [sideOpen, sideFullscreen]);
  // 全屏按会话记。挂载时补当前会话，读回本地状态和之后的切换再各补一次。
  useEffect(() => bindSidePanelFullscreen(), []);
  useEffect(() => {
    document.documentElement.classList.add('enso-main-shell');
    return () => document.documentElement.classList.remove('enso-main-shell');
  }, []);
  useEffect(() => window.electronAPI.app.onCloseRequest(setCloseRequestId), []);
  useEffect(
    () =>
      window.electronAPI.app.onFlushPersist((requestId) => {
        void flushElectronPersist().finally(() => {
          window.electronAPI.app.respondFlushPersist(requestId);
        });
      }),
    []
  );
  const respondClose = (action: 'cancel' | 'quit' | 'tray') => {
    const requestId = closeRequestId;
    if (!requestId) return;
    setCloseRequestId(null);
    window.electronAPI.app.respondCloseRequest(requestId, { action });
  };
  // 桌面折叠与窄屏抽屉是两套状态；⌘B 与 View 菜单都走这里
  const toggleSidebarView = useCallback(() => {
    // Bot 视图没有抽屉，窄屏也折叠它自己的侧栏
    if (isBotModeActive() || !isMobileViewport()) setCollapsed((v) => !v);
    // 抽屉遮罩层级高于设置页，设置打开时不能展开
    else if (!useAppViewStore.getState().settings) setDrawerOpen((v) => !v);
  }, []);
  // macOS 透明窗口的点击形状按已绘制内容缓存，侧栏折叠动画让顶栏按钮换位后
  // 命中区可能停在旧位置，按钮点上去没反应；动画结束后重算一次。
  const dragRegionTimers = useRef(new Set<number>());
  const refreshDragRegions = useCallback(() => {
    if (window.electronAPI.env.platform !== 'darwin') return;
    const timers = dragRegionTimers.current;
    const timer = window.setTimeout(() => {
      timers.delete(timer);
      void window.electronAPI.window.refreshDragRegions();
    }, 400);
    timers.add(timer);
  }, []);
  useEffect(() => {
    const timers = dragRegionTimers.current;
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);
  const toggleSidebar = useCallback(() => {
    toggleSidebarView();
    refreshDragRegions();
  }, [toggleSidebarView, refreshDragRegions]);
  useEffect(() => subscribeSidebarToggle(toggleSidebar), [toggleSidebar]);
  useEffect(() => window.electronAPI.window.onToggleSidebar(toggleSidebar), [toggleSidebar]);
  // 右侧面板:手柄在面板左缘,向左拖加宽;拖拽中暂停宽度 spring 动画防抖动
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const [sideResizing, setSideResizing] = useState(false);
  const resetSidebarWidth = useCallback(() => setWidth(280), []);
  const workspaceRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    localStorage.setItem(WIDTH_KEY, String(width));
  }, [width]);
  useEffect(() => {
    localStorage.setItem(COLLAPSED_KEY, collapsed ? '1' : '0');
  }, [collapsed]);

  useEffect(
    () =>
      window.electronAPI.resources.onSessionsCleanRequest(({ requestId, request }) => {
        void runSessionClean(request)
          .catch(() => 0)
          .then((removed) => window.electronAPI.resources.sessionsCleanDone(requestId, removed));
      }),
    []
  );

  // 正在打字/IME 组词时上报给 Main，避免自动更新中途重启打断输入
  useEffect(() => installInputActivityMonitor(), []);

  // 节点列表与可见层来自界面所在电脑：本机桌面，或以远程节点层跑在另一台桌面里（nodes: 交给那台的 main）
  useEffect(() => {
    const remote = window.electronAPI.remote;
    return remote && !remote.nativePlatform ? undefined : useRemoteNodesStore.getState().bind();
  }, []);
  const pairDialogOpen = useRemoteNodesStore((s) => s.pairDialogOpen);
  const sessionPeekOpen = useSessionPeek((s) => Boolean(s.conversationId));
  const botModeActive = useBotModeActive();
  const botModeEnabled = useSettingsStore((s) => s.botModeEnabled);
  const headerSessionTabsEnabled = useSettingsStore((s) => s.headerSessionTabs);
  const appMode = useAppModeStore((s) => s.mode);
  // 关闭实验开关：回到 Code（设置未水合前 botModeEnabled 恒为 false，不能据此回退）
  useEffect(() => {
    const hydrated = useSettingsStore.persist?.hasHydrated?.() ?? true;
    if (appMode === 'bot' && hydrated && !botModeEnabled) {
      useAppModeStore.getState().setMode('code');
    }
  }, [appMode, botModeEnabled]);

  // Bot 模式开关打开即常驻订阅：Code 模式下也要实时计数待处理，并响应通知点击跳转
  useEffect(() => {
    if (!botModeEnabled) return;
    const unbind = useBotsStore.getState().bind();
    const offOpen = window.electronAPI.bots.onEvent((event) => {
      if (event.kind === 'open') void openBotNotification(event);
    });
    return () => {
      unbind();
      offOpen();
    };
  }, [botModeEnabled]);

  // 秘书开关打开即常驻订阅：聊天里的确认卡片与工作台读同一份 Main 状态
  const secretaryEnabled = useSettingsStore((s) => s.secretaryEnabled);
  const secretaryWelcomeOpen = useSecretaryStore((s) => s.welcomeOpen);
  const backgroundTasksOpen = useBackgroundTasksView((s) => s.open);
  useEffect(
    () => (secretaryEnabled ? useSecretaryStore.getState().bind() : undefined),
    [secretaryEnabled]
  );

  // Code 会话通知点击：在 Bot 模式时先切回 Code，会话由 sessions store 选中
  useEffect(
    () =>
      window.electronAPI.agent.onFocusSession((sessionId) => {
        if (useSessionsStore.getState().conversations[sessionId]) showLocalCodeView();
      }),
    []
  );

  // 秘书深链 / iOS 小组件点头像：在 Bot 模式或设置页时切回 Code 视图
  useEffect(
    () =>
      window.electronAPI.secretary.onOpenConversation((target) => {
        if (!useSettingsStore.getState().secretaryEnabled) return;
        if (target.secretaryId || target.conversationId) {
          showLocalCodeView();
          closeSettings();
        }
      }),
    []
  );

  // iOS App Intents / Share Extension 系统动作（经父壳 RemoteBridge 投递）
  useEffect(
    () =>
      bindRemoteSystemActions(window.electronAPI?.remote, {
        isReady: () =>
          useSessionsStore.persist.hasHydrated() && useSettingsStore.persist.hasHydrated(),
        showCodeView: showLocalCodeView,
        closeSettings,
        getActiveConversationId: () => useSessionsStore.getState().activeId,
        getConversations: () => useSessionsStore.getState().conversations,
        selectConversation: (conversationId, tabId) => {
          const sessions = useSessionsStore.getState();
          sessions.selectConversation(conversationId);
          if (tabId) sessions.selectTab(conversationId, tabId);
        },
        openSecretary: async (secretaryId) => {
          if (!useSettingsStore.getState().secretaryEnabled) return null;
          const secStore = useSecretaryStore.getState();
          const targetSecId =
            secretaryId ?? secStore.focusedId ?? secStore.secretaries[0]?.id ?? 'default';
          const projectId =
            secStore.states[targetSecId]?.projectId ??
            secStore.secretaries.find((entry) => entry.id === targetSecId)?.projectId ??
            secStore.secretary.projectId;
          const sessions = useSessionsStore.getState();
          if (projectId) {
            const existingId = latestSecretaryConversation(projectId, sessions);
            if (existingId) {
              secStore.focus(targetSecId);
              sessions.selectConversation(existingId);
              return existingId;
            }
          }
          return secStore.newSecretaryConversation({ secretaryId: targetSecId });
        },
        startNewConversation: async () => {
          const sessions = useSessionsStore.getState();
          const active = sessions.activeId ? sessions.conversations[sessions.activeId] : null;
          const projectId = active?.projectId ?? useSettingsStore.getState().projects[0]?.id;
          return projectId ? sessions.newConversation(projectId) : null;
        },
        submitText: (text) => submitComposerPayload({ text, images: [], mentions: [] }),
        insertText: insertComposerText,
        prefillDraft,
        focusComposer: () => {
          requestFocusComposer();
        },
        insertImage: insertComposerImage,
        ingestFiles: ingestComposerFiles,
        fetchAttachment: async (att) => {
          try {
            const res = await fetch(att.url);
            if (!res.ok) return null;
            return await res.blob();
          } catch {
            return null;
          }
        },
      }),
    []
  );

  const handleResize = useCallback((deltaX: number) => {
    setWidth((w) => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, w + deltaX)));
  }, []);

  // 全局快捷键(可在设置中改绑):折叠侧栏 / 打开设置 / 新对话 / coworker 标签切换
  const keybindings = useSettingsStore((s) => s.keybindings);
  useEffect(() => {
    const bindings = effectiveKeybindings(keybindings);
    // 主会话 + coworker 循环切换;无 coworker 时不动
    const cycleTab = (direction: 1 | -1) => {
      const sessions = useSessionsStore.getState();
      const parent = sessions.activeId ? sessions.conversations[sessions.activeId] : null;
      if (!parent) return;
      const tabs: (string | undefined)[] = [undefined, ...(parent.coworkerIds ?? [])];
      if (tabs.length <= 1) return;
      // activeTabId 指向已删 coworker 时 indexOf = -1,+1 后回落主会话
      const current = tabs.indexOf(parent.activeTabId);
      sessions.selectTab(parent.id, tabs[(current + direction + tabs.length) % tabs.length]);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const pressed = eventToBinding(e);
      if (!pressed) return;
      if (pressed === bindings['open-settings']) {
        e.preventDefault();
        toggleSettings();
        return;
      }
      // 设置页盖着工作区：工作区快捷键不响应
      if (useAppViewStore.getState().settings) return;
      if (pressed === bindings['toggle-app-mode']) {
        const settings = useSettingsStore.getState();
        if (!settings.botModeEnabled) return;
        e.preventDefault();
        const modes = useAppModeStore.getState();
        modes.setMode(modes.mode === 'bot' ? 'code' : 'bot');
        return;
      }
      // Bot 模式：Code 会话相关的快捷键不响应（新对话/tab 切换/右侧面板/查找）
      const bot = isBotModeActive();
      if (bot && pressed === bindings['toggle-side-panel']) {
        e.preventDefault();
        useBotsStore.getState().togglePanel();
        return;
      }
      if (bot && pressed === bindings['search-workspace']) {
        e.preventDefault();
        useBotsStore.getState().setSearchOpen(true);
        return;
      }
      if (
        bot &&
        [
          'new-conversation',
          'next-tab',
          'prev-tab',
          'toggle-side-panel',
          'toggle-side-panel-fullscreen',
          'new-side-tab',
          'new-btw-tab',
          'close-side-tab',
          'find-in-chat',
          'search-workspace',
          'open-secretary',
        ].some((key) => pressed === bindings[key as keyof typeof bindings])
      ) {
        return;
      }
      if (pressed === bindings['toggle-sidebar']) {
        e.preventDefault();
        toggleSidebar();
      } else if (pressed === bindings['open-secretary']) {
        if (useSettingsStore.getState().secretaryEnabled) {
          e.preventDefault();
          openSecretary();
        }
      } else if (pressed === bindings['new-conversation']) {
        e.preventDefault();
        startNewConversation();
      } else if (pressed === bindings['new-side-tab']) {
        e.preventDefault();
        if (isEventInSidePanel(e.target)) addSidePanelTerminal();
        else startNewConversation();
      } else if (pressed === bindings['new-btw-tab']) {
        e.preventDefault();
        addSidePanelBtw();
      } else if (pressed === bindings['next-tab']) {
        e.preventDefault();
        cycleTab(1);
      } else if (pressed === bindings['prev-tab']) {
        e.preventDefault();
        cycleTab(-1);
      } else if (pressed === bindings['toggle-side-panel']) {
        e.preventDefault();
        useSidePanelStore.getState().toggleOpen();
      } else if (pressed === bindings['toggle-side-panel-fullscreen']) {
        e.preventDefault();
        useSidePanelStore.getState().toggleFullscreen();
      } else if (pressed === bindings['close-side-tab']) {
        e.preventDefault();
        closeActiveSidePanelTab();
      } else if (pressed === bindings['focus-composer']) {
        e.preventDefault();
        requestFocusComposer();
      } else if (pressed === bindings['find-in-chat']) {
        e.preventDefault();
        requestOpenChatFind();
      } else if (pressed === bindings['search-workspace']) {
        e.preventDefault();
        setSearchOpen(true);
      } else if (!bot) {
        const command = resolvePluginKeybindings(
          pluginCommands(),
          keybindings,
          bindings
        ).byBinding.get(pressed);
        if (!command) return;
        e.preventDefault();
        const sessions = useSessionsStore.getState();
        const parent = sessions.activeId ? sessions.conversations[sessions.activeId] : null;
        void runPluginCommand(command, parent ? (parent.activeTabId ?? parent.id) : null).then(
          (error) => {
            if (error) addToast({ type: 'error', title: command.title, description: error });
          }
        );
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [keybindings, toggleSidebar]);

  useEffect(() => {
    if (!sideOpen || !sideFullscreen) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (isBotModeActive() || useAppViewStore.getState().settings) return;
      e.preventDefault();
      useSidePanelStore.getState().setFullscreen(false);
    };
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [sideOpen, sideFullscreen]);

  // 拖拽：侧栏项目排序 / 会话拖入 Composer / 拖到 Pinned 区。
  // 6px 启动阈值：行点击与行内按钮不受影响。onDragEnd 在 Sidebar 的 useDndMonitor 里。
  const dndSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } })
  );

  // 设置页盖在工作区上原地切换（PLAN §3.6）：工作区保持挂载、几何不变，只是隐藏
  const settingsOpen = useSettingsOpen();
  const settingsLayerRef = useRef<HTMLDivElement>(null);
  const workbenchRef = useRef<HTMLDivElement>(null);
  const workbenchSidebarRef = useRef<HTMLDivElement>(null);
  const [viewMotion, setViewMotion] = useState<{ top: ViewSide } | null>(null);
  const [viewTransition] = useState(() =>
    createViewTransition({
      reducedMotion: prefersReducedMotion,
      onSettle: () => setViewMotion(null),
    })
  );
  // 上一次提交时显示的一侧：切换的这一帧两层都要在场，动画才能拿到退场方的元素
  const [shownOpen, setShownOpen] = useState(settingsOpen);
  useLayoutEffect(() => {
    if (shownOpen === settingsOpen) return;
    setShownOpen(settingsOpen);
    const layer = settingsLayerRef.current;
    const slot = (name: string) => layer?.querySelector(`[data-enso="${name}"]`) ?? null;
    const result = viewTransition.run(settingsOpen ? 'settings' : 'workbench', {
      workbench: {
        sidebar: isMobile ? null : workbenchSidebarRef.current,
        main: botModeActive ? workbenchRef.current : workspaceRef.current,
      },
      settings: isMobile
        ? { sidebar: layer, main: null }
        : { sidebar: slot('settings-nav'), main: slot('settings-content') },
    });
    setViewMotion(result.animating ? { top: result.top } : null);
  }, [settingsOpen, shownOpen, viewTransition, isMobile, botModeActive]);
  useEffect(() => () => viewTransition.finish(), [viewTransition]);
  // 动画结束后 fill 一直顶着终态，等隐藏/卸载提交进 DOM 再撤销：两件事落在同一帧，中间不会露出旧层
  useLayoutEffect(() => {
    if (viewMotion === null) viewTransition.release();
  }, [viewMotion, viewTransition]);
  const { settingsMounted, workbenchHidden } = viewLayerState({
    open: settingsOpen,
    shown: shownOpen,
    animating: viewMotion !== null,
  });
  useWorkspaceCovered(settingsMounted);
  // 控屏铺满时底下的输入框还能拿到焦点，iOS 会在画面上弹出它的编辑菜单（粘贴、格式）
  const remoteScreenView = useRemoteScreenView();
  // 独立窗口不算铺满：主窗口照常可用，只有内嵌视图才盖住整个工作区
  const screenCovers = remoteScreenView === 'expanded';
  useEffect(() => {
    if (settingsOpen) setDrawerOpen(false);
  }, [settingsOpen]);
  useEffect(() => bindMainSettingsRequests(window.electronAPI.window), []);
  // 浏览器版（/desk）：设置层级同步到历史，后退 / 手势返回先退出设置，不离开页面
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;
  useEffect(() => {
    if (!window.electronAPI.remote) return;
    return bindSettingsHistory(window, {
      depth: () => settingsHistoryDepth(useAppViewStore.getState(), isMobileRef.current),
      apply: (depth) => {
        if (depth === 0) {
          closeSettings();
          return;
        }
        openSettings();
        setSettingsMobileDetail(depth === 2);
      },
      subscribe: (listener) => useAppViewStore.subscribe(listener),
    });
  }, []);
  const settingsLayer = settingsMounted ? (
    <div
      ref={settingsLayerRef}
      data-enso="settings-view"
      inert={!settingsOpen || screenCovers}
      className={cn(
        'absolute inset-0 flex',
        isMobile && 'bg-background',
        viewMotion?.top === 'workbench' ? 'z-0' : 'z-[2]'
      )}
    >
      <Suspense fallback={null}>
        <SettingsView navWidth={width} onNavResize={handleResize} open={settingsOpen} />
      </Suspense>
    </div>
  ) : null;

  const chromeKind = useWindowChromeKind();
  const nativeWindow = chromeKind !== 'web';
  const settingsCoversTitleBar = isMobile && !nativeWindow;
  // Bot 视图仍走整行 TitleBar；Code 视图在桌面端把 chrome 并进卡片顶栏
  const desktopShell = !isMobile && !botModeActive;
  const glassPanes = desktopShell && glass;
  const handleSideResize = useCallback(
    (deltaX: number) => {
      const workspace = workspaceRef.current;
      if (!workspace) return;
      // 与 SidePanel 量宽口径一致：扣掉卡片外壳的画布内边距
      const style = getComputedStyle(workspace);
      const contentWidth =
        workspace.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      useSidePanelStore
        .getState()
        .nudgeWidth(
          -deltaX,
          contentWidth,
          desktopShell ? SIDE_PANEL_GAP_WIDTH : SIDE_PANEL_HANDLE_WIDTH
        );
    },
    [desktopShell]
  );
  // 双击手柄复位到默认宽度：与拖拽同一套量宽口径，以当前可见宽度为基准 nudge
  const handleSideReset = useCallback(() => {
    const workspace = workspaceRef.current;
    if (!workspace) return;
    const style = getComputedStyle(workspace);
    const contentWidth =
      workspace.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const handleW = desktopShell ? SIDE_PANEL_GAP_WIDTH : SIDE_PANEL_HANDLE_WIDTH;
    const currentVisible = resolveSidePanelWidth(sideWidth, contentWidth, handleW);
    useSidePanelStore
      .getState()
      .nudgeWidth(SIDE_PANEL_DEFAULT_WIDTH - currentVisible, contentWidth, handleW);
  }, [desktopShell, sideWidth]);
  const modeSwitch = botModeEnabled ? <ModeSwitch /> : null;
  // 桌面外壳：右侧面板顶到窗口顶部，tab 条与顶栏同一行；Windows 原生按钮由面板 tab 条右端让位，
  // Linux 自绘按钮在顶栏里会被面板盖住，保持独立卡片；网页版没有窗口按钮，同 mac
  const titleRowPanel =
    desktopShell &&
    !glassPanes &&
    (chromeKind === 'mac' || chromeKind === 'windows' || chromeKind === 'web');
  const sideInTitleRow = titleRowPanel && sideOpen && !isMobile && !botModeActive;
  const sideCoversMain = sidePanelCoversMain({
    open: sideOpen,
    fullscreen: sideFullscreen,
    isMobile,
  });
  const swiping = useEdgeSwipe({
    enabled: isMobile && !botModeActive && !workbenchHidden,
    leftOpen: drawerOpen,
    rightOpen: sideOpen,
    canOpenRight: Boolean(activeConversationId),
    leftWidth: drawerWidth,
    leftProgress,
    rightProgress,
    onSettle: (panel, open) => (panel === 'left' ? setDrawerOpen(open) : toggleSidePanel()),
  });
  // 往回拖右侧面板时聊天区要露在它底下
  const hideMainUnderSide = sideCoversMain && swiping !== 'right';
  // Bot 模式开启时顶栏居中是 Bot 切换器，标签会与之重叠，整体让位
  const headerSessionTabs =
    headerSessionTabsEnabled &&
    !settingsOpen &&
    desktopShell &&
    !botModeEnabled &&
    !(sideInTitleRow && sideFullscreen) ? (
      <HeaderSessionTabs onNew={startNewConversation} />
    ) : null;
  const sideToggle = (
    <button
      type="button"
      data-ui-slot="side-panel-toggle"
      className={cn(
        'flex items-center justify-center rounded-md transition-[background-color,color,scale,transform] duration-150 hover:bg-accent/50 active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100',
        isMobile ? 'h-9 w-9' : desktopShell ? TOOLBAR_BUTTON : 'h-7 w-7',
        (botModeActive ? botPanelOpen : sideOpen) ? 'text-foreground' : 'text-muted-foreground'
      )}
      onClick={botModeActive ? toggleBotPanel : toggleSidePanel}
      aria-label={t('Toggle side panel')}
      title={t('Toggle side panel')}
    >
      <PanelRight className="h-4 w-4" />
    </button>
  );
  const chatWideToggle = (
    <button
      type="button"
      data-ui-slot="chat-wide-toggle"
      className={cn(
        'flex h-7 w-7 items-center justify-center rounded-md transition-[background-color,color,scale,transform] duration-150 hover:bg-accent/50 active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100',
        chatWide ? 'text-foreground' : 'text-muted-foreground',
        isMobile && 'hidden'
      )}
      onClick={() => useSettingsStore.getState().setChatWide(!chatWide)}
      aria-label={chatWide ? t('Use reading width') : t('Use full chat width')}
      title={chatWide ? t('Use reading width') : t('Use full chat width')}
    >
      <span className="t-icon-swap" data-state={chatWide ? 'a' : 'b'}>
        <FoldHorizontal className="t-icon h-4 w-4" data-icon="a" aria-hidden="true" />
        <UnfoldHorizontal className="t-icon h-4 w-4" data-icon="b" aria-hidden="true" />
      </span>
    </button>
  );
  const remoteClient = isRemoteClient();
  const [remoteScreenSupported, setRemoteScreenSupported] = useState(remoteClient);
  useEffect(() => {
    if (!remoteClient) {
      setRemoteScreenSupported(false);
      return;
    }
    const remoteScreenApi = window.electronAPI?.remoteScreen;
    if (!remoteScreenApi) {
      setRemoteScreenSupported(false);
      return;
    }
    let cancelled = false;
    void remoteScreenApi
      .listSources()
      .then((list) => {
        if (!cancelled) setRemoteScreenSupported(list?.supported !== false);
      })
      .catch((error) => {
        if (!cancelled && isMissingHandlerError(error)) setRemoteScreenSupported(false);
      });
    return () => {
      cancelled = true;
    };
  }, [remoteClient]);
  const remoteScreenAvailable = remoteClient && remoteScreenSupported;
  const panelActions = (
    <>
      {remoteScreenAvailable && (
        <RemoteScreenButton
          className={cn(
            'flex items-center justify-center rounded-md text-muted-foreground transition-[background-color,color,scale,transform] duration-150 hover:bg-accent/50 active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100',
            isMobile ? 'h-9 w-9' : 'h-7 w-7'
          )}
        />
      )}
      {chatWideToggle}
      {sideToggle}
    </>
  );
  // 桌面外壳：右侧面板开关在窗口顶栏（面板升进顶栏时由面板 tab 条右端接管），
  // 卡片顶栏只放铺满开关；远程控屏针对整台电脑，入口在侧栏底部
  const shellChrome: ShellChrome | null = desktopShell ? { trailing: chatWideToggle } : null;

  return (
    <div
      data-enso="canvas"
      className={cn('relative isolate flex flex-col', isMobile ? 'h-dvh' : 'h-screen')}
    >
      {/* 全局 toast 出口（addToast 依赖；不挂则静默失效） */}
      <ToastProvider />
      <PluginNotices />
      <UiStyleHost />
      <ProjectDropOverlay />
      <OauthCredentialBootstrap />
      {!isMobile ? (
        <TitleBar
          leading={
            <div className="flex items-center gap-0.5">
              {/* Windows/Linux 顶栏贴左：开关居中落在折叠栏宽度内，与下方图标同一竖线 */}
              <div
                className={cn(
                  chromeKind !== 'mac' && 'flex justify-center',
                  chromeKind !== 'mac' && (desktopShell ? 'w-[48px]' : 'w-12')
                )}
              >
                <button
                  type="button"
                  data-enso="sidebar-toggle"
                  className={cn(TOOLBAR_BUTTON, settingsOpen && 'pointer-events-none opacity-40')}
                  disabled={settingsOpen}
                  onClick={toggleSidebar}
                  title={collapsed ? t('Expand sidebar') : t('Collapse sidebar')}
                >
                  <span className="t-icon-swap" data-state={collapsed ? 'a' : 'b'}>
                    <PanelLeft className="t-icon h-4 w-4" data-icon="a" aria-hidden="true" />
                    <PanelLeftClose className="t-icon h-4 w-4" data-icon="b" aria-hidden="true" />
                  </span>
                </button>
              </div>
              {desktopShell && !settingsOpen && (
                <>
                  <button
                    type="button"
                    data-enso="search-button"
                    className={TOOLBAR_BUTTON}
                    onClick={() => setSearchOpen(true)}
                    title={t('Search anything')}
                    aria-label={t('Search anything')}
                  >
                    <Search className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    data-enso="new-session"
                    className={TOOLBAR_BUTTON}
                    onClick={startNewConversation}
                    title={t('New conversation')}
                  >
                    <SquarePen className="h-4 w-4" />
                  </button>
                </>
              )}
            </div>
          }
          // 顶栏态全屏：面板 tab 条铺满整行，居中开关会被压在 tab 下
          centered={(sideInTitleRow && sideFullscreen ? null : modeSwitch) ?? undefined}
          middle={headerSessionTabs}
          className={cn(
            chromeKind !== 'mac' && 'pl-0',
            desktopShell && 'border-b-0',
            // 顶栏落在画布上：原生按钮底色随它透明，壁纸与侧栏一样透出来
            desktopShell && 'bg-transparent',
            // 右侧面板开关与面板 tab 条右端（面板 8px 外边距 + 8px 内边距）对齐；网页版同 mac
            desktopShell && (chromeKind === 'mac' || chromeKind === 'web') && 'pr-4'
          )}
          actions={
            settingsOpen
              ? undefined
              : desktopShell
                ? sideInTitleRow
                  ? undefined
                  : sideToggle
                : panelActions
          }
        />
      ) : (
        <TitleBar
          title="EnsoCode"
          centered={modeSwitch ?? undefined}
          leading={
            !botModeActive ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  data-enso="sidebar-toggle"
                  className={cn(
                    'flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground',
                    chromeKind !== 'mac' && '-ml-1.5',
                    settingsOpen && 'pointer-events-none opacity-40'
                  )}
                  disabled={settingsOpen}
                  onClick={() => setDrawerOpen((v) => !v)}
                  aria-label={t('Conversations')}
                  title={t('Conversations')}
                >
                  <Menu className="h-5 w-5" />
                </button>
                {!modeSwitch && (
                  <span className="text-sm font-medium text-muted-foreground">EnsoCode</span>
                )}
              </div>
            ) : undefined
          }
          actions={settingsOpen ? undefined : panelActions}
        />
      )}
      {!desktopShell && <RestartWaitStrip />}
      {!desktopShell && <UpdateBanner />}
      {!desktopShell && <WinHelperUpgradeBanner />}
      {!desktopShell && <MemoryMigrationBanner />}
      {!desktopShell && <ZoomBanner />}
      <div className="relative flex min-h-0 flex-1">
        <div
          ref={workbenchRef}
          data-enso="workbench"
          data-glass-panes={glassPanes || undefined}
          inert={workbenchHidden || screenCovers}
          className={cn(
            'flex min-h-0 min-w-0 flex-1',
            workbenchHidden && 'invisible',
            viewMotion?.top === 'workbench' && 'z-[1]'
          )}
        >
          {botModeActive ? (
            // Bot 模式：成员/群聊侧栏 + 聊天区；Code 侧栏/会话/右侧面板卸载
            <Suspense fallback={null}>
              <BotView
                sidebarWidth={width}
                collapsed={collapsed}
                onToggleCollapse={toggleSidebar}
                onResize={handleResize}
                onResetSidebarWidth={resetSidebarWidth}
              />
            </Suspense>
          ) : (
            <DndContext sensors={dndSensors} collisionDetection={dndCollision}>
              {isMobile ? (
                <>
                  <motion.div
                    className={cn(
                      'fixed bg-black/40 backdrop-blur-[2px]',
                      nativeWindow ? 'inset-x-0 top-[44px] bottom-0' : 'inset-0'
                    )}
                    style={{
                      zIndex: Z_INDEX.MOBILE_DRAWER,
                      opacity: backdropOpacity,
                      visibility: backdropVisibility,
                      pointerEvents: drawerOpen ? 'auto' : 'none',
                    }}
                    onClick={closeDrawer}
                  />
                  <motion.div
                    data-enso="mobile-drawer"
                    className={cn(
                      'fixed left-0 flex border-r bg-popover text-popover-foreground shadow-xl backdrop-blur-md',
                      nativeWindow ? 'top-[44px] bottom-0' : 'inset-y-0'
                    )}
                    style={{ zIndex: Z_INDEX.MOBILE_DRAWER, x: drawerX }}
                    inert={!drawerOpen}
                  >
                    <Sidebar
                      width={drawerWidth}
                      collapsed={false}
                      onToggleCollapse={closeDrawer}
                      onOpenSearch={() => setSearchOpen(true)}
                      onNavigate={closeDrawer}
                    />
                  </motion.div>
                </>
              ) : (
                <div
                  ref={workbenchSidebarRef}
                  className={cn(
                    'flex min-h-0 shrink-0',
                    glassPanes && 'pl-[8px] pb-[8px]',
                    glassPanes && collapsed && 'pr-[8px]'
                  )}
                >
                  <Sidebar
                    width={collapsed ? undefined : width}
                    resizing={sidebarResizing}
                    collapsed={collapsed}
                    remoteScreenAvailable={remoteScreenAvailable}
                    onToggleCollapse={toggleSidebar}
                    onOpenSearch={() => setSearchOpen(true)}
                  />
                  {!collapsed && (
                    <ResizeHandle
                      edge={desktopShell && !glassPanes}
                      gap={glassPanes}
                      onResize={handleResize}
                      onResizingChange={setSidebarResizing}
                      onReset={resetSidebarWidth}
                    />
                  )}
                </div>
              )}
              <div
                ref={workspaceRef}
                className={cn(
                  'relative flex min-h-0 min-w-0 flex-1',
                  // mac 右侧面板要向上伸进顶栏行：只裁横向
                  titleRowPanel ? 'overflow-x-clip' : 'overflow-hidden',
                  // 卡片 1px 描边画在盒外，左/上各让出 1px 才不被裁掉；overflow-clip-margin 对单轴 clip 和 hidden 都不生效
                  desktopShell &&
                    (glassPanes
                      ? 'pr-[8px] pb-[8px]'
                      : '-mt-px -ml-px pt-px pr-[8px] pb-[8px] pl-px')
                )}
              >
                <div
                  data-enso="main"
                  data-side-covering={sideCoversMain || undefined}
                  className={cn(
                    'relative flex min-h-0 min-w-0 flex-1 flex-col bg-background',
                    desktopShell && 'overflow-hidden rounded-[10px] shadow-surface',
                    // 与右侧面板合成一张卡：接缝处直角，分割靠 1px 手柄线
                    sideInTitleRow && 'rounded-r-none'
                  )}
                  // 全屏或窄屏右侧面板开壁纸时是透明的，铺开后把被盖住的对话藏掉，否则会透上来
                  style={
                    hideMainUnderSide
                      ? {
                          visibility: 'hidden',
                          transition: `visibility 0s ${easeOutLayout.duration}s`,
                        }
                      : undefined
                  }
                >
                  <PluginUiHost />
                  {/* 秘书引导是独占页：透明背景下面板色 alpha 为 0，背后的空会话必须停止绘制 */}
                  <ChatAreaFrame
                    hidden={(secretaryEnabled && secretaryWelcomeOpen) || backgroundTasksOpen}
                  >
                    <ShellChromeContext.Provider value={shellChrome}>
                      <ChatView />
                    </ShellChromeContext.Provider>
                  </ChatAreaFrame>
                  {desktopShell && <RestartWaitStrip />}
                  {desktopShell && <UpdateBanner />}
                  {desktopShell && <WinHelperUpgradeBanner />}
                  {desktopShell && <MemoryMigrationBanner />}
                  {desktopShell && <ZoomBanner />}
                  {/* 初次设置只盖聊天区；远端浏览器（PWA 完整模式）同样走这条路径 */}
                  {secretaryEnabled && secretaryWelcomeOpen && (
                    <Suspense fallback={null}>
                      <SecretaryWelcome />
                    </Suspense>
                  )}
                  {backgroundTasksOpen && (
                    <Suspense fallback={null}>
                      <BackgroundTasksPage />
                    </Suspense>
                  )}
                </div>
                {/* 收起时也常驻：条件挂载会让开合首帧聊天区先跳一次宽度。gap 按外壳形态取，不随开合变 */}
                {!sideFullscreen && !isMobile && (
                  <ResizeHandle
                    gap={desktopShell && !titleRowPanel}
                    inactive={!sideOpen}
                    onResize={handleSideResize}
                    onResizingChange={setSideResizing}
                    onReset={handleSideReset}
                  />
                )}
                <Suspense fallback={null}>
                  <SidePanel
                    width={sideWidth}
                    resizing={sideResizing}
                    card={desktopShell}
                    titleRow={titleRowPanel}
                    mobileProgress={rightProgress}
                  />
                </Suspense>
              </div>
            </DndContext>
          )}
        </div>
        {!settingsCoversTitleBar && settingsLayer}
      </div>
      {settingsCoversTitleBar && settingsLayer}
      {settingsHydrated && !onboarded && !window.electronAPI.remote && (
        <Suspense fallback={null}>
          <Onboarding />
        </Suspense>
      )}
      {settingsHydrated && onboarded && !uiStyleOnboarded && !window.electronAPI.remote && (
        <Suspense fallback={null}>
          <UiStyleOnboarding />
        </Suspense>
      )}
      <AppTransientDialogs
        searchOpen={searchOpen}
        onSearchOpenChange={setSearchOpen}
        sessionPeekOpen={sessionPeekOpen}
        pairDialogOpen={pairDialogOpen}
        onPairOpenChange={useRemoteNodesStore.getState().setPairDialogOpen}
        yearInReviewOpen={yearInReviewOpen}
      />
      <AlertDialog
        open={closeRequestId !== null}
        onOpenChange={(open) => {
          if (!open && closeRequestId) respondClose('cancel');
        }}
      >
        <AlertDialogPopup className="sm:max-w-sm">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-base">{t('Confirm exit')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t(
                'Exit closes the app completely, so your phone can no longer connect. Minimize to tray keeps the app running in the background so your phone can still connect.'
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter variant="bare">
            <AlertDialogClose render={<Button variant="outline" size="sm" />}>
              {t('Cancel')}
            </AlertDialogClose>
            <Button size="sm" onClick={() => respondClose('tray')}>
              {t('Minimize to tray')}
            </Button>
            <Button variant="destructive" size="sm" onClick={() => respondClose('quit')}>
              {t('Exit')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <RestartWaitDialog />
      <ScreenLiveHost />
    </div>
  );
}
