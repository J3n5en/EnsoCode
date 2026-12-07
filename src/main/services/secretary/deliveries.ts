import type { ConversationAuthority, ProjectAuthority } from '@shared/types/agent';
import type {
  DeliveredResult,
  SecretaryAuditEntry,
  SecretaryDispatchFile,
  SecretaryUpdate,
} from '@shared/types/secretary';
import type { HomeConversationResult } from './homeConversation';
import type { SecretarySessionStatus } from './readers';
import {
  BATCH_MAX_CHARS,
  BATCH_MAX_ITEMS,
  deliveryAuditDetail,
  dueUpdates,
  formatSessionUpdates,
  inDedupWindow,
  isDedupableResult,
  isQuietUpdate,
  RESULT_DEDUP_MAX,
  takeBatch,
  updateBodyHash,
} from './results';

export const RETRY_BASE_MS = 30_000;
export const MAX_ATTEMPTS = 6;
/** status=idle 先于 turn-completed。到点时先等收口，避免把正常结束当成丢事件重投同一条 */
export const DELIVERY_IDLE_GRACE_MS = 2_000;
/** 目标确实在跑上一批时才推迟；次数用完就不再等它，批次交回 outbox */
export const DELIVERY_DEFER_MAX = 20;
/** 同上，按总时长兜底：两次 tick 之间可能隔很久，光靠次数不够 */
export const DELIVERY_DEFER_MAX_MS = 15 * 60_000;

/** 回传投递用到的 Main 侧能力；全部同步读写，读改写之间不留 await */
export interface DeliveryPorts {
  file(): SecretaryDispatchFile;
  /** 派发记录的只读视图（不复制）：只读的判断都走它，读改写才用 file()；不得修改 */
  peekFile?(): Readonly<SecretaryDispatchFile>;
  save(file: SecretaryDispatchFile): void;
  rows(): Readonly<Record<string, Record<string, unknown>>>;
  conversations(): readonly ConversationAuthority[];
  projects(): readonly ProjectAuthority[];
  /** projectId → 用户起的别名；缺省按无别名 */
  projectAliases?(): Readonly<Record<string, string>>;
  status(conversationId: string): SecretarySessionStatus;
  alive(conversationId: string): boolean;
  prompt(conversationId: string, text: string, deliveryId: string): { ok: boolean; error?: string };
  resume(conversationId: string): Promise<{ ok: boolean; error?: string }>;
  newId(): string;
  /** 本秘书的隐藏项目：回落只在它的会话里找，不跨秘书；缺省按全部秘书项目 */
  secretaryProjectId?(): string | null;
  /** 还没有会话时建一条：要秘书动手的定时与同事消息不能一直等用户打开它 */
  startConversation?(): Promise<HomeConversationResult>;
  /** 压掉重复回传时记一笔。缺省不记 */
  audit?(entry: SecretaryAuditEntry): void;
}

function retryDelay(attempt: number): number {
  return RETRY_BASE_MS * 2 ** (attempt - 1);
}

/** 在途批次到点后的判定 */
type InflightVerdict =
  /** 目标空下来了：按原批次重投（交给紧随其后的 turn-completed 的宽限期已过） */
  | { kind: 'resend' }
  /** 目标确实还在跑上一批：推迟 */
  | { kind: 'defer' }
  /** 目标不在等它跑完：拆掉在途，keys 留在 outbox */
  | { kind: 'abandon'; reason: string };

type Inflight = NonNullable<SecretaryDispatchFile['inflight']>;

/**
 * 只有 running 才算「在等它跑完」。error（回合失败、worker 退出）、waiting（等提问/审批）、
 * 已归档或已删除都不属于在等，推迟只会把整个队列一起钉住。
 */
function inflightVerdict(ports: DeliveryPorts, inflight: Inflight, now: number): InflightVerdict {
  if (resolveTarget(ports, inflight.secretaryConversationId) !== inflight.secretaryConversationId)
    return { kind: 'abandon', reason: 'target-gone' };
  const { state } = ports.status(inflight.secretaryConversationId);
  if (state === 'idle') return { kind: 'resend' };
  if (state !== 'running') return { kind: 'abandon', reason: state };
  if ((inflight.deferrals ?? 0) >= DELIVERY_DEFER_MAX)
    return { kind: 'abandon', reason: 'defer-limit' };
  if (inflight.deferredSince !== undefined && now - inflight.deferredSince >= DELIVERY_DEFER_MAX_MS)
    return { kind: 'abandon', reason: 'defer-timeout' };
  return { kind: 'defer' };
}

function auditInflight(
  ports: DeliveryPorts,
  inflight: Inflight,
  now: number,
  op: string,
  reason: string
): void {
  ports.audit?.({
    at: now,
    secretaryConversationId: inflight.secretaryConversationId,
    op,
    ok: true,
    detail: `${reason} keys=${inflight.keys.length}`,
  });
}

