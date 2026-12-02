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
 */
export type TurnCollapseMap = Record<string, boolean>;

/** 每个会话最多记住多少条；超出按写入顺序丢最早的，历史很长的会话不会无限增长。 */
export const TURN_COLLAPSE_LIMIT = 400;

const STORE_NAME = 'enso-turn-collapse';
const AUTO_COLLAPSE_FIRST_PAINT_KEY = 'enso-auto-collapse-turns';

export const EMPTY_TURN_OVERRIDES: ReadonlyMap<string, boolean> = new Map();

interface TurnCollapseState {
  byConversation: Record<string, TurnCollapseMap>;
  setTurnCollapsed: (conversationId: string, turnId: string, collapsed: boolean) => void;
  forgetConversation: (conversationId: string) => void;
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

      setTurnCollapsed: (conversationId, turnId, collapsed) =>
        set((state) => {
          const current = state.byConversation[conversationId] ?? {};
          if (current[turnId] === collapsed) return state;
          const next: TurnCollapseMap = { ...current, [turnId]: collapsed };
          // 对象的插入顺序即写入顺序：超限时丢最早写入的那些
          const ids = Object.keys(next);
          for (const stale of ids.slice(0, Math.max(0, ids.length - TURN_COLLAPSE_LIMIT))) {
            delete next[stale];
          }
          return { byConversation: { ...state.byConversation, [conversationId]: next } };
        }),

      forgetConversation: (conversationId) => {
        // 没记录过就别动 state：删会话时的空写会把整份折叠态重写一遍 localStorage
        if (!(conversationId in useTurnCollapseStore.getState().byConversation)) return;
        set((state) => {
          const { [conversationId]: _forgotten, ...byConversation } = state.byConversation;
          return { byConversation };
        });
      },
    }),
    {
      name: STORE_NAME,
      storage: createJSONStorage(() => quietStorage),
      partialize: (state) => ({ byConversation: state.byConversation }),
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
