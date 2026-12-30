import type { AgentSession, InlineExtension, SessionEntry } from '@earendil-works/pi-coding-agent';
import {
  DEFERRED_CONTINUE_NUDGE,
  MAX_DEFERRED_CONTINUES,
  shouldAutoContinueDeferredTurn,
} from './deferredContinue';
import { liveMessageIdOf } from './messageIdentity';
import { projectMessage } from './projection';
import {
  isSilentAssistantTurn,
  POST_TOOL_EMPTY_NUDGE,
  SILENT_TURN_NUDGE,
  type SilentTurnKind,
} from './silentTurn';
import { type TranscriptMessageOrigin, transcriptMessagesWithOrigins } from './transcript';

export const OAUTH_POOL_TERMINAL_ERROR_ENTRY = 'enso.oauth-pool-terminal-error';
/** 重启续跑：被中止的回复（targetId）已移出模型上下文、新进程在后面接着写；展示投影据此折叠它 */
export const RESTART_RESUMED_ENTRY = 'enso.restart-resumed';

/** 同一边界排队的插话一次送达（pi 默认逐条，后一条要多等一次模型请求）。不写 settings。 */
export function batchSteering(session: AgentSession): void {
  if (session.agent) session.agent.steeringMode = 'all';
}

/**
 * 每次调用独立代理截获本条入队，交出只移除本条的撤回句柄；不替换共享 session 方法，
 * 私有队列形状由真实 SDK 契约测试锁定。`guard` 在同步入队点抛错可拒绝入队。
 */
function detachableSteer(
  session: AgentSession,
  onQueued: (detach: () => boolean) => void,
  prepareText: (text: string) => string,
  guard?: () => void
): AgentSession | null {
  const adapter = session as unknown as {
    _queueSteer: (text: string, images: Parameters<AgentSession['steer']>[1]) => Promise<void>;
    _emitQueueUpdate: () => void;
  };
  const queue = (
    session.agent as unknown as { steeringQueue?: { messages?: unknown[] } } | undefined
  )?.steeringQueue;
  if (!Array.isArray(queue?.messages) || typeof adapter._queueSteer !== 'function') return null;
  const pendingQueue = queue as { messages: unknown[] };
  return new Proxy(session, {
    get(target, key, receiver) {
      if (key !== '_queueSteer') return Reflect.get(target, key, receiver);
      return (input: string, attached: Parameters<AgentSession['steer']>[1]) => {
        guard?.();
        const queuedText = prepareText(input);
        const result = adapter._queueSteer(queuedText, attached);
        const message = pendingQueue.messages.at(-1);
        onQueued(() => {
          const messages = pendingQueue.messages;
          const index = messages.indexOf(message);
          if (index < 0) return false;
          messages.splice(index, 1);
          const labels = session.getSteeringMessages() as string[];
          const label = labels.indexOf(queuedText);
          if (label >= 0) labels.splice(label, 1);
          adapter._emitQueueUpdate();
          return true;
        });
        return result;
      };
    },
  });
}

/** 用户插话：入队后交出撤回句柄，模型取用（出队）前可撤回；会话不支持截获时照常插话、不可撤回。 */
export function steerDetachable(
  session: AgentSession,
  text: string,
  images: Parameters<AgentSession['steer']>[1],
  onQueued: (detach: () => boolean) => void
): Promise<'queued' | 'handled'> {
  return (detachableSteer(session, onQueued, (input) => input) ?? session).steer(text, images);
}

/**
 * 撤出 followUp 队列里还没进上下文的消息并返回它们的文本，插话队列不动。pi 没有只清 followUp 的
 * 公开接口：clearQueue() 连插话一起清，agent.clearFollowUpQueue() 不清 session 的标签也不发
 * queue_update。标签数组与 _emitQueueUpdate 是私有形状，由真实 SDK 契约测试锁定。
 */
export function withdrawFollowUps(session: AgentSession): string[] {
  const labels = session.getFollowUpMessages() as string[];
  if (labels.length === 0) return [];
  const withdrawn = labels.splice(0);
  session.agent.clearFollowUpQueue();
  (session as unknown as { _emitQueueUpdate: () => void })._emitQueueUpdate();
  return withdrawn;
}

/** Pi 1.4：仅在本次 steer 的同步入队点检查活轮，不触碰 prompt 的压缩/nextTurn 副作用。
 */
