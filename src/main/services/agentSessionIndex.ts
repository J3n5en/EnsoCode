import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  type AgentTypeKey,
  buildAgentTypeRegistrySnapshot,
  type ChildSessionIdentity,
  isSameChildSessionIdentity,
  type SessionIdentity,
} from '@shared/builtinAgents';
import type { RunningAtExitEntry } from '@shared/exitInterrupt';
import {
  DEFAULT_MAX_ACTIVE_COWORKERS,
  normalizeMaxActiveCoworkers,
} from '@shared/maxActiveCoworkers';
import type {
  AgentWorkerEvent,
  ChildConversationMetadata,
  ContextOccupancy,
  CoworkerInfo,
  McpWorkerEvent,
  ModelRef,
  NodeStatus,
  PluginAgentWorkerEvent,
  PluginMcpResultEvent,
  ProjectedMessage,
  ResolvedChildProfileProof,
  SessionUsageTotals,
  WorkspaceLockEvent,
} from '@shared/types/agent';
import { type AgentTypeEntry, BUILTIN_AGENT_TYPES } from '@shared/types/assets';
import { normalizeChildRunTitle, recordChildRun } from './childRunCatalog';
import { withPluginAgentTypes } from './pluginRuntime';
import {
  extractActivityCommand,
  type LiveSessionActivitySnapshot,
  type LiveToolCallRecord,
} from './sessionActivity';

export const MAX_ORIGIN_COWORKERS = DEFAULT_MAX_ACTIVE_COWORKERS;

const MAX_LIVE_TOOL_CALLS = 500;
const MAX_LIVE_RECENT_TIMESTAMPS = 500;
const LIVE_RECENT_WINDOW_MS = 60_000;
const LIVE_STREAM_PULSE_INTERVAL_MS = 1_000;

interface LiveActivityState {
  callsById: Map<string, LiveToolCallRecord>;
  callsOrder: string[];
  lastActivityAt: number | null;
  recentEventTimestamps: number[];
  hasAssistantOutput: boolean;
  assistantSignatures: Map<number, string>;
  lastStreamPulseAt: number;
}

function createLiveActivityState(): LiveActivityState {
  return {
    callsById: new Map(),
    callsOrder: [],
    lastActivityAt: null,
    recentEventTimestamps: [],
    hasAssistantOutput: false,
    assistantSignatures: new Map(),
    lastStreamPulseAt: -Infinity,
  };
}

function pushLiveRecentEvent(live: LiveActivityState, at: number): void {
  const cutoff = at - LIVE_RECENT_WINDOW_MS;
  while (live.recentEventTimestamps.length > 0 && live.recentEventTimestamps[0] < cutoff) {
    live.recentEventTimestamps.shift();
  }
  live.recentEventTimestamps.push(at);
  if (live.recentEventTimestamps.length > MAX_LIVE_RECENT_TIMESTAMPS) {
    live.recentEventTimestamps.splice(
      0,
      live.recentEventTimestamps.length - MAX_LIVE_RECENT_TIMESTAMPS
    );
  }
}

function bumpLiveActivityAt(live: LiveActivityState, at: number): void {
  live.lastActivityAt = live.lastActivityAt === null ? at : Math.max(live.lastActivityAt, at);
}

function upsertLiveToolCall(
  live: LiveActivityState,
  id: string,
  name: string,
  command: string | undefined,
  startedAt: number
): { record: LiveToolCallRecord; created: boolean } {
  const existing = live.callsById.get(id);
  if (existing) {
    if (!existing.name && name) existing.name = name;
    if (!existing.command && command) existing.command = command;
    return { record: existing, created: false };
  }
  const record: LiveToolCallRecord = {
    id,
    name,
    ...(command ? { command } : {}),
    startedAt,
  };
  live.callsById.set(id, record);
  live.callsOrder.push(id);
  while (live.callsOrder.length > MAX_LIVE_TOOL_CALLS) {
    const oldest = live.callsOrder.shift();
    if (oldest) live.callsById.delete(oldest);
  }
  return { record, created: true };
}

function assistantContentSignature(message: ProjectedMessage): string {
  let textChars = 0;
  let thinkingChars = 0;
  let toolCalls = 0;
  let images = 0;
  for (const part of message.content) {
    if (part.type === 'text') textChars += part.text.length;
    else if (part.type === 'thinking') thinkingChars += part.text.length;
    else if (part.type === 'toolCall') toolCalls += 1;
    else if (part.type === 'image') images += 1;
  }
  return `${message.content.length}:${textChars}:${thinkingChars}:${toolCalls}:${images}`;
}

interface IndexedSession {
  identity: SessionIdentity | ChildSessionIdentity;
  started: boolean;
  ready: boolean;
  alive: boolean;
  status: NodeStatus;
  lastSeq: number;
  model?: ModelRef;
  /** worker 报的当前模型能否看图；未就绪或旧 worker 不报时缺省 */
  imageInput?: boolean;
  proof?: ResolvedChildProfileProof;
  sessionFile?: string;
  coworkers: Map<string, CoworkerInfo>;
  /** worker 侧已无此会话（ended / rejected / worker 退出），重新 prepareParent 或 parent-ready 前不可投递 */
  detached?: boolean;
  /** 当前回合 id 与开始时刻：退出记录用它把中断归到具体一轮 */
  turnId?: string;
  turnStartedAt?: number;
  /** 已见过的最大消息下标：退出记录里的「最后一条消息」 */
  lastMessageIndex?: number;
  /** 最近一次 session-meta 的运行时读数（上下文占用、窗口、累计用量）；秘书 session_stats 读它，不落盘 */
  meta?: { contextWindow?: number; occupancy?: ContextOccupancy; usageTotals?: SessionUsageTotals };
  /** 当前运行回合中尚未落盘到 jsonl 的实时活动（工具调用与流式输出）；回合结束即清空 */
  liveActivity?: LiveActivityState;
}

