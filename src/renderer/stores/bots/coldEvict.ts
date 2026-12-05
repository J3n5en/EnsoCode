import type { BotChat, Delegation } from '@shared/types/bot';
import { emptyProjection, type SessionProjection } from '@/stores/sessions/reducer';
import { isActiveDelegation } from './delegations';
import type { BotSessions } from './projection';
import { directMarker } from './unread';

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
 * - 其余会话收成轻量投影（状态、待审批、待提问、最后一条消息），id 仍返回，重访时重新拉全文
 */

function isSlim(session: SessionProjection): boolean {
  return (
    session.messages.length <= 1 &&
    session.customEntries.length === 0 &&
    session.commands.length === 0 &&
    Object.keys(session.toolOutputs).length === 0 &&
    Object.keys(session.dispatchMainEvents).length === 0 &&
    session.priorGenerations === undefined
  );
}

function previewText(message: SessionProjection['messages'][number]): string {
  return message.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function lastKeptMessage(
  messages: SessionProjection['messages']
): SessionProjection['messages'][number] | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if ((message.role === 'user' || message.role === 'assistant') && previewText(message)) {
      return message;
    }
  }
  return messages.at(-1);
}

function slimSession(session: SessionProjection): SessionProjection {
  if (isSlim(session)) return session;
  const keptMessage = lastKeptMessage(session.messages);
  const messages = keptMessage ? [keptMessage] : [];
  const confirmed = messages.filter((message) => !message.optimistic).length;
  const historyBaseIndex = directMarker(session) - confirmed;
  return {
    ...emptyProjection,
    status: session.status,
    error: session.error,
    interrupted: session.interrupted,
    ended: session.ended,
    generation: session.generation,
    lastSeq: session.lastSeq,
    activeMs: session.activeMs,
    pendingApprovals: session.pendingApprovals,
    pendingAsks: session.pendingAsks,
    messages,
    ...(historyBaseIndex > 0 ? { historyBaseIndex } : {}),
  };
}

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
        const slim = slimSession(session);
        if (slim !== session) sessionsChanged = true;
        kept[id] = slim;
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
