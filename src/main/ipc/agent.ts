import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { app, ipcMain, powerMonitor, type RendererContents } from '@platform';
import { browserSessionKey } from '@shared/bots/browser';
import { type ChildSessionIdentity, isUuid, type SessionIdentity } from '@shared/builtinAgents';
import { conversationCwd } from '@shared/conversationCwd';
import type { InterruptedTurn } from '@shared/exitInterrupt';
import type { PluginSessionStatus, SessionStatusPayload } from '@shared/extensionPlugins/events';
import { normalizeLocale } from '@shared/i18n';
import { type PersistedPairConversation, planPairResume } from '@shared/pair/headlessResume';
import { treeWorkRunning } from '@shared/pair/sessionActivity';
import { isPlanFeedbackTooLong, PLAN_FEEDBACK_TOO_LONG_ERROR } from '@shared/planMode';
import { providerKeyFor } from '@shared/providers/providerKey';
import {
  isValidReminderId,
  parseReminderDraft,
  REMINDER_MAX_PER_OWNER,
  type ReminderDraft,
  reminderDraftError,
  type SessionReminder,
} from '@shared/reminders';
import { projectSafeJournal } from '@shared/safeJournalProjection';
import { appendInboundImageLines } from '@shared/secretary/inboundImages';
import { resolveSecretaryOps, type SecretaryOp } from '@shared/secretary/tools';
import { messageByteSize } from '@shared/snapshotTail';
import { resolveSshTarget } from '@shared/ssh';
import {
  isValidTaskId,
  type TaskLogReadMode,
  type TaskLogReadRequest,
  type TaskLogReadResult,
  type TaskLogSearchRequest,
  type TaskLogSearchResult,
} from '@shared/taskLog';
import { readTaskLogPage, searchTaskLogFile } from '@shared/taskLogFile';
import {
  cleanToolBatchLabel,
  TOOL_BATCH_LABEL_SYSTEM_PROMPT,
  type ToolBatchDigest,
  toolBatchLabelPrompt,
} from '@shared/toolBatchLabel';
import {
  type AgentActionResult,
  type AgentControlContext,
  type AgentControlToolResponse,
  type AgentRemoteConfig,
  type AgentRunProgress,
  type AgentSessionCustomEntry,
  type AgentSpawnRequest,
  type AgentWorkerEvent,
  type ApprovalMode,
  type AttachedImage,
  type ChildHistoryResult,
  type ChildRunListResult,
  type ConversationReloadResult,
  DUPLICATE_QUEUED_DELIVERY,
  isApprovalDecision,
  isDeliveryId,
  type McpStatusPush,
  type MemoryOp,
  type ParentHistoryTailResult,
  type PriorGenerationCursor,
  type PriorGenerationPageResult,
  type PriorGenerationsState,
  type ProjectedMessage,
  parseAgentCommand,
  parseConversationAuthorityRequest,
  parseCreateConversationAuthorityRequest,
  parseSetConversationMemoryHiddenRequest,
  parseTitleSummaryInput,
  parseUpdateConversationSelectionRequest,
  type RendererAgentEvent,
  type SpawnModelConfig,
  STALE_SESSION_ERROR,
  TASK_KEEP_REASON_MAX,
  type ThinkingLevel,
  type TitleSummaryInput,
  type WorkerExitedEvent,
} from '@shared/types/agent';
import {
  APPROVAL_MODES,
  isSessionThinkingLevel,
  type SessionThinkingLevel,
  THINKING_LEVELS,
} from '@shared/types/agentConstants';
import { DELEGATION_NOTE_MAX, parseTaskCheck } from '@shared/types/bot';
import {
  effectiveSubagentAllowedModes,
  projectDisabledBuiltinTools,
  resolveDisabledBuiltinTools,
} from '@shared/types/builtinTools';
import { IPC_CHANNELS } from '@shared/types/ipc';
import {
  parseAgentDispatchRequest,
  parseParentModelSelectionRequest,
  parseParentSourceBindingRequest,
} from '@shared/types/mentions';
import type { SecretaryProfile, SecretaryToolDescriptor } from '@shared/types/secretary';
import {
  classifyUpstreamError,
  type GoalUpstreamRetry,
  type ProviderHealthSnapshot,
} from '@shared/upstreamRecovery';
import { EnsoSafeJournal } from '../../agent/ensoSafeJournal';
import { isSecretFilePath, isUnderSecretDirectory } from '../../agent/protectedActions';
import { titleSummaryTimeoutMs } from '../../agent/titleSummary';
import { ActiveConversationRegistry } from '../services/activeConversationRegistry';
import { AgentDispatchService } from '../services/agentDispatchService';
import {
  abortRetrySession,
  abortSession,
  agentTypeRegistrySnapshot,
  appendSessionCustomEntry,
  backgroundForegroundTool,
  clearSessionReminders,
  compactSession,
  completeText,
  dismissChildSession,
  dismissCoworkerSession,
  fireSessionReminders,
  forgetParentToolProfile,
  forkSession,
  isAgentWorkerReady,
  keepBackgroundTask,
  pauseSessionReminder,
  promptChildSession,
  promptSession,
  providersFromSettings,
  readSettingsState,
  registerPluginSessionBridge,
  releaseParentSession,
  releaseParentSessionIfIdle,
  reloadSession,
  rememberRestorableSpawn,
  requestSnapshot,
  resolveAgentTypeSpawnConfig,
  resolveModelSelection,
  resolveSubagentModelSelection,
  resolveSubagentRequestBudget,
  respondApproval,
  respondAsk,
  resumeCoworkerSession,
  resumesAfterQuit,
  retrySession,
  rewindSession,
  rotateSession,
  runSessionReminderNow,
  saveSessionReminder,
  sendAgentCommand,
  sendBrowserResultToSession,
  sendComputerResultToSession,
  sendDelegationResultToSession,
  sendMemoryResultToSession,
  sendPluginInterceptResultToSession,
  sendPluginToolProgressToSession,
  sendPluginToolResultToSession,
  sendSecretaryResultToSession,
  setAgentEventListener,
  setPinnedSessions,
  setSessionApprovalMode,
  setSessionAskRelay,
  setSessionModel,
  setSessionReasoning,
  setSessionSystemPrompt,
  setSessionThinking,
  spawnChildSession,
  spawnSession,
  steerSession,
  stopBackgroundTask,
  stopSubagent,
  stopWorkflow,
  summarizeConversationTitle,
  withdrawSteerSession,
} from '../services/agentHost';
import { fileAgentRunLedger } from '../services/agentRunLedger';
import { validateAgentRun } from '../services/agentRunValidation';
import { AgentService } from '../services/agentService';
import { backgroundTaskStates, type ObservedTask } from '../services/backgroundTaskTracker';
import { HumanRequestTimeouts } from '../services/bots/humanRequestTimeouts';
import { readBotSessionMessages } from '../services/bots/sessionMessages';
import {
  pickBrowserFileRoot,
  resolveLocalCwdForBrowser,
  setBrowserFileRootResolver,
} from '../services/browserFileRoot';
import type { BrowserActor } from '../services/browserTabClaims';
import {
  externalizeAgentEvent,
  externalizePriorGenerationEntries,
  externalizeProjectedImages,
} from '../services/chatImageCache';
import { listChildRuns, resolveChildRunFile } from '../services/childRunCatalog';
import {
  CONVERSATION_UNAVAILABLE,
  type ColdRestartPlan,
  coldRestartChildren,
  coldResumeReady,
  failColdResume,
  wakeColdRestartOwners,
  wakeColdRestartSession,
} from '../services/coldRestart';
import { reloadConversation } from '../services/conversationReload';
import { mentionSearchRoot, spawnCwdFromAuthority } from '../services/conversationSpawnCwd';
import { getDemandThreadRouter } from '../services/demandThreadRouter';
import {
  demandRequesterIsOwner,
  getDemandThreadStore,
  peekDemandThreadStore,
  releaseReassignedDemandClaims,
  setDemandOwnerResolver,
  setDemandSessionReassignedHook,
} from '../services/demandThreads';
import { notifyDesktop, sessionDesktop } from '../services/desktopHooks';
import {
  peekEventClaimStore,
  setClaimSessionProtectedCheck,
  setPreferredClaimOwnerResolver,
} from '../services/eventClaims';
import { takeInterruptedTurns } from '../services/exitInterruptHost';
import { exitInterruptionOf } from '../services/exitWindow';
import {
  getExtensionPlugins,
  peekExtensionPlugins,
  pluginOwnerBindings,
  setPluginAskAnswerer,
  setPluginPhonePush,
  setPluginProjectRemoteProbe,
  setPluginSessionDirectory,
  setPluginSessionKindProbe,
  setPluginSessionResume,
} from '../services/extensionPlugins';
import { PluginApprovalEvents } from '../services/extensionPlugins/approvalEvents';
import { resolvePluginInjectDelivery } from '../services/extensionPlugins/injectTrust';
import {
  pluginAskEvent,
  SessionStateTracker,
  turnEndSessionId,
} from '../services/extensionPlugins/sessionState';
import { listAllSessions, listProjectSessions } from '../services/extensionPlugins/sessions';
import { resolveExternalRevealTarget, sessionWrittenPaths } from '../services/externalFileReveal';
import { searchFiles } from '../services/fileSearch';
import { resolveLocalUnderCwd } from '../services/filesWorkspace';
import { setSecretaryReportResolver } from '../services/localImageProtocol';
import { clearMcpStatuses, recordMcpStatus } from '../services/mcpStatusCache';
import { type Complete, redactSecrets } from '../services/memory/distill';
import { distillSpaceId, memorySpaceContext, secretaryProjectIds } from '../services/memory/space';
import {
  configureMemoryDistill,
  forgetMemorySession,
  getMemoryV2Service,
  invokeMemory,
  rootSessionId,
  scheduleMemoryDistill,
  setMemoryHiddenSessionKeysProvider,
  setMemoryProjectRootResolver,
  setMemorySessionFilesResolver,
} from '../services/memoryHost';
import { readStoredOauthCredentialKeys } from '../services/oauthProviders';
import {
  forwardAgentEvent,
  notePairPowerSubagents,
  pushToBackgroundPhones,
  setPairPushContext,
} from '../services/pairHost';
import {
  configurePairSessionHost,
  handlePairHeadlessAgentEvent,
  resetStallBeatsForSystemResume,
} from '../services/pairSessionHost';
import { claimQueuedDelivery, releaseQueuedDelivery } from '../services/queuedDeliveryLedger';
import { planReminderWake, reminderResumeFromAuthority } from '../services/reminderWake';
import { remoteCandidates } from '../services/remoteModels';
import { webContentsOrRemote } from '../services/remoteRenderer/lookup';
import { broadcastToRenderers, isMainRenderer } from '../services/renderers';
import type { RestartManifestEntry } from '../services/restartManifest';
import { materializeBuiltinSkills } from '../services/secretary/builtinSkills';
import { ContactStore, hasContactRoutes } from '../services/secretary/contact/store';
import { secretaryToolDescriptors, secretaryToolsDir } from '../services/secretary/customTools';
import { forgetDispatchSession, notifySecretaryChanged } from '../services/secretary/dispatch';
import {
  secretaryContextGenerationsEnabled,
  secretaryEnabled,
} from '../services/secretary/enabled';
import { unfollowTargetEverywhere } from '../services/secretary/following';
import { isSecretaryConversation, isSecretaryProject } from '../services/secretary/identity';
import {
  getSecretaryImageStore,
  SecretaryImageStore,
  secretaryImagesRoot,
  sessionFileReferences,
  setSecretaryImageStore,
} from '../services/secretary/inboundImages';
import { turnRestriction } from '../services/secretary/peers';
import { buildSecretarySystemPrompt } from '../services/secretary/prompt';
import {
  getSecretaryReportStore,
  reportImageRoots,
  SecretaryReportStore,
  secretaryReportsRoot,
  setSecretaryReportStore,
} from '../services/secretary/reportImages';
import {
  ensureSecretaryProjects,
  type SecretaryContext,
  secretaryContext,
  secretaryContexts,
  secretaryIdOfConversation,
  secretaryIdOfProject,
} from '../services/secretary/secretaries';
import { secretarySkillDirs, secretarySkillsDir } from '../services/secretary/skills';
import { SecretaryStore } from '../services/secretary/store';
import { invokeSecretaryOp } from '../services/secretary/tools';
import {
  ACTIVITY_LIMIT_DEFAULT,
  ACTIVITY_LIMIT_MAX,
  projectSessionActivity,
  type SessionToolActivity,
} from '../services/sessionActivity';
import { removeConversationSessionFiles } from '../services/sessionFileCleanup';
import { createFileMemo } from '../services/sessionHistoryCache';
import {
  projectSessionHistoryStats,
  type SessionHistoryStats,
} from '../services/sessionHistoryStats';
import {
  displayMessages,
  extractSessionCustomEntries,
  filterHistoryCustomEntries,
  findHistoryMessage,
  type HistoryProjectionOptions,
  projectAll,
  projectWindow,
  readPriorGenerationPageFromFiles,
  resolveParentHistoryFile,
} from '../services/sessionHistoryTail';
import {
  importExternalSession,
  listExternalSessions,
  readExternalSession,
} from '../services/sessionImport';
import { setSessionMuteOverride } from '../services/sessionMuteGate';
import { readAllSessionReminders, readSessionReminders } from '../services/sessionReminders';
import { SourceAuthorityRegistry } from '../services/sourceAuthorityRegistry';
import { getSshConnectionStore, sshExecOptionsFromSecret } from '../services/sshConnectionStore';
import { SubagentProgressPush } from '../services/subagentProgressPush';
import { titleModelCandidates, toolBatchLabelModelCandidates } from '../services/titleSummary';
import {
  createUpstreamRecoveryService,
  type UpstreamRecoveryService,
} from '../services/upstreamRecovery';
import { ingestSessionJsonl } from '../services/usage/ledgerStore';
import { releaseArtifactWatch } from './artifacts';
import {
  botModeEnabled,
  botScreenshots,
  getBotServices,
  groupHistoryTool,
  groupTasksTool,
  routineProposeTool,
  sendImageTool,
} from './bots';
import { agentSessionIndex } from './sessionIndex';
import {
  onConversationsRemoved,
  readPersistedConversation,
  readSettings,
  readSshTimeoutSeconds,
} from './settings';
import {
  adoptMergedProjectWorktrees,
  removeRegisteredWorktree,
  sessionWorktree,
  sessionWorktreeBusy,
  shareSessionWorktree,
} from './worktree';

const pendingWorktreeForks = new Map<
  string,
  {
    identity: SessionIdentity;
    authoritySourceId: string;
    worktree: ReturnType<typeof sessionWorktree>;
  }
