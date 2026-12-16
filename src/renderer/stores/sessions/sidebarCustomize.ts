import {
  conversationDotTone,
  conversationHasRunningChild,
  type PendingAskMark,
  userAskCount,
} from '@shared/conversationDotTone';
import { projectDisplayName } from '@shared/projectName';
import type { Project } from '@shared/types';
import { type GoalUpstreamRetry, isUpstreamWaitingGoal } from '@shared/upstreamRecovery';
import type {
  SidebarCustomizeState,
  SidebarGroupBy,
  SidebarSortBy,
} from '@/stores/settings/sidebarCustomizeStorage';

export interface CustomizeConversation {
  id?: string;
  projectId: string;
  parentId?: string;
  pinned?: boolean;
  archived?: boolean;
  createdAt: number;
  lastActiveAt?: number;
  lastUserPromptAt?: number;
  messages: { timestamp?: number }[];
  status?: string;
  spawning?: boolean;
  unread?: boolean;
  pendingAsks?: readonly PendingAskMark[];
  pendingApprovals?: readonly unknown[];
  coworkerIds?: readonly string[];
  subagents?: readonly { status: string }[];
  backgroundTasks?: readonly { status: string }[];
  worktree?: { path?: string; branch?: string };
  secretaryOrigin?: { secretaryConversationId: string; secretaryId?: string };
  queued?: boolean;
  queueFailed?: string;
  goal?: { status: string; retry?: GoalUpstreamRetry };
}

type Conversations = Record<string, CustomizeConversation | undefined>;

const DAY_MS = 86_400_000;

export const BUILTIN_DECORATION_KEYS = [
  'worktree',
  'subagents',
  'backgroundTasks',
  'reminders',
] as const;

export type BuiltinDecorationKey = (typeof BUILTIN_DECORATION_KEYS)[number];

export interface SidebarEnvironmentOption {
  id: string;
  label: string;
  kind: 'local' | 'ssh';
}

export interface SidebarSectionBucket {
  id: string;
  kind:
    | 'status-needs-input'
    | 'status-running'
    | 'status-unread'
    | 'status-idle'
    | 'inbox-inbox'
    | 'inbox-working'
    | 'inbox-resolved'
    | 'location-local'
    | 'location-ssh'
    | 'none';
  label: string;
  ids: string[];
  /** Inbox Mode 下的 Working 分节可贴底展示 */
  stickyBottom?: boolean;
}

function rootConversation(
  id: string,
  conversations: Conversations
): CustomizeConversation | undefined {
  const c = conversations[id];
  return c && !c.parentId ? c : undefined;
}

export function conversationUpdatedAt(conversation: CustomizeConversation): number {
  return (
    conversation.messages.at(-1)?.timestamp ?? conversation.lastActiveAt ?? conversation.createdAt
  );
}

export function conversationPromptAt(conversation: CustomizeConversation): number {
  return conversation.lastUserPromptAt ?? conversationUpdatedAt(conversation);
}

export function conversationSortTimestamp(
  conversation: CustomizeConversation,
  sortBy: SidebarSortBy
): number {
  return sortBy === 'last_prompt'
    ? conversationPromptAt(conversation)
    : conversationUpdatedAt(conversation);
}

/** 从项目列表提取环境列表（有 SSH 项目时才存在多环境） */
export function listSidebarEnvironments(projects: readonly Project[]): SidebarEnvironmentOption[] {
  const envs: SidebarEnvironmentOption[] = [{ id: 'local', label: 'This Computer', kind: 'local' }];
  const seen = new Set<string>();
  for (const project of projects) {
    if (project.kind !== 'ssh') continue;
    const host = project.sshHost || project.sshConnectionName || project.sshConnectionId;
    if (!host) continue;
    const id = `ssh:${host}`;
    if (seen.has(id)) continue;
    seen.add(id);
    envs.push({
      id,
      label: project.sshConnectionName || host,
      kind: 'ssh',
    });
  }
  return envs;
}

