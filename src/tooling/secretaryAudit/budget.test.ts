import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertCanSpend,
  BudgetExceeded,
  GUARD_LIMIT_USD,
  ledgerPath,
  readLedger,
  recordSpend,
  reservedSpend,
  reserveSpend,
  totalSpent,
} from './budget';

let dir = '';
const prevDir = process.env.ENSO_SECRETARY_AUDIT_DIR;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'audit-budget-'));
  process.env.ENSO_SECRETARY_AUDIT_DIR = dir;
});
afterEach(() => {
  if (prevDir === undefined) delete process.env.ENSO_SECRETARY_AUDIT_DIR;
  else process.env.ENSO_SECRETARY_AUDIT_DIR = prevDir;
  rmSync(dir, { recursive: true, force: true });
});

const spend = (purpose: 'judge' | 'replay', cost: number) =>
  recordSpend({ runId: 'r1', purpose, model: 'm', cost, inputTokens: 10, outputTokens: 5 });

describe('spend ledger', () => {
  it('空账本累计为 0，记账后按行落盘并可按用途汇总', () => {
    expect(totalSpent()).toBe(0);
    spend('judge', 0.5);
    spend('replay', 1.25);
    expect(ledgerPath()).toBe(join(dir, 'spend.jsonl'));
    expect(readLedger()).toHaveLength(2);
    expect(readLedger()[0]).toMatchObject({ runId: 'r1', purpose: 'judge', model: 'm', cost: 0.5 });
    expect(typeof readLedger()[0].ts).toBe('string');
    expect(totalSpent()).toBeCloseTo(1.75);
    expect(totalSpent('judge')).toBeCloseTo(0.5);
    expect(totalSpent('replay')).toBeCloseTo(1.25);
  });

  it('坏行与半行被跳过，不影响其它行', () => {
    spend('judge', 1);
    appendFileSync(ledgerPath(), '{"cost": 99, "purp\nnot json\n{"cost":"x","purpose":"judge"}\n');
    spend('judge', 2);
    expect(totalSpent()).toBe(3);
  });
});

describe('assertCanSpend', () => {
  it('全局累计 + 估算超过 $38 抛 BudgetExceeded，恰好等于不抛', () => {
    spend('replay', 30);
    expect(() => assertCanSpend(GUARD_LIMIT_USD - 30)).not.toThrow();
    expect(() => assertCanSpend(8.01)).toThrow(BudgetExceeded);
    try {
      assertCanSpend(9);
    } catch (error) {
      expect(error).toBeInstanceOf(BudgetExceeded);
      expect((error as BudgetExceeded).scope).toBe('global');
      expect((error as BudgetExceeded).limitUsd).toBe(38);
    }
  });

  it('按用途的软上限只看该用途的累计', () => {
    spend('replay', 10);
    spend('judge', 3.5);
    expect(() => assertCanSpend(0.4, 4, 'judge')).not.toThrow();
    expect(() => assertCanSpend(0.6, 4, 'judge')).toThrow(/judge 软上限/);
    expect(() => assertCanSpend(5, 28, 'replay')).not.toThrow();
  });

  it('软上限不给 purpose 时按全局累计', () => {
    spend('replay', 3);
    expect(() => assertCanSpend(1.5, 4)).toThrow(BudgetExceeded);
  });

  it('非法估算（NaN）一律拒绝', () => {
    expect(() => assertCanSpend(Number.NaN)).toThrow(BudgetExceeded);
  });

  it('软上限再宽也挡不住全局上限', () => {
    spend('judge', 37.5);
    expect(() => assertCanSpend(1, 100, 'replay')).toThrow(/全局预算不足/);
  });
});

describe('reserveSpend（进程内预占）', () => {
  it('在途预占计入全局与同用途检查，释放后额度回来；重复释放无副作用', () => {
    const a = reserveSpend(20, undefined, 'replay');
    const b = reserveSpend(8, 28, 'replay');
    expect(reservedSpend()).toBe(28);
    expect(reservedSpend('replay')).toBe(28);
    expect(reservedSpend('judge')).toBe(0);
    expect(() => reserveSpend(11, 100, 'judge')).toThrow(/全局预算不足/);
    const c = reserveSpend(1, 4, 'judge');
    expect(() => reserveSpend(1, 28, 'replay')).toThrow(/replay 软上限不足/);
    a.release();
    a.release();
    expect(reservedSpend('replay')).toBe(8);
    b.release();
    c.release();
    expect(reservedSpend()).toBe(0);
  });

  it('被拒的预占不留在途额度', () => {
    spend('judge', 37.5);
    expect(() => reserveSpend(1, 100, 'judge')).toThrow(BudgetExceeded);
    expect(reservedSpend()).toBe(0);
  });
});
