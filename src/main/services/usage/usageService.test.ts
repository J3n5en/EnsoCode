import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../oauthProviders', () => ({ getRuntime: vi.fn() }));

import { costOf, type PricingTable } from '@shared/usage/pricing';
import { app } from 'electron';
import { getRuntime } from '../oauthProviders';
import * as usageAliases from './aliases';
import { clearLedgerMemory } from './ledgerStore';
import { buildUsageProjectAliases } from './projectLabel';
import * as usageServiceModule from './usageService';
import {
  buildPricingTable,
  getUsageSummary,
  loadSessions,
  supplementPricingTable,
} from './usageService';

describe('supplementPricingTable', () => {
  it('2027-01-01 UTC 之前使用初次体验价（$0.75/$3.75/M，cacheRead 0.075）', () => {
    const promoTime = Date.parse('2026-12-31T23:59:59.999Z');
    const table = supplementPricingTable({}, promoTime);
    expect(table['gemini-3.8-flash']).toEqual({
      input: 0.75,
      output: 3.75,
      cacheRead: 0.075,
      cacheWrite: 0,
    });
  });

  it('2027-01-01 UTC 起切换为标准价（$1.50/$7.50/M，cacheRead 0.15）', () => {
    const standardTime = Date.parse('2027-01-01T00:00:00.000Z');
    const table = supplementPricingTable({}, standardTime);
    expect(table['gemini-3.8-flash']).toEqual({
      input: 1.5,
      output: 7.5,
      cacheRead: 0.15,
      cacheWrite: 0,
    });
  });

  it('上游目录已存在同 ID 价格时上游优先，不被本地补充覆盖', () => {
    const upstreamTable: PricingTable = {
      'gemini-3.8-flash': { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
    };
    const table = supplementPricingTable(upstreamTable, Date.parse('2026-09-04T00:00:00Z'));
    expect(table['gemini-3.8-flash']).toEqual({
      input: 2,
      output: 8,
      cacheRead: 0.2,
      cacheWrite: 0,
    });
  });

  it('原有价格表中的其他模型单价完整保留', () => {
    const existingTable: PricingTable = {
      'claude-opus-5': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
    };
    const table = supplementPricingTable(existingTable, Date.parse('2026-09-04T00:00:00Z'));
    expect(table['claude-opus-5']).toEqual(existingTable['claude-opus-5']);
  });

  it('生产接线：gemini-3.8-flash-high 经思考档位回退计费，gemini-3.8-flash-tiered 仍无价格', () => {
    const promoTime = Date.parse('2026-10-01T00:00:00Z');
    const table = supplementPricingTable({}, promoTime);

    // 1M 输入 + 1M 输出：促销期 input $0.75/M + output $3.75/M = $4.50
    const highCost = costOf(
      {
        model: 'gemini-3.8-flash-high',
        input: 1_000_000,
        output: 1_000_000,
        cacheRead: 0,
        cacheWrite: 0,
      },
      table
    );
    expect(highCost).toBeCloseTo(4.5);

    // tiered 不属于思考档位，不能回退基础价，无单价返回 null
    const tieredCost = costOf(
      {
        model: 'gemini-3.8-flash-tiered',
        input: 1_000_000,
        output: 1_000_000,
        cacheRead: 0,
        cacheWrite: 0,
      },
      table
    );
    expect(tieredCost).toBeNull();
  });
});

describe('buildPricingTable', () => {
  const full = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  // 真实场景：同一 model id 同时出现在 anthropic（有价）与 github-copilot（订阅计费全零）
  it('同 id 多 provider 时优先四项单价均非零的那条，与出现顺序无关', () => {
    expect(
      buildPricingTable([
        { id: 'm', cost: zero },
        { id: 'm', cost: full },
      ]).m
    ).toEqual(full);
    expect(
      buildPricingTable([
        { id: 'm', cost: full },
        { id: 'm', cost: zero },
      ]).m
    ).toEqual(full);
  });

  it('cost 缺失或不是对象的条目跳过；单项非数值按 0', () => {
    const table = buildPricingTable([
      { id: 'a' },
      { id: 'b', cost: null },
      { id: 'c', cost: { input: 'x' as unknown as number, output: 2 } },
    ]);
    expect(Object.keys(table)).toEqual(['c']);
    expect(table.c).toEqual({ input: 0, output: 2, cacheRead: 0, cacheWrite: 0 });
  });
});

describe('loadSessions', () => {
  let tmp: string;
  let dir: string;
  let cacheDir: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-usage-'));
    dir = path.join(tmp, 'sessions');
    cacheDir = path.join(tmp, 'usage-cache');
    fs.mkdirSync(dir);
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const header = (id: string) =>
    JSON.stringify({ type: 'session', version: 3, id, timestamp: 't', cwd: '/p/demo' });

  it('只读 .jsonl，无 session 头的文件不计', async () => {
    fs.writeFileSync(path.join(dir, 'a.jsonl'), `${header('s1')}\n`);
    fs.writeFileSync(path.join(dir, 'b.jsonl'), '{"type":"message"}\n');
    fs.writeFileSync(path.join(dir, 'c.txt'), header('s3'));
    expect((await loadSessions(dir, cacheDir)).map((s) => s.sessionId)).toEqual(['s1']);
  });

  it('文件内容变化（mtime/size 改变）后重新解析，删除后不再出现', async () => {
    const file = path.join(dir, 'a.jsonl');
    fs.writeFileSync(file, `${header('s1')}\n`);
    expect((await loadSessions(dir, cacheDir))[0]?.sessionId).toBe('s1');
    fs.writeFileSync(file, `${header('s1-renamed')}\n`);
    fs.utimesSync(file, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    expect((await loadSessions(dir, cacheDir))[0]?.sessionId).toBe('s1-renamed');
    fs.rmSync(file);
    expect(await loadSessions(dir, cacheDir)).toEqual([]);
  });

  it('jsonl 删除后同步清理其磁盘缓存，保留仍存在会话的缓存', async () => {
    fs.writeFileSync(path.join(dir, 'a.jsonl'), `${header('s1')}\n`);
    fs.writeFileSync(path.join(dir, 'b.jsonl'), `${header('s2')}\n`);
    await loadSessions(dir, cacheDir);
    expect(fs.readdirSync(cacheDir)).toHaveLength(2);
    fs.rmSync(path.join(dir, 'b.jsonl'));
    expect((await loadSessions(dir, cacheDir)).map((s) => s.sessionId)).toEqual(['s1']);
    expect(fs.readdirSync(cacheDir)).toHaveLength(1);
  });

  it('目录不存在时返回空数组而不抛错', async () => {
    expect(await loadSessions(path.join(tmp, 'missing'), cacheDir)).toEqual([]);
  });
});

describe('getUsageSummary — 时间一致性快照', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-usage-summary-'));
    vi.spyOn(app, 'getPath').mockReturnValue(tmp);
    vi.mocked(getRuntime).mockResolvedValue({ getModels: () => [] } as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('单次调用只使用一个时间快照，不因执行期间时间流逝产生 pricing 与聚合区间撕裂', async () => {
    // 构造跨年边界：t1 在 2026-12-31 UTC（促销价期），t2 在 2027-01-01 UTC（标准价期）
    const t1 = Date.parse('2026-12-31T23:59:59.000Z');
    const t2 = Date.parse('2027-01-01T00:00:05.000Z');

    let calls = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      calls++;
      return calls === 1 ? t1 : t2;
    });

    // 创建会话目录与包含 gemini-3.8-flash-high 的会话记录（时间在 2026-12-31）
    const sessionsDir = path.join(tmp, 'agent', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const header = {
      type: 'session',
      version: 3,
      id: 's-promo',
      timestamp: new Date(t1).toISOString(),
      cwd: '/p/demo',
    };
    const message = {
      type: 'message',
      id: 'm1',
      parentId: null,
      timestamp: new Date(t1).toISOString(),
      message: {
        role: 'assistant',
        model: 'gemini-3.8-flash-high',
        provider: 'google-antigravity',
        content: [{ type: 'text', text: 'hi' }],
        usage: {
          input: 1_000_000,
          output: 1_000_000,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2_000_000,
        },
        timestamp: t1,
      },
    };
    fs.writeFileSync(
      path.join(sessionsDir, 's-promo.jsonl'),
      `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`
    );

    const result = await getUsageSummary(1);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    if (!result.ok) throw new Error(result.error);

    // 单次调用若以调用起点 t1 为唯一时间快照：
    // 1) 区间以 t1 当天为基准，该记录落在当天（messages === 1）；若以随后的 t2 聚合，当天已是 2027-01-01，该记录会变成昨天被排除（messages === 0）
    expect(result.summary.totals.messages).toBe(1);
    // 2) 计费使用 t1 时刻的促销价（$4.50），而非撕裂状态下的其它结果
    expect(result.summary.totals.cost).toBeCloseTo(4.5);
  });
});

describe('getProviderMonthlyUsage', () => {
  let tmp: string;
  const now = new Date(2026, 8, 15, 12, 0, 0, 0).getTime();
  const inMonth = new Date(2026, 8, 4, 9, 0, 0, 0).getTime();
  const prevMonth = new Date(2026, 7, 31, 23, 0, 0, 0).getTime();

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-usage-monthly-'));
    vi.spyOn(app, 'getPath').mockReturnValue(tmp);
    vi.mocked(getRuntime).mockResolvedValue({ getModels: () => [] } as never);
    // 同一文件里上一个用例已经把 worktree registry 绑死在另一份 userData 上。
    // 别名不影响本用例要看的 jsonl / 账本去重。
    vi.spyOn(usageAliases, 'loadUsageProjectAliases').mockReturnValue(buildUsageProjectAliases());
    clearLedgerMemory();
  });
  afterEach(() => {
    clearLedgerMemory();
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('合并 jsonl 与账本，fork 共用的 entry id 只计一次，其它 provider 与上月不计', async () => {
    const getProviderMonthlyUsage = (
      usageServiceModule as {
        getProviderMonthlyUsage?: (
          provider: string,
          now?: number
        ) => Promise<{
          ok: boolean;
          usage?: { totals: { input: number; messages: number }; month: string };
          error?: string;
        }>;
      }
    ).getProviderMonthlyUsage;
    expect(getProviderMonthlyUsage, 'getProviderMonthlyUsage').toEqual(expect.any(Function));

    const sessionsDir = path.join(tmp, 'agent', 'sessions');
    const ledgerDir = path.join(tmp, 'agent', 'usage-ledger');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(ledgerDir, { recursive: true });
    const header = (id: string) =>
      JSON.stringify({
        type: 'session',
        version: 3,
        id,
        timestamp: new Date(inMonth).toISOString(),
        cwd: '/p/demo',
      });
    const line = (id: string, ts: number, provider: string, model: string, input: number) =>
      JSON.stringify({
        type: 'message',
        id,
        timestamp: new Date(ts).toISOString(),
        message: {
          role: 'assistant',
          model,
          provider,
          content: [{ type: 'text', text: 'x' }],
          usage: { input, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          timestamp: ts,
        },
      });
    const live = [
      header('s-live'),
      line('shared', inMonth, 'google-ai-ultra', 'gemini-4-neon', 100),
      line('old', prevMonth, 'google-ai-ultra', 'gemini-4-neon', 999),
      line('other', inMonth, 'google', 'gemini-2.5-pro', 999),
    ].join('\n');
    fs.writeFileSync(path.join(sessionsDir, 'live.jsonl'), `${live}\n`);
    const fork = [
      header('s-fork'),
      line('shared', inMonth, 'google-ai-ultra', 'gemini-4-neon', 800),
    ].join('\n');
    fs.writeFileSync(path.join(sessionsDir, 'fork.jsonl'), `${fork}\n`);
    fs.writeFileSync(
      path.join(ledgerDir, 's-ledger.json'),
      JSON.stringify({
        sessionId: 's-ledger',
        project: 'demo',
        records: [
          {
            id: 'shared',
            ts: inMonth,
            model: 'gemini-4-neon',
            provider: 'google-ai-ultra',
            project: 'demo',
            sessionId: 's-ledger',
            input: 5_000,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            reasoning: 0,
          },
          {
            id: 'ledger-only',
            ts: inMonth,
            model: 'gemini-4-hydrogen',
            provider: 'google-ai-ultra#2',
            project: 'demo',
            sessionId: 's-ledger',
            input: 7,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            reasoning: 0,
          },
        ],
        spans: [],
        activeMs: 0,
        userMessages: 0,
      })
    );

    const result = await getProviderMonthlyUsage!('google-ai-ultra', now);
    expect(result.ok).toBe(true);
    if (!result.ok || !result.usage) throw new Error(result.error);
    expect(result.usage.month).toBe('2026-09');
    // live 的 shared 只留一份（100 或 fork 的 800），账本同 id 的 5000 与上月/其它 provider 都不进
    expect([100 + 7, 800 + 7]).toContain(result.usage.totals.input);
    expect(result.usage.totals.messages).toBe(2);
    expect(result.usage.totals.input).not.toBe(100 + 800 + 7);
    expect(result.usage.totals.input).not.toBe(5_000 + 7);
  });
});
