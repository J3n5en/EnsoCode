import {
  nextPendingReminder,
  type PendingReminderView,
  REMINDER_OVERDUE_GRACE_MS,
  type SessionReminderSummary,
} from '@shared/reminders';
import { useEffect, useState } from 'react';
import { create } from 'zustand';

const TICK_MS = 30_000;

/**
 * 界面要列出的提醒：未超宽限期的，以及暂停中的（暂停不动 dueAt，过点后仍要能恢复/删除）。
 * 排序与 pendingRemindersOf 一致：按到点时间升序。
 */
export function listedRemindersOf<T extends SessionReminderSummary>(
  reminders: readonly T[],
  now: number
): T[] {
  return reminders
    .filter((item) => item.paused === true || item.dueAt > now - REMINDER_OVERDUE_GRACE_MS)
    .sort((a, b) => a.dueAt - b.dueAt);
}

export interface ListedReminder {
  conversationId: string;
  reminder: SessionReminderSummary;
}

/** 跨会话的全部提醒，按到点时间升序（暂停的同样按 dueAt 排） */
export function allListedReminders(
  byConversation: Record<string, SessionReminderSummary[]>,
  now: number
): ListedReminder[] {
  return Object.entries(byConversation)
    .flatMap(([conversationId, list]) =>
      listedRemindersOf(list, now).map((reminder) => ({ conversationId, reminder }))
    )
    .sort((a, b) => a.reminder.dueAt - b.reminder.dueAt);
}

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
  return { reminders: listedRemindersOf(list, now), now };
}

/** 订阅全部会话的提醒（设置页「会话提醒」用），有提醒时 30s 刷新倒计时 */
export function useAllReminders(): { items: ListedReminder[]; now: number } {
  const byConversation = useSessionRemindersStore((state) => state.byConversation);
  const [, setTick] = useState(0);
  const hasItems = Object.keys(byConversation).length > 0;
  useEffect(() => {
    if (!hasItems) return;
    const timer = setInterval(() => setTick((n) => n + 1), TICK_MS);
    return () => clearInterval(timer);
  }, [hasItems]);
  const now = Date.now();
  return { items: allListedReminders(byConversation, now), now };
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