export function projectEnvironmentId(project: Project | undefined): string {
  if (project?.kind === 'ssh') {
    const host = project.sshHost || project.sshConnectionName || project.sshConnectionId;
    if (host) return `ssh:${host}`;
  }
  return 'local';
}

export function hasRemoteEnvironments(projects: readonly Project[]): boolean {
  return listSidebarEnvironments(projects).length > 1;
}

/** 能力裁剪：无远端环境时 location 静默回落 project */
export function effectiveGroupBy(
  state: Pick<SidebarCustomizeState, 'groupBy'>,
  hasRemote: boolean
): SidebarGroupBy {
  if (state.groupBy === 'location' && !hasRemote) return 'project';
  return state.groupBy;
}

export function isInboxViewActive(
  state: Pick<SidebarCustomizeState, 'inboxMode' | 'archivedOnly'>
): boolean {
  return state.inboxMode && !state.archivedOnly;
}

/** 分组 = 状态 或 Inbox Mode 时锁定排序 */
export function isSortLocked(
  state: Pick<SidebarCustomizeState, 'groupBy' | 'inboxMode' | 'archivedOnly'>,
  hasRemote: boolean
): boolean {
  if (isInboxViewActive(state)) return true;
  return effectiveGroupBy(state, hasRemote) === 'status';
}

/** 是否有任何非默认自定义项处于激活态（用于菜单按钮红点/高亮提示） */
export function hasActiveSidebarCustomization(
  state: SidebarCustomizeState,
  hasRemote: boolean
): boolean {
  if (state.archivedOnly) return true;
  if (state.inboxMode) return true;
  if (effectiveGroupBy(state, hasRemote) !== 'project') return true;
  if (state.projectSortBy !== 'manual') return true;
  if (state.lastActivityDays > 0) return true;
  if (state.environmentFilter !== 'all') return true;
  if (!state.showSecretary || !state.showScratch) return true;
  if (state.showSubtitle) return true;
  if (state.hiddenDecorations.length > 0) return true;
  if (state.autoPin) return true;
  return false;
}

function isConversationWaiting(
  conversation: CustomizeConversation,
  conversations: Conversations,
  pendingReminderIds: ReadonlySet<string>,
  id: string
): boolean {
  if ((conversation.pendingApprovals?.length ?? 0) > 0) return true;
  return (
    sidebarConversationTone(conversation, conversations, pendingReminderIds.has(id)) === 'waiting'
  );
}

export function sidebarConversationTone(
  conversation: CustomizeConversation,
  conversations: Conversations,
  pendingReminder = false
) {
  return conversationDotTone({
    status: conversation.queueFailed ? 'failed' : (conversation.status ?? 'idle'),
    spawning: conversation.spawning,
    unread: conversation.unread,
    pendingAskCount: userAskCount(conversation.pendingAsks),
    queued:
      (conversation.queued === true && !conversation.queueFailed) ||
      isUpstreamWaitingGoal(conversation.goal),
    hasPendingReminder: pendingReminder,
    hasRunningChild: conversationHasRunningChild(
      { ...conversation, status: conversation.status ?? 'idle' },
      conversations as Record<string, { status: string; spawning?: boolean } | undefined>
    ),
  });
}

/** 按指定排序方式排会话；manual 优先按 manualOrder，其余按时间倒序 */
export function sortConversationIds(
  ids: readonly string[],
  conversations: Conversations,
  sortBy: SidebarSortBy,
  manualOrder: readonly string[] = []
): string[] {
  const byTime = [...ids].sort((left, right) => {
    const a = conversations[left];
    const b = conversations[right];
    const ta = a ? conversationSortTimestamp(a, sortBy === 'manual' ? 'last_updated' : sortBy) : 0;
    const tb = b ? conversationSortTimestamp(b, sortBy === 'manual' ? 'last_updated' : sortBy) : 0;
    return tb - ta;
  });
  if (sortBy !== 'manual') return byTime;
  const remaining = new Set(byTime);
  const ordered: string[] = [];
  for (const id of manualOrder) {
    if (remaining.has(id)) {
      ordered.push(id);
      remaining.delete(id);
    }
  }
  for (const id of byTime) {
    if (remaining.has(id)) ordered.push(id);
  }
  return ordered;
}

