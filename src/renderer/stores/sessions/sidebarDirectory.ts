import {
  conversationHasRunningChild,
  type PendingAskMark,
  userAskCount,
} from '@shared/conversationDotTone';
import { queuedStartOf, queuePositions } from '@shared/secretary/queuedSession';
import type { GoalUpstreamRetry } from '@shared/upstreamRecovery';

export interface SidebarDirectoryEntry {
  id: string;
  title: string;
  status: string;
  spawning: boolean;
  /** 子会话、subagent 或后台任务仍在跑时侧栏仍显示蓝点，即使本会话 idle */
  hasRunningChild?: boolean;
  pinned?: boolean;
  archived?: boolean;
  archivedAt?: number;
  muted?: boolean;
  createdAt: number;
  projectId: string;
  lastActiveAt?: number;
  lastUserPromptAt?: number;
  messages: { timestamp?: number }[];
  forkedFromConversationId?: string;
  unread?: boolean;
  activeRenewedAt?: number;
  pendingAsks?: readonly PendingAskMark[];
  pendingApprovals?: readonly unknown[];
  coworkerIds?: readonly string[];
  coworkerName?: string;
  child?: { agentInstanceName?: string };
  subagents?: readonly { status: string }[];
  backgroundTasks?: readonly { status: string }[];
  parentId?: string;
  sessionFile?: string;
  worktree?: { path?: string; branch?: string };
  /** 由秘书派出；只用于显示标记 */
  secretaryOrigin?: { secretaryConversationId: string; secretaryId?: string };
  /** 有 queuedStart 且尚未失败 */
  queued?: boolean;
  queuePosition?: number;
  queueFailed?: string;
  /** 续跑中（active）与等上游恢复（waiting + retry）：活跃中判定与状态图标 */
  goal?: { status: string; retry?: GoalUpstreamRetry };
}

type Source = {
  id?: string;
  title: string;
  status?: string;
  spawning?: boolean;
  pinned?: boolean;
  archived?: boolean;
  archivedAt?: number;
  muted?: boolean;
  createdAt: number;
  projectId: string;
  lastActiveAt?: number;
  lastUserPromptAt?: number;
  messages: { timestamp?: number }[];
  forkedFromConversationId?: string;
  unread?: boolean;
  activeRenewedAt?: number;
  pendingAsks?: readonly PendingAskMark[];
  pendingApprovals?: readonly unknown[];
  coworkerIds?: readonly string[];
  coworkerName?: string;
  child?: { agentInstanceName?: string; mode?: 'task' | 'coworker' };
  subagents?: readonly { status: string }[];
  backgroundTasks?: readonly { status: string }[];
  parentId?: string;
  sessionFile?: string;
  worktree?: { path?: string; branch?: string };
  reloading?: boolean;
  btwParentId?: string;
  secretaryOrigin?: { secretaryConversationId: string; secretaryId?: string };
  queuedStart?: unknown;
  goal?: { status: string; retry?: GoalUpstreamRetry };
};

function lastActiveAt(conversation: Source): number | undefined {
  return conversation.messages.at(-1)?.timestamp ?? conversation.lastActiveAt;
}

function project(conversation: Source, hasRunningChild: boolean): SidebarDirectoryEntry {
  const queued = queuedStartOf(conversation);
  return {
    id: conversation.id ?? '',
    title: conversation.title,
    status: conversation.status ?? 'idle',
    spawning: conversation.spawning === true,
    hasRunningChild,
    pinned: conversation.pinned,
    archived: conversation.archived,
    archivedAt: conversation.archivedAt,
    muted: conversation.muted,
    createdAt: conversation.createdAt,
    projectId: conversation.projectId,
    lastActiveAt: lastActiveAt(conversation),
    ...(conversation.lastUserPromptAt !== undefined
      ? { lastUserPromptAt: conversation.lastUserPromptAt }
      : {}),
    messages: [],
    forkedFromConversationId: conversation.forkedFromConversationId,
    unread: conversation.unread,
    activeRenewedAt: conversation.activeRenewedAt,
    pendingAsks: conversation.pendingAsks,
    pendingApprovals: conversation.pendingApprovals,
    coworkerIds: conversation.coworkerIds,
    coworkerName: conversation.coworkerName,
    child: conversation.child,
    subagents: conversation.subagents,
    backgroundTasks: conversation.backgroundTasks?.map(({ status }) => ({ status })),
    parentId: conversation.parentId,
    sessionFile: conversation.sessionFile,
    worktree: conversation.worktree
      ? {
          ...(conversation.worktree.path ? { path: conversation.worktree.path } : {}),
          ...(conversation.worktree.branch ? { branch: conversation.worktree.branch } : {}),
        }
      : undefined,
    secretaryOrigin: conversation.secretaryOrigin,
    ...(conversation.goal
      ? {
          goal: {
            status: conversation.goal.status,
            ...(conversation.goal.retry ? { retry: conversation.goal.retry } : {}),
          },
        }
      : {}),
    ...(queued
      ? {
          queued: !queued.failed,
          ...(queued.failed ? { queueFailed: queued.failed.error } : {}),
        }
      : {}),
  };
}