export async function steerActiveSession(
  session: AgentSession,
  text: string,
  images: Parameters<AgentSession['steer']>[1],
  onQueued: (detach: () => boolean) => void,
  prepareText: (text: string) => string = (text) => text
): Promise<'queued' | 'handled' | 'deferred'> {
  if (!session.isStreaming || session.isRetrying) return 'deferred';
  const deferred = new Error('active turn ended before steering');
  const guarded = detachableSteer(session, onQueued, prepareText, () => {
    if (!session.isStreaming || session.isRetrying) throw deferred;
  });
  if (!guarded) throw new Error('Unsupported Pi steering adapter');
  try {
    return await guarded.steer(text, images);
  } catch (error) {
    if (error === deferred) return 'deferred';
    throw error;
  }
}

/**
 * 空回复恢复：`turn_end` 用 context_edit 从模型上下文拿掉空 assistant 并 continue，
 * 恢复轮的请求经 context hook 临时追加 nudge。轮次类型看最近的 user/toolResult，跳过 system entry。
 */
export function silentTurnRecoveryExtension(
  onRecovery: (kind: SilentTurnKind) => void
): InlineExtension {
  return {
    name: 'silent-turn-recovery',
    hidden: true,
    factory: (pi) => {
      let recoveredThisRun = false;
      let activeNudge: string | undefined;
      let nudgeTargetEntryId: string | undefined;
      let pendingRecoveryKind: SilentTurnKind | undefined;

      const clearNudge = () => {
        activeNudge = undefined;
        nudgeTargetEntryId = undefined;
        pendingRecoveryKind = undefined;
      };

      pi.on('agent_start', () => {
        recoveredThisRun = false;
        clearNudge();
      });

      pi.on('context', (event, context) => {
        if (!activeNudge) return;
        if (context.signal?.aborted) {
          clearNudge();
          return;
        }
        if (nudgeTargetEntryId) {
          const branch = context.sessionManager.getBranch();
          const targetIdx = branch.findIndex((entry) => entry.id === nudgeTargetEntryId);
          const supersededByUser =
            targetIdx >= 0 &&
            branch
              .slice(targetIdx + 1)
              .some((entry) => entry.type === 'message' && entry.message.role === 'user');
          if (supersededByUser) {
            const neverDelivered = pendingRecoveryKind !== undefined;
            clearNudge();
            // 仅在恢复提示词尚未实际送达模型前被真实用户插话接管时，才归还本轮恢复配额
            if (neverDelivered) recoveredThisRun = false;
            return;
          }
        }
        if (pendingRecoveryKind) {
          const kind = pendingRecoveryKind;
          pendingRecoveryKind = undefined;
          onRecovery(kind);
        }
        return {
          messages: [
            ...event.messages,
            {
              role: 'user',
              content: [{ type: 'text', text: activeNudge }],
              timestamp: Date.now(),
            },
          ],
        };
      });

      pi.on('turn_end', (event, context) => {
        if (event.outcome !== 'completed' || context.signal?.aborted) {
          clearNudge();
          return;
        }

        if (activeNudge) {
          if (
            event.message.role === 'assistant' &&
            event.message.content.some((part) => part.type === 'toolCall')
          ) {
            return;
          }
          clearNudge();
          return;
        }

        if (recoveredThisRun || event.message.role !== 'assistant') return;
        const assistant = projectMessage(event.message);
        if (!isSilentAssistantTurn(assistant ?? undefined)) return;

        const branch = context.sessionManager.getBranch();
        const currentEntryIndex = branch.findIndex((entry) => entry.id === event.messageEntryId);
        if (currentEntryIndex < 0) return;
        const previousEntry = branch
          .slice(0, currentEntryIndex)
          .reverse()
          .find(
            (entry) =>
              entry.type === 'message' &&
              (entry.message.role === 'user' || entry.message.role === 'toolResult')
          );
        const previous = previousEntry?.type === 'message' ? previousEntry.message : undefined;
        const previousMessage = projectMessage(previous);
        if (previousMessage?.role !== 'user' && previousMessage?.role !== 'toolResult') return;

        const kind: SilentTurnKind = previousMessage.role === 'toolResult' ? 'post-tool' : 'empty';
        recoveredThisRun = true;
        activeNudge = kind === 'post-tool' ? POST_TOOL_EMPTY_NUDGE : SILENT_TURN_NUDGE;
        nudgeTargetEntryId = event.messageEntryId;
        pendingRecoveryKind = kind;

        return {
          entries: [
            ...event.entries,
            {
              type: 'context_edit',
              targetId: event.messageEntryId,
              replacement: null,
            },
          ],
          continue: true,
        };
      });
    },
  };
}

