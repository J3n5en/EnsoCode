import type { SessionChangeSnapshots } from '@shared/types/fileChanges';
import type { SerializedDockview } from 'dockview-react';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { isMobileViewport, useIsMobile } from '@/hooks/useViewport';
import { syncBrowserHoleTransparency } from '@/lib/browserHoleMask';
import type { ScreenRect } from '@/lib/guestViewOcclusion';
import { useSessionsStore } from '@/stores/sessions';
import { useSettingsStore } from '@/stores/settings';
import { normalizeGlobalState, type PanelScope, selectSidePanelShown } from './globalTabs';
import { removeLayoutPanel } from './layoutSanitize';
import { migrateSidePanelState, SIDE_PANEL_VERSION } from './migrate';
import {
  FILES_TREE_DEFAULT_WIDTH,
  resizeFilesTreeWidth,
  resizeSidePanelWidth,
  SIDE_PANEL_DEFAULT_WIDTH,
} from './width';

export type { PanelScope } from './globalTabs';
export {
  clampFilesTreeWidth,
  resolveFilesTreeWidth,
  SIDE_PANEL_DEFAULT_WIDTH,
  SIDE_PANEL_MIN_WIDTH,
} from './width';

export type ChangesMode = 'all' | 'git';
export type PinnableSidePanelTab =
  | 'terminal'
  | 'changes'
  | 'files'
  | 'artifacts'
  | 'browser'
  | 'btw'
  | 'workflow'
  | `plugin:${string}:${string}`;

/** open 缺省 = 用户没开关过：有全局标签时自动显示（见 selectSidePanelShown） */
export type SidePanelUi = { open?: boolean; width: number };

interface SidePanelState {
  /** 铺满中间工作区;不 persist,关面板 / 切到关着的会话时清掉 */
  fullscreen: boolean;
  /** 各会话自己的全屏记忆；全局 fullscreen 只反映当前会话，避免秘书的全屏盖住别的会话 */
  fullscreenByConversation: Record<string, boolean>;
  /**
   * 最近一次手动调整的宽度，仅作为尚无面板设置的会话的初始值，随会话偏好一起保存。
   */
  lastWidth: number;
  /** Files 面板文件树宽度，所有会话共用 */
  filesTreeWidth: number;
  uiByConversation: Record<string, SidePanelUi>;
  /** 可见的原生 guest 矩形（运行态，不持久化）：壁纸按这些矩形挖孔给垫底的 view 透出 */
  browserHoles: Record<string, ScreenRect>;
  /** conversationId -> dockview 序列化布局(分屏结构 + tab 集合) */
  layouts: Record<string, SerializedDockview | undefined>;
  /** 新会话打开侧栏时自动创建的面板类型 */
  pinnedTabs: PinnableSidePanelTab[];
  /** 全局标签（插件面板 id），按打开顺序；所有会话共享开关 */
  globalTabs: string[];
  /** 用户在右键菜单里改过的作用域，优先于清单声明 */
  globalScopeOverrides: Record<string, PanelScope>;
  /** 运行态：globalTabs 里当前真正启用的全局页面，决定没开关过的会话要不要自动显示 */
  liveGlobalTabs: string[];
  changesModeByConversation: Record<string, ChangesMode>;
  /**
   * Changes「Session」列表里被折叠的文件 item id，按会话记。
   * 放在 store 而不是面板局部 state：切到 Bot 会卸载整棵 Code 子树，局部 state 会跟着重置。
   */
  collapsedChangesByConversation: Record<string, readonly string[]>;
  /**
   * Changes「Session」模式的编辑前全文，按会话惰性从主进程回读（运行态，不 persist）。
   * 会话键不存在 = 尚未加载；已加载但无快照为 `{}`。
   */
  snapshotsByConversation: Record<string, SessionChangeSnapshots>;
  /**
   * 一次性信号（运行态，不 persist）：无 tab 的会话刚被展开，该会话的侧栏空态应直接弹出新建菜单。
   * 按会话键控：dock 常驻、多张水印并存时只有目标会话的水印消费它。
   * 菜单任何关闭动作负责 clear；收起、有 tab 展开、该会话写入面板时也清掉，免得残留到下次误弹。
   * 秘书会话（展开即自动建秘书面板）与有全局标签的会话（展开即补全局面板）不置。
   */
  newTabMenuPrompt: { conversationId: string; at: number } | null;
  toggleOpen: () => void;
  ensureOpen: (conversationId?: string) => void;
  clearNewTabMenuPrompt: () => void;
  /**
   * 当前会话换了之后调用：把全局 fullscreen 换成这个会话自己记住的，
   * 免得秘书会话的全屏层继续盖住别的会话、点「打开侧栏」没有可见变化。
   */
  reconcileForActiveConversation: () => void;
  nudgeWidth: (delta: number, workspaceWidth: number, handleWidth: number) => void;
  /** paneWidth 为 Files 面板当前宽度，0 表示未量到 */
  nudgeFilesTreeWidth: (delta: number, paneWidth?: number) => void;
  resetFilesTreeWidth: () => void;
  toggleFullscreen: () => void;
  setFullscreen: (fullscreen: boolean) => void;
  togglePinnedTab: (tab: PinnableSidePanelTab) => void;
  setGlobalTabs: (globalTabs: string[]) => void;
  setGlobalScopeOverride: (panelId: string, scope: PanelScope | undefined) => void;
  setLiveGlobalTabs: (tabs: string[]) => void;
  /** 从没挂载会话的已存布局里摘掉一个全局面板；摘空了且侧栏明确开着就收起，同关最后一个 tab */
  dropPanelFromLayouts: (panelId: string, keepConversationIds: ReadonlySet<string>) => void;
  saveLayout: (conversationId: string, layout: SerializedDockview) => void;
  forgetConversation: (conversationId: string) => void;
  setChangesMode: (conversationId: string, mode: ChangesMode) => void;
  toggleChangesCollapsed: (conversationId: string, id: string) => void;
  setChangesCollapsed: (conversationId: string, ids: readonly string[]) => void;
  saveSnapshots: (conversationId: string, snapshots: SessionChangeSnapshots) => void;
  loadSnapshots: (conversationId: string) => void;
  setBrowserHole: (key: string, rect: ScreenRect | null) => void;
}

