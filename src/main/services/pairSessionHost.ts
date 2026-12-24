import type { ConversationsPatch } from '@shared/conversationsPatch';
import {
  applyHeadlessGoalSignal,
  emptyHeadlessRuntime,
  flushHeadlessQueue,
  type HeadlessDelivery,
  type HeadlessQueuedMessage,
  type HeadlessSessionRuntime,
  onHeadlessIdle,
} from '@shared/pair/headlessQueue';
import { splitPlanPrefix } from '@shared/planMode';
import {
  hasLiveGenerationWork,
  nextStallWatchAction,
  shouldAbortStalledGeneration,
} from '@shared/stallTimeout';
import { cleanTitleSummarySource, extractRepresentativeTitle } from '@shared/titleSource';
import {
  type AgentActionResult,
  type AgentSpawnRequest,
  type AttachedImage,
  DUPLICATE_QUEUED_DELIVERY,
  type RendererAgentEvent,
  type TitleSummaryInput,
} from '@shared/types/agent';
import { splitUnattendedPrefix } from '@shared/unattendedNote';
import {
  patchConversationsState,
  readPersistedConversation,
  readPersistedConversations,
} from '../ipc/settings';
import { onConversationsMerged } from './remoteRenderer/conversationSync';

export interface PairSessionHostAgent {
  isAlive(sessionId: string): boolean;
  requestSnapshot(sessionId: string): void;
  spawn(request: AgentSpawnRequest): Promise<{ ok: boolean; error?: string }>;
  /** queuedId：出自排队消息时带上，Main 拒收已投过的同一条（DUPLICATE_QUEUED_DELIVERY） */
  prompt(
    sessionId: string,
    text: string,
    images?: AttachedImage[],
    queuedId?: string
  ): AgentActionResult | undefined;
  steer(
    sessionId: string,
    text: string,
    images?: AttachedImage[],
    queuedId?: string
  ): AgentActionResult | undefined;
  /** worker 事件流汇总出的主会话自身实时状态；状态不明的会话据此判断能不能投递 */
  liveStatus(sessionId: string): 'idle' | 'running';
  abort(sessionId: string): void;
  setModel(sessionId: string, providerId: string, modelId: string): void;
  setReasoning(sessionId: string, enabled: boolean, level?: string): void;
  setThinking(sessionId: string, level: string): void;
  compact(sessionId: string, instructions?: string): void;
  rewind(sessionId: string, userIndexFromEnd: number, restoreFiles?: boolean): void;
  retry(sessionId: string): void;
  stopTask(sessionId: string, taskId: string): void;
  stopSubagent(sessionId: string, agentId: string): void;
  createAuthority(sessionId: string, projectId: string): void;
  worktreePath(sessionId: string): string | undefined;
  worktreeMissing(sessionId: string): boolean;
  projectPath(projectId: string): string | undefined;
  loadLocalSkills(): boolean;
  summarizeTitle(
    sessionId: string,
    input: TitleSummaryInput,
    sessionModel?: { providerId: string; modelId: string }
  ): Promise<AgentActionResult>;
  /** 生成卡顿超时；<=0 关闭 */
  stallTimeoutMs(): number;
}

/** 无渲染器时接管 leader 的卡顿看门狗：心跳取最近事件与前台命令截止时间的较大者 */
interface StallBeat {
  at: number;
  deadline?: number;
  attempts: number;
  pendingRetry: boolean;
}

let agent: PairSessionHostAgent | null = null;
let headless = false;
const runtimes = new Map<string, HeadlessSessionRuntime>();
const beats = new Map<string, StallBeat>();
const waitingIds = new Map<string, { approvals: Set<string>; asks: Set<string> }>();
const titleBaselines = new Map<string, string>();
let stallTimer: ReturnType<typeof setInterval> | null = null;
let stopMergedSync: (() => void) | null = null;

export function configurePairSessionHost(next: PairSessionHostAgent): void {
  agent = next;
}

