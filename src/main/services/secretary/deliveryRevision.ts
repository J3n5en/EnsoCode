import { createHash } from 'node:crypto';

export type DeliveryConflictReason = 'payload_mismatch' | 'stale_revision' | 'in_flight_conflict';

export interface DeliveryRevisionKey {
  taskId: string;
  deliveryRevision: number;
}

export interface DeliveryTurnRecord<TResult = unknown> {
  taskId: string;
  deliveryRevision: number;
  fingerprint: string;
  turnId: string;
  conversationId?: string;
  result: TResult;
  recordedAt: number;
}

export interface DeliveryRevisionConflict {
  code: 'delivery_revision_conflict';
  reason: DeliveryConflictReason;
  taskId: string;
  deliveryRevision: number;
  latestRevision: number;
  existingTurnId?: string;
  existingConversationId?: string;
  message: string;
}

export type DeliveryRevisionCheckResult<TResult = unknown> =
  | { status: 'proceed' }
  | { status: 'in_flight' }
  | { status: 'replayed'; record: DeliveryTurnRecord<TResult> }
  | { status: 'conflict'; conflict: DeliveryRevisionConflict };

export interface DeliveryExecutionResult<TResult = unknown> {
  /** 仅成功投递才提交并消费该 revision；失败时为 false，允许后续重试 */
  commit: boolean;
  turnId?: string;
  conversationId?: string;
  result: TResult;
}

export type DeliveryRevisionExecuteOutcome<TResult = unknown> =
  | { status: 'executed'; record: DeliveryTurnRecord<TResult> }
  | { status: 'replayed'; record: DeliveryTurnRecord<TResult> }
  | { status: 'uncommitted'; result: TResult }
  | { status: 'conflict'; conflict: DeliveryRevisionConflict };

export interface DeliveryRevisionCheckInput {
  taskId: string;
  deliveryRevision: number;
  payload?: unknown;
  fingerprint?: string;
}

export interface DeliveryRevisionFenceOptions {
  now?: () => number;
  maxTasks?: number;
  maxRevisionsPerTask?: number;
}

export type ParseDeliveryRevisionKeyResult =
  | { ok: true; key: DeliveryRevisionKey | null }
  | { ok: false; error: string };

interface TaskDeliveryState<TResult> {
  latestRevision: number;
  updatedAt: number;
  revisions: Map<number, DeliveryTurnRecord<TResult>>;
}

type InFlightOutcome<TResult> =
  | { committed: true; record: DeliveryTurnRecord<TResult> }
  | { committed: false; result: TResult };

interface InFlightEntry<TResult> {
  fingerprint: string;
  promise: Promise<InFlightOutcome<TResult>>;
}

const DEFAULT_MAX_TASKS = 500;
const DEFAULT_MAX_REVISIONS_PER_TASK = 64;

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry === undefined) continue;
    sorted[key] = canonicalize(entry);
  }
  return sorted;
}

/** 计算派发/追问指令的稳定内容指纹（忽略对象键顺序与 undefined 字段） */
export function computeDeliveryFingerprint(payload: unknown): string {
  const serialized = JSON.stringify(canonicalize(payload)) ?? 'undefined';
  return createHash('sha256').update(serialized).digest('hex');
}

/**
 * 校验并提取可选的 `taskId` + `deliveryRevision` 幂等键。
 * 未传 `deliveryRevision` 时返回 `{ ok: true, key: null }`，保持无栅栏调用向后兼容。
 */
export function parseDeliveryRevisionKey(
  params: Record<string, unknown>,
  options?: { fallbackTaskId?: string; maxTaskIdLength?: number }
): ParseDeliveryRevisionKeyResult {
  const rawRevision = params.deliveryRevision;
  const rawTaskId = params.taskId;
  const maxLen = options?.maxTaskIdLength ?? 200;

  if (rawTaskId !== undefined) {
    if (typeof rawTaskId !== 'string') {
      return {
        ok: false,
        error: `invalid arguments: "taskId" must be a string, got ${typeof rawTaskId}`,
      };
    }
    const trimmed = rawTaskId.trim();
    if (!trimmed) {
      return { ok: false, error: 'invalid arguments: "taskId" must not be empty' };
    }
    if (trimmed.length > maxLen) {
      return {
        ok: false,
        error: `invalid arguments: "taskId" is ${trimmed.length} characters, max ${maxLen}`,
      };
    }
  }

  if (rawRevision === undefined) {
    return { ok: true, key: null };
  }

  if (typeof rawRevision !== 'number' || !Number.isSafeInteger(rawRevision) || rawRevision < 0) {
    return {
      ok: false,
      error: 'invalid arguments: "deliveryRevision" must be a non-negative integer',
    };
  }

  const taskId =
    typeof rawTaskId === 'string' && rawTaskId.trim()
      ? rawTaskId.trim()
      : options?.fallbackTaskId?.trim();
  if (!taskId) {
    return {
      ok: false,
      error: 'invalid arguments: "taskId" is required when "deliveryRevision" is provided',
    };
  }

  return {
    ok: true,
    key: { taskId, deliveryRevision: rawRevision },
  };
}