/** 按项目排序方式（manual / last_updated / last_prompt）排项目 */
export function sortProjectsByPreference<T extends { id: string }>(
  projects: readonly T[],
  order: readonly string[],
  conversations: Conversations,
  projectSortBy: SidebarSortBy
): T[] {
  if (projectSortBy === 'manual') return [...projects];
  const latest = new Map<string, number>();
  for (const id of order) {
    const c = rootConversation(id, conversations);
    if (!c || c.archived === true) continue;
    const ts = conversationSortTimestamp(c, projectSortBy);
    latest.set(c.projectId, Math.max(latest.get(c.projectId) ?? 0, ts));
  }
  return [...projects].sort((a, b) => (latest.get(b.id) ?? 0) - (latest.get(a.id) ?? 0));
}

/**
 * 统一筛选根会话：
 * - archivedOnly = true 时，只保留已归档（含归档项目下）会话，并忽略其它筛选器
 * - archivedOnly = false 时，排除已归档会话及归档项目，并应用最近活动/环境/来源筛选
 */
export function filterSidebarConversationIds(input: {
  order: readonly string[];
  conversations: Conversations;
  projectsById: ReadonlyMap<string, Project>;
  archivedProjectIds: ReadonlySet<string>;
  state: Pick<
    SidebarCustomizeState,
    'archivedOnly' | 'lastActivityDays' | 'environmentFilter' | 'showSecretary' | 'showScratch'
  >;
  now: number;
}): string[] {
  const { order, conversations, projectsById, archivedProjectIds, state, now } = input;
  const cutoff =
    !state.archivedOnly && state.lastActivityDays > 0
      ? now - state.lastActivityDays * DAY_MS
      : undefined;

  return order.filter((id) => {
    const c = rootConversation(id, conversations);
    if (!c) return false;
    const project = projectsById.get(c.projectId);
    const inArchivedProject = archivedProjectIds.has(c.projectId);
    const isArchived = c.archived === true || inArchivedProject;

    if (state.archivedOnly) return isArchived;
    if (isArchived) return false;

    if (
      !state.showSecretary &&
      (c.secretaryOrigin !== undefined || project?.kind === 'secretary')
    ) {
      return false;
    }
    if (!state.showScratch && project?.kind === 'scratch') {
      return false;
    }
    if (state.environmentFilter !== 'all') {
      if (projectEnvironmentId(project) !== state.environmentFilter) return false;
    }
    if (cutoff !== undefined && conversationUpdatedAt(c) < cutoff) {
      return false;
    }
    return true;
  });
}

/** 状态分桶：Needs Input / Running / Unread / Idle（自动过滤空桶） */
export function buildStatusSections(
  ids: readonly string[],
  conversations: Conversations,
  pendingReminderIds: ReadonlySet<string>
): SidebarSectionBucket[] {
  const needsInput: string[] = [];
  const running: string[] = [];
  const unread: string[] = [];
  const idle: string[] = [];

  for (const id of sortConversationIds(ids, conversations, 'last_updated')) {
    const c = conversations[id];
    if (!c) continue;
    const tone = sidebarConversationTone(c, conversations, pendingReminderIds.has(id));
    if (isConversationWaiting(c, conversations, pendingReminderIds, id) || tone === 'failed') {
      needsInput.push(id);
    } else if (
      tone === 'running' ||
      tone === 'queued' ||
      tone === 'reminder' ||
      c.goal?.status === 'active'
    ) {
      running.push(id);
    } else if (tone === 'unread') {
      unread.push(id);
    } else {
      idle.push(id);
    }
  }

  const buckets: SidebarSectionBucket[] = [
    { id: 'status-needs-input', kind: 'status-needs-input', label: 'Needs Input', ids: needsInput },
    { id: 'status-running', kind: 'status-running', label: 'Running', ids: running },
    { id: 'status-unread', kind: 'status-unread', label: 'Unread', ids: unread },
    { id: 'status-idle', kind: 'status-idle', label: 'Idle', ids: idle },
  ];
  return buckets.filter((bucket) => bucket.ids.length > 0);
}