export interface ChildReservation {
  requestId: string;
  child: ChildSessionIdentity;
  metadata: ChildConversationMetadata;
  /** 只活在预约里，给历史列表当标题；不进持久化身份 */
  title?: string;
}

export type ChildReservationResult =
  | { ok: true; reservation: ChildReservation }
  | { ok: false; code: 'stale-parent' | 'capacity-reached'; error: string };

export interface TeamAgentType {
  typeKey: AgentTypeKey;
  name: string;
  description: string;
  tools: 'all' | 'readonly';
}

export interface TeamTargetUnavailable {
  ok: false;
  code: 'unavailable';
  error: string;
  suggestedAction: string;
}

export interface TeamOperationSuccess {
  ok: true;
  data: {
    conversationId: string;
    coworker: Pick<CoworkerInfo, 'id' | 'name' | 'agentType' | 'status' | 'modelId'>;
  };
}

export type TeamOperationResult = TeamOperationSuccess | TeamTargetUnavailable;

export interface AgentSessionIndexOptions {
  readSettings: () => Record<string, unknown> | null;
  randomUuid?: () => string;
  /** 设置后，child-ready / 带 sessionFile 的 coworker-update 追加子运行目录。函数形式避免在 app ready 前取 userData。 */
  sessionDir?: string | (() => string);
  now?: () => number;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function settingsState(settings: Record<string, unknown> | null): Record<string, unknown> {
  const store = record(settings?.['enso-settings']);
  return record(store?.state) ?? {};
}

function conversationState(settings: Record<string, unknown> | null): Record<string, unknown> {
  const store = record(settings?.['enso-conversations']);
  return record(store?.state) ?? {};
}

function coworkerView(coworker: CoworkerInfo): TeamOperationSuccess['data']['coworker'] {
  return {
    id: coworker.id,
    name: coworker.name,
    ...(coworker.agentType ? { agentType: coworker.agentType } : {}),
    status: coworker.status,
    ...(coworker.modelId ? { modelId: coworker.modelId } : {}),
  };
}

function identityOf(
  event: Exclude<
    AgentWorkerEvent,
    | { type: 'snapshot' | 'session-reloaded' }
    | { type: 'title-generated' }
    | { type: 'title-failed' }
    | { type: 'text-completed' }
    | { type: 'text-failed' }
    | { type: 'choice-classified' | 'choice-failed' }
    | { type: 'text-delta' }
    | { type: 'oauth-pool-select' }
    | { type: 'privacy-mask-ledger' }
    | {
        type:
          | 'graceful-restart-deferred'
          | 'graceful-restart-ready'
          | 'background-tasks-detached'
          | 'session-wake-requested'
          | 'session-reminder-due'
          | 'session-reminders-changed'
          | 'unopened-background-tasks';
      }
    | McpWorkerEvent
    | WorkspaceLockEvent
    | PluginMcpResultEvent
    | PluginAgentWorkerEvent
  >
): SessionIdentity {
  return event.identity;
}

function isSameGeneration(left: SessionIdentity, right: SessionIdentity): boolean {
  return left.sessionId === right.sessionId && left.generation === right.generation;
}

function isAgentTypeEntry(value: unknown): value is AgentTypeEntry {
  const entry = record(value);
  return Boolean(
    entry &&
      typeof entry.id === 'string' &&
      typeof entry.name === 'string' &&
      typeof entry.description === 'string' &&
      typeof entry.systemPrompt === 'string' &&
      (entry.tools === 'all' || entry.tools === 'readonly') &&
      (entry.writeScope === undefined ||
        (Array.isArray(entry.writeScope) &&
          entry.writeScope.every((glob) => typeof glob === 'string' && glob.trim() !== '')))
  );
}
export class AgentSessionIndex {
  private readonly sessions = new Map<string, IndexedSession>();
  private readonly reservations = new Map<string, ChildReservation>();
  /** btw 旁路会话 → 父会话：旁路不落盘，只能在 Main 内存里记住归属 */
  private readonly btwParents = new Map<string, string>();
  private readonly randomUuid: () => string;

