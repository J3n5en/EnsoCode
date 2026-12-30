import { type PlanState, splitPlanPrefix } from '@shared/planMode';
import { truncatedProjectionHead } from '@shared/projectedText';
import { stripInboundImageLines } from '@shared/secretary/inboundImages';
import { parseSkillCommands, splitSkillBlocks } from '@shared/skillCommands';
import { splitTurnNotes } from '@shared/turnNotes';
import {
  type AgentSessionCustomEntry,
  type ApprovalRequestInfo,
  type AskRequestInfo,
  type BackgroundTaskInfo,
  type DispatchMainEvent,
  type PriorGenerationCursor,
  type PriorGenerationEntry,
  type PriorGenerationsState,
  type ProjectedMessage,
  type RendererAgentEvent,
  type SessionIdentity,
  type SlashCommand,
  STALE_SESSION_ERROR,
  type SubagentInfo,
  shouldApplyDispatchMainEvent,
  type TodoItem,
} from '@shared/types/agent';
import type { ProjectedFileChange } from '@shared/types/fileChanges';
import { splitUnattendedPrefix } from '@shared/unattendedNote';
import type { ConversationStatus, InterruptedTurnState } from './interrupted';
import { extractEdits, extractWriteContent } from './timeline';

/**
 * 时间线消息：乐观回显（本地先上屏、worker 尚未确认）带 optimistic 标记，
 * 只允许出现在数组尾部（权威消息之后）。
 */
export type TimelineMessage = ProjectedMessage & {
  optimistic?: boolean;
  /** 本地投递标识：投递失败时按它精确收回，不误删并发的另一条乐观消息 */
  deliveryId?: string;
  /** worker 明确拒收；只有这种乐观回显可以本地撤回或重发。 */
  deliveryRejected?: boolean;
  /** 拒收原因：上一轮卡住停不下来，重发前要先重开会话 */
  rejectedReason?: 'turn-stuck';
  /** 用户已请求撤回未读插话：worker 撤回成功回执 delivery-rejected 时直接移除 */
  withdrawRequested?: true;
};

export function canWithdrawMessage(message: TimelineMessage | undefined): boolean {
  return Boolean(
    message?.role === 'user' &&
      message.optimistic &&
      message.deliveryRejected &&
      message.deliveryId &&
      !message.entryId
  );
}

/** 运行中模型尚未取用的插话：可请求 worker 撤回。 */
export function canRequestWithdraw(message: TimelineMessage | undefined): boolean {
  return Boolean(
    message?.role === 'user' &&
      message.optimistic &&
      !message.deliveryRejected &&
      !message.withdrawRequested &&
      message.deliveryId &&
      !message.entryId
  );
}

function textOf(message: ProjectedMessage): string {
  return message.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('\n')
    .trim();
}

const ROLE_PREFIX = /^<role>\n?([\s\S]*?)\n?<\/role>\s*/;

function stripRolePrefix(text: string): string {
  const plain = splitPlanPrefix(splitUnattendedPrefix(text).rest).rest;
  const match = ROLE_PREFIX.exec(plain);
  return match ? plain.slice(match[0].length).trim() : plain;
}

// pi prompt 对附图做转换/缩放后会在正文尾部追加 `\n\n[Image …]` 提示行
const IMAGE_HINTS = /(?:^|\n\n)\[Image[^\n]*\](?:\n\[Image[^\n]*\])*$/;

function sameUserText(optimistic: string, delivered: string): boolean {
  const plain = stripRolePrefix(delivered);
  if (optimistic === delivered || optimistic === plain) return true;
  const withoutHints = plain.replace(IMAGE_HINTS, '');
  if (optimistic === withoutHints) return true;
  // 秘书会话贴的图由 Main 落盘，路径行追加在正文后
  if (optimistic === stripInboundImageLines(withoutHints)) return true;
  const head = truncatedProjectionHead(delivered);
  if (head !== null && optimistic.startsWith(stripRolePrefix(head))) return true;
  const slash = parseSkillCommands(optimistic);
  const blocks = splitSkillBlocks(delivered);
  if (slash.names.length === 0 || !blocks) return false;
  return (
    slash.names.join(' ') === blocks.skills.map((skill) => skill.name).join(' ') &&
    slash.rest === splitTurnNotes(blocks.rest).rest
  );
}

function leftoverSnapshotUserTexts(
  local: readonly TimelineMessage[],
  snapshotMessages: readonly ProjectedMessage[]
): string[] {
  const leftover = snapshotMessages.filter((message) => message.role === 'user').map(textOf);
  for (const message of local) {
    if (message.optimistic || message.role !== 'user') continue;
    const text = textOf(message);
    const matched = leftover.findIndex(
      (delivered) =>
        text === delivered || sameUserText(text, delivered) || sameUserText(delivered, text)
    );
    if (matched !== -1) leftover.splice(matched, 1);
  }
  return leftover;
}

/** 权威区（乐观尾巴之前的消息）长度 */
function authoritativeLength(messages: readonly TimelineMessage[]): number {
  const firstOptimistic = messages.findIndex((message) => message.optimistic);
  return firstOptimistic === -1 ? messages.length : firstOptimistic;
}

/**
 * 整段权威正文被替换时还要保留的乐观尾巴：新正文里已有同文 user 消息的视为已送达消费掉，
 * 其余（仍在途的 steer/prompt）继续浮在权威消息之后。snapshot 与手动重读共用同一句律。
 */