/** 判断某会话在 Inbox Mode 下是否处于 Resolved 状态 */
export function isConversationInboxResolved(
  id: string,
  conversation: CustomizeConversation,
  conversations: Conversations,
  pendingReminderIds: ReadonlySet<string>,
  state: Pick<
    SidebarCustomizeState,
    'inboxResolvedAt' | 'inboxReopenedAt' | 'inboxAutoResolveDays'
  >,
  now: number
): boolean {
  const tone = sidebarConversationTone(conversation, conversations, pendingReminderIds.has(id));
  // 正在运行、等待输入、失败或未读的会话永不归入 Resolved
  if (
    isConversationWaiting(conversation, conversations, pendingReminderIds, id) ||
    tone === 'running' ||
    tone === 'queued' ||
    tone === 'reminder' ||
    tone === 'failed' ||
    tone === 'unread' ||
    conversation.goal?.status === 'active'
  ) {
    return false;
  }
  const updatedAt = conversationUpdatedAt(conversation);
  const manualAt = state.inboxResolvedAt[id];
  if (manualAt !== undefined && manualAt >= updatedAt) {
    return true;
  }
  if (state.inboxAutoResolveDays > 0) {
    const cutoff = now - state.inboxAutoResolveDays * DAY_MS;
    if (Math.max(updatedAt, state.inboxReopenedAt[id] ?? 0) <= cutoff) return true;
  }
  return false;
}

/** 行内「标为已解决 / 移回收件箱」：两种手动标记互斥，移回后自动解决从移回时刻重新计时 */
export function toggleInboxResolution(
  state: SidebarCustomizeState,
  id: string,
  currentlyResolved: boolean,
  now: number
): SidebarCustomizeState {
  const { [id]: _resolved, ...inboxResolvedAt } = state.inboxResolvedAt;
  const { [id]: _reopened, ...inboxReopenedAt } = state.inboxReopenedAt;
  return currentlyResolved
    ? { ...state, inboxResolvedAt, inboxReopenedAt: { ...inboxReopenedAt, [id]: now } }
    : { ...state, inboxResolvedAt: { ...inboxResolvedAt, [id]: now }, inboxReopenedAt };
}

/** Inbox Mode 三桶：Inbox / Working / Resolved */
export function buildInboxSections(
  ids: readonly string[],
  conversations: Conversations,
  pendingReminderIds: ReadonlySet<string>,
  state: Pick<
    SidebarCustomizeState,
    'inboxFoldWorking' | 'inboxResolvedAt' | 'inboxReopenedAt' | 'inboxAutoResolveDays'
  >,
  now: number
): SidebarSectionBucket[] {
  const inbox: string[] = [];
  const working: string[] = [];
  const resolved: string[] = [];

  for (const id of sortConversationIds(ids, conversations, 'last_prompt')) {
    const c = conversations[id];
    if (!c) continue;
    const tone = sidebarConversationTone(c, conversations, pendingReminderIds.has(id));
    const isWorking =
      !isConversationWaiting(c, conversations, pendingReminderIds, id) &&
      (tone === 'running' || tone === 'queued' || c.goal?.status === 'active');

    if (isWorking && state.inboxFoldWorking) {
      working.push(id);
    } else if (isConversationInboxResolved(id, c, conversations, pendingReminderIds, state, now)) {
      resolved.push(id);
    } else {
      inbox.push(id);
    }
  }

  const buckets: SidebarSectionBucket[] = [
    { id: 'inbox-inbox', kind: 'inbox-inbox', label: 'Inbox', ids: inbox },
  ];
  if (state.inboxFoldWorking && working.length > 0) {
    buckets.push({
      id: 'inbox-working',
      kind: 'inbox-working',
      label: 'Working',
      ids: working,
      stickyBottom: true,
    });
  }
  if (resolved.length > 0) {
    buckets.push({
      id: 'inbox-resolved',
      kind: 'inbox-resolved',
      label: 'Resolved',
      ids: resolved,
    });
  }
  return buckets;
}

