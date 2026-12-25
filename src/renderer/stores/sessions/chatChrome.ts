import { conversationCwd } from '@shared/conversationCwd';
import { conversationHasRunningChild } from '@shared/conversationDotTone';
import { queuedStartOf, queuePositions } from '@shared/secretary/queuedSession';
import type { Conversation } from './index';
import { chatSurfaceBusy } from './messageCache';

export interface ChatChrome {
  id: string;
  parentId: string;
  projectId: string;
  parentProjectId: string;
  status: Conversation['status'];
  spawning: boolean;
  started: boolean;
  sessionFile?: string;
  parentStarted: boolean;
  parentStatus: Conversation['status'];
  parentSessionFile?: string;
  parentWorktreeMissing?: boolean;
  parentWorktreePath?: string;
  parentWorktreeBranch?: string;
  lastProviderId?: string;
  lastModelId?: string;
  parentLastProviderId?: string;
  parentLastModelId?: string;
  reasoningEnabled?: boolean;
  thinkingLevel: Conversation['thinkingLevel'];
  resolvedThinkingLevel?: Conversation['resolvedThinkingLevel'];
  presetId?: string;
  approvalMode: Conversation['approvalMode'];
  autoRejectApprovals: Conversation['autoRejectApprovals'];
  draftText?: Conversation['draftText'];
  draftImages?: Conversation['draftImages'];
  draftAppend?: Conversation['draftAppend'];
  commands: Conversation['commands'];
  compactionError?: string;
  agentType?: Conversation['agentType'];
  parentHasRunningChild: boolean;
  retry: Conversation['retry'];
  upstreamRetry?: Conversation['upstreamRetry'];
  pendingApprovals: Conversation['pendingApprovals'];
  pendingAsks: Conversation['pendingAsks'];
  backgroundTasks: Conversation['backgroundTasks'];
  subagents: Conversation['subagents'];
  queuedMessages: Conversation['queuedMessages'];
  goal: Conversation['goal'];
  planState: Conversation['planState'];
  rewinding?: boolean;
  restoringFiles?: boolean;
  childLockedProfileId?: string;
  displayedParentId?: string;
  busy: boolean;
  queued?: boolean;
  queuePosition?: number;
  queueFailed?: string;
}

/**
 * 无选中会话时的展示分支：
 * - 'hydrating'：useSessionsStore 尚未完成持久化水合，不闪现空会话提示且挂 data-timeline-loading；
 * - 'empty'：水合已完成且确实无选中会话，显示引导占位；
 * - null：已有选中会话。
 */
export function selectEmptyChatState(
  chrome: ChatChrome | null,
  sessionsHydrated: boolean
): 'hydrating' | 'empty' | null {
  if (chrome) return null;
  return sessionsHydrated ? 'empty' : 'hydrating';
}

/** 会话自己的工作目录（与 agent 的 cwd 同源）：顶栏复制路径、时间线解析相对路径都用它 */
export function chatWorkspacePath(
  chrome: Pick<ChatChrome, 'parentId' | 'parentWorktreePath'> | null,
  project: { kind?: string; path: string } | undefined
): string | undefined {
  if (!chrome || !project) return chrome?.parentWorktreePath;
  return (
    conversationCwd({
      kind: project.kind,
      canonicalPath: project.path,
      conversationId: chrome.parentId,
      worktreePath: chrome.parentWorktreePath,
    }) ?? undefined
  );
}

/** 状态栏「工作目录」：临时会话是会话目录，其余仍是项目根（不跟 worktree），与 Main 的 @ 搜索根同规则 */
export function chatProjectRoot(
  ownerId: string,
  project: { kind?: string; path: string }
): string | undefined {
  if (project.kind !== 'scratch') return project.path;
  return (
    conversationCwd({ kind: 'scratch', canonicalPath: project.path, conversationId: ownerId }) ??
    undefined
  );
}

type SessionsSlice = {
  activeId: string | null;
  conversations: Record<string, Conversation | undefined>;
};

export function displayedConversationId(state: SessionsSlice): string | null {
  const active = state.activeId ? state.conversations[state.activeId] : undefined;
  if (!active) return null;
  if (!active.activeTabId) return active.id;
  return state.conversations[active.activeTabId]?.id ?? active.id;
}

/** 聊天框/工具条用的会话切片：不含 messages，思考流式时字段引用保持稳定。 */
export function selectChatChrome(state: SessionsSlice): ChatChrome | null {
  const parent = state.activeId ? state.conversations[state.activeId] : undefined;
  if (!parent) return null;
  const displayed = parent.activeTabId
    ? (state.conversations[parent.activeTabId] ?? parent)
    : parent;
  const queued = queuedStartOf(displayed);
  return {
    id: displayed.id,
    parentId: parent.id,
    projectId: displayed.projectId,
    parentProjectId: parent.projectId,
    status: displayed.status,
    spawning: displayed.spawning,
    started: displayed.started,
    sessionFile: displayed.sessionFile,
    parentStarted: parent.started,
    parentStatus: parent.status,
    parentSessionFile: parent.sessionFile,
    parentWorktreeMissing: parent.worktreeMissing,
    parentWorktreePath: parent.worktree?.path,
    parentWorktreeBranch: parent.worktree?.branch,
    lastProviderId: displayed.lastProviderId,
    lastModelId: displayed.lastModelId,
    parentLastProviderId: parent.lastProviderId,
    parentLastModelId: parent.lastModelId,
    reasoningEnabled: displayed.reasoningEnabled,
    thinkingLevel: displayed.thinkingLevel,
    resolvedThinkingLevel: displayed.resolvedThinkingLevel,
    presetId: displayed.presetId,
    approvalMode: displayed.approvalMode,
    autoRejectApprovals: displayed.autoRejectApprovals,
    draftText: displayed.draftText,
    draftImages: displayed.draftImages,
    draftAppend: displayed.draftAppend,
    commands: displayed.commands,
    compactionError: displayed.compactionError,
    agentType: displayed.agentType,
    parentHasRunningChild: conversationHasRunningChild(parent, state.conversations),
    retry: displayed.retry,
    ...(displayed.upstreamRetry ? { upstreamRetry: displayed.upstreamRetry } : {}),
    pendingApprovals: displayed.pendingApprovals,
    pendingAsks: displayed.pendingAsks,
    backgroundTasks: displayed.backgroundTasks,
    subagents: displayed.subagents,
    queuedMessages: displayed.queuedMessages,
    goal: displayed.goal,
    planState: displayed.planState,
    rewinding: displayed.rewinding,
    restoringFiles: displayed.restoringFiles,
    childLockedProfileId: displayed.child?.lockedProfileId,
    displayedParentId: displayed.parentId,
    busy: chatSurfaceBusy(displayed),
    queued: Boolean(queued && !queued.failed),
    queuePosition:
      queued && !queued.failed ? queuePositions(state.conversations).get(displayed.id) : undefined,
    queueFailed: queued?.failed?.error,
  };
}