/** 将结构化 conflict 格式化为清晰的错误信息（审计与工具返回共用） */
export function formatDeliveryConflict(conflict: DeliveryRevisionConflict): string {
  const turnPart = conflict.existingTurnId ? `, existingTurnId=${conflict.existingTurnId}` : '';
  return (
    `conflict (${conflict.code}:${conflict.reason}): ${conflict.message} ` +
    `[taskId=${conflict.taskId}, deliveryRevision=${conflict.deliveryRevision}, latestRevision=${conflict.latestRevision}${turnPart}]`
  );
}

function inFlightKey(taskId: string, deliveryRevision: number): string {
  return `${taskId}\0${deliveryRevision}`;
}

/**
 * 秘书跨会话派发与追问的 `delivery revision` 幂等栅栏：
 * - 相同 `(taskId, deliveryRevision)` + 相同指令重放：幂等返回既有 turn，不重复执行
 * - 相同 `(taskId, deliveryRevision)` + 不同指令：返回结构化 `payload_mismatch` conflict
 * - 小于该任务已消费最新 revision 的未知旧 revision：返回结构化 `stale_revision` conflict
 * - 并发在途相同 revision：相同指令合并等待结果，不同指令直接返回 `in_flight_conflict`
 */
export class DeliveryRevisionFence<TResult = unknown> {
  private readonly now: () => number;
  private readonly maxTasks: number;
  private readonly maxRevisionsPerTask: number;
  private readonly tasks = new Map<string, TaskDeliveryState<TResult>>();
  private readonly inFlight = new Map<string, InFlightEntry<TResult>>();

  constructor(options: DeliveryRevisionFenceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxTasks = Math.max(1, options.maxTasks ?? DEFAULT_MAX_TASKS);
    this.maxRevisionsPerTask = Math.max(
      1,
      options.maxRevisionsPerTask ?? DEFAULT_MAX_REVISIONS_PER_TASK
    );
  }

  check(input: DeliveryRevisionCheckInput): DeliveryRevisionCheckResult<TResult> {
    const fingerprint = input.fingerprint ?? computeDeliveryFingerprint(input.payload);
    const task = this.tasks.get(input.taskId);
    const existing = task?.revisions.get(input.deliveryRevision);
    if (existing) {
      if (existing.fingerprint === fingerprint) {
        return { status: 'replayed', record: existing };
      }
      return {
        status: 'conflict',
        conflict: {
          code: 'delivery_revision_conflict',
          reason: 'payload_mismatch',
          taskId: input.taskId,
          deliveryRevision: input.deliveryRevision,
          latestRevision: task?.latestRevision ?? input.deliveryRevision,
          existingTurnId: existing.turnId,
          ...(existing.conversationId ? { existingConversationId: existing.conversationId } : {}),
          message: `delivery revision ${input.deliveryRevision} for task "${input.taskId}" was already consumed by turn "${existing.turnId}" with different instructions`,
        },
      };
    }

    const active = this.inFlight.get(inFlightKey(input.taskId, input.deliveryRevision));
    if (active) {
      if (active.fingerprint === fingerprint) {
        return { status: 'in_flight' };
      }
      return {
        status: 'conflict',
        conflict: {
          code: 'delivery_revision_conflict',
          reason: 'in_flight_conflict',
          taskId: input.taskId,
          deliveryRevision: input.deliveryRevision,
          latestRevision: task?.latestRevision ?? input.deliveryRevision,
          message: `delivery revision ${input.deliveryRevision} for task "${input.taskId}" is already in flight with different instructions`,
        },
      };
    }

    if (task && input.deliveryRevision < task.latestRevision) {
      return {
        status: 'conflict',
        conflict: {
          code: 'delivery_revision_conflict',
          reason: 'stale_revision',
          taskId: input.taskId,
          deliveryRevision: input.deliveryRevision,
          latestRevision: task.latestRevision,
          message: `delivery revision ${input.deliveryRevision} for task "${input.taskId}" is older than latest consumed revision ${task.latestRevision}`,
        },
      };
    }

    return { status: 'proceed' };
  }

