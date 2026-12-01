/**
 * 花费账本：AUDIT/spend.jsonl，每次真实模型调用后追加一行。
 * 全局硬上限 $40，留 $2 余量：累计 + 本次估算 > $38 即拒绝；按用途的软上限由调用方传入。
 * 并发：调用前用 reserveSpend 把估算记为进程内预占额，记账或出错后释放；检查时累计 + 预占 + 估算
 * 一起算，所以并发请求不会各自看到同一份旧账本而一起冲破上限（前提是估算不低于实际花费）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { auditDir } from './paths';

export const HARD_CAP_USD = 40;
export const RESERVE_USD = 2;
export const GUARD_LIMIT_USD = HARD_CAP_USD - RESERVE_USD;

export type SpendPurpose = 'judge' | 'replay' | 'smoke';

export interface SpendEntry {
  ts: string;
  runId: string;
  purpose: SpendPurpose;
  model: string;
  cost: number;
  inputTokens: number;
  outputTokens: number;
}

export class BudgetExceeded extends Error {
  constructor(
    message: string,
    readonly spentUsd: number,
    readonly estimateUsd: number,
    readonly limitUsd: number,
    readonly scope: 'global' | SpendPurpose
  ) {
    super(message);
    this.name = 'BudgetExceeded';
  }
}

export function ledgerPath(): string {
  return join(auditDir(), 'spend.jsonl');
}

function isEntry(value: unknown): value is SpendEntry {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.cost === 'number' && Number.isFinite(v.cost) && typeof v.purpose === 'string';
}

/** 读账本；坏行跳过（不吞掉其它行） */
export function readLedger(): SpendEntry[] {
  const file = ledgerPath();
  if (!existsSync(file)) return [];
  const out: SpendEntry[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isEntry(parsed)) out.push(parsed);
    } catch {
      // 半行写入等坏行忽略
    }
  }
  return out;
}

/** 累计花费（美元）；给 purpose 时只算该用途 */
export function totalSpent(purpose?: SpendPurpose): number {
  let sum = 0;
  for (const e of readLedger()) if (!purpose || e.purpose === purpose) sum += Math.max(0, e.cost);
  return sum;
}

interface Reservation {
  amount: number;
  purpose: SpendPurpose | undefined;
}

/** 进程内还在途的预占（已过检查、尚未记账的调用） */
const inflight = new Set<Reservation>();

/** 在途预占额；给 purpose 时只算该用途 */
export function reservedSpend(purpose?: SpendPurpose): number {
  let sum = 0;
  for (const r of inflight) if (!purpose || r.purpose === purpose) sum += r.amount;
  return sum;
}

/**
 * 调用前检查：全局累计 + 在途预占 + 估算 > $38 抛 BudgetExceeded；
 * 给了 softCapUsd 时，该用途（未给 purpose 则全局）累计 + 预占 + 估算 > 软上限也抛。
 */
export function assertCanSpend(
  estimateUsd: number,
  softCapUsd?: number,
  purpose?: SpendPurpose
): void {
  const estimate = Number.isFinite(estimateUsd)
    ? Math.max(0, estimateUsd)
    : Number.POSITIVE_INFINITY;
  const entries = readLedger();
  const global = entries.reduce((s, e) => s + Math.max(0, e.cost), 0) + reservedSpend();
  if (global + estimate > GUARD_LIMIT_USD) {
    throw new BudgetExceeded(
      `全局预算不足：已花（含在途预占）$${global.toFixed(4)}，本次估算 $${estimate.toFixed(4)}，上限 $${GUARD_LIMIT_USD}（硬上限 $${HARD_CAP_USD} 留 $${RESERVE_USD} 余量）`,
      global,
      estimate,
      GUARD_LIMIT_USD,
      'global'
    );
  }
  if (softCapUsd === undefined) return;
  const scoped = purpose
    ? entries.filter((e) => e.purpose === purpose).reduce((s, e) => s + Math.max(0, e.cost), 0) +
      reservedSpend(purpose)
    : global;
  if (scoped + estimate > softCapUsd) {
    throw new BudgetExceeded(
      `${purpose ?? '全局'} 软上限不足：已花（含在途预占）$${scoped.toFixed(4)}，本次估算 $${estimate.toFixed(4)}，软上限 $${softCapUsd}`,
      scoped,
      estimate,
      softCapUsd,
      purpose ?? 'global'
    );
  }
}

export interface SpendReservation {
  /** 记账后或调用失败后调用；重复调用无副作用 */
  release(): void;
}

/**
 * 检查并预占：同步完成「检查 + 加入预占」，中间不会插进别的请求。
 * 调用方在 recordSpend 之后（或出错时）release。
 */
export function reserveSpend(
  estimateUsd: number,
  softCapUsd?: number,
  purpose?: SpendPurpose
): SpendReservation {
  assertCanSpend(estimateUsd, softCapUsd, purpose);
  const reservation: Reservation = { amount: Math.max(0, estimateUsd), purpose };
  inflight.add(reservation);
  return { release: () => void inflight.delete(reservation) };
}

export function recordSpend(entry: Omit<SpendEntry, 'ts'> & { ts?: string }): SpendEntry {
  const full: SpendEntry = {
    ts: entry.ts ?? new Date().toISOString(),
    runId: entry.runId,
    purpose: entry.purpose,
    model: entry.model,
    cost: Number.isFinite(entry.cost) ? entry.cost : 0,
    inputTokens: entry.inputTokens,
    outputTokens: entry.outputTokens,
  };
  const file = ledgerPath();
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(full)}\n`, { mode: 0o600 });
  return full;
}
