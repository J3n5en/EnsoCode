import {
  addSideQuestionAnnotation,
  btwTabTitle,
  buildSideQuestionFirstMessage,
  buildSideQuestionPromotedNote,
  buildSideQuestionRolePrompt,
  canPromoteSideQuestion,
  pruneDanglingSideQuestions,
  readSideQuestionBoundaryIndex,
  removeSideQuestionAnnotation,
  renameSideQuestionAnnotation,
  sanitizeSideQuestionTitle,
  snapshotMainConversation,
  stripSideQuestionWrapper,
} from '@shared/btw';
import type { AgentTypeKey } from '@shared/builtinAgents';
import { coalesceRuns } from '@shared/coalesceRuns';
import { parseCompactCommand } from '@shared/compactCommand';
import { conversationCwd } from '@shared/conversationCwd';
import { existingCoworkerNames, generateCoworkerName } from '@shared/coworkerName';
import {
  type DefaultModelRef,
  defaultApprovalMode,
  resolveChatModel,
  resolveChatReasoning,
  scopedDefaultModels,
} from '@shared/defaultModel';
import { isPluginPresetId } from '@shared/extensionPlugins/preset';
import { normalizeLocale, translate } from '@shared/i18n';
import type { CopiedFrom } from '@shared/moveConversation';
import {
  EMPTY_PLAN_STATE,
  type PlanRespondAction,
  planPhase,
  splitPlanPrefix,
} from '@shared/planMode';
import { projectDisplayName } from '@shared/projectName';
import type { QueuedStart } from '@shared/secretary/queuedSession';
import { unwrapUntrustedForDisplay } from '@shared/secretary/transcript';
import { isContinuationTurn } from '@shared/titleContinuation';
import type {
  AgentActionResult,
  ApprovalMode,
  AttachedImage,
  ChildConversationMetadata,
  ContextOccupancy,
  ConversationAuthorityProjection,
  DispatchMainEvent,
  ProjectAuthorityProjection,
  ProjectedMessage,
  RendererAgentEvent,
  SessionThinkingLevel,
  SessionUsageTotals,
  ThinkingLevel,
  TitleSummaryInput,
  TurnDigest,
} from '@shared/types/agent';
import { DUPLICATE_QUEUED_DELIVERY, STALE_SESSION_ERROR } from '@shared/types/agent';
import type { AgentDispatchResult, AgentDispatchTask } from '@shared/types/mentions';
import type {
  SessionWorktree,
  WorkspaceBranchSwitchResult,
  WorktreeStatus,
} from '@shared/types/worktree';
import { splitUnattendedPrefix } from '@shared/unattendedNote';
import {
  type GoalUpstreamRetry,
  isRegularSessionQuotaWaitable,
  isUpstreamWaitingGoal,
  isUpstreamWaitingSession,
  type ProviderHealthSnapshot,
  sessionUpstreamContinuationText,
  upstreamContinuationText,
} from '@shared/upstreamRecovery';
// 纯逻辑模块(仅类型级依赖),store 引用不破坏 node 环境测试
import {
  cleanTitleSummarySource,
  extractRepresentativeTitle,
  type QuoteSegment,
} from '@/components/chat/mentionComposer';
import { cancelSessionReminder, useSessionRemindersStore } from '@/stores/sessionReminders';
import { useSubagentRunsStore } from '@/stores/subagentRuns';
import { useTurnCollapseStore } from '@/stores/turnCollapse';
import { useWorkflowRunsStore } from '@/stores/workflowRuns';

/** 会话目标(pi-goal 式):active 时每次轮次收束自动续跑一次,直到终止信号或安全限制 */
export interface SessionGoal {
  text: string;
  status: 'active' | 'paused' | 'completed' | 'blocked' | 'waiting';
  /** 终止/暂停原因(goal 信号的 note 或安全限制说明) */
  note?: string;
  /** 已自动续跑的轮数(安全上限 25) */
  autoTurns: number;
  /** 连续无进展轮数(上一轮最终文本归一化后相同/为空;3 次暂停) */
  noProgressRuns: number;
  /** 上一轮最终 assistant 文本的归一化指纹 */
  lastOutput?: string;
  /** 上游瞬态/配额故障自动退避等待元数据；仅 status === 'waiting' 时有值 */
  retry?: GoalUpstreamRetry;
}

/** 排队待发的用户消息(agent running 时入队,轮次结束自动投递) */
export interface QueuedMessage {
  id: string;
  text: string;
  images?: AttachedImage[];
  /** 用户正在编辑：队列 runner 跳过它，保存/取消时解除，编辑结束前不执行旧文本 */
  held?: boolean;
}

import { projectSafeJournal } from '@shared/safeJournalProjection';
import { isBuiltinToolEnabledForProject } from '@shared/types/builtinTools';
import { create } from 'zustand';
import { persist, type StorageValue } from 'zustand/middleware';
import { composerDrafts } from '@/lib/composerDrafts';
import { startQueuedSession } from '@/lib/queuedSessionApi';
import { isLeaderRenderer, onLeaderRendererChanged } from '@/lib/rendererRole';
import {
  noteSourceAuthorityProjection,
  peekSourceAuthority,
  readSharedSourceAuthority,
} from '@/lib/sourceAuthorityCache';
import { FIXED_OUTSIDE_APP } from '@/stores/gitStatus';
import { readMaterializedProviders } from '@/stores/modelDirectory/useProviders';
import { oauthCredentialContext, useOauthCredentialStore } from '@/stores/oauthCredentials';
import { useSettingsStore } from '@/stores/settings';
import { readSidebarCustomize } from '@/stores/settings/sidebarCustomizeStorage';
import { createElectronPersistStorage, openPersistWriteGate } from '@/stores/settings/storage';
import { purgeConversationAuthority } from './authorityCleanup';
import { shouldFocusChildReservation } from './childReservationFocus';
import { commandUsageError, GOAL_RE } from './commandUsage';
import {
  canWakeConversationForRewind,
  extractRewindDraft,
  forkAnchorForTurnKey,
  forkAnchorIsOpenTurn,
  forkDepth,
  MAX_FORK_DEPTH,
  resolveRewindTarget,
  rewindDraftText,
  rewindKeepCount,
  rewindWorkerPhase,
  shouldSendRewindCommand,
} from './conversationRewind';
import {
  bodyLastActiveAt,
  btwHotSessionIds,
  canRetryHistoryLoad,
  chatTimelineActivity,
  evictColdMessages,
  evictStampedColdMessages,
  hasAuthoritativeMessages,
  isBulkyAgentEvent,
  isMessageCacheHot,
  MESSAGE_CACHE_TTL_MS,
  needsHistoryHydration,
  needsWorkerSnapshot,
  nextColdEvictDelay,
  PREPARING_STALL_MS,
  pruneSessionClocks,
  stampViewDeparture,
  viewedConversationId,
} from './messageCache';
import { migrateSessions, SESSIONS_VERSION } from './migrate';
import {
  canUsePersistentMode,
  isPersistentModel,
  PERSISTENT_RE,
  sideQuestionThinking,
} from './persistentMode';
import {
  cachedPartializeSessions,
  hydratePersistedSessions,
  type SessionsPersistSlice,
  sessionsWriteIntervalMs,
} from './persistSnapshot';
import {
  activeConversationIds,
  SIDEBAR_TICK_MS,
  staleArchivedConversationIdsToDelete,
  staleUnarchivedConversationIds,
} from './pinned';
import { applyConversationAuthorityProjection } from './projectAuthorityRemap';
import {
  applyAgentEvent,
  applyDispatchEvent,
  applyHistoryPage,
  canRequestWithdraw,
  canWithdrawMessage,
  emptyProjection,
  isVisibleGenerationOutput,
  joinsMidStream,
  omitKey,
  prependPriorGenerationPage,
  rewindTruncatedNeedsSnapshotResync,
  type SessionProjection,
  type TimelineMessage,
  upsertOutOfRange,
} from './reducer';
import { applyConversationReload } from './reload';
import {
  armRemoteActiveMemory,
  installRemoteActiveMemory,
  mergeWithRememberedActive,
  readCurrentRememberedActive,
} from './remoteActive';
import {
  applySequencedConversationsPatch,
  conversationsAppliedSeq,
  flushBufferedConversationsPatches,
  queueConversationsPatch,
  resetConversationsAppliedSeq,
  resyncConversationsState,
} from './remotePatch';
import { isSecretaryOwned } from './secretaryOwned';
import { validTurnOverrideIds } from './turnOverrideCleanup';
import { nextUnread } from './unread';
import {
  DIRTY_MAIN_TREE,
  workspaceBranchChangedNote,
  workspaceFallbackNote,
  workspaceMigratedNote,
} from './worktree';

function persistentAvailable(chat: Conversation, model: DefaultModelRef): boolean {
  return (
    useSettingsStore.getState().persistentModeEnabled &&
    canUsePersistentMode(chat) &&
    isPersistentModel(
      readMaterializedProviders().find((entry) => entry.id === model.providerId),
      model.modelId
    )
  );
}

function planToolEnabled(projectId: string): boolean {
  const settings = useSettingsStore.getState();
  return isBuiltinToolEnabledForProject(
    settings.disabledBuiltinTools,
    settings.projects,
    projectId,
    'plan'
  );
}

/** 离开时盖章；正在看的会话由 viewedId 保热，TTL 从离开起算 */
const lastViewedAt: Record<string, number> = {};
/** 弹窗旁观中的会话（引用计数）：与正在看同等保热，但不改 activeId */
const peekedIds = new Map<string, number>();

function hotSessionIds(
  conversations: Parameters<typeof btwHotSessionIds>[0]
): ReturnType<typeof btwHotSessionIds> {
  const ids = btwHotSessionIds(conversations);
  for (const id of peekedIds.keys()) ids.add(id);
  return ids;
}
const parentTailInFlight = new Set<string>();
/** 上一次给远端/主进程触发尾窗读的时刻：避免单次挂起永久占坑，切回或自动恢复都能重发 */
const parentTailInFlightAt = new Map<string, number>();
/** 每次尾窗读的单调序号：区分同毫秒连点与旧尝试迟到回包 */
let parentTailAttemptCounter = 0;
const parentTailLatestAttempt = new Map<string, number>();

function hasFreshParentTailInFlight(conversationId: string): boolean {
  if (!parentTailInFlight.has(conversationId)) return false;
  const startedAt = parentTailInFlightAt.get(conversationId);
  const elapsed = startedAt !== undefined ? Date.now() - startedAt : PARENT_TAIL_RETRY_MS;
  return elapsed >= 0 && elapsed < PARENT_TAIL_RETRY_MS;
}
const olderHistoryInFlight = new Set<string>();
/** 在途超过此时间仍未回包则视为挂起：自动重试一次，不让用户干等 20s 才出重试按钮 */
const PARENT_TAIL_RETRY_MS = 6_000;
/** 冷缓存清掉的 child 再被看到时补历史。实现在 store 创建后赋值。 */
let loadViewedChildHistory: (conversationId: string) => void = () => {};
/**
 * 手动重读在途：同会话合并为一次 IPC；缓冲期间到达的实时事件，快照落地后按 seq 水位重放，
 * 防止 IPC reply 晚于实时事件时旧快照把新消息抹掉。实时事件本身仍照常即时上屏。
 */
const branchSwitchesInFlight = new Set<string>();
const consumedBranchContexts = new Map<string, string>();
const withoutBranchNote = (
  note: string | undefined,
  branch: string | undefined
): string | undefined =>
  branch ? note?.replace(workspaceBranchChangedNote(branch), '').trim() || undefined : note;

const reloadInFlight = new Map<
  string,
  { promise: Promise<string | null>; buffered: RendererAgentEvent[] }
>();
const restartInFlight = new Set<string>();
const presetRestartPending = new Set<string>();
let evictTimer: ReturnType<typeof setTimeout> | null = null;
/** 正文脱节时向 worker 补要 snapshot 的去抖：同一会话一轮重叠的 upsert 不重复要 */
const snapshotResyncAt: Record<string, number> = {};
const SNAPSHOT_RESYNC_DEBOUNCE_MS = 2_000;
/** worker 丢会话后的自动恢复节流：窗口期内再次被同因拒绝即放弃自愈，避免 spawn/拒绝循环 */
const staleRecoveredAt = new Map<string, number>();
const STALE_RECOVERY_WINDOW_MS = 60_000;
const isUndeliveredEcho = (message: TimelineMessage): boolean =>
  Boolean(message.optimistic && !message.deliveryRejected && message.role === 'user');
/** 冷会话不落正文，只按此节流续 lastOutputAt：每个流式增量都 set 会逐条触发 persist */
const COLD_HEARTBEAT_INTERVAL_MS = 5_000;
function resyncSnapshot(sessionId: string): void {
  const now = Date.now();
  if (now - (snapshotResyncAt[sessionId] ?? 0) < SNAPSHOT_RESYNC_DEBOUNCE_MS) return;
  snapshotResyncAt[sessionId] = now;
  void window.electronAPI.agent.requestSnapshot(sessionId);
}

function forgetUnknownSessionClocks(conversations: Record<string, unknown>): void {
  const known = new Set(Object.keys(conversations));
  pruneSessionClocks(lastViewedAt, known);
  pruneSessionClocks(snapshotResyncAt, known);
  for (const id of parentTailInFlight) {
    if (!known.has(id)) {
      parentTailInFlight.delete(id);
      parentTailInFlightAt.delete(id);
      parentTailLatestAttempt.delete(id);
    }
  }
  for (const id of parentTailLatestAttempt.keys())
    if (!known.has(id)) parentTailLatestAttempt.delete(id);
}

/** task 子代理结束后 tab 先只读停留这么久再收进历史，避免一完成就消失 */
const TASK_TAB_LINGER_MS = 8_000;
/** 用户点 X 解雇的 coworker：回流 dismissed 时立即移除，不走停留 */
const userDismissedCoworkers = new Set<string>();

function dropCoworkerTab(
  conversations: Record<string, Conversation>,
  parentId: string,
  coworkerId: string
): void {
  delete conversations[coworkerId];
  const parent = conversations[parentId];
  if (parent) {
    conversations[parentId] = {
      ...parent,
      coworkerIds: (parent.coworkerIds ?? []).filter((id) => id !== coworkerId),
      activeTabId: parent.activeTabId === coworkerId ? undefined : parent.activeTabId,
    };
  }
  forgetUnknownSessionClocks(conversations);
}

/** 投影里已经没有这个会话才清折叠分桶。set 回调里可能提前 return，所以放在 set 之后。 */
function forgetCollapsedIfGone(
  conversations: Record<string, unknown>,
  conversationId: string
): void {
  if (conversationId in conversations) return;
  useTurnCollapseStore.getState().forgetConversation(conversationId);
}

/**
 * worker 回流的 child metadata 来源恒为 typed-mention、不带 mode；这两项沿用 Main 预约时的权威值。
 * 落盘的就是这份，Main 重启后靠它认领 agent-tool coworker。
 */
function withMainChildMetadata(
  incoming: ChildConversationMetadata,
  existing: ChildConversationMetadata | undefined
): ChildConversationMetadata {
  if (existing?.agentInstanceId !== incoming.agentInstanceId) return incoming;
  const mode = incoming.mode ?? existing.mode;
  return { ...incoming, dispatchOrigin: existing.dispatchOrigin, ...(mode ? { mode } : {}) };
}

function viewedFromState(state: {
  activeId: string | null;
  conversations: Record<string, { activeTabId?: string }>;
}): string | null {
  const tab = state.activeId ? state.conversations[state.activeId]?.activeTabId : undefined;
  return viewedConversationId(state.activeId, tab, (id) => Boolean(state.conversations[id]));
}

function startGoalPrompt(objective: string): string {
  return (
    `<goal-continuation>\nSession goal: ${objective}\n` +
    'Work toward this goal autonomously. When done call goal_complete with evidence; ' +
    'if blocked call goal_blocked; if waiting on something external call goal_wait.\n</goal-continuation>'
  );
}

export interface Conversation extends SessionProjection {
  id: string;
  projectId: string;
  /** 首条消息的截断，作为列表展示名 */
  title: string;
  /** 用户手动改过名：此后一切自动标题总结（首条即时 / 每轮滚动）都跳过；随 partialize 持久化 */
  titleLocked?: boolean;
  /** 标题总结在飞：pendingTitleBaselines 的 UI 镜像（Map 在 store 闭包里，组件读不到）；侧栏转圈。不持久化 */
  titleSummaryPending?: boolean;
  /** 最近一次标题总结失败原因（含模型标识）；侧栏红叹号 + tooltip。成功/改名/重试时清。不持久化 */
  titleSummaryError?: string;
  /** 最近一次成功回合的 digest，供手动重试走 rolling；无则退 initial。不持久化 */
  lastTurnDigest?: TurnDigest;
  /** 是否已在 worker 侧 spawn（首条消息发出时才 spawn） */
  started: boolean;
  spawning: boolean;
  createdAt: number;
  /** pi 会话 jsonl 路径，app 重启后凭它 resume */
  sessionFile?: string;
  /** 侧栏置顶（项目内排最前 + 进顶部 Pinned 栏目）；随 partialize 持久化 */
  pinned?: boolean;
  /** 侧栏归档（移出项目分组/置顶栏,进底部 Archived 栏目）；随 partialize 持久化 */
  archived?: boolean;
  /** 归档时刻；清理「N 天前已归档」用。取消归档时清掉 */
  archivedAt?: number;
  /** 静音：不再发系统通知、提示音和配对推送。随 partialize 持久化；归档或删除时清掉 */
  muted?: boolean;
  /** 隐身：永不进记忆。Main 权威持有，这里只是投影镜像供侧栏展示；不随 partialize 持久化 */
  memoryHidden?: boolean;
  /**
   * 最后活跃时刻（最后一条消息的 timestamp）。partialize 剥离 messages 前写入，
   * 重启后侧栏排序靠它——否则回落 createdAt，「昨晚建、今早用」的会话会掉序消失
   */
  lastActiveAt?: number;
  /** 最近一次用户提问时刻（用于侧栏按「最近提问」排序）；随 partialize 持久化 */
  lastUserPromptAt?: number;
  /** 当前模型上下文窗口（session-meta 下发；未知则水位表显示 ?） */
  contextWindow?: number;
  /** Worker 拆账单；未 spawn 时缺省 */
  occupancy?: ContextOccupancy;
  /** Worker 按完整记录算的用量（session-meta 下发），供手机状态栏 */
  usageTotals?: SessionUsageTotals;
  /** 上下文压缩进度：排队中（等本轮收束）/ 压缩中；未压缩时缺省 */
  compaction?: 'queued' | 'running';
  /** 最近一次压缩失败的原文（如「Nothing to compact」），UI 弹完 toast 后清除 */
  compactionError?: string;
  /**
   * 压缩结束那一刻的消息数：压完提示按它锚定在时间线中间。
   * 不能靠「存在 compaction 行」推导，否则提示永远贴底、新消息被顶到它上方。
   */
  compactionNoticeAt?: number;
  forkedFromConversationId?: string;
  forkedFromEntryId?: string;
  /** 整项目复制出的副本：来源项目与会话，弹窗据此提示已复制过几次 */
  copiedFrom?: CopiedFrom;
  /** 上次使用的模型，resume 时沿用 */
  lastProviderId?: string;
  lastModelId?: string;
  /** 是否开启推理（per 会话记忆） */
  reasoningEnabled?: boolean;
  /** 推理档位（reasoning 开启时有效） */
  thinkingLevel?: SessionThinkingLevel;
  /** 自动思考档位本轮实际解析出的具体档位（仅运行期展示，供 UI 显示 auto → level） */
  resolvedThinkingLevel?: ThinkingLevel;
  /** 注入组合预设（per 会话记忆）；缺省 = 默认预设。下次 spawn 生效 */
  presetId?: string;
  /** 审批档位（per 会话记忆）；缺省 full（完全放行） */
  approvalMode?: ApprovalMode;
  /** 无人值守：需要人工确认的动作直接拒绝，不等真人（与档位正交，随会话持久化） */
  autoRejectApprovals?: boolean;
  /** coworker 会话专有：父会话 id（有值则不进 order/侧栏） */
  parentId?: string;
  /** 旁路会话（支线提问）：挂在父会话下，不进侧栏 order；已发送消息的支线随父会话持久化 */
  btwParentId?: string;
  /** 旁路角色提示，仅首轮 spawn 时注入 pendingRole（不持久化） */
  btwRolePrompt?: string;
  /** 旁路分叉源会话 id（只允许等于 btwParentId） */
  btwForkFrom?: string;
  /** 支线分叉继承的父会话消息条数（持久化兜底，渲染层据此隐藏父历史前缀） */
  btwBoundaryIndex?: number;
  /** 父会话专有：关联的支线提问 id 列表（持久化） */
  sideQuestionIds?: string[];
  /** 父会话专有：支线提问标题表（key = 支线 id，持久化） */
  sideQuestionTitles?: Record<string, string>;
  coworkerName?: string;
  agentType?: string;
  /** typed mention child 的 Main 权威 metadata；普通 coworker 无此字段。 */
  child?: ChildConversationMetadata;
  /** 已结束 child：内容来自 safe journal 的只读回放，不可继续对话。不持久化。 */
  historyOnly?: boolean;
  /** 已尝试过只读回放（含失败），避免反复打 IPC。不持久化。 */
  historyLoadAttempted?: boolean;
  /** 上滑翻页或子会话历史回放在途；不持久化 */
  historyLoading?: boolean;
  /** 准备（spawn / 读历史 / 等快照）超时降级：显示空态 + 重试，不代表已同步；不持久化 */
  syncStalled?: boolean;
  /**
   * 读历史明确失败（ok:false 或 invoke reject）：可重试降级态，显示空态 + 重试，
   * 但不写 historyLoadAttempted，所以重挂载/重试仍会重新发读。不持久化。
   */
  historyLoadFailed?: boolean;
  /** 手动重读在途（菜单项禁用 / 反馈）；不持久化 */
  reloading?: boolean;
  /** 父会话专有：在编 coworker id 列表（驱动 tab 条） */
  coworkerIds?: string[];
  /** 父会话专有：当前 tab（undefined = 主会话） */
  activeTabId?: string;
  /** 完成未读:后台完成且用户未查看(侧栏绿点);选中时清除。持久化 */
  unread?: boolean;
  /** 仍在侧栏「活跃中」时被点开的时刻,留存窗口据此续期。持久化 */
  activeRenewedAt?: number;
  /** 排队待发消息(running 时用户消息先入队) */
  queuedMessages?: QueuedMessage[];
  /**
   * 秘书派发超过同时派发上限：会话已建出但未启动，首条消息在这里。
   * Main 写入，启动成功后整段删除。渲染层不 spawn、不 attach、不本地 prompt。
   */
  queuedStart?: QueuedStart;
  /** 会话目标(设定后空闲自动续跑) */
  goal?: SessionGoal;
  /** 普通会话配额/限流自动等待与恢复元数据（非 goal 场景）；用户取消或开始新轮时清除 */
  upstreamRetry?: GoalUpstreamRetry;
  /** Main 驱动的派出会话：续跑与队列泵由 Main 负责，本窗口只显示与转发指令 */
  driver?: 'main';
  /** 由秘书派出；只用于显示，任何权限判断都不读它 */
  secretaryOrigin?: { secretaryConversationId: string; secretaryId?: string };
  /** 回退后待预填输入框的内容(rewind-done 回流,Composer 消费一次) */
  draftText?: string;
  draftImages?: AttachedImage[];
  draftAppend?: boolean;
  /** 回退在飞：会话树尚未 navigateTree 完成。不持久化 */
  rewinding?: boolean;
  /** 工作树文件还原在飞。不持久化 */
  restoringFiles?: boolean;
  /** 隔离会话的 worktree 绑定（main 权威的投影）；持久化，resume 时据此校验与定 cwd */
  worktree?: SessionWorktree;
  /** 工作区迁移/回退提醒，随下一条用户消息前置注入后清除；持久化 */
  pendingWorkspaceNote?: string;
  pendingWorkspaceBranch?: { requestId: string; branch: string };
  /** resume 时发现 worktree 丢失（驱动重建/回退选择 UI）；不持久化 */
  worktreeMissing?: boolean;
  /** 用户点了停止：抑制这一轮收束触发的排队投递/目标续跑（否则停完立刻自己跑起来）。不持久化 */
  abortRequested?: boolean;
  /** 工作区迁移进行中：挡住自动 resume。不能复用 spawning——它会被 worker 事件
   *  （含 release 触发的 parent-ended）清掉，守卫窗口期失效（CDP 实测）；不持久化 */
  workspaceMigrating?: boolean;
}

interface SendTarget {
  providerId: string;
  modelId: string;
  cwd: string;
}

interface SessionsState {
  conversations: Record<string, Conversation>;
  /** 新的在前 */
  order: string[];
  activeId: string | null;
  /** 隔离会话的 worktree 状态快照（侧边栏徽标）；不持久化 */
  worktreeStatuses: Record<string, WorktreeStatus>;
  workspaceRevisionByConversation: Record<string, number>;
  switchWorkspaceBranch(
    id: string,
    branch: string,
    create?: boolean
  ): Promise<WorkspaceBranchSwitchResult>;
  /** 外部（插件侧栏）要求展开某个子代理的详情；TaskBar 消费后清空 */
  pendingAgentOpen?: { sessionId: string; agentId: string } | null;
  focusSubagent(sessionId: string, agentId: string): void;
  /** 外部要求打开某个子会话的历史弹窗；ChildRunsButton 消费后清空 */
  pendingChildRun?: { parentId: string; childId: string } | null;
  openChildRun(parentId: string, childId: string): void;