export function retainedOptimisticTail(
  local: readonly TimelineMessage[],
  authoritative: readonly ProjectedMessage[]
): TimelineMessage[] {
  const leftover = leftoverSnapshotUserTexts(local, authoritative);
  return local.filter((message) => {
    if (!message.optimistic || message.role !== 'user') return false;
    if (message.deliveryRejected) return true;
    const text = textOf(message);
    const matched = leftover.findIndex(
      (delivered) => sameUserText(text, delivered) || sameUserText(delivered, text)
    );
    if (matched === -1) return true;
    leftover.splice(matched, 1);
    return false;
  });
}

/**
 * message-upsert 的 index 是否落在本地权威区之外（会被 reducer 丢正文只推 seq）。
 * store 层据此判断正文已与 worker 脱节，需重新要 snapshot。
 */
export function upsertOutOfRange(
  messages: readonly TimelineMessage[],
  index: number,
  historyBaseIndex = 0
): boolean {
  const localIndex = index - historyBaseIndex;
  return localIndex < 0 || localIndex > authoritativeLength(messages);
}

/**
 * 尚未领养 generation 就收到非首条事件：之前的事件（含 status:running）已经错过，
 * 典型是另一个窗口新建的会话经补丁晚到。只靠后续增量补不回运行态，需要 snapshot。
 */
export function joinsMidStream(
  state: { generation?: string; lastSeq: number },
  event: { seq: number }
): boolean {
  return state.generation === undefined && event.seq > state.lastSeq + 1;
}

/** worker 的 truncated.length 是绝对长度；裁到尾窗起点之前时本地权威正文已全部失效。 */
export function truncatedNeedsSnapshotResync(
  historyBaseIndex: number | undefined,
  length: number
): boolean {
  const base = historyBaseIndex ?? 0;
  if (base <= 0) return false;
  return length <= base;
}

/** 回退中只要还停在尾窗，就补前缀；不能只在裁过窗起点时才拉快照。 */
export function rewindTruncatedNeedsSnapshotResync(
  historyBaseIndex: number | undefined,
  length: number,
  rewinding?: boolean
): boolean {
  if (truncatedNeedsSnapshotResync(historyBaseIndex, length)) return true;
  return Boolean(rewinding) && (historyBaseIndex ?? 0) > 0;
}

/** 上滑分页：只在新页右端正好接到当前权威起点时前置，其它情况原对象返回。 */
export function applyHistoryPage(
  state: SessionProjection,
  page: {
    baseIndex: number;
    messages: readonly TimelineMessage[];
    customEntries?: readonly AgentSessionCustomEntry[];
  }
): SessionProjection {
  if (page.messages.length === 0) return state;
  const localBase = state.historyBaseIndex ?? 0;
  if (page.baseIndex + page.messages.length !== localBase) return state;
  let customEntries = state.customEntries;
  if (page.customEntries && page.customEntries.length > 0) {
    const knownLabelIds = new Set<string>();
    for (const entry of state.customEntries) {
      if (entry.kind === 'tool-batch-label') knownLabelIds.add(entry.callId);
    }
    const added = page.customEntries.filter(
      (entry) => entry.kind !== 'tool-batch-label' || !knownLabelIds.has(entry.callId)
    );
    if (added.length > 0) customEntries = [...added, ...state.customEntries];
  }
  return {
    ...state,
    messages: [...page.messages, ...state.messages],
    customEntries,
    historyBaseIndex: page.baseIndex,
  };
}

/** 跨代上滑分页：将旧代页面前置到 priorGenerations，更新下一页游标（null 表示已到最早一代）。 */
export function prependPriorGenerationPage(
  state: SessionProjection,
  entries: readonly PriorGenerationEntry[],
  cursor: PriorGenerationCursor | null
): SessionProjection {
  const existing = state.priorGenerations?.pages ?? [];
  const pages = entries.length > 0 ? [...entries, ...existing] : existing;
  return {
    ...state,
    priorGenerations: { pages, cursor },
  };
}

function omitKeys<T>(
  record: Record<string, T>,
  keys: ReadonlySet<string | undefined>
): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.has(key)));
}

export function omitKey<T>(
  record: Record<string, T> | undefined,
  key: string
): Record<string, T> | undefined {
  if (!record || !(key in record)) return undefined;
  return omitKeys(record, new Set([key]));
}

/** upsert 是全量快照：只有可见正文变化才算进展，不能拿旧思考给后续工具参数续命。 */
export function isVisibleGenerationOutput(
  message: ProjectedMessage,
  previous?: ProjectedMessage
): boolean {
  if (message.role === 'toolResult') {
    return (
      previous?.role !== 'toolResult' ||
      previous.toolCallId !== message.toolCallId ||
      previous.isError !== message.isError ||
      JSON.stringify(previous.content) !== JSON.stringify(message.content)
    );
  }
  if (message.role !== 'assistant') return false;
  const before = previous?.role === 'assistant' ? previous.content : [];
  return message.content.some((part, index) => {
    if (part.type === 'text' || part.type === 'thinking') {
      const old = before[index];
      return Boolean(
        part.text.trim() && (old?.type !== part.type || old.text.trim() !== part.text.trim())
      );
    }
    if (part.type === 'toolCall') {
      const old = before.find(
        (candidate) => candidate.type === 'toolCall' && candidate.id === part.id
      );
      const oldArgs =
        old?.type === 'toolCall' && old.name === part.name ? old.arguments : undefined;
      const content = extractWriteContent(part.name, part.arguments);
      if (content?.trim() && content !== extractWriteContent(part.name, oldArgs)) return true;
      const edits = extractEdits(part.name, part.arguments);
      const previousEdits = extractEdits(part.name, oldArgs);
      return Boolean(
        edits?.some(({ oldText, newText }) => oldText.trim() || newText.trim()) &&
          JSON.stringify(edits.map(({ oldText, newText }) => [oldText, newText])) !==
            JSON.stringify(previousEdits?.map(({ oldText, newText }) => [oldText, newText]))
      );
    }
    return false;
  });
}