export interface DeferredContinueExtensionOptions {
  /** Plan 模式激活时禁止自动续推 */
  isPlanMode?: () => boolean;
  /** 会话有在跑的后台任务或自定提醒会叫醒它：说完「我来看结果」就停是正常收束，续推只会让它空转轮询 */
  willBeWoken?: () => boolean;
  /** 单轮序列内最多连续续推次数（默认 4） */
  maxConsecutive?: number;
  /** 每次触发自动续推时的回调（attempt 从 1 起算） */
  onContinue?: (attempt: number) => void;
}

export const DEFERRED_CONTINUE_CUSTOM_TYPE = 'deferred-continue';

/**
 * 承诺动手却未调工具的自动续推扩展：
 * 在 `turn_end` 识别“口头承诺即将检查/修改却停下”的文本回复，追加一条 `display: false` 的
 * 隐藏引导消息并 continue，最多连续触发 4 次；一旦模型真正发起 toolCall 或给出普通收束回复即重置计数。
 */
export function deferredContinueExtension(
  options: DeferredContinueExtensionOptions = {}
): InlineExtension {
  const maxConsecutive = Math.max(0, options.maxConsecutive ?? MAX_DEFERRED_CONTINUES);
  return {
    name: 'deferred-continue',
    hidden: true,
    factory: (pi) => {
      let consecutiveCount = 0;

      pi.on('agent_start', () => {
        consecutiveCount = 0;
      });

      pi.on('turn_end', (event, context) => {
        if (event.outcome !== 'completed' || context.signal?.aborted) {
          consecutiveCount = 0;
          return;
        }
        if (event.message.role !== 'assistant') {
          return;
        }
        if (event.message.content.some((part) => part.type === 'toolCall')) {
          consecutiveCount = 0;
          return;
        }
        if (options.isPlanMode?.() || options.willBeWoken?.()) {
          consecutiveCount = 0;
          return;
        }
        if (consecutiveCount >= maxConsecutive) {
          return;
        }

        const assistant = projectMessage(event.message);
        if (!shouldAutoContinueDeferredTurn(assistant ?? undefined, { isPlanMode: false })) {
          consecutiveCount = 0;
          return;
        }

        consecutiveCount += 1;
        options.onContinue?.(consecutiveCount);

        return {
          entries: [
            ...event.entries,
            {
              type: 'custom_message' as const,
              customType: DEFERRED_CONTINUE_CUSTOM_TYPE,
              content: DEFERRED_CONTINUE_NUDGE,
              display: false,
            },
          ],
          continue: true,
        };
      });
    },
  };
}

/** 用户插话已入队时短路尚未启动的后续工具调用，指示模型先读取用户新消息。 */
export const STEER_SKIPPED_TOOL_REASON =
  "Skipped because the user sent a new steering message while tools were running. Read the user's new message first before continuing or retrying this tool.";

/** 判断会话当前是否已有排队待送达的用户插话；插件 / 系统注入的 custom 消息也走 steeringQueue，不算用户插话。 */
export function hasQueuedSteeringMessages(session: AgentSession): boolean {
  if (
    typeof session.getSteeringMessages === 'function' &&
    session.getSteeringMessages().length > 0
  ) {
    return true;
  }
  const queue = (
    session.agent as unknown as { steeringQueue?: { messages?: { role?: string }[] } } | undefined
  )?.steeringQueue;
  return Array.isArray(queue?.messages) && queue.messages.some((item) => item.role === 'user');
}

export interface SteerSkipToolsOptions {
  /** 是否启用插话短路后续未启动工具（默认 true） */
  enabled?: boolean | (() => boolean);
  /** 当前是否有排队中的用户插话 */
  hasQueuedSteer: () => boolean;
}

/**
 * 多工具批次执行期间若已有用户插话在队列中，通过 `tool_call` 钩子拦下尚未开始的后续工具调用，
 * 返回短路提示让模型先阅读用户的新消息再决定下一步。
 */
export function steerSkipToolsExtension(options: SteerSkipToolsOptions): InlineExtension {
  return {
    name: 'steer-skip-tools',
    hidden: true,
    factory: (pi) => {
      pi.on('tool_call', (event) => {
        const isEnabled =
          typeof options.enabled === 'function' ? options.enabled() : options.enabled !== false;
        if (!isEnabled) return undefined;
        if (event.parentToolCallId) return undefined;
        if (!options.hasQueuedSteer()) return undefined;
        return {
          block: true,
          reason: STEER_SKIPPED_TOOL_REASON,
        };
      });
    },
  };
}