/** 目标还在跑上一批：只把看门狗往后推，不算一次失败，但次数与首次时间都要前进 */
function deferInflight(ports: DeliveryPorts, inflight: Inflight, now: number): void {
  const file = ports.file();
  if (!file.inflight || file.inflight.deliveryId !== inflight.deliveryId) return;
  const deferrals = (inflight.deferrals ?? 0) + 1;
  file.inflight = {
    ...file.inflight,
    deferrals,
    deferredSince: inflight.deferredSince ?? now,
    // 推迟不是失败：按固定步长重看，不跟 attempt 的指数退避混在一起
    nextAttemptAt: now + RETRY_BASE_MS,
  };
  ports.save(file);
  // 第一轮记一笔就够：后面每轮都是同一件事，逐轮记只会刷屏
  if (deferrals === 1) auditInflight(ports, inflight, now, 'delivery_deferred', 'running');
}

/** 拆掉在途：keys 还在 outbox，目标恢复到 idle 时按正常批次重新投 */
function abandonInflight(
  ports: DeliveryPorts,
  inflight: Inflight,
  now: number,
  reason: string
): void {
  const file = ports.file();
  if (!file.inflight || file.inflight.deliveryId !== inflight.deliveryId) return;
  delete file.inflight;
  ports.save(file);
  auditInflight(ports, inflight, now, 'delivery_abandoned', reason);
}

/** 只读地看一眼派发记录：dispatch.json 近 1MB，每次 file() 都是一次整份深拷贝 */
function view(ports: DeliveryPorts): Readonly<SecretaryDispatchFile> {
  return ports.peekFile?.() ?? ports.file();
}

function secretaryProjectIds(ports: DeliveryPorts): Set<string> {
  if (ports.secretaryProjectId) {
    const own = ports.secretaryProjectId();
    return new Set(own ? [own] : []);
  }
  return new Set(
    ports
      .projects()
      .filter((project) => project.kind === 'secretary' && project.state === 'active')
      .map((project) => project.projectId)
  );
}

function liveSecretaryConversation(
  ports: DeliveryPorts,
  projectIds: ReadonlySet<string>,
  conversationId: string
): boolean {
  const conversation = ports
    .conversations()
    .find((candidate) => candidate.conversationId === conversationId);
  if (conversation?.kind !== 'root' || !projectIds.has(conversation.projectId)) return false;
  const row = ports.rows()[conversationId];
  return Boolean(row) && row.archived !== true;
}

/** 发起者 → 已归档或删除时取本秘书最近活跃的会话 → 都没有时返回 null（只更新工作台） */
export function resolveTarget(ports: DeliveryPorts, preferred?: string): string | null {
  const projectIds = secretaryProjectIds(ports);
  if (projectIds.size === 0) return null;
  if (preferred && liveSecretaryConversation(ports, projectIds, preferred)) return preferred;
  const rows = ports.rows();
  let latest: { id: string; at: number } | null = null;
  for (const conversation of ports.conversations()) {
    if (conversation.kind !== 'root' || !projectIds.has(conversation.projectId)) continue;
    const row = rows[conversation.conversationId];
    if (!row || row.archived === true) continue;
    const at = typeof row.lastActiveAt === 'number' ? row.lastActiveAt : 0;
    if (!latest || at > latest.at) latest = { id: conversation.conversationId, at };
  }
  return latest?.id ?? null;
}

/** 失败一次：重投时间往后推，次数用完只留在工作台 */
function armRetry(
  ports: DeliveryPorts,
  target: string,
  keys: readonly string[],
  attempt: number,
  now: number
): void {
  const file = ports.file();
  const prior = file.inflight;
  if (attempt >= MAX_ATTEMPTS) {
    file.outbox = file.outbox.filter((update) => !keys.includes(update.key));
    delete file.inflight;
    ports.save(file);
    return;
  }
  // 已经上屏的这一轮失败后仍算「这一轮」：秘书自己的回合被上游打断后往往会原样续跑，
  // 续跑正常结束就该算投成，不能因为丢掉 started 再把同一批注入一次。
  file.inflight = {
    deliveryId: prior?.deliveryId ?? ports.newId(),
    secretaryConversationId: target,
    keys: [...keys],
    attempt: attempt + 1,
    nextAttemptAt: now + retryDelay(attempt),
    ...(prior?.started ? { started: true as const } : {}),
    failed: true,
  };
  ports.save(file);
}

export type DeliveryOutcome = 'started' | 'done' | 'failed';