export const MAX_CACHED_SNAPSHOT_CONVERSATIONS = 4;

const snapshotLruOrder = new Set<string>();

function touchSnapshotLru(
  existing: Record<string, SessionChangeSnapshots>,
  conversationId: string
): void {
  for (const key of Object.keys(existing)) {
    if (!snapshotLruOrder.has(key)) snapshotLruOrder.add(key);
  }
  for (const key of snapshotLruOrder) {
    if (!(key in existing)) snapshotLruOrder.delete(key);
  }
  snapshotLruOrder.delete(conversationId);
  snapshotLruOrder.add(conversationId);
}

function putSnapshotsWithLru(
  existing: Record<string, SessionChangeSnapshots>,
  conversationId: string,
  snapshots: SessionChangeSnapshots,
  activeId: string | undefined
): Record<string, SessionChangeSnapshots> {
  const next: Record<string, SessionChangeSnapshots> = {
    ...existing,
    [conversationId]: snapshots,
  };
  touchSnapshotLru(next, conversationId);
  let count = Object.keys(next).length;
  if (count > MAX_CACHED_SNAPSHOT_CONVERSATIONS) {
    for (const key of [...snapshotLruOrder]) {
      if (count <= MAX_CACHED_SNAPSHOT_CONVERSATIONS) break;
      if (key === conversationId || key === activeId) continue;
      delete next[key];
      snapshotLruOrder.delete(key);
      count -= 1;
    }
  }
  return next;
}

function activeConversationId(): string | undefined {
  return useSessionsStore.getState().activeId ?? undefined;
}

/** 与侧栏 useSecretaryConversation 同口径：开关关掉时秘书项目的会话按普通会话处理 */
function isSecretaryConversation(id: string): boolean {
  const projectId = useSessionsStore.getState().conversations[id]?.projectId;
  if (!projectId) return false;
  const { secretaryEnabled, projects } = useSettingsStore.getState();
  return (
    secretaryEnabled &&
    projects.some((project) => project.id === projectId && project.kind === 'secretary')
  );
}

/** 该会话的信号若还挂着，返回清掉它的 patch */
function promptWithout(
  state: SidePanelState,
  id: string
): Partial<Pick<SidePanelState, 'newTabMenuPrompt'>> {
  return state.newTabMenuPrompt?.conversationId === id ? { newTabMenuPrompt: null } : {};
}