/** 模型上下文里最后一条可见条目是 assistant 时返回它的源条目 */
function latestVisibleAssistant(session: AgentSession) {
  const projection = session.sessionManager.buildSessionProjection();
  const latestVisible = [...projection.entries]
    .reverse()
    .find((entry) => entry.messages.length > 0);
  if (
    latestVisible?.sourceEntry.type !== 'message' ||
    latestVisible.sourceEntry.message.role !== 'assistant' ||
    latestVisible.messages.at(-1)?.role !== 'assistant'
  ) {
    return undefined;
  }
  return { id: latestVisible.sourceEntry.id, message: latestVisible.sourceEntry.message };
}

/** 手动重试：把最新 assistant 从模型上下文拿掉，jsonl 原条目保留 */
export function editLatestAssistantForRetry(session: AgentSession): boolean {
  const latest = latestVisibleAssistant(session);
  if (!latest) return false;
  session.sessionManager.appendContextEdit(latest.id, null);
  session.refreshContext();
  return true;
}

/** 未完成的 assistant：出错 / 被中断，或停在工具调用上却没有任何工具结果跟在后面 */
const UNFINISHED_STOP_REASONS: ReadonlySet<string> = new Set(['error', 'aborted', 'toolUse']);

/**
 * 带新消息的续跑（resume prompt）：先按断点重试的语义把未完成的最后一条 assistant 移出模型上下文
 * （jsonl 原条目保留），再由调用方照常 prompt 新消息。最后一条 assistant 已正常完成（如验收没过后补原因）
 * 时不动它。只在会话空闲时调用；返回是否移除了。
 */
export function editUnfinishedAssistantForResume(session: AgentSession): boolean {
  const latest = latestVisibleAssistant(session);
  if (!latest || !UNFINISHED_STOP_REASONS.has(String(latest.message.stopReason))) return false;
  session.sessionManager.appendContextEdit(latest.id, null);
  session.refreshContext();
  return true;
}

export const INTERRUPTED_TOOL_RESULT =
  'This tool call was still running when the subagent was interrupted, so its result is unknown: it may not have run, or may have partly or fully taken effect. Before continuing, check the current state (file contents, whether the command already took effect) and only redo it if it did not; do not blindly run it again.';

export const CRASH_INTERRUPTED_TOOL_RESULT =
  'This tool call was still running when the app crashed or restarted unexpectedly, so its result is unknown due to crash: it may not have run, or may have partly or fully taken effect. Before continuing, inspect the current state (file contents, whether the command already took effect) and only redo it if needed; do not blindly run it again.';

export interface SettleInterruptedToolCallsOptions {
  /** subagent = 子代理被中断（默认）；crash = 崩溃/异常重启后自动续跑 */
  reason?: 'subagent' | 'crash';
}

/**
 * 中断续跑：最后一条 assistant 停在工具调用上、部分或全部调用没有结果（中断/崩溃时正在执行），
 * 给缺结果的调用补一条落盘的错误结果，让模型先核对现状，而不是把它从上下文拿掉后原样重放。
 * 返回补了几条。
 */
export function settleInterruptedToolCalls(
  session: AgentSession,
  options: SettleInterruptedToolCallsOptions = {}
): number {
  const messages = session.agent.state.messages;
  const index = messages.findLastIndex((message) => message.role === 'assistant');
  const last = messages[index];
  if (last?.role !== 'assistant' || last.stopReason !== 'toolUse') return 0;
  const answered = new Set<string>();
  for (const message of messages.slice(index + 1)) {
    if (message.role !== 'toolResult') return 0;
    answered.add(message.toolCallId);
  }
  const pending = last.content.flatMap((part) =>
    part.type === 'toolCall' && !answered.has(part.id) ? [part] : []
  );
  const stubText =
    options.reason === 'crash' ? CRASH_INTERRUPTED_TOOL_RESULT : INTERRUPTED_TOOL_RESULT;
  for (const call of pending) {
    session.sessionManager.appendMessage({
      role: 'toolResult',
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: 'text', text: stubText }],
      isError: true,
      timestamp: Date.now(),
    });
  }
  if (pending.length > 0) session.refreshContext();
  return pending.length;
}