/** 按环境分桶：This Computer + 各 SSH 主机 */
export function buildLocationSections(
  ids: readonly string[],
  conversations: Conversations,
  projects: readonly Project[],
  projectsById: ReadonlyMap<string, Project>,
  sortBy: SidebarSortBy,
  manualOrder: readonly string[]
): SidebarSectionBucket[] {
  const envs = listSidebarEnvironments(projects);
  const grouped = new Map<string, string[]>();
  for (const env of envs) grouped.set(env.id, []);

  for (const id of sortConversationIds(ids, conversations, sortBy, manualOrder)) {
    const c = conversations[id];
    if (!c) continue;
    const envId = projectEnvironmentId(projectsById.get(c.projectId));
    const bucket = grouped.get(envId);
    if (bucket) bucket.push(id);
    else grouped.set(envId, [id]);
  }

  const sections: SidebarSectionBucket[] = [];
  for (const env of envs) {
    const bucketIds = grouped.get(env.id) ?? [];
    if (bucketIds.length === 0) continue;
    sections.push({
      id: `location-${env.id}`,
      kind: env.kind === 'local' ? 'location-local' : 'location-ssh',
      label: env.label,
      ids: bucketIds,
    });
  }
  return sections;
}

export function isSubtitleAvailable(groupBy: SidebarGroupBy, hasWorktrees: boolean): boolean {
  return groupBy !== 'project' || hasWorktrees;
}

export function subtitleOptionLabelKey(groupBy: SidebarGroupBy, hasWorktrees: boolean): string {
  if (groupBy === 'project') return 'Worktree';
  return hasWorktrees ? 'Project + Worktree' : 'Project';
}

/** 计算会话行副标题（关闭时返回 undefined） */
export function computeConversationSubtitle(input: {
  conversation: Pick<CustomizeConversation, 'projectId' | 'worktree'>;
  project: Project | undefined;
  groupBy: SidebarGroupBy;
  showSubtitle: boolean;
  inboxActive: boolean;
}): string | undefined {
  if (!input.showSubtitle) return undefined;
  const branch = input.conversation.worktree?.branch;
  const effectiveProjectGrouped = !input.inboxActive && input.groupBy === 'project';
  if (effectiveProjectGrouped) {
    return branch || undefined;
  }
  const parts: string[] = [];
  if (input.project && input.project.kind !== 'scratch') {
    parts.push(projectDisplayName(input.project));
  }
  if (branch) parts.push(branch);
  if (input.project?.kind === 'ssh' && input.project.sshHost) {
    parts.push(input.project.sshHost);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/**
 * 项目视图里一个项目的会话。shown 受筛选影响，只管显示；removable 是该项目全部未归档根会话，
 * 移除项目时必须连被筛掉的一起删，否则会留下项目已不存在的孤儿会话。
 */
export function projectViewConversationIds(
  all: readonly string[],
  filteredIdSet: ReadonlySet<string>,
  filtering: boolean
): { shown: string[]; removable: string[] } {
  return {
    shown: filtering ? all.filter((id) => filteredIdSet.has(id)) : [...all],
    removable: [...all],
  };
}

/** 分节视图默认露出多少条：状态/收件箱这类天然很长的分节先给 6 条，其余 30 条 */
export function sectionRowLimit(kind: string): number {
  return kind.startsWith('status-') || kind.startsWith('inbox-') ? 6 : 30;
}

/** 找出所有未读的根会话（用于「全部标为已读」） */
export function unreadConversationIds(
  order: readonly string[],
  conversations: Conversations
): string[] {
  return order.filter((id) => {
    const c = rootConversation(id, conversations);
    return c?.unread === true && c.archived !== true;
  });
}