/** 结算在途批次：上屏了记下开始，投递那一轮正常结束才算成功 */
export function settleDelivery(
  ports: DeliveryPorts,
  conversationId: string,
  outcome: DeliveryOutcome,
  now: number
): void {
  const inflight = view(ports).inflight;
  if (!inflight || inflight.secretaryConversationId !== conversationId) return;
  if (outcome === 'started') {
    const file = ports.file();
    file.inflight = { ...inflight, started: true };
    ports.save(file);
    return;
  }
  if (outcome === 'failed') {
    if (inflight.failed) return;
    armRetry(ports, inflight.secretaryConversationId, inflight.keys, inflight.attempt, now);
    return;
  }
  const file = ports.file();
  rememberDelivered(file, inflight.keys, now);
  file.outbox = file.outbox.filter((update) => !inflight.keys.includes(update.key));
  delete file.inflight;
  ports.save(file);
}

function pruneDelivered(entries: readonly DeliveredResult[], now: number): DeliveredResult[] {
  return entries.filter((entry) => inDedupWindow(entry.at, now)).slice(-RESULT_DEDUP_MAX);
}

/** 这一批里的结果回传记入 10 分钟窗口。提问、巡检、排队通知不记 */
function rememberDelivered(
  file: SecretaryDispatchFile,
  keys: readonly string[],
  now: number
): void {
  const keySet = new Set(keys);
  const next = [...(file.deliveredResults ?? [])];
  for (const update of file.outbox) {
    if (!keySet.has(update.key) || !isDedupableResult(update)) continue;
    const hash = updateBodyHash(update);
    const existing = next.find((entry) => entry.key === update.key && entry.hash === hash);
    if (existing) existing.at = now;
    else next.push({ key: update.key, hash, at: now });
  }
  const pruned = pruneDelivered(next, now);
  if (pruned.length > 0) file.deliveredResults = pruned;
  else delete file.deliveredResults;
}

/**
 * 规划批次之前丢掉窗口内的重复结果。只动 outbox。
 * 没有记忆时不复制派发记录。时钟回拨的条目先剪掉，对应的更新照常投。
 */
function dropDuplicateResults(ports: DeliveryPorts, now: number): void {
  const current = view(ports);
  if (!current.deliveredResults?.length) return;
  const inflightKeys = new Set(current.inflight?.keys ?? []);
  const memory = pruneDelivered(current.deliveredResults, now);
  const dropped: { update: SecretaryUpdate; hash: string }[] = [];
  for (const update of current.outbox) {
    if (inflightKeys.has(update.key) || !isDedupableResult(update)) continue;
    const hash = updateBodyHash(update);
    if (memory.some((entry) => entry.key === update.key && entry.hash === hash)) {
      dropped.push({ update, hash });
    }
  }
  const sameMemory =
    memory.length === current.deliveredResults.length &&
    memory.every(
      (entry, index) =>
        entry.key === current.deliveredResults?.[index]?.key &&
        entry.hash === current.deliveredResults?.[index]?.hash &&
        entry.at === current.deliveredResults?.[index]?.at
    );
  if (dropped.length === 0 && sameMemory) return;
  const file = ports.file();
  if (dropped.length > 0) {
    const keys = new Set(dropped.map((item) => item.update.key));
    file.outbox = file.outbox.filter((update) => !keys.has(update.key));
    for (const item of dropped) {
      ports.audit?.({
        at: now,
        secretaryConversationId: item.update.secretaryConversationId ?? null,
        op: 'update_dedup',
        ok: true,
        ...('conversationId' in item.update ? { targetId: item.update.conversationId } : {}),
        detail: deliveryAuditDetail('window', item.update.text, item.hash),
      });
    }
  }
  if (memory.length > 0) file.deliveredResults = memory;
  else delete file.deliveredResults;
  ports.save(file);
}

/** 启动时：目标确实在跑的等它结束，其余按原批次重发或交回 outbox */
export function recoverDeliveries(ports: DeliveryPorts, now: number): void {
  const inflight = view(ports).inflight;
  if (!inflight) return;
  const verdict = inflightVerdict(ports, inflight, now);
  if (verdict.kind === 'defer') {
    deferInflight(ports, inflight, now);
    return;
  }
  if (verdict.kind === 'abandon') {
    abandonInflight(ports, inflight, now, verdict.reason);
    return;
  }
  const file = ports.file();
  if (file.inflight) delete file.inflight;
  ports.save(file);
}

interface Group {
  target: string;
  updates: SecretaryUpdate[];
}

/** 要秘书动手的更新；结果回传没有会话时只更新工作台 */
const WAKES_SECRETARY: ReadonlySet<string> = new Set(['schedule', 'peer-message', 'trigger']);