/** 最新可见 assistant 是被中止的回复时返回它的条目 id（拿不到会话投影时为 undefined） */
export function abortedReplyEntryId(session: AgentSession): string | undefined {
  if (typeof session.sessionManager.buildSessionProjection !== 'function') return undefined;
  const latest = latestVisibleAssistant(session);
  return latest?.message.stopReason === 'aborted' ? latest.id : undefined;
}

/** 记下这条被重启中止的回复已续跑：jsonl 留原条目，展示时折叠 */
export function markRestartResumedReply(session: AgentSession, targetId: string): void {
  session.sessionManager.appendCustomEntry(RESTART_RESUMED_ENTRY, { targetId });
}

/**
 * 无新增消息的活动续跑：pi 1.4.0 没有公开的 session.continue，裸 agent.continue 会绕过
 * 自动重试、agent_before_settle 和 agent_settled。通过每次调用独立的代理，让 _startRun
 * 的 _prepareRun 返回空数组，不重放任务或工具结果，也不重新触发用户提示 hook。
 * SDK 管理取消与唯一结算。升级时复检这两个私有入口，见 main/services.md。
 */
export async function continueSessionActivity(session: AgentSession): Promise<void> {
  if (!session.isIdle) throw new Error('Cannot continue a busy session.');
  const messages = session.agent.state.messages;
  const last = messages.at(-1);
  if (!last || messages.every((message) => message.role === 'system')) {
    throw new Error('No messages to continue from');
  }
  if (last.role === 'assistant') throw new Error('Cannot continue from message role: assistant');
  const adapter = session as unknown as {
    _startRun(trigger: undefined): Promise<void>;
    _prepareRun: unknown;
  };
  if (typeof adapter._startRun !== 'function' || typeof adapter._prepareRun !== 'function') {
    throw new Error('Pi SDK no longer supports message-free activity continuation.');
  }
  const continuation = new Proxy(adapter, {
    get(target, key, receiver) {
      if (key === '_prepareRun') return async () => [];
      return Reflect.get(target, key, receiver);
    },
  });
  await continuation._startRun(undefined);
}

/** context_edit 只作用于模型上下文，渲染层记录仍展示原始消息 */
export function buildSessionDisplayMessages(
  session: AgentSession,
  contextMessages: unknown[] = session.messages as unknown[]
): unknown[] {
  const manager = session.sessionManager as AgentSession['sessionManager'] & {
    buildSessionProjection?: AgentSession['sessionManager']['buildSessionProjection'];
  };
  const projection = manager.buildSessionProjection?.();
  const branch = manager.getBranch();
  if (!projection)
    return stampDisplayedMessageIds(
      transcriptMessagesWithOrigins(manager, contextMessages),
      branch
    );

  const editedTargets = new Set<string>();
  const resumedTargets = new Set<string>();
  const terminalErrors = new Map<string, string>();
  for (const entry of branch) {
    if (entry.type === 'context_edit') editedTargets.add(entry.targetId);
    if (
      entry.type === 'custom' &&
      entry.customType === RESTART_RESUMED_ENTRY &&
      entry.data &&
      typeof entry.data === 'object' &&
      typeof (entry.data as Record<string, unknown>).targetId === 'string'
    )
      resumedTargets.add((entry.data as { targetId: string }).targetId);
    if (
      entry.type === 'custom' &&
      entry.customType === OAUTH_POOL_TERMINAL_ERROR_ENTRY &&
      entry.data &&
      typeof entry.data === 'object'
    ) {
      const data = entry.data as Record<string, unknown>;
      if (typeof data.targetId === 'string' && typeof data.error === 'string')
        terminalErrors.set(data.targetId, data.error);
    }
  }

  // 不在 transcriptMessages 之前克隆消息：withUserEntryIds / withPrivacyMask 依赖原始对象身份匹配。
  // 先把每个投影消息对应的稳定 id 记到 contextIds，等 transcript 补完 entryId/privacyMask 后再统一补齐。
  const contextIds = new Map<object, string>();
  const rememberContextId = (message: unknown, id: string): unknown => {
    if (message && typeof message === 'object' && id) contextIds.set(message as object, id);
    return message;
  };
  const displayContext = projection.entries.flatMap((entry) => {
    const error = terminalErrors.get(entry.sourceEntry.id);
    if (
      error &&
      entry.sourceEntry.type === 'message' &&
      entry.sourceEntry.message.role === 'assistant'
    )
      return [
        rememberContextId(
          { ...entry.sourceEntry.message, errorMessage: error },
          liveMessageIdOf(entry.sourceEntry.message) ?? entry.sourceEntry.id
        ),
      ];
    if (entry.sourceEntry.type === 'message' && editedTargets.has(entry.sourceEntry.id)) {
      const message =
        resumedTargets.has(entry.sourceEntry.id) && entry.sourceEntry.message.role === 'assistant'
          ? { ...entry.sourceEntry.message, restartResumed: true }
          : entry.sourceEntry.message;
      return [
        rememberContextId(
          message,
          liveMessageIdOf(entry.sourceEntry.message) ?? entry.sourceEntry.id
        ),
      ];
    }
    return entry.messages.map((message) =>
      rememberContextId(message, liveMessageIdOf(message) ?? entry.sourceEntry.id)
    );
  });
  return stampDisplayedMessageIds(
    transcriptMessagesWithOrigins(manager, displayContext),
    branch,
    contextIds
  );
}

