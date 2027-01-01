import { normalizeAutoCollapseOldTurnsHours } from '@shared/autoCollapseOldTurns';
import { normalizePureModeKeepTurns, type PureModeKeepTurns } from '@shared/pureMode';
import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';

/**
 * 轮次折叠态：用户显式收起/展开过的轮次，按会话记。
 *
 * 为什么不在时间线组件里 useState：切走会话、重开会话、Bot 模式切换都会重新挂载
 * MessageTimeline（key=conversationId），局部 state 归零后历史轮次全部回到默认折叠值，
 * 用户上次的展开/收起就丢了。放到 localStorage 的 store 里：同步加载，首个渲染帧就能读到。
 *
 * 记录以轮次标识（用户消息的 entryId，没有时退回行 key）为键，不按行下标：
 * 老代的轮次行 key 会随上滑翻页重新编号，按下标记的折叠态在翻页后就会失配。
 *
 * 同一份 store 还记带图工具行/卡片的收起选择（显式覆盖默认态），
 * 以工具调用 id 为键，和轮次折叠态共用落盘、上限与删会话清理。
 */
export type TurnCollapseMap = Record<string, boolean>;

/** 长消息折叠记录在工具行分桶里的键前缀，避免和工具调用 id 撞键 */
export const MESSAGE_COLLAPSE_PREFIX = 'message:';

/** 每个会话每类记录最多记住多少条；超出按写入顺序丢最早的，历史很长的会话不会无限增长。 */
export const TURN_COLLAPSE_LIMIT = 400;
/**
 * 两类分桶按会话 id 合计的上限。单桶最多 400 条轮次加 400 条工具行，
 * 100 个会话最坏约 3–4MB，仍在 localStorage 5MB 配额内；实际桶都很小。
 */
export const TURN_COLLAPSE_CONVERSATION_LIMIT = 100;

const STORE_NAME = 'enso-turn-collapse';
const AUTO_COLLAPSE_FIRST_PAINT_KEY = 'enso-auto-collapse-turns';
const AUTO_COLLAPSE_OLD_TURNS_FIRST_PAINT_KEY = 'enso-auto-collapse-old-turns';
const PURE_MODE_FIRST_PAINT_KEY = 'enso-pure-mode';

export const EMPTY_TURN_OVERRIDES: ReadonlyMap<string, boolean> = new Map();

interface TurnCollapseState {
  byConversation: Record<string, TurnCollapseMap>;
  /** 带图工具行/卡片显式覆盖的收起态：会话 → 工具调用 id → 是否收起 */
  toolRowsByConversation: Record<string, Record<string, boolean>>;
  /** 会话级纯净模式覆盖：会话 → 是否开启；缺省跟随全局开关 */
  pureModeByConversation: Record<string, boolean>;
  /** 最近改过折叠记录的会话 id，最近的在末尾。老数据里没有的会话视为最久未用。 */
  recent: string[];
  setTurnCollapsed: (conversationId: string, turnId: string, collapsed: boolean) => void;
  /** 清掉某轮的显式覆盖，回到默认折叠/纯净裁剪规则 */
  clearTurnCollapsed: (conversationId: string, turnId: string) => void;
  setTurnsCollapsed: (
    conversationId: string,
    turnIds: readonly string[],
    collapsed: boolean
  ) => void;
  setToolRowCollapsed: (conversationId: string, rowId: string, collapsed: boolean | null) => void;
  setToolRowsCollapsed: (
    conversationId: string,
    rowIds: readonly string[],
    collapsed: boolean | null
  ) => void;
  setPureMode: (conversationId: string, enabled: boolean) => void;
  /** 清掉会话级纯净模式覆盖，重新跟随全局开关 */
  clearPureModeOverride: (conversationId: string) => void;
  /** 把该会话里所有长消息的显式展开覆盖清掉，回到默认收起 */
  clearMessageCollapses: (conversationId: string) => void;
  forgetConversation: (conversationId: string) => void;
}

/** 对象的插入顺序即写入顺序：超限时丢最早写入的那些 */
function capOldest<T extends Record<string, unknown>>(map: T): T {
  const ids = Object.keys(map);
  for (const stale of ids.slice(0, Math.max(0, ids.length - TURN_COLLAPSE_LIMIT))) {
    delete map[stale];
  }
  return map;
}