export function setPairHeadless(active: boolean): void {
  headless = active;
  if (stallTimer) clearInterval(stallTimer);
  stallTimer = null;
  stopMergedSync?.();
  stopMergedSync = null;
  beats.clear();
  waitingIds.clear();
  titleBaselines.clear();
  if (!active) {
    runtimes.clear();
    return;
  }
  seedRuntimes();
  stopMergedSync = onConversationsMerged(handleHeadlessConversationsMerged);
  stallTimer = setInterval(stallTick, 1000);
  stallTimer.unref?.();
}

export function isPairHeadless(): boolean {
  return headless;
}

export function headlessIdleBlocks(): {
  queuedCount: number;
  pendingAskCount: number;
  pendingApprovalCount: number;
} {
  let queuedCount = 0;
  let pendingAskCount = 0;
  let pendingApprovalCount = 0;
  for (const runtime of runtimes.values()) {
    queuedCount += runtime.queued.length;
    pendingAskCount += runtime.pendingAsks;
    pendingApprovalCount += runtime.pendingApprovals;
  }
  return { queuedCount, pendingAskCount, pendingApprovalCount };
}

function parsePersistedQueued(value: unknown): HeadlessQueuedMessage[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is HeadlessQueuedMessage =>
    Boolean(item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string')
  );
}

function parsePersistedGoal(value: unknown): HeadlessSessionRuntime['goal'] {
  return value && typeof value === 'object' ? (value as HeadlessSessionRuntime['goal']) : undefined;
}

function sameQueued(
  a: readonly HeadlessQueuedMessage[],
  b: readonly HeadlessQueuedMessage[]
): boolean {
  return (
    a.length === b.length &&
    a.every(
      (item, index) =>
        item.id === b[index]?.id &&
        item.text === b[index]?.text &&
        (item.images?.length ?? 0) === (b[index]?.images?.length ?? 0) &&
        (item.held === true) === (b[index]?.held === true)
    )
  );
}

function unseenRuntime(
  sessionId: string,
  persisted: Record<string, unknown> | null
): HeadlessSessionRuntime {
  const alive = agent?.isAlive(sessionId) === true;
  return {
    ...emptyHeadlessRuntime(),
    started: alive,
    status: alive && agent ? agent.liveStatus(sessionId) : 'idle',
    goal: parsePersistedGoal(persisted?.goal),
  };
}

function runtimeOf(sessionId: string): HeadlessSessionRuntime {
  const current = runtimes.get(sessionId);
  if (current) return current;
  const persisted = isMainDriven(sessionId) ? null : readPersistedConversation(sessionId);
  const seeded: HeadlessSessionRuntime = {
    ...unseenRuntime(sessionId, persisted),
    queued: parsePersistedQueued(persisted?.queuedMessages),
  };
  runtimes.set(sessionId, seeded);
  return seeded;
}

function handleHeadlessConversationsMerged(patch: ConversationsPatch): void {
  if (!headless) return;
  for (const [sessionId, row] of Object.entries(patch.upserts)) {
    if (isMainDriven(sessionId)) continue;
    if (!('queuedMessages' in row.set) && !row.unset.includes('queuedMessages')) continue;
    const persisted = readPersistedConversation(sessionId);
    const nextQueued = parsePersistedQueued(persisted?.queuedMessages);
    const previous = runtimes.get(sessionId);
    if (previous && sameQueued(previous.queued, nextQueued)) continue;
    const known = new Set((previous?.queued ?? []).map((item) => item.id));
    const base = previous ?? unseenRuntime(sessionId, persisted);
    const updated: HeadlessSessionRuntime = { ...base, queued: nextQueued };
    const arrived = nextQueued.some((item) => !known.has(item.id));
    const released = (previous?.queued ?? []).some(
      (item) =>
        item.held === true && nextQueued.some((next) => next.id === item.id && next.held !== true)
    );
    if (arrived || released) {
      const flushed = flushHeadlessQueue(updated);
      setRuntime(sessionId, flushed.runtime);
      if (flushed.deliver) {
        persistRuntime(sessionId, flushed.runtime);
        deliver(sessionId, flushed.deliver);
      }
      continue;
    }
    setRuntime(sessionId, updated);
  }
}