const compactionMessageKey = (timestamp: number, tokensBefore: number, summary: string): string =>
  `${timestamp}\0${tokensBefore}\0${summary}`;

/**
 * 给展示记录补齐稳定 messageId：显示上下文已带 id；被摘要掉的历史从 branch 补回后按
 * 源对象身份 / user entryId / compaction 条目签名回填，保证压缩插入摘要前后同一消息 id 不变。
 */
function stampDisplayedMessageIds(
  origins: readonly TranscriptMessageOrigin[],
  branch: readonly SessionEntry[],
  contextIds?: ReadonlyMap<object, string>
): unknown[] {
  const byRaw = new Map<object, string>();
  const byUserEntry = new Map<string, string>();
  const byCompaction = new Map<string, string>();
  const byTimestamp = new Map<string, string | null>();
  for (const entry of branch) {
    if (entry.type === 'message') {
      const id = liveMessageIdOf(entry.message) ?? entry.id;
      byRaw.set(entry.message, id);
      if (entry.message.role === 'user') byUserEntry.set(entry.id, id);
      const timestamp =
        typeof entry.message.timestamp === 'number' ? entry.message.timestamp : undefined;
      if (timestamp !== undefined) {
        const key = `${entry.message.role}\0${timestamp}`;
        byTimestamp.set(key, byTimestamp.has(key) ? null : id);
      }
    } else if (entry.type === 'compaction') {
      const timestamp = new Date(entry.timestamp).getTime();
      if (Number.isFinite(timestamp)) {
        byCompaction.set(
          compactionMessageKey(timestamp, entry.tokensBefore, entry.summary),
          entry.id
        );
      }
    } else if (entry.type === 'custom_message') {
      const timestamp = new Date(entry.timestamp).getTime();
      if (Number.isFinite(timestamp)) {
        const key = `custom\0${timestamp}`;
        byTimestamp.set(key, byTimestamp.has(key) ? null : entry.id);
      }
    }
  }
  return origins.map(({ message, raw, sourceEntryId }) => {
    if (!message || typeof message !== 'object') return message;
    const record = message as Record<string, unknown>;
    if (typeof record.messageId === 'string' && record.messageId.trim()) return message;
    let id =
      liveMessageIdOf(raw) ??
      (raw && typeof raw === 'object' ? contextIds?.get(raw as object) : undefined) ??
      sourceEntryId ??
      liveMessageIdOf(record);
    if (!id && record.role === 'user' && typeof record.entryId === 'string') {
      id = byUserEntry.get(record.entryId);
    }
    if (!id && raw && typeof raw === 'object') id = byRaw.get(raw as object);
    id ??= byRaw.get(record);
    if (!id && record.role === 'compactionSummary') {
      const timestamp = typeof record.timestamp === 'number' ? record.timestamp : undefined;
      const tokensBefore =
        typeof record.tokensBefore === 'number' ? record.tokensBefore : undefined;
      const summary = typeof record.summary === 'string' ? record.summary : undefined;
      if (timestamp !== undefined && tokensBefore !== undefined && summary !== undefined) {
        id = byCompaction.get(compactionMessageKey(timestamp, tokensBefore, summary));
      }
    }
    if (!id && typeof record.timestamp === 'number') {
      id = byTimestamp.get(`${String(record.role ?? '')}\0${record.timestamp}`) ?? undefined;
    }
    return id ? { ...record, messageId: id } : message;
  });
}
