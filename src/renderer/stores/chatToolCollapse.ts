import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

/** 行 key 只在会话内唯一，跨会话必须带会话 id 才不会串行 */
const SCOPE_SEPARATOR = '\u0000';

export function toolRowCollapseScope(conversationId: string | undefined, rowKey: string): string {
  return `${conversationId ?? ''}${SCOPE_SEPARATOR}${rowKey}`;
}

/** node 环境（单测）没有可用的 localStorage：拿不到就只留内存态，不要在建 store 时就炸 */
function browserStorage(): Storage {
  const storage = globalThis.localStorage;
  // zustand 只认「拿不到就抛」，不认返回 undefined
  if (!storage || typeof storage.setItem !== 'function') throw new Error('no localStorage');
  return storage;
}

interface ChatToolCollapseState {
  /** 用户手动收起过的「默认展开」工具行/卡片，键见 toolRowCollapseScope */
  collapsed: Record<string, true>;
  setRowCollapsed: (scope: string, collapsed: boolean) => void;
  forgetConversation: (conversationId: string) => void;
}

/**
 * 带图的工具行/卡片默认展开，用户收起过的那一行不再自己打开。收起选择按「会话 + 行 key」
 * 记在这里并落 localStorage：窗口失焦/聚焦会重建时间线、renderer 也会被重载，行里的局部
 * state 跟着清零，选择只放在组件里就等于没记（切 Code/Bot 丢 Changes 折叠态是同一个坑）。
 */
export const useChatToolCollapse = create<ChatToolCollapseState>()(
  persist(
    (set, get) => ({
      collapsed: {},
      setRowCollapsed: (scope, collapsed) => {
        if ((get().collapsed[scope] === true) === collapsed) return;
        const next = { ...get().collapsed };
        if (collapsed) next[scope] = true;
        else delete next[scope];
        set({ collapsed: next });
      },
      forgetConversation: (conversationId) => {
        const prefix = `${conversationId}${SCOPE_SEPARATOR}`;
        const kept = Object.entries(get().collapsed).filter(([scope]) => !scope.startsWith(prefix));
        // 没有这个会话的记录就别写盘：删会话是热路径，不必每次都碰 localStorage
        if (kept.length === Object.keys(get().collapsed).length) return;
        set({
          collapsed: Object.fromEntries(kept),
        });
      },
    }),
    {
      name: 'enso-chat-tool-collapse',
      storage: createJSONStorage(browserStorage),
      partialize: (state) => ({ collapsed: state.collapsed }),
    }
  )
);

/** 会话被删除时连它记下的收起选择一起清掉，不在 localStorage 里留孤儿行 */
export function forgetToolRowCollapse(conversationId: string): void {
  useChatToolCollapse.getState().forgetConversation(conversationId);
}