function setRuntime(sessionId: string, runtime: HeadlessSessionRuntime): void {
  runtimes.set(sessionId, runtime);
}

function persistRuntime(sessionId: string, runtime: HeadlessSessionRuntime): void {
  patchConversationsState((state) => {
    const current = state.conversations[sessionId];
    if (!current) return;
    state.conversations[sessionId] = {
      ...current,
      queuedMessages: runtime.queued,
      ...(runtime.goal ? { goal: runtime.goal } : { goal: undefined }),
    };
  });
}

function deliver(sessionId: string, delivery: HeadlessDelivery): void {
  const { text, images, queuedId } = delivery;
  const result =
    delivery.kind === 'steer'
      ? agent?.steer(sessionId, text, images, queuedId)
      : agent?.prompt(sessionId, text, images, queuedId);
  if (delivery.kind !== 'prompt' || result?.error !== DUPLICATE_QUEUED_DELIVERY) return;
  const runtime = runtimeOf(sessionId);
  const flushed = flushHeadlessQueue({
    ...runtime,
    status: agent?.liveStatus(sessionId) ?? 'idle',
  });
  setRuntime(sessionId, flushed.runtime);
  persistRuntime(sessionId, flushed.runtime);
  if (flushed.deliver) deliver(sessionId, flushed.deliver);
}

/** Main 的派出驱动者拥有这些会话的排队与目标：headless 宿主让出，否则轮次收束会各发一遍 */
function isMainDriven(sessionId: string): boolean {
  return readPersistedConversation(sessionId)?.driver === 'main';
}

function seedRuntimes(): void {
  runtimes.clear();
  for (const [id, persisted] of Object.entries(readPersistedConversations())) {
    if (persisted?.driver === 'main') continue;
    const alive = agent?.isAlive(id) === true;
    const queued = parsePersistedQueued(persisted?.queuedMessages);
    const goal = parsePersistedGoal(persisted?.goal);
    if (!alive && queued.length === 0 && !goal) continue;
    runtimes.set(id, {
      status: alive && agent ? agent.liveStatus(id) : 'idle',
      started: alive,
      queued,
      goal,
      pendingApprovals: 0,
      pendingAsks: 0,
      compaction: false,
      abortRequested: false,
    });
  }
}