  constructor(private readonly options: AgentSessionIndexOptions) {
    this.randomUuid = options.randomUuid ?? randomUUID;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private rememberChildRun(
    parentId: string,
    childId: string,
    name: string,
    agentType: string | undefined,
    sessionFile: string | undefined,
    title?: string
  ): void {
    const sessionDir =
      typeof this.options.sessionDir === 'function'
        ? this.options.sessionDir()
        : this.options.sessionDir;
    if (!sessionDir || !sessionFile || !name) return;
    const file = path.basename(sessionFile);
    if (path.resolve(sessionFile) !== path.resolve(sessionDir, file)) return;
    const label = normalizeChildRunTitle(title ?? this.reservations.get(childId)?.title);
    recordChildRun(sessionDir, parentId, {
      v: 1,
      childId,
      name,
      ...(label ? { title: label } : {}),
      ...(agentType ? { agentType } : {}),
      file,
      startedAt: Date.now(),
    });
  }

  private originCoworkerLimit(): number {
    return normalizeMaxActiveCoworkers(
      settingsState(this.options.readSettings()).maxActiveCoworkers
    );
  }

  prepareParent(identity: SessionIdentity): void {
    const current = this.sessions.get(identity.sessionId);
    if (current && isSameGeneration(current.identity, identity)) {
      current.detached = false;
      return;
    }
    this.releaseParentReservations(identity.sessionId);
    this.sessions.set(identity.sessionId, {
      identity,
      started: false,
      ready: false,
      alive: true,
      status: 'idle',
      lastSeq: -1,
      coworkers: current?.coworkers ?? new Map(),
    });
  }

  currentIdentity(sessionId: string): SessionIdentity | ChildSessionIdentity | undefined {
    return this.sessions.get(sessionId)?.identity;
  }

  isAlive(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.alive === true;
  }

  /** 会话就绪且活着时才算知道；其余一律 undefined，调用方按不能看图处理 */
  imageInput(sessionId: string): boolean | undefined {
    const session = this.sessions.get(sessionId);
    return session?.ready && session.alive && !session.detached ? session.imageInput : undefined;
  }

  anyWorkspaceBusy(): boolean {
    for (const session of this.sessions.values()) {
      if ('parent' in session.identity) continue;
      if (this.workspaceTreeRunning(session.identity.sessionId)) return true;
    }
    return [...this.reservations.values()].some(({ child }) =>
      this.workspaceTreeRunning(this.workspaceRoot(child.parent.sessionId))
    );
  }

  /** 还在跑回合的工作区数：应用更新前的「等待 N 个任务」进度 */
  busyWorkspaceCount(): number {
    const roots = new Set<string>();
    for (const session of this.sessions.values()) {
      if ('parent' in session.identity) continue;
      roots.add(session.identity.sessionId);
    }
    for (const { child } of this.reservations.values()) {
      roots.add(this.workspaceRoot(child.parent.sessionId));
    }
    let count = 0;
    for (const root of roots) if (this.workspaceTreeRunning(root)) count += 1;
    return count;
  }

  /** 自身正在跑回合的父会话（更新重启前记下，重启后续跑） */
  runningRootSessionIds(): string[] {
    return [...this.sessions.values()]
      .filter(
        (session) =>
          !('parent' in session.identity) && session.alive && session.status === 'running'
      )
      .map((session) => session.identity.sessionId);
  }

  /** 有子代理在跑回合（父会话可能已空闲在等它）：退出要等它到安全点，重启后才能接着跑 */
  hasRunningChild(): boolean {
    return [...this.sessions.values()].some(
      (session) => 'parent' in session.identity && session.alive && session.status === 'running'
    );
  }

  /** 退出记录：正在跑回合的父会话 + 回合 id / 开始时刻 / 最后一条消息下标 */
  runningTurnSnapshot(): RunningAtExitEntry[] {
    const at = this.now();
    return [...this.sessions.values()]
      .filter(
        (session) =>
          !('parent' in session.identity) && session.alive && session.status === 'running'
      )
      .map((session) => ({
        conversationId: session.identity.sessionId,
        ...(session.turnId ? { turnId: session.turnId } : {}),
        startedAt: session.turnStartedAt ?? at,
        ...(session.lastMessageIndex === undefined
          ? {}
          : { lastMessageIndex: session.lastMessageIndex }),
      }));
  }

  workspaceRoot(sessionId: string): string {
    const identity = this.currentIdentity(sessionId);
    if (identity && 'parent' in identity) return this.workspaceRoot(identity.parent.sessionId);
    for (const session of this.sessions.values()) {
      if (session.coworkers.has(sessionId)) return this.workspaceRoot(session.identity.sessionId);
    }
    const persisted = this.persistedConversation(sessionId);
    return typeof persisted?.parentId === 'string' && persisted.parentId !== sessionId
      ? persisted.parentId
      : sessionId;
  }

  workspaceTreeRunning(rootId: string): boolean {
    if (
      [...this.reservations.values()].some(
        ({ child }) => this.workspaceRoot(child.parent.sessionId) === rootId
      )
    )
      return true;
    for (const [id, session] of this.sessions) {
      if (this.workspaceRoot(id) !== rootId || !session.alive) continue;
      if (!session.ready || session.status === 'running') return true;
      if ([...session.coworkers.values()].some((coworker) => coworker.status === 'running'))
        return true;
    }
    return false;
  }

  /** 仅根会话自身是否在跑（不含子会话 / 子代理） */
  rootRunning(rootId: string): boolean {
    const session = this.sessions.get(rootId);
    return Boolean(session?.alive && (!session.ready || session.status === 'running'));
  }

  linkBtw(sessionId: string, parentConversationId: string): void {
    this.btwParents.set(sessionId, parentConversationId);
  }

  unlinkBtw(sessionId: string): void {
    this.btwParents.delete(sessionId);
  }

  /** btw 旁路会话登记的父会话；不是 btw 或已关闭时为 undefined */
  btwParent(sessionId: string): string | undefined {
    return this.btwParents.get(sessionId);
  }

  /** 直接挂在 conversationId 下的 btw 旁路会话；旁路 id 与父会话没有前缀关系，只能靠登记表找回 */
  btwChildrenOf(conversationId: string): string[] {
    return [...this.btwParents]
      .filter(([, parentId]) => parentId === conversationId)
      .map(([id]) => id);
  }

  /** 挂在 rootId 工作区树下、worker 里还活着的 btw 旁路会话 */
  btwSessionIds(rootId: string): string[] {
    return [...this.btwParents]
      .filter(
        ([id, parentId]) => this.workspaceRoot(parentId) === rootId && this.sessions.get(id)?.alive
      )
      .map(([id]) => id);
  }

  btwTreeRunning(rootId: string): boolean {
    return this.btwSessionIds(rootId).some((id) => {
      const session = this.sessions.get(id);
      return Boolean(session && (!session.ready || session.status === 'running'));
    });
  }

  isCurrent(identity: SessionIdentity): boolean {
    const current = this.sessions.get(identity.sessionId);
    return Boolean(current && isSameGeneration(current.identity, identity));
  }

  isReady(identity: SessionIdentity): boolean {
    const current = this.sessions.get(identity.sessionId);
    return Boolean(current?.ready && current.alive && isSameGeneration(current.identity, identity));
  }

  /** 同代会话已从 worker 释放且尚未重新 spawn：prompt/steer 发过去只会被当作过期代次拒绝 */
  isDetached(identity: SessionIdentity | ChildSessionIdentity): boolean {
    const current = this.sessions.get(identity.sessionId);
    return Boolean(current?.detached && isSameGeneration(current.identity, identity));
  }

  childProof(identity: ChildSessionIdentity): ResolvedChildProfileProof | undefined {
    const current = this.sessions.get(identity.sessionId);
    return current && isSameGeneration(current.identity, identity) ? current.proof : undefined;
  }

  childMetadata(identity: ChildSessionIdentity): ChildConversationMetadata | undefined {
    const current = this.sessions.get(identity.sessionId);
    if (!current || !isSameGeneration(current.identity, identity)) return undefined;
    return this.sessions.get(identity.parent.sessionId)?.coworkers.get(identity.sessionId)?.child;
  }

  sessionFile(identity: SessionIdentity): string | undefined {
    const current = this.sessions.get(identity.sessionId);
    return current && isSameGeneration(current.identity, identity)
      ? current.sessionFile
      : undefined;
  }

  /** 最近一次 session-meta 的运行时读数；会话释放、换 generation 或从没观察到 session-meta 时为 undefined */
  sessionMeta(
    sessionId: string
  ):
    | { contextWindow?: number; occupancy?: ContextOccupancy; usageTotals?: SessionUsageTotals }
    | undefined {
    return this.sessions.get(sessionId)?.meta;
  }

  /** 运行中会话当轮尚未落盘的实时活动快照；未运行、释放或无观察记录时为 undefined */
  liveActivity(sessionId: string): LiveSessionActivitySnapshot | undefined {
    const session = this.sessions.get(sessionId);
    if (!session?.alive || session.status !== 'running' || !session.liveActivity) return undefined;
    const live = session.liveActivity;
    const calls: LiveToolCallRecord[] = [];
    for (const id of live.callsOrder) {
      const record = live.callsById.get(id);
      if (record) calls.push({ ...record });
    }
    return {
      calls,
      lastActivityAt: live.lastActivityAt,
      recentEventTimestamps: [...live.recentEventTimestamps],
      hasAssistantOutput: live.hasAssistantOutput,
    };
  }

  model(identity: SessionIdentity): ModelRef | undefined {
    const current = this.sessions.get(identity.sessionId);
    return current && isSameGeneration(current.identity, identity) ? current.model : undefined;
  }

  reserveChild(
    parent: SessionIdentity,
    typeKey: AgentTypeKey,
    displayName: string,
    requestId: string,
    dispatchOrigin: ChildConversationMetadata['dispatchOrigin'] = 'typed-mention',
    mode: ChildConversationMetadata['mode'] = 'coworker',
    title?: string
  ): ChildReservationResult {
    const session = this.sessions.get(parent.sessionId);
    if (!session || !isSameGeneration(session.identity, parent)) {
      return { ok: false, code: 'stale-parent', error: 'Parent generation is no longer current.' };
    }
    const occupied = session.coworkers.size + this.parentReservations(parent).length;
    const limit = this.originCoworkerLimit();
    if (occupied >= limit) {
      return {
        ok: false,
        code: 'capacity-reached',
        error: 'Coworker limit reached (active or reserved).',
      };
    }

    let instanceId = this.randomUuid();
    let instanceName = this.instanceName(displayName, instanceId);
    const usedNames = this.usedNames(parent.sessionId);
    while (usedNames.has(instanceName)) {
      instanceId = this.randomUuid();
      instanceName = this.instanceName(displayName, instanceId);
    }
    const child: ChildSessionIdentity = {
      sessionId: `${parent.sessionId}::cw-${instanceId}`,
      generation: this.randomUuid(),
      parent,
      instanceId,
      instanceName,
      typeKey,
    };
    const label = normalizeChildRunTitle(title);
    const reservation: ChildReservation = {
      requestId,
      child,
      metadata: {
        parentId: parent.sessionId,
        childGeneration: child.generation,
        agentTypeKey: child.typeKey,
        agentInstanceId: child.instanceId,
        agentInstanceName: child.instanceName,
        dispatchOrigin,
        mode,
      },
      ...(label ? { title: label } : {}),
    };
    this.reservations.set(child.sessionId, reservation);
    return { ok: true, reservation };
  }

  /**
   * 重启后恢复 typed child 的预约变体（§7.3）：原 instanceId/instanceName/typeKey/
   * lockedProfileId 不变，只换新 generation；名字已被占用拒绝，不得换名降级。
   * 容量与 reserveChild 共用 occupied 计数。
   */
  reserveChildResume(
    parent: SessionIdentity,
    metadata: ChildConversationMetadata,
    requestId: string
  ): ChildReservationResult {
    const session = this.sessions.get(parent.sessionId);
    if (!session || !isSameGeneration(session.identity, parent)) {
      return { ok: false, code: 'stale-parent', error: 'Parent generation is no longer current.' };
    }
    const occupied = session.coworkers.size + this.parentReservations(parent).length;
    if (occupied >= this.originCoworkerLimit()) {
      return {
        ok: false,
        code: 'capacity-reached',
        error: 'Coworker limit reached (active or reserved).',
      };
    }
    // 撞名检查要排除自身：usedNames 扫持久化防跨重启撞名，而 resume 的 child
    // 自己的名字必然在盘上，算冲突会让所有 typed child 永远恢复失败。
    const sessionId = `${parent.sessionId}::cw-${metadata.agentInstanceId}`;
    // 同一 child 已在恢复中（并发/重入）→ 拒绝，防 reservation 被静默覆盖
    if (this.reservations.has(sessionId)) {
      return {
        ok: false,
        code: 'capacity-reached',
        error: `Coworker resume is already in flight: ${metadata.agentInstanceName}`,
      };
    }
    if (this.nameTakenByOther(parent.sessionId, metadata.agentInstanceName, sessionId)) {
      return {
        ok: false,
        code: 'capacity-reached',
        error: `Coworker name is already in use: ${metadata.agentInstanceName}`,
      };
    }
    const child: ChildSessionIdentity = {
      sessionId,
      generation: this.randomUuid(),
      parent,
      instanceId: metadata.agentInstanceId,
      instanceName: metadata.agentInstanceName,
      typeKey: metadata.agentTypeKey,
      ...(metadata.lockedProfileId ? { profileId: metadata.lockedProfileId } : {}),
    };
    const reservation: ChildReservation = {
      requestId,
      child,
      metadata: { ...metadata, childGeneration: child.generation },
    };
    this.reservations.set(child.sessionId, reservation);
    return { ok: true, reservation };
  }

  reservation(child: ChildSessionIdentity): ChildReservation | undefined {
    const current = this.reservations.get(child.sessionId);
    return current && isSameChildSessionIdentity(current.child, child) ? current : undefined;
  }

  releaseChild(child: ChildSessionIdentity): boolean {
    const current = this.reservations.get(child.sessionId);
    if (!current || !isSameChildSessionIdentity(current.child, child)) return false;
    this.reservations.delete(child.sessionId);
    return true;
  }

  observe(event: AgentWorkerEvent | { type: 'worker-exited' }): boolean {
    if (event.type === 'worker-exited') {
      for (const session of this.sessions.values()) {
        session.alive = false;
        session.ready = false;
        session.detached = true;
        // 运行时读数随 worker 一起失效：复活是新的 generation，不能拿旧读数冒充
        session.meta = undefined;
        session.liveActivity = undefined;
        // worker 重建后会话 seq 从 0 重计；不重置则 parent-ready 被当重复丢弃，索引永远不 ready
        session.lastSeq = -1;
      }
      this.reservations.clear();
      return true;
    }
    if (event.type === 'snapshot') {
      if (!event.partial) {
        for (const session of this.sessions.values()) {
          if (session.lastSeq < 0) session.alive = false;
        }
      }
      let accepted = false;
      for (const snapshot of event.sessions) {
        const current = this.sessions.get(snapshot.identity.sessionId);
        if (
          !current ||
          !isSameGeneration(current.identity, snapshot.identity) ||
          current.lastSeq >= 0
        ) {
          continue;
        }
        current.alive = snapshot.status !== 'failed';
        current.status = snapshot.status;
        accepted = true;
      }
      return accepted;
    }

    // 手动读取结果不改变会话生命周期或 seq 权威。
    if (
      event.type === 'session-reloaded' ||
      event.type === 'oauth-pool-select' ||
      event.type === 'privacy-mask-ledger' ||
      event.type === 'workspace-lock-result' ||
      event.type === 'workspace-unlock-result' ||
      event.type === 'plugin-mcp-result' ||
      event.type === 'plugin-agent-event'
    )
      return false;
    // 标题总结与 MCP 旁路事件不属于任何 worker 会话（无 identity/seq），不进会话索引
    if (
      event.type === 'title-generated' ||
      event.type === 'title-failed' ||
      event.type === 'tool-batch-completed' ||
      event.type === 'memory-distill-ready' ||
      event.type === 'graceful-restart-deferred' ||
      event.type === 'graceful-restart-ready' ||
      event.type === 'background-tasks-detached' ||
      event.type === 'session-wake-requested' ||
      event.type === 'session-reminder-due' ||
      event.type === 'session-reminders-changed' ||
      event.type === 'unopened-background-tasks' ||
      event.type === 'rotate-session-result' ||
      event.type === 'parent-release-result'
    )
      return false;
    if (
      event.type === 'text-completed' ||
      event.type === 'text-failed' ||
      event.type === 'choice-classified' ||
      event.type === 'choice-failed' ||
      event.type === 'text-delta'
    )
      return false;
    if (event.type === 'mcp-status' || event.type === 'mcp-oauth-refresh') return false;

    const identity = identityOf(event);
    const current = this.sessions.get(identity.sessionId);
    if (current && !isSameGeneration(current.identity, identity)) return false;
    // 拒绝恒以 seq:0 发出（也可能针对已跑过的同代会话），不过单调守卫
    if (current && event.type !== 'parent-rejected' && event.type !== 'child-rejected') {
      if (event.seq <= current.lastSeq) return false;
      current.lastSeq = event.seq;
    }

    if (event.type === 'parent-ready') {
      const parent = current ?? this.createIndexed(event.identity);
      parent.lastSeq = event.seq;
      parent.started = true;
      parent.ready = true;
      parent.alive = true;
      parent.detached = false;
      parent.sessionFile = event.sessionFile;
      parent.model = event.model;
      parent.imageInput = event.imageInput;
      return true;
    }
    // 就地换模型：不更新这里，activeConversationRegistry 的 selection 校验会永远拿旧模型比对。
    if (event.type === 'model-changed') {
      if (!current || !isSameGeneration(current.identity, event.identity)) return false;
      current.model = event.model;
      current.imageInput = event.imageInput;
      current.lastSeq = event.seq;
      return true;
    }
    if (event.type === 'parent-rejected' || event.type === 'parent-ended') {
      if (!current) return false;
      current.ready = false;
      current.alive = false;
      current.detached = true;
      current.status = 'failed';
      current.liveActivity = undefined;
      // ended/rejected 是该 worker 会话的末事件；同 generation 重建（驱逐后 resume）seq 从 0 重计
      current.lastSeq = -1;
      this.releaseParentReservations(identity.sessionId);
      // worker 释放父会话时连同 `${父 id}::` 下整棵子树一起静默销毁，不逐个发 child-ended；
      // 不在这里收口，同代重新 ready 后这些子会话仍算活着、被列出并占着 coworker 名额
      current.coworkers.clear();
      for (const [id, session] of this.sessions) {
        if (!id.startsWith(`${identity.sessionId}::`)) continue;
        session.ready = false;
        session.alive = false;
        session.status = 'failed';
        session.liveActivity = undefined;
        session.coworkers.clear();
      }
      return true;
    }
    if (event.type === 'child-ready') {
      const reservation = this.reservation(event.identity);
      if (!reservation) return false;
      const parent = this.sessions.get(event.identity.parent.sessionId);
      if (!parent || !isSameGeneration(parent.identity, event.identity.parent)) return false;
      this.reservations.delete(event.identity.sessionId);
      parent.coworkers.set(event.identity.sessionId, {
        id: event.identity.sessionId,
        child: reservation.metadata,
        name: event.identity.instanceName,
        agentType: event.identity.typeKey,
        status: 'idle',
        modelId: event.proof.model.modelId,
        sessionFile: event.sessionFile,
        createdAt: Date.now(),
      });
      this.sessions.set(event.identity.sessionId, {
        identity: event.identity,
        started: true,
        ready: true,
        alive: true,
        status: 'idle',
        lastSeq: event.seq,
        model: event.proof.model,
        proof: event.proof,
        sessionFile: event.sessionFile,
        coworkers: new Map(),
      });
      const title = reservation.title;
      this.rememberChildRun(
        event.identity.parent.sessionId,
        event.identity.sessionId,
        event.identity.instanceName,
        event.identity.typeKey,
        event.sessionFile,
        title
      );
      return true;
    }
    if (event.type === 'child-rejected' || event.type === 'child-ended') {
      this.releaseChild(event.identity);
      const parent = this.sessions.get(event.identity.parent.sessionId);
      parent?.coworkers.delete(event.identity.sessionId);
      const child = this.sessions.get(event.identity.sessionId);
      if (child && isSameGeneration(child.identity, event.identity)) {
        child.ready = false;
        child.alive = false;
        child.status = 'failed';
        child.liveActivity = undefined;
      }
      return true;
    }
    if (!current) return false;
    if (event.type === 'status') {
      current.started = true;
      if (event.status === 'running') {
        if (current.status !== 'running' || !current.turnStartedAt) {
          current.turnStartedAt = this.now();
          current.liveActivity = createLiveActivityState();
        } else if (!current.liveActivity) {
          current.liveActivity = createLiveActivityState();
        }
        if (event.turnId) current.turnId = event.turnId;
      } else {
        current.turnId = undefined;
        current.turnStartedAt = undefined;
        current.liveActivity = undefined;
      }
      current.status = event.status;
      current.alive = event.status !== 'failed';
      return true;
    }
    if (event.type === 'turn-completed' || event.type === 'turn-failed') {
      current.liveActivity = undefined;
      return true;
    }
    if (event.type === 'message-upsert') {
      current.lastMessageIndex = Math.max(current.lastMessageIndex ?? -1, event.index);
      if (current.status === 'running') {
        if (!current.liveActivity) current.liveActivity = createLiveActivityState();
        const live = current.liveActivity;
        const now = this.now();
        if (event.message.role === 'assistant') {
          let addedToolCall = false;
          for (const part of event.message.content) {
            if (part.type !== 'toolCall' || !part.id) continue;
            const command = extractActivityCommand(part.arguments);
            const { created } = upsertLiveToolCall(live, part.id, part.name, command, now);
            if (created) {
              addedToolCall = true;
              pushLiveRecentEvent(live, now);
            }
          }
          if (event.message.content.length > 0) {
            const sig = assistantContentSignature(event.message);
            if (live.assistantSignatures.get(event.index) !== sig) {
              live.assistantSignatures.set(event.index, sig);
              live.hasAssistantOutput = true;
              bumpLiveActivityAt(live, now);
              if (!addedToolCall && now - live.lastStreamPulseAt >= LIVE_STREAM_PULSE_INTERVAL_MS) {
                pushLiveRecentEvent(live, now);
                live.lastStreamPulseAt = now;
              }
            }
          }
          if (addedToolCall) {
            live.hasAssistantOutput = true;
            bumpLiveActivityAt(live, now);
          }
        } else if (event.message.role === 'toolResult') {
          bumpLiveActivityAt(live, now);
          const id = event.message.toolCallId;
          const existing = id ? live.callsById.get(id) : undefined;
          if (existing && existing.endedAt === undefined) {
            existing.endedAt = now;
            existing.ok = event.message.isError !== true;
            existing.durationMs =
              typeof event.message.toolDurationMs === 'number'
                ? event.message.toolDurationMs
                : Math.max(0, now - existing.startedAt);
            pushLiveRecentEvent(live, now);
          }
        }
      }
      return true;
    }
    if (event.type === 'tool-output') {
      if (current.status === 'running') {
        if (!current.liveActivity) current.liveActivity = createLiveActivityState();
        const live = current.liveActivity;
        const now = this.now();
        const startedAt = typeof event.startedAt === 'number' ? event.startedAt : now;
        const { record } = upsertLiveToolCall(live, event.toolCallId, '', undefined, startedAt);
        if (typeof event.startedAt === 'number') {
          record.startedAt = event.startedAt;
          bumpLiveActivityAt(live, now);
        }
        if (event.ended === 'ok' || event.ended === 'error') {
          record.endedAt = now;
          record.ok = event.ended === 'ok';
          record.durationMs = Math.max(0, now - record.startedAt);
          bumpLiveActivityAt(live, now);
          pushLiveRecentEvent(live, now);
        } else if (event.output.length > 0) {
          bumpLiveActivityAt(live, now);
          if (now - live.lastStreamPulseAt >= LIVE_STREAM_PULSE_INTERVAL_MS) {
            pushLiveRecentEvent(live, now);
            live.lastStreamPulseAt = now;
          }
        }
      }
      return true;
    }
    if (event.type === 'session-rotated') {
      current.sessionFile = event.sessionFile;
      current.lastMessageIndex = undefined;
      current.liveActivity = undefined;
      return true;
    }
    if (event.type === 'session-meta') {
      current.started = true;
      current.alive = true;
      if (event.sessionFile) current.sessionFile = event.sessionFile;
      // 运行时读数按事件覆盖式缓存：worker 每次发都是完整快照，不逐字段合并
      const meta: IndexedSession['meta'] = {};
      if (event.contextWindow !== undefined) meta.contextWindow = event.contextWindow;
      if (event.occupancy) meta.occupancy = event.occupancy;
      if (event.usageTotals) meta.usageTotals = event.usageTotals;
      if (Object.keys(meta).length > 0) current.meta = meta;
      return true;
    }
    if (event.type === 'coworker-update') {
      if (event.coworker.status === 'dismissed') {
        current.coworkers.delete(event.coworker.id);
        // typed child 由 child-ended 收口;这里只清工具直雇的裸身份
        const indexed = this.sessions.get(event.coworker.id);
        if (indexed && !('parent' in indexed.identity)) this.sessions.delete(event.coworker.id);
      } else {
        current.coworkers.set(event.coworker.id, { ...event.coworker });
        // 工具直雇 coworker 没有 child-ready,靠这里入索引,否则用户 tab 的 prompt 会被 exactIdentity 拒掉
        if (event.coworkerIdentity) {
          this.sessions.set(event.coworker.id, {
            identity: event.coworkerIdentity,
            started: true,
            ready: true,
            alive: true,
            status: 'idle',
            lastSeq: -1,
            ...(event.coworker.sessionFile ? { sessionFile: event.coworker.sessionFile } : {}),
            coworkers: new Map(),
          });
        }
        if (event.coworker.sessionFile) {
          this.rememberChildRun(
            identity.sessionId,
            event.coworker.id,
            event.coworker.name,
            event.coworker.agentType,
            event.coworker.sessionFile
          );
        }
      }
      return true;
    }
    return true;
  }

  listAgentTypes(): TeamAgentType[] {
    const state = settingsState(this.options.readSettings());
    const disabledBuiltinAgentTypes = Array.isArray(state.disabledBuiltinAgentTypes)
      ? state.disabledBuiltinAgentTypes.filter((name): name is string => typeof name === 'string')
      : [];
    const customAgentTypes = withPluginAgentTypes(
      Array.isArray(state.agentTypes) ? state.agentTypes.filter(isAgentTypeEntry) : []
    );
    const snapshot = buildAgentTypeRegistrySnapshot({
      revision: 0,
      disabledBuiltinAgentTypes,
      customAgentTypes,
    });
    return snapshot.candidates.map((candidate) => {
      const tools = candidate.typeKey.startsWith('builtin:')
        ? (BUILTIN_AGENT_TYPES.find((entry) => `builtin:${entry.name}` === candidate.typeKey)
            ?.tools ?? 'all')
        : (customAgentTypes.find((entry) => `custom:${entry.id}` === candidate.typeKey)?.tools ??
          'all');
      return {
        typeKey: candidate.typeKey,
        name: candidate.displayName,
        description: candidate.description,
        tools,
      };
    });
  }

  listCoworkers(
    conversationId: string | undefined
  ): { ok: true; data: TeamOperationSuccess['data']['coworker'][] } | TeamTargetUnavailable {
    const target = this.resolveTeamTarget(conversationId);
    if (!target.ok) return target;
    return {
      ok: true,
      data: Array.from(target.coworkers.values(), coworkerView),
    };
  }

  resolveTeamTarget(conversationId: string | undefined):
    | {
        ok: true;
        conversationId: string;
        identity: SessionIdentity;
        coworkers: ReadonlyMap<string, CoworkerInfo>;
      }
    | TeamTargetUnavailable {
    if (!conversationId) {
      return this.unavailable(
        'No origin conversation is bound to this child.',
        'Open or resume a coding conversation first.'
      );
    }
    const session = this.sessions.get(conversationId);
    if (!session?.ready || !session.alive || session.status === 'failed') {
      return this.unavailable(
        'The origin conversation is not ready.',
        'Open or resume the coding conversation, then retry.'
      );
    }
    return {
      ok: true,
      conversationId,
      identity: session.identity,
      coworkers: session.coworkers,
    };
  }

  /** 按 exact 父身份查 worker 直雇 coworker（只在 parent.coworkers 映射、不在 sessions 索引） */
  coworkerOf(parent: SessionIdentity, coworkerId: string): CoworkerInfo | undefined {
    const session = this.sessions.get(parent.sessionId);
    if (!session || !isSameGeneration(session.identity, parent)) return undefined;
    return session.coworkers.get(coworkerId);
  }

  persistedConversation(conversationId: string): Record<string, unknown> | null {
    const state = conversationState(this.options.readSettings());
    return record(record(state.conversations)?.[conversationId]);
  }

  private createIndexed(identity: SessionIdentity): IndexedSession {
    const created: IndexedSession = {
      identity,
      started: false,
      ready: false,
      alive: true,
      status: 'idle',
      lastSeq: -1,
      coworkers: new Map(),
    };
    this.sessions.set(identity.sessionId, created);
    return created;
  }

  private parentReservations(parent: SessionIdentity): ChildReservation[] {
    return Array.from(this.reservations.values()).filter((reservation) =>
      isSameGeneration(parent, reservation.child.parent)
    );
  }

  private releaseParentReservations(parentSessionId: string): void {
    for (const [childId, reservation] of this.reservations) {
      if (reservation.child.parent.sessionId === parentSessionId) this.reservations.delete(childId);
    }
  }

  /** resume 专用撞名检查：排除被恢复 child 自身的内存/持久化条目 */
  private nameTakenByOther(parentSessionId: string, name: string, selfSessionId: string): boolean {
    const parent = this.sessions.get(parentSessionId);
    for (const coworker of parent?.coworkers.values() ?? []) {
      if (coworker.name === name && coworker.id !== selfSessionId) return true;
    }
    for (const reservation of this.reservations.values()) {
      if (
        reservation.child.parent.sessionId === parentSessionId &&
        reservation.child.instanceName === name &&
        reservation.child.sessionId !== selfSessionId
      ) {
        return true;
      }
    }
    const conversations = record(conversationState(this.options.readSettings()).conversations);
    if (conversations) {
      for (const [conversationId, value] of Object.entries(conversations)) {
        if (conversationId === selfSessionId) continue;
        const conversation = record(value);
        if (conversation?.parentId !== parentSessionId) continue;
        const persistedName = conversation.agentInstanceName ?? conversation.coworkerName;
        if (persistedName === name) return true;
      }
    }
    return false;
  }

  private usedNames(parentSessionId: string): Set<string> {
    const names = new Set<string>();
    const parent = this.sessions.get(parentSessionId);
    for (const coworker of parent?.coworkers.values() ?? []) names.add(coworker.name);
    for (const reservation of this.reservations.values()) {
      if (reservation.child.parent.sessionId === parentSessionId) {
        names.add(reservation.child.instanceName);
      }
    }
    const conversations = record(conversationState(this.options.readSettings()).conversations);
    if (conversations) {
      for (const value of Object.values(conversations)) {
        const conversation = record(value);
        if (conversation?.parentId !== parentSessionId) continue;
        const name = conversation.agentInstanceName ?? conversation.coworkerName;
        if (typeof name === 'string') names.add(name);
      }
    }
    return names;
  }

  private instanceName(displayName: string, instanceId: string): string {
    const base = displayName.trim() || 'Agent';
    return `${base}-${instanceId.slice(0, 8)}`;
  }

  private unavailable(error: string, suggestedAction: string): TeamTargetUnavailable {
    return { ok: false, code: 'unavailable', error, suggestedAction };
  }
}
