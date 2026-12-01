/**
 * 花费账本：AUDIT/spend.jsonl，每次真实模型调用后追加一行。
 * 全局硬上限 $40，留 $2 余量：累计 + 本次估算 > $38 即拒绝；按用途的软上限由调用方传入。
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

/**
 * 调用前检查：全局累计 + 估算 > $38 抛 BudgetExceeded；
 * 给了 softCapUsd 时，该用途（未给 purpose 则全局）累计 + 估算 > 软上限也抛。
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
  const global = entries.reduce((s, e) => s + Math.max(0, e.cost), 0);
  if (global + estimate > GUARD_LIMIT_USD) {
    throw new BudgetExceeded(
      `全局预算不足：已花 $${global.toFixed(4)}，本次估算 $${estimate.toFixed(4)}，上限 $${GUARD_LIMIT_USD}（硬上限 $${HARD_CAP_USD} 留 $${RESERVE_USD} 余量）`,
      global,
      estimate,
      GUARD_LIMIT_USD,
      'global'
    );
  }
  if (softCapUsd === undefined) return;
  const scoped = purpose
    ? entries.filter((e) => e.purpose === purpose).reduce((s, e) => s + Math.max(0, e.cost), 0)
    : global;
  if (scoped + estimate > softCapUsd) {
    throw new BudgetExceeded(
      `${purpose ?? '全局'} 软上限不足：已花 $${scoped.toFixed(4)}，本次估算 $${estimate.toFixed(4)}，软上限 $${softCapUsd}`,
      scoped,
      estimate,
      softCapUsd,
      purpose ?? 'global'
    );
  }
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