export function handlePairHeadlessAgentEvent(event: RendererAgentEvent): void {
  if (!headless) return;
  if (event.type === 'title-generated' || event.type === 'title-failed') {
    settleTitle(event.conversationId, event.type === 'title-generated' ? event.title : '');
    return;
  }
  const sessionId =
    'identity' in event && event.identity && 'sessionId' in event.identity
      ? event.identity.sessionId
      : 'sessionId' in event
        ? event.sessionId
        : undefined;
  if (typeof sessionId !== 'string' || !sessionId) return;
  if (isMainDriven(sessionId)) return;
  const runtime = runtimeOf(sessionId);
  touchBeat(sessionId, event, runtime.status);
  if (event.type === 'message-upsert' && event.message.role === 'user') {
    titleFromFirstMessage(sessionId, event.message.content);
  }
  if (event.type === 'approval-request' || event.type === 'approval-resolved') {
    const resolved = event.type === 'approval-resolved';
    const requestId = resolved ? event.requestId : event.request?.requestId;
    const pendingApprovals = nextPendingCount(
      waitingOf(sessionId).approvals,
      runtime.pendingApprovals,
      requestId,
      resolved
    );
    setRuntime(sessionId, { ...runtime, pendingApprovals });
    return;
  }
  if (event.type === 'ask-request' || event.type === 'ask-resolved') {
    const resolved = event.type === 'ask-resolved';
    const requestId = resolved ? event.requestId : event.ask?.requestId;
    const pendingAsks = nextPendingCount(
      waitingOf(sessionId).asks,
      runtime.pendingAsks,
      requestId,
      resolved
    );
    setRuntime(sessionId, { ...runtime, pendingAsks });
    return;
  }
  if (event.type === 'goal-signal') {
    const next = applyHeadlessGoalSignal(runtime, event.kind, event.note);
    setRuntime(sessionId, next);
    persistRuntime(sessionId, next);
    return;
  }
  if (event.type === 'status') {
    const status = event.status;
    if (status === 'running' || status === 'idle' || status === 'failed') {
      setRuntime(sessionId, { ...runtime, started: true, status });
    }
    return;
  }
  if (event.type === 'turn-failed' || event.type === 'turn-completed') waitingIds.delete(sessionId);
  if (event.type === 'turn-failed') {
    const failed: HeadlessSessionRuntime = {
      ...runtime,
      started: true,
      status: 'failed',
      pendingApprovals: 0,
      pendingAsks: 0,
      ...(runtime.goal?.status === 'active'
        ? { goal: { ...runtime.goal, status: 'paused' as const, note: event.error } }
        : {}),
    };
    const idle = onHeadlessIdle(failed);
    finishTurn(sessionId, idle.deliver ? idle : { runtime: { ...idle.runtime, status: 'failed' } });
    return;
  }
  if (event.type === 'turn-completed') {
    if (event.aborted || runtime.abortRequested) {
      finishTurn(sessionId, {
        runtime: {
          ...runtime,
          started: true,
          status: 'idle',
          abortRequested: false,
          pendingApprovals: 0,
          pendingAsks: 0,
        },
      });
      return;
    }
    finishTurn(
      sessionId,
      onHeadlessIdle(
        { ...runtime, started: true, pendingApprovals: 0, pendingAsks: 0 },
        { awaitingReminder: event.awaitingReminder === true }
      )
    );
  }
}

function waitingOf(sessionId: string): { approvals: Set<string>; asks: Set<string> } {
  let entry = waitingIds.get(sessionId);
  if (!entry) {
    entry = { approvals: new Set(), asks: new Set() };
    waitingIds.set(sessionId, entry);
  }
  return entry;
}

function nextPendingCount(
  ids: Set<string>,
  count: number,
  requestId: string | undefined,
  resolved: boolean
): number {
  let anonymous = Math.max(0, count - ids.size);
  if (!resolved) {
    if (requestId) ids.add(requestId);
    else anonymous++;
  } else if (!requestId || !ids.delete(requestId)) {
    anonymous = Math.max(0, anonymous - 1);
  }
  return ids.size + anonymous;
}

function finishTurn(
  sessionId: string,
  settled: { runtime: HeadlessSessionRuntime; deliver?: HeadlessDelivery }
): void {
  setRuntime(sessionId, settled.runtime);
  persistRuntime(sessionId, settled.runtime);
  if (settled.deliver) deliver(sessionId, settled.deliver);
}

function touchBeat(sessionId: string, event: RendererAgentEvent, status: string): void {
  const beat = beats.get(sessionId) ?? { at: 0, attempts: 0, pendingRetry: false };
  beat.at = Date.now();
  if (event.type === 'tool-output' && typeof event.deadlineAt === 'number') {
    beat.deadline = Math.max(beat.deadline ?? 0, event.deadlineAt);
  }
  if (event.type === 'turn-completed' || event.type === 'turn-failed') beat.deadline = undefined;
  if (status === 'running' && event.type !== 'status' && !beat.pendingRetry) beat.attempts = 0;
  beats.set(sessionId, beat);
}

