import type { BotChat, Delegation } from '@shared/types/bot';
import { isActiveDelegation } from './delegations';
import type { BotSessions } from './projection';

export const MAX_HOT_BOT_CHATS = 5;

export interface EvictColdBotParams<TTimeline> {
  chats: readonly BotChat[];
  view: { kind: 'chat'; chatId: string } | { kind: 'inbox' } | null;
  timelines: Record<string, TTimeline>;
  sessions: BotSessions;
  delegations: readonly Delegation[];
  recentChatIds: readonly string[];
  maxHot?: number;
}

export interface EvictColdBotResult<TTimeline> {
  timelines: Record<string, TTimeline>;
  sessions: BotSessions;
  evictedSessionIds: string[];
}

function isProtectedSession(session: BotSessions[string] | undefined): boolean {
  if (!session) return false;
  return (
    session.status === 'running' ||
    session.pendingApprovals.length > 0 ||
    session.pendingAsks.length > 0
  );
}

/**
 * 冷回收非当前视图的 Bot 群时间线与成员会话投影：
 * - 始终保留当前视图聊天（含其活跃话题 / 根群）、最近访问的 maxHot 个聊天
 * - 始终保留运行中 / 有待审批或提问的会话，以及进行中的委派子会话
 * - 被回收的会话 id 一并返回，供 store 清理 seeding 缓存以便重访时重新拉取
 */
export function evictColdBotState<TTimeline>({
  chats,
  view,
  timelines,
  sessions,
  delegations,
  recentChatIds,
  maxHot = MAX_HOT_BOT_CHATS,
}: EvictColdBotParams<TTimeline>): EvictColdBotResult<TTimeline> {
  const chatById = new Map<string, BotChat>();
  for (const chat of chats) chatById.set(chat.id, chat);

  const pinnedChatIds = new Set<string>();
  const addWithRelated = (chatId: string) => {
    pinnedChatIds.add(chatId);
    const chat = chatById.get(chatId);
    if (chat?.activeThreadId) pinnedChatIds.add(chat.activeThreadId);
    if (chat?.parentId) pinnedChatIds.add(chat.parentId);
  };

  if (view?.kind === 'chat') addWithRelated(view.chatId);

  const hotChatIds = new Set<string>(pinnedChatIds);
  for (let i = recentChatIds.length - 1; i >= 0 && hotChatIds.size < maxHot; i--) {
    const id = recentChatIds[i];
    if (chatById.has(id) || id in timelines) {
      hotChatIds.add(id);
      const chat = chatById.get(id);
      if (chat?.activeThreadId) hotChatIds.add(chat.activeThreadId);
    }
  }

  // 未达到上限时保留现有已加载聊天，避免刚启动未切视图时误回收
  for (const id of Object.keys(timelines)) {
    if (hotChatIds.size >= maxHot) break;
    hotChatIds.add(id);
  }

  const protectedSessionIds = new Set<string>();
  for (const [id, session] of Object.entries(sessions)) {
    if (isProtectedSession(session)) protectedSessionIds.add(id);
  }
  for (const item of delegations) {
    if (isActiveDelegation(item.state)) protectedSessionIds.add(item.childConversationId);
  }

  const hotSessionIds = new Set<string>(protectedSessionIds);
  for (const chat of chats) {
    const chatSessionIds = Object.values(chat.sessions).map((s) => s.conversationId);
    const hasProtected = chatSessionIds.some((id) => protectedSessionIds.has(id));
    if (hasProtected) hotChatIds.add(chat.id);
    if (hotChatIds.has(chat.id)) {
      for (const id of chatSessionIds) hotSessionIds.add(id);
    }
  }

  let timelinesChanged = false;
  let nextTimelines = timelines;
  if (Object.keys(timelines).length > maxHot) {
    const kept: Record<string, TTimeline> = {};
    for (const [chatId, timeline] of Object.entries(timelines)) {
      if (hotChatIds.has(chatId)) {
        kept[chatId] = timeline;
      } else {
        timelinesChanged = true;
      }
    }
    if (timelinesChanged) nextTimelines = kept;
  }

  const evictedSessionIds: string[] = [];
  let sessionsChanged = false;
  let nextSessions = sessions;
  if (Object.keys(sessions).length > maxHot) {
    const kept: BotSessions = {};
    for (const [id, session] of Object.entries(sessions)) {
      if (hotSessionIds.has(id)) {
        kept[id] = session;
      } else {
        sessionsChanged = true;
        evictedSessionIds.push(id);
      }
    }
    if (sessionsChanged) nextSessions = kept;
  }

  return {
    timelines: nextTimelines,
    sessions: nextSessions,
    evictedSessionIds,
  };
}
