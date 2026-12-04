import {
  nextPendingReminder,
  type PendingReminderView,
  pendingRemindersOf,
  type SessionReminderSummary,
} from '@shared/reminders';
import { useEffect, useState } from 'react';
import { create } from 'zustand';

const TICK_MS = 30_000;

interface SessionRemindersState {
  /** 根会话 id → 提醒摘要列表；启动全量拉取与增量变更推送均按会话整体替换 */
  byConversation: Record<string, SessionReminderSummary[]>;
  replace: (conversationId: string, reminders: SessionReminderSummary[]) => void;
  replaceAll: (all: Record<string, SessionReminderSummary[]>) => void;
}

export const useSessionRemindersStore = create<SessionRemindersState>((set) => ({
  byConversation: {},
  replace: (conversationId, reminders) =>
    set((state) => {
      const byConversation = { ...state.byConversation };
      if (reminders.length > 0) byConversation[conversationId] = reminders;
      else if (byConversation[conversationId]) delete byConversation[conversationId];
      else return state;
      return { byConversation };
    }),
  replaceAll: (all) => {
    const byConversation: Record<string, SessionReminderSummary[]> = {};
    for (const [id, list] of Object.entries(all)) {
      if (Array.isArray(list) && list.length > 0) byConversation[id] = list;
    }
    set({ byConversation });
  },
}));

/** 取消会话的全部或单条提醒：发 IPC 并在成功前乐观更新本地投影，权威结果随后由推送收敛 */
export async function cancelSessionReminder(
  conversationId: string,
  reminderId?: string
): Promise<void> {
  const store = useSessionRemindersStore.getState();
  const current = store.byConversation[conversationId] ?? [];
  const next = reminderId ? current.filter((item) => item.id !== reminderId) : [];
  store.replace(conversationId, next);
  try {
    await window.electronAPI.agent.cancelReminders?.(conversationId, reminderId);
  } catch {
    // 失败时下次推送或重拉会恢复权威状态
  }
}

/** 订阅单个会话的全部未到点提醒（供 ReminderBar 列表展示与逐条取消） */
export function usePendingReminders(
  conversationId: string | undefined,
  enabled = true
): { reminders: SessionReminderSummary[]; now: number } {
  const list = useSessionRemindersStore((state) =>
    enabled && conversationId ? state.byConversation[conversationId] : undefined
  );
  const [, setTick] = useState(0);
  const hasItems = Boolean(list && list.length > 0);
  useEffect(() => {
    if (!hasItems) return;
    const timer = setInterval(() => setTick((n) => n + 1), TICK_MS);
    return () => clearInterval(timer);
  }, [hasItems]);
  const now = Date.now();
  if (!enabled || !list || list.length === 0) return { reminders: [], now };
  return { reminders: pendingRemindersOf(list, now), now };
}

/** 订阅单个会话的下一条未到点提醒；只在有提醒时启 30s 刷新定时器以更新剩余时间与过期退出 */
export function usePendingReminder(
  conversationId: string | undefined,
  enabled = true
): { reminder: PendingReminderView | undefined; now: number } {
  const list = useSessionRemindersStore((state) =>
    enabled && conversationId ? state.byConversation[conversationId] : undefined
  );
  const [, setTick] = useState(0);
  const hasItems = Boolean(list && list.length > 0);
  useEffect(() => {
    if (!hasItems) return;
    const timer = setInterval(() => setTick((n) => n + 1), TICK_MS);
    return () => clearInterval(timer);
  }, [hasItems]);
  const now = Date.now();
  if (!enabled || !list || list.length === 0) return { reminder: undefined, now };
  return { reminder: nextPendingReminder(list, now), now };
}