function heartbeatAt(sessionId: string): number | undefined {
  const own = beats.get(sessionId);
  let at = own ? Math.max(own.at, own.deadline ?? 0) : undefined;
  const coworkerIds = readPersistedConversation(sessionId)?.coworkerIds;
  if (!Array.isArray(coworkerIds)) return at;
  for (const id of coworkerIds) {
    if (typeof id !== 'string' || runtimes.get(id)?.status !== 'running') continue;
    const child = beats.get(id);
    const childAt = child ? Math.max(child.at, child.deadline ?? 0) : undefined;
    if (childAt !== undefined && (at === undefined || childAt > at)) at = childAt;
  }
  return at;
}

function stallTick(): void {
  const timeoutMs = agent?.stallTimeoutMs() ?? 0;
  if (!agent || timeoutMs <= 0) return;
  const now = Date.now();
  for (const [sessionId, runtime] of runtimes) {
    const beat = beats.get(sessionId) ?? { at: now, attempts: 0, pendingRetry: false };
    beats.set(sessionId, beat);
    if (beat.pendingRetry && runtime.status === 'running') continue;
    const action = nextStallWatchAction({
      shouldAbort: shouldAbortStalledGeneration({
        status: runtime.status,
        lastOutputAt: heartbeatAt(sessionId),
        now,
        timeoutMs,
        hasLiveWork: hasLiveGenerationWork({
          pendingApprovals: runtime.pendingApprovals,
          pendingAsks: runtime.pendingAsks,
        }),
      }),
      status: runtime.status,
      pendingRetry: beat.pendingRetry,
      attempts: beat.attempts,
    });
    if (action === 'abort') {
      beat.pendingRetry = true;
      agent.abort(sessionId);
    } else if (action === 'retry') {
      beat.pendingRetry = false;
      beat.attempts += 1;
      agent.retry(sessionId);
    } else if (action === 'give-up') {
      beat.pendingRetry = false;
      beat.attempts = 0;
      console.warn(`[pair] ${sessionId}: stopped after repeated stalls`);
    }
  }
}

export function resetStallBeatsForSystemResume(now: number = Date.now()): void {
  for (const [sessionId, runtime] of runtimes) {
    if (runtime.status !== 'running') continue;
    const beat = beats.get(sessionId);
    if (!beat) continue;
    beat.at = now;
    beat.deadline = undefined;
    beats.set(sessionId, beat);
  }
}

function writeTitle(sessionId: string, title: string): void {
  patchConversationsState((state) => {
    const current = state.conversations[sessionId];
    if (current) state.conversations[sessionId] = { ...current, title };
  });
}

function titleFromFirstMessage(sessionId: string, content: ReadonlyArray<unknown>): void {
  const row = readPersistedConversation(sessionId);
  if (!row || row.titleLocked === true || (typeof row.title === 'string' && row.title.trim())) {
    return;
  }
  const raw = splitPlanPrefix(
    splitUnattendedPrefix(
      content
        .flatMap((part) =>
          part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
            ? [String((part as { text?: unknown }).text ?? '')]
            : []
        )
        .join(' ')
        .trim()
    ).rest
  ).rest;
  if (!raw) return;
  const title = extractRepresentativeTitle(raw);
  writeTitle(sessionId, title);
  const source = cleanTitleSummarySource(raw);
  if (!agent || !source.trim()) return;
  titleBaselines.set(sessionId, title);
  const model =
    typeof row.lastProviderId === 'string' && typeof row.lastModelId === 'string'
      ? { providerId: row.lastProviderId, modelId: row.lastModelId }
      : undefined;
  void agent
    .summarizeTitle(sessionId, { kind: 'initial', text: source }, model)
    .then((result) => {
      if (!result.ok) titleBaselines.delete(sessionId);
    })
    .catch(() => titleBaselines.delete(sessionId));
}

function settleTitle(sessionId: string, generated: string): void {
  const baseline = titleBaselines.get(sessionId);
  if (baseline === undefined) return;
  titleBaselines.delete(sessionId);
  const title = generated.trim().slice(0, 80);
  const row = readPersistedConversation(sessionId);
  if (!title || !row || row.titleLocked === true || row.title !== baseline) return;
  if (title !== baseline) writeTitle(sessionId, title);
}