function uiFor(state: SidePanelState, id: string): SidePanelUi {
  return state.uiByConversation[id] ?? { width: state.lastWidth };
}

function shownFor(state: SidePanelState, id: string): boolean {
  return selectSidePanelShown(state, id, isMobileViewport());
}

function rememberFullscreen(
  state: SidePanelState,
  id: string,
  fullscreen: boolean
): Record<string, boolean> {
  return { ...state.fullscreenByConversation, [id]: fullscreen };
}

function patchUi(
  state: SidePanelState,
  id: string,
  patch: Partial<SidePanelUi>
): Record<string, SidePanelUi> {
  return { ...state.uiByConversation, [id]: { ...uiFor(state, id), ...patch } };
}

/** 只持久化布局与各会话开关/宽度;pty/xterm 关 tab 时由 dockview onDidRemovePanel 回收,切会话不杀 */
export const useSidePanelStore = create<SidePanelState>()(
  persist(
    (set, get) => ({
      fullscreen: false,
      fullscreenByConversation: {},
      lastWidth: SIDE_PANEL_DEFAULT_WIDTH,
      filesTreeWidth: FILES_TREE_DEFAULT_WIDTH,
      uiByConversation: {},
      browserHoles: {},
      layouts: {},
      pinnedTabs: [],
      globalTabs: [],
      globalScopeOverrides: {},
      liveGlobalTabs: [],
      changesModeByConversation: {},
      collapsedChangesByConversation: {},
      snapshotsByConversation: {},
      newTabMenuPrompt: null,

      toggleOpen: () => {
        const id = activeConversationId();
        if (!id) return;
        const open = !shownFor(get(), id);
        // 无 tab 的会话从关到开：记下一次性信号，空态水印直接弹新建菜单，省一步点 +。
        // 展开后会自动长出面板的都不弹：固定标签恢复、秘书面板、全局标签，
        // 否则新建菜单和自动建出的面板同时出现，菜单悬空又抢焦点
        const pinnedTabs = get().pinnedTabs;
        const hasPinned = Array.isArray(pinnedTabs) && pinnedTabs.length > 0;
        const empty =
          open &&
          !hasPinned &&
          get().liveGlobalTabs.length === 0 &&
          Object.keys(get().layouts[id]?.panels ?? {}).length === 0 &&
          !isSecretaryConversation(id);
        set({
          uiByConversation: patchUi(get(), id, { open }),
          fullscreen: open ? get().fullscreen : false,
          fullscreenByConversation: rememberFullscreen(get(), id, open ? get().fullscreen : false),
          newTabMenuPrompt: empty ? { conversationId: id, at: Date.now() } : null,
        });
      },

      clearNewTabMenuPrompt: () => {
        if (get().newTabMenuPrompt !== null) set({ newTabMenuPrompt: null });
      },

      reconcileForActiveConversation: () => {
        const id = activeConversationId();
        const fullscreen = id ? (get().fullscreenByConversation[id] ?? false) : false;
        if (fullscreen !== get().fullscreen) set({ fullscreen });
      },

      ensureOpen: (conversationId) => {
        const id = conversationId ?? activeConversationId();
        if (!id) return;
        // 调用方紧接着就建面板，等不到空态水印消费信号
        const patch: Partial<SidePanelState> = {
          ...promptWithout(get(), id),
          ...(uiFor(get(), id).open
            ? {}
            : { uiByConversation: patchUi(get(), id, { open: true }) }),
        };
        if (Object.keys(patch).length > 0) set(patch);
      },

      nudgeWidth: (delta, workspaceWidth, handleWidth) => {
        const id = activeConversationId();
        if (!id) return;
        const width = resizeSidePanelWidth(
          uiFor(get(), id).width,
          delta,
          workspaceWidth,
          handleWidth
        );
        set({ uiByConversation: patchUi(get(), id, { width }), lastWidth: width });
      },

      nudgeFilesTreeWidth: (delta, paneWidth = 0) => {
        const filesTreeWidth = resizeFilesTreeWidth(get().filesTreeWidth, delta, paneWidth);
        if (filesTreeWidth !== get().filesTreeWidth) set({ filesTreeWidth });
      },

      resetFilesTreeWidth: () => set({ filesTreeWidth: FILES_TREE_DEFAULT_WIDTH }),

      toggleFullscreen: () => {
        const id = activeConversationId();
        if (!id) return;
        const { fullscreen } = get();
        if (!shownFor(get(), id)) {
          set({
            uiByConversation: patchUi(get(), id, { open: true }),
            fullscreen: true,
            fullscreenByConversation: rememberFullscreen(get(), id, true),
          });
          return;
        }
        set({
          fullscreen: !fullscreen,
          fullscreenByConversation: rememberFullscreen(get(), id, !fullscreen),
        });
      },

      setFullscreen: (fullscreen) => {
        const id = activeConversationId();
        if (fullscreen && id) {
          set({
            fullscreen: true,
            uiByConversation: patchUi(get(), id, { open: true }),
            fullscreenByConversation: rememberFullscreen(get(), id, true),
          });
          return;
        }
        set({
          fullscreen,
          ...(id ? { fullscreenByConversation: rememberFullscreen(get(), id, fullscreen) } : {}),
        });
      },

      togglePinnedTab: (tab) => {
        const current = get().pinnedTabs;
        const pinnedTabs = Array.isArray(current) ? current : [];
        set({
          pinnedTabs: pinnedTabs.includes(tab)
            ? pinnedTabs.filter((item) => item !== tab)
            : [...pinnedTabs, tab],
        });
      },

      setBrowserHole: (key, rect) => {
        const { [key]: prev, ...rest } = get().browserHoles;
        if (!rect && !prev) return;
        const next = rect ? { ...rest, [key]: rect } : rest;
        set({ browserHoles: next });
        syncBrowserHoleTransparency(Object.keys(next).length > 0);
      },

      setGlobalTabs: (globalTabs) => set({ globalTabs }),

      setGlobalScopeOverride: (panelId, scope) => {
        const { [panelId]: _old, ...rest } = get().globalScopeOverrides;
        set({ globalScopeOverrides: scope ? { ...rest, [panelId]: scope } : rest });
      },

      setLiveGlobalTabs: (tabs) => {
        const prev = get().liveGlobalTabs;
        if (prev.length === tabs.length && prev.every((id, i) => id === tabs[i])) return;
        set({ liveGlobalTabs: tabs });
      },

      dropPanelFromLayouts: (panelId, keepConversationIds) => {
        const { layouts, uiByConversation } = get();
        const nextLayouts = { ...layouts };
        const nextUi = { ...uiByConversation };
        let changed = false;
        for (const [id, layout] of Object.entries(layouts)) {
          if (keepConversationIds.has(id)) continue;
          const next = removeLayoutPanel(layout, panelId);
          if (next === layout) continue;
          changed = true;
          nextLayouts[id] = next;
          const ui = uiByConversation[id];
          if (!next && ui?.open === true) nextUi[id] = { ...ui, open: false };
        }
        if (changed) set({ layouts: nextLayouts, uiByConversation: nextUi });
      },

      saveLayout: (conversationId, layout) => {
        if (!useSessionsStore.getState().conversations[conversationId]) return;
        const hasPanels = Object.keys(layout?.panels ?? {}).length > 0;
        set({
          layouts: { ...get().layouts, [conversationId]: layout },
          ...(hasPanels ? promptWithout(get(), conversationId) : {}),
        });
      },

      forgetConversation: (conversationId) => {
        const { [conversationId]: _layout, ...layouts } = get().layouts;
        const { [conversationId]: _ui, ...uiByConversation } = get().uiByConversation;
        const { [conversationId]: _fullscreen, ...fullscreenByConversation } =
          get().fullscreenByConversation;
        const { [conversationId]: _mode, ...changesModeByConversation } =
          get().changesModeByConversation;
        const { [conversationId]: _collapsed, ...collapsedChangesByConversation } =
          get().collapsedChangesByConversation;
        const { [conversationId]: _snap, ...snapshotsByConversation } =
          get().snapshotsByConversation;
        snapshotLruOrder.delete(conversationId);
        set({
          layouts,
          uiByConversation,
          fullscreenByConversation,
          changesModeByConversation,
          collapsedChangesByConversation,
          snapshotsByConversation,
        });
      },

      setChangesMode: (conversationId, mode) => {
        set({
          changesModeByConversation: { ...get().changesModeByConversation, [conversationId]: mode },
        });
      },

      toggleChangesCollapsed: (conversationId, id) => {
        const collapsed = get().collapsedChangesByConversation[conversationId] ?? [];
        set({
          collapsedChangesByConversation: {
            ...get().collapsedChangesByConversation,
            [conversationId]: collapsed.includes(id)
              ? collapsed.filter((item) => item !== id)
              : [...collapsed, id],
          },
        });
      },

      setChangesCollapsed: (conversationId, ids) => {
        set({
          collapsedChangesByConversation: {
            ...get().collapsedChangesByConversation,
            [conversationId]: [...ids],
          },
        });
      },

      saveSnapshots: (conversationId, snapshots) => {
        set({
          snapshotsByConversation: putSnapshotsWithLru(
            get().snapshotsByConversation,
            conversationId,
            snapshots,
            activeConversationId()
          ),
        });
        void window.electronAPI.changes.writeSnapshots({ conversationId, snapshots });
      },

      loadSnapshots: (conversationId) => {
        const existing = get().snapshotsByConversation;
        if (conversationId in existing) {
          touchSnapshotLru(existing, conversationId);
          return;
        }
        // 读失败也要标记已加载（空），否则 ChangesView 永不聚合；回包前已有 save 则不覆盖
        const apply = (snapshots: SessionChangeSnapshots) => {
          if (conversationId in get().snapshotsByConversation) return;
          set({
            snapshotsByConversation: putSnapshotsWithLru(
              get().snapshotsByConversation,
              conversationId,
              snapshots,
              activeConversationId()
            ),
          });
        };
        void window.electronAPI.changes
          .readSnapshots({ conversationId })
          .then(apply, () => apply({}));
      },
    }),
    {
      name: 'enso-side-panel',
      version: SIDE_PANEL_VERSION,
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({
        lastWidth: state.lastWidth,
        filesTreeWidth: state.filesTreeWidth,
        uiByConversation: state.uiByConversation,
        fullscreenByConversation: state.fullscreenByConversation,
        layouts: state.layouts,
        pinnedTabs: state.pinnedTabs,
        globalTabs: state.globalTabs,
        globalScopeOverrides: state.globalScopeOverrides,
        changesModeByConversation: state.changesModeByConversation,
        collapsedChangesByConversation: state.collapsedChangesByConversation,
      }),
      merge: (persisted, current) => {
        const state = (persisted && typeof persisted === 'object' ? persisted : {}) as Record<
          string,
          unknown
        >;
        return { ...current, ...state, ...normalizeGlobalState(state) };
      },
      migrate: (persisted, version) => {
        const { state, snapshots } = migrateSidePanelState(persisted, version);
        // 旧版快照一次性迁到磁盘；失败只是丢 old，Session 模式退回 reconstruct
        const changes = window.electronAPI?.changes;
        if (changes) {
          for (const [conversationId, files] of Object.entries(snapshots)) {
            void changes.writeSnapshots({ conversationId, snapshots: files });
          }
        }
        return state as unknown as SidePanelState;
      },
    }
  )
);

/**
 * 全屏记忆会持久化，全局 fullscreen 不会。启动时当前会话不会再发一次切换，
 * 所以要在挂载、读回本地状态、以及之后的切换时把记忆补到全局 fullscreen 上。
 */
export function bindSidePanelFullscreen(): () => void {
  const reconcile = () => useSidePanelStore.getState().reconcileForActiveConversation();
  reconcile();
  const unsubHydrate = useSidePanelStore.persist?.onFinishHydration(reconcile);
  const unsubSessions = useSessionsStore.subscribe((state, prev) => {
    if (state.activeId !== prev.activeId) reconcile();
  });
  return () => {
    unsubHydrate?.();
    unsubSessions();
  };
}

/** 某会话的侧栏此刻是否显示（三态：明确开/关，或没开关过且有全局标签、非手机） */
export function useSidePanelShown(conversationId: string | null | undefined): boolean {
  const isMobile = useIsMobile();
  return useSidePanelStore((state) => selectSidePanelShown(state, conversationId, isMobile));
}
