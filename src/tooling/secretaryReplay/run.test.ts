import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assessCritical, isCriticalTurn, reachedUser } from '../secretaryAudit/rules';
import type { InboundTurn } from '../secretaryAudit/types';
import { memoryCache } from './cache';
import { identityFilter, loadHostFilter } from './hostFilter';
import { type RunDeps, replayedTurn, runReplay } from './run';
import { scoreReplay } from './score';
import { fakeEvent, fakeTurn } from './testing';
import type { CompleteFn, HostFilter } from './types';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const speak: CompleteFn = async () => ({
  message: { content: [{ type: 'text', text: '通知一下' }] },
  usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.02 },
  model: 'fake/model',
  latencyMs: 20,
});

function deps(samples: InboundTurn[], complete: CompleteFn, hostFilter: HostFilter): RunDeps {
  return {
    samples,
    splitOf: () => 'test',
    envFor: () => ({ system: 'sys', tools: [] }),
    briefFor: () => null,
    contextHistory: () => [],
    rulesHistory: () => [],
    hostFilter,
    expectedFor: () => ({ decision: 'speak', source: 'rules' }),
    isCritical: isCriticalTurn,
    criticalMissed: (turn, history) => assessCritical(turn, history),
    reachedUser,
    invoke: { complete, cache: memoryCache(), model: 'fake/model', runId: 'r', softCapUsd: 28 },
  };
}

describe('宿主过滤开关', () => {
  const turnEnded = fakeTurn({ events: [fakeEvent('turn-ended')] });
  const failed = fakeTurn({ events: [fakeEvent('failed')] });

  it('默认恒等：每个样本都调用模型', async () => {
    const complete = vi.fn(speak);
    const outcome = await runReplay(deps([turnEnded, failed], complete, identityFilter));
    expect(complete).toHaveBeenCalledTimes(2);
    expect(outcome.scored.every((s) => !s.result.filtered)).toBe(true);
  });

  it('从模块加载的过滤器生效：被拦下的样本不调模型、判静默、成本 0；拦下关键事件记漏报', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'replay-filter-'));
    dirs.push(dir);
    const file = path.join(dir, 'filter.mjs');
    writeFileSync(
      file,
      "export default (turn) => turn.events.some((e) => e.kind === 'turn-ended' || e.kind === 'failed') ? null : turn;\n"
    );
    const loaded = await loadHostFilter(file);
    expect(loaded.name).toBeTruthy();
    const complete = vi.fn(speak);
    const kept = fakeTurn({ events: [fakeEvent('goal-complete')] });
    const outcome = await runReplay(deps([turnEnded, failed, kept], complete, loaded.filter));
    expect(complete).toHaveBeenCalledTimes(1);
    const [a, b, c] = outcome.scored;
    expect(a?.result).toMatchObject({ filtered: true, decision: 'silent', costUsd: 0 });
    expect(b?.critical).toBe(true);
    expect(b?.criticalMissed).toBe(true);
    expect(c?.result.filtered).toBe(false);
    const metrics = scoreReplay(outcome.scored);
    expect(metrics.filtered).toBe(2);
    expect(metrics.critical.veto).toBe(true);
    expect(metrics.cost.spentUsd).toBeCloseTo(0.02);
  });

  it('过滤器模块没有导出函数时报错', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'replay-filter-'));
    dirs.push(dir);
    const file = path.join(dir, 'bad.mjs');
    writeFileSync(file, 'export const x = 1;\n');
    await expect(loadHostFilter(file)).rejects.toThrow(/must export a function/);
  });

  it('预算耗尽时停下并保留已完成部分', async () => {
    let calls = 0;
    const complete: CompleteFn = async (request) => {
      calls += 1;
      if (calls > 1) throw Object.assign(new Error('over'), { name: 'BudgetExceeded' });
      return speak(request);
    };
    const outcome = await runReplay(
      deps([fakeTurn(), fakeTurn(), fakeTurn()], complete, identityFilter)
    );
    expect(outcome.scored).toHaveLength(1);
    expect(outcome.stoppedBy).toMatch(/BudgetExceeded/);
  });
});

describe('回放轨迹合成回合', () => {
  it('关键事件上回放完全没输出：记为关键未送达，不算决策漏报', async () => {
    const empty: CompleteFn = async () => ({
      message: { content: [] },
      usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      model: 'fake/model',
      latencyMs: 1,
    });
    const outcome = await runReplay(
      deps([fakeTurn({ events: [fakeEvent('failed')] })], empty, identityFilter)
    );
    const [s] = outcome.scored;
    expect(s?.result.decision).toBe('none');
    expect(s?.criticalMissed).toBe(false);
    expect(s?.criticalNoResponse).toBe(true);
    const m = scoreReplay(outcome.scored);
    expect(m.critical.veto).toBe(false);
    expect(m.critical.noResponse).toBe(1);
  });

  it('只调用户可见工具（ask_user）不写文字也算开口，与关键事件判定同口径', async () => {
    const askThenStop: CompleteFn = vi
      .fn<CompleteFn>()
      .mockResolvedValueOnce({
        message: {
          content: [{ type: 'toolCall', id: 'a1', name: 'ask_user', arguments: { question: 'q' } }],
        },
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
        model: 'fake/model',
        latencyMs: 1,
      })
      .mockResolvedValueOnce({
        message: { content: [] },
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
        model: 'fake/model',
        latencyMs: 1,
      });
    const relay = fakeTurn({ events: [fakeEvent('ask-relay')] });
    const outcome = await runReplay(deps([relay], askThenStop, identityFilter));
    const [s] = outcome.scored;
    expect(s?.result.decision).toBe('act');
    expect(s?.replaySpoke).toBe(true);
    expect(s?.critical).toBe(true);
    expect(s?.criticalMissed).toBe(false);
    expect(scoreReplay(outcome.scored).confusion.fn).toBe(0);
  });

  it('开口时带最终文字，静默时 reaction 为 silence，工具调用保留名字', () => {
    const turn = fakeTurn({ reaction: 'speak', finalText: 'old' });
    const out = replayedTurn(turn, {
      key: turn.key,
      member: turn.member,
      kind: 'k',
      split: 'dev',
      filtered: false,
      decision: 'silent',
      finalText: '',
      tools: [{ name: 'silence_turn', args: {}, source: 'decision' }],
      deviations: 0,
      stubCalls: 0,
      modelCalls: 1,
      cacheHits: 0,
      latencyMs: 0,
      costUsd: 0,
      usageCostUsd: 0,
      model: null,
      promptHash: '',
      stepCapHit: false,
      error: null,
    });
    expect(out.reaction).toBe('silence');
    expect(out.finalText).toBe('');
    expect(out.steps).toHaveLength(1);
  });
});