function liveConversationIds(
  byConversation: Record<string, unknown>,
  toolRowsByConversation: Record<string, unknown>,
  pureModeByConversation: Record<string, unknown>
): string[] {
  const ids = Object.keys(byConversation);
  for (const id of Object.keys(toolRowsByConversation)) {
    if (!(id in byConversation)) ids.push(id);
  }
  for (const id of Object.keys(pureModeByConversation)) {
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * 这次写入把会话标成最近使用，并在会话数超限时丢掉最久未用的整桶（两类记录一起）。
 * 没进 recent 的老会话排在任何记过的会话之前，按当前键顺序淘汰。
 */
function boundConversations(
  byConversation: Record<string, TurnCollapseMap>,
  toolRowsByConversation: Record<string, Record<string, boolean>>,
  pureModeByConversation: Record<string, boolean>,
  recent: string[] | undefined,
  touched: string
): Pick<
  TurnCollapseState,
  'byConversation' | 'toolRowsByConversation' | 'pureModeByConversation' | 'recent'
> {
  const liveList = liveConversationIds(
    byConversation,
    toolRowsByConversation,
    pureModeByConversation
  );
  const live = new Set(liveList);
  const seen = new Set<string>();
  const nextRecent: string[] = [];
  for (const id of recent ?? []) {
    if (id === touched || !live.has(id) || seen.has(id)) continue;
    seen.add(id);
    nextRecent.push(id);
  }
  if (live.has(touched)) nextRecent.push(touched);

  const ranked = new Set(nextRecent);
  const oldestFirst = [...liveList.filter((id) => !ranked.has(id)), ...nextRecent];
  const overflow = oldestFirst.length - TURN_COLLAPSE_CONVERSATION_LIMIT;
  if (overflow <= 0)
    return { byConversation, toolRowsByConversation, pureModeByConversation, recent: nextRecent };

  const drop = new Set(oldestFirst.slice(0, overflow));
  const keptBy = { ...byConversation };
  const keptRows = { ...toolRowsByConversation };
  const keptPureMode = { ...pureModeByConversation };
  for (const id of drop) {
    delete keptBy[id];
    delete keptRows[id];
    delete keptPureMode[id];
  }
  return {
    byConversation: keptBy,
    toolRowsByConversation: keptRows,
    pureModeByConversation: keptPureMode,
    recent: nextRecent.filter((id) => !drop.has(id)),
  };
}

/** 批量写工具行收起覆盖：null 清掉覆盖，全无变化时原样返回 state，避免多余重渲染与落盘 */
function applyToolRowOverrides(
  state: TurnCollapseState,
  conversationId: string,
  changes: Record<string, boolean | null>
): TurnCollapseState | Partial<TurnCollapseState> {
  const current = state.toolRowsByConversation[conversationId] ?? {};
  const next = { ...current };
  let changed = false;
  for (const [rowId, collapsed] of Object.entries(changes)) {
    const want = collapsed === null ? undefined : collapsed;
    if (next[rowId] === want) continue;
    if (want === undefined) delete next[rowId];
    else next[rowId] = want;
    changed = true;
  }
  if (!changed) return state;
  const { [conversationId]: _previous, ...rest } = state.toolRowsByConversation;
  const toolRowsByConversation =
    Object.keys(next).length > 0 ? { ...rest, [conversationId]: capOldest(next) } : rest;
  return boundConversations(
    state.byConversation,
    toolRowsByConversation,
    state.pureModeByConversation,
    state.recent,
    conversationId
  );
}

/** 没有可用 localStorage（node 测试、隐私模式）时的兜底：本次运行内有效，不落盘。 */
function createMemoryStorage(): Storage {
  const memory = new Map<string, string>();
  return {
    get length() {
      return memory.size;
    },
    clear: () => memory.clear(),
    getItem: (key) => memory.get(key) ?? null,
    key: (index) => [...memory.keys()][index] ?? null,
    removeItem: (key) => {
      memory.delete(key);
    },
    setItem: (key, value) => {
      memory.set(key, value);
    },
  };
}

const memoryStorage = createMemoryStorage();

/** node 里的 localStorage 存在但一碰就抛（没给 --localstorage-file），探测一次再决定。 */
function safeLocalStorage(): Storage {
  try {
    const storage = globalThis.localStorage;
    if (storage && storage.getItem(AUTO_COLLAPSE_FIRST_PAINT_KEY) !== undefined) return storage;
  } catch {
    // 落到内存兜底
  }
  return memoryStorage;
}

/**
 * 折叠态和首帧镜像都只是便利：localStorage 配额写满或被禁用时丢掉这一笔。
 * 不能抛出去——首帧镜像写在 settings 水合回调里，抛了会让设置永远停在「未水合」。
 */
const quietStorage: StateStorage = {
  getItem: (key) => safeLocalStorage().getItem(key),
  setItem: (key, value) => {
    try {
      safeLocalStorage().setItem(key, value);
    } catch {
      // 写不进就只留在内存
    }
  },
  removeItem: (key) => {
    try {
      safeLocalStorage().removeItem(key);
    } catch {
      // 同上
    }
  },
};

export const useTurnCollapseStore = create<TurnCollapseState>()(
  persist(
    (set) => ({
      byConversation: {},
      toolRowsByConversation: {},
      pureModeByConversation: {},
      recent: [],

      setTurnCollapsed: (conversationId, turnId, collapsed) =>
        set((state) => {
          const current = state.byConversation[conversationId] ?? {};
          if (current[turnId] === collapsed) return state;
          const next = capOldest<TurnCollapseMap>({ ...current, [turnId]: collapsed });
          return boundConversations(
            { ...state.byConversation, [conversationId]: next },
            state.toolRowsByConversation,
            state.pureModeByConversation,
            state.recent,
            conversationId
          );
        }),

      clearTurnCollapsed: (conversationId, turnId) =>
        set((state) => {
          const current = state.byConversation[conversationId];
          if (!current || !(turnId in current)) return state;
          const next = { ...current };
          delete next[turnId];
          const { [conversationId]: _cleared, ...rest } = state.byConversation;
          return {
            byConversation:
              Object.keys(next).length > 0 ? { ...rest, [conversationId]: next } : rest,
          };
        }),

      setTurnsCollapsed: (conversationId, turnIds, collapsed) => {
        if (turnIds.length === 0) return;
        set((state) => {
          const current = state.byConversation[conversationId] ?? {};
          let changed = false;
          for (const turnId of turnIds) {
            if (current[turnId] !== collapsed) {
              changed = true;
              break;
            }
          }
          if (!changed) return state;
          const next = { ...current };
          for (const turnId of turnIds) {
            // 先删后写以刷新键序：避免此前记过的最新轮次停在队首而被 capOldest 淘汰
            delete next[turnId];
            next[turnId] = collapsed;
          }
          return boundConversations(
            { ...state.byConversation, [conversationId]: capOldest(next) },
            state.toolRowsByConversation,
            state.pureModeByConversation,
            state.recent,
            conversationId
          );
        });
      },

      setToolRowCollapsed: (conversationId, rowId, collapsed) =>
        set((state) => applyToolRowOverrides(state, conversationId, { [rowId]: collapsed })),

      setToolRowsCollapsed: (conversationId, rowIds, collapsed) => {
        if (rowIds.length === 0) return;
        set((state) => {
          const changes: Record<string, boolean | null> = {};
          for (const rowId of rowIds) changes[rowId] = collapsed;
          return applyToolRowOverrides(state, conversationId, changes);
        });
      },

      setPureMode: (conversationId, enabled) =>
        set((state) => {
          if (state.pureModeByConversation[conversationId] === enabled) return state;
          return boundConversations(
            state.byConversation,
            state.toolRowsByConversation,
            { ...state.pureModeByConversation, [conversationId]: enabled },
            state.recent,
            conversationId
          );
        }),

      clearPureModeOverride: (conversationId) =>
        set((state) => {
          if (!(conversationId in state.pureModeByConversation)) return state;
          const { [conversationId]: _cleared, ...pureModeByConversation } =
            state.pureModeByConversation;
          return { pureModeByConversation };
        }),

      clearMessageCollapses: (conversationId) => {
        set((state) => {
          const current = state.toolRowsByConversation[conversationId];
          if (!current) return state;
          const changes: Record<string, boolean | null> = {};
          for (const key of Object.keys(current)) {
            if (key.startsWith(MESSAGE_COLLAPSE_PREFIX)) changes[key] = null;
          }
          if (Object.keys(changes).length === 0) return state;
          return applyToolRowOverrides(state, conversationId, changes);
        });
      },

      forgetConversation: (conversationId) => {
        // 没记录过就别动 state：删会话时的空写会把整份折叠态重写一遍 localStorage
        const current = useTurnCollapseStore.getState();
        if (
          !(conversationId in current.byConversation) &&
          !(conversationId in current.toolRowsByConversation) &&
          !(conversationId in current.pureModeByConversation) &&
          !current.recent.includes(conversationId)
        )
          return;
        set((state) => {
          const { [conversationId]: _forgotten, ...byConversation } = state.byConversation;
          const { [conversationId]: _rows, ...toolRowsByConversation } =
            state.toolRowsByConversation;
          const { [conversationId]: _pureMode, ...pureModeByConversation } =
            state.pureModeByConversation;
          return {
            byConversation,
            toolRowsByConversation,
            pureModeByConversation,
            recent: state.recent.filter((id) => id !== conversationId),
          };
        });
      },
    }),
    {
      name: STORE_NAME,
      storage: createJSONStorage(() => quietStorage),
      partialize: (state) => ({
        byConversation: state.byConversation,
        toolRowsByConversation: state.toolRowsByConversation,
        pureModeByConversation: state.pureModeByConversation,
        recent: state.recent,
      }),
    }
  )
);

/** 折叠计算要的 Map；没记录时给同一个空引用，避免每帧换对象。 */
export function turnOverridesFor(map: TurnCollapseMap | undefined): ReadonlyMap<string, boolean> {
  if (!map) return EMPTY_TURN_OVERRIDES;
  const overrides = new Map<string, boolean>();
  for (const [id, collapsed] of Object.entries(map)) overrides.set(id, collapsed);
  return overrides;
}

/**
 * 「完成后自动折叠轮次」开关的首帧快照。
 *
 * settings 走 IPC 读盘，水合是异步的，内存里先是默认值 false。重开会话时如果按这个默认值
 * 渲染，所有历史轮次先展开、等设置回包再收起——就是用户看到的闪烁。开关每次变化时把值
 * 同步镜像到 localStorage，首个渲染帧据此决定折叠默认值。
 */
export function readAutoCollapseFirstPaint(): boolean | null {
  const raw = safeLocalStorage().getItem(AUTO_COLLAPSE_FIRST_PAINT_KEY);
  if (raw === '1') return true;
  if (raw === '0') return false;
  return null;
}

export function writeAutoCollapseFirstPaint(value: boolean): void {
  quietStorage.setItem(AUTO_COLLAPSE_FIRST_PAINT_KEY, value ? '1' : '0');
}

export interface AutoCollapseOldTurnsFirstPaint {
  enabled: boolean;
  hours: number;
}

/**
 * 「旧轮次超过时限默认折叠」开关与时限的首帧快照。
 * 与自动折叠轮次共用同一套原因：settings 异步水合，重开会话时不能先展开再收起。
 */
export function readAutoCollapseOldTurnsFirstPaint(): AutoCollapseOldTurnsFirstPaint | null {
  const raw = safeLocalStorage().getItem(AUTO_COLLAPSE_OLD_TURNS_FIRST_PAINT_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const { enabled, hours } = parsed as { enabled?: unknown; hours?: unknown };
    return typeof enabled === 'boolean'
      ? { enabled, hours: normalizeAutoCollapseOldTurnsHours(hours) }
      : null;
  } catch {
    return null;
  }
}

export function writeAutoCollapseOldTurnsFirstPaint(enabled: boolean, hours: number): void {
  quietStorage.setItem(
    AUTO_COLLAPSE_OLD_TURNS_FIRST_PAINT_KEY,
    JSON.stringify({ enabled, hours: normalizeAutoCollapseOldTurnsHours(hours) })
  );
}

export interface PureModeFirstPaint {
  enabled: boolean;
  keepTurns: PureModeKeepTurns;
}

/** 「纯净模式」开关与保留轮次数量的首帧快照，避免 settings 异步水合前先展开再裁剪闪一下 */
export function readPureModeFirstPaint(): PureModeFirstPaint | null {
  const raw = safeLocalStorage().getItem(PURE_MODE_FIRST_PAINT_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const { enabled, keepTurns } = parsed as { enabled?: unknown; keepTurns?: unknown };
    return typeof enabled === 'boolean'
      ? { enabled, keepTurns: normalizePureModeKeepTurns(keepTurns) }
      : null;
  } catch {
    return null;
  }
}

export function writePureModeFirstPaint(enabled: boolean, keepTurns: number): void {
  quietStorage.setItem(
    PURE_MODE_FIRST_PAINT_KEY,
    JSON.stringify({ enabled, keepTurns: normalizePureModeKeepTurns(keepTurns) })
  );
}