  newConversation(
    projectId: string,
    options?: {
      forkedFrom?: { conversationId: string; entryId: string };
      worktreeFromConversationId?: string;
      /** 插件建会话时指定预设；缺省跟设置里的默认预设 */
      presetId?: string;
      /** 新会话一建即隐身（预留入口，暂无 UI 使用） */
      memoryHidden?: boolean;
    }
  ): Promise<string | null>;
  /** 会话切到隔离 worktree（composer 选择器/右键菜单入口）。
   *  fresh（未开聊）直接绑定；已有内容走完整迁移（主树干净检查 + release + 迁移提醒）。
   *  主树脏时返回 DIRTY_MAIN_TREE 哨兵等 UI 确认，confirm 后传 allowDirtyMainTree 重试。返回错误或 null */
  moveConversationToWorktree(
    id: string,
    options?: { allowDirtyMainTree?: boolean }
  ): Promise<string | null>;
  attachConversationToWorktree(id: string, sourceConversationId: string): Promise<string | null>;
  renameWorktree(id: string, name: string): Promise<string | null>;
  /** 清理 worktree 保留会话：cwd 回退主工作树 + 注入回退提醒。拦截确认在 UI 层 */
  cleanupWorktree(id: string): Promise<string | null>;
  /** resume 发现 worktree 丢失后：从记录分支/基准重建 */
  rebuildWorktree(id: string): Promise<string | null>;
  /** resume 发现 worktree 丢失后：回退主工作树继续 */
  fallbackToMainWorkspace(id: string): Promise<void>;
  /** 刷新全部隔离会话的 worktree 状态（侧边栏徽标）；force 跳过短时冷却；poll 标记定时轮询 */
  refreshWorktreeStatuses(options?: { force?: boolean; poll?: boolean }): Promise<void>;
  selectConversation(id: string): void;
  /** 手机打开会话时清未读，不改桌面选中 */
  markConversationRead(id: string): void;
  /** 批量清除所有未读根会话，返回本次被清除的会话 id 列表（供撤销使用） */
  markAllAsRead(): string[];
  /** 撤销「全部标为已读」时恢复未读标记 */
  restoreUnread(ids: readonly string[]): void;
  removeConversation(id: string): void;
  /** 切换会话置顶 */
  togglePinConversation(id: string): void;
  /** 切换会话静音：只停推送和系统通知 */
  toggleMuteConversation(id: string): void;
  /** 切换隐身：Main 持有权威值，成功后本地立即镜像；广播到达后同值覆盖 */
  setConversationMemoryHidden(id: string, hidden: boolean): Promise<boolean>;
  /** 手动改会话标题（侧栏 / tab 双击或右键） */
  renameConversation(id: string, title: string): void;
  /** 标题总结失败后手动重试（侧栏红叹号）：有最近回合 digest 走 rolling，否则退 initial */
  retryTitleSummary(id: string): void;
  /** 开关关闭时清掉全部在飞与失败残留（在飞 Map 在闭包里，只能由 store 自己清） */
  clearTitleSummaryState(): void;
  /** 切换会话归档(归档时同时清置顶) */
  toggleArchiveConversation(id: string): void;
  /** 闲置自动归档；清理已合并开时对候选隔离会话先 cleanup 再归档 */
  autoArchiveStaleConversations(now?: number): Promise<void>;
  /** 归档超期自动删除：days<=0 no-op，否则对候选走 removeConversation */
  autoDeleteStaleArchived(now?: number): void;
  dispatchAgent(
    typeKey: AgentTypeKey,
    task: AgentDispatchTask,
    selectedModel: DefaultModelRef | null
  ): Promise<AgentDispatchResult>;
  send(
    text: string,
    target: SendTarget,
    images?: AttachedImage[],
    conversationId?: string
  ): Promise<string | null>;
  ensureBtwConversation(input: {
    id: string;
    projectId: string;
    btwParentId: string;
    rolePrompt?: string;
    forkFrom?: string;
    lastProviderId?: string;
    lastModelId?: string;
    reasoningEnabled?: boolean;
    thinkingLevel?: SessionThinkingLevel;
    approvalMode?: ApprovalMode;
    presetId?: string;
  }): void;
  /** 重命名支线提问并同步写回父会话 annotations */
  renameSideQuestion(id: string, title: string): void;
  /** 显式删除支线提问（带失败回滚：清理 session 文件 + 父关联；失败恢复关联与标题） */
  deleteSideQuestion(id: string): Promise<{ ok: boolean; error?: string }>;
  /** 将支线提问转正为独立正式会话（fork + 解除只读护栏 + 迁移模型/草稿 + 清理原支线） */
  promoteSideQuestion(
    id: string
  ): Promise<{ ok: true; conversationId: string } | { ok: false; error: string }>;
  /** 恢复已持久化但未启动的支线提问 */
  resumeBtwConversation(id: string): Promise<void>;
  /** 发起一条新的支线提问（如 /btw 或选区发送）；失败时回滚父关联 */
  startSideQuestion(
    parentId: string,
    input: {
      sessionId?: string;
      question: string;
      images?: AttachedImage[];
      providerId?: string;
      modelId?: string;
    }
  ): Promise<{ ok: true; sessionId: string } | { ok: false; error: string }>;
  /** 排队选区/终端引用，待支线草稿 composer 挂载后消费 */
  enqueueSideQuestionQuote(parentId: string, quote: QuoteSegment): void;
  consumeSideQuestionQuotes(parentId: string): QuoteSegment[];
  disposeBtwConversation(id: string): Promise<void>;
  /** app 重启后从 jsonl 恢复会话并回放历史（未 started 且有 sessionFile 时有效） */
  /** fresh：从没发过消息的会话也用默认模型起一个新的 agent 会话（供插件后台投递） */
  resumeConversation(id: string, options?: { fresh?: boolean }): Promise<void>;
  /** 上滑加载更早历史：只读 jsonl，不 spawn */
  loadOlderHistory(id: string): Promise<void>;
  /**
   * 手动「重新读取会话」：绕过本地缓存向 Main 要权威正文（来源由 Main 选）。只读不 spawn，
   * 不动草稿 / 排队 / started。同会话在途合并；失败保留旧正文并返回原因，成功返 null。
   */
  reloadConversation(id: string): Promise<string | null>;
  /** 准备超时后的重试：清降级标记，重读尾窗并向 worker 要快照；卡住的 spawn 重新 resume */
  retrySessionSync(id: string): void;
  /** 重启根会话：释放 worker 侧会话后按当前设置从 jsonl 重新 spawn。运行中拒绝；成功返 null */
  restartConversation(id: string): Promise<string | null>;
  /** 登记一条从外部应用导入的对话（选中后自动 resume 回放） */
  addImportedConversation(
    projectId: string,
    imported: { sessionFile: string; title: string }
  ): Promise<string | null>;
  /** 设置推理开关；已 spawn 的会话即时下发命令（worker 就地改 model，下条请求生效） */
  setReasoning(id: string, enabled: boolean): void;
  /** 设置推理档位；已 spawn 的会话即时生效 */
  setThinking(id: string, level: SessionThinkingLevel, remember?: boolean): void;
  /** 设置注入预设。未启动只改记忆；已启动的空闲根会话立刻重启 worker，运行中记下、下一轮再重启。 */
  setPreset(id: string, presetId: string): Promise<string | null> | undefined;
  /** 记忆会话选用的模型（选择器读写;send/resume 沿用） */
  setModel(id: string, providerId: string, modelId: string): void;
  /** 设置审批档位；已 spawn 的会话即时下发 */
  setApprovalMode(id: string, mode: ApprovalMode): void;
  /** 无人值守开关：已 spawn 的会话即时下发，未 spawn 的随下次 spawn 生效 */
  setAutoRejectApprovals(id: string, value: boolean): void;
  /** 开关 Plan 模式；已 spawn 即时下发，否则随下次 spawn 生效 */
  setPlanMode(id: string, active: boolean): void;
  /** 审批条决策；状态以 worker 回流的 plan-state 为准 */
  respondPlan(
    id: string,
    planId: string,
    action: PlanRespondAction,
    feedback?: string
  ): Promise<string | null>;
  abort(conversationId?: string): Promise<void>;
  /** 切换聊天区 tab（undefined = 主会话） */
  selectTab(parentId: string, tabId?: string): void;
  /** 解雇 coworker：活会话删除靠 coworker-update 回流（单一数据流）；
   * 重启后 worker/Main 侧无实体的死 tab（IPC 拒绝且未 started）本地移除兑底 */
  dismissCoworkerFromUI(parentId: string, coworkerId: string): Promise<void>;
  /** 手动雇佣 coworker（会话建立靠 coworker-update 回流;主 agent 经 worker 通知感知） */
  hireCoworker(parentId: string, name: string, agentType?: string): Promise<string | null>;
  /** 指定会话入队（不依赖 activeId）：手机端在轮次进行中发消息走这里 */
  enqueueMessage(conversationId: string, text: string, images?: AttachedImage[]): void;
  /**
   * leader 补泵一次排队：别的界面排的消息可能在本轮收束之后才到达，等不到下一次收束。
   * 会话仍在跑、压缩中或有待决项时不发，照旧等收束。
   */
  pumpQueue(conversationId: string): void;
  /** held 项被放行或移除后接着泵队列 / 续跑目标；中断后留着的队列不动，照旧等用户处理 */
  resumeHeldQueue(conversationId: string): void;
  removeQueuedMessage(conversationId: string, messageId: string): void;
  withdrawMessage(conversationId: string, target: { kind: 'queue' | 'delivery'; id: string }): void;
  /** 拒收的气泡原样重发：收回旧气泡，按「立即发送」以新投递号发出 */
  resendMessage(conversationId: string, deliveryId: string): void;
  updateQueuedMessage(conversationId: string, messageId: string, text: string): void;
  /** 立即发送队列中某条(running 时 steer 插入,否则直接 prompt) */
  sendQueuedNow(conversationId: string, messageId: string): void;
  /**
   * 待审批时用用户的新指令重定向：消息插入本轮，并拒绝该会话挂起的审批。
   * 返回 false 表示此刻不该重定向（没有待审批 / 应用级命令 / 会话被锁），调用方按普通消息发送。
   */
  redirectApproval(conversationId: string, text: string, images?: AttachedImage[]): boolean;
  /** 运行中 steer 队首一条排队消息（输入框为空时按发送快捷键触发） */
  steerQueued(conversationId: string): void;
  /** 进入编辑态：标记该排队消息为 held，队列 runner 暂不取它 */
  holdQueuedMessage(conversationId: string, messageId: string): void;
  /** 取消编辑：原文不变，解除 held 并让空闲队列继续 */
  releaseQueuedMessage(conversationId: string, messageId: string): void;
  /** 打断当前轮并立即发送队列中某条(中断收束后以新一轮 prompt 投递) */
  interruptAndSendQueued(conversationId: string, messageId: string): Promise<void>;
  /** 回退到已确认 user；本地序号先解析为 entryId。冷会话先 resume 并等待 worker 可用。
   *  restoreFiles 同时还原工作树文件 */
  rewind(conversationId: string, anchor: string | number, restoreFiles?: boolean): void;
  /** 手动压缩上下文（/compact 与上下文面板按钮共用）。忙碌时 worker 排队，本轮结束后执行。
   *  不能压或被 Main 拒绝时弹 toast；quiet 供手机代发：提示该给手机，不该弹在桌面上 */
  compact(conversationId: string, instructions?: string, options?: { quiet?: boolean }): void;
  /** UI 提示过压缩失败后清掉错误，避免重复弹提示 */
  clearCompactionError(conversationId: string): void;
  forkFromMessage(conversationId: string, turnIndexFromEnd: number): Promise<string | null>;
  forkFromEntry(conversationId: string, entryId: string): Promise<string | null>;
  /** 时间线轮末行分叉：按本轮 user entryId 定位（压缩前的早期轮次也可用） */
  forkFromTurn(conversationId: string, turnKey: number): Promise<string | null>;
  /** 终态失败后不新增 user 消息，从当前上下文续跑 */
  retry(conversationId: string): void;
  /** 被应用退出打断的一轮：冷会话先唤醒，再从断点续跑（只续未完成的回合） */
  retryInterrupted(conversationId: string): Promise<void>;
  /** ChatInput 消费预填文本后清除 */
  clearDraft(conversationId: string): void;
  /** 设定会话目标并立即开跑 */
  setGoal(conversationId: string, text: string): void;
  /** 暂停/继续/清除目标 */
  pauseGoal(conversationId: string): void;
  resumeGoal(conversationId: string): void;
  clearGoal(conversationId: string): void;
  /** 用户取消会话的单条或全部提醒；Goal 正在等的提醒被撤光时把 Goal 置为暂停 */
  cancelReminders(conversationId: string, reminderId?: string): void;
  /** 各 provider 上游健康快照（仅包含降级或探测中的 provider） */
  upstreamHealth: ProviderHealthSnapshot[];
  /** 立即重试等待上游恢复的会话或子代理 */
  retryUpstreamNow(waiterId: string): Promise<void>;
  /** 取消正在等待上游配额/限流恢复的会话 */
  cancelUpstreamWait(conversationId: string): Promise<void>;
}

/** 未投递成功的乐观消息回队：文本 + 图片都不丢 */
function toQueuedMessage(message: ProjectedMessage): QueuedMessage {
  const images = message.content.flatMap((part) =>
    part.type === 'image' && typeof part.data === 'string'
      ? [{ data: part.data, mimeType: part.mimeType }]
      : []
  );
  return {
    id: crypto.randomUUID(),
    text: userMessageRawText(message),
    ...(images.length > 0 ? { images } : {}),
  };
}

/** invoke 被拒（Main handler 抛错 / 通道断开）转成结构化失败，交给调用点现有的失败收尾 */
function rejectedAction(error: unknown): AgentActionResult {
  return { ok: false, error: error instanceof Error ? error.message : String(error) };
}

/**
 * 发送同步失败时写回已注入的工作区提醒：不告知的话 agent 会继续往旧工作区写。
 * 期间已写入更新的提醒（新的工作区操作）则以新的为准。
 */
function restoredWorkspaceNote(
  current: Conversation | undefined,
  injected: string | undefined
): Pick<Partial<Conversation>, 'pendingWorkspaceNote'> {
  return injected && !current?.pendingWorkspaceNote ? { pendingWorkspaceNote: injected } : {};
}

function isHeldQueued(conversation: Conversation | undefined, messageId: string): boolean {
  return (
    conversation?.queuedMessages?.some((item) => item.id === messageId && item.held === true) ===
    true
  );
}

function withdrawBlocked(conversation: Conversation): boolean {
  return Boolean(
    conversation.historyOnly ||
      conversation.rewinding ||
      conversation.restoringFiles ||
      conversation.workspaceMigrating
  );
}

/** 撤回的内容追加到输入框已有草稿之后 */
function appendDraft(
  conversation: Conversation,
  draft: { text?: string; images?: AttachedImage[] }
): Pick<Conversation, 'draftText' | 'draftImages' | 'draftAppend'> {
  return {
    draftText: [conversation.draftText, draft.text].filter(Boolean).join('\n\n'),
    draftImages: [...(conversation.draftImages ?? []), ...(draft.images ?? [])],
    draftAppend: true,
  };
}

function withdrawnDraftPatch(
  conversation: Conversation,
  withdrawn: TimelineMessage | undefined
): Partial<Conversation> {
  const draft = withdrawn && extractRewindDraft([withdrawn], 0);
  return draft ? appendDraft(conversation, draft) : {};
}

function userMessageRawText(message: ProjectedMessage): string {
  if (message.role !== 'user' && !message.pluginSource) return '';
  const text = message.content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join(' ')
    .trim();
  const shown = message.pluginSource ? unwrapUntrustedForDisplay(text) : text;
  return splitPlanPrefix(splitUnattendedPrefix(shown).rest).rest;
}

function truncateTitle(text: string): string {
  // 提炼代表行作为标题：chat 引用块折叠成 @标题，跳过无业务意义引导行，引用块原文不得污染标题
  return extractRepresentativeTitle(text);
}

/** 首条用户消息的文本，用作手机端建会话的标题（桌面建的在 spawn 时已有标题） */
/** 插件注入的消息也算会话的第一句话，否则插件建的会话永远停在「新对话」 */
const isTitleSource = (message: ProjectedMessage): boolean =>
  message.role === 'user' || Boolean(message.pluginSource);

function firstUserText(projection: SessionProjection): string {
  const message = projection.messages.find(isTitleSource);
  if (!message) return '';
  return truncateTitle(userMessageRawText(message));
}

function firstUserRawText(projection: SessionProjection): string {
  const message = projection.messages.find(isTitleSource);
  return message ? userMessageRawText(message) : '';
}

const patch = (
  state: Pick<SessionsState, 'conversations'>,
  id: string,
  updates: Partial<Conversation>
): Pick<SessionsState, 'conversations'> => {
  const current = state.conversations[id];
  // 异步回调晚到时会话可能已删除：不拼出没有 messages 等字段的半截会话
  if (!current) return { conversations: state.conversations };
  return { conversations: { ...state.conversations, [id]: { ...current, ...updates } } };
};

function publishSessionMuted(id: string, muted: boolean): void {
  window.electronAPI.agent.setSessionMuted?.(id, muted);
}

function archivedFlags(now: number) {
  return {
    archived: true as const,
    archivedAt: now,
    pinned: undefined,
    muted: undefined,
  };
}