  record(
    entry: Omit<DeliveryTurnRecord<TResult>, 'recordedAt'> & { recordedAt?: number }
  ): DeliveryTurnRecord<TResult> {
    const recordedAt = entry.recordedAt ?? this.now();
    const record: DeliveryTurnRecord<TResult> = {
      taskId: entry.taskId,
      deliveryRevision: entry.deliveryRevision,
      fingerprint: entry.fingerprint,
      turnId: entry.turnId,
      ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
      result: entry.result,
      recordedAt,
    };
    let task = this.tasks.get(entry.taskId);
    if (!task) {
      task = {
        latestRevision: entry.deliveryRevision,
        updatedAt: recordedAt,
        revisions: new Map(),
      };
      this.tasks.set(entry.taskId, task);
    } else {
      // 刷新 LRU 顺序
      this.tasks.delete(entry.taskId);
      this.tasks.set(entry.taskId, task);
      task.updatedAt = recordedAt;
      if (entry.deliveryRevision > task.latestRevision) {
        task.latestRevision = entry.deliveryRevision;
      }
    }
    task.revisions.set(entry.deliveryRevision, record);
    this.evictTaskRevisions(task);
    this.evictOldTasks();
    return record;
  }

  async execute<T extends TResult = TResult>(
    input: DeliveryRevisionCheckInput,
    run: () => Promise<DeliveryExecutionResult<T>> | DeliveryExecutionResult<T>
  ): Promise<DeliveryRevisionExecuteOutcome<T>> {
    const fingerprint = input.fingerprint ?? computeDeliveryFingerprint(input.payload);
    const checked = this.check({ ...input, fingerprint });
    if (checked.status === 'replayed') {
      return { status: 'replayed', record: checked.record as DeliveryTurnRecord<T> };
    }
    if (checked.status === 'conflict') {
      return { status: 'conflict', conflict: checked.conflict };
    }

    const key = inFlightKey(input.taskId, input.deliveryRevision);
    if (checked.status === 'in_flight') {
      const active = this.inFlight.get(key);
      if (active) {
        const outcome = await active.promise;
        if (outcome.committed) {
          return { status: 'replayed', record: outcome.record as DeliveryTurnRecord<T> };
        }
        return { status: 'uncommitted', result: outcome.result as T };
      }
    }

    const execution = (async (): Promise<InFlightOutcome<T>> => {
      const outcome = await run();
      if (!outcome.commit) {
        return { committed: false, result: outcome.result };
      }
      const turnId = outcome.turnId ?? `${input.taskId}:rev-${input.deliveryRevision}`;
      const saved = this.record({
        taskId: input.taskId,
        deliveryRevision: input.deliveryRevision,
        fingerprint,
        turnId,
        ...(outcome.conversationId ? { conversationId: outcome.conversationId } : {}),
        result: outcome.result,
      });
      return { committed: true, record: saved as DeliveryTurnRecord<T> };
    })();

    this.inFlight.set(key, {
      fingerprint,
      promise: execution as Promise<InFlightOutcome<TResult>>,
    });

    try {
      const settled = await execution;
      if (settled.committed) {
        return { status: 'executed', record: settled.record };
      }
      return { status: 'uncommitted', result: settled.result };
    } finally {
      this.inFlight.delete(key);
    }
  }

  latestRevisionOf(taskId: string): number | undefined {
    return this.tasks.get(taskId)?.latestRevision;
  }

  getRecord(taskId: string, deliveryRevision: number): DeliveryTurnRecord<TResult> | undefined {
    return this.tasks.get(taskId)?.revisions.get(deliveryRevision);
  }

  clear(): void {
    this.tasks.clear();
    this.inFlight.clear();
  }

  private evictTaskRevisions(task: TaskDeliveryState<TResult>): void {
    while (task.revisions.size > this.maxRevisionsPerTask) {
      const oldest = task.revisions.keys().next().value;
      if (oldest === undefined) break;
      task.revisions.delete(oldest);
    }
  }

  private evictOldTasks(): void {
    while (this.tasks.size > this.maxTasks) {
      const oldestTaskId = this.tasks.keys().next().value;
      if (oldestTaskId === undefined) break;
      this.tasks.delete(oldestTaskId);
    }
  }
}