export interface SessionProjection {
  /** 发送出口的最近实测，独立于 token 占用；不持久化。 */
  requestBody?: RequestBodyUsage;
  generation?: string;
  /** 本代 spawn 的真实拒绝原因：其后同代的 STALE 拒绝不得覆盖它、也不触发自愈 */
  spawnRejection?: { generation: string; reason: string };
  status: ConversationStatus;
  error?: string;
  /**
   * 应用退出（含安装更新时被杀）打断的一轮：不是 idle 也不是 failed。
   * 随会话持久化，重试或新回合开始时清除。
   */
  interrupted?: InterruptedTurnState;
  messages: TimelineMessage[];
  customEntries: AgentSessionCustomEntry[];
  commands: SlashCommand[];
  lastSeq: number;
  /** 独立Main派发流；worker seq不能修改或覆盖。 */
  dispatchMainEvents: Record<string, DispatchMainEvent>;
  /** 累计 running 时长（统计条的吞吐分母，含工具执行时间） */
  activeMs: number;
  /** 挂起的工具审批请求（审批条与输入框锁定依赖） */
  pendingApprovals: ApprovalRequestInfo[];
  /** 挂起的用户提问（提问条数据） */
  pendingAsks: AskRequestInfo[];
  /** 后台任务（任务胶囊条数据） */
  backgroundTasks: BackgroundTaskInfo[];
  /** 子代理（状态行数据） */
  subagents: SubagentInfo[];
  /** child 会话终态：已结束，跨重启不复活（随 partialize 持久化，重启后 Main 级联恢复据此跳过） */
  ended?: boolean;
  /** 本次 running 的起点（wall clock），idle/failed 时清空 */
  runStartedAt?: number;
  /** 最近一次可见进展时间（消息/工具/子代理/任务/审批提问）：stall 心跳，脚点计时不用它；随 running 结束清空 */
  lastOutputAt?: number;
  /** 自动重试中（非终态）：turn-retry 设置，下一个 status/turn-* 事件清除 */
  retry?: { attempt: number; maxAttempts: number; delayMs: number; error: string; at: number };
  /** 运行中工具的输出快照（toolCallId → 全量文本）；轮次收口即清空，不持久化 */
  toolOutputs: Record<string, string>;
  /** 工具真正开始执行的 wall clock；轮次收口即清空，不持久化 */
  toolStartedAt?: Record<string, number>;
  /** 运行中前台命令的超时截止 wall clock；工具收口 / 轮次收口即清空，不持久化 */
  toolDeadlineAt?: Record<string, number>;
  /** 已收口但 toolResult 还没落地的工具（agy / Cursor 轮末才落盘）：卡片据此先转完成 / 失败；不持久化 */
  toolEnded?: Record<string, 'ok' | 'error'>;
  /** 同 toolEnded：已收口 todo 的清单（toolResult 落地前清单行 / 固定待办条用它）；不持久化 */
  toolTodos?: Record<string, TodoItem[]>;
  /** 同 toolEnded：已收口 apply_patch 的文件变更（toolResult 落地前卡片与 Changes 用它）；不持久化 */
  toolFileChanges?: Record<string, ProjectedFileChange[]>;
  /** 当前权威消息对应的 worker 绝对起点；全量快照缺省 */
  historyBaseIndex?: number;
  /** 换代前的旧代消息段（含 kind:'generation' 分隔项）与上翻游标；与当前代 messages 分开存放，不持久化 */
  priorGenerations?: PriorGenerationsState;
  /** 上滑翻页在途；不持久化 */
  historyLoading?: boolean;
  /** 仅父会话：Plan 模式（worker jsonl 折叠结果的投影；未 spawn 时记期望的开关） */
  planState?: PlanState;
}

export const emptyProjection: SessionProjection = {
  status: 'idle',
  messages: [],
  customEntries: [],
  commands: [],
  dispatchMainEvents: {},
  lastSeq: 0,
  activeMs: 0,
  pendingApprovals: [],
  pendingAsks: [],
  backgroundTasks: [],
  subagents: [],
  toolOutputs: {},
};

const eventIdentity = (event: RendererAgentEvent): SessionIdentity | null => {
  if (event.type === 'worker-exited' || event.type === 'snapshot') return null;
  if (event.type === 'unopened-background-tasks') return null;
  // 标题总结不属于任何 worker 会话（无 identity/seq），在 store 层处理，不进投影
  if (event.type === 'title-generated' || event.type === 'title-failed') return null;
  // 通用补全结果在 Main agentHost 就已结算，不会到达渲染层；这里只为收窄联合类型
  if (
    event.type === 'text-completed' ||
    event.type === 'text-failed' ||
    event.type === 'choice-classified' ||
    event.type === 'choice-failed' ||
    event.type === 'text-delta'
  )
    return null;
  return event.identity;
};

/**
 * 把 agent 事件归并进会话投影。纯函数，now 仅用于 running 计时（测试可注入）。
 * `(sessionId, generation, seq)` 单调守卫：旧 generation 与低 seq 都直接丢弃。
 */