function dueKeys(ports: DeliveryPorts, now: number): Set<string> {
  const file = view(ports);
  const inflightKeys = new Set(file.inflight?.keys ?? []);
  return new Set(
    dueUpdates(
      file.outbox.filter((update) => !inflightKeys.has(update.key)),
      now
    ).map((update) => update.key)
  );
}

function needsNewConversation(ports: DeliveryPorts, now: number): boolean {
  const due = dueKeys(ports, now);
  return view(ports).outbox.some(
    (update) =>
      due.has(update.key) &&
      !isQuietUpdate(update) &&
      WAKES_SECRETARY.has(update.kind) &&
      !resolveTarget(ports, update.secretaryConversationId)
  );
}

function planGroups(ports: DeliveryPorts, now: number): Group[] {
  const file = view(ports);
  const due = dueKeys(ports, now);
  const inflightKeys = new Set(file.inflight?.keys ?? []);
  const byTarget = new Map<string, SecretaryUpdate[]>();
  for (const update of file.outbox) {
    if (inflightKeys.has(update.key)) continue;
    const target = resolveTarget(ports, update.secretaryConversationId);
    if (!target) continue;
    const list = byTarget.get(target);
    if (list) list.push(update);
    else byTarget.set(target, [update]);
  }
  const groups: Group[] = [];
  for (const [target, updates] of byTarget) {
    if (!updates.some((update) => due.has(update.key) && !isQuietUpdate(update))) continue;
    groups.push({
      target,
      updates: updates.filter((update) => due.has(update.key) || isQuietUpdate(update)),
    });
  }
  return groups;
}

/**
 * 目标空闲时把一批结果注入秘书会话。一次只投一批：在途批次没结算前不叠加，
 * 否则秘书那边会同时收到两条互相矛盾的进展。
 */
export function flushDeliveries(ports: DeliveryPorts, now: number): Promise<void> {
  // 恢复 worker 要 await：期间再来的事件与定时器不能各自再注入同一批
  const running = flushing.get(ports);
  if (running) return running;
  const flush = flushOnce(ports, now).finally(() => flushing.delete(ports));
  flushing.set(ports, flush);
  return flush;
}

const flushing = new WeakMap<DeliveryPorts, Promise<void>>();

async function flushOnce(ports: DeliveryPorts, now: number): Promise<void> {
  dropDuplicateResults(ports, now);
  let attempt = 1;
  const pending = view(ports).inflight;
  if (pending) {
    if (now < pending.nextAttemptAt) return;
    const verdict = inflightVerdict(ports, pending, now);
    if (verdict.kind === 'defer') {
      // 秘书还在跑上一批：只把看门狗往后推，不算一次失败
      deferInflight(ports, pending, now);
      return;
    }
    if (verdict.kind === 'abandon') {
      // 目标已删除/归档，或停在 error、waiting：不是在等它跑完，拆掉在途交给下面的 planGroups
      abandonInflight(ports, pending, now, verdict.reason);
    } else if (
      pending.idleGraceUntil === undefined &&
      ports.alive(pending.secretaryConversationId)
    ) {
      // 会话还活着才可能有紧跟着的 turn-completed。worker 已经不在就不必等
      const file = ports.file();
      if (file.inflight) {
        file.inflight = { ...file.inflight, idleGraceUntil: now + DELIVERY_IDLE_GRACE_MS };
        ports.save(file);
      }
      return;
    } else if (pending.idleGraceUntil !== undefined && now < pending.idleGraceUntil) {
      return;
    } else {
      // 轮次结束事件丢了（重启等）：批次还在 outbox 里，按原次数重投
      attempt = pending.attempt;
      const file = ports.file();
      delete file.inflight;
      ports.save(file);
    }
  }

  if (ports.startConversation && needsNewConversation(ports, now)) {
    const started = await ports.startConversation();
    if (!started.ok) return;
  }

  for (const group of planGroups(ports, now)) {
    if (ports.status(group.target).state !== 'idle') continue;
    const batch = takeBatch(group.updates, {
      max: BATCH_MAX_ITEMS,
      maxChars: BATCH_MAX_CHARS,
    });
    if (batch.length === 0) continue;
    const keys = batch.map((update) => update.key);
    if (!ports.alive(group.target)) {
      const resumed = await ports.resume(group.target);
      if (!resumed.ok) {
        armRetry(ports, group.target, keys, attempt, now);
        return;
      }
    }
    const deliveryId = ports.newId();
    const result = ports.prompt(group.target, formatSessionUpdates(batch), deliveryId);
    if (!result.ok) {
      armRetry(ports, group.target, keys, attempt, now);
      return;
    }
    const file = ports.file();
    file.inflight = {
      deliveryId,
      secretaryConversationId: group.target,
      keys,
      attempt,
      nextAttemptAt: now + retryDelay(attempt),
    };
    ports.save(file);
    return;
  }
}