>();
function discardForkWorktree(conversationId: string): void {
  const pending = pendingWorktreeForks.get(conversationId);
  pendingWorktreeForks.delete(conversationId);
  if (!pending?.worktree) return;
  void removeRegisteredWorktree(conversationId, pending.worktree).catch((error) => {
    console.warn('[worktree] failed to remove fork binding', error);
  });
}
/** 分叉在飞：会话是正被写分支文件的目标，或是正在分叉的源 */
export function hasPendingWorktreeFork(conversationId: string): boolean {
  if (pendingWorktreeForks.has(conversationId)) return true;
  for (const pending of pendingWorktreeForks.values()) {
    if (
      pending.identity.sessionId === conversationId ||
      pending.authoritySourceId === conversationId
    )
      return true;
  }
  return false;
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

/** 提醒管理按根会话寻址：子会话的提醒不在界面上管理 */
const isReminderRootId = (value: unknown): value is string =>
  isNonEmptyString(value) && !value.includes('::');

/** 设置页保存提醒的入参：只认 reminderId / draft 两个键，草稿形状不对一律拒绝 */
function parseReminderSaveRequest(
  value: unknown
): { reminderId?: string; draft: ReminderDraft } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { reminderId, draft, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return undefined;
  if (reminderId !== undefined && !isValidReminderId(reminderId)) return undefined;
  const parsed = parseReminderDraft(draft);
  if (!parsed) return undefined;
  return { ...(reminderId !== undefined ? { reminderId } : {}), draft: parsed };
}

const isValidImages = (value: unknown): value is { data: string; mimeType: string }[] | undefined =>
  value === undefined ||
  (Array.isArray(value) &&
    value.every(
      (image) =>
        image &&
        typeof image === 'object' &&
        typeof (image as Record<string, unknown>).data === 'string' &&
        typeof (image as Record<string, unknown>).mimeType === 'string'
    ));

const isValidMessageInput = (sessionId: unknown, text: unknown, images: unknown): boolean =>
  isNonEmptyString(sessionId) &&
  typeof text === 'string' &&
  isValidImages(images) &&
  (text.length > 0 || (Array.isArray(images) && images.length > 0));

let dispatchService: AgentDispatchService | null = null;
let agentService: AgentService | null = null;
let upstreamRecovery: UpstreamRecoveryService | null = null;
let upstreamSessionWakeHandler:
  | ((conversationId: string, reason: 'probe' | 'recovered' | 'manual') => boolean | 'retry')
  | null = null;
const pendingAgentControl = new Map<string, AbortController>();
const pendingComputer = new Map<string, AbortController>();
const pendingPluginTools = new Map<string, AbortController>();
let sourceBindings: ActiveConversationRegistry | null = null;
let sourceAuthority: SourceAuthorityRegistry | null = null;
let botWorkerObserver: ((event: AgentWorkerEvent | { type: 'worker-exited' }) => void) | null =
  null;
let secretaryDriverObserver:
  | ((event: RendererAgentEvent, changes: readonly SessionStatusPayload[]) => void)
  | null = null;
// 写进恢复清单的会话新实例接着跑：退出时 worker 没了也不算失败
const pluginSessionStates = new SessionStateTracker((rootId) => resumesAfterQuit(rootId));
const pluginApprovalEvents = new PluginApprovalEvents();
const selectionClockOwners = new WeakSet<RendererContents>();

function watchSelectionClock(sender: RendererContents): void {
  if (selectionClockOwners.has(sender)) return;
  selectionClockOwners.add(sender);
  sender.once('destroyed', () => {
    sourceBindings?.invalidateOwner(sender.id);
    sourceBindings?.forgetRendererSelectionClock(sender.id);
  });
}

export function getAgentDispatchService(): AgentDispatchService | null {
  return dispatchService;
}

export function getAgentService(): AgentService | null {
  return agentService;
}

export function getUpstreamRecoveryService(): UpstreamRecoveryService | null {
  return upstreamRecovery;
}

/** 会话被删除/归档时撤掉它的上游等待：避免 waiter 永远指向不会再跑的会话 */
export function cancelUpstreamWaitForSession(sessionId: string): void {
  upstreamRecovery?.cancel(sessionId);
}

/**
 * 闸门里的 provider 是运行时身份（enso-<hostHash>-<keyFp> 或订阅账号 key），用户看不懂。
 * 反查设置里的供应商条目，换成可读的名字；条目已删/换 key 时退回原 id。
 */
function providerDisplayName(runtimeKey: string): string | undefined {
  try {
    for (const provider of providersFromSettings()) {
      if (provider.oauthAccountKey === runtimeKey) return provider.name;
      if (!provider.oauthAccountKey) {
        try {
          if (providerKeyFor(provider) === runtimeKey) return provider.name;
        } catch {
          // 条目字段不全（apiKey 非字符串等）：跳过这条继续找
        }
      }
    }
  } catch {
    // settings 还没就绪：退回原 id
  }
  return undefined;
}

function withProviderNames(snapshots: ProviderHealthSnapshot[]): ProviderHealthSnapshot[] {
  return snapshots.map((snapshot) => {
    const name = providerDisplayName(snapshot.provider);
    return name && name !== snapshot.provider ? { ...snapshot, providerName: name } : snapshot;
  });
}

export function setUpstreamSessionWakeHandler(
  handler:
    | ((conversationId: string, reason: 'probe' | 'recovered' | 'manual') => boolean | 'retry')
    | null
): void {
  upstreamSessionWakeHandler = handler;
}

export function getSourceAuthorityRegistry(): SourceAuthorityRegistry | null {
  return sourceAuthority;
}

/**
 * 只读会话状态：秘书的 session_list / session_read 与插件查询同源。
 * worker 活着但状态跟踪器还没收到事件时按运行中算，避免把在跑的会话报成空闲。
 */
export function observedSessionStatus(sessionId: string): PluginSessionStatus {
  const status = pluginSessionStates.status(sessionId);
  return status.state === 'idle' && agentSessionIndex.workspaceTreeRunning(status.sessionId)
    ? { ...status, state: 'running' }
    : status;
}

/** 仅主会话自身状态（不含子代理运行态）：驱动者据此判断是否可泵出排队消息 */
export function observedOwnSessionStatus(sessionId: string): PluginSessionStatus {
  const status = pluginSessionStates.ownStatus(sessionId);
  return status.state === 'idle' && agentSessionIndex.rootRunning(status.sessionId)
    ? { ...status, state: 'running' }
    : status;
}

/** 秘书 session_tasks 与自动归档的数据源：会话及其子代理起的后台任务（worker 在 Main 的最近一次投影） */
export function observedBackgroundTasks(sessionId: string): ObservedTask[] {
  return backgroundTaskStates.tasksInTree(sessionId);
}

/** 主会话名下还有没结束的子代理 Run：结束时 AgentService 会通知并叫醒主会话 */
export function observedSubagentsRunning(sessionId: string): boolean {
  return (agentService?.progress(sessionId).length ?? 0) > 0;
}

/** 主会话名下正在运行的子代理进度快照（秘书查询、看板、侧栏同源） */
export function observedSubagentProgress(sessionId: string): AgentRunProgress[] {
  return agentService?.progress(sessionId) ?? [];
}

/** 会话最近一次 session-meta 的运行时读数（上下文占用、窗口、用量）；worker 退出或没观察到为 undefined */
export function observedSessionMeta(
  sessionId: string
): ReturnType<typeof agentSessionIndex.sessionMeta> {
  return agentSessionIndex.sessionMeta(sessionId);
}

/** 运行中会话当轮最近一次实时活跃时刻（模型流式输出 / 工具起止）；未运行或无活动为 undefined */
export function observedSessionLiveActivityAt(sessionId: string): number | undefined {
  return agentSessionIndex.liveActivity(sessionId)?.lastActivityAt ?? undefined;
}

/** 冷启动时该父会话是否有停在安全点、正在按 #418 自动续跑的子代理 Run */
export function hasRestartResumingSubagent(sessionId: string): boolean {
  return agentService?.hasRestartPendingOwner(sessionId) ?? false;
}

/** Bot 会话宿主订阅 worker 事件（turn 结果、运行态） */
export function setBotWorkerEventObserver(
  observer: ((event: AgentWorkerEvent | { type: 'worker-exited' }) => void) | null
): void {
  botWorkerObserver = observer;
}

/**
 * 秘书派出会话的驱动者与回传宿主订阅 worker 事件；由 ipc/secretary 组合后注册，
 * 避免事件入口静态依赖秘书模块。状态变化由调用方算一次后一起传下去。
 */
export function setSecretaryDriverObserver(
  observer: ((event: RendererAgentEvent, changes: readonly SessionStatusPayload[]) => void) | null
): void {
  secretaryDriverObserver = observer;
}

/**
 * 退出窗口内的断流/断连不是会话失败：进程被杀时模型层只会看到连接断掉。
 * 在这里统一改判，渲染层、秘书与看板拿到的是同一份「被退出打断」。
 */
function markExitInterrupted<T extends AgentWorkerEvent | WorkerExitedEvent>(event: T): T {
  if (event.type !== 'turn-failed') return event;
  const interruption = exitInterruptionOf(event.error, Date.now());
  if (!interruption) return event;
  return { ...event, interrupted: { at: interruption.at, kind: interruption.kind } } as T;
}

function noteClaimLiveness(event: AgentWorkerEvent | WorkerExitedEvent): void {
  noteDemandThreadSignal(event);
  const store = peekEventClaimStore();
  if (!store) return;
  if (event.type === 'worker-exited') {
    for (const claim of store.list()) {
      if (resumesAfterQuit(claim.sessionId)) continue;
      if (upstreamRecovery?.getWaiter(claim.sessionId)) continue;
      store.release(claim.key, claim.sessionId);
    }
    return;
  }
  if (!('identity' in event) || !event.identity) return;
  const root = rootSessionId(event.identity);
  if (event.type === 'parent-ended') {
    store.releaseSession(event.identity.sessionId);
    return;
  }
  if (event.type === 'turn-failed' && event.identity.sessionId === root) {
    if (event.interrupted || upstreamRecovery?.getWaiter(root)) return;
    store.releaseSession(root);
    return;
  }
  if (
    event.type === 'goal-signal' &&
    event.kind === 'complete' &&
    event.identity.sessionId === root
  ) {
    store.releaseSession(root);
    return;
  }
  store.heartbeat(root);
}

function noteDemandThreadSignal(event: AgentWorkerEvent | WorkerExitedEvent): void {
  if (event.type !== 'goal-signal') return;
  const root = rootSessionId(event.identity);
  if (event.identity.sessionId !== root) return;
  const summary = event.note.trim();
  if (event.kind === 'complete') {
    void getDemandThreadRouter().onSessionGoalCompleted(root, summary ? { summary } : undefined);
    return;
  }
  if (event.kind === 'blocked') {
    void getDemandThreadRouter().onSessionNeedsHuman(root, summary, summary);
  }
}

function broadcastAgentEvent(event: RendererAgentEvent): void {
  const outbound = externalizeAgentEvent(event);
  try {
    broadcastToRenderers(IPC_CHANNELS.AGENT_EVENT, outbound);
  } catch {
    // renderer 已崩但 webContents 对象还在：Render frame was disposed
  }
  const conversationId =
    'identity' in event && event.identity ? rootSessionId(event.identity) : undefined;
  const binding = conversationId ? sourceAuthority?.conversation(conversationId)?.bot : undefined;
  if (
    binding &&
    conversationId &&
    (event.type === 'approval-request' ||
      event.type === 'approval-resolved' ||
      event.type === 'parent-ended' ||
      event.type === 'child-ended' ||
      event.type === 'ask-request')
  ) {
    const enabled = botModeEnabled();
    void notifyDesktop()
      .maybeNotifyBot(event, {
        enabled,
        chatId: binding.chatId,
        conversationId,
        name: (enabled ? getBotServices()?.bots.get(binding.botId)?.name : undefined) ?? '成员',
      })
      .catch((error) => console.warn('[bots] notification failed', error));
    // bot 会话的回合完成 / 失败由 Bot 服务按聊天发带成员名的通知（群接力整批合并）
  } else if (!binding) notifyDesktop().maybeNotify(event);
  // 手机第二屏：按订阅过滤后加密下发（host 在 main，不依赖窗口焦点）
  forwardAgentEvent(event);
  handlePairHeadlessAgentEvent(event);
  // 状态汇总只算一次：插件推送、秘书驱动与回传都读同一份结果
  const changes = pluginSessionStates.observe(event);
  backgroundTaskStates.observe(event);
  try {
    secretaryDriverObserver?.(event, changes);
  } catch (error) {
    console.warn('[secretary] driver failed:', error instanceof Error ? error.message : error);
  }
  publishPluginSessionStatus(changes);
  publishPluginTurnEnd(event);
  publishPluginAsk(event);
  publishPluginApprovals(event);
}

/** 主会话的提问与收尾推给订阅了且看得见该会话的插件（可见性由 service 判） */
function publishPluginAsk(event: RendererAgentEvent): void {
  const ask = pluginAskEvent(event, (id) => Boolean(sourceAuthority?.conversation(id)?.bot));
  if (!ask) return;
  void getExtensionPlugins()
    .dispatchEvent({ ...ask, projectRoot: pluginProjectRoot(ask.sessionId) })
    .catch((error: unknown) => {
      console.warn(
        `[plugins] ${ask.event} failed:`,
        error instanceof Error ? error.message : error
      );
    });
}

/** 审批卡出现与收尾推给订阅了且看得见该主会话的插件；只通知，映射出错也不影响事件广播 */
function publishPluginApprovals(event: RendererAgentEvent): void {
  try {
    const items = pluginApprovalEvents.observe(event, (id) =>
      Boolean(sourceAuthority?.conversation(id)?.bot)
    );
    for (const item of items) {
      void getExtensionPlugins()
        .dispatchEvent({ ...item, projectRoot: pluginProjectRoot(item.sessionId) })
        .catch((error: unknown) => {
          console.warn(
            `[plugins] ${item.event} failed:`,
            error instanceof Error ? error.message : error
          );
        });
    }
  } catch (error) {
    console.warn(
      '[plugins] approval events failed:',
      error instanceof Error ? error.message : error
    );
  }
}

/** 主会话一轮结束（完成、失败、中止各只发一次）时通知订阅了 onTurnEnd 的插件进程 */
function publishPluginTurnEnd(event: RendererAgentEvent): void {
  const sessionId = turnEndSessionId(event);
  if (!sessionId) return;
  // Bot 会话不发；秘书会话交给 canSeeSession（只有 session.readAll 看得见）
  if (sourceAuthority?.conversation(sessionId)?.bot) return;
  peekExtensionPlugins()?.notifyTurnEnd(sessionId);
}

/** 主会话汇总状态变化时通知订阅了 session_status 的插件 */
function publishPluginSessionStatus(changes: readonly SessionStatusPayload[]): void {
  for (const change of changes) {
    // 与其他插件事件一致：Bot 会话不发；秘书会话只发给它勾选的与 session.readAll 插件
    if (sourceAuthority?.conversation(change.sessionId)?.bot) continue;
    void getExtensionPlugins()
      .dispatchEvent({
        sessionId: change.sessionId,
        projectRoot: pluginProjectRoot(change.sessionId),
        event: 'session_status',
        data: change,
        ...pluginSecretaryAudience(change.sessionId),
      })
      .catch((error: unknown) => {
        console.warn(
          '[plugins] session_status failed:',
          error instanceof Error ? error.message : error
        );
      });
  }
}

export function pushMcpStatus(push: McpStatusPush): void {
  try {
    broadcastToRenderers(IPC_CHANNELS.MCP_STATUS_EVENT, push);
  } catch {
    // renderer 已崩但 webContents 对象还在
  }
}

const subagentProgressPush = new SubagentProgressPush((sessionId, runs) => {
  try {
    broadcastToRenderers(IPC_CHANNELS.AGENT_SUBAGENT_PROGRESS_CHANGED, { sessionId, runs });
  } catch {
    // renderer 已崩但 webContents 对象还在
  }
});

function exactIdentity(sessionId: unknown): SessionIdentity | ChildSessionIdentity | undefined {
  return isNonEmptyString(sessionId) ? agentSessionIndex.currentIdentity(sessionId) : undefined;
}

const DETACHED_SESSION_ERROR = '会话已从后台释放（闲置回收或重启），请重新发送以恢复会话';

function rootIdentity(sessionId: unknown): SessionIdentity | undefined {
  const identity = exactIdentity(sessionId);
  return identity && !('parent' in identity) ? identity : undefined;
}

function persistedRootSpawn(request: AgentSpawnRequest, ownerWebContentsId: number): boolean {
  if (!isMainRenderer(ownerWebContentsId) || request.sessionId.includes('::cw-')) return false;
  const cwd = authoritativeSpawnCwd(request.sessionId);
  return cwd !== null && cwd === request.cwd;
}

function authoritativeSpawnCwd(sessionId: string): string | null {
  return spawnCwdFromAuthority(sourceAuthority, (id) => sessionWorktree(id)?.path, sessionId);
}

/** 插件上下文按哪条会话的权威记录取项目：btw 旁路不落盘，跟随 Main 登记的主会话 */
function pluginContextSessionId(sessionId: string): string {
  return agentSessionIndex.btwParent(sessionId) ?? sessionId;
}

/** 会话所属项目在远端（SSH）：只认权威记录；解析不到会话归属时为 undefined（未知），不冒充本地 */
function sessionProjectRemote(sessionId: string): boolean | undefined {
  const conversation = sourceAuthority?.conversation(pluginContextSessionId(sessionId));
  if (!conversation) return undefined;
  return sourceAuthority?.project(conversation.projectId)?.kind === 'ssh';
}

/** 插件 fs 代办的项目根：只认权威记录；SSH 会话的目录不在本机，返回 null */
export function pluginProjectRoot(sessionId: string): string | null {
  const contextId = pluginContextSessionId(sessionId);
  if (sessionProjectRemote(contextId)) return null;
  return authoritativeSpawnCwd(contextId);
}

/** 拉起声明了动态工具的插件；失败不阻塞会话启动 */
function preparePluginsForSpawn(): Promise<void> {
  try {
    return getExtensionPlugins()
      .prepareForSpawn()
      .catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

/**
 * 主会话打开前询问插件 session_open，结果按会话代次记在插件服务里，spawn 时取用。
 * 载荷只认 Main 权威记录；btw 旁支会话按所属主会话取项目。Bot 会话不问。失败不阻塞会话启动。
 */
export function openPluginSession(
  identity: SessionIdentity,
  request: AgentSpawnRequest,
  parentSessionId?: string
): Promise<void> {
  try {
    const authorityId = parentSessionId ?? identity.sessionId;
    const conversation = sourceAuthority?.conversation(authorityId);
    if (conversation?.bot || sourceAuthority?.conversation(identity.sessionId)?.bot)
      return Promise.resolve();
    return getExtensionPlugins()
      .openSession({
        identity,
        payload: {
          sessionId: identity.sessionId,
          generation: identity.generation,
          projectId: conversation?.projectId ?? null,
          cwd: request.cwd,
          presetId: request.presetId ?? null,
          secretary: isSecretaryConversation(identity.sessionId),
          resumed: Boolean(request.resumeFile),
          parentSessionId: parentSessionId ?? null,
        },
        projectRoot: pluginProjectRoot(authorityId),
        ...pluginSecretaryAudience(identity.sessionId),
      })
      .catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

function removeConversationFiles(conversation: {
  conversationId: string;
  projectId: string;
  sessionFile?: string;
  previousSessionFiles?: readonly string[];
}): void {
  const project = sourceAuthority?.project(conversation.projectId);
  const authority = sourceAuthority?.conversation(conversation.conversationId);
  const sessionFile = authority?.sessionFile ?? conversation.sessionFile;
  const previousSessionFiles = conversation.previousSessionFiles ?? authority?.previousSessionFiles;
  peekExtensionPlugins()?.forgetSession(conversation.conversationId);
  peekEventClaimStore()?.releaseSession(conversation.conversationId);
  forgetMemorySession(conversation.conversationId);
  getSecretaryImageStore()?.remove(conversation.conversationId);
  getSecretaryReportStore()?.remove(conversation.conversationId);
  releaseArtifactWatch(conversation.conversationId);
  removeConversationSessionFiles({
    sessionDir: path.join(app.getPath('userData'), 'agent', 'sessions'),
    conversationId: conversation.conversationId,
    ...(sessionFile ? { sessionFile } : {}),
    ...(previousSessionFiles?.length ? { previousSessionFiles } : {}),
    ...(project?.kind === 'scratch' ? { scratchRoot: project.canonicalPath } : {}),
  });
}

/**
 * 秘书会话里贴的图：图照旧随消息给模型看，另外落盘到白名单目录，
 * 路径行追加在正文后，秘书才能用 session_send 的 attachments 原图转发。
 */
function withSecretaryImagePaths(
  sessionId: string,
  text: string,
  images: readonly { data: string }[] | undefined
): string {
  if (!images?.length || !isSecretaryConversation(sessionId)) return text;
  const store = getSecretaryImageStore();
  const saved = store?.saveAll(
    sessionId,
    images.map((image) => Buffer.from(image.data, 'base64'))
  );
  return appendInboundImageLines(
    text,
    images.map((_, index) => {
      const item = saved?.[index];
      return item?.ok ? { path: item.path } : { rejected: item?.reason ?? 'unavailable' };
    })
  );
}

/** ssh 项目→远程执行配置。只认 main 侧项目权威,渲染层请求里不存在也不采信此字段 */
function remoteConfigFor(sessionId: string): AgentRemoteConfig | undefined {
  const conversation = sourceAuthority?.conversation(sessionId);
  const project = conversation ? sourceAuthority?.project(conversation.projectId) : undefined;
  if (project?.kind !== 'ssh') return undefined;
  const secret = project.sshConnectionId
    ? getSshConnectionStore().getSecret(project.sshConnectionId)
    : undefined;
  const timeoutSeconds = readSshTimeoutSeconds();
  if (secret) {
    return {
      host: resolveSshTarget(secret),
      ...sshExecOptionsFromSecret(secret),
      ...(secret.auth === 'password' && secret.password ? { password: secret.password } : {}),
      timeoutSeconds,
    };
  }
  return project.sshHost ? { host: project.sshHost, auth: 'key', timeoutSeconds } : undefined;
}

function projectIdFor(sessionId: string): string | undefined {
  return sourceAuthority?.conversation(sessionId)?.projectId;
}

/** 旁路会话继承父会话工作区；路径由 Main 从权威记录推导，不采信 renderer。 */
export function resolveConversationWorkspace(conversationId: string): {
  cwd: string;
  projectId: string;
  remote?: AgentRemoteConfig;
  sessionFile?: string;
} | null {
  const conversation = sourceAuthority?.conversation(conversationId);
  const project = conversation ? sourceAuthority?.project(conversation.projectId) : undefined;
  if (!conversation || conversation.lifecycle === 'ended' || project?.state !== 'active') {
    return null;
  }
  const cwd = sessionWorktree(conversationId)?.path ?? project.canonicalPath;
  const resolved = conversationCwd({
    kind: project.kind,
    canonicalPath: project.canonicalPath,
    conversationId,
    worktreePath:
      project.kind === 'ssh' || project.kind === 'scratch' || project.kind === 'secretary'
        ? undefined
        : cwd,
  });
  if (!resolved) return null;
  const remote = remoteConfigFor(conversationId);
  const sessionFile = conversation.sessionFile
    ? (rootSessionFile(agentSessionDir(), conversation.sessionFile) ?? undefined)
    : undefined;
  return {
    cwd: resolved,
    projectId: conversation.projectId,
    ...(remote ? { remote } : {}),
    ...(sessionFile ? { sessionFile } : {}),
  };
}

/** 校验支线提问的 resumeFile：必须落在 sessions 目录内，且不属于任何其它根会话 */
export function resolveBtwResumeFile(
  sessionId: string,
  requested: string | undefined
): string | null | undefined {
  if (requested === undefined) return undefined;
  const verified = authoritativeResumeFile(sessionId, requested);
  return verified?.file ?? null;
}

function spawnBoundSession(
  identity: SessionIdentity,
  request: AgentSpawnRequest,
  credentialKeys: ReadonlySet<string>
) {
  const result = spawnBoundSessionOnce(identity, request, credentialKeys);
  if (result.ok) rememberRestorableSpawn(identity, request);
  return result;
}

function spawnBoundSessionOnce(
  identity: SessionIdentity,
  request: AgentSpawnRequest,
  credentialKeys: ReadonlySet<string>
) {
  const conversation = sourceAuthority?.conversation(request.sessionId);
  // bot 会话的人设 / 工作区只能由 Main 的 BotSessionHost 组装，通用 spawn 路径一律拒绝
  if (conversation?.bot) {
    return { ok: false, error: 'bot conversation must be spawned by bot host' };
  }
  const project = conversation ? sourceAuthority?.project(conversation.projectId) : undefined;
  if (isSecretaryProject(project)) {
    if (!secretaryEnabled()) return { ok: false, error: 'disabled' };
    const secretary = secretaryContext(secretaryIdOfProject(project?.projectId) ?? '');
    if (!secretary) return { ok: false, error: 'secretary not found' };
    return spawnSession(
      identity,
      request,
      credentialKeys,
      remoteConfigFor(request.sessionId),
      projectIdFor(request.sessionId),
      { secretary: secretarySpawnOptions(secretary, request.sessionId) }
    );
  }
  // 派发/跟踪记录是权威：任何入口恢复 worker 都按它补上提问转交，不看渲染层传参
  const askRelay = request.askRelay ?? secretaryAskRelay(request.sessionId);
  return spawnSession(
    identity,
    askRelay ? { ...request, askRelay } : request,
    credentialKeys,
    remoteConfigFor(request.sessionId),
    projectIdFor(request.sessionId)
  );
}

/** 秘书派出/跟踪中的会话：ask_user 先转给秘书；秘书关闭或记录已撤销时不转 */
function secretaryAskRelay(sessionId: string): { name: string } | undefined {
  if (!secretaryEnabled()) return undefined;
  // 一个会话只归一个秘书：转交提问交给管着它的那一个
  for (const ctx of secretaryContexts()) {
    const store = new SecretaryStore(ctx.dir);
    if (!store.dispatch().dispatched[sessionId]) continue;
    const name = store.profile()?.name.trim();
    return name ? { name } : undefined;
  }
  return undefined;
}

/** 联系方式绑过没有：只读 contact.json 的路由，不碰 token */
function contactBoundFor(ctx: SecretaryContext): boolean {
  return hasContactRoutes(new ContactStore(ctx.dir).file());
}

/**
 * 秘书这一回合的档案：同事消息触发的回合（降权回合）可见项目收窄到交集，
 * 记忆检索与工具调用看到的是同一份。
 */
function secretaryProfileForTurn(sessionId: string): SecretaryProfile | null {
  const ctx = secretaryOfSession(sessionId);
  if (!ctx) return null;
  const profile = new SecretaryStore(ctx.dir).profile();
  const narrow = turnRestriction(ctx.id, sessionId);
  return profile && narrow ? narrow(profile) : profile;
}

/** 秘书会话所属的秘书：只认 Main 的会话权威 */
function secretaryOfSession(sessionId: string): SecretaryContext | null {
  const id = secretaryIdOfConversation(sessionId);
  return id ? secretaryContext(id) : null;
}

/** 秘书会话的插件事件只给它勾选的插件（service 另加 session.readAll 插件）；普通会话不限 */
function pluginSecretaryAudience(sessionId: string): { secretaryPluginIds?: string[] } {
  if (!isSecretaryConversation(sessionId)) return {};
  const ctx = secretaryOfSession(sessionId);
  return {
    secretaryPluginIds: (ctx && new SecretaryStore(ctx.dir).profile()?.pluginIds) || [],
  };
}

/** 插件会话列表里秘书的展示名；秘书未启用或不是在用秘书的项目返回 null */
function pluginSecretaryName(projectId: string): string | null {
  if (!secretaryEnabled()) return null;
  const id = secretaryIdOfProject(projectId);
  const ctx = id ? secretaryContext(id) : null;
  if (!ctx) return null;
  return new SecretaryStore(ctx.dir).profile()?.name.trim() || ctx.id;
}

/**
 * 模型每轮看到的都是最新配置；插件与技能勾选在 spawn 时定死，改了要释放会话。
 */
function secretarySpawnOptions(
  ctx: SecretaryContext,
  sessionId?: string
): {
  systemPrompt: string;
  pluginIds: string[];
  /** 勾选且被信任的插件；没勾选的插件不进会话，信任它也没有意义 */
  trustedPluginIds: string[];
  /** owner 信任的秘书自造工具名（my_<slug>），只保留当前存在的工具 */
  trustedToolNames: string[];
  skillIds: string[];
  /** 启用的自有 skill 目录：停用的不挂，改了要释放会话 */
  skillDirs: string[];
  tools: SecretaryToolDescriptor[];
  /** 按当前环境裁剪后的内置秘书工具名子集 */
  ops: SecretaryOp[];
} {
  const store = new SecretaryStore(ctx.dir);
  const profile = store.profile();
  const pluginIds = profile?.pluginIds ?? [];
  const hasColleagues = secretaryContexts().some((other) => other.id !== ctx.id);
  const contactBound = contactBoundFor(ctx);
  const conv = sessionId ? sourceAuthority?.conversation(sessionId) : undefined;
  const historySearchAvailable =
    secretaryContextGenerationsEnabled() || (conv?.previousSessionFiles?.length ?? 0) > 0;
  const disabledSkills = profile?.disabledSkillNames ?? [];
  const ownSkillDirs = secretarySkillDirs(secretarySkillsDir(ctx), disabledSkills);
  const ownSkillNames = new Set(ownSkillDirs.map((dir) => path.basename(dir)));
  const builtinSkillDirs = materializeBuiltinSkills(
    path.join(app.getPath('userData'), 'secretary', 'builtin-skills'),
    disabledSkills,
    ownSkillNames
  );
  const tools = secretaryToolDescriptors(secretaryToolsDir(ctx));
  const trustedToolSet = new Set(profile?.trustedToolNames ?? []);
  const trustedToolNames = tools
    .filter((tool) => {
      const slug = tool.name.slice(3).replace(/_/gu, '-');
      return trustedToolSet.has(slug) || trustedToolSet.has(tool.name);
    })
    .map((tool) => tool.name);
  return {
    systemPrompt: secretarySystemPrompt(ctx, store, profile),
    pluginIds,
    trustedPluginIds: (profile?.trustedPluginIds ?? []).filter((id) => pluginIds.includes(id)),
    trustedToolNames,
    skillIds: profile?.skillIds ?? [],
    skillDirs: [...ownSkillDirs, ...builtinSkillDirs],
    tools,
    ops: resolveSecretaryOps({ hasColleagues, contactBound, historySearchAvailable }),
  };
}

/** 每次现读档案与人设：spawn 与档案保存后的就地刷新共用 */
function secretarySystemPrompt(
  ctx: SecretaryContext,
  store: SecretaryStore = new SecretaryStore(ctx.dir),
  profile = store.profile()
): string {
  const language = readSettingsState()?.language;
  const colleagues = secretaryContexts()
    .filter((other) => other.id !== ctx.id)
    .map((other) => ({
      id: other.id,
      name: new SecretaryStore(other.dir).profile()?.name ?? other.id,
    }));
  return buildSecretarySystemPrompt({
    profile,
    persona: store.readPersona(),
    uiLanguage: normalizeLocale(typeof language === 'string' ? language : undefined),
    contactBound: contactBoundFor(ctx),
    ...(colleagues.length > 0 ? { colleagues } : {}),
    ...(secretaryContextGenerationsEnabled() ? { contextGenerations: true } : {}),
  });
}

/** 秘书档案改了：活着的秘书会话就地换系统提示词，下一条消息生效，会话与历史不动 */
export function refreshSecretaryPromptFromMain(sessionId: string): AgentActionResult {
  const identity = exactIdentity(sessionId);
  if (!identity) return { ok: false, error: STALE_SESSION_ERROR };
  const ctx = secretaryOfSession(sessionId);
  if (!ctx) return { ok: false, error: 'secretary not found' };
  return setSessionSystemPrompt(identity, secretarySystemPrompt(ctx));
}

/** Main 侧根会话 spawn：pair 与秘书共用，renderer 走 AGENT_SPAWN 自己的校验 */
export async function spawnRootFromMain(
  request: AgentSpawnRequest
): Promise<{ ok: boolean; error?: string }> {
  const identity = rootIdentity(request.sessionId) ?? {
    sessionId: request.sessionId,
    generation: randomUUID(),
  };
  agentSessionIndex.prepareParent(identity);
  let credentialKeys: ReadonlySet<string>;
  const pluginsOpened = openPluginSession(identity, request);
  try {
    credentialKeys = await readStoredOauthCredentialKeys();
  } catch {
    return { ok: false, error: 'model credentials unavailable' };
  }
  await pluginsOpened;
  return spawnBoundSession(identity, request, credentialKeys);
}

/**
 * 冷启动：按恢复清单把上次退出前停在安全点的根会话重新 spawn。沿用清单里的 generation，
 * worker 才认得出断点；cwd / 会话文件只认权威记录，模型凭据此刻从现有来源重新取。
 */
export async function resumeRootFromRestartManifest(
  entry: RestartManifestEntry
): Promise<AgentActionResult> {
  const conversation = sourceAuthority?.conversation(entry.sessionId);
  if (!conversation || conversation.bot || conversation.lifecycle === 'ended')
    return { ok: false, error: CONVERSATION_UNAVAILABLE };
  if (exactIdentity(entry.sessionId)) return { ok: false, error: 'session already spawned' };
  const cwd = authoritativeSpawnCwd(entry.sessionId);
  const parsed =
    cwd === null
      ? null
      : parseSpawnRequest({
          ...entry.settings,
          sessionId: entry.sessionId,
          cwd,
          resumeFile: entry.sessionFile,
        });
  const resume = parsed ? authoritativeResumeFile(entry.sessionId, entry.sessionFile) : null;
  if (!parsed || !resume?.file) return { ok: false, error: 'invalid restart manifest entry' };
  const identity = { sessionId: entry.sessionId, generation: entry.generation };
  agentSessionIndex.prepareParent(identity);
  let credentialKeys: ReadonlySet<string>;
  const resumeRequest = { ...parsed, resumeFile: resume.file };
  const pluginsOpened = openPluginSession(identity, resumeRequest);
  try {
    credentialKeys = await readStoredOauthCredentialKeys();
    await preparePluginsForSpawn();
  } catch {
    return { ok: false, error: 'model credentials unavailable' };
  }
  await pluginsOpened;
  return spawnBoundSession(identity, resumeRequest, credentialKeys);
}

/** 冷启动：叫醒子代理 Run 被重启打断、却不在续跑名单里的父会话，就绪后由 recoverOwner 补通知 */
export function wakeInterruptedRunOwners(current: ColdRestartPlan): Promise<void> {
  return wakeColdRestartOwners(
    agentService?.restartInterruptedOwners() ?? [],
    resumeRootFromRestartManifest,
    current,
    (ownerId) => agentService?.abandonOwner(ownerId)
  );
}

/** Main 侧给根会话发消息：deliveryId 由 Main 生成，供回执去重 */
export function promptRootFromMain(
  sessionId: string,
  text: string,
  deliveryId: string,
  images?: AttachedImage[],
  /** 忙即拒：用于 <secretary-flush>，不排队 */
  rejectWhenBusy?: true
): AgentActionResult {
  const identity = exactIdentity(sessionId);
  if (!identity) return { ok: false, error: STALE_SESSION_ERROR };
  return promptSession(identity, text, images, deliveryId, undefined, rejectWhenBusy);
}

/**
 * 换代落权威记录只认 worker 的 session-rotated 事件，不等 rotate 命令回包：rotate 排在长压缩
 * 后面时 Main 那头已超时放弃，worker 照样会切文件，回包没人收也不能让权威记录停在旧代。
 * 新文件必须是 sessions 目录下的根会话 jsonl。
 */
export function applySessionRotated(
  event: Extract<AgentWorkerEvent, { type: 'session-rotated' }>
): boolean {
  if ('parent' in event.identity) return false;
  if (!rootSessionFile(agentSessionDir(), event.sessionFile)) return false;
  return sourceAuthority?.rotateSessionFile(event.identity.sessionId, event.sessionFile) ?? false;
}

/** Main 侧就地换代：通知 worker 切新 sessionFile；权威记录与索引由 session-rotated 事件同步 */
export async function rotateRootFromMain(
  sessionId: string,
  brief: string
): Promise<{ ok: boolean; sessionFile?: string; error?: string }> {
  const identity = exactIdentity(sessionId);
  if (!identity) return { ok: false, error: STALE_SESSION_ERROR };
  const result = await rotateSession(identity, brief);
  if (!result.ok || !result.sessionFile) {
    return { ok: false, error: result.error ?? 'rotate-session failed' };
  }
  return { ok: true, sessionFile: result.sessionFile };
}

/** Main 侧插话：与用户自己插话同一条 steer 通道，pi 在当前工具调用结束后读到它 */
export function steerRootFromMain(
  sessionId: string,
  text: string,
  deliveryId: string,
  images?: AttachedImage[]
): AgentActionResult {
  const identity = exactIdentity(sessionId);
  if (!identity) return { ok: false, error: STALE_SESSION_ERROR };
  return steerSession(identity, text, images, deliveryId);
}

/** 根会话刚 spawn / 恢复时 worker 还没报 parent-ready：等它报，最多等 timeoutMs */
const IMAGE_INPUT_WAIT_MS = 30_000;

/**
 * 根会话当前模型能否看图（worker 在 parent-ready / model-changed 里报）。
 * 正在启动的会话等就绪；会话没在跑、启动失败或超时都返回 undefined，调用方按不能看图处理。
 */
export async function rootImageInput(
  sessionId: string,
  timeoutMs = IMAGE_INPUT_WAIT_MS
): Promise<boolean | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const identity = exactIdentity(sessionId);
    if (identity && agentSessionIndex.isReady(identity))
      return agentSessionIndex.imageInput(sessionId);
    if (!agentSessionIndex.isAlive(sessionId) || Date.now() >= deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function releaseRootFromMain(sessionId: string): Promise<AgentActionResult> {
  const identity = exactIdentity(sessionId);
  return identity
    ? await releaseParentSession(identity)
    : { ok: false, error: STALE_SESSION_ERROR };
}

/** 仅空闲释放根会话：供秘书技能/工具/档案变更后重建使用，worker 忙碌时推迟而不打断回合 */
export async function releaseRootIfIdleFromMain(
  sessionId: string
): Promise<{ ok: boolean; released?: boolean; error?: string }> {
  const identity = exactIdentity(sessionId);
  if (!identity || 'parent' in identity || !agentSessionIndex.isAlive(sessionId)) {
    return { ok: true, released: true };
  }
  return releaseParentSessionIfIdle(identity);
}

export function isRootSessionAlive(sessionId: string): boolean {
  return agentSessionIndex.isAlive(sessionId);
}

/** 秘书代答派出/接管会话的提问：原会话据此显示「X 已回答」，秘书那边的转交同时失效 */
export function answerAskFromMain(
  sessionId: string,
  requestId: string,
  answer: string,
  name: string
): AgentActionResult {
  const identity = exactIdentity(sessionId);
  if (!identity) return { ok: false, error: STALE_SESSION_ERROR };
  return respondAsk(identity, requestId, answer, { by: 'relay', name });
}

/** 用户在手机（Telegram）上回答秘书的提问：与在应用里亲手答同一条路径，谁先答算谁的 */
export function answerAskAsUserFromMain(
  sessionId: string,
  requestId: string,
  answer: string
): AgentActionResult {
  const identity = exactIdentity(sessionId);
  if (!identity) return { ok: false, error: STALE_SESSION_ERROR };
  return respondAsk(identity, requestId, answer);
}

/** 秘书开始/结束跟踪一个会话：把 ask_user 转给它，撤销时恢复成直接问用户 */
export function setAskRelayFromMain(
  sessionId: string,
  relay?: { name: string }
): AgentActionResult {
  const identity = exactIdentity(sessionId);
  if (!identity) return { ok: false, error: STALE_SESSION_ERROR };
  return setSessionAskRelay(identity, relay);
}

export function abortRootFromMain(sessionId: string): void {
  // 秘书 session_stop 是叫停：会话自己定的提醒一并取消
  clearSessionReminders(sessionId);
  const identity = exactIdentity(sessionId);
  if (identity) stopWithSubagents(identity);
}

/** 用户（或替用户的秘书）停止：根会话名下在跑的子代理一并停掉；插话立即发送 / 卡死重试只断当前轮 */
function stopWithSubagents(identity: SessionIdentity): AgentActionResult {
  peekEventClaimStore()?.releaseSession(identity.sessionId);
  const result = abortSession(identity);
  if (!('parent' in identity)) void agentService?.cancelOwner(identity.sessionId);
  return result;
}

/** 根会话的自定提醒到点：会话不在了就清掉，活着就触发，冷会话先打开，就绪后 worker 自己补发 */
async function wakeForReminder(sessionId: string): Promise<void> {
  const plan = planReminderWake({
    row: readPersistedConversation(sessionId),
    alive: agentSessionIndex.isAlive(sessionId),
    lifecycle: sourceAuthority?.conversation(sessionId)?.lifecycle,
    known: Boolean(sourceAuthority?.conversation(sessionId)),
  });
  const tag = `[reminder] due ${sessionId.slice(0, 8)}`;
  if (plan === 'clear') {
    clearSessionReminders(sessionId);
    console.log(`${tag}: conversation gone or archived, reminders cleared`);
    return;
  }
  if (plan === 'fire') {
    fireSessionReminders(sessionId);
    return;
  }
  // 在重启清单里的按清单打开，保住 generation；不在清单里的按持久化元数据恢复
  let result = await wakeColdRestartSession(sessionId, resumeRootFromRestartManifest);
  if (result.error === 'not in restart manifest' || result.error === 'already woken')
    result = await resumeRootFromMain(sessionId);
  // 强杀丢掉 settings 投影里的会话行：权威注册表同步落盘，按它恢复
  if (!result.ok && result.error === 'unknown session') {
    const fromAuthority = reminderResumeFromAuthority({
      sessionId,
      authority: sourceAuthority?.conversation(sessionId),
      cwd: authoritativeSpawnCwd(sessionId),
    });
    if (fromAuthority) result = await spawnRootFromMain(fromAuthority);
  }
  console.log(`${tag}: resume ${result.ok ? 'ok' : `skipped: ${result.error}`}`);
}

/** 秘书停后台任务：身份由 Main 按会话 id 解析，模型只能给任务 id */
export function stopTaskFromMain(
  sessionId: string,
  taskId: string
): { ok: boolean; error?: string } {
  return stopBackgroundTask(sessionId, taskId);
}

/** 秘书给已释放的派出会话续发消息：按持久化元数据恢复 worker，之后走普通 prompt 路径 */
export async function resumeRootFromMain(sessionId: string): Promise<AgentActionResult> {
  const row = readPersistedConversation(sessionId);
  const conversation = row ? persistedConversationForResume(sessionId, row) : null;
  const worktree = sessionWorktree(sessionId);
  const project = conversation ? sourceAuthority?.project(conversation.projectId) : undefined;
  const plan = planPairResume({
    alive: agentSessionIndex.isAlive(sessionId),
    conversation,
    projectPath: project?.state === 'active' ? project.canonicalPath : undefined,
    worktreePath: worktree?.path,
    worktreeMissing: Boolean(worktree && !existsSync(worktree.path)),
    loadLocalSkills: readSettingsState()?.loadLocalSkills === true,
  });
  if (plan.type === 'snapshot') return { ok: true };
  if (plan.type === 'skip') return { ok: false, error: plan.reason };
  return spawnRootFromMain(plan.request);
}

function persistedConversationForResume(
  sessionId: string,
  row: Record<string, unknown>
): PersistedPairConversation | null {
  const projectId = typeof row.projectId === 'string' ? row.projectId : '';
  if (!projectId) return null;
  const authoritativeFile = sourceAuthority?.conversation(sessionId)?.sessionFile;
  const sessionFile =
    authoritativeFile ?? (typeof row.sessionFile === 'string' ? row.sessionFile : undefined);
  return {
    sessionId,
    projectId,
    ...(sessionFile ? { sessionFile } : {}),
    ...(typeof row.lastProviderId === 'string' ? { lastProviderId: row.lastProviderId } : {}),
    ...(typeof row.lastModelId === 'string' ? { lastModelId: row.lastModelId } : {}),
    ...(typeof row.reasoningEnabled === 'boolean'
      ? { reasoningEnabled: row.reasoningEnabled }
      : {}),
    ...(typeof row.thinkingLevel === 'string' ? { thinkingLevel: row.thinkingLevel } : {}),
    ...(typeof row.presetId === 'string' ? { presetId: row.presetId } : {}),
    ...(typeof row.approvalMode === 'string' ? { approvalMode: row.approvalMode } : {}),
    ...(row.autoRejectApprovals === true ? { autoRejectApprovals: true } : {}),
  };
}

/**
 * 渲染层 → Main 的 spawn 请求白名单。键集必须与 AgentSpawnRequest 完全一致：漏登记一个字段
 * 的后果是「类型里有、校验里没有」→ 整条请求被拒成 invalid spawn request（手机新会话踩过：
 * autoRejectApprovals 已进类型与 worker 校验，唯独漏在这张表里）。
 */
function spawnRequestKeys(): readonly (keyof AgentSpawnRequest)[] {
  const keys = [
    'sessionId',
    'providerId',
    'modelId',
    'cwd',
    'resumeFile',
    'reasoningEnabled',
    'thinkingLevel',
    'loadLocalSkills',
    'disabledTools',
    'presetId',
    'approvalMode',
    'autoRejectApprovals',
    'askRelay',
    'planMode',
    'systemPromptAppend',
  ] as const;
  // 少登记字段时这里编译失败，而不是等到真机上整条请求被拒
  const missing: Exclude<keyof AgentSpawnRequest, (typeof keys)[number]> extends never
    ? []
    : [Exclude<keyof AgentSpawnRequest, (typeof keys)[number]>] = [];
  void missing;
  return keys;
}

const SPAWN_REQUEST_KEYS = new Set<string>(spawnRequestKeys());

function parseSpawnRequest(value: unknown): AgentSpawnRequest | null {
  const request = asRecord(value);
  if (!request) return null;
  const allowed = SPAWN_REQUEST_KEYS;
  if (
    Object.keys(request).some((key) => !allowed.has(key)) ||
    !isNonEmptyString(request.sessionId) ||
    request.sessionId.startsWith('builtin-agent:') ||
    !isNonEmptyString(request.providerId) ||
    !isNonEmptyString(request.modelId) ||
    typeof request.cwd !== 'string' ||
    (request.resumeFile !== undefined && typeof request.resumeFile !== 'string') ||
    (request.reasoningEnabled !== undefined && typeof request.reasoningEnabled !== 'boolean') ||
    (request.thinkingLevel !== undefined && !isSessionThinkingLevel(request.thinkingLevel)) ||
    (request.loadLocalSkills !== undefined && typeof request.loadLocalSkills !== 'boolean') ||
    (request.disabledTools !== undefined &&
      (!Array.isArray(request.disabledTools) ||
        request.disabledTools.some((id) => typeof id !== 'string'))) ||
    (request.presetId !== undefined && typeof request.presetId !== 'string') ||
    (request.approvalMode !== undefined &&
      !APPROVAL_MODES.includes(request.approvalMode as ApprovalMode)) ||
    (request.autoRejectApprovals !== undefined &&
      typeof request.autoRejectApprovals !== 'boolean') ||
    (request.askRelay !== undefined &&
      (!asRecord(request.askRelay) || !isNonEmptyString(asRecord(request.askRelay)?.name))) ||
    (request.planMode !== undefined && typeof request.planMode !== 'boolean') ||
    (request.systemPromptAppend !== undefined && typeof request.systemPromptAppend !== 'string')
  ) {
    return null;
  }
  return request as unknown as AgentSpawnRequest;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 已结束 child 的只读历史。只读不复活：不进 sessionIndex、不占容量、不注册能力授权。
 *
 * 路径的唯一来源是 Main 自己读的持久化会话记录，再叠两道校验：
 * 必须落在 sessions 目录内（防穿越）、basename 必须是 enso- 前缀的 safe journal
 * （不读 pi 的普通 session 文件，那里面没经过脱敏）。
 */
async function readChildHistory(conversationId: string): Promise<ChildHistoryResult> {
  const persisted = agentSessionIndex.persistedConversation(conversationId);
  const sessionFile = persisted?.sessionFile;
  if (!isNonEmptyString(sessionFile)) {
    return { ok: false, code: 'not-found', error: 'No persisted history for this conversation.' };
  }
  const sessionDir = path.join(app.getPath('userData'), 'agent', 'sessions');
  const resolved = path.resolve(sessionFile);
  const withinSessionDir =
    resolved === path.resolve(sessionDir) ||
    resolved.startsWith(`${path.resolve(sessionDir)}${path.sep}`);
  if (!withinSessionDir || !path.basename(resolved).startsWith('enso-')) {
    return { ok: false, code: 'unavailable', error: 'History file is not a safe journal.' };
  }
  if (!existsSync(resolved)) {
    return { ok: false, code: 'not-found', error: 'History file is missing.' };
  }
  return { ok: true, projection: await EnsoSafeJournal.restore(resolved) };
}

function agentSessionDir(): string {
  return path.join(app.getPath('userData'), 'agent', 'sessions');
}

/** Main 内部推导根会话 jsonl 目录，供秘书 history_search 等跨代校验使用 */
export function getAgentSessionDir(): string {
  return agentSessionDir();
}

/** 根会话 pi jsonl：直接位于 sessions 目录下的 .jsonl，且不是 child 的 enso- safe journal */
function rootSessionFile(sessionDir: string, file: string): string | null {
  const resolved = resolveParentHistoryFile(sessionDir, file);
  if (!resolved || path.relative(path.resolve(sessionDir), path.dirname(resolved)) !== '') {
    return null;
  }
  const name = path.basename(resolved);
  return name.endsWith('.jsonl') && !name.startsWith('enso-') ? resolved : null;
}

/** 占用判断：文件名（含会话 uuid）相同，或两边 realpath 后是同一个文件 */
function sameSessionFile(recorded: string, candidate: string): boolean {
  if (path.basename(recorded) === path.basename(candidate)) return true;
  const identity = (file: string) => {
    try {
      return realpathSync(file);
    } catch {
      return path.resolve(file);
    }
  };
  return identity(recorded) === identity(candidate);
}

/**
 * spawn 的 resumeFile 只认 Main 权威记录：worker 会把它交给 SessionManager.open（读入并追加写），
 * 渲染层传来的路径不能直接采信。
 * - 会话已绑定 sessionFile：恢复权威文件，渲染层的值只表示「要恢复」；
 * - 尚未绑定（导入外部会话后的首次 spawn，导入只在渲染层记下文件）：只接受 sessions 目录下、
 *   未被其他会话占用的根会话文件，避免借新会话读写别人的历史。
 * 返回 null 表示不合法，调用方拒绝整条请求。
 */
function authoritativeResumeFile(
  sessionId: string,
  requested: string | undefined
): { file?: string } | null {
  if (requested === undefined) return {};
  const sessionDir = agentSessionDir();
  const bound = sourceAuthority?.conversation(sessionId)?.sessionFile;
  if (bound) {
    const file = rootSessionFile(sessionDir, bound);
    if (file) return { file };
    // 旧版迁移进登记表的路径是 realpath，userData 在符号链接下时目录部分对不上：
    // 渲染层的路径落在 sessions 目录内、且文件名（含会话 uuid）与权威记录一致才采信
    const same = rootSessionFile(sessionDir, requested);
    return same && path.basename(same) === path.basename(bound) ? { file: same } : null;
  }
  const file = rootSessionFile(sessionDir, requested);
  const claimed =
    file !== null &&
    sourceAuthority
      ?.projection()
      .conversations.some(
        (other) =>
          other.conversationId !== sessionId &&
          ((other.sessionFile !== undefined && sameSessionFile(other.sessionFile, file)) ||
            Boolean(other.previousSessionFiles?.some((prev) => sameSessionFile(prev, file))))
      );
  return file && !claimed ? { file } : null;
}

/**
 * edit diff 还原上下文用的工作区文件：渲染层只传会话标识与工作区相对路径。
 * 根目录由 Main 按会话权威记录推导（SSH 等非本机工作区返回 null），
 * 再过 resolveLocalUnderCwd 的词法 + realpath 双重边界，防 `../` 与符号链接逃逸。
 */
function conversationFile(request: unknown): string | null {
  const record = asRecord(request);
  const conversationId = record?.conversationId;
  const projectId = record?.projectId;
  const rel = record?.rel;
  if (!isNonEmptyString(conversationId) || !isNonEmptyString(projectId) || !isNonEmptyString(rel)) {
    return null;
  }
  if (sourceAuthority?.conversation(conversationId)?.projectId !== projectId) return null;
  const cwd = resolveLocalCwdForBrowser(conversationId);
  return cwd ? resolveLocalUnderCwd(cwd, rel) : null;
}

function taskLogsDir(): string {
  return path.join(app.getPath('userData'), 'agent', 'pi-agent', 'task-logs');
}

function parseTaskLogReadRequest(raw: unknown): TaskLogReadRequest | null {
  const record = asRecord(raw);
  if (!record || !isValidTaskId(record.taskId)) return null;
  const mode = record.mode;
  if (mode !== 'tail' && mode !== 'forward' && mode !== 'backward') return null;
  const offset =
    typeof record.offset === 'number' && Number.isFinite(record.offset)
      ? Math.max(0, Math.floor(record.offset))
      : undefined;
  const maxBytes =
    typeof record.maxBytes === 'number' && Number.isFinite(record.maxBytes) && record.maxBytes > 0
      ? Math.floor(record.maxBytes)
      : undefined;
  return {
    taskId: record.taskId,
    mode: mode as TaskLogReadMode,
    ...(offset !== undefined ? { offset } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
  };
}

function parseTaskLogSearchRequest(raw: unknown): TaskLogSearchRequest | null {
  const record = asRecord(raw);
  if (!record || !isValidTaskId(record.taskId) || typeof record.query !== 'string') return null;
  const limit =
    typeof record.limit === 'number' && Number.isFinite(record.limit) && record.limit > 0
      ? Math.floor(record.limit)
      : undefined;
  return {
    taskId: record.taskId,
    query: record.query,
    ...(typeof record.regex === 'boolean' ? { regex: record.regex } : {}),
    ...(typeof record.ignoreCase === 'boolean' ? { ignoreCase: record.ignoreCase } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

/**
 * 后台任务完成提示里给出的完整日志路径（TaskNoteRow 解析后回传）。该路径等价于任务 id：
 * 只取文件名（兼容 Windows 盘符），必须是 task-logs 目录里的普通文件，符号链接与逃逸一律拒绝。
 */
function taskLogFile(raw: string): string | null {
  if (raw.includes('\0')) return null;
  const name = raw.split(/[/\\]/).at(-1) ?? '';
  if (!/^task-\d+-[0-9a-z]+\.log$/.test(name)) return null;
  const dir = taskLogsDir();
  const file = path.join(dir, name);
  try {
    const listed = lstatSync(file);
    if (!listed.isFile() || listed.isSymbolicLink()) return null;
    const root = realpathSync(dir);
    const real = realpathSync(file);
    const rel = path.relative(root, real);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    return real;
  } catch {
    return null;
  }
}

function readBounded(file: string | null): string | null {
  if (!file) return null;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 2_000_000) return null;
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * 工作区外、本会话 write/edit/apply_patch 写过的文件。
 * 请求路径须与写入记录词法相同且末端不是符号链接（写后换成链接不能借道读别处），
 * 解析后的真实文件也不能是密钥。messages 走会话 jsonl（readBotSessionMessages 按 mtime+size 缓存）。
 */
async function externalWrittenFile(request: unknown): Promise<string | null> {
  const record = asRecord(request);
  if (!record) return null;
  const conversationId = record.conversationId;
  const projectId = record.projectId;
  if (!isNonEmptyString(conversationId) || !isNonEmptyString(projectId)) return null;
  if (sourceAuthority?.conversation(conversationId)?.projectId !== projectId) return null;
  const target = resolveExternalRevealTarget(record.path);
  if (!target.ok) return null;
  const requested = path.resolve(record.path as string);
  if (isSecretFilePath(target.real) || isUnderSecretDirectory(target.real)) return null;
  const cwd = resolveLocalCwdForBrowser(conversationId);
  if (!cwd) return null;
  try {
    if (lstatSync(requested).isSymbolicLink()) return null;
    const messages = await readBotSessionMessages(
      path.join(app.getPath('userData'), 'agent', 'sessions'),
      sourceAuthority?.conversation(conversationId)?.sessionFile
    );
    return sessionWrittenPaths(messages, cwd).has(requested) ? target.real : null;
  } catch {
    return null;
  }
}

/** 工作区文件 { conversationId, projectId, rel }、会话写过的外部绝对路径，或后台任务日志路径 */
async function readFilesRequest(request: unknown): Promise<string | null> {
  if (typeof request === 'string') return readBounded(taskLogFile(request));
  const record = asRecord(request);
  if (!record) return null;
  // 带 rel 时只认工作区相对路径，附带的 path 不能改读别的文件
  if ('rel' in record) return readBounded(conversationFile(request));
  if ('path' in record) return readBounded(await externalWrittenFile(request));
  return null;
}

function listChildRunSummaries(parentId: string): ChildRunListResult {
  const sessionDir = agentSessionDir();
  const items = listChildRuns(sessionDir, parentId)
    .map((run) => {
      const located = resolveChildRunFile(sessionDir, parentId, run.childId);
      return {
        childId: run.childId,
        name: run.name,
        ...(run.title ? { title: run.title } : {}),
        ...(run.agentType ? { agentType: run.agentType } : {}),
        startedAt: run.startedAt,
        live: agentSessionIndex.isAlive(run.childId),
        available: Boolean(located && existsSync(located.path)),
      };
    })
    .sort(
      (left, right) => right.startedAt - left.startedAt || left.childId.localeCompare(right.childId)
    );
  return { ok: true, items };
}

async function readRegisteredChildRun(
  parentId: string,
  childId: string,
  beforeIndex?: number
): Promise<ParentHistoryTailResult> {
  const located = resolveChildRunFile(agentSessionDir(), parentId, childId);
  if (!located || !existsSync(located.path)) {
    return { ok: false, code: 'not-found', error: 'No child run for this conversation.' };
  }
  if (located.format === 'pi') return readSessionHistoryFile(located.path, beforeIndex);
  const timeline = projectSafeJournal((await EnsoSafeJournal.restore(located.path)).records);
  return { ok: true, messages: timeline.messages, baseIndex: 0 };
}

/**
 * 记忆服务的远程 LLM 补全入口（本地 GGUF chat 在服务进程内走 llama.cpp，不经 Main）。
 * worker 不在线 / 无候选模型时返回 null：服务侧任务保留 pending 到下次开库续跑。
 */
async function distillCompletion(): Promise<Complete | null> {
  const state = (
    readSettings()?.['enso-settings'] as { state?: Record<string, unknown> } | undefined
  )?.state;
  return remoteDistillCompletion(state);
}

function parseDistillReasoning(raw: unknown): ThinkingLevel | 'off' | undefined {
  if (raw === 'off') return 'off';
  if (typeof raw === 'string' && THINKING_LEVELS.includes(raw as ThinkingLevel)) {
    return raw as ThinkingLevel;
  }
  return undefined;
}

function distillCompletionTimeoutMs(reasoning: ThinkingLevel | 'off' | undefined): number {
  const base = titleSummaryTimeoutMs(1);
  if (!reasoning || reasoning === 'off' || reasoning === 'minimal' || reasoning === 'low') {
    return base;
  }
  if (reasoning === 'medium') return Math.max(base, 90_000);
  return Math.max(base, 150_000);
}

async function remoteDistillCompletion(
  state: Record<string, unknown> | undefined
): Promise<Complete | null> {
  if (!isAgentWorkerReady() || !state) return null;
  // 记忆提炼有自己的模型时排在最前；未设则完全走标题模型的既有回退链
  // （标题总结要快而便宜，提炼要质量，两者诉求不同）
  const candidates = await remoteCandidates(state, state.memoryDistillModel);
  if (candidates.length === 0) return null;
  const reasoning = parseDistillReasoning(state.memoryDistillReasoning);
  const timeoutMs = distillCompletionTimeoutMs(reasoning);
  return (systemPrompt, userText, options) =>
    completeText({
      systemPrompt,
      userText,
      candidates,
      timeoutMs,
      ...(reasoning ? { reasoning } : {}),
      ...(options?.messages && options.messages.length > 0
        ? { messages: options.messages.map((m) => ({ role: m.role, content: m.content })) }
        : {}),
      ...(options?.cacheSessionId ? { sessionId: options.cacheSessionId } : {}),
      ...(options?.cacheRetention ? { cacheRetention: options.cacheRetention } : {}),
      ...(options?.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
}

/** 冷开首屏当前代可见消息不足这么多条时，自动补拉上一代尾部窗口避免空屏 */
const COLD_OPEN_PRIOR_MIN_MESSAGES = 8;

function authoritativeSessionFile(conversationId: string): string | undefined {
  const fromRegistry = sourceAuthority?.conversation(conversationId)?.sessionFile;
  if (typeof fromRegistry === 'string' && fromRegistry.length > 0) return fromRegistry;
  const persisted = agentSessionIndex.persistedConversation(conversationId);
  return typeof persisted?.sessionFile === 'string' ? persisted.sessionFile : undefined;
}

export async function readPriorGenerationPage(
  conversationId: string,
  cursor: PriorGenerationCursor
): Promise<PriorGenerationPageResult> {
  const authority = sourceAuthority?.conversation(conversationId);
  const previousSessionFiles = authority?.previousSessionFiles ?? [];
  if (previousSessionFiles.length === 0) {
    return { ok: true, entries: [], cursor: null };
  }
  const sessionDir = path.join(app.getPath('userData'), 'agent', 'sessions');
  return readPriorGenerationPageFromFiles(
    sessionDir,
    previousSessionFiles,
    cursor,
    (file) => readHistoryBranch(file, sessionDir),
    { currentSessionFile: authority?.sessionFile }
  );
}

async function readParentHistoryTail(
  conversationId: string,
  beforeIndex?: number
): Promise<ParentHistoryTailResult> {
  const sessionFile = authoritativeSessionFile(conversationId);
  const tail = await readSessionHistoryFile(sessionFile, beforeIndex);
  if (beforeIndex !== undefined) return tail;

  const previousSessionFiles = sourceAuthority?.conversation(conversationId)?.previousSessionFiles;
  if (!previousSessionFiles || previousSessionFiles.length === 0) return tail;

  const lastGenCursor: PriorGenerationCursor = { genIndex: previousSessionFiles.length - 1 };
  // 当前代有足够可见消息：只需带上旧代起点游标，翻到顶再按需拉取
  if (tail.ok && tail.messages.length >= COLD_OPEN_PRIOR_MIN_MESSAGES) {
    return {
      ...tail,
      priorGenerations: { pages: [], cursor: lastGenCursor },
    };
  }

  // 当前代可见消息不足一页（含 0 条或刚换代尚无可见消息）：自动补拉上一代尾部窗口
  const prior = await readPriorGenerationPage(conversationId, lastGenCursor);
  if (!prior.ok) return tail;
  const priorGenerations: PriorGenerationsState = {
    pages: prior.entries,
    cursor: prior.cursor,
  };
  if (tail.ok) {
    return { ...tail, priorGenerations };
  }
  if (prior.entries.length > 0 || prior.cursor !== null) {
    return { ok: true, messages: [], baseIndex: 0, priorGenerations };
  }
  return tail;
}

const historyMemo = createFileMemo<{
  raw: unknown[];
  messageIds: (string | undefined)[];
  byteSizes: number[];
  messageIdByteSizes?: number[];
  customEntries: AgentSessionCustomEntry[];
}>({
  stat: (file) => {
    try {
      const { mtimeMs, size, ino, dev } = statSync(file);
      return { mtimeMs, size, ino, dev };
    } catch {
      return null;
    }
  },
});

/** 整文件解析结果按文件签名复用：远端上翻分页、秘书逐条读不再每次重新解析几十 MB */
async function readHistoryBranch(
  file: string,
  _sessionDir: string,
  options?: HistoryProjectionOptions
): Promise<{
  raw: unknown[];
  byteSizes: readonly number[];
  customEntries: AgentSessionCustomEntry[];
}> {
  const { readSessionBranch } = await import('../services/sessionJsonlReader');
  const cached = historyMemo.get(file, 'history', () => {
    const branch = readSessionBranch(file);
    const withIds = displayMessages(branch, { messageIds: true });
    const messageIds: (string | undefined)[] = new Array(withIds.length);
    const byteSizes: number[] = new Array(withIds.length);
    const raw = withIds.map((item, i) => {
      if (item && typeof item === 'object' && 'messageId' in item) {
        const { messageId, ...rest } = item as Record<string, unknown>;
        messageIds[i] = typeof messageId === 'string' ? messageId : undefined;
        byteSizes[i] = messageByteSize(rest);
        return rest;
      }
      byteSizes[i] = messageByteSize(item);
      return item;
    });
    return {
      raw,
      messageIds,
      byteSizes,
      customEntries: extractSessionCustomEntries(branch),
    };
  });
  if (!options?.messageIds) {
    return {
      raw: cached.raw,
      byteSizes: cached.byteSizes,
      customEntries: cached.customEntries,
    };
  }
  const raw = cached.raw.map((item, i) => {
    const messageId = cached.messageIds[i];
    return messageId && typeof item === 'object' && item !== null ? { ...item, messageId } : item;
  });
  let byteSizes = cached.messageIdByteSizes;
  if (!byteSizes) {
    byteSizes = raw.map(messageByteSize);
    cached.messageIdByteSizes = byteSizes;
  }
  return {
    raw,
    byteSizes,
    customEntries: cached.customEntries,
  };
}

async function displayHistory(
  file: string,
  sessionDir: string,
  options?: HistoryProjectionOptions
): Promise<unknown[]> {
  return (await readHistoryBranch(file, sessionDir, options)).raw;
}

/** 根会话 pi jsonl 的尾窗 / 分页投影；路径须落在 sessions 目录内 */
export async function readSessionHistoryFile(
  sessionFile: string | undefined,
  beforeIndex?: number,
  options?: HistoryProjectionOptions
): Promise<ParentHistoryTailResult> {
  const sessionDir = path.join(app.getPath('userData'), 'agent', 'sessions');
  const resolved = resolveParentHistoryFile(sessionDir, sessionFile);
  if (!resolved) {
    return {
      ok: false,
      code: sessionFile ? 'unavailable' : 'not-found',
      error: 'No parent history file.',
    };
  }
  if (!existsSync(resolved)) {
    return { ok: false, code: 'not-found', error: 'History file is missing.' };
  }
  try {
    const { raw, byteSizes, customEntries } = await readHistoryBranch(
      resolved,
      sessionDir,
      options
    );
    const page = projectWindow(raw, beforeIndex ?? raw.length, byteSizes);
    const scoped = filterHistoryCustomEntries(
      customEntries,
      page.messages,
      beforeIndex !== undefined
    );
    return {
      ok: true,
      ...page,
      ...(scoped.length > 0 ? { customEntries: scoped } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      code: 'unavailable',
      error: error instanceof Error ? error.message : 'Failed to read parent history.',
    };
  }
}

/**
 * 全量投影：秘书按绝对下标读单条消息、或取最近工具调用时才走这里。
 * 路径同样必须落在 sessions 目录内，读不到就返回空，让调用方报 not-found。
 */
async function readFullSessionHistory(
  sessionFile: string | undefined,
  options?: HistoryProjectionOptions
): Promise<ProjectedMessage[]> {
  const sessionDir = path.join(app.getPath('userData'), 'agent', 'sessions');
  const resolved = resolveParentHistoryFile(sessionDir, sessionFile);
  if (!resolved || !existsSync(resolved)) return [];
  try {
    return projectAll(await displayHistory(resolved, sessionDir, options));
  } catch {
    return [];
  }
}

/**
 * 秘书 session_read 的全文模式：优先按 jsonl entryId 取一条消息，下标只作兼容回退。
 * 下标口径与列表模式的 index 一致（投影后的绝对位置，baseIndex + 偏移），会话重建后会漂移。
 */
export async function readSessionMessage(
  sessionFile: string | undefined,
  target: { entryId: string } | { index: number }
): Promise<{ index: number; message: ProjectedMessage } | null> {
  return findHistoryMessage(
    await readFullSessionHistory(sessionFile, { messageIds: true }),
    target
  );
}

/** 秘书 session_activity：最近工具调用，不含任何工具输出（合并运行中尚未落盘的当轮调用） */
export async function readSessionActivity(
  sessionFile: string | undefined,
  limit: number,
  conversationId?: string
): Promise<SessionToolActivity[]> {
  const bounded = Math.min(
    ACTIVITY_LIMIT_MAX,
    Math.max(1, Math.floor(Number.isFinite(limit) ? limit : ACTIVITY_LIMIT_DEFAULT))
  );
  const live = conversationId ? agentSessionIndex.liveActivity(conversationId) : undefined;
  return projectSessionActivity(await readFullSessionHistory(sessionFile), bounded, live);
}

/** 秘书 session_stats：对全量投影跑一次性统计，并合并运行中会话尚未落盘的当轮实时活动 */
export async function readSessionHistoryStats(
  sessionFile: string | undefined,
  conversationId?: string
): Promise<SessionHistoryStats | null> {
  const messages = await readFullSessionHistory(sessionFile);
  const live = conversationId ? agentSessionIndex.liveActivity(conversationId) : undefined;
  const hasLive = Boolean(
    live && (live.calls.some((call) => call.name) || live.lastActivityAt !== null)
  );
  if (messages.length === 0 && !hasLive) return null;
  return projectSessionHistoryStats(messages, Date.now(), live);
}

/**
 * 手机第二屏只持有裸 sessionId，而会话命令已收紧为 exact identity。身份解析与 spawn
 * 准入是策略，留在本文件（与渲染层走同一套 exactIdentity / persistedRootSpawn 守卫）；
 * pairHost 只做传输。解析不出身份就丢弃命令，不降级成按 sessionId 盲发。
 */
/**
 * 会话结束 / 闲置回收 / 压缩完成：从权威 jsonl 异步蒸馏长期记忆（开关、幂等、水位、失败全在
 * memoryHost / BotMemoryService 内收口）。返回 bot 绑定供调用方做后续处理。
 */
function distillSessionMemory(identity: SessionIdentity) {
  const conversation = sourceAuthority?.conversation(identity.sessionId);
  // 隐身会话永不蒸馏：不建 session_cursors，于是不进 dream、不进记忆文档、不进 FTS。
  // 子会话、coworker 与 btw 旁路随各自的归属会话一起隐身
  if (authorityOwnerOf(identity)?.memoryHidden) return conversation?.bot;
  const sessionFile = agentSessionIndex.sessionFile(identity);
  if (sessionFile) {
    const project = conversation ? sourceAuthority?.project(conversation.projectId) : undefined;
    const projectId = project?.state === 'active' ? project.projectId : null;
    if (conversation?.bot) {
      const memory = getBotServices()?.memory.context({ ...conversation, projectId });
      if (memory?.enabled) {
        try {
          getMemoryV2Service().prewarmSessionSearchIndexFile(
            identity.sessionId,
            sessionFile,
            distillSpaceId(memory.context)
          );
        } catch {}
      }
      void getBotServices()?.memory.distill({ ...conversation, sessionFile });
    } else if (!isSecretaryProject(project) || project?.state === 'active') {
      try {
        getMemoryV2Service().prewarmSessionSearchIndexFile(
          identity.sessionId,
          sessionFile,
          distillSpaceId(memorySpaceContext({ projectId }))
        );
      } catch {}
      // 已删秘书的会话：私有空间已删，项目一撤 projectId 就成了 null，会落进全局
      scheduleMemoryDistill(
        {
          sessionId: identity.sessionId,
          sessionFile,
          projectId,
        },
        { continueFromLastJob: true }
      ).catch((error: unknown) =>
        console.warn('[memory] schedule distill failed', {
          sessionId: identity.sessionId,
          error: error instanceof Error ? error.message : String(error),
        })
      );
    }
  }
  return conversation?.bot;
}

/**
 * 会话的权威归属：自己挂在权威表上就用自己，子会话（`parent::cw-x`）和 btw 旁路
 * 不在权威表上，沿它们挂载的父会话查。
 */
function authorityOwnerOf(identity: SessionIdentity) {
  const own = sourceAuthority?.conversation(identity.sessionId);
  if (own) return own;
  const parentId = agentSessionIndex.btwParent(identity.sessionId) ?? rootSessionId(identity);
  return parentId === identity.sessionId ? undefined : sourceAuthority?.conversation(parentId);
}

/**
 * 隐身会话只拦「把这段正文写进记忆」的 op：读、检索与删除照旧。
 * write / capture 的 delete 是删除记忆，不算写入。
 */
function memoryWriteOp(op: MemoryOp, params: unknown): boolean {
  if (op !== 'write' && op !== 'capture') return false;
  const action =
    params && typeof params === 'object' && !Array.isArray(params)
      ? (params as Record<string, unknown>).action
      : undefined;
  return action !== 'delete';
}

function botControlError(sessionId: unknown): { ok: false; error: string } | undefined {
  return typeof sessionId === 'string' && sourceAuthority?.conversation(sessionId)?.bot
    ? { ok: false, error: 'Bot sessions must use Bot services for execution and policy changes.' }
    : undefined;
}

/** 浏览器会话键：Bot 聊天（含委派子会话）共享一个，其余按会话隔离 */
function browserKeyFor(sessionId: string): string {
  return browserSessionKey(
    sessionId,
    sourceAuthority?.conversation(sessionId)?.bot,
    (id) => getBotServices()?.delegations.chatIdOf(id),
    (chatId) => getBotServices()?.chats.rootOf(chatId)?.id ?? chatId
  );
}

const sharesBrowser = (sessionId: string) => browserKeyFor(sessionId) !== sessionId;

/** 共享浏览器里按成员会话加标签锁；委派子会话按它自己的会话占用 */
function browserActorFor(sessionId: string): BrowserActor | undefined {
  if (!sharesBrowser(sessionId)) return undefined;
  const botId = sourceAuthority?.conversation(sessionId)?.bot?.botId;
  const name = botId ? getBotServices()?.bots.get(botId)?.name : undefined;
  return { sessionId, name: name ?? 'Another member' };
}

/** Bot 会话的截图留最近 3 张给 send_image（子会话截的图归到父会话）；非 Bot 会话不缓存 */
function cacheBotScreenshots(
  identity: SessionIdentity | ChildSessionIdentity,
  shots: readonly unknown[],
  source: 'web' | 'desktop'
): void {
  const sessionId = rootSessionId(identity);
  if (!sourceAuthority?.conversation(sessionId)?.bot) return;
  for (const shot of shots) {
    const data = shot && typeof shot === 'object' ? (shot as { data?: unknown }).data : undefined;
    if (typeof data === 'string' && data)
      botScreenshots.push(sessionId, { data: Buffer.from(data, 'base64'), source });
  }
}

function wirePairAgentBridge(): void {
  setPairPushContext({
    // 完成推送的判据：根会话自身已报 idle 后树里还有没有活
    backgroundWorkRunning: (sessionId) => {
      const tree = pluginSessionStates.status(sessionId);
      return (
        treeWorkRunning(tree.state, backgroundTaskStates.tasksInTree(tree.sessionId)) ||
        observedSubagentsRunning(tree.sessionId)
      );
    },
    sessionTitle: (sessionId) => {
      const bot = sourceAuthority?.conversation(sessionId)?.bot;
      return bot ? getBotServices()?.bots.get(bot.botId)?.name : undefined;
    },
  });
}

/** 开关与模型以 Main 自读的设置为准；回退链上全部可解析的候选一次性下发，worker 依次尝试 */
async function requestTitleSummary(
  conversationId: string,
  input: TitleSummaryInput,
  sessionModel?: { providerId: string; modelId: string }
): Promise<AgentActionResult> {
  const state = (
    readSettings()?.['enso-settings'] as { state?: Record<string, unknown> } | undefined
  )?.state;
  if (state?.titleSummaryEnabled !== true) {
    return { ok: false, error: 'title summary disabled' };
  }
  const candidates = await resolveCandidateRefs(titleModelCandidates(state, sessionModel));
  if (!candidates) return { ok: false, error: 'model credentials unavailable' };
  if (candidates.length === 0) return { ok: false, error: 'no usable title model' };
  return summarizeConversationTitle(conversationId, input, candidates);
}

async function resolveCandidateRefs(
  refs: readonly { providerId: string; modelId: string }[]
): Promise<SpawnModelConfig[] | null> {
  let credentialKeys: ReadonlySet<string>;
  try {
    credentialKeys = await readStoredOauthCredentialKeys();
  } catch {
    return null;
  }
  const candidates: SpawnModelConfig[] = [];
  for (const candidate of refs) {
    const resolved = resolveModelSelection(candidate.providerId, candidate.modelId, credentialKeys);
    if (resolved.ok && resolved.selection) {
      candidates.push(resolved.selection.config);
      continue;
    }
    // 丢弃必须留痕：用户报「设置了总结模型却还是对话模型生成」时，这是唯一能区分
    // 「所选模型不可用被跳过」与「worker 侧候选失败回落」的线索，静默丢弃两边都查不出来
    console.warn(
      `[summary-model] skipped ${candidate.providerId}/${candidate.modelId}: ${resolved.ok ? 'no selection' : resolved.error}`
    );
  }
  return candidates;
}

const TOOL_BATCH_LABEL_TIMEOUT_MS = 15_000;

/** 工具批次标签有独立开关和独立模型（都缺省关 / 跟随默认）；任何失败静默跳过，组头照旧显示计数 */
async function labelToolBatch(identity: SessionIdentity, digest: ToolBatchDigest): Promise<void> {
  const state = (
    readSettings()?.['enso-settings'] as { state?: Record<string, unknown> } | undefined
  )?.state;
  if (state?.toolBatchLabelEnabled !== true) return;
  const candidates = await resolveCandidateRefs(toolBatchLabelModelCandidates(state));
  if (!candidates?.length) return;
  try {
    const label = cleanToolBatchLabel(
      await completeText({
        systemPrompt: TOOL_BATCH_LABEL_SYSTEM_PROMPT,
        userText: toolBatchLabelPrompt(digest),
        candidates,
        timeoutMs: TOOL_BATCH_LABEL_TIMEOUT_MS,
        maxTokens: 128,
        reasoning: 'off',
      })
    );
    if (label)
      appendSessionCustomEntry(identity, {
        kind: 'tool-batch-label',
        callId: digest.callId,
        label,
        at: Date.now(),
      });
  } catch {
    // 标签是锦上添花
  }
}

/** 带排队 id 的投递先过账本：重复的拒收，没送到 worker 的撤销记账 */
function deliverQueuedOnce(
  sessionId: string,
  queuedId: string | undefined,
  send: () => AgentActionResult
): AgentActionResult {
  if (queuedId === undefined) return send();
  if (!claimQueuedDelivery(sessionId, queuedId)) {
    return { ok: false, error: DUPLICATE_QUEUED_DELIVERY };
  }
  const result = send();
  if (!result.ok) releaseQueuedDelivery(sessionId, queuedId);
  return result;
}

function wirePairSessionHost(): void {
  configurePairSessionHost({
    isAlive: (sessionId) => agentSessionIndex.isAlive(sessionId),
    requestSnapshot: (sessionId) => {
      requestSnapshot(sessionId);
    },
    spawn: (request) => spawnRootFromMain(request),
    prompt: (sessionId, text, images, queuedId) => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      if (!identity) return { ok: false, error: STALE_SESSION_ERROR };
      return deliverQueuedOnce(identity.sessionId, queuedId, () =>
        promptSession(identity, text, images, randomUUID())
      );
    },
    steer: (sessionId, text, images, queuedId) => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      if (!identity) return { ok: false, error: STALE_SESSION_ERROR };
      return deliverQueuedOnce(identity.sessionId, queuedId, () =>
        steerSession(identity, text, images)
      );
    },
    liveStatus: (sessionId) => {
      const state = observedOwnSessionStatus(sessionId).state;
      // waiting = 轮内挂着提问/审批，仍算在跑；error 是上一轮失败，worker 已能接新 prompt
      return state === 'running' || state === 'waiting' ? 'running' : 'idle';
    },
    abort: (sessionId) => {
      const identity = exactIdentity(sessionId);
      if (identity) abortSession(identity);
    },
    setModel: (sessionId, providerId, modelId) => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = rootIdentity(sessionId);
      if (!identity) return;
      void readStoredOauthCredentialKeys()
        .then((keys) => setSessionModel(identity, providerId, modelId, keys))
        .catch(() => {});
    },
    setReasoning: (sessionId, enabled, level) => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      if (!identity) return;
      const thinking = isSessionThinkingLevel(level) ? level : undefined;
      setSessionReasoning(identity, enabled, thinking);
    },
    setThinking: (sessionId, level) => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      if (!identity || !isSessionThinkingLevel(level)) return;
      setSessionThinking(identity, level);
    },
    compact: (sessionId, instructions) => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      if (identity) compactSession(identity, instructions);
    },
    rewind: (sessionId, userIndexFromEnd, restoreFiles) => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      if (identity) rewindSession(identity, userIndexFromEnd, restoreFiles);
    },
    retry: (sessionId) => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      if (identity) retrySession(identity);
    },
    stopTask: (sessionId, taskId) => {
      stopBackgroundTask(sessionId, taskId);
    },
    stopSubagent: (sessionId, agentId) => {
      const identity = exactIdentity(sessionId);
      if (identity) stopSubagent(identity, agentId);
    },
    createAuthority: (sessionId, projectId) => {
      const project = sourceAuthority?.project(projectId);
      if (!sourceAuthority || !project || project.state !== 'active') return;
      sourceAuthority.createConversation({
        requestId: randomUUID(),
        projectId,
        projectVersion: project.version,
        conversationId: sessionId,
      });
    },
    summarizeTitle: (sessionId, input, sessionModel) =>
      requestTitleSummary(sessionId, input, sessionModel),
    stallTimeoutMs: () => {
      const state = (
        readSettings()?.['enso-settings'] as { state?: Record<string, unknown> } | undefined
      )?.state;
      const minutes = Number(state?.generationStallTimeoutMin);
      return Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : 0;
    },
    worktreePath: (sessionId) => sessionWorktree(sessionId)?.path,
    worktreeMissing: (sessionId) => {
      const worktree = sessionWorktree(sessionId);
      return Boolean(worktree && !existsSync(worktree.path));
    },
    projectPath: (projectId) => {
      const project = sourceAuthority?.project(projectId);
      return project?.state === 'active' ? project.canonicalPath : undefined;
    },
    loadLocalSkills: () => readSettingsState()?.loadLocalSkills === true,
  });
}

function agentControlContext(
  identity: SessionIdentity | ChildSessionIdentity
): AgentControlContext | undefined {
  const root = 'parent' in identity ? identity.parent : identity;
  const conversation = sourceAuthority?.conversation(root.sessionId);
  const project = conversation ? sourceAuthority?.project(conversation.projectId) : undefined;
  if (project?.state !== 'active') return undefined;
  return {
    owner: { ownerId: root.sessionId, projectId: project.projectId, kind: 'chatSession' },
    actor: {
      kind: 'agent',
      actorId: root.sessionId,
      ownerId: root.sessionId,
      projectId: project.projectId,
      identity: root,
    },
  };
}

async function runAgentControl(
  identity: SessionIdentity | ChildSessionIdentity,
  requestId: string,
  request: Extract<AgentWorkerEvent, { type: 'agent-control-invoke' }>['request'],
  signal: AbortSignal
): Promise<AgentControlToolResponse> {
  const context = agentControlContext(identity);
  if (!context || !agentService) {
    return { ok: false, code: 'runtime-unavailable', error: 'Agent control is unavailable.' };
  }
  const base = { context, requestId };
  switch (request.operation) {
    case 'spawn': {
      const spawned = await agentService.spawn({
        ...base,
        mode: request.mode,
        ...(request.name ? { name: request.name } : {}),
        description: request.description,
        prompt: request.prompt,
        ...(request.agentType ? { agentType: request.agentType } : {}),
        ...(request.model ? { model: request.model } : {}),
        ...(request.thinking ? { thinking: request.thinking } : {}),
        ...(request.seedContext ? { seedContext: request.seedContext } : {}),
        ...(request.schema !== undefined ? { schema: request.schema } : {}),
        ...(request.gate ? { gate: request.gate } : {}),
      });
      if (!spawned.ok || !request.wait) return spawned;
      const waited = await agentService.wait(
        { context, requestId: `${requestId}:wait`, runIds: [spawned.value.runId], until: 'all' },
        signal
      );
      return waited.ok ? { ok: true, value: { ...spawned.value, report: waited.value } } : waited;
    }
    case 'send': {
      const sent = await agentService.send({
        ...base,
        agentId: request.agentId,
        message: request.message,
        delivery: request.delivery,
        ...(request.expectedRunId ? { expectedRunId: request.expectedRunId } : {}),
        ...(request.schema !== undefined ? { schema: request.schema } : {}),
        ...(request.gate ? { gate: request.gate } : {}),
      });
      if (!sent.ok || !request.wait) return sent;
      const waited = await agentService.wait(
        { context, requestId: `${requestId}:wait`, runIds: [sent.value.runId], until: 'all' },
        signal
      );
      return waited.ok ? { ok: true, value: { ...sent.value, report: waited.value } } : waited;
    }
    case 'wait':
      return agentService.wait(
        {
          ...base,
          runIds: request.runIds,
          until: request.until,
          ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
        },
        signal
      );
    case 'report':
      return agentService.report({ ...base, runId: request.runId });
    case 'list':
      return agentService.list({
        ...base,
        ...(request.status ? { status: request.status } : {}),
        ...(request.cursor ? { cursor: request.cursor } : {}),
        limit: request.limit,
      });
    case 'message':
      return agentService.message({ ...base, to: request.to, text: request.text });
    case 'stop':
      return agentService.stop({ ...base, runId: request.runId });
    case 'dismiss':
      return agentService.dismiss({ ...base, agentId: request.agentId });
    case 'resume':
      return agentService.resume({ ...base, agentId: request.agentId });
  }
}

export function registerAgentHandlers(): void {
  setDemandOwnerResolver((source) => demandRequesterIsOwner(source, pluginOwnerBindings()));
  setPluginSessionKindProbe((sessionId) =>
    isSecretaryConversation(sessionId) ? 'secretary' : 'normal'
  );
  setPluginProjectRemoteProbe(sessionProjectRemote);
  setDemandSessionReassignedHook(releaseReassignedDemandClaims);
  getDemandThreadStore();
  setPreferredClaimOwnerResolver(
    (key) => peekDemandThreadStore()?.resolveOwnerForClaimKey(key) ?? null
  );
  registerPluginSessionBridge(
    (sessionId) => {
      const identity = agentSessionIndex.currentIdentity(sessionId);
      if (!identity || 'parent' in identity || !agentSessionIndex.isReady(identity))
        return undefined;
      return identity;
    },
    (sessionId, input) => {
      const conversation = sourceAuthority?.conversation(sessionId);
      const project = conversation ? sourceAuthority?.project(conversation.projectId) : undefined;
      return resolvePluginInjectDelivery({
        ...input,
        isSecretarySession: isSecretaryProject(project),
        ownerBindings: pluginOwnerBindings(),
        redact: redactSecrets,
      });
    }
  );
  const sessionSource = () => ({
    conversations: sourceAuthority?.projection().conversations ?? [],
    persisted: (id: string) => agentSessionIndex.persistedConversation(id),
    running: (id: string) => agentSessionIndex.workspaceTreeRunning(id),
    state: (id: string) => pluginSessionStates.status(id).state,
  });
  setPluginSessionDirectory({
    list: (origin) => listProjectSessions({ ...sessionSource(), origin }),
    listAll: (options) =>
      listAllSessions({
        ...sessionSource(),
        projects: sourceAuthority?.projection().projects ?? [],
        includeSecretary: options?.includeSecretary === true,
        secretaryName: pluginSecretaryName,
      }),
    status: (sessionId) => observedSessionStatus(sessionId),
  });
  // 插件注入没打开的秘书会话：窗口里没有它，由 Main 按持久化记录恢复
  setPluginSessionResume(async (sessionId) =>
    isSecretaryConversation(sessionId) ? resumeRootFromMain(sessionId) : null
  );
  setPluginPhonePush(pushToBackgroundPhones);
  // 插件替用户回答提问：与桌面端、手机端同一条路径，谁先答算谁的
  setPluginAskAnswerer((sessionId, requestId, answer) => {
    const result = answerAskAsUserFromMain(sessionId, requestId, answer);
    return result.ok ? { ok: true } : { ok: false, error: result.error ?? '回答失败' };
  });
  wirePairAgentBridge();
  wirePairSessionHost();
  configureMemoryDistill({ complete: distillCompletion });
  const agentDataDir = path.join(app.getPath('userData'), 'agent');
  sourceAuthority = new SourceAuthorityRegistry({
    registryFile: path.join(agentDataDir, 'source-registry.json'),
    safeSessionRoot: path.join(agentDataDir, 'sessions'),
    legacySettings: readSettings,
    resolveSshConnection: (id) => {
      const row = getSshConnectionStore().getSecret(id);
      return row ? { host: row.host, user: row.user, name: row.name } : null;
    },
    onChanged: (projection) => {
      broadcastToRenderers(IPC_CHANNELS.SOURCE_AUTHORITY_CHANGED, projection);
    },
  });
  setMemoryHiddenSessionKeysProvider(() => sourceAuthority?.memoryHiddenSessionKeys() ?? new Set());
  setMemorySessionFilesResolver((sessionId) => {
    const conversation = sourceAuthority?.conversation(sessionId);
    if (!conversation) return [];
    const files = [...(conversation.previousSessionFiles ?? [])];
    if (conversation.sessionFile) files.push(conversation.sessionFile);
    return files;
  });
  sourceAuthority.ensureScratchProject(path.join(app.getPath('userData'), 'scratch'));
  setMemoryProjectRootResolver((spaceId) => {
    if (!spaceId.startsWith('proj:')) return null;
    const project = sourceAuthority?.project(spaceId.slice('proj:'.length));
    if (!project || project.kind === 'ssh') return null;
    return project.canonicalPath ?? null;
  });
  try {
    adoptMergedProjectWorktrees();
  } catch (error) {
    console.warn('[worktree] 合并项目的 worktree 登记迁移失败，下次启动重试', error);
  }
  // 每个秘书一个隐藏项目：按路径幂等，default 仍是 userData/secretary/workspace
  ensureSecretaryProjects();
  const secretaryImages = new SecretaryImageStore({
    root: secretaryImagesRoot(app.getPath('userData')),
    references: (conversationId) =>
      sessionFileReferences(sourceAuthority?.conversation(conversationId)?.sessionFile),
  });
  setSecretaryImageStore(secretaryImages);
  // 启动后扫一次，不和启动抢 IO
  setTimeout(() => void secretaryImages.sweep(), 15_000).unref();
  const secretaryReports = new SecretaryReportStore({
    root: secretaryReportsRoot(app.getPath('userData')),
    roots: (conversationId) =>
      reportImageRoots(sessionWorktree(agentSessionIndex.workspaceRoot(conversationId))?.path),
  });
  setSecretaryReportStore(secretaryReports);
  setSecretaryReportResolver((conversationId, name) =>
    secretaryReports.imageFile(conversationId, name)
  );
  // 报告截图留 7 天：启动后扫一次，之后每天一次
  setTimeout(() => {
    void secretaryReports.sweep();
    setInterval(() => void secretaryReports.sweep(), 24 * 60 * 60 * 1000).unref();
  }, 20_000).unref();
  setBrowserFileRootResolver((conversationId) => {
    const conversation = sourceAuthority?.conversation(conversationId);
    const project = conversation ? sourceAuthority?.project(conversation.projectId) : undefined;
    const cwd = pickBrowserFileRoot({
      conversation,
      project,
      worktree: sessionWorktree(conversationId),
    });
    if (!cwd) return null;
    try {
      return statSync(cwd).isDirectory() ? cwd : null;
    } catch {
      return null;
    }
  });
  sourceBindings = new ActiveConversationRegistry({
    authority: sourceAuthority,
    sessionIndex: agentSessionIndex,
    isMainWebContents: isMainRenderer,
    resolveDefaultModel: () => {
      const state = asRecord(asRecord(readSettings()?.['enso-settings'])?.state);
      const selection = asRecord(state?.defaultModel);
      return selection &&
        typeof selection.providerId === 'string' &&
        typeof selection.modelId === 'string'
        ? { providerId: selection.providerId, modelId: selection.modelId }
        : null;
    },
  });
  dispatchService = new AgentDispatchService({
    sourceRegistry: sourceBindings,
    sessionIndex: agentSessionIndex,
    restoreClaimed: (childSessionId) => agentService?.claimsRestartChild(childSessionId) ?? false,
    readStoredOauthCredentialKeys,
    emitRendererEvent: broadcastAgentEvent,
    emitDispatchEvent: (ownerWebContentsId, dispatchEvent) => {
      const owner = webContentsOrRemote(ownerWebContentsId);
      if (owner && !owner.isDestroyed()) {
        owner.send(IPC_CHANNELS.AGENT_DISPATCH_EVENT, dispatchEvent);
      }
    },
    host: {
      registrySnapshot: agentTypeRegistrySnapshot,
      // 派发继承父会话模型：父会话是虚拟模型时子会话同样按虚拟模型路由
      resolveModel: (providerId, modelId, credentialKeys) =>
        resolveModelSelection(providerId, modelId, credentialKeys, { allowVirtual: true }),
      resolveAgentType: (typeKey, parentModel, credentialKeys, parentConversationId) =>
        resolveAgentTypeSpawnConfig(
          typeKey,
          parentModel,
          credentialKeys,
          parentConversationId
            ? {
                parentSessionId: parentConversationId,
                projectId: projectIdFor(parentConversationId),
                remote: remoteConfigFor(parentConversationId) !== undefined,
              }
            : undefined
        ),
      resolveSubagentModel: resolveSubagentModelSelection,
      spawnParent: spawnBoundSession,
      spawnChild: spawnChildSession,
      promptChild: promptChildSession,
      appendCustomEntry: appendSessionCustomEntry,
      // 复用 subagent 完成回报的 agent-notify；发起派发的窗口已关则不追发
      notifyParent: (identity, { text, urgent, ownerWebContentsId }) => {
        const owner = webContentsOrRemote(ownerWebContentsId);
        if (!owner || owner.isDestroyed()) return { ok: false, error: 'Owner window closed.' };
        return sendAgentCommand({
          type: 'agent-notify',
          identity: { sessionId: identity.sessionId, generation: identity.generation },
          text,
          urgent,
        });
      },
      dismissChild: dismissChildSession,
      resumeCoworker: resumeCoworkerSession,
    },
  });

  upstreamRecovery?.dispose();
  upstreamRecovery = createUpstreamRecoveryService({
    onWake(event) {
      if (event.waiter.kind === 'subagent') {
        void agentService?.wakeUpstream(event.waiter.id);
        return true;
      }
      const handled = upstreamSessionWakeHandler?.(event.waiter.id, event.reason);
      // 驱动者明说「会话还在 waiting 但此刻接不住」：重排倒计时，稍后真正重试
      if (handled === 'retry') return false;
      if (handled !== true) {
        try {
          broadcastToRenderers(IPC_CHANNELS.AGENT_UPSTREAM_WAKE_EVENT, {
            conversationId: event.waiter.id,
            reason: event.reason,
          });
        } catch {
          // renderer 已销毁
        }
      }
      return true;
    },
    onHealthChange(snapshots: ProviderHealthSnapshot[]) {
      try {
        broadcastToRenderers(
          IPC_CHANNELS.AGENT_UPSTREAM_HEALTH_EVENT,
          withProviderNames(snapshots)
        );
      } catch {
        // renderer 已销毁
      }
    },
  });
  setClaimSessionProtectedCheck(
    (sessionId) => upstreamRecovery?.getWaiter(sessionId) !== undefined
  );

  agentService = new AgentService({
    ledger: fileAgentRunLedger(path.join(app.getPath('userData'), 'agent', 'subagent-runs.json')),
    restartCheckpoint: coldRestartChildren(),
    upstreamRecovery,
    notify: (context, text, urgent) => {
      // 投给父会话当前 generation：换代前派出的 Run 结束后照样通知接续的会话
      const identity = rootIdentity(context.owner.ownerId);
      if (identity) sendAgentCommand({ type: 'agent-notify', identity, text, urgent });
    },
    onProgress: (ownerId, runs) => {
      notePairPowerSubagents(
        ownerId,
        runs.map((run) => run.runId)
      );
      subagentProgressPush.update(ownerId, runs);
    },
    childTasks: (sessionId) => backgroundTaskStates.tasks(sessionId),
    allowedModes: (context) => {
      const state = readSettingsState() ?? {};
      const projects = Array.isArray(state.projects) ? state.projects : [];
      const project = projects.find(
        (entry) =>
          entry &&
          typeof entry === 'object' &&
          (entry as { id?: unknown }).id === context.owner.projectId
      ) as { disabledBuiltinTools?: unknown; subagentAllowedModes?: unknown } | undefined;
      const disabled = resolveDisabledBuiltinTools(state.disabledBuiltinTools, {
        disabledBuiltinTools: project?.disabledBuiltinTools,
      });
      return new Set(
        effectiveSubagentAllowedModes(
          project?.subagentAllowedModes ?? state.subagentAllowedModes,
          disabled
        )
      );
    },
    runtime: {
      // 额度由 Main 决定：全局设置 subagentRequestBudget，子代理类型可覆盖；0 = 不计数
      requestBudgetFor: (agentType) => resolveSubagentRequestBudget(agentType),
      spawn: (input) =>
        dispatchService!.spawnControlledAgent({
          agentId: input.agentId,
          parentConversationId: input.context.owner.ownerId,
          name: input.name ?? input.description,
          description: input.description,
          mode: input.mode,
          ...(input.agentType ? { agentType: input.agentType } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.thinking ? { thinking: input.thinking } : {}),
          ...(input.seedContext ? { seedContext: input.seedContext } : {}),
        }),
      prompt: async (input) =>
        promptChildSession(
          input.identity,
          input.runId,
          {
            text: input.prompt,
            images: [],
            fileMentions: [],
            // 只有 AgentService 的子代理 Run 计请求预算；派发服务的 Bot 成员不带这个标记
          },
          input.requestBudget
        ),
      steer: async (input) => steerSession(input.identity, input.prompt),
      stop: async (input) => abortSession(input.identity),
      dismiss: async (input) => dismissChildSession(input.identity.parent, input.identity, false),
      resume: (input) =>
        dispatchService!.resumeControlledAgent(
          input.context.owner.ownerId,
          input.identity,
          input.spawn
        ),
      retry: async (input) =>
        retrySession(input.identity, true, {
          turnId: input.runId,
          requestBudget: input.requestBudget,
          requestsUsed: input.requestsUsed,
        }),
      validate: async (input) => {
        const source = sourceBindings?.resolveParentSource(input.context.owner.ownerId);
        if (!source) return { ok: false, error: 'Agent parent workspace is unavailable.' };
        return validateAgentRun({
          cwd: authoritativeSpawnCwd(source.parentConversationId) ?? source.parentProjectPath,
          ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.schema !== undefined ? { schema: input.schema } : {}),
          ...(input.gate ? { gate: input.gate } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        });
      },
    },
  });
  onConversationsRemoved((ids) => {
    for (const id of ids) agentService?.abandonOwner(id);
  });

  const humanTimeouts = new HumanRequestTimeouts({
    now: Date.now,
    expire: (identity, kind, requestId) => {
      sendAgentCommand({ type: 'request-timeout', identity, kind, requestId });
    },
  });
  setInterval(() => humanTimeouts.check(), 1000).unref();
  powerMonitor.on('resume', () => {
    humanTimeouts.check();
    // 睡眠期间墙钟照走但定时器停跑：watchdog 拿跨睡眠时长判静默必误报，
    // headless 与渲染器两侧看门狗各自重置心跳重新计时
    resetStallBeatsForSystemResume();
    broadcastToRenderers(IPC_CHANNELS.SYSTEM_RESUMED);
  });

  setAgentEventListener((incomingEvent) => {
    // 换代（Main 不退）：会话不算失败、不进会话广播；只有子代理服务按断点把被打断的 Run 接着跑
    if (incomingEvent.type === 'worker-swapped') {
      agentService?.observe({ type: 'worker-exited' });
      return;
    }
    const workerEvent = markExitInterrupted(incomingEvent);
    noteClaimLiveness(workerEvent);
    // MCP 旁路事件不属于任何会话：只转发到独立通道 / 落 token，不进 dispatch 与会话广播
    if (workerEvent.type === 'mcp-status') {
      recordMcpStatus(workerEvent);
      pushMcpStatus(workerEvent);
      return;
    }
    if (workerEvent.type === 'worker-exited') {
      for (const controller of pendingAgentControl.values()) controller.abort();
      pendingAgentControl.clear();
      for (const controller of pendingComputer.values()) controller.abort();
      pendingComputer.clear();
      for (const controller of pendingPluginTools.values()) controller.abort();
      pendingPluginTools.clear();
      sessionDesktop().closeAllComputers();
      for (const targetId of pendingWorktreeForks.keys()) discardForkWorktree(targetId);
      // worker 死后连接全部失效：清掉残留状态，避免设置页长期显示假 ready
      clearMcpStatuses();
      pushMcpStatus({ type: 'mcp-status-cleared' });
    }
    // 手动重读结果按 requestId 在 agentHost 结算给 invoke 等待者；无主的迟到结果直接丢弃，
    // 绝不进普通事件流（renderer 的 snapshot 分支有 started / 审批副作用）
    if (workerEvent.type === 'tool-batch-completed') {
      void labelToolBatch(workerEvent.identity, workerEvent.digest);
      return;
    }
    if (workerEvent.type === 'memory-distill-ready') {
      distillSessionMemory(workerEvent.identity);
      return;
    }
    // 重启认回的后台命令在空闲会话里结束：按恢复清单打开它，worker 打开后开一轮交付结果
    if (workerEvent.type === 'session-wake-requested') {
      void wakeColdRestartSession(workerEvent.sessionId, resumeRootFromRestartManifest).then(
        (result) =>
          console.log(
            `[graceful-restart] wake ${workerEvent.sessionId.slice(0, 8)} ${result.ok ? 'ok' : `skipped: ${result.error}`}`
          )
      );
      return;
    }
    if (workerEvent.type === 'session-reminder-due') {
      void wakeForReminder(workerEvent.sessionId).catch((error: unknown) =>
        console.warn('[reminder] wake failed:', error instanceof Error ? error.message : error)
      );
      return;
    }
    if (workerEvent.type === 'session-reminders-changed') {
      try {
        broadcastToRenderers(IPC_CHANNELS.AGENT_REMINDERS_CHANGED, {
          sessionId: workerEvent.sessionId,
          reminders: workerEvent.reminders,
        });
      } catch {
        // renderer 已崩但 webContents 对象还在
      }
      notifySecretaryChanged();
      return;
    }
    // 断点已落盘：记下停在安全点的子会话，worker 退出时它们的 Run 等父会话就绪后接着跑
    if (workerEvent.type === 'graceful-restart-ready')
      agentService?.noteRestartCheckpoint(workerEvent.checkpoint.sessions);
    if (
      workerEvent.type === 'session-reloaded' ||
      workerEvent.type === 'workspace-lock-result' ||
      workerEvent.type === 'oauth-pool-select' ||
      workerEvent.type === 'privacy-mask-ledger' ||
      workerEvent.type === 'mcp-oauth-refresh' ||
      workerEvent.type === 'plugin-mcp-result' ||
      workerEvent.type === 'plugin-agent-event' ||
      workerEvent.type === 'workspace-unlock-result' ||
      workerEvent.type === 'graceful-restart-deferred' ||
      workerEvent.type === 'graceful-restart-ready' ||
      workerEvent.type === 'background-tasks-detached'
    )
      return;
    dispatchService?.observe(workerEvent);
    agentService?.observe(workerEvent);
    botWorkerObserver?.(workerEvent);
    humanTimeouts.observe(workerEvent);
    if (
      workerEvent.type === 'turn-completed' &&
      !workerEvent.aborted &&
      !('parent' in workerEvent.identity) &&
      workerEvent.provider
    ) {
      upstreamRecovery?.reportSuccess(workerEvent.provider, workerEvent.identity.sessionId);
    }
    if (workerEvent.type === 'turn-completed' || workerEvent.type === 'turn-failed') {
      const file = agentSessionIndex.sessionFile(workerEvent.identity);
      if (file) {
        void ingestSessionJsonl(
          path.join(app.getPath('userData'), 'agent', 'sessions'),
          file
        ).catch(() => {});
      }
    }
    if (workerEvent.type === 'session-rotated') applySessionRotated(workerEvent);
    if (workerEvent.type === 'parent-ready') {
      coldResumeReady(workerEvent.identity.sessionId);
      // 重启 / worker 退出打断、父会话还不知情的子代理 Run：父会话回来后补一次通知
      const context = agentControlContext(workerEvent.identity);
      if (context) agentService?.recoverOwner(context);
      sourceAuthority?.markReady(
        workerEvent.identity.sessionId,
        workerEvent.sessionFile,
        workerEvent.model
      );
      sourceBindings?.invalidateBindingsForConversation(workerEvent.identity.sessionId);
    }
    // 非 STALE 的 parent-rejected 只来自 spawn 失败：真实原因落主进程日志，renderer 侧会被后续 STALE 掩盖
    if (
      workerEvent.type === 'parent-rejected' &&
      !workerEvent.reason.startsWith(STALE_SESSION_ERROR)
    ) {
      failColdResume(workerEvent.identity.sessionId, workerEvent.reason);
      const selection = sourceAuthority?.conversation(workerEvent.identity.sessionId)?.selection;
      console.warn('[agent] spawn rejected', {
        sessionId: workerEvent.identity.sessionId,
        generation: workerEvent.identity.generation,
        providerId: selection?.providerId,
        modelId: selection?.modelId,
        reason: workerEvent.reason,
      });
    }
    if (workerEvent.type === 'fork-done') {
      const pending = pendingWorktreeForks.get(workerEvent.targetConversationId);
      if (
        !pending ||
        pending.identity.sessionId !== workerEvent.identity.sessionId ||
        pending.identity.generation !== workerEvent.identity.generation
      )
        return;
      const target = sourceAuthority?.conversation(workerEvent.targetConversationId);
      const forkLog = {
        targetConversationId: workerEvent.targetConversationId,
        sourceConversationId: pending.identity.sessionId,
      };
      if (workerEvent.sessionFile && !workerEvent.error && target && target.lifecycle !== 'ended') {
        pendingWorktreeForks.delete(workerEvent.targetConversationId);
        // 分支文件已写好：预留的 worktree 绑定丢了也保留会话，只是不再共用工作区
        if (pending.worktree && !sessionWorktree(workerEvent.targetConversationId)) {
          console.warn('[agent] fork target kept without its worktree binding', {
            ...forkLog,
            reason: 'worktree-binding-lost',
          });
        }
        sourceAuthority?.markReady(
          workerEvent.targetConversationId,
          workerEvent.sessionFile,
          target.selection ?? { providerId: 'unknown', modelId: 'unknown' },
          workerEvent.entryId
            ? { conversationId: pending.authoritySourceId, entryId: workerEvent.entryId }
            : target.forkedFrom
        );
      } else {
        console.warn('[agent] fork target discarded', {
          ...forkLog,
          reason: workerEvent.error
            ? 'fork-failed'
            : !workerEvent.sessionFile
              ? 'no-session-file'
              : !target
                ? 'target-missing'
                : 'target-ended',
          error: workerEvent.error,
        });
        discardForkWorktree(workerEvent.targetConversationId);
        if (workerEvent.sessionFile)
          removeConversationFiles({
            conversationId: workerEvent.targetConversationId,
            projectId: target?.projectId ?? '',
            sessionFile: workerEvent.sessionFile,
          });
        if (target) {
          sourceAuthority?.removeConversation({
            requestId: randomUUID(),
            conversationId: target.conversationId,
            version: target.version,
          });
        }
        broadcastAgentEvent({
          ...workerEvent,
          sessionFile: undefined,
          error: workerEvent.error ?? 'Fork target is unavailable.',
        });
        return;
      }
    }
    // 回合结束：agent 开的无头 tab 关掉（用户正看的 / 锁住的不动）；parent-ended 强关
    // Bot 聊天的浏览器由成员共享，随聊天删除才关
    if (
      (workerEvent.type === 'turn-completed' || workerEvent.type === 'turn-failed') &&
      !sharesBrowser(workerEvent.identity.sessionId)
    ) {
      void sessionDesktop().closeBrowser(workerEvent.identity.sessionId);
    }
    if (workerEvent.type === 'turn-completed' || workerEvent.type === 'turn-failed') {
      sessionDesktop().releaseBrowserActor(workerEvent.identity.sessionId);
    }
    if (workerEvent.type === 'parent-ended') {
      upstreamRecovery?.cancel(workerEvent.identity.sessionId);
      forgetParentToolProfile(workerEvent.identity.sessionId);
      sessionDesktop().forgetBrowserActor(workerEvent.identity.sessionId);
      if (!sharesBrowser(workerEvent.identity.sessionId))
        void sessionDesktop().closeBrowser(workerEvent.identity.sessionId, { force: true });
      sessionDesktop().closeComputer(workerEvent.identity.sessionId);
      distillSessionMemory(workerEvent.identity);
    }
    // 压缩成功：jsonl 原文仍在，按水位提前整理记忆；群聊成员下次投递补群状态
    if (
      workerEvent.type === 'compaction' &&
      workerEvent.state === 'end' &&
      !workerEvent.error &&
      !workerEvent.abandoned
    ) {
      const bot = distillSessionMemory(workerEvent.identity);
      if (bot?.chatId)
        getBotServices()?.groups.markCompacted(
          bot.chatId,
          bot.botId,
          workerEvent.identity.sessionId
        );
    }
    if (workerEvent.type === 'browser-invoke') {
      const { identity, requestId, op, params } = workerEvent;
      const invoke = sessionDesktop().invokeBrowser;
      if (!invoke) {
        sendBrowserResultToSession(identity, requestId, {
          ok: false,
          error: 'Browser is not available on this host',
        });
        return;
      }
      void invoke(
        browserKeyFor(identity.sessionId),
        op,
        params,
        browserActorFor(identity.sessionId)
      ).then(
        (result) => {
          if (op === 'screenshot') cacheBotScreenshots(identity, [result], 'web');
          sendBrowserResultToSession(identity, requestId, { ok: true, result });
        },
        (error: unknown) =>
          sendBrowserResultToSession(identity, requestId, {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
      );
      return;
    }
    if (workerEvent.type === 'memory-invoke') {
      const { identity, requestId, op, params } = workerEvent;
      // 隐身会话不往记忆里写：这类写入绕过蒸馏，写进去等于没隐身
      if (authorityOwnerOf(identity)?.memoryHidden && memoryWriteOp(op, params)) {
        sendMemoryResultToSession(identity, requestId, {
          ok: false,
          error: '这个会话是隐身会话，不写入记忆。',
        });
        return;
      }
      // 项目 space 只认 Main 权威：worker 不上报 projectId，也不上报路径
      const conversation = sourceAuthority?.conversation(rootSessionId(identity));
      const project = conversation ? sourceAuthority?.project(conversation.projectId) : undefined;
      const projectId = project?.state === 'active' ? project.projectId : null;
      // 秘书：projectId 是私有空间，可见项目与 global 可读写（写共享空间记审计）
      const secretary = isSecretaryProject(project);
      const memory = conversation?.bot
        ? getBotServices()?.memory.context({ ...conversation, projectId })
        : {
            enabled: true,
            context: secretary
              ? {
                  ...memorySpaceContext({ projectId }),
                  secretary: {
                    projectIds: secretaryProjectIds(
                      secretaryProfileForTurn(rootSessionId(identity)),
                      sourceAuthority?.projection().projects ?? []
                    ),
                    sessionId: rootSessionId(identity),
                  },
                }
              : memorySpaceContext({ projectId }),
          };
      if (!memory?.enabled) {
        sendMemoryResultToSession(identity, requestId, { ok: false, error: '该成员已关闭记忆' });
        return;
      }
      const state = readSettingsState() ?? {};
      const disabled = resolveDisabledBuiltinTools(state.disabledBuiltinTools, {
        disabledBuiltinTools: projectDisabledBuiltinTools(state.projects, projectId ?? undefined),
      });
      // 记忆是秘书的核心能力：全局"禁用内置工具"对它不生效（spawn 时同样去掉 memory 分组）
      if (!secretary && disabled.includes('memory')) {
        sendMemoryResultToSession(identity, requestId, {
          ok: false,
          error: 'Memory tool is disabled',
        });
        return;
      }
      const context = { ...memory.context, sessionId: rootSessionId(identity) };
      void invokeMemory(op, params, context).then(
        (result) => sendMemoryResultToSession(identity, requestId, { ok: true, result }),
        (error: unknown) =>
          sendMemoryResultToSession(identity, requestId, {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
      );
      return;
    }
    if (workerEvent.type === 'delegation-invoke') {
      const { identity, requestId, op, params } = workerEvent;
      try {
        const conversation = sourceAuthority?.conversation(identity.sessionId);
        const services =
          botModeEnabled() && conversation?.bot && agentSessionIndex.isCurrent(identity)
            ? getBotServices()
            : undefined;
        const service = services?.delegations;
        if (!service || !params || typeof params !== 'object' || Array.isArray(params)) {
          sendDelegationResultToSession(identity, requestId, {
            ok: false,
            error: botModeEnabled()
              ? 'Bot delegation unavailable or invalid arguments.'
              : 'disabled',
          });
          return;
        }
        const input = params as Record<string, unknown>;
        let result: unknown;
        if (op === 'group_tasks' && conversation?.bot) {
          result = groupTasksTool(services, identity.sessionId, conversation.bot, input);
        } else if (op === 'group_history' && conversation?.bot) {
          result = groupHistoryTool(services, identity.sessionId, conversation.bot, input);
        } else if (op === 'routine_propose' && conversation?.bot) {
          result = routineProposeTool(services, identity.sessionId, conversation.bot, input);
        } else if (op === 'send_image' && conversation?.bot) {
          result = sendImageTool(services, identity.sessionId, conversation.bot, input);
        } else if (
          op === 'report_blocked' &&
          typeof input.need === 'string' &&
          (input.waitFor === undefined || input.waitFor === 'parent' || input.waitFor === 'human')
        ) {
          result = service.reportBlocked(identity.sessionId, {
            need: input.need,
            ...(input.waitFor ? { waitFor: input.waitFor } : {}),
          });
        } else if (
          op === 'delegate' &&
          typeof input.to === 'string' &&
          typeof input.task === 'string' &&
          (input.context === undefined || typeof input.context === 'string') &&
          (input.taskId === undefined || typeof input.taskId === 'string') &&
          (input.deadlineMinutes === undefined || typeof input.deadlineMinutes === 'number') &&
          (input.keep === undefined || typeof input.keep === 'boolean') &&
          (input.check === undefined || parseTaskCheck(input.check))
        ) {
          const check = parseTaskCheck(input.check);
          result = service.delegateAndConfirm(identity.sessionId, {
            to: input.to,
            task: input.task,
            ...(typeof input.context === 'string' ? { context: input.context } : {}),
            ...(typeof input.taskId === 'string' ? { taskId: input.taskId } : {}),
            ...(typeof input.deadlineMinutes === 'number'
              ? { deadlineMinutes: input.deadlineMinutes }
              : {}),
            ...(input.keep === true ? { keep: true } : {}),
            ...(check ? { check } : {}),
          });
        } else if (
          op === 'check_delegation' &&
          (input.id === undefined || typeof input.id === 'string') &&
          (input.cancel === undefined || typeof input.cancel === 'boolean')
        ) {
          result = service.check(identity.sessionId, {
            ...(typeof input.id === 'string' ? { id: input.id } : {}),
            ...(typeof input.cancel === 'boolean' ? { cancel: input.cancel } : {}),
          });
        } else if (
          op === 'retry_delegation' &&
          typeof input.id === 'string' &&
          input.id.length > 0 &&
          (input.note === undefined ||
            (typeof input.note === 'string' && input.note.length <= DELEGATION_NOTE_MAX))
        ) {
          result = service.retryAsDelegator(
            identity.sessionId,
            input.id,
            typeof input.note === 'string' ? input.note : undefined
          );
        } else result = { ok: false, error: 'Invalid delegation arguments.' };
        void Promise.resolve(result).then(
          (value) =>
            sendDelegationResultToSession(identity, requestId, { ok: true, result: value }),
          (error: unknown) =>
            sendDelegationResultToSession(identity, requestId, {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
        );
      } catch (error) {
        sendDelegationResultToSession(identity, requestId, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    if (workerEvent.type === 'secretary-invoke') {
      const { identity, requestId, op, params } = workerEvent;
      // 调用方必须是当前代的秘书会话，且开关仍开着：worker 侧的白名单不代替这层校验
      const conversation = sourceAuthority?.conversation(identity.sessionId);
      const project = conversation ? sourceAuthority?.project(conversation.projectId) : undefined;
      const allowed =
        secretaryEnabled() && isSecretaryProject(project) && agentSessionIndex.isCurrent(identity);
      if (!allowed) {
        sendSecretaryResultToSession(identity, requestId, { ok: false, error: 'disabled' });
        return;
      }
      const secretaryId = secretaryIdOfConversation(identity.sessionId);
      if (!secretaryId) {
        sendSecretaryResultToSession(identity, requestId, { ok: false, error: 'disabled' });
        return;
      }
      void invokeSecretaryOp(op, params, {
        secretaryConversationId: identity.sessionId,
        secretaryId,
      }).then(
        (result) =>
          sendSecretaryResultToSession(
            identity,
            requestId,
            result.ok ? { ok: true, result: result.result } : { ok: false, error: result.error }
          ),
        (error: unknown) =>
          sendSecretaryResultToSession(identity, requestId, {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
      );
      return;
    }
    if (workerEvent.type === 'computer-cancel') {
      pendingComputer.get(workerEvent.requestId)?.abort();
      return;
    }
    if (workerEvent.type === 'plugin-tool-cancel') {
      pendingPluginTools.get(workerEvent.requestId)?.abort();
      return;
    }
    if (workerEvent.type === 'plugin-event') {
      // 子会话事件按所属主会话推项目根，来源经 agent 带给插件
      const sessionId = rootSessionId(workerEvent.identity);
      void getExtensionPlugins()
        .dispatchEvent({
          sessionId,
          projectRoot: pluginProjectRoot(sessionId),
          event: workerEvent.event,
          data: workerEvent.data,
          ...(workerEvent.agent ? { agent: workerEvent.agent } : {}),
          ...pluginSecretaryAudience(sessionId),
        })
        .catch((error: unknown) => {
          console.warn('[plugins] event failed:', error instanceof Error ? error.message : error);
        });
      return;
    }
    if (workerEvent.type === 'plugin-intercept') {
      const { identity, requestId, event, payload } = workerEvent;
      const sessionId = rootSessionId(identity);
      const agent = sessionId !== identity.sessionId ? workerEvent.agent : undefined;
      // 子会话只拦 tool_call（带来源、走子会话自己的预算）；其余的 worker 不会发，发了也直接放行
      if (sessionId !== identity.sessionId && (!agent || event !== 'tool_call')) {
        sendPluginInterceptResultToSession(identity, requestId, {
          ok: true,
          ...(event === 'before_compact' ? {} : { result: {} }),
        });
        return;
      }
      const projectRoot = pluginProjectRoot(sessionId);
      const service = getExtensionPlugins();
      const task =
        event === 'before_compact'
          ? service.dispatchEvent({
              sessionId,
              projectRoot,
              event,
              data: payload,
              ...pluginSecretaryAudience(sessionId),
            })
          : service.intercept({
              sessionId,
              projectRoot,
              event,
              payload,
              ...(agent ? { agent } : {}),
              ...pluginSecretaryAudience(sessionId),
            });
      void Promise.resolve(task).then(
        (result) =>
          sendPluginInterceptResultToSession(identity, requestId, {
            ok: true,
            ...(event === 'before_compact' ? {} : { result: result ?? {} }),
          }),
        (error: unknown) =>
          sendPluginInterceptResultToSession(identity, requestId, {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
      );
      return;
    }
    if (workerEvent.type === 'plugin-tool-invoke') {
      const { identity, requestId, toolName, args } = workerEvent;
      const controller = new AbortController();
      pendingPluginTools.set(requestId, controller);
      // 子会话的调用归属主会话（项目根、注入缺省目标），来源经 agent 带给插件
      const sessionId = rootSessionId(identity);
      void getExtensionPlugins()
        .callTool({
          toolName,
          args,
          sessionId,
          projectRoot: pluginProjectRoot(sessionId),
          ...(workerEvent.agent ? { agent: workerEvent.agent } : {}),
          ...(workerEvent.agent ? {} : { generation: identity.generation }),
          signal: controller.signal,
          onProgress: (text: string) => {
            if (typeof text !== 'string' || text.length > 16 * 1024) return;
            sendPluginToolProgressToSession(identity, requestId, text);
          },
        } as Parameters<ReturnType<typeof getExtensionPlugins>['callTool']>[0])
        .then(
          (result) => sendPluginToolResultToSession(identity, requestId, { ok: true, result }),
          (error: unknown) =>
            sendPluginToolResultToSession(identity, requestId, {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
        )
        .finally(() => pendingPluginTools.delete(requestId));
      return;
    }
    if (workerEvent.type === 'computer-invoke') {
      const { identity, requestId, op, params } = workerEvent;
      // worker 只给父会话挂 computer；Main 再兜一层，child / coworker 一律拒绝
      if ('parent' in identity) {
        sendComputerResultToSession(identity, requestId, {
          ok: false,
          error: 'Computer is only available to the parent session',
        });
        return;
      }
      const conversation = sourceAuthority?.conversation(rootSessionId(identity));
      const project = conversation ? sourceAuthority?.project(conversation.projectId) : undefined;
      const projectId = project?.state === 'active' ? project.projectId : null;
      const state = readSettingsState() ?? {};
      const disabled = resolveDisabledBuiltinTools(state.disabledBuiltinTools, {
        disabledBuiltinTools: projectDisabledBuiltinTools(state.projects, projectId ?? undefined),
      });
      if (disabled.includes('computer') || project?.kind === 'ssh') {
        sendComputerResultToSession(identity, requestId, {
          ok: false,
          error:
            project?.kind === 'ssh'
              ? 'Computer is not available in SSH projects'
              : 'Computer tool is disabled',
        });
        return;
      }
      const controller = new AbortController();
      pendingComputer.set(requestId, controller);
      const invoke = sessionDesktop().invokeComputer;
      if (!invoke) {
        pendingComputer.delete(requestId);
        sendComputerResultToSession(identity, requestId, {
          ok: false,
          error: 'Computer is not available on this host',
        });
        return;
      }
      void invoke(identity.sessionId, op, params, controller.signal)
        .then(
          (result) => {
            cacheBotScreenshots(identity, result.screenshots, 'desktop');
            sendComputerResultToSession(identity, requestId, { ok: true, result });
          },
          (error: unknown) =>
            sendComputerResultToSession(identity, requestId, {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
        )
        .finally(() => pendingComputer.delete(requestId));
      return;
    }
    if (workerEvent.type === 'agent-control-cancel') {
      pendingAgentControl.get(workerEvent.requestId)?.abort(workerEvent.kind);
      return;
    }
    if (workerEvent.type === 'agent-control-invoke') {
      const controller = new AbortController();
      pendingAgentControl.set(workerEvent.requestId, controller);
      const { identity, requestId, request } = workerEvent;
      void runAgentControl(identity, requestId, request, controller.signal)
        .then((response) =>
          sendAgentCommand({ type: 'agent-control-result', identity, requestId, response })
        )
        .catch((error: unknown) =>
          sendAgentCommand({
            type: 'agent-control-result',
            identity,
            requestId,
            response: {
              ok: false,
              code: 'runtime-unavailable',
              error: error instanceof Error ? error.message : String(error),
            },
          })
        )
        .finally(() => pendingAgentControl.delete(requestId));
      return;
    }
    if (workerEvent.type === 'child-ready' && agentService) {
      const metadata = agentSessionIndex.childMetadata(workerEvent.identity);
      const context = agentControlContext(workerEvent.identity.parent);
      if (metadata?.dispatchOrigin === 'agent-tool' && metadata.mode === 'coworker' && context) {
        agentService.adoptCoworker(context, workerEvent.identity);
      }
    }
    if (workerEvent.type === 'child-ready') {
      const { proof: _proof, ...rendererEvent } = workerEvent;
      broadcastAgentEvent(rendererEvent);
      return;
    }
    if (
      workerEvent.type === 'rotate-session-result' ||
      workerEvent.type === 'parent-release-result'
    )
      return;
    broadcastAgentEvent(workerEvent);
  });

  ipcMain.handle(IPC_CHANNELS.SOURCE_AUTHORITY_READ, () => sourceAuthority!.rendererProjection());

  ipcMain.handle(IPC_CHANNELS.SOURCE_CONVERSATION_CREATE, (event, request: unknown) => {
    if (!isMainRenderer(event.sender.id))
      return { accepted: false, error: 'Only MainWindow can create conversations.' };
    const parsed = parseCreateConversationAuthorityRequest(request);
    return parsed
      ? sourceAuthority!.createConversation(parsed)
      : { accepted: false, error: 'Invalid conversation request.' };
  });
  ipcMain.handle(IPC_CHANNELS.SOURCE_CONVERSATION_SELECT, (event, request: unknown) => {
    const parsed = parseConversationAuthorityRequest(request);
    if (!parsed || !isMainRenderer(event.sender.id))
      return { accepted: false, error: 'Invalid conversation selection.' };
    const result = sourceAuthority!.selectConversation(parsed);
    if (!result.accepted) return result;
    watchSelectionClock(event.sender);
    const bound = sourceBindings!.selectConversation(
      event.sender.id,
      result.value.conversationId,
      parsed.selectionEpoch,
      parsed.selectionBootId
    );
    return bound ? result : { accepted: false, error: 'Stale conversation selection.' };
  });
  ipcMain.handle(IPC_CHANNELS.SOURCE_CONVERSATION_END, (event, request: unknown) => {
    const parsed = parseConversationAuthorityRequest(request);
    if (!parsed || !isMainRenderer(event.sender.id))
      return { accepted: false, error: 'Invalid conversation request.' };
    const result = sourceAuthority!.endConversation(parsed);
    if (result.accepted) sourceBindings!.invalidateConversation(parsed.conversationId);
    return result;
  });
  ipcMain.handle(IPC_CHANNELS.SOURCE_CONVERSATION_REMOVE, (event, request: unknown) => {
    const parsed = parseConversationAuthorityRequest(request);
    if (!parsed || !isMainRenderer(event.sender.id))
      return { accepted: false, error: 'Invalid conversation request.' };
    const result = sourceAuthority!.removeConversation(parsed);
    if (result.accepted) {
      sourceBindings!.invalidateConversation(parsed.conversationId);
      removeConversationFiles(result.value);
      // 会话删了就不会再有重试：撤掉上游等待 waiter 与驱动者续跑，
      // 否则闸门内存里的 waiter 永远指向死会话，状态条倒计时空转
      upstreamRecovery?.cancel(parsed.conversationId);
      forgetDispatchSession(parsed.conversationId);
      // 会话删了就不会再有人等它定的提醒
      clearSessionReminders(parsed.conversationId);
      // 会话删了就不会再有结果：手机关注里的这一条一并移除
      void unfollowTargetEverywhere(parsed.conversationId);
    }
    return result;
  });
  ipcMain.handle(
    IPC_CHANNELS.SOURCE_CONVERSATION_UPDATE_SELECTION,
    async (event, request: unknown) => {
      const parsed = parseUpdateConversationSelectionRequest(request);
      if (!parsed || !isMainRenderer(event.sender.id))
        return { accepted: false, error: 'Invalid model selection request.' };
      try {
        const keys = await readStoredOauthCredentialKeys();
        if (
          !resolveModelSelection(parsed.selection.providerId, parsed.selection.modelId, keys, {
            allowVirtual: true,
          }).ok
        ) {
          return { accepted: false, error: 'Selected model is unavailable.' };
        }
      } catch {
        return { accepted: false, error: 'Model credentials are unavailable.' };
      }
      const result = sourceAuthority!.updateSelection(parsed);
      if (result.accepted) sourceBindings!.invalidateBindingsForConversation(parsed.conversationId);
      return result;
    }
  );
  ipcMain.handle(IPC_CHANNELS.SOURCE_CONVERSATION_SET_MEMORY_HIDDEN, (event, request: unknown) => {
    const parsed = parseSetConversationMemoryHiddenRequest(request);
    if (!parsed || !isMainRenderer(event.sender.id))
      return { accepted: false, error: 'Invalid conversation request.' };
    const result = sourceAuthority!.setConversationMemoryHidden(
      parsed.conversationId,
      parsed.version,
      parsed.memoryHidden
    );
    // 撤掉检索索引与水位（session_cursors / FTS），已提取的 L1 记忆笔记保留
    if (result.accepted && parsed.memoryHidden) {
      forgetMemorySession(parsed.conversationId);
      // btw 旁路的 id 与父会话没有前缀关系，forgetSession 的前缀清理扫不到它；
      // 旁路复制过这段正文，留着会继续被整理与检索
      for (const btwId of agentSessionIndex.btwChildrenOf(parsed.conversationId))
        forgetMemorySession(btwId);
    }
    return result;
  });

  ipcMain.handle(IPC_CHANNELS.AGENT_TYPES_REGISTRY_LIST, () => agentTypeRegistrySnapshot());

  // 已结束 child 的只读历史：渲染层只能给 conversationId，路径一律由 Main 从自己读的
  // 持久化会话里推导。接受渲染层传路径等于开放任意文件读取。
  ipcMain.handle(IPC_CHANNELS.AGENT_CHILD_HISTORY_READ, async (_event, request: unknown) => {
    const conversationId = asRecord(request)?.conversationId;
    if (!isNonEmptyString(conversationId)) {
      return { ok: false, code: 'not-found', error: 'conversationId is required' };
    }
    return await readChildHistory(conversationId);
  });

  ipcMain.handle(IPC_CHANNELS.AGENT_CHILD_RUNS_LIST, async (_event, request: unknown) => {
    const parentConversationId = asRecord(request)?.parentConversationId;
    if (!isUuid(parentConversationId)) {
      return { ok: false, code: 'invalid', error: 'Invalid parentConversationId.' };
    }
    return listChildRunSummaries(parentConversationId);
  });

  ipcMain.handle(IPC_CHANNELS.AGENT_CHILD_RUN_READ, async (_event, request: unknown) => {
    const record = asRecord(request);
    const parentConversationId = record?.parentConversationId;
    const childId = record?.childId;
    if (!isUuid(parentConversationId) || !isNonEmptyString(childId)) {
      return { ok: false, code: 'not-found', error: 'Invalid child run request.' };
    }
    const rawBefore = record?.beforeIndex;
    const beforeIndex =
      typeof rawBefore === 'number' && Number.isFinite(rawBefore) ? rawBefore : undefined;
    const result = await readRegisteredChildRun(parentConversationId, childId, beforeIndex);
    return result.ok
      ? { ...result, messages: externalizeProjectedImages(result.messages) }
      : result;
  });

  // 手动重新读取会话：来源由 Main 按会话索引决定（worker 内存活着 → 带 seq 的快照，否则 safe journal）。
  // 只读：不 spawn / resume，不动生命周期；失败回原因，渲染层自己决定保留旧内容。
  ipcMain.handle(
    IPC_CHANNELS.AGENT_CONVERSATION_RELOAD,
    async (_event, request: unknown): Promise<ConversationReloadResult> => {
      const conversationId = asRecord(request)?.conversationId;
      if (!isNonEmptyString(conversationId)) {
        return { ok: false, error: 'conversationId is required' };
      }
      const result = await reloadConversation(conversationId, {
        isLive: (id) => {
          const identity = agentSessionIndex.currentIdentity(id);
          return Boolean(identity && agentSessionIndex.isReady(identity));
        },
        reloadLive: reloadSession,
        // 离线正文的位置由会话种类决定：child 的在 safe journal，根会话的在 pi jsonl。
        // 种类从 Main 自读的持久化元数据判断，不采信渲染层。
        isChild: (id) => {
          const persisted = agentSessionIndex.persistedConversation(id);
          return isNonEmptyString(persisted?.parentId) || asRecord(persisted?.child) !== null;
        },
        readHistory: readChildHistory,
        readParentTail: (id) => readParentHistoryTail(id),
      });
      if (!result.ok) return result;
      if (result.source === 'tail') {
        return { ...result, messages: externalizeProjectedImages(result.messages) };
      }
      if (result.source === 'live') {
        return {
          ...result,
          snapshot: {
            ...result.snapshot,
            messages: externalizeProjectedImages(result.snapshot.messages),
          },
        };
      }
      return result;
    }
  );

  ipcMain.handle(IPC_CHANNELS.AGENT_PARENT_HISTORY_TAIL, async (_event, request: unknown) => {
    const record = asRecord(request);
    const conversationId = record?.conversationId;
    if (!isNonEmptyString(conversationId)) {
      return { ok: false, code: 'not-found', error: 'conversationId is required' };
    }
    const rawBefore = record?.beforeIndex;
    const beforeIndex =
      typeof rawBefore === 'number' && Number.isFinite(rawBefore) ? rawBefore : undefined;
    const result = await readParentHistoryTail(conversationId, beforeIndex);
    return result.ok
      ? { ...result, messages: externalizeProjectedImages(result.messages) }
      : result;
  });

  ipcMain.handle(
    IPC_CHANNELS.AGENT_PRIOR_GENERATION_PAGE,
    async (_event, request: unknown): Promise<PriorGenerationPageResult> => {
      const record = asRecord(request);
      const conversationId = record?.conversationId;
      const cursorRecord = asRecord(record?.cursor);
      const rawGenIndex = cursorRecord?.genIndex;
      const rawBefore = cursorRecord?.beforeIndex;
      if (
        !isNonEmptyString(conversationId) ||
        typeof rawGenIndex !== 'number' ||
        !Number.isInteger(rawGenIndex) ||
        rawGenIndex < 0
      ) {
        return { ok: false, code: 'unavailable', error: 'Invalid prior generation cursor.' };
      }
      if (
        rawBefore !== undefined &&
        (typeof rawBefore !== 'number' || !Number.isInteger(rawBefore) || rawBefore < 0)
      ) {
        return { ok: false, code: 'unavailable', error: 'Invalid prior generation beforeIndex.' };
      }
      const result = await readPriorGenerationPage(conversationId, {
        genIndex: rawGenIndex,
        ...(rawBefore !== undefined ? { beforeIndex: rawBefore } : {}),
      });
      return result.ok
        ? { ...result, entries: externalizePriorGenerationEntries(result.entries) }
        : result;
    }
  );

  // 标题总结：渲染层只传 conversationId + 输入（首条即时 / 每轮滚动）；模型与凭证由 Main 从设置自读。
  // 回退链（独立标题模型 → 全局默认 → 会话模型）上全部可解析的候选一次性下发，worker 依次尝试。
  // 解析阶段失败同步返 error（渲染层当 title-failed 处理），不影响发消息。
  ipcMain.handle(
    IPC_CHANNELS.AGENT_SUMMARIZE_TITLE,
    async (_event, request: unknown): Promise<AgentActionResult> => {
      const record = asRecord(request);
      const conversationId = record?.conversationId;
      const input = parseTitleSummaryInput(record?.input);
      if (!isNonEmptyString(conversationId) || !input) {
        return { ok: false, error: 'invalid title summary request' };
      }
      // 会话模型是回退链末级：只收 id，凭证照样由 Main 补全；形状坏则当作未传
      const sessionModelRecord = asRecord(record?.sessionModel);
      const sessionModel =
        isNonEmptyString(sessionModelRecord?.providerId) &&
        isNonEmptyString(sessionModelRecord?.modelId)
          ? {
              providerId: sessionModelRecord.providerId,
              modelId: sessionModelRecord.modelId,
            }
          : undefined;
      return requestTitleSummary(conversationId, input, sessionModel);
    }
  );

  ipcMain.handle(IPC_CHANNELS.AGENT_DISPATCH_BIND_SOURCE, (event, request: unknown) => {
    const parsed = parseParentSourceBindingRequest(request);
    if (!parsed) return { accepted: false, requestId: '', error: 'invalid source binding request' };
    event.sender.once('destroyed', () => sourceBindings?.invalidateOwner(event.sender.id));
    return sourceBindings!.bindSource(event.sender.id, parsed);
  });

  ipcMain.handle(IPC_CHANNELS.AGENT_MODEL_SELECTION_REGISTER, async (event, request: unknown) => {
    const parsed = parseParentModelSelectionRequest(request);
    if (!parsed) return { accepted: false, error: 'Invalid model selection request.' };
    let validated = false;
    try {
      const keys = await readStoredOauthCredentialKeys();
      validated = resolveModelSelection(
        parsed.selection.providerId,
        parsed.selection.modelId,
        keys,
        { allowVirtual: true }
      ).ok;
    } catch {}
    return sourceBindings!.registerModelSelection(event.sender.id, parsed, validated);
  });

  ipcMain.handle(IPC_CHANNELS.AGENT_DISPATCH, async (event, request: unknown) => {
    const snapshot = agentTypeRegistrySnapshot();
    const parsed = parseAgentDispatchRequest(
      request,
      new Set(snapshot.candidates.map((candidate) => candidate.typeKey))
    );
    if (!parsed) {
      const requestId = asRecord(request)?.requestId;
      return {
        accepted: false,
        requestId: typeof requestId === 'string' ? requestId : '',
        code: 'invalid-request',
        message: 'Invalid Agent dispatch request.',
      };
    }
    return dispatchService!.dispatch(parsed, event.sender.id);
  });

  ipcMain.handle(IPC_CHANNELS.AGENT_SPAWN, async (event, request: unknown) => {
    const parsedRaw = parseSpawnRequest(request);
    if (parsedRaw && sessionWorktreeBusy(parsedRaw.sessionId)) {
      return { ok: false, error: 'worktree operation in progress' };
    }
    // cwd 以权威记录为准，无条件覆写：隔离会话用登记的 worktree，临时会话用自己的 scratch 目录。
    // 渲染层的自动 resume 可能携陈旧 cwd 抢先 spawn（Move to worktree 竞态，CDP 实测）。
    const spawnedCwd = parsedRaw ? authoritativeSpawnCwd(parsedRaw.sessionId) : null;
    const parsed = parsedRaw && spawnedCwd ? { ...parsedRaw, cwd: spawnedCwd } : parsedRaw;
    if (!parsed || !persistedRootSpawn(parsed, event.sender.id)) {
      return { ok: false, error: 'invalid spawn request' };
    }
    // resumeFile 同 cwd，只认权威记录；在 prepareParent 之前拒绝，非法请求不留下任何登记
    const { resumeFile: requestedResume, ...spawnBase } = parsed;
    const resume = authoritativeResumeFile(parsed.sessionId, requestedResume);
    if (!resume) return { ok: false, error: 'invalid resume file' };
    const resumable: AgentSpawnRequest = resume.file
      ? { ...spawnBase, resumeFile: resume.file }
      : spawnBase;
    const identity = exactIdentity(parsed.sessionId) ?? {
      sessionId: parsed.sessionId,
      generation: randomUUID(),
    };
    agentSessionIndex.prepareParent(identity);
    let credentialKeys: ReadonlySet<string>;
    const pluginsReady = preparePluginsForSpawn();
    // 与凭据读取、动态工具准备并行；载荷的 cwd 已是权威记录
    const pluginsOpened = openPluginSession(identity, resumable);
    try {
      credentialKeys = await readStoredOauthCredentialKeys();
      await pluginsReady;
      await pluginsOpened;
    } catch {
      return { ok: false, error: 'model credentials unavailable' };
    }
    if (sessionWorktreeBusy(parsed.sessionId)) {
      return { ok: false, error: 'worktree operation in progress' };
    }
    const currentCwd = authoritativeSpawnCwd(parsed.sessionId);
    const currentRequest = currentCwd ? { ...resumable, cwd: currentCwd } : resumable;
    if (!persistedRootSpawn(currentRequest, event.sender.id)) {
      return { ok: false, error: 'conversation authority changed' };
    }
    const scratchProject = sourceAuthority?.project(
      sourceAuthority.conversation(parsed.sessionId)?.projectId ?? ''
    );
    if (scratchProject?.kind === 'scratch') {
      try {
        mkdirSync(currentRequest.cwd, { recursive: true });
      } catch {
        return { ok: false, error: 'scratch workspace unavailable' };
      }
    }
    return spawnBoundSession(identity, currentRequest, credentialKeys);
  });

  ipcMain.handle(
    IPC_CHANNELS.AGENT_PROMPT,
    (
      _event,
      sessionId: unknown,
      text: unknown,
      images?: unknown,
      deliveryId?: unknown,
      /** 泵出的排队消息 id：Main 据此拒收重复投递 */
      queuedId?: unknown
    ): AgentActionResult => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      if (
        !identity ||
        !isValidMessageInput(sessionId, text, images) ||
        !isDeliveryId(deliveryId) ||
        (queuedId !== undefined && !isDeliveryId(queuedId))
      ) {
        return { ok: false, error: 'invalid prompt or stale session generation' };
      }
      if (agentSessionIndex.isDetached(identity))
        return { ok: false, error: DETACHED_SESSION_ERROR };
      const typedImages = images as { data: string; mimeType: string }[] | undefined;
      return deliverQueuedOnce(identity.sessionId, queuedId, () =>
        promptSession(
          identity,
          withSecretaryImagePaths(identity.sessionId, text as string, typedImages),
          typedImages,
          deliveryId
        )
      );
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_STEER,
    (
      _event,
      sessionId: unknown,
      text: unknown,
      images?: unknown,
      deliveryId?: unknown,
      queuedId?: unknown,
      redirectApprovals?: unknown
    ): AgentActionResult => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      if (
        !identity ||
        !isValidMessageInput(sessionId, text, images) ||
        (deliveryId !== undefined && !isDeliveryId(deliveryId)) ||
        (queuedId !== undefined && !isDeliveryId(queuedId))
      ) {
        return { ok: false, error: 'invalid steer or stale session generation' };
      }
      if (agentSessionIndex.isDetached(identity))
        return { ok: false, error: DETACHED_SESSION_ERROR };
      const typedImages = images as { data: string; mimeType: string }[] | undefined;
      return deliverQueuedOnce(identity.sessionId, queuedId, () =>
        steerSession(
          identity,
          withSecretaryImagePaths(identity.sessionId, text as string, typedImages),
          typedImages,
          deliveryId,
          ...(redirectApprovals === true ? ([undefined, true] as const) : [])
        )
      );
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_WITHDRAW_STEER,
    (_event, sessionId: unknown, deliveryId: unknown): AgentActionResult => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      return identity && isDeliveryId(deliveryId)
        ? withdrawSteerSession(identity, deliveryId)
        : { ok: false, error: 'invalid withdraw-steer or stale session generation' };
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_ABORT,
    (_event, sessionId: unknown, options: unknown): AgentActionResult => {
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        upstreamRecovery?.cancel(sessionId);
      }
      const identity = exactIdentity(sessionId);
      if (!identity) return { ok: false, error: 'invalid abort or stale session generation' };
      const flag = (key: 'stopSubagents' | 'cancelReminders') =>
        typeof options === 'object' && options !== null && Reflect.get(options, key) === true;
      // 用户停止才带 cancelReminders；卡死重试、插话立即发送不带，提醒照留
      const cancelReminders = flag('cancelReminders');
      if (cancelReminders) clearSessionReminders(identity.sessionId);
      const stopSubagents = flag('stopSubagents');
      if (stopSubagents || cancelReminders) {
        peekEventClaimStore()?.releaseSession(identity.sessionId);
      }
      return stopSubagents ? stopWithSubagents(identity) : abortSession(identity);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_ABORT_RETRY,
    (_event, sessionId: unknown): AgentActionResult => {
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        upstreamRecovery?.cancel(sessionId);
      }
      const identity = exactIdentity(sessionId);
      return identity
        ? abortRetrySession(identity)
        : { ok: false, error: 'invalid abort-retry or stale session generation' };
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_UPSTREAM_REPORT_FAILURE,
    (
      _event,
      raw: unknown
    ):
      | { action: 'wait'; retry: GoalUpstreamRetry }
      | { action: 'exhausted'; note: string }
      | { action: 'permanent'; hint?: string } => {
      if (!raw || typeof raw !== 'object') {
        return { action: 'permanent', hint: 'Invalid upstream failure payload' };
      }
      const input = raw as Record<string, unknown>;
      if (!isNonEmptyString(input.sessionId) || !isNonEmptyString(input.error)) {
        return { action: 'permanent', hint: 'Invalid upstream failure payload' };
      }
      const retryExhausted = input.retryExhausted === true;
      const classified = classifyUpstreamError({
        error: input.error,
        retryExhausted,
      });
      if (classified.kind === 'permanent' || !upstreamRecovery) {
        return {
          action: 'permanent',
          ...(classified.hint ? { hint: classified.hint } : {}),
        };
      }
      const provider = isNonEmptyString(input.provider)
        ? input.provider
        : (sourceAuthority?.conversation(input.sessionId)?.selection?.providerId ?? 'default');
      const since =
        typeof input.since === 'number' && Number.isFinite(input.since) ? input.since : undefined;
      const previousAttempt =
        typeof input.previousAttempt === 'number' &&
        Number.isInteger(input.previousAttempt) &&
        input.previousAttempt >= 1
          ? input.previousAttempt
          : undefined;
      const decision = upstreamRecovery.reportFailure({
        id: input.sessionId,
        kind: 'session',
        provider,
        errorKind: classified.kind,
        lastError: input.error,
        ...(classified.resetAt !== undefined ? { resetAt: classified.resetAt } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(previousAttempt !== undefined ? { previousAttempt } : {}),
      });
      if (decision.action === 'wait') {
        return {
          action: 'wait',
          retry: {
            reason: 'upstream',
            kind: decision.waiter.errorKind,
            provider: decision.waiter.provider,
            attempt: decision.waiter.attempt,
            since: decision.waiter.since,
            at: decision.waiter.nextAt,
            lastError: decision.waiter.lastError,
            ...(decision.waiter.resetAt !== undefined ? { resetAt: decision.waiter.resetAt } : {}),
          },
        };
      }
      return {
        action: 'exhausted',
        note: `${input.error} (upstream auto-retry window exhausted after ${decision.attempt} attempts)`,
      };
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_UPSTREAM_RETRY_NOW,
    (_event, raw: unknown): AgentActionResult => {
      const waiterId =
        typeof raw === 'string'
          ? raw
          : raw &&
              typeof raw === 'object' &&
              isNonEmptyString((raw as Record<string, unknown>).waiterId)
            ? ((raw as Record<string, unknown>).waiterId as string)
            : null;
      if (!waiterId) return { ok: false, error: 'invalid waiterId' };
      const woke = upstreamRecovery?.retryNow(waiterId);
      if (woke) return { ok: true };
      // 闸门内存中没有（例如冷重启后仍留在磁盘上的 waiting goal）：直接触发一次手动唤醒
      const handledByMain = upstreamSessionWakeHandler?.(waiterId, 'manual') === true;
      if (!handledByMain) {
        try {
          broadcastToRenderers(IPC_CHANNELS.AGENT_UPSTREAM_WAKE_EVENT, {
            conversationId: waiterId,
            reason: 'manual',
          });
        } catch {
          return { ok: false, error: 'renderer unavailable' };
        }
      }
      return { ok: true };
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_UPSTREAM_CANCEL,
    (_event, sessionId: unknown): AgentActionResult => {
      if (!isNonEmptyString(sessionId)) return { ok: false, error: 'invalid sessionId' };
      upstreamRecovery?.cancel(sessionId);
      return { ok: true };
    }
  );

  ipcMain.handle(IPC_CHANNELS.AGENT_UPSTREAM_HEALTH_LIST, (): ProviderHealthSnapshot[] =>
    withProviderNames(upstreamRecovery?.snapshots() ?? [])
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_RETRY,
    (_event, sessionId: unknown, options: unknown): AgentActionResult => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      const unfinishedOnly =
        typeof options === 'object' &&
        options !== null &&
        (options as { unfinishedOnly?: unknown }).unfinishedOnly === true;
      return identity
        ? retrySession(identity, unfinishedOnly)
        : { ok: false, error: 'invalid retry or stale session generation' };
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_RELEASE,
    async (event, sessionId: unknown): Promise<AgentActionResult> => {
      // 仅主窗口可释放；等 parent-ended 回流才返回（避免与后续 spawn 竞态）
      if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'not authorized' };
      const identity = exactIdentity(sessionId);
      return identity
        ? await releaseParentSession(identity)
        : { ok: false, error: 'invalid release or stale session generation' };
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_SNAPSHOT,
    (_event, sessionId: unknown, options: unknown): AgentActionResult => {
      const parsedSessionId =
        typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : undefined;
      let parsedOptions: { bodySessionId?: string } | undefined;
      if (options !== undefined && options !== null) {
        if (typeof options !== 'object' || Array.isArray(options)) {
          return { ok: false, error: 'invalid snapshot options' };
        }
        const record = options as Record<string, unknown>;
        const bodySessionId = record.bodySessionId;
        if (
          bodySessionId !== undefined &&
          (typeof bodySessionId !== 'string' || bodySessionId.length === 0)
        ) {
          return { ok: false, error: 'invalid snapshot bodySessionId' };
        }
        if (typeof bodySessionId === 'string') {
          parsedOptions = { bodySessionId };
        }
      }
      return requestSnapshot(parsedSessionId, parsedOptions);
    }
  );

  // 上次应用退出（含安装更新时被 pkill）打断的回合：渲染层启动时取一次，用来把会话标成
  // interrupted 并插系统提示。取一次即清空，刷新窗口不会重复标记。
  ipcMain.handle(
    IPC_CHANNELS.AGENT_TAKE_INTERRUPTED_TURNS,
    (): Promise<InterruptedTurn[]> => takeInterruptedTurns()
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_ASK_RESPOND,
    (_event, sessionId: unknown, requestId: unknown, answer: unknown): AgentActionResult => {
      const identity = exactIdentity(sessionId);
      // 空字符串是扩展提问的「取消」；普通提问的空答复由 worker 的 AskManager 忽略
      if (!identity || !isNonEmptyString(requestId) || typeof answer !== 'string') {
        return { ok: false, error: 'invalid ask response or stale session generation' };
      }
      return respondAsk(identity, requestId, answer);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_HIRE_COWORKER,
    async (
      event,
      parentConversationId: unknown,
      name: unknown,
      agentType: unknown
    ): Promise<AgentActionResult> => {
      // 手动雇佣走 Main dispatch（与 Enso team.hire 同款守卫：reservation/容量/
      // name 去重/exact 握手）；渲染层只交 conversationId + 名字 + 类型。
      if (
        !isMainRenderer(event.sender.id) ||
        !isNonEmptyString(parentConversationId) ||
        !isNonEmptyString(name) ||
        (agentType !== undefined && !isNonEmptyString(agentType))
      ) {
        return { ok: false, error: 'invalid hire request' };
      }
      const service = getAgentDispatchService();
      if (!service) return { ok: false, error: 'Agent dispatcher is unavailable.' };
      const result = await service.hireCoworker(parentConversationId, name, agentType);
      return result.ok ? { ok: true } : { ok: false, error: result.error };
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_DISMISS_COWORKER,
    (_event, parentSessionId: unknown, coworkerId: unknown, notify: unknown): AgentActionResult => {
      const parent = exactIdentity(parentSessionId);
      if (!parent || 'parent' in parent || !isNonEmptyString(coworkerId)) {
        return { ok: false, error: 'invalid dismiss or stale generation' };
      }
      // 降级链：typed child（sessions 索引）→ 工具直雇 coworker（parent.coworkers 映射）
      // → 都查不到则 not-found，渲染层据此本地移除重启后无实体的死 tab。
      const child = exactIdentity(coworkerId);
      if (child && 'parent' in child) {
        return dismissChildSession(parent, child, notify === true);
      }
      if (agentSessionIndex.coworkerOf(parent, coworkerId)) {
        return dismissCoworkerSession(parent, coworkerId, notify === true);
      }
      return { ok: false, error: 'coworker not found' };
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_SET_MODEL,
    async (_event, sessionId: unknown, providerId: unknown, modelId: unknown) => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      if (!identity || 'parent' in identity) {
        return { ok: false, error: 'invalid session or stale generation' };
      }
      if (!isNonEmptyString(providerId) || !isNonEmptyString(modelId)) {
        return { ok: false, error: 'providerId and modelId are required' };
      }
      let credentialKeys: ReadonlySet<string>;
      try {
        credentialKeys = await readStoredOauthCredentialKeys();
      } catch {
        return { ok: false, error: 'model credentials unavailable' };
      }
      return setSessionModel(identity, providerId, modelId, credentialKeys);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_SET_THINKING,
    (_event, sessionId: unknown, level: unknown): AgentActionResult => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      if (!identity || !isSessionThinkingLevel(level)) {
        return { ok: false, error: 'invalid thinking level or stale generation' };
      }
      return setSessionThinking(identity, level);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_SET_REASONING,
    (_event, sessionId: unknown, enabled: unknown, level?: unknown): AgentActionResult => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      if (!identity || typeof enabled !== 'boolean') {
        return { ok: false, error: 'invalid reasoning input or stale generation' };
      }
      if (level !== undefined && !isSessionThinkingLevel(level)) {
        return { ok: false, error: 'invalid thinking level' };
      }
      return setSessionReasoning(identity, enabled, level as SessionThinkingLevel | undefined);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_APPROVAL_RESPOND,
    (_event, sessionId: unknown, requestId: unknown, decision: unknown): AgentActionResult => {
      const identity = exactIdentity(sessionId);
      if (!identity || !isNonEmptyString(requestId) || !isApprovalDecision(decision)) {
        return { ok: false, error: 'invalid approval response or stale generation' };
      }
      return respondApproval(identity, requestId, decision);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_SET_APPROVAL_MODE,
    async (
      _event,
      sessionId: unknown,
      mode: unknown,
      autoReject: unknown
    ): Promise<AgentActionResult> => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      if (
        !identity ||
        !APPROVAL_MODES.includes(mode as ApprovalMode) ||
        (autoReject !== undefined && typeof autoReject !== 'boolean')
      ) {
        return { ok: false, error: 'invalid approval mode or stale generation' };
      }
      let credentialKeys: ReadonlySet<string>;
      try {
        credentialKeys = await readStoredOauthCredentialKeys();
      } catch {
        // 与 AGENT_SET_MODEL 同口径：异常不跨 IPC 抛出，渲染层据 ok:false 回滚乐观切换的档位
        return { ok: false, error: 'model credentials unavailable' };
      }
      return setSessionApprovalMode(
        identity,
        mode as ApprovalMode,
        credentialKeys,
        autoReject === undefined ? undefined : autoReject
      );
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_SET_PLAN_MODE,
    (_event, sessionId: unknown, active: unknown): AgentActionResult => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      const command = identity && parseAgentCommand({ type: 'set-plan-mode', identity, active });
      if (!command) return { ok: false, error: 'invalid plan mode or stale generation' };
      return sendAgentCommand(command);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_PLAN_RESPOND,
    (_event, sessionId: unknown, response: unknown): AgentActionResult => {
      const identity = exactIdentity(sessionId);
      const record =
        response && typeof response === 'object' ? (response as Record<string, unknown>) : null;
      if (typeof record?.feedback === 'string' && isPlanFeedbackTooLong(record.feedback))
        return { ok: false, error: PLAN_FEEDBACK_TOO_LONG_ERROR };
      const command =
        identity &&
        record &&
        parseAgentCommand({
          type: 'plan-respond',
          identity,
          planId: record.planId,
          action: record.action,
          ...(record.feedback !== undefined ? { feedback: record.feedback } : {}),
        });
      if (
        !command ||
        Object.keys(record ?? {}).some((key) => !['planId', 'action', 'feedback'].includes(key))
      )
        return { ok: false, error: 'invalid plan response or stale generation' };
      return sendAgentCommand(command);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_COMPACT,
    (_event, sessionId: unknown, instructions: unknown): AgentActionResult => {
      // 压缩不改执行与策略（忙碌时 worker 排队），桌面端对 bot 会话放行；手机 pair 仍拒绝
      const identity = exactIdentity(sessionId);
      if (
        !identity ||
        (instructions !== undefined &&
          (typeof instructions !== 'string' || instructions.trim().length === 0))
      ) {
        return { ok: false, error: 'invalid compact request or stale generation' };
      }
      return compactSession(identity, instructions as string | undefined);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_REWIND,
    (_event, sessionId: unknown, entryId: unknown, restoreFiles: unknown): AgentActionResult => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      if (
        !identity ||
        typeof entryId !== 'string' ||
        !entryId.trim() ||
        (restoreFiles !== undefined && typeof restoreFiles !== 'boolean')
      ) {
        return { ok: false, error: 'invalid rewind or stale generation' };
      }
      return rewindSession(identity, entryId, restoreFiles);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_FORK,
    (
      event,
      sessionId: unknown,
      targetConversationId: unknown,
      anchor: unknown
    ): AgentActionResult => {
      const rejected = botControlError(sessionId);
      if (rejected) return rejected;
      const identity = exactIdentity(sessionId);
      const record = asRecord(anchor);
      const entryId = typeof record?.entryId === 'string' ? record.entryId : undefined;
      const turnIndexFromEnd =
        typeof record?.turnIndexFromEnd === 'number' ? record.turnIndexFromEnd : undefined;
      if (
        !isMainRenderer(event.sender.id) ||
        !identity ||
        'parent' in identity ||
        typeof targetConversationId !== 'string' ||
        !/^[0-9a-f-]{36}$/i.test(targetConversationId) ||
        (entryId
          ? turnIndexFromEnd !== undefined
          : turnIndexFromEnd === undefined || turnIndexFromEnd < 0)
      ) {
        return { ok: false, error: 'invalid fork or stale generation' };
      }
      // 支线提问不进入 sourceAuthority，转正分叉时以父根会话作为权威源并共享父会话 worktree
      const btwParentId = agentSessionIndex.btwParent(identity.sessionId);
      const authoritySourceId = btwParentId ?? identity.sessionId;
      const source = sourceAuthority?.conversation(authoritySourceId);
      const target = sourceAuthority?.conversation(targetConversationId);
      if (
        !source ||
        source.lifecycle === 'ended' ||
        !target ||
        target.kind !== 'root' ||
        target.lifecycle !== 'draft' ||
        target.sessionFile ||
        target.projectId !== source.projectId ||
        target.forkedFrom?.conversationId !== authoritySourceId ||
        pendingWorktreeForks.has(targetConversationId)
      ) {
        return { ok: false, error: 'invalid fork target authority' };
      }
      try {
        shareSessionWorktree(authoritySourceId, targetConversationId);
        pendingWorktreeForks.set(targetConversationId, {
          identity,
          authoritySourceId,
          worktree: sessionWorktree(targetConversationId),
        });
        const result = forkSession(
          identity,
          targetConversationId,
          entryId ? { entryId } : { turnIndexFromEnd: turnIndexFromEnd as number }
        );
        if (!result.ok) discardForkWorktree(targetConversationId);
        return result;
      } catch (error) {
        if (pendingWorktreeForks.has(targetConversationId))
          discardForkWorktree(targetConversationId);
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );

  // 系统通知抑制依据：renderer 上报当前正在查看的会话（null = 没在看任何会话）
  ipcMain.on(IPC_CHANNELS.NOTIFICATION_ACTIVE_SESSION, (event, sessionId: unknown) => {
    if (!isMainRenderer(event.sender.id)) return;
    notifyDesktop().setViewedSession(isNonEmptyString(sessionId) ? sessionId : null);
    // 正在查看的会话不参与 worker 侧闲置回收，否则 release 后 ChatView 会立刻 resume 形成拉锯
    setPinnedSessions('viewed', isNonEmptyString(sessionId) ? [sessionId] : []);
    // 正开着而先没收走的已完成派出会话：切走后归档
    void import('./secretary').then((secretary) =>
      secretary.onViewedConversationChanged(isNonEmptyString(sessionId) ? sessionId : null)
    );
  });

  ipcMain.on(IPC_CHANNELS.AGENT_SESSION_MUTED, (_event, sessionId: unknown, muted: unknown) => {
    if (!isNonEmptyString(sessionId) || typeof muted !== 'boolean') return;
    setSessionMuteOverride(sessionId, muted);
  });

  ipcMain.handle(
    IPC_CHANNELS.AGENT_TASK_STOP,
    (_event, sessionId: unknown, taskId: unknown): AgentActionResult => {
      // 不要求会话已打开：未打开会话里的任务（重启认回）也要停得掉
      if (!isNonEmptyString(sessionId) || !isNonEmptyString(taskId)) {
        return { ok: false, error: 'invalid task stop' };
      }
      return stopBackgroundTask(sessionId, taskId);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_TASK_KEEP,
    (_event, sessionId: unknown, taskId: unknown, reason: unknown): AgentActionResult => {
      if (
        !isNonEmptyString(sessionId) ||
        !isNonEmptyString(taskId) ||
        !(reason === null || (typeof reason === 'string' && reason.length <= TASK_KEEP_REASON_MAX))
      ) {
        return { ok: false, error: 'invalid task keep' };
      }
      return keepBackgroundTask(sessionId, taskId, reason);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_TASK_LOG_READ,
    async (_event, request: unknown): Promise<TaskLogReadResult> => {
      const parsed = parseTaskLogReadRequest(request);
      if (!parsed) return { ok: false, error: 'invalid-task-id' };
      return readTaskLogPage(taskLogsDir(), parsed);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_TASK_LOG_SEARCH,
    async (_event, request: unknown): Promise<TaskLogSearchResult> => {
      const parsed = parseTaskLogSearchRequest(request);
      if (!parsed) {
        const record = asRecord(request);
        return {
          ok: false,
          error: record && isValidTaskId(record.taskId) ? 'invalid-query' : 'invalid-task-id',
        };
      }
      return searchTaskLogFile(taskLogsDir(), parsed);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_TOOL_BACKGROUND,
    (_event, sessionId: unknown, toolCallId: unknown): AgentActionResult => {
      const identity = exactIdentity(sessionId);
      if (!identity || !isNonEmptyString(toolCallId) || toolCallId.length > 512) {
        return { ok: false, error: 'invalid tool background request or stale generation' };
      }
      return backgroundForegroundTool(identity, toolCallId);
    }
  );

  ipcMain.handle(IPC_CHANNELS.AGENT_SUBAGENT_PROGRESS, (_event, sessionId: unknown) => {
    const identity = exactIdentity(sessionId);
    return identity ? (agentService?.progress(identity.sessionId) ?? []) : [];
  });

  ipcMain.handle(
    IPC_CHANNELS.AGENT_WORKFLOW_STOP,
    (_event, sessionId: unknown, runId: unknown): AgentActionResult => {
      const identity = exactIdentity(sessionId);
      if (!identity || !isNonEmptyString(runId) || runId.length > 80) {
        return { ok: false, error: 'invalid workflow stop or stale generation' };
      }
      return stopWorkflow(identity, runId);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_SUBAGENT_STOP,
    (_event, sessionId: unknown, agentId: unknown): AgentActionResult => {
      const identity = exactIdentity(sessionId);
      if (!identity || !isNonEmptyString(agentId)) {
        return { ok: false, error: 'invalid subagent stop or stale generation' };
      }
      return stopSubagent(identity, agentId);
    }
  );

  ipcMain.handle(IPC_CHANNELS.AGENT_REMINDERS_LIST, () => readAllSessionReminders());

  ipcMain.handle(
    IPC_CHANNELS.AGENT_REMINDERS_CANCEL,
    (_event, sessionId: unknown, reminderId: unknown): AgentActionResult => {
      if (!isNonEmptyString(sessionId) || sessionId.includes('::')) {
        return { ok: false, error: 'invalid session id' };
      }
      if (reminderId !== undefined && !isValidReminderId(reminderId)) {
        return { ok: false, error: 'invalid reminder id' };
      }
      // reminders.json 只由 worker 写：worker 没起或没就绪时命令排队，起来后照样生效
      const sent = clearSessionReminders(sessionId, reminderId);
      return sent.ok ? { ok: true } : { ok: false, error: sent.error ?? 'cancel failed' };
    }
  );

  // 文件由 worker 写、Main 只读：冷会话也能看到完整提示词
  ipcMain.handle(
    IPC_CHANNELS.AGENT_REMINDERS_DETAIL,
    (_event, sessionId: unknown): SessionReminder[] =>
      isReminderRootId(sessionId) ? readSessionReminders(sessionId) : []
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_REMINDERS_SAVE,
    (_event, sessionId: unknown, request: unknown): AgentActionResult => {
      if (!isReminderRootId(sessionId)) return { ok: false, error: 'invalid session id' };
      const parsed = parseReminderSaveRequest(request);
      if (!parsed) return { ok: false, error: 'invalid reminder' };
      // 范围限制当场报给界面：worker 收到不合规的草稿只会静默丢弃
      const rejected = reminderDraftError(parsed.draft, Date.now());
      if (rejected) return { ok: false, error: rejected };
      // 每会话上限也在 worker 侧，超了同样只会静默丢弃：新建前按界面的数量当场回绝
      if (
        parsed.reminderId === undefined &&
        readSessionReminders(sessionId).length >= REMINDER_MAX_PER_OWNER
      )
        return { ok: false, error: 'limit-reached' };
      const sent = saveSessionReminder(sessionId, parsed.draft, parsed.reminderId);
      return sent.ok ? { ok: true } : { ok: false, error: sent.error ?? 'save failed' };
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_REMINDERS_PAUSE,
    (_event, sessionId: unknown, reminderId: unknown, paused: unknown): AgentActionResult => {
      if (!isReminderRootId(sessionId)) return { ok: false, error: 'invalid session id' };
      if (!isValidReminderId(reminderId)) return { ok: false, error: 'invalid reminder id' };
      if (typeof paused !== 'boolean') return { ok: false, error: 'invalid paused flag' };
      const sent = pauseSessionReminder(sessionId, reminderId, paused);
      return sent.ok ? { ok: true } : { ok: false, error: sent.error ?? 'pause failed' };
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_REMINDERS_RUN_NOW,
    (_event, sessionId: unknown, reminderId: unknown): AgentActionResult => {
      if (!isReminderRootId(sessionId)) return { ok: false, error: 'invalid session id' };
      if (!isValidReminderId(reminderId)) return { ok: false, error: 'invalid reminder id' };
      const sent = runSessionReminderNow(sessionId, reminderId);
      return sent.ok ? { ok: true } : { ok: false, error: sent.error ?? 'run failed' };
    }
  );

  // 只收会话标识，根目录由 Main 推导；子会话/coworker 归到父会话的工作区
  ipcMain.handle(IPC_CHANNELS.FILES_SEARCH, (_event, request: unknown) => {
    if (!request || typeof request !== 'object' || Array.isArray(request)) return [];
    const { conversationId, query, ...rest } = request as Record<string, unknown>;
    if (!isNonEmptyString(conversationId) || typeof query !== 'string' || Object.keys(rest).length)
      return [];
    const root = mentionSearchRoot(
      getSourceAuthorityRegistry(),
      agentSessionIndex.workspaceRoot(conversationId)
    );
    return root ? searchFiles(root, query) : [];
  });

  // 不收任意路径（那等于开放任意文件读取，远端同样可调）：工作区相对路径、会话写过的外部文件，或任务日志
  ipcMain.handle(IPC_CHANNELS.FILES_READ, (_event, request: unknown) => readFilesRequest(request));

  ipcMain.handle(IPC_CHANNELS.SESSIONS_SCAN_EXTERNAL, (_event, projectPath: unknown) => {
    if (!isNonEmptyString(projectPath)) return [];
    return listExternalSessions(projectPath);
  });

  // 只收扫描发放的令牌，路径与项目目录由 Main 取回并校验
  ipcMain.handle(IPC_CHANNELS.SESSIONS_READ_EXTERNAL, (_event, token: unknown) =>
    readExternalSession(token)
  );

  ipcMain.handle(IPC_CHANNELS.SESSIONS_IMPORT_EXTERNAL, (_event, token: unknown) =>
    importExternalSession(token, path.join(app.getPath('userData'), 'agent', 'sessions'))
  );
}