export function applyAgentEvent(
  rawState: SessionProjection,
  sessionId: string,
  event: RendererAgentEvent,
  now: number = Date.now()
): SessionProjection {
  // persist 旧数据可能缺后加字段，入口统一归一，避免事件处理访问 undefined。
  const state: SessionProjection =
    rawState.pendingApprovals &&
    rawState.pendingAsks &&
    rawState.backgroundTasks &&
    rawState.subagents &&
    rawState.customEntries &&
    rawState.dispatchMainEvents &&
    rawState.toolOutputs
      ? rawState
      : {
          ...rawState,
          toolOutputs: rawState.toolOutputs ?? {},
          toolStartedAt: rawState.toolStartedAt ?? {},
          customEntries: rawState.customEntries ?? [],
          dispatchMainEvents: rawState.dispatchMainEvents ?? {},
          pendingApprovals: rawState.pendingApprovals ?? [],
          pendingAsks: rawState.pendingAsks ?? [],
          backgroundTasks: rawState.backgroundTasks ?? [],
          subagents: rawState.subagents ?? [],
        };

  if (event.type === 'worker-exited') {
    return {
      ...settleTiming(state, now),
      // worker 重建后会话 seq 从 0 重计，保留旧 lastSeq 会把新会话的所有事件当重复丢掉
      lastSeq: 0,
      status: 'failed',
      error: event.detail ? `agent worker exited: ${event.detail}` : 'agent worker exited',
      pendingApprovals: [],
      pendingAsks: [],
      backgroundTasks: state.backgroundTasks.map((task) =>
        task.status === 'running' ? { ...task, status: 'failed' as const } : task
      ),
      subagents: state.subagents.map((agent) =>
        agent.status === 'running' ? { ...agent, status: 'failed' as const } : agent
      ),
    };
  }

  if (event.type === 'snapshot') {
    const snapshot = event.sessions.find((candidate) => candidate.identity.sessionId === sessionId);
    if (!snapshot) return state;
    const sameGeneration = state.generation === snapshot.identity.generation;
    const running = snapshot.status === 'running';
    const continuingRun = sameGeneration && state.status === 'running' && running;
    if (snapshot.messagesOmitted === true) {
      return {
        generation: snapshot.identity.generation,
        status: snapshot.status,
        messages: state.messages,
        customEntries: snapshot.customEntries ?? [],
        commands: snapshot.commands,
        requestBody: snapshot.requestBody,
        dispatchMainEvents: {},
        lastSeq: 0,
        activeMs: sameGeneration
          ? running
            ? state.activeMs
            : settleTiming(state, now).activeMs
          : 0,
        runStartedAt: running ? (continuingRun ? (state.runStartedAt ?? now) : now) : undefined,
        lastOutputAt: continuingRun ? state.lastOutputAt : undefined,
        pendingApprovals: snapshot.pendingApprovals ?? [],
        pendingAsks: snapshot.pendingAsks ?? [],
        backgroundTasks: snapshot.backgroundTasks ?? [],
        subagents: snapshot.subagents ?? [],
        toolOutputs: continuingRun ? state.toolOutputs : {},
        toolStartedAt: continuingRun ? (state.toolStartedAt ?? {}) : {},
        toolDeadlineAt: continuingRun ? (state.toolDeadlineAt ?? {}) : {},
        toolEnded: continuingRun ? (state.toolEnded ?? {}) : {},
        toolTodos: continuingRun ? (state.toolTodos ?? {}) : {},
        toolFileChanges: continuingRun ? (state.toolFileChanges ?? {}) : {},
        historyBaseIndex: state.historyBaseIndex,
        ...(state.priorGenerations ? { priorGenerations: state.priorGenerations } : {}),
        ...(snapshot.planState ? { planState: snapshot.planState } : {}),
      };
    }
    const completedTools = new Set(
      snapshot.messages
        .filter((message) => message.role === 'toolResult')
        .map((message) => message.toolCallId)
    );
    // 乐观回显是 worker 尚未确认的本地尾巴：快照里已有同文本 user 消息的视为已送达消费掉，
    // 其余（仍在途的 steer/prompt）保留浮在权威消息之后，不能被整段快照抹掉。
    const tail = retainedOptimisticTail(state.messages, snapshot.messages);
    const snapBase = snapshot.baseIndex ?? 0;
    const localBase = state.historyBaseIndex ?? 0;
    const authLen = authoritativeLength(state.messages);
    const keepPrefix = snapBase > localBase && authLen >= snapBase - localBase;
    const prefix = keepPrefix ? state.messages.slice(0, snapBase - localBase) : [];
    const authoritative = prefix.length > 0 ? [...prefix, ...snapshot.messages] : snapshot.messages;
    return {
      generation: snapshot.identity.generation,
      status: snapshot.status,
      messages: tail.length > 0 ? [...authoritative, ...tail] : authoritative,
      customEntries: snapshot.customEntries ?? [],
      commands: snapshot.commands,
      requestBody: snapshot.requestBody,
      dispatchMainEvents: {},
      lastSeq: 0,
      activeMs: sameGeneration ? (running ? state.activeMs : settleTiming(state, now).activeMs) : 0,
      // 快照正文不是新输出；同轮保留时钟，首次恢复从接收时开始监控。显式 undefined 供 store 浅合并清理旧值。
      runStartedAt: running ? (continuingRun ? (state.runStartedAt ?? now) : now) : undefined,
      lastOutputAt: continuingRun ? state.lastOutputAt : undefined,
      pendingApprovals: snapshot.pendingApprovals ?? [],
      pendingAsks: snapshot.pendingAsks ?? [],
      backgroundTasks: snapshot.backgroundTasks ?? [],
      subagents: snapshot.subagents ?? [],
      // 同轮补快照不能抹掉正在显示的工具输出与去重基准；已经收口的工具不保留旧尾巴。
      // 手机端/重连窗口中途接入时 continuingRun 为 false，须合并快照带下来的 toolEnded / toolTodos，否则 agy 轮内已完成工具会一直转圈。
      toolOutputs: continuingRun ? omitKeys(state.toolOutputs, completedTools) : {},
      toolStartedAt: continuingRun ? omitKeys(state.toolStartedAt ?? {}, completedTools) : {},
      toolDeadlineAt: continuingRun ? omitKeys(state.toolDeadlineAt ?? {}, completedTools) : {},
      toolEnded: running
        ? omitKeys(
            { ...(continuingRun ? state.toolEnded : undefined), ...snapshot.toolEnded },
            completedTools
          )
        : {},
      toolTodos: running
        ? omitKeys(
            { ...(continuingRun ? state.toolTodos : undefined), ...snapshot.toolTodos },
            completedTools
          )
        : {},
      toolFileChanges: running
        ? omitKeys(
            { ...(continuingRun ? state.toolFileChanges : undefined), ...snapshot.toolFileChanges },
            completedTools
          )
        : {},
      historyBaseIndex: keepPrefix ? localBase : snapBase > 0 ? snapBase : undefined,
      ...(state.priorGenerations ? { priorGenerations: state.priorGenerations } : {}),
      ...(snapshot.planState ? { planState: snapshot.planState } : {}),
    };
  }

  const identity = eventIdentity(event);
  if (event.type === 'title-generated' || event.type === 'title-failed') return state;
  // worker 没打开该会话（重启认回的命令）：只换任务条，不碰 generation / seq，不当会话已打开
  if (event.type === 'unopened-background-tasks')
    return event.sessionId === sessionId ? { ...state, backgroundTasks: event.tasks } : state;
  if (
    event.type === 'text-completed' ||
    event.type === 'text-failed' ||
    event.type === 'choice-classified' ||
    event.type === 'choice-failed' ||
    event.type === 'text-delta'
  )
    return state;
  // spawn 拒绝恒以 seq:0 发出（worker 侧此时尚未建会话，没有 seq 计数器），
  // 过不了下面的 (generation, seq) 单调守卫。一并丢弃的后果是 spawn 失败在
  // UI 上完全无声：spawning 被别处清掉、status 停在 idle、error 为空，用户
  // 只看到会话点开一片空白。故单独处理：仅当代未领养或同代时生效（旧代
  // 迟到的拒绝不得回退活着的新代），并把 generation 重置为 undefined，
  // 重试 spawn 的新代事件才能被干净领养而不是被钉死在被拒的这代上。
  if (
    (event.type === 'parent-rejected' || event.type === 'child-rejected') &&
    identity?.sessionId === sessionId
  ) {
    if (state.generation !== undefined && state.generation !== identity.generation) return state;
    const stale = event.reason.startsWith(STALE_SESSION_ERROR);
    if (stale && state.spawnRejection?.generation === identity.generation) return state;
    return {
      ...settleTiming(state, now),
      generation: undefined,
      // 重试可能复用同 generation，worker seq 从 0 重计
      lastSeq: 0,
      status: 'failed',
      error: event.reason,
      pendingApprovals: [],
      pendingAsks: [],
      // 拒绝对该代是终态：child 标 ended，重启后不再重试恢复（历史仍可读）
      ...(event.type === 'child-rejected' ? { ended: true } : {}),
      ...(event.type === 'parent-rejected' && !stale
        ? { spawnRejection: { generation: identity.generation, reason: event.reason } }
        : {}),
    };
  }

  if (
    !identity ||
    identity.sessionId !== sessionId ||
    (state.generation !== undefined && state.generation !== identity.generation) ||
    event.seq <= state.lastSeq
  ) {
    return state;
  }
  const current = state.generation ? state : { ...state, generation: identity.generation };

  switch (event.type) {
    case 'request-body':
      return { ...current, lastSeq: event.seq, requestBody: event.usage };
    case 'session-rotated': {
      // 原地换代：把当前代权威消息并入 priorGenerations 末尾并追加分隔行，再清空当前代，页面不闪空
      const authoritative: ProjectedMessage[] = [];
      const optimistic: TimelineMessage[] = [];
      for (const message of current.messages) {
        if (message.optimistic) optimistic.push(message);
        else authoritative.push(message);
      }
      const existingPages = current.priorGenerations?.pages ?? [];
      const nextPages: PriorGenerationEntry[] = [
        ...existingPages,
        ...authoritative,
        { kind: 'generation', at: event.at },
      ];
      return {
        ...current,
        lastSeq: event.seq,
        messages: optimistic,
        customEntries: [],
        historyBaseIndex: undefined,
        toolOutputs: {},
        toolStartedAt: {},
        toolDeadlineAt: {},
        toolEnded: {},
        toolTodos: {},
        toolFileChanges: {},
        priorGenerations: {
          pages: nextPages,
          cursor: current.priorGenerations?.cursor ?? null,
        },
        requestBody: undefined,
      };
    }
    case 'thinking-resolved':
      return {
        ...current,
        lastSeq: event.seq,
      };
    case 'parent-ready':
    case 'child-ready':
      return {
        ...current,
        status: 'idle',
        error: undefined,
        // 新代 ready = 成功复活，清掉上一代的终态标记
        ended: undefined,
        spawnRejection: undefined,
        lastSeq: event.seq,
      };
    case 'parent-ended':
    case 'child-ended':
      return {
        ...settleTiming(current, now),
        status: 'idle',
        pendingApprovals: [],
        pendingAsks: [],
        toolOutputs: {},
        toolTodos: {},
        toolFileChanges: {},
        toolStartedAt: {},
        toolDeadlineAt: {},
        toolEnded: {},
        dispatchMainEvents: {},
        // 只有 child 有「跨重启不复活」语义；父会话 ended 由 source authority 管
        ...(event.type === 'child-ended' ? { ended: true } : {}),
        // ended 是该 worker 会话的最后一条事件；同 generation 重建（驱逐后 resume）seq 从 0 重计，
        // 不归零则复活后的 status/message 全部被单调守卫丢掉：无 loading、无回复、无报错
        lastSeq: 0,
      };
    case 'workspace-branch-context-consumed':
      return { ...state, generation: state.generation ?? identity.generation, lastSeq: event.seq };
    case 'delivery-rejected':
      return {
        ...current,
        messages: current.messages.flatMap((message) =>
          message.role === 'user' &&
          message.optimistic &&
          !message.entryId &&
          message.deliveryId === event.deliveryId
            ? message.withdrawRequested
              ? []
              : [
                  {
                    ...message,
                    deliveryRejected: true,
                    ...(event.reason === 'turn-stuck' ? { rejectedReason: event.reason } : {}),
                  },
                ]
            : [message]
        ),
        lastSeq: event.seq,
      };
    case 'delivery-settled': {
      // worker 回执：该投递的 user 消息已上屏；文本匹配没消费掉的回显在此按 id 收回
      const index = current.messages.findIndex(
        (message) => message.optimistic && message.deliveryId === event.deliveryId
      );
      return {
        ...current,
        ...(index === -1 ? {} : { messages: current.messages.toSpliced(index, 1) }),
        lastSeq: event.seq,
      };
    }
    case 'status': {
      const base =
        event.status === 'running'
          ? { ...current, runStartedAt: current.runStartedAt ?? now }
          : settleTiming(current, now);
      return {
        ...base,
        status: event.status,
        error: event.error,
        retry: undefined,
        // 新一轮开始：上一次被应用退出打断的提示到此为止
        ...(event.status === 'running' ? { interrupted: undefined } : {}),
        lastSeq: event.seq,
      };
    }
    case 'turn-retry':
      return {
        ...current,
        retry: {
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          delayMs: event.delayMs,
          error: event.error,
          at: now,
        },
        lastSeq: event.seq,
      };
    case 'message-upsert': {
      // 乐观回显是未确认的本地尾巴：权威 upsert 只写权威区，尾巴永远浮在后面。
      // running 中 steer 的回显若按裸 index 覆盖，会被当前轮的 assistant 消息
      // 顶掉（用户看到消息凭空消失，轮次结束后又出现）。
      const authoritativeLen = authoritativeLength(current.messages);
      const authoritative = current.messages.slice(0, authoritativeLen);
      let tail = current.messages.slice(authoritativeLen);
      const localIndex = event.index - (current.historyBaseIndex ?? 0);
      // 正文被冷缓存清空后重新变热，snapshot 回来前的 upsert 以原 index 到达：直接写会
      // 留下稀疏空洞（.role/.optimistic 读 undefined 崩溃）。丢掉正文、只推进 seq，等 snapshot 整体被覆。
      if (localIndex < 0 || localIndex > authoritative.length) {
        // 丢正文只推 seq：不能续 lastOutputAt，否则 stall watchdog 把脱节心跳当成输出
        return { ...current, lastSeq: event.seq };
      }
      const hasOutput = isVisibleGenerationOutput(event.message, authoritative[localIndex]);
      authoritative[localIndex] = event.message;
      // 同文本的 user upsert 到达 = 回显对应的真消息落地，消费掉避免重复
      if (event.message.role === 'user' && tail.length > 0) {
        const deliveredText = textOf(event.message);
        const matched = tail.findIndex(
          (message) =>
            message.role === 'user' &&
            !message.deliveryRejected &&
            sameUserText(textOf(message), deliveredText)
        );
        if (matched !== -1) tail = tail.toSpliced(matched, 1);
      }
      // 工具收口即清掉流式尾巴，避免 UI 一直显示已结束的增量
      const settledId = event.message.role === 'toolResult' ? event.message.toolCallId : undefined;
      const settledTool =
        settledId && settledId in current.toolOutputs ? new Set([settledId]) : undefined;
      const settledDeadline =
        settledId && current.toolDeadlineAt && settledId in current.toolDeadlineAt
          ? omitKeys(current.toolDeadlineAt, new Set([settledId]))
          : undefined;
      const settledEnded =
        settledId && current.toolEnded && settledId in current.toolEnded
          ? omitKeys(current.toolEnded, new Set([settledId]))
          : undefined;
      const settledTodos =
        settledId && current.toolTodos && settledId in current.toolTodos
          ? omitKeys(current.toolTodos, new Set([settledId]))
          : undefined;
      const settledFileChanges =
        settledId && current.toolFileChanges && settledId in current.toolFileChanges
          ? omitKeys(current.toolFileChanges, new Set([settledId]))
          : undefined;
      return {
        ...current,
        messages: [...authoritative, ...tail],
        ...(settledTool
          ? {
              toolOutputs: omitKeys(current.toolOutputs, settledTool),
              toolStartedAt: omitKeys(current.toolStartedAt ?? {}, settledTool),
            }
          : {}),
        ...(settledDeadline ? { toolDeadlineAt: settledDeadline } : {}),
        ...(settledEnded ? { toolEnded: settledEnded } : {}),
        ...(settledTodos ? { toolTodos: settledTodos } : {}),
        ...(settledFileChanges ? { toolFileChanges: settledFileChanges } : {}),
        lastOutputAt: hasOutput ? now : current.lastOutputAt,
        lastSeq: event.seq,
      };
    }
    case 'approval-request': {
      const existing = current.pendingApprovals.findIndex(
        (request) => request.requestId === event.request.requestId
      );
      const pendingApprovals =
        existing === -1
          ? [...current.pendingApprovals, event.request]
          : current.pendingApprovals.map((request, index) =>
              index === existing ? event.request : request
            );
      return {
        ...current,
        pendingApprovals,
        lastOutputAt: now,
        lastSeq: event.seq,
      };
    }
    case 'approval-resolved':
      return {
        ...current,
        pendingApprovals: current.pendingApprovals.filter(
          (request) => request.requestId !== event.requestId
        ),
        lastSeq: event.seq,
      };
    case 'ask-request':
      return {
        ...current,
        pendingAsks: current.pendingAsks.some((ask) => ask.requestId === event.ask.requestId)
          ? current.pendingAsks
          : [...current.pendingAsks, event.ask],
        lastOutputAt: now,
        lastSeq: event.seq,
      };
    case 'ask-resolved': {
      const settled = current.pendingAsks.find((ask) => ask.requestId === event.requestId);
      // 转交给秘书的提问收尾后留一行状态（「X 已回答：…」/「超时未答」），这一轮结束再清掉
      if (settled?.relay && event.by) {
        const by = event.by;
        return {
          ...current,
          pendingAsks: current.pendingAsks.map((ask) =>
            ask.requestId === event.requestId
              ? {
                  ...ask,
                  answered: {
                    by,
                    ...(event.name ? { name: event.name } : {}),
                    ...(event.answer ? { answer: event.answer } : {}),
                  },
                }
              : ask
          ),
          lastSeq: event.seq,
        };
      }
      return {
        ...current,
        pendingAsks: current.pendingAsks.filter((ask) => ask.requestId !== event.requestId),
        lastSeq: event.seq,
      };
    }
    case 'subagent-update': {
      const exists = current.subagents.some((agent) => agent.id === event.agent.id);
      return {
        ...current,
        subagents: exists
          ? current.subagents.map((agent) => (agent.id === event.agent.id ? event.agent : agent))
          : [...current.subagents, event.agent],
        lastOutputAt: now,
        lastSeq: event.seq,
      };
    }
    case 'task-started':
      return {
        ...current,
        backgroundTasks: current.backgroundTasks.some((task) => task.taskId === event.task.taskId)
          ? current.backgroundTasks
          : [...current.backgroundTasks, event.task],
        lastOutputAt: now,
        lastSeq: event.seq,
      };
    case 'task-output':
      return {
        ...current,
        backgroundTasks: current.backgroundTasks.map((task) =>
          task.taskId === event.taskId
            ? {
                ...task,
                tail: event.tail,
                status: event.status,
                ...(event.outputBytes !== undefined ? { outputBytes: event.outputBytes } : {}),
              }
            : task
        ),
        lastOutputAt: now,
        lastSeq: event.seq,
      };
    case 'task-ended':
      return {
        ...current,
        backgroundTasks: current.backgroundTasks.map((task) =>
          task.taskId === event.taskId
            ? { ...task, status: event.status, exitCode: event.exitCode }
            : task
        ),
        lastSeq: event.seq,
      };
    case 'background-tasks-level':
      return { ...current, backgroundTasks: event.tasks, lastSeq: event.seq };
    case 'tool-output': {
      const restarting = event.ended === undefined && event.startedAt !== undefined;
      const startedAt = current.toolStartedAt?.[event.toolCallId] ?? event.startedAt;
      // 收口事件没带正文时保留已有快照
      const output =
        event.ended && !event.output ? (current.toolOutputs[event.toolCallId] ?? '') : event.output;
      const nextToolEnded = event.ended
        ? { ...current.toolEnded, [event.toolCallId]: event.ended }
        : restarting
          ? omitKey(current.toolEnded, event.toolCallId)
          : undefined;
      const nextToolTodos = event.ended
        ? event.todos
          ? { ...current.toolTodos, [event.toolCallId]: event.todos }
          : omitKey(current.toolTodos, event.toolCallId)
        : restarting
          ? omitKey(current.toolTodos, event.toolCallId)
          : undefined;
      const nextToolFileChanges = event.ended
        ? event.fileChanges && event.fileChanges.length > 0
          ? { ...current.toolFileChanges, [event.toolCallId]: event.fileChanges }
          : omitKey(current.toolFileChanges, event.toolCallId)
        : restarting
          ? omitKey(current.toolFileChanges, event.toolCallId)
          : undefined;
      return {
        ...current,
        toolOutputs: { ...current.toolOutputs, [event.toolCallId]: output },
        toolStartedAt:
          startedAt === undefined
            ? current.toolStartedAt
            : { ...current.toolStartedAt, [event.toolCallId]: startedAt },
        ...(event.deadlineAt === undefined
          ? {}
          : {
              toolDeadlineAt: { ...current.toolDeadlineAt, [event.toolCallId]: event.deadlineAt },
            }),
        ...(nextToolEnded ? { toolEnded: nextToolEnded } : {}),
        ...(nextToolTodos ? { toolTodos: nextToolTodos } : {}),
        ...(nextToolFileChanges ? { toolFileChanges: nextToolFileChanges } : {}),
        lastOutputAt:
          event.ended || (output.trim() && output !== current.toolOutputs[event.toolCallId])
            ? now
            : current.lastOutputAt,
        lastSeq: event.seq,
      };
    }
    case 'turn-completed':
      return {
        ...settleTiming(current, now),
        // 转交提问的「已回答」只是这一轮的状态，轮次结束就收掉
        pendingAsks: current.pendingAsks.filter((ask) => !ask.answered),
        retry: undefined,
        toolOutputs: {},
        toolStartedAt: {},
        toolDeadlineAt: {},
        toolEnded: {},
        toolTodos: {},
        toolFileChanges: {},
        lastSeq: event.seq,
      };
    case 'messages-truncated': {
      const base = current.historyBaseIndex ?? 0;
      const localKeep = event.length - base;
      // worker 的 length 只计权威消息：裁剪只作用于权威区，乐观尾巴（如 willRetry 期间的 steer
      // 气泡）照旧浮在后面，否则之后的 delivery-settled / delivery-rejected 按 id 找不到它
      const authoritativeLen = authoritativeLength(current.messages);
      if (localKeep >= authoritativeLen) {
        return { ...current, lastSeq: event.seq };
      }
      if (localKeep > 0) {
        return {
          ...current,
          messages: [
            ...current.messages.slice(0, localKeep),
            ...current.messages.slice(authoritativeLen),
          ],
          lastSeq: event.seq,
        };
      }
      return {
        ...current,
        messages: current.messages.filter((message) => message.optimistic),
        historyBaseIndex: undefined,
        lastSeq: event.seq,
      };
    }
    case 'commands':
      return { ...current, commands: event.commands, lastSeq: event.seq };
    case 'turn-failed':
      // 退出窗口内的断流/断连不是会话失败：Main 已改判成「被应用退出打断」，
      // 不落红、不写 error，交给时间线的系统提示说明原因
      if (event.interrupted)
        return {
          ...settleTiming(current, now),
          pendingAsks: current.pendingAsks.filter((ask) => !ask.answered),
          status: 'interrupted',
          interrupted: {
            at: event.interrupted.at,
            kind: event.interrupted.kind,
            unfinishedTools: [],
          },
          error: undefined,
          retry: undefined,
          toolOutputs: {},
          toolStartedAt: {},
          toolDeadlineAt: {},
          toolEnded: {},
          toolTodos: {},
          toolFileChanges: {},
          lastSeq: event.seq,
        };
      return {
        ...settleTiming(current, now),
        pendingAsks: current.pendingAsks.filter((ask) => !ask.answered),
        status: 'failed',
        error: event.error,
        retry: undefined,
        toolOutputs: {},
        toolStartedAt: {},
        toolDeadlineAt: {},
        toolEnded: {},
        toolTodos: {},
        toolFileChanges: {},
        lastSeq: event.seq,
      };
    case 'session-custom-entry':
      return {
        ...current,
        customEntries: [...current.customEntries, event.entry],
        lastSeq: event.seq,
      };
    case 'plan-state':
      return { ...current, planState: event.state, lastSeq: event.seq };
    default:
      return { ...current, lastSeq: event.seq };
  }
}
/** 独立Main dispatch投影：exact child generation、同dispatch递增mainSeq、terminal单次收口。 */
export function applyDispatchEvent(
  rawState: SessionProjection,
  sessionId: string,
  event: DispatchMainEvent,
  now: number = Date.now()
): SessionProjection {
  if (
    event.child.sessionId !== sessionId ||
    (rawState.generation !== undefined && rawState.generation !== event.child.generation)
  ) {
    return rawState;
  }
  const currentEvent = rawState.dispatchMainEvents?.[event.dispatchId] ?? null;
  if (!shouldApplyDispatchMainEvent(currentEvent, event)) return rawState;
  const state = rawState.dispatchMainEvents ? rawState : { ...rawState, dispatchMainEvents: {} };
  const dispatchMainEvents = { ...state.dispatchMainEvents, [event.dispatchId]: event };
  if (event.phase !== 'terminal') {
    return {
      ...state,
      generation: state.generation ?? event.child.generation,
      status: 'running',
      error: undefined,
      runStartedAt: state.runStartedAt ?? now,
      dispatchMainEvents,
    };
  }
  const settled = settleTiming(state, now);
  return {
    ...settled,
    generation: settled.generation ?? event.child.generation,
    status: event.terminal === 'failed' ? 'failed' : 'idle',
    error: event.terminal === 'failed' ? event.receiptSummary : undefined,
    dispatchMainEvents,
  };
}

/** 结算进行中的 running 计时：把 runStartedAt 到 now 的时长并入 activeMs */
function settleTiming(state: SessionProjection, now: number): SessionProjection {
  if (state.runStartedAt === undefined) return state;
  return {
    ...state,
    activeMs: state.activeMs + Math.max(0, now - state.runStartedAt),
    runStartedAt: undefined,
    lastOutputAt: undefined,
  };
}

import type { RequestBodyUsage } from '@shared/requestBodyUsage';