function fingerprint(entry: SidebarDirectoryEntry): string {
  return JSON.stringify(entry);
}

let cached: {
  source: Record<string, Source | undefined>;
  prints: string[];
  value: Record<string, SidebarDirectoryEntry>;
} | null = null;

export function selectSidebarConversations(
  conversations: Record<string, Source | undefined>
): Record<string, SidebarDirectoryEntry> {
  if (cached?.source === conversations) return cached.value;
  const next: Record<string, SidebarDirectoryEntry> = {};
  const prints: string[] = [];
  const positions = queuePositions(conversations);
  for (const [id, conversation] of Object.entries(conversations)) {
    if (!conversation) continue;
    if (conversation.btwParentId) continue;
    const entry = project(
      conversation,
      conversationHasRunningChild(
        {
          status: conversation.status ?? 'idle',
          spawning: conversation.spawning,
          subagents: conversation.subagents,
          coworkerIds: conversation.coworkerIds,
          backgroundTasks: conversation.backgroundTasks,
        },
        conversations
      )
    );
    const position = entry.queued ? positions.get(id) : undefined;
    if (position) entry.queuePosition = position;
    next[id] = entry;
    prints.push(`${id}:${fingerprint(entry)}`);
  }
  if (
    cached &&
    cached.prints.length === prints.length &&
    cached.prints.every((item, i) => item === prints[i])
  ) {
    cached = { source: conversations, prints, value: cached.value };
    return cached.value;
  }
  cached = { source: conversations, prints, value: next };
  return next;
}

export interface ChatCandidateConversation {
  id: string;
  title: string;
  projectId: string;
  parentId?: string;
  sessionFile?: string;
  createdAt: number;
}

let cachedChatCandidates: {
  source: Record<string, Source | undefined>;
  print: string;
  value: ChatCandidateConversation[];
} | null = null;

/** 只投影 @chat 候选实际使用的字段，流式正文和状态变化时保持引用稳定。 */
export function selectChatCandidateConversations(
  conversations: Record<string, Source | undefined>
): ChatCandidateConversation[] {
  if (cachedChatCandidates?.source === conversations) return cachedChatCandidates.value;
  const next: ChatCandidateConversation[] = [];
  for (const [id, conversation] of Object.entries(conversations)) {
    if (
      !conversation ||
      conversation.parentId ||
      conversation.btwParentId ||
      !conversation.sessionFile
    )
      continue;
    next.push({
      id: conversation.id ?? id,
      title: conversation.title,
      projectId: conversation.projectId,
      sessionFile: conversation.sessionFile,
      createdAt: conversation.createdAt,
    });
  }
  const print = JSON.stringify(next);
  const value = cachedChatCandidates?.print === print ? cachedChatCandidates.value : next;
  cachedChatCandidates = { source: conversations, print, value };
  return value;
}

export interface CoworkerTabConversation {
  id: string;
  title: string;
  status: string;
  spawning: boolean;
  pendingApprovalCount: number;
  pendingAskCount: number;
  coworkerName?: string;
  child?: { agentInstanceName?: string };
  mode: 'task' | 'coworker';
  reloading: boolean;
}

interface CoworkerTabsCache {
  source: Record<string, Source | undefined>;
  print: string;
  value: CoworkerTabConversation[];
}

const EMPTY_COWORKER_TABS: CoworkerTabConversation[] = [];
const cachedCoworkerTabs = new WeakMap<Source, CoworkerTabsCache>();

/** 当前 tab 条的窄投影，避免其它会话事件触发 CoworkerTabs 重渲染。 */
export function selectCoworkerTabConversations(
  conversations: Record<string, Source | undefined>,
  parentId: string
): CoworkerTabConversation[] {
  const parent = conversations[parentId];
  if (!parent) return EMPTY_COWORKER_TABS;
  const cached = cachedCoworkerTabs.get(parent);
  if (cached?.source === conversations) return cached.value;
  const next = (parent.coworkerIds ?? []).flatMap((id): CoworkerTabConversation[] => {
    const conversation = conversations[id];
    return conversation
      ? [
          {
            id: conversation.id ?? id,
            title: conversation.title,
            status: conversation.status ?? 'idle',
            spawning: conversation.spawning === true,
            pendingApprovalCount: conversation.pendingApprovals?.length ?? 0,
            pendingAskCount: userAskCount(conversation.pendingAsks),
            coworkerName: conversation.coworkerName,
            child: conversation.child?.agentInstanceName
              ? { agentInstanceName: conversation.child.agentInstanceName }
              : undefined,
            mode: conversation.child?.mode === 'task' ? 'task' : 'coworker',
            reloading: conversation.reloading === true,
          },
        ]
      : [];
  });
  const print = JSON.stringify(next);
  const value = cached?.print === print ? cached.value : next;
  cachedCoworkerTabs.set(parent, { source: conversations, print, value });
  return value;
}