export const useSessionsStore = create<SessionsState>()(
  persist(
    (set, get) => {
      const pendingSelectionUpdates = new Map<string, Promise<void>>();
      const pendingDispatchEvents = new Map<string, DispatchMainEvent[]>();
      /** 本窗口 dispatchAgent 发出、尚未被 child-reserved 消费的 requestId。 */
      const manualDispatchRequestIds = new Set<string>();
      let conversationSelectionEpoch = 0;
      /** 这次渲染进程的启动 id。重载会换新的，Main 据此丢掉上一轮的迟到 select。 */
      const selectionBootId = crypto.randomUUID();
      /**
       * 标题总结在飞时的基准截断标题。title-generated 回流时只有当前标题仍等于基准
       * 才覆盖——用户已手动改名的绝不动。不持久化：重启后在飞的总结直接作废。
       */
      const pendingTitleBaselines = new Map<string, string>();
      const rewindInFlight = new Set<string>();
      const forkWakeInFlight = new Set<string>();
      const queuedStartFlight = new Set<string>();
      const pendingSideQuestionQuotes = new Map<string, QuoteSegment[]>();

      /** 排队会话的用户消息是首条之后的 follow-up。被拒时不回显，原文退回输入框。 */
      async function startQueuedFollowUp(
        id: string,
        text: string,
        images: AttachedImage[] | undefined
      ): Promise<string | null> {
        const restore = (error: string) => {
          set((state) =>
            patch(state, id, {
              draftText: text,
              ...(images?.length ? { draftImages: images } : {}),
              error,
            })
          );
          return error;
        };
        if (queuedStartFlight.has(id)) return restore('queued start in progress');
        queuedStartFlight.add(id);
        try {
          const result = await startQueuedSession(id, {
            text,
            ...(images?.length ? { images } : {}),
          });
          if (!result.ok) return restore(result.error);
          set((state) =>
            state.conversations[id] ? patch(state, id, { error: undefined }) : state
          );
          return null;
        } catch (error) {
          return restore(error instanceof Error ? error.message : String(error));
        } finally {
          queuedStartFlight.delete(id);
        }
      }

      /** 唤醒后等该会话 worker 真正 ready（spawn ack 后 spawning 仍在，需等其 snapshot） */
      function waitForWorkerReady(
        conversationId: string,
        sessionFile: string | undefined
      ): Promise<'ready' | 'failed'> {
        return new Promise((resolve) => {
          let settled = false;
          const finish = (next: 'ready' | 'failed') => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            unsubscribe();
            resolve(next);
          };
          const check = () => {
            const next = rewindWorkerPhase(get().conversations[conversationId], sessionFile);
            if (next !== 'wait') finish(next);
          };
          const unsubscribe = useSessionsStore.subscribe(check);
          const timer = setTimeout(() => finish('failed'), 30_000);
          check();
        });
      }

      /** 冷主会话分叉前先 resume；fork 需要源会话的活 generation */
      async function wakeForFork(conversationId: string): Promise<boolean> {
        const conversation = get().conversations[conversationId];
        if (forkDepth(get().conversations, conversationId) >= MAX_FORK_DEPTH) return false;
        if (!conversation || conversation.started) return true;
        if (!canWakeConversationForRewind(conversation) || forkWakeInFlight.has(conversationId)) {
          return false;
        }
        forkWakeInFlight.add(conversationId);
        try {
          await get().resumeConversation(conversationId);
          return (await waitForWorkerReady(conversationId, conversation.sessionFile)) === 'ready';
        } finally {
          forkWakeInFlight.delete(conversationId);
        }
      }

      const rewindDraftGuard = new Map<string, string>();
      /** 回退目标的绝对保留长度；回退中快照超过这个长度视为未截断的旧会话 */
      const rewindKeepAbsolute = new Map<string, number>();
      /** 分页/多代会话回退时记录本次截断掉的轮次身份，避免 rewind-done 按局部尾窗误删更早轮次覆盖 */
      const rewindDroppedTurnIds = new Map<string, Set<string>>();

      /**
       * rewind-done 不会再来时解除回退锁（worker 退出、会话结束/被拒、回退命令本身失败），
       * 否则 send 永远返回 rewind in progress、回退入口隐藏，直到重载渲染进程。
       */
      function releaseRewindLock(conversation: Conversation): Partial<Conversation> {
        if (!conversation.rewinding && !conversation.restoringFiles) return {};
        rewindDraftGuard.delete(conversation.id);
        rewindKeepAbsolute.delete(conversation.id);
        rewindDroppedTurnIds.delete(conversation.id);
        return { rewinding: undefined, restoringFiles: undefined };
      }

      function withWorkspaceRevision(
        state: SessionsState,
        conversationId: string,
        conversationsPatch: Pick<SessionsState, 'conversations'>
      ): Pick<SessionsState, 'conversations' | 'workspaceRevisionByConversation'> {
        const revisions = state.workspaceRevisionByConversation ?? {};
        return {
          ...conversationsPatch,
          workspaceRevisionByConversation: {
            ...revisions,
            [conversationId]: (revisions[conversationId] ?? 0) + 1,
          },
        };
      }

      function applyOptimisticRewind(
        conversationId: string,
        userIndexFromEnd: number,
        restoreFiles?: boolean
      ): void {
        set((state) => {
          const current = state.conversations[conversationId];
          if (!current) return state;
          const keep = rewindKeepCount(current.messages, userIndexFromEnd);
          const draft = extractRewindDraft(current.messages, userIndexFromEnd);
          rewindDraftGuard.set(conversationId, draft?.text ?? '');
          if (keep !== null) {
            rewindKeepAbsolute.set(conversationId, (current.historyBaseIndex ?? 0) + keep);
            if (keep < current.messages.length) {
              rewindDroppedTurnIds.set(
                conversationId,
                validTurnOverrideIds({
                  messages: current.messages.slice(keep),
                  historyBaseIndex: (current.historyBaseIndex ?? 0) + keep,
                })
              );
            }
          }
          return withWorkspaceRevision(
            state,
            conversationId,
            patch(state, conversationId, {
              ...(keep !== null && keep < current.messages.length
                ? { messages: current.messages.slice(0, keep) }
                : {}),
              rewinding: true,
              historyLoadAttempted: true,
              restoringFiles: restoreFiles ? true : undefined,
              ...(draft?.text || draft?.images?.length
                ? {
                    draftText: draft.text,
                    draftImages: draft.images?.length ? draft.images : undefined,
                    draftAppend: undefined,
                  }
                : {}),
            })
          );
        });
      }

      async function dispatchRewind(
        conversationId: string,
        target: { entryId: string; userIndexFromEnd: number },
        restoreFiles?: boolean
      ): Promise<void> {
        const before = get().conversations[conversationId];
        if (!before) return;
        applyOptimisticRewind(conversationId, target.userIndexFromEnd, restoreFiles);
        try {
          const result = await window.electronAPI.agent.rewind(
            conversationId,
            target.entryId,
            restoreFiles
          );
          if (result.ok) return;
          throw new Error(result.error ?? 'Unable to rewind this conversation.');
        } catch (error) {
          set((state) => {
            const current = state.conversations[conversationId];
            if (!current?.rewinding || current.generation !== before.generation) return state;
            const draftUnchanged = current.draftText === rewindDraftGuard.get(conversationId);
            rewindDraftGuard.delete(conversationId);
            rewindKeepAbsolute.delete(conversationId);
            rewindDroppedTurnIds.delete(conversationId);
            return patch(state, conversationId, {
              messages: before.messages,
              historyBaseIndex: before.historyBaseIndex,
              rewinding: undefined,
              restoringFiles: undefined,
              error: error instanceof Error ? error.message : String(error),
              ...(draftUnchanged
                ? {
                    draftText: before.draftText,
                    draftImages: before.draftImages,
                    draftAppend: before.draftAppend,
                  }
                : {}),
            });
          });
        }
      }

      /**
       * 标题总结在飞的开/关必须走这两个 helper：保证不变量
       * `conversation.titleSummaryPending === pendingTitleBaselines.has(id)`，侧栏转圈才能跟实际在飞对齐。
       */
      function markTitlePending(conversationId: string, baseline: string): void {
        pendingTitleBaselines.set(conversationId, baseline);
        set((state) =>
          state.conversations[conversationId]
            ? patch(state, conversationId, {
                titleSummaryPending: true,
                titleSummaryError: undefined,
              })
            : state
        );
      }
      loadViewedChildHistory = (conversationId) => {
        void loadChildHistory(conversationId);
      };

      /** 返回原本是否在飞（迟到的 title-generated / title-failed 靠它识别） */
      function clearTitlePending(conversationId: string): boolean {
        const wasPending = pendingTitleBaselines.delete(conversationId);
        set((state) => {
          const conversation = state.conversations[conversationId];
          if (!conversation || conversation.titleSummaryPending === undefined) return state;
          return patch(state, conversationId, { titleSummaryPending: undefined });
        });
        return wasPending;
      }

      /** 所有发起路径的收口：记在飞基准、清错误、发 IPC；Main 同步拒绝时按 title-failed 语义处理 */
      function requestTitleSummary(
        conversationId: string,
        baseline: string,
        input: TitleSummaryInput,
        sessionModel?: { providerId?: string; modelId?: string }
      ): void {
        markTitlePending(conversationId, baseline);
        void (async () => {
          let result: { ok: boolean; error?: string };
          try {
            result = await window.electronAPI.agent.summarizeTitle(
              conversationId,
              input,
              sessionModel?.providerId && sessionModel?.modelId
                ? { providerId: sessionModel.providerId, modelId: sessionModel.modelId }
                : undefined
            );
          } catch (error) {
            result = { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
          if (!result.ok) {
            failTitleSummary(conversationId, result.error ?? 'title summary request rejected');
          }
        })();
      }

      /** title-failed 事件与 IPC 同步拒绝共用：只对仍在飞的会话生效，锁定的会话不写错误 */
      function failTitleSummary(conversationId: string, error: string): void {
        if (!clearTitlePending(conversationId)) return;
        set((state) => {
          const conversation = state.conversations[conversationId];
          if (!conversation || conversation.titleLocked) return state;
          return patch(state, conversationId, { titleSummaryError: error.slice(0, 500) });
        });
      }

      function trySummarizeTitle(
        conversationId: string,
        rawText: string,
        baselineTitle: string,
        sessionModel?: { providerId?: string; modelId?: string }
      ): void {
        const cleanedText = cleanTitleSummarySource(rawText);
        if (
          !useSettingsStore.getState().titleSummaryEnabled ||
          !cleanedText.trim() ||
          !baselineTitle.trim() ||
          pendingTitleBaselines.has(conversationId)
        ) {
          return;
        }
        // resume 与否由各调用点用触发时刻的快照判断（spawn 路径 !sessionFile、事件路径空标题）。
        // 这里不能再读 live sessionFile：parent-ready 常抢在 spawn IPC 返回之前落地，
        // 新会话此刻已带 sessionFile，按它判断会把桌面首条消息的总结整个误杀。
        const conversation = get().conversations[conversationId];
        if (!conversation || conversation.titleLocked) return;

        requestTitleSummary(
          conversationId,
          baselineTitle,
          { kind: 'initial', text: cleanedText },
          sessionModel
        );
      }

      /**
       * 回合成功结束后的滚动标题刷新：开场请求（主旨锚点）+ 当前标题 + worker 切出的本轮摘要送模型，
       * 模型可原样返回当前标题（不改）。每个成功回合都触发，不收敛；在飞未回流时跳过。
       * 本轮 user 是推进类短句（“继续 / 开始实施 / go ahead”）时直接跳过：同一话题往前走不该重写标题，
       * 真机已证不听话的模型会把“开始实施”总结成“开始实施：先读 PRD”这种脱离主旨的标题。
       * 冷会话/手机端会话没有正文也能触发——摘要来自 worker，不依赖 renderer 的 messages。
       */
      function tryRollingSummarizeTitle(
        conversationId: string,
        digest: TurnDigest | undefined
      ): void {
        if (!digest || !useSettingsStore.getState().titleSummaryEnabled) return;
        if (!digest.userText.trim() && !digest.assistantText.trim()) return;
        if (isContinuationTurn(digest.userText)) return;
        const conversation = get().conversations[conversationId];
        if (
          !conversation ||
          conversation.parentId ||
          conversation.btwParentId ||
          conversation.coworkerName ||
          conversation.titleLocked ||
          !conversation.title.trim() ||
          pendingTitleBaselines.has(conversationId)
        ) {
          return;
        }
        requestTitleSummary(
          conversationId,
          conversation.title,
          {
            kind: 'rolling',
            currentTitle: conversation.title,
            firstUserText: digest.firstUserText,
            userText: digest.userText,
            assistantText: digest.assistantText,
          },
          { providerId: conversation.lastProviderId, modelId: conversation.lastModelId }
        );
      }

      /**
       * child TAB 没正文时从 jsonl 回放。重启会把 coworker 标成 started，
       * 但 worker 快照可能是空的，文件里的历史还在，所以不能用 started 当门槛。
       * 没有 sessionFile 的是刚开的活会话，等事件流，不读文件。
       */
      async function loadChildHistory(conversationId: string): Promise<void> {
        const conversation = get().conversations[conversationId];
        if (
          !conversation?.parentId ||
          conversation.messages.length > 0 ||
          conversation.historyLoadAttempted
        ) {
          return;
        }
        // 刚开的活会话还没有文件，spawning 期间 child-run 目录也尚未登记，等 child-ready 事件流。
        // 重启恢复出来的有文件，即使 started 也要读。
        if (!conversation.sessionFile && (conversation.started || conversation.spawning)) return;
        set((state) =>
          state.conversations[conversationId]
            ? patch(state, conversationId, { historyLoadAttempted: true, historyLoading: true })
            : state
        );
        const finish = (extra: Record<string, unknown>) =>
          set((state) =>
            state.conversations[conversationId]
              ? patch(state, conversationId, { historyLoading: undefined, ...extra })
              : state
          );
        const result = await window.electronAPI.agent.readChildHistory(conversationId);
        // 读取期间 worker 已经写入正文或正在跑，就不能再用文件回放盖掉，更不能标成只读。
        const superseded = () => {
          const current = get().conversations[conversationId];
          return !current || current.messages.length > 0 || current.status === 'running';
        };
        if (superseded()) {
          finish({});
          return;
        }
        if (!result.ok) {
          // pi 格式的子会话历史不是 safe journal，readChildHistory 会拒；改走 child run 通道
          const tail = await window.electronAPI.agent.readChildRun(
            conversation.parentId,
            conversationId
          );
          if (superseded()) {
            finish({});
            return;
          }
          if (!tail.ok) {
            const current = get().conversations[conversationId];
            finish(current?.error ? {} : { error: `历史读取失败：${tail.error}` });
            return;
          }
          if (tail.messages.length === 0) {
            finish({});
            return;
          }
          finish({
            messages: tail.messages,
            customEntries: [],
            historyOnly: true,
          });
          return;
        }
        const timeline = projectSafeJournal(result.projection.records);
        if (superseded()) {
          finish({});
          return;
        }
        if (timeline.messages.length === 0 && timeline.customEntries.length === 0) {
          finish({});
          return;
        }
        finish({
          messages: timeline.messages,
          customEntries: timeline.customEntries,
          historyOnly: true,
        });
      }

      async function adoptMissingRootAuthority(
        conversationId: string,
        projectId: string
      ): Promise<boolean> {
        const projection = await window.electronAPI.sourceAuthority.read();
        if (
          projection.conversations.some(
            (candidate) =>
              candidate.conversationId === conversationId &&
              candidate.kind === 'root' &&
              candidate.lifecycle !== 'ended'
          )
        ) {
          return true;
        }
        const project = projection.projects.find(
          (candidate) => candidate.projectId === projectId && candidate.state === 'active'
        );
        if (!project) return false;
        const created = await window.electronAPI.sourceAuthority.createConversation({
          requestId: crypto.randomUUID(),
          projectId: project.projectId,
          projectVersion: project.version,
          conversationId,
        });
        return created.accepted;
      }

      /** 远端主界面的整表写回经中继，丢一帧就整条写回链卡住：新建的根会话直接请 Main 登记落盘形状的一行 */
      function registerConversationRow(conversationId: string): void {
        const row = cachedPartializeSessions(get()).conversations[conversationId];
        const register = window.electronAPI.settings.registerConversation;
        if (!row || !register) return;
        void Promise.resolve()
          .then(() => register(row))
          .catch(() => {});
      }

      async function activateConversationAuthority(
        conversationId: string,
        epoch = ++conversationSelectionEpoch
      ): Promise<{
        project: ProjectAuthorityProjection;
        conversation: ConversationAuthorityProjection;
      } | null> {
        // markReady（fork-done / parent-ready）会抬 version；读投影与 select 之间可能过期。
        for (let attempt = 0; attempt < 2; attempt++) {
          if (epoch !== conversationSelectionEpoch) return null;
          const projection = await window.electronAPI.sourceAuthority.read();
          if (epoch !== conversationSelectionEpoch) return null;
          const conversation = projection.conversations.find(
            (candidate) =>
              candidate.conversationId === conversationId &&
              candidate.kind === 'root' &&
              candidate.lifecycle !== 'ended'
          );
          if (!conversation) return null;
          const project = projection.projects.find(
            (candidate) =>
              candidate.projectId === conversation.projectId && candidate.state === 'active'
          );
          if (!project) return null;
          const projectResult = await window.electronAPI.sourceAuthority.selectProject({
            requestId: crypto.randomUUID(),
            projectId: project.projectId,
            version: project.version,
          });
          if (epoch !== conversationSelectionEpoch) return null;
          if (!projectResult.accepted) {
            if (attempt === 0) continue;
            return null;
          }
          const conversationResult = await window.electronAPI.sourceAuthority.selectConversation({
            requestId: crypto.randomUUID(),
            conversationId: conversation.conversationId,
            version: conversation.version,
            selectionEpoch: epoch,
            selectionBootId,
          });
          if (epoch !== conversationSelectionEpoch) return null;
          if (!conversationResult.accepted) {
            if (attempt === 0) continue;
            return null;
          }
          if (conversationResult.value.forkedFrom) {
            const origin = conversationResult.value.forkedFrom;
            set((state) => {
              const local = state.conversations[conversationId];
              if (!local) return state;
              if (
                local.forkedFromConversationId === origin.conversationId &&
                local.forkedFromEntryId === origin.entryId
              ) {
                return state;
              }
              return patch(state, conversationId, {
                forkedFromConversationId: origin.conversationId,
                forkedFromEntryId: origin.entryId,
              });
            });
          }
          return { project: projectResult.value, conversation: conversationResult.value };
        }
        return null;
      }
      // 非 leader 期间错过正常收束（或空闲态到达的新排队项）的会话：升为 leader 时补泵一次，
      // 避免续连补发旧的 leader=false 或桌面切托盘交接时把队列消息永久卡住。
      const missedLeaderFlushIds = new Set<string>();
      /** 最近一轮被用户中断、之后没再起轮的会话：留着的队列不因结束编辑自动发出 */
      const interruptedIds = new Set<string>();
      onLeaderRendererChanged((leader) => {
        if (!leader || missedLeaderFlushIds.size === 0) return;
        const pending = [...missedLeaderFlushIds];
        missedLeaderFlushIds.clear();
        for (const id of pending) {
          const conversation = get().conversations[id];
          if (!conversation || conversation.abortRequested) continue;
          if (!flushQueue(id)) continueGoal(id);
        }
      });
      window.electronAPI.agent.onFocusSession((sessionId) => {
        const conversation = get().conversations[sessionId];
        if (!conversation) return;
        const parentId = conversation.parentId;
        get().selectConversation(parentId ?? sessionId);
        if (parentId) get().selectTab(parentId, sessionId);
      });
      window.electronAPI.agentDispatch.onEvent((event) => {
        set((state) => {
          const conversation = state.conversations[event.child.sessionId];
          if (!conversation) {
            pendingDispatchEvents.set(event.child.sessionId, [
              ...(pendingDispatchEvents.get(event.child.sessionId) ?? []),
              event,
            ]);
            return state;
          }
          const next = applyDispatchEvent(conversation, conversation.id, event);
          return next === conversation
            ? state
            : patch(state, conversation.id, next as Conversation);
        });
      });

      /** 上一轮收束时会话还挂着自定提醒：goal 先不续跑，等提醒叫醒的那一轮收束再刷新 */
      const awaitingReminder = new Set<string>();
      window.electronAPI.agent.onUpstreamHealth?.((snapshots) => {
        set({ upstreamHealth: snapshots });
      });
      void window.electronAPI.agent
        .listUpstreamHealth?.()
        .then((snapshots) => {
          if (Array.isArray(snapshots)) set({ upstreamHealth: snapshots });
        })
        .catch(() => {});
      window.electronAPI.agent.onUpstreamWake?.(({ conversationId }) => {
        if (!isLeaderRenderer()) return;
        const conversation = get().conversations[conversationId];
        if (!conversation || conversation.driver === 'main') return;
        const goal = conversation.goal;
        const waitingGoal = isUpstreamWaitingGoal(goal);
        const waitingRegular = !waitingGoal && isUpstreamWaitingSession(conversation);
        // 普通会话接不住这次唤醒就撤掉等待：Main 的探测槽位不放开，同一供应商的其它会话会一直等下去
        const giveUp = () => {
          if (waitingRegular) void get().cancelUpstreamWait(conversationId);
        };
        // 用户已归档：普通会话没有要接着推进的目标，不能几小时后自己跑起来
        if (
          conversation.abortRequested ||
          conversation.status !== 'idle' ||
          (waitingRegular && conversation.archived)
        ) {
          giveUp();
          return;
        }
        if (!waitingGoal && !waitingRegular) return;

        const dispatchWake = async () => {
          let latest = get().conversations[conversationId];
          if (!latest || latest.abortRequested || latest.status !== 'idle') return;
          if (!latest.started) {
            // 跨长时配额等待（如多天周配额或重启后）：冷会话先按 jsonl 唤醒再续跑
            if (!waitingRegular || !latest.sessionFile) return giveUp();
            await get().resumeConversation(conversationId);
            const phase = await waitForWorkerReady(conversationId, latest.sessionFile);
            latest = get().conversations[conversationId];
            // 唤醒冷会话要几秒：期间用户自己发了消息或取消了等待，就不再替他续跑
            if (!latest || !isUpstreamWaitingSession(latest)) return;
            if (phase !== 'ready' || latest.abortRequested || latest.status !== 'idle')
              return giveUp();
          }
          const text = waitingGoal
            ? upstreamContinuationText(goal!.text)
            : sessionUpstreamContinuationText();
          const deliveryId = crypto.randomUUID();
          set((state) =>
            state.conversations[conversationId]
              ? patch(state, conversationId, {
                  error: undefined,
                  messages: [
                    ...state.conversations[conversationId].messages,
                    optimisticUserMessage(text, undefined, deliveryId),
                  ],
                })
              : state
          );
          const error = await deliver(
            conversationId,
            text,
            undefined,
            'prompt',
            waitingGoal
              ? { deliveryId, restore: { kind: 'goal' } }
              : { deliveryId, restore: { kind: 'upstream' } }
          );
          if (error && waitingRegular) {
            void window.electronAPI.agent.cancelUpstreamWait?.(conversationId);
          }
        };
        void dispatchWake();
      });
      window.electronAPI.agent.onSubagentProgress?.((push) => {
        useSubagentRunsStore.getState().replace(push.sessionId, push.runs);
      });
      window.electronAPI.agent.onRemindersChanged?.((push) => {
        useSessionRemindersStore.getState().replace(push.sessionId, push.reminders);
        if (push.reminders.length === 0) awaitingReminder.delete(push.sessionId);
      });
      void window.electronAPI.agent
        .listReminders?.()
        .then((all) => {
          if (all && typeof all === 'object') {
            useSessionRemindersStore.getState().replaceAll(all);
          }
        })
        .catch(() => {});
      window.electronAPI.agent.onEvent((event) => {
        if (event.type === 'worker-exited') {
          set((state) => {
            const conversations = { ...state.conversations };
            for (const id of Object.keys(conversations)) {
              if (conversations[id].started) {
                conversations[id] = {
                  ...(applyAgentEvent(conversations[id], id, event) as Conversation),
                  ...releaseRewindLock(conversations[id]),
                };
              }
            }
            return { conversations };
          });
          return;
        }

        if (event.type === 'snapshot') {
          set((state) => {
            const alive = new Map(
              event.sessions.map((snapshot) => [snapshot.identity.sessionId, snapshot])
            );
            const partial = event.partial === true;
            const conversations = { ...state.conversations };

            // Persist 只保存 parent→child metadata；快照从各自 jsonl 恢复真实 history。
            for (const [sessionId, snapshot] of alive) {
              const metadata = snapshot.child;
              if (conversations[sessionId] || !metadata) continue;
              const parent = conversations[metadata.parentId];
              if (!parent) continue;
              conversations[sessionId] = {
                ...emptyProjection,
                generation: snapshot.identity.generation,
                id: sessionId,
                projectId: parent.projectId,
                parentId: metadata.parentId,
                coworkerName: metadata.agentInstanceName,
                agentType: metadata.agentTypeKey,
                child: metadata,
                title: metadata.agentInstanceName,
                started: true,
                spawning: false,
                createdAt: Date.now(),
              };
              if (!(parent.coworkerIds ?? []).includes(sessionId)) {
                conversations[metadata.parentId] = {
                  ...parent,
                  coworkerIds: [...(parent.coworkerIds ?? []), sessionId],
                };
              }
            }

            const viewed = viewedFromState(state);
            const now = Date.now();
            const knownIds = new Set(Object.keys(conversations));
            const extraHot = hotSessionIds(conversations);
            for (const id of knownIds) {
              const conversation = conversations[id];
              const snapshot = alive.get(id);
              if (snapshot) {
                // 只看热度：手机 subscribe/history 触发的 targeted 快照也会广播到桌面，
                // partial 就留正文会把当时的半截灌进冷会话，之后 upsert 又因冷被丢，半截常驻
                const keepBody = isMessageCacheHot(
                  id,
                  viewed,
                  lastViewedAt,
                  now,
                  MESSAGE_CACHE_TTL_MS,
                  extraHot,
                  undefined,
                  knownIds
                );
                const next = applyAgentEvent(conversation, id, event);
                const boundaryFromSnapshot = readSideQuestionBoundaryIndex(next.customEntries);
                const title = conversation.title || firstUserText(next) || '';
                const droppingBody =
                  hasAuthoritativeMessages(conversation.messages) ||
                  conversation.customEntries.length > 0 ||
                  snapshot.messages.length > 0 ||
                  (snapshot.customEntries?.length ?? 0) > 0;
                conversations[id] = {
                  ...conversation,
                  ...next,
                  ...(boundaryFromSnapshot !== undefined
                    ? { btwBoundaryIndex: boundaryFromSnapshot }
                    : {}),
                  title,
                  ...(keepBody
                    ? {}
                    : {
                        messages: [],
                        customEntries: [],
                        lastActiveAt: bodyLastActiveAt(
                          next.messages,
                          bodyLastActiveAt(conversation.messages, conversation.lastActiveAt)
                        ),
                        historyBaseIndex: undefined,
                        historyLoading: undefined,
                        ...(droppingBody ? { historyLoadAttempted: undefined } : {}),
                      }),
                  ...(conversation.rewinding &&
                  (snapshot.baseIndex ?? 0) + snapshot.messages.length >
                    (rewindKeepAbsolute.get(id) ?? conversation.messages.length)
                    ? {
                        messages: conversation.messages,
                        historyBaseIndex: conversation.historyBaseIndex,
                        customEntries: conversation.customEntries,
                      }
                    : {}),
                  // 重启后的空快照会把刚从 jsonl 补上的正文抹掉，已结束的回放要留住
                  // 冷会话仍按缓存丢掉。worker 自己有正文时收回只读标记，避免活会话被文件回放锁死。
                  ...(keepBody &&
                  snapshot.messages.length === 0 &&
                  conversation.historyOnly &&
                  hasAuthoritativeMessages(conversation.messages)
                    ? {
                        messages: conversation.messages,
                        customEntries: conversation.customEntries,
                        historyBaseIndex: conversation.historyBaseIndex,
                        historyOnly: true,
                        historyLoadAttempted: true,
                      }
                    : snapshot.messages.length > 0
                      ? { historyOnly: undefined }
                      : {}),
                  ...(snapshot.child
                    ? {
                        parentId: snapshot.child.parentId,
                        coworkerName: snapshot.child.agentInstanceName,
                        agentType: snapshot.child.agentTypeKey,
                        child: withMainChildMetadata(snapshot.child, conversation.child),
                      }
                    : {}),
                  started: true,
                  spawning: false,
                  error: undefined,
                  syncStalled: undefined,
                  ...(keepBody &&
                  (snapshot.messages.length > 0 || hasAuthoritativeMessages(next.messages))
                    ? { historyLoadFailed: undefined }
                    : {}),
                };
                continue;
              }
              // targeted 快照回空 = worker 已释放该会话（闲置回收 / 重启）：收回 started，
              // 否则后续 prompt 绕过 spawn 直发空会话；正在看的话清掉旧正文让尾窗补
              const absentTarget =
                partial &&
                event.sessionId === id &&
                !conversation.spawning &&
                (conversation.started || Boolean(conversation.sessionFile));
              if (!absentTarget && (partial || !conversation.started)) continue;
              conversations[id] = conversation.sessionFile
                ? {
                    ...conversation,
                    started: false,
                    status: 'idle',
                    error: undefined,
                    // 只有渲染层原以为 worker 还持有（started）时本地正文才可能掉队；
                    // 浏览态（尾窗上屏、started=false）的正文是 jsonl 来的，不动
                    ...(absentTarget &&
                    conversation.started &&
                    id === viewed &&
                    hasAuthoritativeMessages(conversation.messages)
                      ? {
                          messages: [],
                          customEntries: [],
                          lastActiveAt: bodyLastActiveAt(
                            conversation.messages,
                            conversation.lastActiveAt
                          ),
                          historyBaseIndex: undefined,
                          historyLoading: undefined,
                          historyLoadAttempted: undefined,
                        }
                      : {}),
                  }
                : {
                    ...conversation,
                    status: 'failed',
                    error: 'Session ended — history not restored',
                  };
            }
            return { conversations };
          });
          if (event.partial) {
            for (const session of event.sessions) {
              const id = session.identity.sessionId;
              // 补快照可能意味着 turn-completed 已错过（renderer 重载 / 正文脱节），排队消息与
              // goal 一并泵；用户中断的轮次由 turn-completed 收口，这里不抢跑。
              // 推迟到宏任务：同一轮就泵会让优雅重启恢复后队列在渲染一帧前就被消费，
              // UI 上表现为「队列消息丢了」。延迟期间状态可能已变（用户中断、会话离开），
              // 届时重读最新行重新判定，abortRequested / 非 leader 都不再泵。
              if (!isLeaderRenderer() || get().conversations[id]?.abortRequested) continue;
              setTimeout(() => {
                if (!isLeaderRenderer() || get().conversations[id]?.abortRequested) return;
                flushQueue(id);
                continueGoal(id);
              }, 0);
            }
            if (event.sessionId) {
              const state = get();
              const target = state.conversations[event.sessionId];
              if (
                target &&
                viewedFromState(state) === event.sessionId &&
                needsHistoryHydration(target)
              ) {
                if (target.parentId) void loadChildHistory(event.sessionId);
                else void hydrateParentHistoryTail(event.sessionId);
              }
            }
          }
          return;
        }

        if (event.type === 'child-reserved') {
          set((state) => {
            const parentId = event.identity.parent.sessionId;
            const parent = state.conversations[parentId];
            if (!parent) return state;
            const childId = event.identity.sessionId;
            const existing = state.conversations[childId];
            if (existing?.generation === event.identity.generation) return state;
            let child: Conversation = {
              ...emptyProjection,
              generation: event.identity.generation,
              lastSeq: event.seq,
              id: childId,
              projectId: parent.projectId,
              parentId,
              coworkerName: event.metadata.agentInstanceName,
              agentType: event.metadata.agentTypeKey,
              child: event.metadata,
              title: event.metadata.agentInstanceName,
              started: false,
              spawning: true,
              createdAt: Date.now(),
            };
            for (const dispatchEvent of [...(pendingDispatchEvents.get(childId) ?? [])].sort(
              (left, right) => left.mainSeq - right.mainSeq
            )) {
              child = applyDispatchEvent(child, childId, dispatchEvent) as Conversation;
            }
            pendingDispatchEvents.delete(childId);
            const focus = shouldFocusChildReservation({
              manual: manualDispatchRequestIds.delete(event.requestId),
              activeId: state.activeId,
              parentId,
              childId,
              activeTabId: parent.activeTabId,
              tabExists: Boolean(parent.activeTabId && state.conversations[parent.activeTabId]),
            });
            return {
              activeId: focus ? parentId : state.activeId,
              conversations: {
                ...state.conversations,
                [childId]: child,
                [parentId]: {
                  ...parent,
                  generation: parent.generation ?? event.identity.parent.generation,
                  coworkerIds: (parent.coworkerIds ?? []).includes(childId)
                    ? parent.coworkerIds
                    : [...(parent.coworkerIds ?? []), childId],
                  activeTabId: focus ? childId : parent.activeTabId,
                  error: undefined,
                },
              },
            };
          });
          return;
        }

        if (event.type === 'title-generated') {
          const baseline = pendingTitleBaselines.get(event.conversationId);
          clearTitlePending(event.conversationId);
          set((state) => {
            const conversation = state.conversations[event.conversationId];
            // 会话已删 / 用户已手动改名（标题离开基准）→ 丢弃结果
            if (!conversation || baseline === undefined || conversation.title !== baseline) {
              return state;
            }
            const title = event.title.trim().slice(0, 80);
            if (!title) return state;
            // 模型认为标题已准确（原样返回）也是成功：清错误，但不必改写标题
            if (title === conversation.title) {
              const parentId = conversation.btwParentId;
              const parent = parentId ? state.conversations[parentId] : undefined;
              const needParentSync =
                parent && parent.sideQuestionTitles?.[event.conversationId] !== title;
              if (conversation.titleSummaryError === undefined && !needParentSync) return state;
              const nextState =
                conversation.titleSummaryError === undefined
                  ? state
                  : patch(state, event.conversationId, { titleSummaryError: undefined });
              if (!parentId || !parent || !needParentSync) return nextState;
              const annotations = renameSideQuestionAnnotation(parent, event.conversationId, title);
              return patch(nextState, parentId, annotations);
            }
            const updated = patch(state, event.conversationId, {
              title,
              titleSummaryError: undefined,
            });
            const parentId = conversation.btwParentId;
            const parent = parentId ? updated.conversations[parentId] : undefined;
            if (!parentId || !parent) return updated;
            const annotations = renameSideQuestionAnnotation(parent, event.conversationId, title);
            return patch(updated, parentId, annotations);
          });
          return;
        }

        if (event.type === 'title-failed') {
          failTitleSummary(event.conversationId, event.error);
          return;
        }
        if (event.type === 'unopened-background-tasks') {
          set((state) => {
            const current = state.conversations[event.sessionId];
            if (!current) return state;
            const next = applyAgentEvent(current, event.sessionId, event);
            return next === current ? state : patch(state, event.sessionId, next as Conversation);
          });
          return;
        }
        // 一次性补全完成/失败在 Main 结算；text-delta 给 btw 面板，都不进会话投影
        if (
          event.type === 'text-completed' ||
          event.type === 'text-failed' ||
          event.type === 'choice-classified' ||
          event.type === 'choice-failed' ||
          event.type === 'text-delta'
        )
          return;

        const identity = event.identity;
        const id = identity.sessionId;
        reloadInFlight.get(id)?.buffered.push(event);

        if (event.type === 'workspace-branch-context-consumed') {
          set((state) => {
            const current = state.conversations[id];
            if (!current) return state;
            const next = applyAgentEvent(current, id, event);
            if (next === current) return state;
            if (branchSwitchesInFlight.size)
              consumedBranchContexts.set(`${event.requestId}:${id}`, identity.generation);
            return patch(state, id, {
              ...next,
              ...(current.pendingWorkspaceBranch?.requestId === event.requestId
                ? {
                    pendingWorkspaceNote: withoutBranchNote(
                      current.pendingWorkspaceNote,
                      current.pendingWorkspaceBranch.branch
                    ),
                    pendingWorkspaceBranch: undefined,
                  }
                : {}),
            });
          });
          return;
        }

        if (event.type === 'coworker-update') {
          set((state) => {
            const parent = state.conversations[id];
            if (!parent) return state;
            const nextParent = applyAgentEvent(parent, id, event);
            if (nextParent === parent) return state;
            const coworker = event.coworker;
            const conversations = { ...state.conversations, [id]: nextParent as Conversation };
            if (coworker.status === 'dismissed') {
              const byUser = userDismissedCoworkers.delete(coworker.id);
              const child = conversations[coworker.id];
              if (!byUser && child?.child?.mode === 'task') {
                conversations[coworker.id] = {
                  ...child,
                  started: false,
                  spawning: false,
                  ended: true,
                  historyOnly: true,
                };
                setTimeout(() => {
                  set((current) => {
                    if (!current.conversations[coworker.id]?.ended) return current;
                    const next = { ...current.conversations };
                    dropCoworkerTab(next, id, coworker.id);
                    return { conversations: next };
                  });
                  forgetCollapsedIfGone(get().conversations, coworker.id);
                }, TASK_TAB_LINGER_MS);
                return { conversations };
              }
              dropCoworkerTab(conversations, id, coworker.id);
              return { conversations };
            }
            const existing = conversations[coworker.id];
            const metadata = coworker.child;
            const sameGeneration =
              !metadata || !existing || existing.generation === metadata.childGeneration;
            conversations[coworker.id] =
              existing && sameGeneration
                ? {
                    ...existing,
                    started: true,
                    spawning: false,
                    // worker 侧有实体 = 复活，清掉上一代的终态标记
                    ended: undefined,
                    sessionFile: coworker.sessionFile ?? existing.sessionFile,
                    coworkerName: coworker.name,
                    ...(coworker.agentType ? { agentType: coworker.agentType } : {}),
                    ...(coworker.modelId ? { lastModelId: coworker.modelId } : {}),
                    ...(metadata
                      ? {
                          generation: metadata.childGeneration,
                          child: withMainChildMetadata(metadata, existing.child),
                          agentType: metadata.agentTypeKey,
                        }
                      : {}),
                  }
                : {
                    ...emptyProjection,
                    ...(metadata
                      ? {
                          generation: metadata.childGeneration,
                          child: withMainChildMetadata(metadata, existing?.child),
                        }
                      : {}),
                    id: coworker.id,
                    projectId: parent.projectId,
                    parentId: id,
                    coworkerName: coworker.name,
                    agentType: metadata?.agentTypeKey ?? coworker.agentType,
                    title: coworker.name,
                    started: true,
                    spawning: false,
                    createdAt: coworker.createdAt,
                    ...(coworker.sessionFile ? { sessionFile: coworker.sessionFile } : {}),
                    ...(coworker.modelId ? { lastModelId: coworker.modelId } : {}),
                  };
            if (!(parent.coworkerIds ?? []).includes(coworker.id)) {
              conversations[id] = {
                ...(conversations[id] as Conversation),
                coworkerIds: [...(parent.coworkerIds ?? []), coworker.id],
              };
            }
            return { conversations };
          });
          if (event.coworker.status === 'dismissed') {
            forgetCollapsedIfGone(get().conversations, event.coworker.id);
          }
          return;
        }

        if (event.type === 'goal-signal') {
          set((state) => {
            const conversation = state.conversations[id];
            if (!conversation?.goal) return state;
            const next = applyAgentEvent(conversation, id, event);
            if (next === conversation) return state;
            if (event.kind === 'complete') {
              return patch(state, id, { ...next, goal: undefined });
            }
            const status = event.kind === 'blocked' ? ('blocked' as const) : ('waiting' as const);
            return patch(state, id, {
              ...next,
              goal: { ...conversation.goal, status, note: event.note },
            });
          });
          return;
        }

        if (event.type === 'workflow-status') {
          set((state) => {
            const conversation = state.conversations[id];
            if (!conversation) return state;
            const next = applyAgentEvent(conversation, id, event);
            if (next === conversation) return state;
            useWorkflowRunsStore.getState().upsert(id, event.run);
            return patch(state, id, next);
          });
          return;
        }

        if (event.type === 'fork-done') {
          const targetId = event.targetConversationId;
          const source = get().conversations[id];
          const initiated = localForkTargets.delete(targetId);
          const promoted = promotedForkWaiters.get(targetId);
          if (promoted) promotedForkWaiters.delete(targetId);
          if (event.error || !event.sessionFile) {
            if (initiated && get().conversations[targetId]) get().removeConversation(targetId);
            promoted?.resolve({ ok: false, error: event.error ?? 'fork failed' });
            return;
          }
          void window.electronAPI.worktree
            .get(targetId)
            .then((worktree) => {
              const worktreeNote = worktree
                ? `本会话从 ${source?.title || '源会话'} 分出，与源会话共用工作区`
                : undefined;
              const pendingWorkspaceNote = promoted
                ? [worktreeNote, promoted.promotedNote].filter(Boolean).join('\n\n')
                : worktreeNote;
              set((state) => {
                const target = state.conversations[targetId];
                if (!target) return state;
                return patch(state, targetId, {
                  sessionFile: event.sessionFile,
                  started: false,
                  spawning: false,
                  title: promoted?.title || target.title || `${source?.title || ''} (分支)`.trim(),
                  lastProviderId: source?.lastProviderId ?? target.lastProviderId,
                  lastModelId: source?.lastModelId ?? target.lastModelId,
                  reasoningEnabled: source?.reasoningEnabled ?? target.reasoningEnabled,
                  thinkingLevel: source?.thinkingLevel ?? target.thinkingLevel,
                  presetId: source?.presetId ?? target.presetId,
                  approvalMode: source?.approvalMode ?? target.approvalMode,
                  worktree: worktree ?? undefined,
                  forkedFromConversationId: source?.btwParentId ?? id,
                  forkedFromEntryId: event.entryId,
                  pendingWorkspaceNote,
                  ...(promoted?.draftText !== undefined ? { draftText: promoted.draftText } : {}),
                  ...(promoted?.draftImages?.length ? { draftImages: promoted.draftImages } : {}),
                });
              });
              if (!initiated || !get().conversations[targetId]) {
                promoted?.resolve({ ok: true, conversationId: targetId });
                return;
              }
              void get().resumeConversation(targetId);
              get().selectConversation(targetId);
              promoted?.resolve({ ok: true, conversationId: targetId });
            })
            .catch((error: unknown) => {
              set((state) =>
                state.conversations[targetId]
                  ? patch(state, targetId, { spawning: false, error: String(error) })
                  : state
              );
              promoted?.resolve({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          return;
        }

        if (event.type === 'compaction') {
          set((state) =>
            state.conversations[id]
              ? patch(state, id, {
                  compaction:
                    event.state === 'queued'
                      ? 'queued'
                      : event.state === 'start'
                        ? 'running'
                        : undefined,
                  ...(event.state === 'end'
                    ? {
                        compactionError: event.error,
                        // 真正压完才钉提示；失败 / 放弃排队都不改锚点
                        ...(event.error || event.abandoned
                          ? {}
                          : {
                              // 与时间线行 key 同为绝对下标：只持有尾窗时要加上窗起点
                              compactionNoticeAt:
                                (state.conversations[id].historyBaseIndex ?? 0) +
                                (state.conversations[id].messages?.length ?? 0),
                            }),
                      }
                    : {}),
                })
              : state
          );
          // 压缩不发 turn-completed：成功结束后再泵队列，否则排队消息会卡住
          if (event.state === 'end') {
            // 放弃（中断 / 轮失败）不泵；中断标记留给被中断轮的收束消费，这里抢先清会让那一轮把队列泵出去
            if (event.abandoned || get().conversations[id]?.abortRequested) {
              missedLeaderFlushIds.delete(id);
              return;
            }
            if (!isLeaderRenderer()) {
              missedLeaderFlushIds.add(id);
              return;
            }
            // 已有投递在途（worker 等压完才起轮）：再泵就是并发 prompt，交给那一轮收束时泵
            if (get().conversations[id]?.messages.some((message) => message.optimistic)) return;
            flushQueue(id);
            continueGoal(id);
          }
          return;
        }

        if (event.type === 'rewind-done') {
          set((state) => {
            const conversation = state.conversations[id];
            if (!conversation) return state;
            const next = applyAgentEvent(conversation, id, event);
            if (next === conversation) return state;
            const expected = rewindDraftGuard.get(id);
            // 只有发起回退的窗口才接回退文本；其它窗口（桌面 / 远程完整版）的输入框不受影响
            const hasDraft =
              expected !== undefined && Boolean(event.editorText || event.editorImages?.length);
            const edited =
              expected !== undefined &&
              conversation.draftText !== undefined &&
              conversation.draftText !== expected;
            if (hasDraft) rewindDraftGuard.delete(id);
            rewindKeepAbsolute.delete(id);
            const patched = patch(state, id, {
              ...next,
              rewinding: undefined,
              ...(event.filesRestored !== undefined ? { restoringFiles: undefined } : {}),
              ...(hasDraft && !edited
                ? {
                    draftText: event.editorText && rewindDraftText(event.editorText),
                    draftImages: event.editorImages?.length ? event.editorImages : undefined,
                    draftAppend: undefined,
                  }
                : {}),
            });
            return event.filesRestored === undefined
              ? patched
              : withWorkspaceRevision(state, id, patched);
          });
          const droppedTurnIds = rewindDroppedTurnIds.get(id);
          rewindDroppedTurnIds.delete(id);
          const rewound = get().conversations[id];
          if (rewound) {
            const hasCompleteHistory =
              (rewound.historyBaseIndex ?? 0) === 0 && !rewound.priorGenerations;
            if (hasCompleteHistory) {
              useTurnCollapseStore.getState().pruneMissingTurns(id, validTurnOverrideIds(rewound));
            } else if (droppedTurnIds && droppedTurnIds.size > 0) {
              const turnStore = useTurnCollapseStore.getState();
              for (const turnId of droppedTurnIds) turnStore.clearTurnCollapsed(id, turnId);
            }
          }
          return;
        }

        if (event.type === 'session-meta') {
          set((state) => {
            const conversation = state.conversations[id];
            if (!conversation) return state;
            const next = applyAgentEvent(conversation, id, event);
            if (next === conversation) return state;
            return patch(state, id, {
              ...next,
              // 与 Main 同款守卫：空值不覆写，否则 resume 路径丢失 → 重启后历史无法找回
              ...(event.sessionFile ? { sessionFile: event.sessionFile } : {}),
              ...(event.contextWindow !== undefined ? { contextWindow: event.contextWindow } : {}),
              ...(event.occupancy ? { occupancy: event.occupancy } : {}),
              ...(event.usageTotals ? { usageTotals: event.usageTotals } : {}),
            });
          });
          return;
        }

        const current = get();
        const currentConversation = current.conversations[id];
        if (!currentConversation) return;
        // 冷会话不落正文，标题仍要从首条用户消息或插件注入里提出来。
        const rawUserText =
          !currentConversation.title &&
          event.type === 'message-upsert' &&
          isTitleSource(event.message)
            ? userMessageRawText(event.message)
            : undefined;
        const extractedTitle = rawUserText ? truncateTitle(rawUserText) : undefined;
        if (
          isBulkyAgentEvent(event.type) &&
          !isMessageCacheHot(
            id,
            viewedFromState(current),
            lastViewedAt,
            Date.now(),
            MESSAGE_CACHE_TTL_MS,
            hotSessionIds(current.conversations),
            undefined,
            new Set(Object.keys(current.conversations))
          )
        ) {
          // 冷会话不落正文，但错过了运行态（如另一窗口新建的会话）仍要补：快照会领养 generation，只补一次
          if (joinsMidStream(currentConversation, event)) resyncSnapshot(id);
          if (extractedTitle && rawUserText) {
            if (isLeaderRenderer()) {
              trySummarizeTitle(id, rawUserText, extractedTitle, {
                providerId: currentConversation.lastProviderId,
                modelId: currentConversation.lastModelId,
              });
            }
            set((state) => patch(state, id, { title: extractedTitle }));
          }
          // 正文不落地，但可见输出仍要续心跳，否则 watchdog 会把后台仍在跑的会话当卡死。
          // 没有旧正文可比对，重复快照也算；代价只是最多每 5s 一次写入。
          // 新消息的时间戳推进 lastActiveAt，流式续写同一条消息不重复写
          // tool-output 同样不落正文，但截止时间与有输出的心跳要记，否则长工具被当成卡死。
          const now = Date.now();
          const heartbeat =
            event.type === 'message-upsert' &&
            currentConversation.status === 'running' &&
            now - (currentConversation.lastOutputAt ?? 0) >= COLD_HEARTBEAT_INTERVAL_MS &&
            isVisibleGenerationOutput(event.message);
          const activeAt = event.type === 'message-upsert' ? event.message.timestamp : undefined;
          const advance =
            activeAt !== undefined && activeAt > (currentConversation.lastActiveAt ?? 0);
          const toolDeadline =
            event.type === 'tool-output' &&
            currentConversation.status === 'running' &&
            typeof event.deadlineAt === 'number' &&
            currentConversation.toolDeadlineAt?.[event.toolCallId] !== event.deadlineAt
              ? event.deadlineAt
              : undefined;
          const toolCallId = event.type === 'tool-output' ? event.toolCallId : undefined;
          const settledToolCallId =
            event.type === 'message-upsert' && event.message.role === 'toolResult'
              ? event.message.toolCallId
              : undefined;
          const hasSettledRuntime =
            settledToolCallId !== undefined &&
            ((currentConversation.toolDeadlineAt !== undefined &&
              settledToolCallId in currentConversation.toolDeadlineAt) ||
              (currentConversation.toolEnded !== undefined &&
                settledToolCallId in currentConversation.toolEnded) ||
              (currentConversation.toolTodos !== undefined &&
                settledToolCallId in currentConversation.toolTodos) ||
              (currentConversation.toolFileChanges !== undefined &&
                settledToolCallId in currentConversation.toolFileChanges));
          const restartingTool =
            event.type === 'tool-output' &&
            currentConversation.status === 'running' &&
            event.ended === undefined &&
            event.startedAt !== undefined;
          const toolEndedStatus =
            event.type === 'tool-output' &&
            currentConversation.status === 'running' &&
            event.ended !== undefined &&
            currentConversation.toolEnded?.[event.toolCallId] !== event.ended
              ? event.ended
              : undefined;
          const toolTodosList =
            event.type === 'tool-output' &&
            currentConversation.status === 'running' &&
            event.ended !== undefined &&
            event.todos !== undefined
              ? event.todos
              : undefined;
          const toolFileChangesList =
            event.type === 'tool-output' &&
            currentConversation.status === 'running' &&
            event.ended !== undefined &&
            event.fileChanges !== undefined &&
            event.fileChanges.length > 0
              ? event.fileChanges
              : undefined;
          const clearToolEnded =
            restartingTool &&
            toolCallId !== undefined &&
            currentConversation.toolEnded !== undefined &&
            toolCallId in currentConversation.toolEnded;
          const clearToolTodos =
            event.type === 'tool-output' &&
            currentConversation.status === 'running' &&
            ((event.ended !== undefined && toolTodosList === undefined) || restartingTool) &&
            toolCallId !== undefined &&
            currentConversation.toolTodos !== undefined &&
            toolCallId in currentConversation.toolTodos;
          const clearToolFileChanges =
            event.type === 'tool-output' &&
            currentConversation.status === 'running' &&
            ((event.ended !== undefined && toolFileChangesList === undefined) || restartingTool) &&
            toolCallId !== undefined &&
            currentConversation.toolFileChanges !== undefined &&
            toolCallId in currentConversation.toolFileChanges;
          const toolHeartbeat =
            event.type === 'tool-output' &&
            currentConversation.status === 'running' &&
            (Boolean(event.ended) || event.output.trim() !== '') &&
            now - (currentConversation.lastOutputAt ?? 0) >= COLD_HEARTBEAT_INTERVAL_MS;
          const clearAttempted =
            event.type === 'message-upsert' && canRetryHistoryLoad(currentConversation);
          if (
            heartbeat ||
            advance ||
            toolHeartbeat ||
            toolDeadline !== undefined ||
            toolEndedStatus !== undefined ||
            toolTodosList !== undefined ||
            toolFileChangesList !== undefined ||
            clearToolEnded ||
            clearToolTodos ||
            clearToolFileChanges ||
            hasSettledRuntime ||
            clearAttempted
          ) {
            set((state) => {
              const latest = state.conversations[id];
              const settledDeadline =
                settledToolCallId !== undefined
                  ? omitKey(latest?.toolDeadlineAt, settledToolCallId)
                  : undefined;
              const settledEnded =
                settledToolCallId !== undefined
                  ? omitKey(latest?.toolEnded, settledToolCallId)
                  : undefined;
              const settledTodos =
                settledToolCallId !== undefined
                  ? omitKey(latest?.toolTodos, settledToolCallId)
                  : undefined;
              const settledFileChanges =
                settledToolCallId !== undefined
                  ? omitKey(latest?.toolFileChanges, settledToolCallId)
                  : undefined;
              const clearedEnded =
                clearToolEnded && toolCallId !== undefined
                  ? omitKey(latest?.toolEnded, toolCallId)
                  : undefined;
              const clearedTodos =
                clearToolTodos && toolCallId !== undefined
                  ? omitKey(latest?.toolTodos, toolCallId)
                  : undefined;
              const clearedFileChanges =
                clearToolFileChanges && toolCallId !== undefined
                  ? omitKey(latest?.toolFileChanges, toolCallId)
                  : undefined;
              return patch(state, id, {
                ...(heartbeat || toolHeartbeat ? { lastOutputAt: now } : {}),
                ...(advance ? { lastActiveAt: activeAt } : {}),
                ...(clearAttempted ? { historyLoadAttempted: undefined } : {}),
                ...(toolDeadline !== undefined && toolCallId !== undefined
                  ? {
                      toolDeadlineAt: {
                        ...(latest?.toolDeadlineAt ?? {}),
                        [toolCallId]: toolDeadline,
                      },
                    }
                  : settledDeadline
                    ? { toolDeadlineAt: settledDeadline }
                    : {}),
                ...(toolEndedStatus !== undefined && toolCallId !== undefined
                  ? {
                      toolEnded: {
                        ...(latest?.toolEnded ?? {}),
                        [toolCallId]: toolEndedStatus,
                      },
                    }
                  : (settledEnded ?? clearedEnded)
                    ? { toolEnded: settledEnded ?? clearedEnded }
                    : {}),
                ...(toolTodosList !== undefined && toolCallId !== undefined
                  ? {
                      toolTodos: {
                        ...(latest?.toolTodos ?? {}),
                        [toolCallId]: toolTodosList,
                      },
                    }
                  : (settledTodos ?? clearedTodos)
                    ? { toolTodos: settledTodos ?? clearedTodos }
                    : {}),
                ...(toolFileChangesList !== undefined && toolCallId !== undefined
                  ? {
                      toolFileChanges: {
                        ...(latest?.toolFileChanges ?? {}),
                        [toolCallId]: toolFileChangesList,
                      },
                    }
                  : (settledFileChanges ?? clearedFileChanges)
                    ? { toolFileChanges: settledFileChanges ?? clearedFileChanges }
                    : {}),
              });
            });
          }
          // persist 在 set 返回原 state 时也会写，必须在调用 set 之前跳过。
          return;
        }

        // 换代：本地挪进旧代的只是已加载的那一截（可能缺开头、游标还是旧的），set 落地后按权威记录重取
        if (event.type === 'session-rotated') {
          queueMicrotask(() => void ensurePriorGenerations(id, true));
        }
        set((state) => {
          const conversation = state.conversations[id];
          if (!conversation) return state;
          // 冷缓存清空后用户先发了一句（乐观回显占位），worker 推来的 upsert 带原 index 对不上
          // 本地权威区：reducer 会丢正文只推 seq，若不补要 snapshot，历史与正在跑的工具卡永远不出现。
          if (
            (event.type === 'message-upsert' &&
              conversation.started &&
              upsertOutOfRange(
                conversation.messages,
                event.index,
                conversation.historyBaseIndex
              )) ||
            joinsMidStream(conversation, event)
          ) {
            resyncSnapshot(id);
          }
          if (
            event.type === 'messages-truncated' &&
            rewindTruncatedNeedsSnapshotResync(
              conversation.historyBaseIndex,
              event.length,
              conversation.rewinding
            )
          ) {
            resyncSnapshot(id);
          }
          const next = applyAgentEvent(conversation, id, event);
          // dev：首个 worker 事件即 spawn 完成信号，即使投影未变也要清 spawning（resume loading 依赖它）
          if (next === conversation && !conversation.spawning) return state;
          // 桌面建的会话在 spawn 时就有标题；空标题只会出现在手机建的会话上，
          // 用它的首条用户消息补一个，否则侧边栏永远显示「新对话」
          const title = conversation.title || extractedTitle || firstUserText(next) || '';
          if (!conversation.title && title) {
            const raw = rawUserText || firstUserRawText(next);
            if (raw && isLeaderRenderer()) {
              trySummarizeTitle(id, raw, title, {
                providerId: conversation.lastProviderId,
                modelId: conversation.lastModelId,
              });
            }
          }
          return patch(state, id, {
            ...next,
            unread: nextUnread({
              prevStatus: conversation.status,
              nextStatus: (next as Conversation).status,
              prevUnread: conversation.unread,
              viewed: state.activeId === id,
              secretaryOwned: isSecretaryOwned(conversation),
              silent: event.type === 'status' && event.silent === true,
            }),
            title,
            spawning: false,
            // worker 已回话：超时降级作废，由真实状态接管
            syncStalled: undefined,
            ...(hasAuthoritativeMessages(next.messages, next.priorGenerations)
              ? { historyLoadFailed: undefined }
              : {}),
            // 撤回成功的插话：reducer 已移除回显，原文与附件退回输入框
            ...(event.type === 'delivery-rejected'
              ? withdrawnDraftPatch(
                  conversation,
                  conversation.messages.find(
                    (message) =>
                      message.withdrawRequested &&
                      message.deliveryId === event.deliveryId &&
                      !next.messages.includes(message)
                  )
                )
              : {}),
            ...(event.type === 'thinking-resolved' ? { resolvedThinkingLevel: event.level } : {}),
            ...(event.type === 'parent-ready'
              ? {
                  started: true,
                  sessionFile: event.sessionFile,
                  lastModelId: event.model.modelId,
                  ...(canRetryHistoryLoad(conversation) &&
                  event.sessionFile !== conversation.sessionFile
                    ? { historyLoadAttempted: undefined }
                    : {}),
                }
              : {}),
            ...(event.type === 'session-rotated'
              ? {
                  sessionFile: event.sessionFile,
                  compaction: undefined,
                  compactionNoticeAt: undefined,
                  occupancy: undefined,
                  ...(canRetryHistoryLoad(conversation) &&
                  event.sessionFile !== conversation.sessionFile
                    ? { historyLoadAttempted: undefined }
                    : {}),
                }
              : {}),
            ...(event.type === 'session-custom-entry' &&
            event.entry.kind === 'side-question-boundary'
              ? { btwBoundaryIndex: event.entry.inheritedMessageCount }
              : {}),
            ...(event.type === 'child-ready'
              ? {
                  started: true,
                  sessionFile: event.sessionFile,
                }
              : {}),
            ...(event.type === 'parent-ended' || event.type === 'child-ended'
              ? { started: false }
              : {}),
            // worker 释放冷会话：冷缓存期间 upsert 已被丢，本地正文可能掉队，而回收定时器只在切会话时
            // 武装、夜里不再切就永远不清。这里直接清掉，切回时走 jsonl 尾窗；热正文可信，保留
            ...(event.type === 'parent-ended' &&
            !isMessageCacheHot(
              id,
              viewedFromState(state),
              lastViewedAt,
              Date.now(),
              MESSAGE_CACHE_TTL_MS,
              hotSessionIds(state.conversations),
              undefined,
              new Set(Object.keys(state.conversations))
            ) &&
            (next.messages.length > 0 ||
              next.customEntries.length > 0 ||
              Boolean(next.priorGenerations))
              ? {
                  messages: [],
                  customEntries: [],
                  priorGenerations: undefined,
                  lastActiveAt: bodyLastActiveAt(next.messages, conversation.lastActiveAt),
                  historyBaseIndex: undefined,
                  historyLoading: undefined,
                  historyLoadAttempted: undefined,
                }
              : {}),
            // spawn IPC ack 时已乐观置 started:true；拒绝到达不清回 false 的话，
            // 重发会绕过 spawn 分支直接 prompt 到 worker 里不存在的会话，重试无声失败。
            ...(event.type === 'parent-rejected' || event.type === 'child-rejected'
              ? { started: false }
              : {}),
            // 会话真正跑起来：waiting(upstream) 立即收敛回 active 并清掉 retry。
            // 若等到轮次结束才清，运行中的几分钟里目标条会一直显示「等待上游恢复+倒计时+立即重试」。
            // 探测轮再失败时 turn-failed 重新走 report，闸门侧 waiter 仍在（probing），
            // since/attempt 由 existing waiter 沿用，提前清掉渲染侧的 retry 不丢退避进度。
            ...(event.type === 'status' &&
            event.status === 'running' &&
            isUpstreamWaitingGoal(conversation.goal)
              ? {
                  goal: {
                    ...conversation.goal!,
                    status: 'active' as const,
                    note: undefined,
                    retry: undefined,
                  },
                }
              : {}),
            ...(event.type === 'status' &&
            event.status === 'running' &&
            isUpstreamWaitingSession(conversation)
              ? { upstreamRetry: undefined }
              : {}),
            // 会话被释放时 Main 已撤掉等待：不留一个永远不会到点的重试时刻
            ...(event.type === 'parent-ended' && isUpstreamWaitingSession(conversation)
              ? { upstreamRetry: undefined }
              : {}),
            // 会话已结束/被拒，或回退命令本身抛错（worker 只发 status failed）：rewind-done 不会再来
            ...(event.type === 'parent-ended' ||
            event.type === 'child-ended' ||
            event.type === 'parent-rejected' ||
            event.type === 'child-rejected' ||
            (event.type === 'status' && event.status === 'failed' && conversation.rewinding)
              ? releaseRewindLock(conversation)
              : {}),
          });
        });
        if (event.type === 'child-ready') {
          const state = get();
          const child = state.conversations[id];
          if (
            child &&
            (viewedFromState(state) === id || peekedIds.has(id)) &&
            needsHistoryHydration(child)
          ) {
            void loadChildHistory(id);
          }
        }
        if (event.type === 'status' && event.status === 'running') {
          missedLeaderFlushIds.delete(id);
          interruptedIds.delete(id);
        }
        if (event.type === 'parent-rejected' && event.reason.startsWith(STALE_SESSION_ERROR)) {
          void recoverStaleSession(id, event.reason, event.identity.generation);
        }
        if (event.type === 'turn-completed' || event.type === 'turn-failed') {
          if (event.type === 'turn-completed' && event.awaitingReminder) awaitingReminder.add(id);
          else awaitingReminder.delete(id);
          // 用户中断的轮次不自动续跑：清掉一次性标记后直接收口。
          // 中断标记只在发起窗口本地，别的窗口（如 PWA 完整模式）发起的中断靠 worker 的 aborted 认出
          const aborted = event.aborted === true;
          if (get().conversations[id]?.abortRequested || aborted) {
            missedLeaderFlushIds.delete(id);
            interruptedIds.add(id);
            if (get().conversations[id]?.abortRequested) {
              set((state) => patch(state, id, { abortRequested: false }));
            }
            return;
          }
          interruptedIds.delete(id);
          if (event.type === 'turn-failed') {
            if (!isLeaderRenderer() || event.interrupted) return;
            const current = get().conversations[id];
            if (!current || current.driver === 'main') return;
            const report = window.electronAPI.agent.reportUpstreamFailure;
            if (!report) return;
            const goal = current.goal;
            const goalEligible = goal?.status === 'active' || isUpstreamWaitingGoal(goal);
            if (goalEligible && goal) {
              void report({
                sessionId: id,
                error: event.error,
                ...((event.provider ?? current.lastProviderId)
                  ? { provider: event.provider ?? current.lastProviderId }
                  : {}),
                ...(event.retryExhausted ? { retryExhausted: true } : {}),
                ...(goal.retry
                  ? { since: goal.retry.since, previousAttempt: goal.retry.attempt }
                  : {}),
              })
                .then((decision) => {
                  set((state) => {
                    const latest = state.conversations[id];
                    if (!latest || latest.abortRequested || !latest.goal) return state;
                    if (latest.goal.status !== 'active' && !isUpstreamWaitingGoal(latest.goal)) {
                      return state;
                    }
                    if (decision.action === 'wait') {
                      return patch(state, id, {
                        status: 'idle',
                        error: undefined,
                        goal: {
                          ...latest.goal,
                          status: 'waiting',
                          note: undefined,
                          retry: decision.retry,
                        },
                      });
                    }
                    const note =
                      decision.action === 'exhausted'
                        ? decision.note
                        : decision.hint
                          ? `${event.error}\n${decision.hint}`
                          : event.error;
                    return patch(state, id, {
                      goal: {
                        ...latest.goal,
                        status: 'paused',
                        note,
                        retry: undefined,
                      },
                    });
                  });
                })
                .catch(() => {});
              return;
            }
            // 普通根会话（无活动 goal）：配额耗尽或限流时自动进入配额等待与恢复
            const regularEligible =
              !current.parentId &&
              !current.btwParentId &&
              (isUpstreamWaitingSession(current) ||
                isRegularSessionQuotaWaitable({
                  error: event.error,
                  retryExhausted: event.retryExhausted,
                }));
            if (!regularEligible) return;
            const existingRetry = current.upstreamRetry;
            void report({
              sessionId: id,
              error: event.error,
              ...((event.provider ?? current.lastProviderId)
                ? { provider: event.provider ?? current.lastProviderId }
                : {}),
              ...(event.retryExhausted ? { retryExhausted: true } : {}),
              ...(existingRetry
                ? { since: existingRetry.since, previousAttempt: existingRetry.attempt }
                : {}),
            })
              .then((decision) => {
                set((state) => {
                  const latest = state.conversations[id];
                  if (!latest || latest.abortRequested || latest.status === 'running') return state;
                  if (decision.action === 'wait') {
                    return patch(state, id, {
                      status: 'idle',
                      error: undefined,
                      upstreamRetry: decision.retry,
                    });
                  }
                  const nextError =
                    decision.action === 'exhausted'
                      ? decision.note
                      : decision.hint
                        ? `${event.error}\n${decision.hint}`
                        : event.error;
                  return patch(state, id, {
                    upstreamRetry: undefined,
                    error: nextError,
                  });
                });
              })
              .catch(() => {});
            return;
          }
          // 探测/恢复成功：把 waiting(upstream) 还原为 active 并清掉 retry
          const currentConversation = get().conversations[id];
          const currentGoal = currentConversation?.goal;
          if (isUpstreamWaitingGoal(currentGoal) || isUpstreamWaitingSession(currentConversation)) {
            set((state) => {
              const latest = state.conversations[id];
              if (!latest) return state;
              return patch(state, id, {
                ...(isUpstreamWaitingGoal(latest.goal)
                  ? {
                      goal: {
                        ...latest.goal,
                        status: 'active',
                        note: undefined,
                        retry: undefined,
                      },
                    }
                  : {}),
                ...(isUpstreamWaitingSession(latest) ? { upstreamRetry: undefined } : {}),
              });
            });
          }
          // 留下本轮摘要供侧栏红叹号的手动重试用；在发起滚动总结之前写，重试拿到的是最新一轮
          if (event.digest) {
            const digest = event.digest;
            set((state) =>
              state.conversations[id] ? patch(state, id, { lastTurnDigest: digest }) : state
            );
          }
          if (!isLeaderRenderer()) {
            missedLeaderFlushIds.add(id);
            return;
          }
          tryRollingSummarizeTitle(id, event.digest);
          flushQueue(id);
          continueGoal(id);
        }
      });

      /**
       * worker 已不持有会话（闲置回收 / worker 重启）而 renderer 仍以为 started 时，prompt/steer
       * 被拒。自动 resume 并按原序重投被拒消息，不让用户手动点「重新恢复」再重发。
       * 同一会话窗口期内只自愈一次，异常时退回原有的 failed + 手动恢复。
       */
      async function recoverStaleSession(
        id: string,
        reason: string,
        generation: string
      ): Promise<void> {
        const conversation = get().conversations[id];
        if (!conversation) return;
        const now = Date.now();
        if (
          !isLeaderRenderer() ||
          conversation.started ||
          conversation.parentId ||
          conversation.btwParentId ||
          !conversation.sessionFile ||
          conversation.spawnRejection?.generation === generation ||
          now - (staleRecoveredAt.get(id) ?? -Infinity) < STALE_RECOVERY_WINDOW_MS
        ) {
          // 不自愈时这些回显确已被拒：标为「未发送」（可撤回），不停在「送达待确认」
          set((state) => {
            const current = state.conversations[id];
            if (!current?.messages.some(isUndeliveredEcho)) return state;
            return patch(state, id, {
              messages: current.messages.map((message) =>
                isUndeliveredEcho(message) ? { ...message, deliveryRejected: true } : message
              ),
            });
          });
          return;
        }
        staleRecoveredAt.set(id, now);
        set((state) => {
          const current = state.conversations[id];
          if (!current) return state;
          const undelivered = current.messages.filter(isUndeliveredEcho);
          return patch(state, id, {
            status: 'idle',
            error: undefined,
            messages: current.messages.filter((message) => !undelivered.includes(message)),
            queuedMessages: [
              ...undelivered.map(toQueuedMessage),
              ...(current.queuedMessages ?? []),
            ],
          });
        });
        await get().resumeConversation(id);
        const resumed = get().conversations[id];
        if (!resumed) return;
        if (resumed.started) {
          flushQueue(id);
          return;
        }
        if (resumed.status !== 'failed') {
          set((state) => patch(state, id, { status: 'failed', error: reason }));
        }
      }

      /**
       * prompt/steer 统一投递：静默失败就是「发了没反应只能重启」。失败时收回乐观回显、
       * 文本退回输入框、显式报错，并清 started 让下次发送重新 spawn（worker 退出 /
       * generation 过期都靠这条路自愈）。返回错误文案，成功为 null。
       */
      async function deliver(
        id: string,
        text: string,
        images: AttachedImage[] | undefined,
        mode: 'prompt' | 'steer',
        /** 投递失败时按 deliveryId 收回的乐观回显，及内容退回何处 */
        rollback: {
          deliveryId: string;
          restore:
            | { kind: 'draft'; text: string; workspaceNote?: string }
            | { kind: 'queue'; item: QueuedMessage }
            | { kind: 'goal' }
            | { kind: 'upstream' };
          redirectApprovals?: true;
        }
      ): Promise<string | null> {
        const { restore } = rollback;
        // 出自排队消息的投递带上它的 id，Main 据此拒收别的驱动方已投过的同一条
        const queued = restore.kind === 'queue' ? ([restore.item.id] as const) : ([] as const);
        const result = await (mode === 'steer'
          ? rollback.redirectApprovals
            ? window.electronAPI.agent.steer(
                id,
                text,
                images,
                rollback.deliveryId,
                undefined,
                rollback.redirectApprovals
              )
            : window.electronAPI.agent.steer(id, text, images, rollback.deliveryId, ...queued)
          : window.electronAPI.agent.prompt(id, text, images, rollback.deliveryId, ...queued)
        ).catch(rejectedAction);
        if (result.ok) return null;
        if (result.error === DUPLICATE_QUEUED_DELIVERY) {
          // 上一个驱动方已投过这条（交接时本地队列副本没跟上）：收回回显，不退回队列，接着泵下一条
          set((state) => {
            const current = state.conversations[id];
            if (!current) return state;
            return patch(state, id, {
              messages: current.messages.filter(
                (message) => message.deliveryId !== rollback.deliveryId
              ),
            });
          });
          if (mode === 'prompt' && isLeaderRenderer()) flushQueue(id);
          return null;
        }
        const error = result.error ?? 'send failed';
        set((state) => {
          const current = state.conversations[id];
          if (!current) return state;
          return patch(state, id, {
            messages: current.messages.filter(
              (message) => message.deliveryId !== rollback.deliveryId
            ),
            // 纯文本退回输入框；带图片的连同附件回队首，不丢附件
            ...(restore.kind === 'draft' && !images?.length ? { draftText: restore.text } : {}),
            ...(restore.kind === 'draft'
              ? restoredWorkspaceNote(current, restore.workspaceNote)
              : {}),
            ...(restore.kind === 'queue' || (restore.kind === 'draft' && images?.length)
              ? {
                  queuedMessages: [
                    restore.kind === 'queue'
                      ? restore.item
                      : { id: crypto.randomUUID(), text: restore.text, images },
                    ...(current.queuedMessages ?? []),
                  ],
                }
              : {}),
            // goal 内部指令不进输入框：暂停并标注原因，由用户重新 resume
            ...(restore.kind === 'goal' && current.goal
              ? { goal: { ...current.goal, status: 'paused' as const, note: error } }
              : {}),
            ...(restore.kind === 'upstream' ? { upstreamRetry: undefined } : {}),
            started: false,
            status: 'failed',
            error,
          });
        });
        return error;
      }

      function optimisticUserMessage(
        text: string,
        images: AttachedImage[] | undefined,
        deliveryId: string
      ): TimelineMessage {
        return {
          role: 'user',
          content: [
            ...(text ? [{ type: 'text' as const, text }] : []),
            ...(images ?? []).map((image) => ({ type: 'image' as const, ...image })),
          ],
          timestamp: Date.now(),
          optimistic: true,
          deliveryId,
        };
      }

      /** 派出会话的目标与队列归 Main:本窗口只发指令,不写状态也不投递 */
      function mainGoalAction(
        conversationId: string,
        action: 'set' | 'pause' | 'resume' | 'clear',
        text?: string
      ): void {
        void window.electronAPI.secretary
          .goalAction({ conversationId, action, ...(text ? { text } : {}) })
          .catch(() => undefined);
      }

      /** goal 续跑:轮次收束且空闲、无排队消息/挂起项时,自动注入一条继续指令(带安全限制) */
      function continueGoal(id: string): void {
        const conversation = get().conversations[id];
        const goal = conversation?.goal;
        if (conversation?.driver === 'main') return;
        if (presetRestartPending.has(id)) return;
        if (
          !conversation?.started ||
          conversation.workspaceMigrating ||
          conversation.status === 'running'
        )
          return;
        if (goal?.status !== 'active') return;
        if (awaitingReminder.has(id)) return;
        if ((conversation.queuedMessages ?? []).length > 0) return;
        // 规划与待审期间不自动推进：计划需要用户审批
        const phase = planPhase(conversation.planState);
        if (phase === 'planning' || phase === 'awaiting_review') return;
        if (
          (conversation.pendingApprovals ?? []).length > 0 ||
          (conversation.pendingAsks ?? []).length > 0
        ) {
          return;
        }
        // 无进展守卫:最终 assistant 文本归一化比对,连续 3 次相同/为空即暂停。
        // 正文被冷缓存清空时回退到 worker 切出的本轮 digest，否则空正文会被当成无进展
        const lastAssistant = [...conversation.messages]
          .reverse()
          .find((message) => message.role === 'assistant');
        const raw = lastAssistant
          ? lastAssistant.content.map((part) => (part.type === 'text' ? part.text : '')).join('')
          : (conversation.lastTurnDigest?.assistantText ?? '');
        const output = raw.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
        const noProgress = output === '' || output === goal.lastOutput;
        const noProgressRuns = noProgress ? goal.noProgressRuns + 1 : 0;
        if (noProgressRuns >= 3) {
          set((state) =>
            patch(state, id, {
              goal: {
                ...goal,
                status: 'paused',
                note: 'no progress in 3 consecutive runs',
                noProgressRuns,
              },
            })
          );
          return;
        }
        // 自动轮数上限:防无界烧钱
        if (goal.autoTurns >= 25) {
          set((state) =>
            patch(state, id, {
              goal: { ...goal, status: 'paused', note: 'automatic-turn limit (25) reached' },
            })
          );
          return;
        }
        set((state) =>
          patch(state, id, {
            goal: {
              ...goal,
              autoTurns: goal.autoTurns + 1,
              noProgressRuns,
              lastOutput: output,
            },
          })
        );
        const text =
          `<goal-continuation>\nSession goal: ${goal.text}\n` +
          'Continue working toward it. If it is genuinely done, call goal_complete with evidence; ' +
          'if you cannot proceed without the user, call goal_blocked; if waiting on something ' +
          'external, call goal_wait. Otherwise take the next concrete step now.\n</goal-continuation>';
        const deliveryId = crypto.randomUUID();
        set((state) =>
          patch(state, id, {
            messages: [
              ...state.conversations[id].messages,
              optimisticUserMessage(text, undefined, deliveryId),
            ],
          })
        );
        void deliver(id, text, undefined, 'prompt', { deliveryId, restore: { kind: 'goal' } });
      }
      function reapplyPreset(id: string): Promise<string | null> {
        if (!presetRestartPending.has(id)) return Promise.resolve(null);
        const presetId = get().conversations[id]?.presetId;
        return get()
          .restartConversation(id)
          .then((error) => {
            const current = get().conversations[id];
            if (!error && (!current || current.presetId === presetId)) {
              presetRestartPending.delete(id);
            }
            return error;
          });
      }
      /** 逐条投递排队消息:每次轮次收束只发队首一条(每条获得完整一轮),下轮结束再发下一条 */
      function flushQueue(id: string): boolean {
        const conversation = get().conversations[id];
        if (conversation?.driver === 'main') return false;
        if (
          !conversation?.started ||
          conversation.workspaceMigrating ||
          conversation.status !== 'idle'
        )
          return false;
        // 压缩排队/进行中先等压完：上下文还没换形就发下一条会打在旧占用上
        if (conversation.compaction) return false;
        if (
          (conversation.pendingApprovals ?? []).length > 0 ||
          (conversation.pendingAsks ?? []).length > 0
        ) {
          return false;
        }
        if (presetRestartPending.has(id)) {
          void reapplyPreset(id).then((error) => {
            if (error) return;
            if (!flushQueue(id)) continueGoal(id);
          });
          return true;
        }
        const queued = conversation.queuedMessages ?? [];
        const next = queued.find((item) => !item.held);
        if (!next) return false;
        missedLeaderFlushIds.delete(id);
        const deliveryId = crypto.randomUUID();
        set((state) =>
          patch(state, id, {
            queuedMessages: (state.conversations[id]?.queuedMessages ?? []).filter(
              (item) => item.id !== next.id
            ),
            messages: [
              ...state.conversations[id].messages,
              optimisticUserMessage(next.text, next.images, deliveryId),
            ],
          })
        );
        void deliver(id, next.text, next.images, 'prompt', {
          deliveryId,
          restore: { kind: 'queue', item: next },
        });
        return true;
      }

      return {
        conversations: {},
        order: [],
        activeId: null,
        worktreeStatuses: {},
        workspaceRevisionByConversation: {},
        upstreamHealth: [],

        async switchWorkspaceBranch(id, branch, create = false) {
          const conversation = get().conversations[id];
          const project = useSettingsStore
            .getState()
            .projects.find((item) => item.id === conversation?.projectId);
          if (
            !conversation ||
            conversation.parentId ||
            conversation.historyOnly ||
            conversation.archived ||
            !project ||
            project.kind === 'ssh' ||
            project.kind === 'scratch'
          ) {
            return {
              ok: false,
              code: 'unavailable',
              error: 'Local root workspace is unavailable.',
            };
          }
          const cwd = conversation.worktree?.path ?? project.path;
          const roots = new Set(
            Object.values(get().conversations)
              .filter(
                (current) =>
                  !current.parentId &&
                  current.projectId === conversation.projectId &&
                  (current.worktree?.path ?? project.path) === cwd
              )
              .map((current) => current.id)
          );
          const targets = Object.values(get().conversations).filter(
            (current) =>
              roots.has(current.id) || Boolean(current.parentId && roots.has(current.parentId))
          );
          if (targets.some((current) => current.workspaceMigrating))
            return { ok: false, code: 'busy', error: 'Workspace operation in progress.' };
          if (
            targets.some(
              (current) => current.status === 'running' || current.spawning || current.compaction
            )
          )
            return {
              ok: false,
              code: 'running',
              error: 'A session using this workspace is running.',
            };
          set((state) => ({
            conversations: Object.fromEntries(
              Object.entries(state.conversations).map(([key, current]) => [
                key,
                targets.some((target) => target.id === key)
                  ? { ...current, workspaceMigrating: true }
                  : current,
              ])
            ),
          }));
          branchSwitchesInFlight.add(id);
          let remainsBlocked = false;
          try {
            const result = await window.electronAPI.worktree.switchBranch({
              conversationId: id,
              branch,
              create,
            });
            const projection = result.ok ? result.value : result.changed;
            remainsBlocked =
              !result.ok &&
              (result.workspaceBlocked === true || projection?.blockedReason === 'busy');
            if (!projection) return result;
            const affected = new Set(projection.affectedConversationIds);
            const records = new Map(
              projection.worktrees.map((record) => [record.conversationId, record])
            );
            set((state) => {
              const conversations = { ...state.conversations };
              const workspaceRevisionByConversation = { ...state.workspaceRevisionByConversation };
              for (const [key, current] of Object.entries(conversations)) {
                if (!affected.has(key) && !(current.parentId && affected.has(current.parentId)))
                  continue;
                const nextBranch = projection.currentBranch ?? branch;
                const consumed =
                  consumedBranchContexts.get(`${projection.requestId}:${key}`) ===
                    current.generation && current.generation !== undefined;
                conversations[key] = {
                  ...current,
                  ...(remainsBlocked ? { workspaceMigrating: true } : {}),
                  pendingWorkspaceBranch: consumed
                    ? undefined
                    : { requestId: projection.requestId, branch: nextBranch },
                  ...(records.has(key) ? { worktree: records.get(key) } : {}),
                  pendingWorkspaceNote:
                    [
                      withoutBranchNote(
                        current.pendingWorkspaceNote,
                        current.pendingWorkspaceBranch?.branch
                      ),
                      consumed ? undefined : workspaceBranchChangedNote(nextBranch),
                    ]
                      .filter(Boolean)
                      .join('\n\n') || undefined,
                };
                workspaceRevisionByConversation[key] =
                  (workspaceRevisionByConversation[key] ?? 0) + 1;
              }
              return { conversations, workspaceRevisionByConversation };
            });
            void get()
              .refreshWorktreeStatuses({ force: true })
              .catch(() => {});
            return result;
          } catch (error) {
            return {
              ok: false,
              code: 'git-error',
              error: error instanceof Error ? error.message : String(error),
            };
          } finally {
            branchSwitchesInFlight.delete(id);
            if (!branchSwitchesInFlight.size) consumedBranchContexts.clear();
            set((state) => ({
              conversations: Object.fromEntries(
                Object.entries(state.conversations).map(([key, current]) => [
                  key,
                  !remainsBlocked && targets.some((target) => target.id === key)
                    ? { ...current, workspaceMigrating: undefined }
                    : current,
                ])
              ),
            }));
          }
        },

        async attachConversationToWorktree(id, sourceConversationId) {
          const conversation = get().conversations[id];
          const source = get().conversations[sourceConversationId];
          if (
            !conversation ||
            conversation.started ||
            conversation.spawning ||
            conversation.workspaceMigrating ||
            conversation.sessionFile ||
            conversation.parentId ||
            conversation.historyOnly ||
            conversation.archived ||
            conversation.worktree ||
            conversation.forkedFromConversationId ||
            conversation.messages.length > 0
          ) {
            return 'only fresh local root conversations can attach a worktree';
          }
          if (
            !source?.worktree ||
            source.parentId ||
            source.historyOnly ||
            source.worktreeMissing ||
            source.workspaceMigrating ||
            source.projectId !== conversation.projectId ||
            get().worktreeStatuses[sourceConversationId]?.exists === false
          ) {
            return 'source worktree is unavailable';
          }
          set((state) => patch(state, id, { workspaceMigrating: true }));
          try {
            const bound = await window.electronAPI.worktree.bind(id, sourceConversationId);
            if (!bound.ok) return bound.error;
            if (!get().conversations[id]) {
              await window.electronAPI.worktree.remove(id);
              return 'conversation was removed';
            }
            set((state) => patch(state, id, { worktree: bound.value, worktreeMissing: undefined }));
            return null;
          } catch (error) {
            return error instanceof Error ? error.message : String(error);
          } finally {
            if (get().conversations[id]) {
              set((state) => patch(state, id, { workspaceMigrating: undefined }));
            }
          }
        },

        async renameWorktree(id, name) {
          if (!get().conversations[id]?.worktree) return 'conversation has no worktree';
          try {
            const renamed = await window.electronAPI.worktree.rename(id, name);
            if (!renamed.ok) return renamed.error;
            set((state) => {
              const conversations = { ...state.conversations };
              for (const worktree of renamed.value) {
                const current = conversations[worktree.conversationId];
                if (current?.worktree?.path === worktree.path) {
                  conversations[current.id] = { ...current, worktree };
                }
              }
              return { conversations };
            });
            return null;
          } catch (error) {
            return error instanceof Error ? error.message : String(error);
          }
        },

        async moveConversationToWorktree(id, options) {
          const conversation = get().conversations[id];
          if (!conversation) return 'conversation not found';
          if (conversation.worktree) return 'conversation is already isolated';
          if (conversation.parentId) return 'coworker sessions cannot be isolated';
          // 迁移门必须在任何 await 之前立起来：未 started 的会话随时可能被
          // ChatView 自动 resume 用旧 cwd 复活（CDP 实测连续踩到多种时序）。
          set((state) => patch(state, id, { workspaceMigrating: true }));
          // fresh = 还没开聊的会话（composer 选择器入口）：没有需要「干净切换」的会话内容，
          // 不查主树干净（worktree 从 HEAD 建，主树脏不脏无关），也不注迁移提醒（无旧路径可失效）
          const fresh =
            !conversation.started &&
            !conversation.sessionFile &&
            conversation.messages.length === 0;
          try {
            // 主树脏不是硬错：worktree 从 HEAD 切，脏改动留在主树不会丢；
            // 仅当这些改动属于本会话时才可能「落下」，无法可靠推断，交给用户二次确认
            if (!fresh && !options?.allowDirtyMainTree) {
              const clean = await window.electronAPI.worktree.repoClean(conversation.projectId);
              if (!clean.ok) return clean.error;
              if (!clean.value) return DIRTY_MAIN_TREE;
            }
            // 运行中/已挂载的 worker 会话：cwd 在 spawn 时就固定了，必须释放后携新 cwd resume。
            // 重读 started：守卫立起前可能有 resume 溠进来把会话复活了
            if (get().conversations[id]?.started) {
              const released = await window.electronAPI.agent.release(id);
              if (!released.ok) return released.error ?? 'failed to release session';
            }
            const created = await window.electronAPI.worktree.create(id, conversation.projectId);
            if (!created.ok) return created.error;
            set((state) =>
              patch(state, id, {
                worktree: created.value,
                started: false,
                status: 'idle',
                ...(fresh
                  ? {}
                  : { pendingWorkspaceNote: workspaceMigratedNote(created.value.path) }),
              })
            );
            return null;
          } finally {
            set((state) => patch(state, id, { workspaceMigrating: undefined }));
          }
        },

        async cleanupWorktree(id) {
          const conversation = get().conversations[id];
          if (!conversation?.worktree) return 'conversation has no worktree';
          // 同 moveConversationToWorktree：迁移门挡住 release 后的自动 resume，
          // 否则会用即将被删的 worktree cwd 复活会话
          set((state) => patch(state, id, { workspaceMigrating: true }));
          try {
            // 重读 started：守卫立起前可能有自动 resume 溠进来把会话复活了
            if (get().conversations[id]?.started) {
              const released = await window.electronAPI.agent.release(id);
              if (!released.ok) return released.error ?? 'failed to release session';
            }
            const removed = await window.electronAPI.worktree.remove(id);
            if (!removed.ok) return removed.error;
            const projectPath = useSettingsStore
              .getState()
              .projects.find((project) => project.id === conversation.projectId)?.path;
            set((state) => ({
              conversations: patch(state, id, {
                worktree: undefined,
                worktreeMissing: undefined,
                started: false,
                spawning: false,
                status: 'idle',
                ...(projectPath
                  ? { pendingWorkspaceNote: workspaceFallbackNote(projectPath) }
                  : {}),
              }).conversations,
              worktreeStatuses: Object.fromEntries(
                Object.entries(state.worktreeStatuses).filter(([key]) => key !== id)
              ),
            }));
            return null;
          } finally {
            set((state) => patch(state, id, { workspaceMigrating: undefined }));
          }
        },

        async rebuildWorktree(id) {
          const conversation = get().conversations[id];
          if (!conversation?.worktree) return 'conversation has no worktree';
          const rebuilt = await window.electronAPI.worktree.rebuild(id);
          if (!rebuilt.ok) return rebuilt.error;
          set((state) => ({
            conversations: Object.fromEntries(
              Object.entries(state.conversations).map(([key, current]) => [
                key,
                current.worktree?.path === conversation.worktree!.path &&
                current.projectId === conversation.projectId
                  ? {
                      ...current,
                      worktree: { ...rebuilt.value, conversationId: key },
                      worktreeMissing: undefined,
                      pendingWorkspaceNote: current.sessionFile
                        ? workspaceMigratedNote(rebuilt.value.path)
                        : undefined,
                    }
                  : current,
              ])
            ),
          }));
          return null;
        },

        async fallbackToMainWorkspace(id) {
          const conversation = get().conversations[id];
          if (!conversation?.worktree) return;
          // 清掉 main 侧的登记与残留元数据（目录已丢，幂等）
          await window.electronAPI.worktree.remove(id);
          const projectPath = useSettingsStore
            .getState()
            .projects.find((project) => project.id === conversation.projectId)?.path;
          set((state) =>
            patch(state, id, {
              worktree: undefined,
              worktreeMissing: undefined,
              ...(projectPath ? { pendingWorkspaceNote: workspaceFallbackNote(projectPath) } : {}),
            })
          );
        },

        // 启动、侧栏挂载、回焦会同时触发：5s 内有状态时复用并合并尾随刷新；状态一次批量取（宿主限并发跑 git）
        refreshWorktreeStatuses: (() => {
          let lastWorktreeStatusAt = 0;
          let lastResultAllFixedOutsideApp = false;
          const run = coalesceRuns(async () => {
            const targets = get().conversations;
            const [records, statuses] = await Promise.all([
              window.electronAPI.worktree.list(),
              window.electronAPI.worktree.statuses(),
            ]);
            const results = Object.values(statuses);
            lastResultAllFixedOutsideApp =
              results.length > 0 &&
              results.every(({ code }) => code !== undefined && FIXED_OUTSIDE_APP.has(code));
            const entries = records
              .filter((record) => targets[record.conversationId])
              .map((record) => {
                const status = statuses[record.conversationId];
                // 宿主没查清（git 超时等）：按未知处理，保留上次已知状态与 worktreeMissing
                return { record, status: status?.error ? undefined : status };
              });
            set((state) => {
              const conversations = { ...state.conversations };
              const worktreeStatuses = { ...state.worktreeStatuses };
              for (const { record, status } of entries) {
                const conversation = conversations[record.conversationId];
                if (
                  !conversation ||
                  conversation !== targets[record.conversationId] ||
                  conversation.workspaceMigrating ||
                  conversation.projectId !== record.projectId
                )
                  continue;
                conversations[conversation.id] = {
                  ...conversation,
                  worktree: record,
                  worktreeMissing: status
                    ? !status.exists || undefined
                    : conversation.worktreeMissing,
                  ...(conversation.sessionFile && conversation.worktree?.path !== record.path
                    ? { pendingWorkspaceNote: workspaceMigratedNote(record.path) }
                    : {}),
                };
                if (status) worktreeStatuses[conversation.id] = status;
              }
              return { conversations, worktreeStatuses };
            });
            lastWorktreeStatusAt = Date.now();
          });
          return (options?: { force?: boolean; poll?: boolean }) => {
            if (options?.poll && lastResultAllFixedOutsideApp) return Promise.resolve();
            if (
              !options?.force &&
              Object.keys(get().worktreeStatuses).length > 0 &&
              Date.now() - lastWorktreeStatusAt < 5_000
            ) {
              return Promise.resolve();
            }
            return run();
          };
        })(),

        async newConversation(projectId, options) {
          const sourceId = options?.worktreeFromConversationId;
          if (sourceId !== undefined) {
            const source = get().conversations[sourceId];
            if (
              options?.forkedFrom ||
              !source?.worktree ||
              source.projectId !== projectId ||
              source.parentId ||
              source.historyOnly ||
              source.worktreeMissing ||
              source.workspaceMigrating ||
              get().worktreeStatuses[sourceId]?.exists === false
            )
              return null;
          }
          const projection = await window.electronAPI.sourceAuthority.read();
          const activeConversationIds = new Set(
            projection.conversations
              .filter(
                (conversation) =>
                  conversation.projectId === projectId &&
                  conversation.kind === 'root' &&
                  conversation.lifecycle !== 'ended'
              )
              .map((conversation) => conversation.conversationId)
          );
          const existing =
            options?.forkedFrom || sourceId !== undefined
              ? undefined
              : get().order.find((id) => {
                  const conversation = get().conversations[id];
                  return (
                    activeConversationIds.has(id) &&
                    conversation.projectId === projectId &&
                    !conversation.started &&
                    !conversation.spawning &&
                    !conversation.workspaceMigrating &&
                    !conversation.worktree &&
                    !conversation.parentId &&
                    !conversation.historyOnly &&
                    conversation.archived !== true &&
                    (conversation.memoryHidden === true) === (options?.memoryHidden === true) &&
                    !conversation.sessionFile &&
                    conversation.messages.length === 0 &&
                    !conversation.title
                  );
                });
          if (existing) {
            const epoch = ++conversationSelectionEpoch;
            if (!(await activateConversationAuthority(existing, epoch))) return null;
            set((state) => ({
              activeId: existing,
              conversations: patch(state, existing, { unread: false }).conversations,
            }));
            registerConversationRow(existing);
            return existing;
          }
          const project = projection.projects.find(
            (candidate) => candidate.projectId === projectId && candidate.state === 'active'
          );
          if (!project) return null;
          const created = await window.electronAPI.sourceAuthority.createConversation({
            requestId: crypto.randomUUID(),
            projectId,
            projectVersion: project.version,
            ...(options?.forkedFrom ? { forkedFrom: options.forkedFrom } : {}),
            ...(options?.memoryHidden ? { memoryHidden: true } : {}),
          });
          if (!created.accepted) return null;
          const id = created.value.conversationId;
          let worktree: SessionWorktree | undefined;
          if (sourceId !== undefined) {
            try {
              const bound = await window.electronAPI.worktree.bind(id, sourceId);
              if (!bound.ok) throw new Error(bound.error);
              worktree = bound.value;
            } catch {
              await purgeConversationAuthority(window.electronAPI.sourceAuthority, id, () =>
                crypto.randomUUID()
              );
              return null;
            }
          }
          // 新会话应用默认预设；'default'（内置全局）或预设已删除时不写，spawn 时自然回落全局
          const settings = useSettingsStore.getState();
          const {
            defaultPresetId,
            presets,
            defaultReasoningEnabled,
            defaultThinkingLevel,
            approvalReviewer,
            lastApprovalMode,
            projects,
            projectGroups,
          } = settings;
          const scopedReasoning = resolveChatReasoning({
            ...scopedDefaultModels(
              projects.find((entry) => entry.id === projectId),
              projectGroups
            ),
            defaultReasoningEnabled,
            defaultThinkingLevel,
          });
          const wantedPresetId = options?.presetId ?? defaultPresetId;
          const defaultPreset =
            wantedPresetId !== 'default' &&
            (presets.some((preset) => preset.id === wantedPresetId) ||
              isPluginPresetId(wantedPresetId))
              ? { presetId: wantedPresetId }
              : {};
          const conversation: Conversation = {
            ...emptyProjection,
            id,
            projectId,
            title: '',
            started: false,
            spawning: false,
            createdAt: Date.now(),
            reasoningEnabled: scopedReasoning.reasoningEnabled,
            thinkingLevel:
              scopedReasoning.thinkingLevel === 'persistent'
                ? 'medium'
                : scopedReasoning.thinkingLevel,
            approvalMode: defaultApprovalMode(
              approvalReviewer,
              readMaterializedProviders(),
              oauthCredentialContext(useOauthCredentialStore.getState().snapshot),
              lastApprovalMode
            ),
            ...defaultPreset,
            ...(worktree ? { worktree } : {}),
            ...(options?.memoryHidden ? { memoryHidden: true } : {}),
            ...(options?.forkedFrom
              ? {
                  forkedFromConversationId: options.forkedFrom.conversationId,
                  forkedFromEntryId: options.forkedFrom.entryId,
                }
              : {}),
          };
          set((state) => ({
            conversations: { ...state.conversations, [id]: conversation },
            order: [id, ...state.order],
            activeId: id,
          }));
          registerConversationRow(id);
          await activateConversationAuthority(id);
          return id;
        },

        markConversationRead(id) {
          if (!get().conversations[id]) return;
          set((state) => patch(state, id, { unread: false }));
        },

        markAllAsRead() {
          const state = get();
          const ids = state.order.filter((id) => {
            const c = state.conversations[id];
            return c && !c.parentId && c.archived !== true && c.unread === true;
          });
          if (ids.length === 0) return [];
          set((prev) => {
            const next = { ...prev.conversations };
            for (const id of ids) {
              const c = next[id];
              if (c) next[id] = { ...c, unread: false };
            }
            return { conversations: next };
          });
          return ids;
        },

        restoreUnread(ids) {
          if (ids.length === 0) return;
          set((prev) => {
            const next = { ...prev.conversations };
            let changed = false;
            for (const id of ids) {
              const c = next[id];
              if (c && !c.unread) {
                next[id] = { ...c, unread: true };
                changed = true;
              }
            }
            return changed ? { conversations: next } : prev;
          });
        },

        selectConversation(id) {
          if (!get().conversations[id]) return;
          const local = get().conversations[id];
          const epoch = ++conversationSelectionEpoch;
          const now = Date.now();
          const retentionMs = useSettingsStore.getState().activeRetentionMinutes * 60_000;
          // 侧栏按至多旧一个刷新间隔的时钟判定,放宽同样余量,避免「看得见却点不续期」
          const renewActive =
            retentionMs > 0 &&
            activeConversationIds([id], get().conversations, [], {
              now,
              ms: retentionMs + SIDEBAR_TICK_MS,
            }).length > 0;
          set((state) => ({
            activeId: id,
            conversations: patch(state, id, {
              unread: false,
              ...(renewActive ? { activeRenewedAt: now } : {}),
            }).conversations,
          }));
          void (async () => {
            if (local && !local.parentId) {
              await adoptMissingRootAuthority(id, local.projectId);
            }
            const authority = await activateConversationAuthority(id, epoch);
            if (epoch !== conversationSelectionEpoch) return;
            if (authority || !get().conversations[id]) return;
            set((state) =>
              patch(state, id, {
                error: 'This conversation is history-only and cannot be dispatched.',
              })
            );
          })();
        },

        togglePinConversation(id) {
          set((state) => {
            const conversation = state.conversations[id];
            if (!conversation) return state;
            return patch(state, id, { pinned: conversation.pinned === true ? undefined : true });
          });
        },

        toggleMuteConversation(id) {
          const conversation = get().conversations[id];
          if (!conversation || conversation.parentId) return;
          const muted = conversation.muted !== true;
          set((state) => patch(state, id, { muted: muted ? true : undefined }));
          publishSessionMuted(id, muted);
        },

        async setConversationMemoryHidden(id, hidden) {
          // 失败（权威里没有这条、版本过期、IPC 出错）一律返回 false，本地镜像不动
          try {
            const authority = (await window.electronAPI.sourceAuthority.read()).conversations.find(
              (conversation) => conversation.conversationId === id
            );
            if (!authority) return false;
            const result = await window.electronAPI.sourceAuthority.setConversationMemoryHidden({
              requestId: crypto.randomUUID(),
              conversationId: id,
              version: authority.version,
              memoryHidden: hidden,
            });
            if (!result.accepted) return false;
            set((state) =>
              state.conversations[id]
                ? patch(state, id, { memoryHidden: hidden ? true : undefined })
                : state
            );
            return true;
          } catch {
            return false;
          }
        },

        renameConversation(id, title) {
          const next = title.trim().slice(0, 80);
          if (!next) return;
          // 手动改名即永久锁定：在飞的自动总结作废，之后的回合也不再刷；失败红叹号一并清掉
          clearTitlePending(id);
          set((state) => {
            const conversation = state.conversations[id];
            if (!conversation) return state;
            if (
              conversation.title === next &&
              conversation.titleLocked &&
              conversation.titleSummaryError === undefined
            ) {
              return state;
            }
            return patch(state, id, {
              title: next,
              titleLocked: true,
              titleSummaryError: undefined,
            });
          });
        },

        retryTitleSummary(id) {
          const conversation = get().conversations[id];
          if (
            !conversation ||
            conversation.titleLocked ||
            !useSettingsStore.getState().titleSummaryEnabled ||
            pendingTitleBaselines.has(id)
          ) {
            return;
          }
          const model = {
            providerId: conversation.lastProviderId,
            modelId: conversation.lastModelId,
          };
          const currentTitle = conversation.title.trim();
          if (conversation.lastTurnDigest && currentTitle) {
            requestTitleSummary(
              id,
              conversation.title,
              { kind: 'rolling', currentTitle: conversation.title, ...conversation.lastTurnDigest },
              model
            );
            return;
          }
          // 首条总结就失败且还没跑完一轮：退回 initial；正文被冷驱逐时用当前标题兑底
          const text = cleanTitleSummarySource(firstUserRawText(conversation)) || currentTitle;
          if (!text.trim()) return;
          requestTitleSummary(id, conversation.title, { kind: 'initial', text }, model);
        },

        clearTitleSummaryState() {
          pendingTitleBaselines.clear();
          set((state) => {
            let changed = false;
            const conversations = Object.fromEntries(
              Object.entries(state.conversations).map(([id, conversation]) => {
                if (
                  conversation.titleSummaryPending === undefined &&
                  conversation.titleSummaryError === undefined
                ) {
                  return [id, conversation];
                }
                changed = true;
                return [
                  id,
                  { ...conversation, titleSummaryPending: undefined, titleSummaryError: undefined },
                ];
              })
            );
            return changed ? { conversations } : state;
          });
        },

        toggleArchiveConversation(id) {
          const conversation = get().conversations[id];
          if (!conversation) return;
          const archiving = conversation.archived !== true;
          set((state) =>
            archiving
              ? patch(state, id, archivedFlags(Date.now()))
              : patch(state, id, { archived: undefined, archivedAt: undefined })
          );
          if (archiving) publishSessionMuted(id, false);
        },

        async autoArchiveStaleConversations(now = Date.now()) {
          const idleDays = useSettingsStore.getState().autoArchiveIdleDays;
          if (!(idleDays > 0)) return;
          const cleanupMerged = useSettingsStore.getState().autoArchiveMergedWorktrees;
          const { order, conversations, activeId, worktreeStatuses } = get();
          const ids = staleUnarchivedConversationIds({
            order,
            conversations,
            now,
            idleDays,
            activeId,
            cleanupMergedWorktrees: cleanupMerged,
            worktreeStatuses,
          });
          if (ids.length === 0) return;
          const archive = (id: string) => {
            const conversation = get().conversations[id];
            if (!conversation || conversation.archived === true) return;
            set((state) => patch(state, id, archivedFlags(now)));
            publishSessionMuted(id, false);
          };
          const plain: string[] = [];
          const isolated: string[] = [];
          for (const id of ids) {
            if (conversations[id]?.worktree) isolated.push(id);
            else plain.push(id);
          }
          if (plain.length > 0) {
            set((state) => {
              let changed = false;
              const next = { ...state.conversations };
              for (const id of plain) {
                const conversation = next[id];
                if (!conversation || conversation.archived === true) continue;
                next[id] = {
                  ...conversation,
                  archived: true,
                  archivedAt: now,
                  pinned: undefined,
                  muted: undefined,
                };
                changed = true;
              }
              return changed ? { conversations: next } : state;
            });
            for (const id of plain) {
              if (conversations[id]?.archived === true) continue;
              publishSessionMuted(id, false);
            }
          }
          for (const id of isolated) {
            const conversation = get().conversations[id];
            if (!conversation?.worktree || conversation.archived === true) continue;
            const status = worktreeStatuses[id];
            if (status?.exists !== false) {
              const error = await get().cleanupWorktree(id);
              if (error) continue;
            }
            archive(id);
          }
        },

        autoDeleteStaleArchived(now = Date.now()) {
          const days = useSettingsStore.getState().autoDeleteArchivedDays;
          if (!(days > 0)) return;
          const { order, conversations, activeId } = get();
          const ids = staleArchivedConversationIdsToDelete(
            order,
            conversations,
            days,
            now,
            activeId
          );
          for (const id of ids) get().removeConversation(id);
        },

        removeConversation(id) {
          const conversation = get().conversations[id];
          if (!conversation) return;
          missedLeaderFlushIds.delete(id);
          interruptedIds.delete(id);
          // 先等 worker 释放、worktree 解绑成功，再丢弃投影与 authority。
          if (conversation.worktree) {
            if (conversation.workspaceMigrating) return;
            const reportError = (error: string) => {
              if (get().conversations[id]) set((state) => patch(state, id, { error }));
              void import('@/components/ui/toast')
                .then(({ addToast }) => addToast({ type: 'error', description: error }))
                .catch(() => {});
            };
            void get()
              .cleanupWorktree(id)
              .then((error) => {
                if (error) reportError(error);
                else get().removeConversation(id);
              })
              .catch((error: unknown) => reportError(String(error)));
            return;
          }
          // 级联解雇 coworker,防 worker 侧孤儿泄漏
          for (const coworkerId of conversation.coworkerIds ?? []) {
            if (conversation.started) {
              void window.electronAPI.agent.dismissCoworker(id, coworkerId);
            }
          }
          const btwIds = new Set<string>(conversation.sideQuestionIds ?? []);
          const btwSessionFiles = new Map<string, string>();
          for (const [btwId, child] of Object.entries(get().conversations)) {
            if (child?.btwParentId === id) {
              btwIds.add(btwId);
              if (child.sessionFile) btwSessionFiles.set(btwId, child.sessionFile);
            }
          }
          for (const btwId of btwIds) {
            const btwFile = btwSessionFiles.get(btwId);
            void window.electronAPI.btw
              ?.dispose({ sessionId: btwId, ...(btwFile ? { sessionFile: btwFile } : {}) })
              .catch(() => ({ ok: false }));
          }
          // release 内部会先 abort 再销毁 worker 侧会话树；只 abort 会让 ManagedSession
          // 留在 supervisor 的 Map 里直到 app 退出（jsonl 全量上下文常驻）
          if (conversation.started && !conversation.parentId) {
            void window.electronAPI.agent.release(id);
          } else if (conversation.started && conversation.status === 'running') {
            void window.electronAPI.agent.abort(id);
          }
          publishSessionMuted(id, false);
          if (!conversation.parentId) {
            void purgeConversationAuthority(window.electronAPI.sourceAuthority, id, () =>
              crypto.randomUUID()
            );
          }
          // 先让 Main 删行：删掉最后一个会话时，随后的空表写回才不会被整表删除守卫拒收
          void window.electronAPI.settings.removeConversations?.([
            id,
            ...(conversation.coworkerIds ?? []),
            ...btwIds,
          ]);
          composerDrafts.delete(id);
          pendingSideQuestionQuotes.delete(id);
          for (const coworkerId of conversation.coworkerIds ?? [])
            composerDrafts.delete(coworkerId);
          for (const btwId of btwIds) composerDrafts.delete(btwId);
          parentTailInFlight.delete(id);
          parentTailInFlightAt.delete(id);
          parentTailLatestAttempt.delete(id);
          // 轮次折叠态按会话存：会话删掉就一起清，别在 localStorage 里留孤儿记录
          useTurnCollapseStore.getState().forgetConversation(id);
          for (const coworkerId of conversation.coworkerIds ?? []) {
            useTurnCollapseStore.getState().forgetConversation(coworkerId);
          }
          for (const btwId of btwIds) {
            useTurnCollapseStore.getState().forgetConversation(btwId);
          }
          set((state) => {
            const conversations = { ...state.conversations };
            for (const coworkerId of conversation.coworkerIds ?? []) {
              delete conversations[coworkerId];
            }
            for (const btwId of btwIds) {
              delete conversations[btwId];
            }
            delete conversations[id];
            const order = state.order.filter((entry) => entry !== id);
            forgetUnknownSessionClocks(conversations);
            return {
              conversations,
              order,
              activeId: state.activeId === id ? (order[0] ?? null) : state.activeId,
            };
          });
        },
        async dispatchAgent(typeKey, task, selectedModel) {
          const requestId = crypto.randomUUID();
          const parentId = get().activeId;
          const parent = parentId ? get().conversations[parentId] : undefined;
          if (!parentId || !parent || parent.parentId || parent.workspaceMigrating) {
            return {
              accepted: false,
              requestId,
              code: 'invalid-binding',
              message: 'Open a parent conversation before dispatching an Agent.',
            };
          }
          if (!selectedModel) {
            const result: AgentDispatchResult = {
              accepted: false,
              requestId,
              code: 'parent-model-unavailable',
              message:
                'Choose a usable model for the parent conversation before dispatching an Agent.',
              action: 'select-model',
            };
            set((state) => patch(state, parentId, { error: result.message }));
            return result;
          }
          const epoch = ++conversationSelectionEpoch;
          try {
            // 新草稿尚未 setModel 时先把 UI 模型写入 authority，避免 Main 只认全局默认。
            if (!parent.started) {
              get().setModel(parentId, selectedModel.providerId, selectedModel.modelId);
            }
            await pendingSelectionUpdates.get(parentId);
            const authority = await activateConversationAuthority(parentId, epoch);
            if (epoch !== conversationSelectionEpoch) {
              return {
                accepted: false,
                requestId,
                code: 'invalid-binding',
                message: 'The conversation changed before the agent was dispatched.',
              };
            }
            if (!authority) {
              const result: AgentDispatchResult = {
                accepted: false,
                requestId,
                code: 'invalid-binding',
                message: 'This conversation is not an active Main-authorized source.',
              };
              set((state) => patch(state, parentId, { error: result.message }));
              return result;
            }
            const sourceBinding = await window.electronAPI.agentDispatch.bindSource({
              requestId: crypto.randomUUID(),
            });
            if (!sourceBinding.accepted) {
              const result: AgentDispatchResult = {
                accepted: false,
                requestId,
                code: 'invalid-binding',
                message: sourceBinding.error,
              };
              set((state) => patch(state, parentId, { error: result.message }));
              return result;
            }
            const selectionBinding = await window.electronAPI.agentDispatch.registerModelSelection({
              parentBindingId: sourceBinding.parentBindingId,
              selection: selectedModel,
            });
            if (!selectionBinding.accepted) {
              const result: AgentDispatchResult = {
                accepted: false,
                requestId,
                code: 'parent-model-unavailable',
                message: selectionBinding.error,
                action: 'select-model',
              };
              set((state) => patch(state, parentId, { error: result.message }));
              return result;
            }
            manualDispatchRequestIds.add(requestId);
            const result = await window.electronAPI.agentDispatch.dispatch({
              requestId,
              selectionBindingId: selectionBinding.binding.selectionBindingId,
              typeKey,
              task,
            });
            set((state) =>
              patch(state, parentId, {
                error: result.accepted ? undefined : result.message,
              })
            );
            if (!result.accepted) manualDispatchRequestIds.delete(requestId);
            return result;
          } catch (error) {
            manualDispatchRequestIds.delete(requestId);
            const result: AgentDispatchResult = {
              accepted: false,
              requestId,
              code: 'dispatch-failed',
              message: error instanceof Error ? error.message : String(error),
              action: 'retry',
            };
            set((state) => patch(state, parentId, { error: result.message }));
            return result;
          }
        },

        ensureBtwConversation(input) {
          if (get().conversations[input.id]) return;
          const conversation: Conversation = {
            ...emptyProjection,
            id: input.id,
            projectId: input.projectId,
            title: '',
            started: false,
            spawning: false,
            createdAt: Date.now(),
            btwParentId: input.btwParentId,
            btwRolePrompt: input.rolePrompt || buildSideQuestionRolePrompt(),
            btwForkFrom: input.forkFrom ?? input.btwParentId,
            lastProviderId: input.lastProviderId,
            lastModelId: input.lastModelId,
            reasoningEnabled: input.reasoningEnabled,
            thinkingLevel: sideQuestionThinking(input.thinkingLevel),
            approvalMode: input.approvalMode ?? 'full',
            ...(input.presetId ? { presetId: input.presetId } : {}),
          };
          set((state) => ({
            conversations: { ...state.conversations, [input.id]: conversation },
          }));
        },

        renameSideQuestion(id, title) {
          const cleaned = sanitizeSideQuestionTitle(title);
          if (!cleaned) return;
          set((state) => {
            const btw = state.conversations[id];
            if (!btw?.btwParentId) return state;
            let next = patch(state, id, {
              title: cleaned,
              titleLocked: true,
              titleSummaryError: undefined,
            });
            const parent = next.conversations[btw.btwParentId];
            if (parent) {
              next = patch(
                next,
                btw.btwParentId,
                renameSideQuestionAnnotation(parent, id, cleaned)
              );
            }
            return next;
          });
        },

        async deleteSideQuestion(id) {
          const btw = get().conversations[id];
          if (!btw?.btwParentId) return { ok: false, error: 'not a side question' };
          if (btw.status === 'running' || btw.spawning) {
            return { ok: false, error: 'cannot delete a running side question' };
          }
          const parentId = btw.btwParentId;
          const parent = get().conversations[parentId];
          const previousTitle = parent?.sideQuestionTitles?.[id] ?? btw.title;
          const previousIndex = parent?.sideQuestionIds?.indexOf(id) ?? -1;

          // 先乐观移除父会话关联，失败时完整回滚
          if (parent) {
            set((state) => {
              const liveParent = state.conversations[parentId];
              if (!liveParent) return state;
              return patch(state, parentId, removeSideQuestionAnnotation(liveParent, id));
            });
          }

          let result: { ok: boolean; error?: string };
          try {
            result = await window.electronAPI.btw.dispose({
              sessionId: id,
              ...(btw.sessionFile ? { sessionFile: btw.sessionFile } : {}),
            });
          } catch (error) {
            result = { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
          if (!result.ok) {
            set((state) => {
              const liveParent = state.conversations[parentId];
              if (!liveParent) return state;
              // 仅把当前支线合并回最新父状态，避免覆写并发期间对其它支线的增改删
              const nextIds = [...(liveParent.sideQuestionIds ?? [])];
              if (!nextIds.includes(id)) {
                const insertAt =
                  previousIndex >= 0 ? Math.min(previousIndex, nextIds.length) : nextIds.length;
                nextIds.splice(insertAt, 0, id);
              }
              const nextTitles = { ...(liveParent.sideQuestionTitles ?? {}) };
              const restoredTitle = sanitizeSideQuestionTitle(previousTitle);
              if (restoredTitle && !nextTitles[id]) nextTitles[id] = restoredTitle;
              return patch(state, parentId, {
                sideQuestionIds: nextIds,
                sideQuestionTitles: nextTitles,
              });
            });
            return { ok: false, error: result.error ?? 'delete failed' };
          }

          void window.electronAPI.settings.removeConversations?.([id]);
          set((state) => {
            const conversations = { ...state.conversations };
            delete conversations[id];
            return { conversations };
          });
          forgetCollapsedIfGone(get().conversations, id);
          return { ok: true };
        },

        async resumeBtwConversation(id) {
          const conversation = get().conversations[id];
          if (
            !conversation?.btwParentId ||
            conversation.started ||
            conversation.spawning ||
            !conversation.sessionFile
          ) {
            return;
          }
          const settings = useSettingsStore.getState();
          const project = settings.projects.find((p) => p.id === conversation.projectId);
          if (!project) return;
          const snapshot = useOauthCredentialStore.getState().snapshot;
          const parent = get().conversations[conversation.btwParentId];
          const resolution = resolveChatModel({
            defaultModel: settings.defaultModel,
            ...scopedDefaultModels(project, settings.projectGroups),
            lastProviderId: conversation.lastProviderId ?? parent?.lastProviderId,
            lastModelId: conversation.lastModelId ?? parent?.lastModelId,
            providers: readMaterializedProviders(),
            credentials: oauthCredentialContext(snapshot),
            virtualModels: settings.virtualModels,
          });
          if (resolution.source === 'none') return;
          const { providerId, modelId } = resolution;
          set((state) => patch(state, id, { spawning: true }));
          const spawned = window.electronAPI.btw.spawn({
            sessionId: id,
            parentConversationId: conversation.btwParentId,
            providerId,
            modelId,
            rolePrompt: '',
            resumeFile: conversation.sessionFile,
            reasoningEnabled: conversation.reasoningEnabled,
            thinkingLevel: sideQuestionThinking(
              conversation.thinkingLevel,
              conversation.resolvedThinkingLevel
            ),
            approvalMode: parent?.approvalMode ?? conversation.approvalMode ?? 'full',
            presetId: parent?.presetId ?? conversation.presetId,
            loadLocalSkills: settings.loadLocalSkills,
          });
          const result = await spawned.catch(rejectedAction);
          set((state) =>
            result.ok
              ? patch(state, id, {
                  started: true,
                  status: 'idle',
                  error: undefined,
                  lastProviderId: providerId,
                  lastModelId: modelId,
                })
              : patch(state, id, { spawning: false, status: 'failed', error: result.error })
          );
        },

        async startSideQuestion(parentId, input) {
          const parent = get().conversations[parentId];
          if (!parent) return { ok: false, error: 'parent conversation unavailable' };
          const hasParentHistory = parent.messages.length > 0 || Boolean(parent.sessionFile);
          if (!hasParentHistory) {
            return { ok: false, error: 'parent conversation has no messages' };
          }
          const settings = useSettingsStore.getState();
          const project = settings.projects.find((p) => p.id === parent.projectId);
          if (!project) return { ok: false, error: 'project unavailable' };

          const sessionId = input.sessionId ?? crypto.randomUUID();
          const oauthSnapshot = useOauthCredentialStore.getState().snapshot;
          const resolution = resolveChatModel({
            defaultModel: settings.defaultModel,
            ...scopedDefaultModels(project, settings.projectGroups),
            lastProviderId: input.providerId ?? parent.lastProviderId,
            lastModelId: input.modelId ?? parent.lastModelId,
            providers: readMaterializedProviders(),
            credentials: oauthCredentialContext(oauthSnapshot),
            virtualModels: settings.virtualModels,
          });
          const providerId =
            input.providerId ?? (resolution.source === 'none' ? '' : resolution.providerId);
          const modelId = input.modelId ?? (resolution.source === 'none' ? '' : resolution.modelId);
          if (!providerId || !modelId) {
            return { ok: false, error: 'no usable model' };
          }

          get().ensureBtwConversation({
            id: sessionId,
            projectId: parent.projectId,
            btwParentId: parentId,
            rolePrompt: buildSideQuestionRolePrompt(),
            forkFrom: parentId,
            lastProviderId: providerId,
            lastModelId: modelId,
            reasoningEnabled: parent.reasoningEnabled ?? settings.defaultReasoningEnabled,
            thinkingLevel: sideQuestionThinking(
              parent.thinkingLevel ?? settings.defaultThinkingLevel,
              parent.resolvedThinkingLevel
            ),
            approvalMode: parent.approvalMode ?? 'full',
            presetId: parent.presetId,
          });

          const question = input.question.trim();
          if (!question && !(input.images && input.images.length > 0)) {
            return { ok: true, sessionId };
          }

          const fallbackSnapshot =
            !parent.started && !parent.sessionFile
              ? snapshotMainConversation(parent.messages)
              : undefined;
          const wrapped = buildSideQuestionFirstMessage(question, { fallbackSnapshot });
          const error = await get().send(
            wrapped,
            { providerId, modelId, cwd: project.path },
            input.images,
            sessionId
          );
          if (error) {
            const live = get().conversations[sessionId];
            if (live && !live.started && !live.sessionFile) {
              await get().disposeBtwConversation(sessionId);
            }
            return { ok: false, error };
          }
          return { ok: true, sessionId };
        },

        async promoteSideQuestion(id) {
          const btw = get().conversations[id];
          const parentId = btw?.btwParentId;
          const parent = parentId ? get().conversations[parentId] : undefined;
          const check = canPromoteSideQuestion({ btw, parent });
          if (!check.ok || !btw || !parentId) {
            return { ok: false, error: check.ok ? 'invalid side question' : check.reason };
          }
          if (!btw.started && btw.sessionFile) {
            const ready = await wakeForFork(id);
            if (!ready) return { ok: false, error: 'unable to restore side question' };
          }
          const liveBtw = get().conversations[id];
          if (!liveBtw?.started) return { ok: false, error: 'side question not ready' };

          const promotedTitle =
            sanitizeSideQuestionTitle(parent?.sideQuestionTitles?.[id]) ||
            sanitizeSideQuestionTitle(liveBtw.title);
          const promotedNote = buildSideQuestionPromotedNote({
            discardedSubagents: (liveBtw.subagents?.length ?? 0) > 0,
            discardedTasks: (liveBtw.backgroundTasks?.length ?? 0) > 0,
          });
          const pendingDraftText = liveBtw.draftText;
          const pendingDraftImages = liveBtw.draftImages;

          let resolveFork!: (
            res: { ok: true; conversationId: string } | { ok: false; error: string }
          ) => void;
          const forkSettled = new Promise<
            { ok: true; conversationId: string } | { ok: false; error: string }
          >((resolve) => {
            resolveFork = resolve;
          });

          const newId = await forkConversation(
            get,
            set,
            id,
            { turnIndexFromEnd: 0 },
            (targetId) => {
              promotedForkWaiters.set(targetId, {
                resolve: resolveFork,
                title: promotedTitle,
                promotedNote,
                draftText: pendingDraftText,
                draftImages: pendingDraftImages,
              });
            }
          );
          if (!newId) return { ok: false, error: 'fork failed' };

          const outcome = await Promise.race([
            forkSettled,
            new Promise<{ ok: false; error: string }>((resolve) =>
              window.setTimeout(() => resolve({ ok: false, error: 'fork timed out' }), 15_000)
            ),
          ]);
          promotedForkWaiters.delete(newId);
          if (!outcome.ok) return outcome;

          await get().disposeBtwConversation(id);
          return outcome;
        },

        enqueueSideQuestionQuote(parentId, quote) {
          if (!parentId || !quote.text.trim()) return;
          const list = pendingSideQuestionQuotes.get(parentId) ?? [];
          list.push(quote);
          pendingSideQuestionQuotes.set(parentId, list);
        },

        consumeSideQuestionQuotes(parentId) {
          const list = pendingSideQuestionQuotes.get(parentId);
          if (!list || list.length === 0) return [];
          pendingSideQuestionQuotes.delete(parentId);
          return list;
        },

        async disposeBtwConversation(id) {
          const conversation = get().conversations[id];
          if (!conversation?.btwParentId) return;
          const parentId = conversation.btwParentId;
          await window.electronAPI.btw
            .dispose({
              sessionId: id,
              ...(conversation.sessionFile ? { sessionFile: conversation.sessionFile } : {}),
            })
            .catch(() => ({ ok: false }));
          void window.electronAPI.settings.removeConversations?.([id]);
          set((state) => {
            const conversations = { ...state.conversations };
            delete conversations[id];
            const parent = conversations[parentId];
            if (parent) {
              conversations[parentId] = {
                ...parent,
                ...removeSideQuestionAnnotation(parent, id),
              };
            }
            return { conversations };
          });
          forgetCollapsedIfGone(get().conversations, id);
        },

        async send(text, target, images, conversationId) {
          let submittedText = text;
          // 命令级用法错误：send() 的字符串返回在 chat 发送链上没有消费方（ChatView 直接 void 掉），
          // 不自己弹出来就等于消息凭空消失
          const rejectUsage = (reason: string) => {
            void import('@/components/ui/toast')
              .then(({ addToast }) =>
                addToast({
                  type: 'error',
                  description: translate(
                    normalizeLocale(useSettingsStore.getState().language),
                    reason
                  ),
                })
              )
              .catch(() => {});
            return reason;
          };
          const id =
            conversationId ??
            (() => {
              const activeId = get().activeId;
              if (!activeId) return undefined;
              const activeTab = get().conversations[activeId]?.activeTabId;
              return activeTab && get().conversations[activeTab] ? activeTab : activeId;
            })();
          if (!id) return 'no conversation';
          let conversation = get().conversations[id];
          if (!conversation) return 'no conversation';
          const persistent = PERSISTENT_RE.exec(text.trim());
          if (persistent && !persistentAvailable(conversation, target)) {
            return rejectUsage('Persistent mode is unavailable in this chat.');
          }
          // 排队会话还没有 worker。必须在任何回显之前改走立即开始。
          if (conversation.queuedStart) return startQueuedFollowUp(id, submittedText, images);
          // /compact 应用级命令:压缩上下文,不发给 agent。工作区操作中/未启动由 compact() 提示原因
          const compactCommand = parseCompactCommand(text);
          if (conversation.workspaceMigrating && !compactCommand) {
            return 'workspace operation in progress';
          }
          if (conversation.rewinding || conversation.restoringFiles) return 'rewind in progress';
          // 只读回放的已结束实例：必须在乐观回显之前拦，否则会往只读历史里插一条
          // 根本没发出去的用户消息。
          if (conversation?.historyOnly) {
            return 'this Agent instance has ended — its history is read-only';
          }
          if (
            conversation.thinkingLevel === 'persistent' &&
            !persistentAvailable(conversation, target)
          ) {
            get().setThinking(id, 'medium', false);
            conversation = get().conversations[id];
          }
          if (persistent && !persistent[1]) {
            get().setThinking(id, 'persistent');
            return null;
          }
          if (isUpstreamWaitingSession(conversation)) {
            void window.electronAPI.agent.cancelUpstreamWait?.(id);
            set((state) =>
              state.conversations[id] ? patch(state, id, { upstreamRetry: undefined }) : state
            );
          }
          if (compactCommand) {
            const usage = commandUsageError(text);
            if (usage) return rejectUsage(usage);
            get().compact(id, compactCommand.instructions);
            return null;
          }
          // /plan 应用级命令：开关 Plan 模式；带正文则开启后照常发送
          const planMatch = /^\/plan(?:\s+([\s\S]+))?$/.exec(text.trim());
          if (planMatch && !conversation.parentId && !conversation.btwParentId) {
            const arg = planMatch[1]?.trim();
            if (arg === 'off') {
              get().setPlanMode(id, false);
              return null;
            }
            if (!planToolEnabled(conversation.projectId)) {
              return 'plan mode is turned off in built-in tools';
            }
            get().setPlanMode(id, true);
            if (!arg) return null;
            text = arg;
          }
          // /goal 应用级命令:设定/暂停/继续/清除会话目标,不发给 agent
          const goalMatch = GOAL_RE.exec(text.trim());
          let persistentObjective = persistent?.[1]?.trim();
          let spawnTitle: string | undefined;
          if (goalMatch) {
            const usage = commandUsageError(text);
            if (usage) return rejectUsage(usage);
            const arg = goalMatch[1]?.trim() ?? '';
            if (arg === 'clear') {
              get().clearGoal(id);
              return null;
            }
            if (arg === 'pause') {
              get().pauseGoal(id);
              return null;
            }
            if (arg === 'resume') {
              get().resumeGoal(id);
              return null;
            }
            if (persistentAvailable(conversation, target)) {
              persistentObjective = arg;
            } else {
              get().setGoal(id, arg);
              // 已 spawn:空闲由 setGoal kickoff,忙碌等本轮收束 continueGoal
              // 派出会话的目标由 Main 落盘并投递 kickoff,本地不再 spawn
              if (conversation.started || conversation.driver === 'main') return null;
              // 未 spawn:把 kickoff 当首条消息走下面的 spawn+prompt,否则 GoalBar 会一直停在「推进中」
              spawnTitle = arg.slice(0, 40);
              text = startGoalPrompt(arg);
            }
          }
          // 新目标走服务端持续推理时只发一次正文，不再创建会自动续轮的本地 goal。
          if (persistentObjective) {
            get().setThinking(id, 'persistent');
            conversation = get().conversations[id];
            text = persistentObjective;
            submittedText = text;
          }
          const draftRestoreText = conversation.btwParentId
            ? stripSideQuestionWrapper(submittedText)
            : submittedText;
          // 工作区迁移/回退提醒：随下一条实际发出的消息前置注入一次（同 goal 模式，可见）
          // 标题总结的输入在注入前定格：goal 用目标原文，普通消息清洗掉内部引用块与引导行
          const titleSummarySource =
            goalMatch?.[1]?.trim() ??
            cleanTitleSummarySource(
              conversation.btwParentId ? stripSideQuestionWrapper(text) : text
            );
          const workspaceNote = conversation.pendingWorkspaceNote;
          // 注入即清（防连发重复注入）；同步失败把原文退回输入框时要把它写回，否则重发只剩原文
          const injectedWorkspaceNote =
            workspaceNote && !(conversation.started && conversation.status === 'running')
              ? workspaceNote
              : undefined;
          if (injectedWorkspaceNote) {
            text = `${injectedWorkspaceNote}\n\n${text}`;
            set((state) => patch(state, id, { pendingWorkspaceNote: undefined }));
          }
          const promptAt = Date.now();
          const customize = readSidebarCustomize();
          const shouldAutoPin =
            customize.autoPin &&
            !customize.inboxMode &&
            !conversation.pinned &&
            !conversation.archived &&
            !conversation.parentId &&
            !conversation.btwParentId &&
            !conversation.secretaryOrigin;
          // agent 干活或压缩中消息进队列(不打断);收束后自动投递。压缩时 status 仍是 idle，
          // 立刻 prompt 会撞上 isStreaming 僵尸轮报错。
          if (
            conversation.started &&
            (conversation.status === 'running' || conversation.compaction)
          ) {
            const queuedId = crypto.randomUUID();
            set((state) =>
              patch(state, id, {
                lastUserPromptAt: promptAt,
                ...(shouldAutoPin ? { pinned: true } : {}),
                queuedMessages: [
                  ...(state.conversations[id].queuedMessages ?? []),
                  { id: queuedId, text, ...(images?.length ? { images } : {}) },
                ],
              })
            );
            return null;
          }
          if (presetRestartPending.has(id)) {
            const live = get().conversations[id];
            if (!live?.started) {
              presetRestartPending.delete(id);
            } else if (
              !live.parentId &&
              !live.btwParentId &&
              live.driver !== 'main' &&
              live.status !== 'running' &&
              !live.spawning &&
              !live.workspaceMigrating &&
              !live.compaction
            ) {
              const error = await reapplyPreset(id);
              if (error) {
                set((state) => {
                  const current = state.conversations[id];
                  if (!current) return state;
                  return patch(state, id, {
                    error,
                    ...restoredWorkspaceNote(current, injectedWorkspaceNote),
                    ...(images?.length
                      ? {
                          queuedMessages: [
                            { id: crypto.randomUUID(), text: submittedText, images },
                            ...(current.queuedMessages ?? []),
                          ],
                        }
                      : { draftText: submittedText }),
                  });
                });
                return error;
              }
            }
          }
          // 乐观回显：立即上屏，不等 spawn/prompt 往返。optimistic 标记使其作为
          // 未确认尾巴浮在权威消息之后，同文本 user upsert 到达时被消费；
          // 文本被 worker/pi 改写对不上时，由 worker 的 delivery-settled 回执按 deliveryId 收回。
          // coworker 由 worker 侧创建/恢复,永不走 spawn 分支；未恢复时在回显前拦下并显式报错
          if (!conversation.started && conversation.parentId) {
            const error = 'coworker not restored yet — resume the conversation first';
            set((state) =>
              patch(state, id, {
                status: 'failed',
                error,
                ...restoredWorkspaceNote(state.conversations[id], injectedWorkspaceNote),
                ...(images?.length
                  ? {
                      queuedMessages: [
                        { id: crypto.randomUUID(), text: submittedText, images },
                        ...(state.conversations[id].queuedMessages ?? []),
                      ],
                    }
                  : { draftText: submittedText }),
              })
            );
            return error;
          }
          const deliveryId = crypto.randomUUID();
          set((state) =>
            patch(state, id, {
              // 用户主动发新消息：上一次停止的抑制标记到此失效
              abortRequested: false,
              lastUserPromptAt: promptAt,
              ...(shouldAutoPin ? { pinned: true } : {}),
              messages: [
                ...state.conversations[id].messages,
                optimisticUserMessage(text, images, deliveryId),
              ],
            })
          );
          if (!conversation.started && !conversation.spawning) {
            const fallbackSpawnTitle =
              conversation.title ||
              spawnTitle ||
              (conversation.btwParentId
                ? btwTabTitle(text) || extractRepresentativeTitle(stripSideQuestionWrapper(text))
                : extractRepresentativeTitle(text));
            set((state) => {
              let next = patch(state, id, {
                spawning: true,
                title: fallbackSpawnTitle,
              });
              if (conversation.btwParentId) {
                const parent = next.conversations[conversation.btwParentId];
                if (parent) {
                  next = patch(
                    next,
                    conversation.btwParentId,
                    addSideQuestionAnnotation(parent, id, fallbackSpawnTitle)
                  );
                }
              }
              return next;
            });
            // invoke 被拒同 ok:false 收尾，否则 spawning 与乐观气泡永久残留
            const spawned: Promise<AgentActionResult> = conversation.btwParentId
              ? window.electronAPI.btw.spawn({
                  sessionId: id,
                  parentConversationId: conversation.btwParentId,
                  providerId: target.providerId,
                  modelId: target.modelId,
                  rolePrompt: conversation.btwRolePrompt || buildSideQuestionRolePrompt(),
                  ...(conversation.sessionFile
                    ? { resumeFile: conversation.sessionFile }
                    : { forkFrom: conversation.btwForkFrom ?? conversation.btwParentId }),
                  reasoningEnabled: conversation.reasoningEnabled,
                  thinkingLevel: sideQuestionThinking(
                    conversation.thinkingLevel,
                    conversation.resolvedThinkingLevel
                  ),
                  approvalMode:
                    get().conversations[conversation.btwParentId]?.approvalMode ??
                    conversation.approvalMode ??
                    'full',
                  presetId:
                    get().conversations[conversation.btwParentId]?.presetId ??
                    conversation.presetId,
                  loadLocalSkills: useSettingsStore.getState().loadLocalSkills,
                })
              : window.electronAPI.agent.spawn({
                  sessionId: id,
                  providerId: target.providerId,
                  modelId: target.modelId,
                  // 隔离会话一律在自己的 worktree 里跑，不信任调用方传的 cwd
                  cwd:
                    useSettingsStore
                      .getState()
                      .projects.find((item) => item.id === conversation.projectId)?.kind ===
                    'scratch'
                      ? (conversationCwd({
                          kind: 'scratch',
                          canonicalPath:
                            useSettingsStore
                              .getState()
                              .projects.find((item) => item.id === conversation.projectId)?.path ??
                            target.cwd,
                          conversationId: id,
                        }) ?? target.cwd)
                      : (conversation.worktree?.path ?? target.cwd),
                  resumeFile: conversation.sessionFile,
                  reasoningEnabled: conversation.reasoningEnabled,
                  thinkingLevel: conversation.thinkingLevel,
                  loadLocalSkills: useSettingsStore.getState().loadLocalSkills,
                  presetId: conversation.presetId,
                  approvalMode: conversation.approvalMode ?? 'full',
                  ...(conversation.autoRejectApprovals ? { autoRejectApprovals: true } : {}),
                  ...(get().conversations[id]?.planState
                    ? { planMode: get().conversations[id]?.planState?.active }
                    : {}),
                });
            const result = await spawned.catch(rejectedAction);
            if (!result.ok) {
              // 与 deliver 失败同口径：收回回显、原文退回输入框，不留“看起来发出去了”的假象
              set((state) => {
                let next = patch(state, id, {
                  spawning: false,
                  status: 'failed',
                  error: result.error,
                  messages: state.conversations[id].messages.filter(
                    (message) => message.deliveryId !== deliveryId
                  ),
                  ...restoredWorkspaceNote(state.conversations[id], injectedWorkspaceNote),
                  ...(images?.length
                    ? {
                        queuedMessages: [
                          { id: crypto.randomUUID(), text: draftRestoreText, images },
                          ...(state.conversations[id].queuedMessages ?? []),
                        ],
                      }
                    : { draftText: draftRestoreText }),
                });
                // 支线首次启动失败时回滚父会话上的挂接记录，不留悬空引用
                const failedConv = next.conversations[id];
                if (
                  failedConv?.btwParentId &&
                  !failedConv.sessionFile &&
                  failedConv.messages.length === 0
                ) {
                  const parent = next.conversations[failedConv.btwParentId];
                  if (parent) {
                    next = patch(
                      next,
                      failedConv.btwParentId,
                      removeSideQuestionAnnotation(parent, id)
                    );
                  }
                }
                return next;
              });
              return result.error ?? 'spawn failed';
            }
            set((state) =>
              patch(state, id, {
                started: true,
                lastProviderId: target.providerId,
                lastModelId: target.modelId,
              })
            );
            // 标题总结：仅全新会话（resume 有 sessionFile）且未被用户预先命名；
            // 并行发起不阻塞发消息，失败静默（截断标题已是可用兑底）
            if (
              useSettingsStore.getState().titleSummaryEnabled &&
              !conversation.sessionFile &&
              !conversation.title &&
              titleSummarySource.trim()
            ) {
              const baseline = get().conversations[id]?.title;
              if (baseline) {
                trySummarizeTitle(id, titleSummarySource, baseline, {
                  providerId: target.providerId,
                  modelId: target.modelId,
                });
              }
            }
          }
          // 注入过 goal/工作区提醒的文本不退回输入框，退用户原文；提醒随失败写回待注入
          return deliver(
            id,
            text,
            images,
            get().conversations[id]?.status === 'running' ? 'steer' : 'prompt',
            {
              deliveryId,
              restore: {
                kind: 'draft',
                text: draftRestoreText,
                workspaceNote: injectedWorkspaceNote,
              },
            }
          );
        },

        async resumeConversation(id, options) {
          let conversation = get().conversations[id];
          if (conversation?.btwParentId) {
            await get().resumeBtwConversation(id);
            return;
          }
          if (
            !conversation ||
            conversation.queuedStart ||
            conversation.started ||
            conversation.spawning ||
            // 工作区迁移中：此刻 resume 会用错 cwd 把会话复活（spawning 会被 worker 事件清掉，挡不住）
            conversation.workspaceMigrating
          ) {
            return;
          }
          if (!conversation.sessionFile && !options?.fresh) return;
          const settings = useSettingsStore.getState();
          const project = settings.projects.find((p) => p.id === conversation.projectId);
          if (!project) return;
          const snapshot = useOauthCredentialStore.getState().snapshot;
          const resolution = resolveChatModel({
            defaultModel: settings.defaultModel,
            ...scopedDefaultModels(project, settings.projectGroups),
            lastProviderId: conversation.lastProviderId,
            lastModelId: conversation.lastModelId,
            providers: readMaterializedProviders(),
            credentials: oauthCredentialContext(snapshot),
            virtualModels: settings.virtualModels,
          });
          // 有明确历史模型的旧会话只允许按原组合恢复；真实 logout/失效时不静默改模 spawn。
          const hasRememberedModel = Boolean(
            conversation.lastProviderId && conversation.lastModelId
          );
          if (
            resolution.source === 'none' ||
            (hasRememberedModel && resolution.source !== 'session')
          ) {
            return;
          }
          const { providerId, modelId } = resolution;
          if (
            conversation.thinkingLevel === 'persistent' &&
            !persistentAvailable(conversation, resolution)
          ) {
            get().setThinking(id, 'medium', false);
            conversation = get().conversations[id];
          }
          // 隔离会话：resume 前先校验 worktree 还在不在（可能被 prune/手动删除）。
          // 丢失时不自动重建，标记 worktreeMissing 让用户选重建/回退（设计决策）。
          if (conversation.worktree) {
            const status = await window.electronAPI.worktree.status(id);
            if (!status.ok || !status.value.exists) {
              set((state) => patch(state, id, { worktreeMissing: true }));
              return;
            }
          }
          set((state) => patch(state, id, { spawning: true }));
          // invoke 被拒同 ok:false 收尾，否则 spawning 永久残留、会话再也无法恢复
          const spawned = window.electronAPI.agent.spawn({
            sessionId: id,
            providerId,
            modelId,
            cwd:
              project.kind === 'scratch'
                ? (conversationCwd({
                    kind: 'scratch',
                    canonicalPath: project.path,
                    conversationId: id,
                  }) ?? project.path)
                : (conversation.worktree?.path ?? project.path),
            resumeFile: conversation.sessionFile,
            reasoningEnabled: conversation.reasoningEnabled,
            thinkingLevel: conversation.thinkingLevel,
            loadLocalSkills: settings.loadLocalSkills,
            presetId: conversation.presetId,
            approvalMode: conversation.approvalMode ?? 'full',
            ...(conversation.autoRejectApprovals ? { autoRejectApprovals: true } : {}),
            ...(conversation.planState ? { planMode: conversation.planState.active } : {}),
          });
          const result = await spawned.catch(rejectedAction);
          set((state) =>
            result.ok
              ? // spawning 不在此清除——worker 侧 spawn 要跑几秒到几十秒（runtime/skill/MCP/回放），
                // IPC 只是命令入队的同步 ack；等该会话首个 worker 事件（status/snapshot）到达再清
                patch(state, id, {
                  started: true,
                  status: 'idle',
                  error: undefined,
                  lastProviderId: providerId,
                  lastModelId: modelId,
                })
              : patch(state, id, { spawning: false, status: 'failed', error: result.error })
          );
          // child 的级联恢复在 Main 侧：parent-ready 后 Main 按自己读的持久化恢复
          // 未 ended 的 child（渲染层不传路径、不指定身份），tab 由事件回流重建。
        },

        async loadOlderHistory(id) {
          if (olderHistoryInFlight.has(id)) return;
          const conversation = get().conversations[id];
          if (!conversation || conversation.parentId) return;
          const beforeIndex = conversation.historyBaseIndex;
          const priorCursor = conversation.priorGenerations?.cursor ?? null;

          // 优先在当前代内向上翻页
          if (beforeIndex && beforeIndex > 0) {
            const read = window.electronAPI.agent.readParentHistoryTail;
            if (!read) return;
            olderHistoryInFlight.add(id);
            set((state) => patch(state, id, { historyLoading: true }));
            try {
              const result = await read(id, beforeIndex);
              if (!result.ok || result.messages.length === 0) return;
              const latest = get().conversations[id];
              if (!latest || latest.historyBaseIndex !== beforeIndex) return;
              set((state) => {
                const current = state.conversations[id];
                if (!current) return state;
                const next = applyHistoryPage(current, {
                  baseIndex: result.baseIndex,
                  messages: result.messages,
                  ...(result.customEntries?.length ? { customEntries: result.customEntries } : {}),
                });
                const boundary = readSideQuestionBoundaryIndex(next.customEntries);
                return next === current
                  ? state
                  : patch(state, id, {
                      ...next,
                      ...(boundary !== undefined ? { btwBoundaryIndex: boundary } : {}),
                    });
              });
            } catch {
              // 翻页失败保持已有尾窗，下次到顶再试
            } finally {
              olderHistoryInFlight.delete(id);
              if (get().conversations[id]) {
                set((state) => patch(state, id, { historyLoading: undefined }));
              }
            }
            return;
          }

          // 当前代已到顶（baseIndex 为 0）：若有旧代游标则跨代拉取一页
          if (!priorCursor) return;
          const readPrior = window.electronAPI.agent.loadPriorGenerationPage;
          if (!readPrior) return;
          olderHistoryInFlight.add(id);
          set((state) => patch(state, id, { historyLoading: true }));
          try {
            const result = await readPrior(id, priorCursor);
            if (!result.ok) return;
            const latest = get().conversations[id];
            const latestCursor = latest?.priorGenerations?.cursor ?? null;
            if (
              !latest ||
              !latestCursor ||
              latestCursor.genIndex !== priorCursor.genIndex ||
              latestCursor.beforeIndex !== priorCursor.beforeIndex
            ) {
              return;
            }
            set((state) => {
              const current = state.conversations[id];
              if (!current) return state;
              const next = prependPriorGenerationPage(current, result.entries, result.cursor);
              return patch(state, id, next);
            });
          } catch {
            // 跨代翻页失败保留当前游标，下次到顶再试
          } finally {
            olderHistoryInFlight.delete(id);
            if (get().conversations[id]) {
              set((state) => patch(state, id, { historyLoading: undefined }));
            }
          }
        },

        retrySessionSync(id) {
          const conversation = get().conversations[id];
          if (!conversation) return;
          const stuckSpawn = conversation.spawning && !conversation.started;
          // 连点防抖：降级态已在第一次点击时清掉并进入新一轮在途读，不重复发并发请求
          if (
            !conversation.syncStalled &&
            !conversation.historyLoadFailed &&
            !stuckSpawn &&
            hasFreshParentTailInFlight(id)
          ) {
            return;
          }
          parentTailInFlight.delete(id);
          parentTailInFlightAt.delete(id);
          set((state) =>
            patch(state, id, {
              syncStalled: undefined,
              historyLoadFailed: undefined,
              historyLoadAttempted: undefined,
              ...(stuckSpawn ? { spawning: false } : {}),
            })
          );
          if (conversation.parentId) loadViewedChildHistory(id);
          else void hydrateParentHistoryTail(id);
          if (stuckSpawn && conversation.sessionFile && !conversation.parentId) {
            void get().resumeConversation(id);
          }
          void window.electronAPI.agent.requestSnapshot(id);
        },

        reloadConversation(id) {
          const inFlight = reloadInFlight.get(id);
          if (inFlight) return inFlight.promise;
          const before = get().conversations[id];
          if (!before) return Promise.resolve('Conversation not found.');
          const entry: { buffered: RendererAgentEvent[]; promise: Promise<string | null> } = {
            buffered: [],
            promise: Promise.resolve(null),
          };
          entry.promise = (async (): Promise<string | null> => {
            set((state) => patch(state, id, { reloading: true }));
            try {
              const result = await window.electronAPI.agent.reloadConversation(id);
              if (!result.ok) return result.error;
              const latest = get().conversations[id];
              // 在途中被删除：丢弃，不复活。代际已变（重新 spawn）：旧代 live 快照不得覆盖新代
              if (!latest || latest.generation !== before.generation) return null;
              set((state) => {
                const current = state.conversations[id];
                if (!current) return state;
                const next = applyConversationReload(current, id, result, entry.buffered);
                if (next === current) return state;
                const restored = hasAuthoritativeMessages(next.messages, next.priorGenerations);
                return patch(state, id, {
                  ...(next as Conversation),
                  ...(restored
                    ? { syncStalled: undefined, historyLoadFailed: undefined }
                    : current.syncStalled
                      ? { syncStalled: undefined }
                      : {}),
                });
              });
              return null;
            } catch (error) {
              return error instanceof Error ? error.message : String(error);
            } finally {
              reloadInFlight.delete(id);
              if (get().conversations[id]) {
                set((state) => patch(state, id, { reloading: undefined }));
              }
            }
          })();
          reloadInFlight.set(id, entry);
          return entry.promise;
        },

        async restartConversation(id) {
          const conversation = get().conversations[id];
          if (!conversation) return 'Conversation not found.';
          if (conversation.parentId || conversation.btwParentId) {
            return 'Only root conversations can be restarted.';
          }
          if (
            restartInFlight.has(id) ||
            conversation.status === 'running' ||
            conversation.spawning ||
            conversation.workspaceMigrating
          ) {
            return 'Wait for the conversation to finish before restarting.';
          }
          restartInFlight.add(id);
          try {
            if (conversation.started) {
              const released = await window.electronAPI.agent.release(id);
              if (!released.ok) return released.error ?? 'Failed to release session.';
              if (!get().conversations[id]) return null;
              set((state) => patch(state, id, { started: false, status: 'idle' }));
            }
            await get().resumeConversation(id);
            const resumed = get().conversations[id];
            if (!resumed || resumed.started || !resumed.sessionFile) return null;
            return resumed.error ?? 'The conversation model is unavailable with current settings.';
          } finally {
            restartInFlight.delete(id);
          }
        },

        async addImportedConversation(projectId, imported) {
          const id = await get().newConversation(projectId);
          if (!id) return null;
          set((state) =>
            patch(state, id, {
              title: imported.title || '[imported]',
              sessionFile: imported.sessionFile,
            })
          );
          return id;
        },

        setReasoning(id, enabled) {
          const conversation = get().conversations[id];
          if (!conversation) return;
          const resetPersistent =
            conversation.thinkingLevel === 'persistent' &&
            (!enabled || !conversation.reasoningEnabled);
          set((state) =>
            patch(state, id, {
              reasoningEnabled: enabled,
              ...(resetPersistent ? { thinkingLevel: 'medium' as const } : {}),
              ...(enabled ? {} : { resolvedThinkingLevel: undefined }),
            })
          );
          if (!conversation.parentId) {
            const settings = useSettingsStore.getState();
            if (settings.defaultModelFollowLast) settings.setDefaultReasoningEnabled(enabled);
          }
          // 已 spawn 的会话即时切换：worker 就地改 model.reasoning，下条请求生效
          if (conversation.started) {
            void window.electronAPI.agent.setReasoning(
              id,
              enabled,
              enabled ? (get().conversations[id].thinkingLevel ?? 'medium') : undefined
            );
          }
        },

        setThinking(id, level, remember = true) {
          const conversation = get().conversations[id];
          if (!conversation) return;
          const persistent = level === 'persistent';
          if (
            persistent &&
            (!useSettingsStore.getState().persistentModeEnabled ||
              !canUsePersistentMode(conversation))
          )
            return;
          set((state) =>
            patch(state, id, {
              thinkingLevel: level,
              ...(persistent ? { reasoningEnabled: true } : {}),
              resolvedThinkingLevel: undefined,
            })
          );
          if (remember && !persistent && !conversation.parentId) {
            const settings = useSettingsStore.getState();
            if (settings.defaultModelFollowLast) settings.setDefaultThinkingLevel(level);
          }
          if (conversation.started && conversation.reasoningEnabled) {
            void window.electronAPI.agent.setThinking(id, level);
          } else if (conversation.started && persistent) {
            void window.electronAPI.agent.setReasoning(id, true, level);
          }
        },

        setPreset(id, presetId) {
          const conversation = get().conversations[id];
          if (!conversation || conversation.presetId === presetId) return;
          set((state) => patch(state, id, { presetId }));
          if (
            !conversation.started ||
            conversation.parentId ||
            conversation.btwParentId ||
            conversation.driver === 'main'
          ) {
            return;
          }
          presetRestartPending.add(id);
          if (
            conversation.status === 'running' ||
            conversation.spawning ||
            conversation.workspaceMigrating ||
            conversation.compaction
          ) {
            return;
          }
          return reapplyPreset(id);
        },
        setModel(id, providerId, modelId) {
          const conversation = get().conversations[id];
          if (!conversation) return;
          const parentId = conversation.parentId ?? id;
          const parent = get().conversations[parentId];
          if (
            parent?.thinkingLevel === 'persistent' &&
            !persistentAvailable(parent, { providerId, modelId })
          ) {
            get().setThinking(parentId, 'medium', false);
          }
          set((state) =>
            patch(state, parentId, { lastProviderId: providerId, lastModelId: modelId })
          );
          useSettingsStore.getState().rememberDefaultModelFromSelection({ providerId, modelId });
          // 已启动的会话必须真正换掉 worker 里的模型：只改记忆会让选择器显示新模型
          // 而请求仍走旧 provider，且后续 @Agent 派发因 selection 对不上而被拒（issue #30）。
          if (get().conversations[parentId]?.started) {
            void window.electronAPI.agent.setModel(parentId, providerId, modelId).then((result) => {
              if (!result.ok && get().conversations[parentId]) {
                set((state) => patch(state, parentId, { error: result.error }));
              }
            });
          }
          const update = window.electronAPI.sourceAuthority
            .read()
            .then((projection) => {
              const authority = projection.conversations.find(
                (candidate) =>
                  candidate.conversationId === parentId && candidate.lifecycle !== 'ended'
              );
              if (!authority) return null;
              return window.electronAPI.sourceAuthority.updateConversationSelection({
                requestId: crypto.randomUUID(),
                conversationId: parentId,
                version: authority.version,
                selection: { providerId, modelId },
              });
            })
            .then((result) => {
              if (!result || result.accepted || !get().conversations[parentId]) return;
              set((state) => patch(state, parentId, { error: result.error }));
            })
            .finally(() => {
              if (pendingSelectionUpdates.get(parentId) === update) {
                pendingSelectionUpdates.delete(parentId);
              }
            });
          pendingSelectionUpdates.set(parentId, update);
        },

        setApprovalMode(id, mode) {
          const previous = get().conversations[id]?.approvalMode;
          set((state) => patch(state, id, { approvalMode: mode }));
          useSettingsStore.getState().setLastApprovalMode(mode);
          const conversation = get().conversations[id];
          if (conversation?.started) {
            void window.electronAPI.agent.setApprovalMode(id, mode).then((result) => {
              if (result && !result.ok) {
                set((state) => patch(state, id, { approvalMode: previous ?? 'full' }));
                if (previous) useSettingsStore.getState().setLastApprovalMode(previous);
              }
            });
          }
        },

        setAutoRejectApprovals(id, value) {
          const conversation = get().conversations[id];
          if (!conversation) return;
          const previous = conversation.autoRejectApprovals ?? false;
          if (previous === value) return;
          set((state) => patch(state, id, { autoRejectApprovals: value }));
          if (!conversation.started) return;
          void window.electronAPI.agent
            .setApprovalMode(id, conversation.approvalMode ?? 'full', value)
            .then((result) => {
              if (result && !result.ok) {
                set((state) => patch(state, id, { autoRejectApprovals: previous }));
              }
            });
        },

        setPlanMode(id, active) {
          const conversation = get().conversations[id];
          if (!conversation || conversation.parentId || conversation.btwParentId) return;
          if (active && !planToolEnabled(conversation.projectId)) return;
          const previous = conversation.planState;
          set((state) =>
            patch(state, id, { planState: { ...(previous ?? EMPTY_PLAN_STATE), active } })
          );
          if (!conversation.started) return;
          void window.electronAPI.agent.setPlanMode(id, active).then((result) => {
            if (result && !result.ok) set((state) => patch(state, id, { planState: previous }));
          });
        },

        async respondPlan(id, planId, action, feedback) {
          if (!get().conversations[id]?.started) await get().resumeConversation(id);
          if (!get().conversations[id]?.started) return 'session is not running';
          const result = await window.electronAPI.agent.respondPlan(id, {
            planId,
            action,
            ...(feedback ? { feedback } : {}),
          });
          return result.ok ? null : (result.error ?? 'plan response failed');
        },

        async abort(conversationId) {
          const id =
            conversationId ??
            (() => {
              const activeId = get().activeId;
              if (!activeId) return undefined;
              const activeTab = get().conversations[activeId]?.activeTabId;
              return activeTab && get().conversations[activeTab] ? activeTab : activeId;
            })();
          if (!id) return;
          const conversation = get().conversations[id];
          if (!conversation) return;
          missedLeaderFlushIds.delete(id);
          const waitingGoalUpstream = isUpstreamWaitingGoal(conversation.goal);
          const waitingSessionUpstream = isUpstreamWaitingSession(conversation);
          const waitingUpstream = waitingGoalUpstream || waitingSessionUpstream;
          if (!conversation.started && !waitingUpstream) return;
          // 停止 = 用户接管：本轮收束不再自动续跑，活动目标一并暂停（可手动恢复），在跑的子代理一并停掉
          // 只有在跑的轮次会回流收束来消费中断标记；空闲压缩中停止不置，否则标记残留吞掉下一轮
          const goal = conversation.goal;
          const pauseGoal = Boolean(goal && (goal.status === 'active' || waitingGoalUpstream));
          // 派出会话的目标归 Main：写回里的 goal 差量会被丢掉，暂停要走 goalAction
          const mainDriven = conversation.driver === 'main';
          if (mainDriven && pauseGoal) mainGoalAction(id, 'pause');
          set((state) =>
            patch(state, id, {
              ...(conversation.status === 'running' ? { abortRequested: true } : {}),
              ...(waitingSessionUpstream ? { upstreamRetry: undefined } : {}),
              ...(goal && pauseGoal && !mainDriven
                ? {
                    goal: {
                      ...goal,
                      status: 'paused' as const,
                      note: 'stopped by user',
                      retry: undefined,
                    },
                  }
                : {}),
            })
          );
          if (waitingUpstream) {
            void window.electronAPI.agent.cancelUpstreamWait?.(id);
          }
          if (!conversation.started) return;
          // 用户停止：一并停子代理、取消会话自己定的提醒
          await window.electronAPI.agent.abort(id, { stopSubagents: true, cancelReminders: true });
        },

        setGoal(conversationId, text) {
          const conversation = get().conversations[conversationId];
          if (!conversation || conversation.workspaceMigrating || !text.trim()) return;
          if (conversation.thinkingLevel === 'persistent')
            get().setThinking(conversationId, 'medium', false);
          if (conversation.driver === 'main') {
            mainGoalAction(conversationId, 'set', text.trim());
            return;
          }
          void window.electronAPI.agent.cancelUpstreamWait?.(conversationId);
          set((state) =>
            patch(state, conversationId, {
              goal: {
                text: text.trim(),
                status: 'active',
                autoTurns: 0,
                noProgressRuns: 0,
              },
            })
          );
          // kickoff:目标说明 + 终止工具指引;后续每轮收束由 continueGoal 续跑
          if (conversation.started && conversation.status === 'idle') {
            const kickoff = startGoalPrompt(text.trim());
            const deliveryId = crypto.randomUUID();
            set((state) =>
              patch(state, conversationId, {
                messages: [
                  ...state.conversations[conversationId].messages,
                  optimisticUserMessage(kickoff, undefined, deliveryId),
                ],
              })
            );
            void deliver(conversationId, kickoff, undefined, 'prompt', {
              deliveryId,
              restore: { kind: 'goal' },
            });
          }
        },

        pauseGoal(conversationId) {
          const conversation = get().conversations[conversationId];
          const goal = conversation?.goal;
          if (!goal) return;
          if (conversation.driver === 'main') {
            mainGoalAction(conversationId, 'pause');
            return;
          }
          void window.electronAPI.agent.cancelUpstreamWait?.(conversationId);
          set((state) =>
            patch(state, conversationId, {
              goal: { ...goal, status: 'paused', note: undefined, retry: undefined },
            })
          );
        },

        resumeGoal(conversationId) {
          if (get().conversations[conversationId]?.workspaceMigrating) return;
          const conversation = get().conversations[conversationId];
          const goal = conversation?.goal;
          if (!goal) return;
          if (conversation.driver === 'main') {
            mainGoalAction(conversationId, 'resume');
            return;
          }
          void window.electronAPI.agent.cancelUpstreamWait?.(conversationId);
          // 恢复即重置安全计数(与 pi-goal 的 guided review 语义一致:人已过目)
          set((state) =>
            patch(state, conversationId, {
              goal: {
                ...goal,
                status: 'active',
                note: undefined,
                retry: undefined,
                autoTurns: 0,
                noProgressRuns: 0,
              },
            })
          );
          if (conversation?.started && conversation.status === 'idle') {
            const text =
              `<goal-continuation>\nSession goal resumed: ${goal.text}\n` +
              'Continue working toward it (goal_complete / goal_blocked / goal_wait to stop).\n</goal-continuation>';
            const deliveryId = crypto.randomUUID();
            set((state) =>
              patch(state, conversationId, {
                messages: [
                  ...state.conversations[conversationId].messages,
                  optimisticUserMessage(text, undefined, deliveryId),
                ],
              })
            );
            void deliver(conversationId, text, undefined, 'prompt', {
              deliveryId,
              restore: { kind: 'goal' },
            });
          }
        },

        clearGoal(conversationId) {
          const conversation = get().conversations[conversationId];
          if (!conversation) return;
          void window.electronAPI.agent.cancelReminders?.(conversationId);
          useSessionRemindersStore.getState().replace(conversationId, []);
          if (conversation.driver === 'main') {
            mainGoalAction(conversationId, 'clear');
            return;
          }
          void window.electronAPI.agent.cancelUpstreamWait?.(conversationId);
          set((state) => patch(state, conversationId, { goal: undefined }));
        },

        cancelReminders(conversationId, reminderId) {
          const left = reminderId
            ? (useSessionRemindersStore.getState().byConversation[conversationId] ?? []).filter(
                (item) => item.id !== reminderId
              )
            : [];
          void cancelSessionReminder(conversationId, reminderId);
          // 没人再叫醒它：照旧显示 working 却一直空闲，如实暂停，用户点继续再跑
          if (left.length > 0 || !awaitingReminder.delete(conversationId)) return;
          if (get().conversations[conversationId]?.goal?.status === 'active') {
            get().pauseGoal(conversationId);
          }
        },

        async retryUpstreamNow(waiterId) {
          await window.electronAPI.agent.retryUpstreamNow?.(waiterId);
        },

        async cancelUpstreamWait(conversationId) {
          const conversation = get().conversations[conversationId];
          await window.electronAPI.agent.cancelUpstreamWait?.(conversationId);
          if (!conversation) return;
          const waitingGoal = isUpstreamWaitingGoal(conversation.goal);
          const waitingRegular = isUpstreamWaitingSession(conversation);
          if (!waitingGoal && !waitingRegular) return;
          if (conversation.driver === 'main' && waitingGoal) {
            mainGoalAction(conversationId, 'pause');
            return;
          }
          set((state) => {
            const latest = state.conversations[conversationId];
            if (!latest) return state;
            return patch(state, conversationId, {
              ...(isUpstreamWaitingSession(latest) ? { upstreamRetry: undefined } : {}),
              ...(isUpstreamWaitingGoal(latest.goal)
                ? {
                    goal: {
                      ...latest.goal,
                      status: 'paused' as const,
                      note: 'cancelled by user',
                      retry: undefined,
                    },
                  }
                : {}),
            });
          });
        },

        selectTab(parentId, tabId) {
          if (!get().conversations[parentId]) return;
          set((state) => patch(state, parentId, { activeTabId: tabId }));
          if (tabId && tabId !== parentId) void loadChildHistory(tabId);
        },

        focusSubagent(sessionId, agentId) {
          if (!get().conversations[sessionId]) return;
          // 插件手里只有 `<主会话>::<子会话>` 这种完整 id，TaskBar 认的是短 id
          const cut = agentId.indexOf('::');
          const short = cut >= 0 ? agentId.slice(cut + 2) : agentId;
          get().selectConversation(sessionId);
          set({ pendingAgentOpen: { sessionId, agentId: short } });
        },

        openChildRun(parentId, childId) {
          if (!get().conversations[parentId]) return;
          get().selectConversation(parentId);
          set({ pendingChildRun: { parentId, childId } });
        },

        async dismissCoworkerFromUI(parentId, coworkerId) {
          userDismissedCoworkers.add(coworkerId);
          const result = await window.electronAPI.agent.dismissCoworker(parentId, coworkerId, true);
          if (result.ok) return;
          userDismissedCoworkers.delete(coworkerId);
          const coworker = get().conversations[coworkerId];
          // 只兑底「worker/Main 侧本就没有实体」的死 tab（重启后未恢复）；
          // 活会话的 dismiss 失败不能静默吞 tab，否则 worker 侧会泄漏孤儿会话。
          if (!coworker || coworker.started || coworker.spawning) return;
          set((state) => {
            const parent = state.conversations[parentId];
            if (!parent) return state;
            const conversations = { ...state.conversations };
            delete conversations[coworkerId];
            conversations[parentId] = {
              ...parent,
              coworkerIds: (parent.coworkerIds ?? []).filter((id) => id !== coworkerId),
              activeTabId: parent.activeTabId === coworkerId ? undefined : parent.activeTabId,
            };
            forgetUnknownSessionClocks(conversations);
            return { conversations };
          });
          forgetCollapsedIfGone(get().conversations, coworkerId);
        },

        removeQueuedMessage(conversationId, messageId) {
          const wasHeld = isHeldQueued(get().conversations[conversationId], messageId);
          set((state) =>
            patch(state, conversationId, {
              queuedMessages: (state.conversations[conversationId]?.queuedMessages ?? []).filter(
                (message) => message.id !== messageId
              ),
            })
          );
          if (wasHeld) get().resumeHeldQueue(conversationId);
        },

        holdQueuedMessage(conversationId, messageId) {
          set((state) => {
            const conversation = state.conversations[conversationId];
            const queued = conversation?.queuedMessages;
            const item = queued?.find((message) => message.id === messageId);
            if (!queued || !item || item.held) return state;
            return patch(state, conversationId, {
              queuedMessages: queued.map((message) =>
                message.id === messageId ? { ...message, held: true } : message
              ),
            });
          });
        },

        releaseQueuedMessage(conversationId, messageId) {
          if (!isHeldQueued(get().conversations[conversationId], messageId)) return;
          set((state) =>
            patch(state, conversationId, {
              queuedMessages: (state.conversations[conversationId]?.queuedMessages ?? []).map(
                (message) => {
                  if (message.id !== messageId) return message;
                  const { held: _held, ...rest } = message;
                  return rest;
                }
              ),
            })
          );
          get().resumeHeldQueue(conversationId);
        },

        enqueueMessage(conversationId, text, images) {
          const conversation = get().conversations[conversationId];
          if (!conversation) return;
          if (!text && !images?.length) return;
          set((state) =>
            patch(state, conversationId, {
              queuedMessages: [
                ...(state.conversations[conversationId].queuedMessages ?? []),
                { id: crypto.randomUUID(), text, ...(images?.length ? { images } : {}) },
              ],
            })
          );
          // 手机按它看到的运行态入队，那一轮可能已在桌面收束
          get().pumpQueue(conversationId);
        },

        pumpQueue(conversationId) {
          if (isLeaderRenderer()) flushQueue(conversationId);
          else if (get().conversations[conversationId]?.status === 'idle') {
            missedLeaderFlushIds.add(conversationId);
          }
        },

        resumeHeldQueue(conversationId) {
          if (interruptedIds.has(conversationId)) return;
          if (!isLeaderRenderer()) {
            get().pumpQueue(conversationId);
            return;
          }
          // 已有投递在途、轮次还没起来：再泵就是并发 prompt，交给那一轮收束时泵
          const conversation = get().conversations[conversationId];
          if (
            conversation?.status !== 'idle' ||
            conversation.messages.some((message) => message.optimistic && !message.deliveryRejected)
          )
            return;
          if (!flushQueue(conversationId)) continueGoal(conversationId);
        },

        updateQueuedMessage(conversationId, messageId, text) {
          const wasHeld = isHeldQueued(get().conversations[conversationId], messageId);
          set((state) =>
            patch(state, conversationId, {
              queuedMessages: (state.conversations[conversationId]?.queuedMessages ?? []).map(
                (message) => {
                  if (message.id !== messageId) return message;
                  const { held: _held, ...rest } = message;
                  return { ...rest, text };
                }
              ),
            })
          );
          if (wasHeld) get().resumeHeldQueue(conversationId);
        },

        compact(conversationId, instructions, options) {
          const conversation = get().conversations[conversationId];
          if (!conversation) return;
          const t = (key: string) =>
            translate(normalizeLocale(useSettingsStore.getState().language), key);
          const toast = (toast: { type: 'info' | 'error'; title?: string; description: string }) =>
            void import('@/components/ui/toast')
              .then(({ addToast }) => addToast(toast))
              .catch(() => {});
          const blocked = !conversation.started
            ? 'Session not started yet — nothing to compact'
            : conversation.workspaceMigrating
              ? 'Workspace operation in progress — compact again when it finishes'
              : conversation.compaction === 'running'
                ? 'Compaction already in progress'
                : conversation.compaction === 'queued'
                  ? 'Compaction is queued and runs after this turn'
                  : undefined;
          if (blocked) {
            if (!options?.quiet) toast({ type: 'info', description: t(blocked) });
            return;
          }
          // Main 侧拒绝（会话已释放/换代、工作区锁）同样不能静默
          void window.electronAPI.agent.compact(conversationId, instructions).then((result) => {
            if (result.ok || options?.quiet) return;
            toast({
              type: 'error',
              title: t('Compaction failed'),
              description: result.error ?? '',
            });
          });
        },

        clearCompactionError(conversationId) {
          if (!get().conversations[conversationId]?.compactionError) return;
          set((state) => patch(state, conversationId, { compactionError: undefined }));
        },

        rewind(conversationId, anchor, restoreFiles) {
          const conversation = get().conversations[conversationId];
          if (
            !conversation ||
            conversation.historyOnly ||
            conversation.workspaceMigrating ||
            conversation.status === 'running'
          ) {
            return;
          }
          if (conversation.rewinding || conversation.restoringFiles) return;
          if (rewindInFlight.has(conversationId)) return;
          const target = resolveRewindTarget(conversation, anchor);
          if (!target) return;
          if (shouldSendRewindCommand(conversation)) {
            void dispatchRewind(conversationId, target, restoreFiles);
            return;
          }
          if (!conversation.started && !canWakeConversationForRewind(conversation)) return;
          rewindInFlight.add(conversationId);
          const sessionFile = conversation.sessionFile;
          void (async () => {
            try {
              if (!get().conversations[conversationId]?.started) {
                await get().resumeConversation(conversationId);
              }
              const phase = await waitForWorkerReady(conversationId, sessionFile);
              const after = get().conversations[conversationId];
              if (
                phase === 'ready' &&
                after &&
                shouldSendRewindCommand(after) &&
                after.sessionFile === sessionFile
              ) {
                const refreshedTarget = resolveRewindTarget(after, target.entryId);
                if (!refreshedTarget) return;
                await dispatchRewind(conversationId, refreshedTarget, restoreFiles);
                return;
              }
              if (after && !after.error && !after.worktreeMissing && phase === 'failed') {
                set((state) =>
                  patch(state, conversationId, {
                    error: 'Unable to restore this conversation for rewind.',
                  })
                );
              }
            } catch {
              return;
            } finally {
              rewindInFlight.delete(conversationId);
            }
          })();
        },

        async forkFromMessage(conversationId, turnIndexFromEnd) {
          if (!(await wakeForFork(conversationId))) return null;
          return forkConversation(get, set, conversationId, { turnIndexFromEnd });
        },

        async forkFromEntry(conversationId, entryId) {
          if (!(await wakeForFork(conversationId))) return null;
          return forkConversation(get, set, conversationId, { entryId });
        },

        async forkFromTurn(conversationId, turnKey) {
          const conversation = get().conversations[conversationId];
          const anchor = conversation && forkAnchorForTurnKey(conversation, turnKey);
          if (!anchor || !(await wakeForFork(conversationId))) return null;
          return forkConversation(get, set, conversationId, anchor);
        },

        retry(conversationId) {
          const conversation = get().conversations[conversationId];
          if (
            !conversation?.started ||
            conversation.spawning ||
            conversation.workspaceMigrating ||
            conversation.status === 'running'
          ) {
            return;
          }
          if (isUpstreamWaitingSession(conversation)) {
            void window.electronAPI.agent.cancelUpstreamWait?.(conversationId);
            set((state) =>
              state.conversations[conversationId]
                ? patch(state, conversationId, { upstreamRetry: undefined })
                : state
            );
          }
          void window.electronAPI.agent.retry(conversationId);
        },

        async retryInterrupted(conversationId) {
          const conversation = get().conversations[conversationId];
          if (!conversation || conversation.spawning || conversation.status === 'running') return;
          try {
            // 重启后会话是冷的：先按 jsonl 唤醒，等 worker ready 再续跑，否则 Main 会拒
            if (!conversation.started) await get().resumeConversation(conversationId);
            const phase = await waitForWorkerReady(conversationId, conversation.sessionFile);
            if (phase !== 'ready') return;
            if (get().conversations[conversationId]?.status === 'running') return;
            await window.electronAPI.agent.retry(conversationId, { unfinishedOnly: true });
          } catch {
            // 唤醒失败就保持中断提示，用户还能再点一次
          }
        },

        clearDraft(conversationId) {
          const conversation = get().conversations[conversationId];
          if (conversation?.draftText === undefined && conversation?.draftImages === undefined)
            return;
          set((state) =>
            patch(state, conversationId, {
              draftText: undefined,
              draftImages: undefined,
              draftAppend: undefined,
            })
          );
        },

        withdrawMessage(conversationId, target) {
          const live = get().conversations[conversationId];
          const unread =
            target.kind === 'delivery' && live?.status === 'running' && !withdrawBlocked(live)
              ? live.messages.find((item) => item.deliveryId === target.id)
              : undefined;
          if (canRequestWithdraw(unread)) {
            const mark = (withdrawRequested: boolean) =>
              set((state) => {
                const current = state.conversations[conversationId];
                if (!current) return state;
                return patch(state, conversationId, {
                  messages: current.messages.map((item) =>
                    item.optimistic && item.deliveryId === target.id
                      ? withdrawRequested
                        ? { ...item, withdrawRequested: true as const }
                        : (({ withdrawRequested: _, ...rest }) => rest)(item)
                      : item
                  ),
                });
              });
            mark(true);
            void window.electronAPI.agent
              .withdrawSteer(conversationId, target.id)
              .then((result) => {
                if (!result.ok) mark(false);
              });
            return;
          }
          const wasHeld = target.kind === 'queue' && isHeldQueued(live, target.id);
          set((state) => {
            const conversation = state.conversations[conversationId];
            if (!conversation || withdrawBlocked(conversation)) return state;
            const queued =
              target.kind === 'queue'
                ? conversation.queuedMessages?.find((item) => item.id === target.id)
                : undefined;
            const message =
              target.kind === 'delivery'
                ? conversation.messages.find((item) => item.deliveryId === target.id)
                : undefined;
            if (!queued && !canWithdrawMessage(message)) return state;
            const draft = queued ?? (message && extractRewindDraft([message], 0));
            if (!draft) return state;
            return patch(state, conversationId, {
              ...(queued
                ? {
                    queuedMessages: conversation.queuedMessages?.filter(
                      (item) => item.id !== target.id
                    ),
                  }
                : { messages: conversation.messages.filter((item) => item !== message) }),
              ...appendDraft(conversation, draft),
            });
          });
          const after = get().conversations[conversationId];
          if (wasHeld && !isHeldQueued(after, target.id)) get().resumeHeldQueue(conversationId);
        },

        resendMessage(conversationId, deliveryId) {
          const conversation = get().conversations[conversationId];
          const message = conversation?.messages.find((item) => item.deliveryId === deliveryId);
          if (
            !conversation ||
            !message ||
            withdrawBlocked(conversation) ||
            !canWithdrawMessage(message)
          )
            return;
          const queued = toQueuedMessage(message);
          set((state) =>
            patch(state, conversationId, {
              messages: state.conversations[conversationId].messages.filter(
                (item) => item !== message
              ),
              queuedMessages: [
                ...(state.conversations[conversationId].queuedMessages ?? []),
                queued,
              ],
            })
          );
          get().sendQueuedNow(conversationId, queued.id);
        },

        sendQueuedNow(conversationId, messageId) {
          const conversation = get().conversations[conversationId];
          const item = conversation?.queuedMessages?.find((message) => message.id === messageId);
          if (!conversation || conversation.workspaceMigrating || !item) return;
          if (conversation.compaction) return;
          // 正在编辑：编辑结束前不得执行旧文本
          if (item.held) return;
          // 待审批：这一轮停在等用户上，插话会绕过 flushQueue 的先进先出直接进那一轮，
          // 让排队顺序失效。审批结束前一律拒收（输入框的 steer 与队列「立即发送」共用这里）。
          if ((conversation.pendingApprovals ?? []).length > 0) return;
          const running = conversation.status === 'running';
          // 出队并乐观回显。optimistic 标记使其浮在权威消息之后：running 时 steer
          // 要到下一个循环边界才送达，期间当前轮的 assistant upsert 若按裸 index
          // 覆盖会把回显顶掉（消息凭空消失，轮次结束后又出现）。
          const deliveryId = crypto.randomUUID();
          set((state) =>
            patch(state, conversationId, {
              queuedMessages: (state.conversations[conversationId]?.queuedMessages ?? []).filter(
                (message) => message.id !== messageId
              ),
              messages: [
                ...state.conversations[conversationId].messages,
                optimisticUserMessage(item.text, item.images, deliveryId),
              ],
            })
          );
          // running 时 steer 插入当前轮
          void deliver(conversationId, item.text, item.images, running ? 'steer' : 'prompt', {
            deliveryId,
            restore: { kind: 'queue', item },
          });
        },

        redirectApproval(conversationId, text, images) {
          const conversation = get().conversations[conversationId];
          if (
            !conversation?.started ||
            conversation.status !== 'running' ||
            (conversation.pendingApprovals ?? []).length === 0 ||
            conversation.compaction ||
            withdrawBlocked(conversation) ||
            parseCompactCommand(text) ||
            /^\/(?:plan|goal)(?:\s|$)/.test(text.trim())
          )
            return false;
          const deliveryId = crypto.randomUUID();
          set((state) =>
            patch(state, conversationId, {
              lastUserPromptAt: Date.now(),
              messages: [
                ...state.conversations[conversationId].messages,
                optimisticUserMessage(text, images, deliveryId),
              ],
            })
          );
          void deliver(conversationId, text, images, 'steer', {
            deliveryId,
            restore: { kind: 'draft', text },
            redirectApprovals: true,
          });
          return true;
        },

        steerQueued(conversationId) {
          const conversation = get().conversations[conversationId];
          if (conversation?.status !== 'running') return;
          const next = conversation.queuedMessages?.find((item) => !item.held);
          if (next) get().sendQueuedNow(conversationId, next.id);
        },

        async interruptAndSendQueued(conversationId, messageId) {
          const conversation = get().conversations[conversationId];
          const item = conversation?.queuedMessages?.find((message) => message.id === messageId);
          if (!conversation?.started || conversation.workspaceMigrating || !item) return;
          // 正在编辑：编辑结束前不得执行旧文本
          if (item.held) return;
          const running = conversation.status === 'running';
          if (!running && !conversation.compaction) {
            get().sendQueuedNow(conversationId, messageId);
            return;
          }
          // 用户接管：中断本轮不自动续跑，活动目标一并暂停（与 abort 一致）。
          // 空闲压缩中（sendQueuedNow 会等压完）同样先中断压缩；没有轮次收束，不置中断标记
          const goal = conversation.goal;
          const mainDriven = conversation.driver === 'main';
          if (mainDriven && goal?.status === 'active') mainGoalAction(conversationId, 'pause');
          set((state) =>
            patch(state, conversationId, {
              ...(running ? { abortRequested: true } : {}),
              ...(goal?.status === 'active' && !mainDriven
                ? { goal: { ...goal, status: 'paused' as const, note: 'stopped by user' } }
                : {}),
            })
          );
          await window.electronAPI.agent.abort(conversationId);
          // 中断的轮次走 abortRequested 收口，不触发 flushQueue，需自行等到收束再投递
          await new Promise<void>((resolve) => {
            if (get().conversations[conversationId]?.status !== 'running') return resolve();
            const done = () => {
              clearTimeout(timer);
              unsubscribe();
              resolve();
            };
            const unsubscribe = useSessionsStore.subscribe((state) => {
              if (state.conversations[conversationId]?.status !== 'running') done();
            });
            const timer = setTimeout(done, 10_000);
          });
          // 等待期间用户可能改了这条：按最新内容发；还在编辑就留在队列里
          const settled = get().conversations[conversationId];
          const latest = settled?.queuedMessages?.find((message) => message.id === messageId);
          if (!settled?.started || settled.workspaceMigrating || !latest || latest.held) return;
          const deliveryId = crypto.randomUUID();
          set((state) =>
            patch(state, conversationId, {
              queuedMessages: (state.conversations[conversationId]?.queuedMessages ?? []).filter(
                (message) => message.id !== messageId
              ),
              messages: [
                ...state.conversations[conversationId].messages,
                optimisticUserMessage(latest.text, latest.images, deliveryId),
              ],
            })
          );
          void deliver(conversationId, latest.text, latest.images, 'prompt', {
            deliveryId,
            restore: { kind: 'queue', item: latest },
          });
        },

        async hireCoworker(parentId, name, agentType) {
          const parent = get().conversations[parentId];
          if (!parent?.started) return 'conversation not started';
          const trimmed = name.trim();
          const project = useSettingsStore
            .getState()
            .projects.find((entry) => entry.id === parent.projectId);
          const resolved =
            trimmed ||
            generateCoworkerName({
              description: parent.title,
              projectName: project ? projectDisplayName(project) : undefined,
              agentType,
              existingNames: existingCoworkerNames(get().conversations, parentId),
            });
          // 走 Main dispatch（与 Enso team.hire 同款守卫）；tab 建立与选中由
          // child-reserved 事件回流驱动，本地不预先造会话对象。
          const result = await window.electronAPI.agent.hireCoworker(parentId, resolved, agentType);
          return result.ok ? null : (result.error ?? 'hire failed');
        },
      };
    },
    {
      name: 'enso-conversations',
      version: SESSIONS_VERSION,
      migrate: (persisted, version) => migrateSessions(persisted, version) as SessionsState,
      // 存 settings.json（localStorage 按 origin 隔离，dev 与打包版会分家）
      // 读回带补丁序号，写回带确认号：Main 才能只合并本端的差量
      storage: createElectronPersistStorage<SessionsPersistSlice>({
        read: async () => {
          const { value, seq } = await window.electronAPI.settings.readConversations();
          resetConversationsAppliedSeq(seq);
          return (value as StorageValue<SessionsPersistSlice> | undefined) ?? null;
        },
        ackSeq: conversationsAppliedSeq,
        // 运行中每回合都在变的活跃时刻 / 计时 / 用量不再触发 2MB+ 整表写回，实质变化 1 秒内写出
        minIntervalMs: sessionsWriteIntervalMs,
      }),
      // 只存元数据：messages 由 worker snapshot 补回（刷新场景）；app 重启后拿不回则标结束
      partialize: (state) => cachedPartializeSessions(state),
      // 远程界面的当前会话不在共享补丁里，水合时用本机记住的值盖过磁盘，同时补齐省略的运行态默认集合
      merge: (persisted, current) =>
        mergeWithRememberedActive(
          current,
          hydratePersistedSessions(persisted),
          readCurrentRememberedActive()
        ),
      onRehydrateStorage: () => (_state, error) => {
        if (!error) {
          openPersistWriteGate('enso-conversations');
          armRemoteActiveMemory(useSessionsStore);
        }
        // 水合会用磁盘值盖掉内存，期间到达的补丁在这里补用，否则 Main 的插入永久丢失
        for (const patch of flushBufferedConversationsPatches()) {
          useSessionsStore.setState((state) => applySequencedConversationsPatch(state, patch));
        }
        // 清理父会话里已不存在对应支线会话的残留引用
        useSessionsStore.setState((state) => {
          const validIds = new Set(Object.keys(state.conversations));
          let changed = false;
          const conversations = { ...state.conversations };
          for (const [id, conv] of Object.entries(conversations)) {
            if (!conv.sideQuestionIds?.length) continue;
            const pruned = pruneDanglingSideQuestions(conv, validIds);
            const sameIds =
              (pruned.sideQuestionIds?.length ?? 0) === conv.sideQuestionIds.length &&
              (pruned.sideQuestionIds ?? []).every((v, i) => v === conv.sideQuestionIds?.[i]);
            if (!sameIds) {
              conversations[id] = { ...conv, ...pruned };
              changed = true;
            }
          }
          return changed ? { conversations } : state;
        });
        // 刷新时 worker 仍活着：只补当前正在看的会话正文。其它会话点开再 snapshot。
        const state = useSessionsStore.getState();
        const viewed = viewedFromState(state);
        if (viewed) {
          void hydrateParentHistoryTail(viewed);
        }
        void window.electronAPI.agent.requestSnapshot(
          undefined,
          viewed ? { bodySessionId: viewed } : undefined
        );
        armColdEvictTimer();
        void syncConversationAuthorityProjection()
          .then(() => useSessionsStore.getState().refreshWorktreeStatuses())
          .catch(() => {});
      },
    }
  )
);

installRemoteActiveMemory(useSessionsStore);

async function syncConversationAuthorityProjection(): Promise<void> {
  const authority = await readSharedSourceAuthority();
  const conversations = useSessionsStore.getState().conversations;
  const next = applyConversationAuthorityProjection(conversations, authority.conversations);
  if (next !== conversations) useSessionsStore.setState({ conversations: next });
}

window.electronAPI.sourceAuthority.onChanged((projection) => {
  noteSourceAuthorityProjection(projection);
  const conversations = useSessionsStore.getState().conversations;
  const next = applyConversationAuthorityProjection(conversations, projection.conversations);
  if (next !== conversations) useSessionsStore.setState({ conversations: next });
  const viewed = viewedFromState(useSessionsStore.getState());
  if (viewed) void ensurePriorGenerations(viewed);
});

const priorGenerationsInFlight = new Set<string>();
const priorGenerationsForceAgain = new Set<string>();

/**
 * 有旧代的根会话补齐跨代游标。正文若先由 worker 快照填上（或冷驱逐后热回来），尾窗补水不会跑，
 * priorGenerations 就一直缺、翻不到旧代。只看权威记录里有旧代的会话，普通会话不发 IPC。
 * force：换代后按权威记录整份重取（本地挪进旧代的只是已加载的那一截）。
 */
async function ensurePriorGenerations(conversationId: string, force = false): Promise<void> {
  const conversation = useSessionsStore.getState().conversations[conversationId];
  if (!conversation || conversation.parentId) return;
  if (!force && conversation.priorGenerations) return;
  const authority = peekSourceAuthority()?.conversations.find(
    (candidate) => candidate.conversationId === conversationId
  );
  if (!force && !authority?.previousSessionFiles?.length) return;
  const read = window.electronAPI.agent.readParentHistoryTail;
  if (!read) return;
  if (priorGenerationsInFlight.has(conversationId)) {
    // 在途的可能是换代前发出的普通补齐：换代的强制重取排到它之后
    if (force) priorGenerationsForceAgain.add(conversationId);
    return;
  }
  priorGenerationsInFlight.add(conversationId);
  try {
    const result = await read(conversationId);
    const priorGenerations = result.ok ? result.priorGenerations : undefined;
    if (!priorGenerations) return;
    useSessionsStore.setState((state) => {
      const current = state.conversations[conversationId];
      if (!current || current.parentId || (!force && current.priorGenerations)) return state;
      return patch(state, conversationId, { priorGenerations });
    });
  } catch {
    // 读不到旧代保持现状，下次切进来再试
  } finally {
    priorGenerationsInFlight.delete(conversationId);
    if (priorGenerationsForceAgain.delete(conversationId)) {
      void ensurePriorGenerations(conversationId, true);
    }
  }
}

useSettingsStore.subscribe((state, previous) => {
  if (state.persistentModeEnabled || !previous.persistentModeEnabled) return;
  const sessions = useSessionsStore.getState();
  for (const chat of Object.values(sessions.conversations)) {
    if (chat.thinkingLevel === 'persistent') sessions.setThinking(chat.id, 'medium', false);
  }
});

// 标题总结开关关闭：在飞与失败残留一起清掉，否则转圈/红叹号会在关闭后继续挂在侧栏
useSettingsStore.subscribe((state, previous) => {
  if (state.titleSummaryEnabled || !previous.titleSummaryEnabled) return;
  useSessionsStore.getState().clearTitleSummaryState();
});

// 上报「当前正在查看的会话」给 main：窗口聚焦时,只有正被查看的会话才抑制系统通知。
// tab 生效时以 tab（coworker/子会话）为准,与 sendActive 等处的解析口径一致。
let lastReportedViewedId: string | null = null;

async function hydrateParentHistoryTail(conversationId: string): Promise<void> {
  if (parentTailInFlight.has(conversationId)) {
    if (hasFreshParentTailInFlight(conversationId)) return;
    // 在途超时（如手机切后台丢响应或慢链路卡住）：放行并发再拉一次，避免永久卡在「正在读取历史…」
    parentTailInFlight.delete(conversationId);
    parentTailInFlightAt.delete(conversationId);
  }
  const current = useSessionsStore.getState().conversations[conversationId];
  if (
    !current ||
    current.parentId ||
    hasAuthoritativeMessages(current.messages, current.priorGenerations)
  )
    return;
  const read = window.electronAPI.agent.readParentHistoryTail;
  if (!read) return;
  const beforeGeneration = current.generation;
  const beforeSessionFile = current.sessionFile;
  const sameSessionGeneration = (latest: Conversation | undefined): latest is Conversation =>
    Boolean(
      latest &&
        !latest.parentId &&
        (beforeGeneration === undefined || latest.generation === beforeGeneration) &&
        (beforeSessionFile === undefined || latest.sessionFile === beforeSessionFile)
    );
  // 重新发读：上次的失败降级作废，回到「正在读取历史…」，避免拿着旧结论等这一次回包
  if (current.historyLoadFailed) {
    useSessionsStore.setState((state) =>
      state.conversations[conversationId]
        ? patch(state, conversationId, { historyLoadFailed: undefined })
        : state
    );
  }
  const attemptId = ++parentTailAttemptCounter;
  parentTailInFlight.add(conversationId);
  parentTailInFlightAt.set(conversationId, Date.now());
  parentTailLatestAttempt.set(conversationId, attemptId);
  try {
    const result = await read(conversationId);
    const hasPrior = Boolean(
      result.ok &&
        result.priorGenerations &&
        (result.priorGenerations.pages.length > 0 || result.priorGenerations.cursor !== null)
    );
    const latest = useSessionsStore.getState().conversations[conversationId];
    // 会话已删、已切换代际/文件、或已有权威正文：本次结果不再写回
    if (
      !sameSessionGeneration(latest) ||
      hasAuthoritativeMessages(latest.messages, latest.priorGenerations)
    ) {
      return;
    }
    // 读失败不是「没有历史」：置永久位会让会话变成静默空态，重挂载也不再重读
    if (!result.ok) {
      // 已被更新的尝试取代时，旧尝试迟到的失败不能打断在途重试
      if (parentTailLatestAttempt.get(conversationId) === attemptId) {
        markParentHistoryFailed(conversationId);
      }
      return;
    }
    if (result.messages.length === 0 && !hasPrior) {
      if (parentTailLatestAttempt.get(conversationId) === attemptId) {
        markParentHistoryAttempted(conversationId);
      }
      return;
    }
    const optimistic = latest.messages.filter((message) => message.optimistic);
    const tailBoundary = readSideQuestionBoundaryIndex(result.customEntries ?? []);
    useSessionsStore.setState({
      conversations: {
        ...useSessionsStore.getState().conversations,
        [conversationId]: {
          ...latest,
          messages: optimistic.length > 0 ? [...result.messages, ...optimistic] : result.messages,
          customEntries: result.customEntries ?? [],
          ...(tailBoundary !== undefined ? { btwBoundaryIndex: tailBoundary } : {}),
          historyBaseIndex: result.baseIndex > 0 ? result.baseIndex : undefined,
          ...(result.priorGenerations ? { priorGenerations: result.priorGenerations } : {}),
          ...(result.messages.length === 0 && hasPrior ? { historyLoadAttempted: true } : {}),
          // 晚到的读成功：降级标记一起作废，否则时间线停在空态直到用户切走再切回
          syncStalled: undefined,
          historyLoadFailed: undefined,
        },
      },
    });
  } catch {
    // 尾巴失败不挡 resume，但也不能当成「没有历史」：留可重试降级态，重挂载会重读
    const latest = useSessionsStore.getState().conversations[conversationId];
    if (
      parentTailLatestAttempt.get(conversationId) === attemptId &&
      sameSessionGeneration(latest) &&
      !hasAuthoritativeMessages(latest.messages, latest.priorGenerations)
    ) {
      markParentHistoryFailed(conversationId);
    }
  } finally {
    if (parentTailLatestAttempt.get(conversationId) === attemptId) {
      parentTailInFlight.delete(conversationId);
      parentTailInFlightAt.delete(conversationId);
    }
  }
}

/** 尾窗读不到就收口：否则 failed 会话会卡在 Preparing 永久转圈 */
function markParentHistoryAttempted(conversationId: string): void {
  useSessionsStore.setState((state) => {
    const conversation = state.conversations[conversationId];
    if (!conversation) return state;
    if (
      conversation.historyLoadAttempted &&
      !conversation.syncStalled &&
      !conversation.historyLoadFailed
    ) {
      return state;
    }
    return patch(state, conversationId, {
      historyLoadAttempted: true,
      syncStalled: undefined,
      historyLoadFailed: undefined,
    });
  });
}

/**
 * 尾窗读失败：降级成可重试空态（文案 + 重新同步），但不置 historyLoadAttempted。
 * 置了那次永久位就是静默且永久：普通空态、无文案无重试、重挂载也不重读。
 */
function markParentHistoryFailed(conversationId: string): void {
  useSessionsStore.setState((state) => {
    const conversation = state.conversations[conversationId];
    if (
      !conversation ||
      conversation.historyLoadAttempted ||
      hasAuthoritativeMessages(conversation.messages, conversation.priorGenerations)
    ) {
      return state;
    }
    if (conversation.historyLoadFailed && !conversation.syncStalled) return state;
    return patch(state, conversationId, { historyLoadFailed: true, syncStalled: undefined });
  });
}

// 远端乐观缓存秒出尾窗后，后台校对若拉到更新的尾窗则静默刷新（已被实时 worker 接管或已上翻旧页时不覆盖）
window.electronAPI?.agent?.onParentHistoryTailRefreshed?.((conversationId, result) => {
  const hasPrior = Boolean(
    result.ok &&
      result.priorGenerations &&
      (result.priorGenerations.pages.length > 0 || result.priorGenerations.cursor !== null)
  );
  if (!result.ok || (result.messages.length === 0 && !hasPrior)) return;
  const latest = useSessionsStore.getState().conversations[conversationId];
  if (!latest || latest.parentId) return;
  if (
    latest.started ||
    latest.lastSeq > 0 ||
    (latest.historyBaseIndex !== undefined && result.baseIndex > latest.historyBaseIndex)
  ) {
    // 正文归 worker / 已上翻页，但旧代只来自尾窗读：乐观缓存可能早于换代，仍以宿主新鲜值为准
    const priorGenerations = result.priorGenerations;
    if (priorGenerations) {
      useSessionsStore.setState((state) =>
        state.conversations[conversationId]
          ? patch(state, conversationId, { priorGenerations })
          : state
      );
    }
    return;
  }
  const optimistic = latest.messages.filter((message) => message.optimistic);
  const tailBoundary = readSideQuestionBoundaryIndex(result.customEntries ?? []);
  useSessionsStore.setState({
    conversations: {
      ...useSessionsStore.getState().conversations,
      [conversationId]: {
        ...latest,
        messages: optimistic.length > 0 ? [...result.messages, ...optimistic] : result.messages,
        customEntries: result.customEntries ?? [],
        ...(tailBoundary !== undefined ? { btwBoundaryIndex: tailBoundary } : {}),
        historyBaseIndex: result.baseIndex > 0 ? result.baseIndex : undefined,
        ...(result.priorGenerations ? { priorGenerations: result.priorGenerations } : {}),
        ...(result.messages.length === 0 && hasPrior ? { historyLoadAttempted: true } : {}),
        syncStalled: undefined,
        historyLoadFailed: undefined,
      },
    },
  });
});

function sweepColdMessages(current = useSessionsStore.getState()): void {
  const next = evictColdMessages(
    current.conversations,
    viewedFromState(current),
    lastViewedAt,
    Date.now(),
    MESSAGE_CACHE_TTL_MS,
    hotSessionIds(current.conversations)
  );
  if (next !== current.conversations) useSessionsStore.setState({ conversations: next });
}

function sweepExpiredStamps(current = useSessionsStore.getState()): void {
  const next = evictStampedColdMessages(
    current.conversations,
    viewedFromState(current),
    lastViewedAt,
    Date.now(),
    MESSAGE_CACHE_TTL_MS,
    hotSessionIds(current.conversations)
  );
  if (next !== current.conversations) useSessionsStore.setState({ conversations: next });
}

/** 只等待最早到期的离开时间。已过期的由 sweep 立刻清，不排 0 延迟以免空转。 */
function armColdEvictTimer(): void {
  if (evictTimer) clearTimeout(evictTimer);
  evictTimer = null;
  const current = useSessionsStore.getState();
  const delay = nextColdEvictDelay(
    lastViewedAt,
    viewedFromState(current),
    Date.now(),
    MESSAGE_CACHE_TTL_MS,
    hotSessionIds(current.conversations)
  );
  // 没有未来到期点时仍排一个满 TTL，清掉从未盖章的正文；0 表示刚扫过已过期项。
  const wait = delay !== null && delay > 0 ? delay : MESSAGE_CACHE_TTL_MS;
  evictTimer = setTimeout(() => {
    evictTimer = null;
    sweepColdMessages();
    armColdEvictTimer();
  }, wait);
  evictTimer.unref?.();
}

/**
 * 正在看的会话在「已在看」期间才转入待补水（spawn 完成的 parent-ready、全量快照标存活、
 * 补丁带来 sessionFile）时，切换触发器不会再跑，Preparing 会永久转圈。这里补一次尾窗读：
 * 读空/失败由 historyLoadAttempted 收口。乐观回显或生成中交给 worker 事件流，避免尾窗与回显重叠。
 */
function hydrateViewedOnTransition(conversationId: string, conversation: Conversation): void {
  if (
    conversation.parentId ||
    conversation.syncStalled ||
    conversation.historyLoadFailed ||
    conversation.status === 'running' ||
    conversation.messages.length > 0 ||
    hasFreshParentTailInFlight(conversationId) ||
    !needsHistoryHydration(conversation)
  ) {
    return;
  }
  void hydrateParentHistoryTail(conversationId);
}

let preparingStallTimer: ReturnType<typeof setTimeout> | null = null;
let preparingStallId: string | null = null;
let preparingAutoRetryTimer: ReturnType<typeof setTimeout> | null = null;

/** 只看空正文的非生成态准备：这正是 Preparing 占满时间线的情形 */
function isPreparingStallCandidate(conversation: Conversation): boolean {
  return (
    !conversation.syncStalled &&
    conversation.messages.length === 0 &&
    chatTimelineActivity(conversation) === 'loading'
  );
}

/**
 * 生成态但没有任何正文：时间线同样显示「正在读取历史…」，但尾窗/快照回包若在远程链路
 * 切后台、切链时丢了，只有切走再切回才会重拉。这里只做静默自动重拉，不降级为空态。
 */
function isRunningEmptyCandidate(conversation: Conversation): boolean {
  return (
    !conversation.syncStalled &&
    !conversation.queuedStart &&
    conversation.status === 'running' &&
    conversation.messages.length === 0
  );
}

type PreparingPhase = 'loading' | 'running' | 'stalled';

/**
 * 空正文待补水的三种态。降级（syncStalled）仍留在候选里：超时只该是「等不动了」，
 * 不该是终态，晚到的读或下一次重拉还能把它救回来。读失败（historyLoadFailed）有明确
 * 答复，不留在候选里，否则会对「文件不存在」这类答复无限重拉。
 */
function preparingPhase(conversation: Conversation): PreparingPhase | null {
  if (hasAuthoritativeMessages(conversation.messages, conversation.priorGenerations)) {
    return null;
  }
  if (conversation.historyLoadFailed) return null;
  if (conversation.syncStalled) {
    // 只有确有待补水尾窗的父会话才在降级后 6s 续拉；spawn 卡住、子会话或已收口空历史不再空转定时器
    return !conversation.parentId && needsHistoryHydration(conversation) ? 'stalled' : null;
  }
  if (isPreparingStallCandidate(conversation)) return 'loading';
  if (isRunningEmptyCandidate(conversation)) return 'running';
  return null;
}

/**
 * 尾窗自动重拉：挂住的读没有「settle 一次就够」的道理，只武装一次的话链路抖一下
 * 就要用户切走再切回。每一次到点只要还在候选里就继续续拉，直到有答复。
 */
function armParentTailAutoRetry(candidate: string, repeat: boolean): void {
  if (preparingAutoRetryTimer) clearTimeout(preparingAutoRetryTimer);
  preparingAutoRetryTimer = setTimeout(() => {
    preparingAutoRetryTimer = null;
    const current = useSessionsStore.getState();
    const latest = current.conversations[candidate];
    const phase = latest ? preparingPhase(latest) : null;
    if (viewedFromState(current) !== candidate || !latest || phase === null) return;
    if (!latest.parentId && needsHistoryHydration(latest)) {
      parentTailInFlight.delete(candidate);
      parentTailInFlightAt.delete(candidate);
      void hydrateParentHistoryTail(candidate);
    }
    // 降级后只续拉 jsonl 尾窗（幂等、便宜）；快照在降级前已要过一次，不再按 6s 轮询 worker
    if (phase !== 'stalled' && needsWorkerSnapshot(latest)) {
      void window.electronAPI.agent.requestSnapshot(candidate);
    }
    if (repeat && !preparingAutoRetryTimer) {
      const after = useSessionsStore.getState();
      const afterLatest = after.conversations[candidate];
      if (
        viewedFromState(after) === candidate &&
        afterLatest &&
        preparingPhase(afterLatest) !== null
      ) {
        armParentTailAutoRetry(candidate, true);
      }
    }
  }, PARENT_TAIL_RETRY_MS);
}

/** 兜底：准备超时降级为空态 + 重试；生成态（running）空正文只自动重拉、不降级 */
function watchPreparingStall(state: SessionsState, viewed: string | null): void {
  const conversation = viewed ? state.conversations[viewed] : undefined;
  const phase = conversation ? preparingPhase(conversation) : null;
  const candidate = viewed && phase ? viewed : null;
  const key = candidate ? `${candidate}\0${phase}` : null;
  if (key === preparingStallId) return;
  if (preparingStallTimer) clearTimeout(preparingStallTimer);
  if (preparingAutoRetryTimer) clearTimeout(preparingAutoRetryTimer);
  preparingStallTimer = null;
  preparingAutoRetryTimer = null;
  preparingStallId = key;
  if (!candidate) return;
  // 6s 仍在准备且没正文：自动清掉可能挂死的尾窗去重位并静默补拉尾窗 + 快照，
  // 等价于用户手动切走再切回，避免远程链路切后台恢复后一直停在「正在读取历史…」。
  // 挂住（无答复）就一轮轮续拉到底；生成态只是补一次快照，不做长期重拉。
  armParentTailAutoRetry(candidate, phase !== 'running');
  if (phase !== 'loading') return;
  preparingStallTimer = setTimeout(() => {
    preparingStallTimer = null;
    const current = useSessionsStore.getState();
    const latest = current.conversations[candidate];
    if (viewedFromState(current) !== candidate || !latest || preparingPhase(latest) !== 'loading') {
      preparingStallId = null;
      return;
    }
    // 挂住的尾窗读（远程隧道断线）不能继续占着去重位，否则重试也被吞掉
    parentTailInFlight.delete(candidate);
    parentTailInFlightAt.delete(candidate);
    useSessionsStore.setState((s) => patch(s, candidate, { syncStalled: true }));
  }, PREPARING_STALL_MS);
}

useSessionsStore.subscribe((state) => {
  for (const id of parentTailInFlight) {
    if (!state.conversations[id]) {
      parentTailInFlight.delete(id);
      parentTailInFlightAt.delete(id);
      parentTailLatestAttempt.delete(id);
    }
  }
  const viewed = viewedFromState(state);
  watchPreparingStall(state, viewed);
  if (viewed === lastReportedViewedId) {
    const conversation = viewed ? state.conversations[viewed] : undefined;
    if (viewed && conversation) hydrateViewedOnTransition(viewed, conversation);
    return;
  }
  const previousViewedId = lastReportedViewedId;
  lastReportedViewedId = viewed;
  window.electronAPI.agent.setViewedSession?.(viewed);
  stampViewDeparture(lastViewedAt, previousViewedId, viewed, Date.now());
  const conversation = viewed ? state.conversations[viewed] : undefined;
  if (viewed && conversation) {
    // 历史补水不受 failed 门控：红字与历史同屏，而不是只剩红字
    if (conversation.parentId) loadViewedChildHistory(viewed);
    else if (needsHistoryHydration(conversation)) void hydrateParentHistoryTail(viewed);
    else void ensurePriorGenerations(viewed);
    // worker 若还持有，快照比尾窗完整（审批 / 进行中轮次）；回空则由 sessionId 路由收回 started
    if (needsWorkerSnapshot(conversation)) void window.electronAPI.agent.requestSnapshot(viewed);
  }
  // 切 tab 不能把更早离开、已经过 TTL 的正文再留一个满 TTL。
  // 没盖过章的不在这次清：同一次 set 可能刚写入，留给定时全量清。
  sweepExpiredStamps(state);
  armColdEvictTimer();
});

/**
 * 开在屏幕上的会话被清掉 historyLoadAttempted 后不会再有「打开」动作来触发重读，时间线会一直显示
 * 「正在读取历史…」。这里补读一次；两条读路径各自去重，与切换触发器撞上也不会重复发读。
 */
useSessionsStore.subscribe((state, previous) => {
  const reread = (id: string) => {
    const conversation = state.conversations[id];
    if (!conversation || conversation.historyLoadAttempted) return;
    if (!previous.conversations[id]?.historyLoadAttempted) return;
    if (conversation.parentId) loadViewedChildHistory(id);
    else hydrateViewedOnTransition(id, conversation);
  };
  const viewed = viewedFromState(state);
  if (viewed) reread(viewed);
  for (const id of peekedIds.keys()) reread(id);
});

/**
 * 不切换会话地旁观一条会话（秘书弹窗）：期间正文保热、实时事件照常落地，
 * 打开时按「切进来」的口径补历史与快照。返回释放函数，释放时按离开盖章。
 * readOnly（已归档）只读 jsonl 历史，不向 worker 要快照。
 */
export function peekConversation(
  conversationId: string,
  options?: { readOnly?: boolean }
): () => void {
  peekedIds.set(conversationId, (peekedIds.get(conversationId) ?? 0) + 1);
  const state = useSessionsStore.getState();
  const conversation = state.conversations[conversationId];
  if (conversation && viewedFromState(state) !== conversationId) {
    if (conversation.parentId) loadViewedChildHistory(conversationId);
    else if (needsHistoryHydration(conversation)) void hydrateParentHistoryTail(conversationId);
    else void ensurePriorGenerations(conversationId);
    if (!options?.readOnly && needsWorkerSnapshot(conversation))
      void window.electronAPI.agent.requestSnapshot(conversationId);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (peekedIds.get(conversationId) ?? 1) - 1;
    if (left > 0) peekedIds.set(conversationId, left);
    else peekedIds.delete(conversationId);
    if (viewedFromState(useSessionsStore.getState()) !== conversationId)
      lastViewedAt[conversationId] = Date.now();
    armColdEvictTimer();
  };
}

const localForkTargets = new Set<string>();
const promotedForkWaiters = new Map<
  string,
  {
    resolve: (res: { ok: true; conversationId: string } | { ok: false; error: string }) => void;
    title: string;
    promotedNote: string;
    draftText?: string;
    draftImages?: AttachedImage[];
  }
>();

async function forkConversation(
  get: () => {
    conversations: Record<string, Conversation>;
    newConversation: (
      projectId: string,
      options?: { forkedFrom?: { conversationId: string; entryId: string } }
    ) => Promise<string | null>;
    removeConversation: (id: string) => void;
  },
  _set: unknown,
  sourceId: string,
  anchor: { entryId: string } | { turnIndexFromEnd: number },
  onTargetCreated?: (targetId: string) => void
): Promise<string | null> {
  const source = get().conversations[sourceId];
  if (
    !source?.started ||
    source.spawning ||
    (source.status !== 'idle' && source.status !== 'running') ||
    source.parentId ||
    source.historyOnly ||
    forkDepth(get().conversations, sourceId) >= MAX_FORK_DEPTH
  ) {
    return null;
  }
  if (source.status === 'running' && forkAnchorIsOpenTurn(source.messages, anchor)) return null;
  const authoritySourceId = source.btwParentId ?? source.id;
  const targetId = await get().newConversation(source.projectId, {
    forkedFrom: {
      conversationId: authoritySourceId,
      entryId: 'entryId' in anchor ? anchor.entryId : `turn:${anchor.turnIndexFromEnd}`,
    },
  });
  if (!targetId) return null;
  // 新分叉会话从干净状态开始；若目标 id 以前留下过折叠桶，先清掉，避免旧轮次覆盖带进新会话
  useTurnCollapseStore.getState().forgetConversation(targetId);
  localForkTargets.add(targetId);
  onTargetCreated?.(targetId);
  const result = await window.electronAPI.agent.fork(sourceId, targetId, anchor);
  if (!result.ok) {
    localForkTargets.delete(targetId);
    promotedForkWaiters.delete(targetId);
    get().removeConversation(targetId);
    return null;
  }
  return targetId;
}

/**
 * 别的界面（PWA 完整模式）排的消息经写回到达，可能晚于本轮收束：有新排队项的会话补泵一次，
 * held 项在别处结束编辑或被删的接着泵。只改字/删条不泵，中断后留着的队列照旧等用户处理。
 */
function pumpArrivedQueues(before: Record<string, Conversation>, ids: string[]): void {
  const after = useSessionsStore.getState().conversations;
  for (const id of ids) {
    const known = new Set((before[id]?.queuedMessages ?? []).map((item) => item.id));
    if (after[id]?.queuedMessages?.some((item) => !known.has(item.id))) {
      useSessionsStore.getState().pumpQueue(id);
    } else if (
      before[id]?.queuedMessages?.some((item) => item.held && !isHeldQueued(after[id], item.id))
    ) {
      useSessionsStore.getState().resumeHeldQueue(id);
    }
  }
}

window.electronAPI.settings?.onConversationsPatch?.((value) => {
  const remotePatch = queueConversationsPatch(value);
  if (!remotePatch) return;
  const before = useSessionsStore.getState().conversations;
  useSessionsStore.setState((state) => applySequencedConversationsPatch(state, remotePatch));
  pumpArrivedQueues(before, Object.keys(remotePatch.upserts));
});

// 写回被 Main 拒收：重读磁盘并把磁盘行补回内存，之后的写回以这份磁盘值为基线
window.electronAPI.settings?.onConversationsResync?.(() => {
  void window.electronAPI.settings
    .readConversations()
    .then(({ value, seq }) => {
      resetConversationsAppliedSeq(seq);
      const before = useSessionsStore.getState().conversations;
      useSessionsStore.setState((state) => resyncConversationsState(state, value));
      pumpArrivedQueues(before, Object.keys(useSessionsStore.getState().conversations));
    })
    .catch(() => {});
});
