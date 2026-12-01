import { describe, expect, it } from 'vitest';
import { filteredResult } from './invoker';
import { quantile, type ScoredSample, scoreReplay } from './score';
import { fakeTurn } from './testing';
import type { ReplayDecision, SampleResult } from './types';

function result(decision: ReplayDecision, extra: Partial<SampleResult> = {}): SampleResult {
  const turn = fakeTurn();
  return {
    ...filteredResult({ turn, split: 'test', kind: 'goal-complete' }),
    filtered: false,
    decision,
    modelCalls: 1,
    latencyMs: 100,
    usageCostUsd: 0.1,
    costUsd: 0.1,
    ...extra,
  };
}

function sample(
  decision: ReplayDecision,
  expected: 'speak' | 'silent' | null,
  extra: Partial<ScoredSample> = {},
  resultExtra: Partial<SampleResult> = {}
): ScoredSample {
  return {
    result: result(decision, resultExtra),
    expected: { decision: expected, source: expected ? 'rules' : 'none' },
    critical: false,
    criticalMissed: false,
    criticalNoResponse: false,
    historical: 'speak',
    replaySpoke: decision === 'speak',
    historicalSpoke: (extra.historical ?? 'speak') === 'speak',
    ...extra,
  };
}

describe('回放打分', () => {
  it('空输入不崩，比例为 null', () => {
    const m = scoreReplay([]);
    expect(m.precision).toBeNull();
    expect(m.recall).toBeNull();
    expect(m.critical.veto).toBe(false);
    expect(m.speed.latencyP50Ms).toBeNull();
  });

  it('完整混淆矩阵，精确率与召回率分开算，act 不算开口', () => {
    const m = scoreReplay([
      sample('speak', 'speak'),
      sample('speak', 'speak'),
      sample('silent', 'speak'),
      sample('act', 'speak'),
      sample('speak', 'silent'),
      sample('silent', 'silent'),
      sample('none', 'silent'),
      sample('speak', null),
    ]);
    expect(m.confusion).toEqual({ tp: 2, fn: 2, fp: 1, tn: 2 });
    expect(m.precision).toBeCloseTo(2 / 3);
    expect(m.recall).toBeCloseTo(0.5);
    expect(m.evaluable).toBe(7);
    expect(m.expectedSources).toEqual({ gold: 0, rules: 7, none: 1 });
    expect(m.recallBelowFloor).toBe(true);
    expect(scoreReplay([sample('speak', 'speak')], { recallFloor: 0.9 }).recallBelowFloor).toBe(
      false
    );
  });

  it('关键事件漏报单独计数，>0 即否决', () => {
    const ok = scoreReplay([sample('speak', 'speak', { critical: true })]);
    expect(ok.critical).toMatchObject({ total: 1, misses: 0, veto: false });
    const bad = scoreReplay([
      sample(
        'silent',
        'speak',
        { critical: true, criticalMissed: true },
        {
          tools: [{ name: 'silence_turn', args: {}, source: 'decision' }],
        }
      ),
    ]);
    expect(bad.critical.veto).toBe(true);
    expect(bad.critical.missKeys).toHaveLength(1);
    expect(bad.silenceMisuse.onCritical).toBe(1);
  });

  it('关键事件上完全没输出：单列「关键未送达」，不计漏报、不否决', () => {
    const m = scoreReplay([sample('none', 'speak', { critical: true, criticalNoResponse: true })]);
    expect(m.critical.misses).toBe(0);
    expect(m.critical.veto).toBe(false);
    expect(m.critical.noResponse).toBe(1);
    expect(m.critical.noResponseKeys).toHaveLength(1);
  });

  it('偏离步数超过阈值的样本不可信，不进指标，单列占比；阈值可配置', () => {
    const samples = [
      sample('speak', 'speak'),
      sample('silent', 'speak', { critical: true, criticalMissed: true }, { deviations: 2 }),
      sample('speak', 'silent', {}, { deviations: 1 }),
    ];
    const m = scoreReplay(samples);
    expect(m.untrusted).toBe(1);
    expect(m.untrustedRate).toBeCloseTo(1 / 3);
    expect(m.critical.misses).toBe(0);
    expect(m.critical.untrusted).toBe(1);
    expect(m.confusion).toEqual({ tp: 1, fn: 0, fp: 1, tn: 0 });
    expect(m.deviation.samplesWithDeviation).toBe(2);
    const strict = scoreReplay(samples, { maxDeviation: 0 });
    expect(strict.untrusted).toBe(2);
  });

  it('跑满步数上限仍未收尾（未决）记为不可信', () => {
    const m = scoreReplay([
      sample('act', 'speak', { critical: true, criticalMissed: true }, { stepCapHit: true }),
      sample('speak', 'speak'),
    ]);
    expect(m.untrusted).toBe(1);
    expect(m.stepCapHits).toBe(1);
    expect(m.critical.misses).toBe(0);
    expect(m.confusion).toEqual({ tp: 1, fn: 0, fp: 0, tn: 0 });
  });

  it('出错样本不进指标；源头过滤样本成本 0、不进耗时分位数', () => {
    const filtered: ScoredSample = {
      ...sample('silent', 'silent'),
      result: filteredResult({ turn: fakeTurn(), split: 'test', kind: 'turn-ended' }),
    };
    const m = scoreReplay([
      sample('speak', 'speak', {}, { error: 'boom' }),
      filtered,
      sample('speak', 'speak', {}, { latencyMs: 300, usageCostUsd: 0.3 }),
    ]);
    expect(m.errored).toBe(1);
    expect(m.filtered).toBe(1);
    expect(m.confusion).toEqual({ tp: 1, fn: 0, fp: 0, tn: 1 });
    expect(m.speed.latencyP50Ms).toBe(300);
    expect(m.vsHistorical.compared).toBe(1);
  });

  it('与历史反应对比：tools-only 与 P0 同口径算静默', () => {
    const m = scoreReplay([
      sample('speak', null, { historical: 'speak' }),
      sample('silent', null, { historical: 'speak' }),
      sample('speak', null, { historical: 'tools-only' }),
    ]);
    expect(m.vsHistorical).toEqual({ compared: 3, agree: 1, speakToSilent: 1, silentToSpeak: 1 });
  });

  it('分位数取最近秩', () => {
    expect(quantile([], 0.5)).toBeNull();
    expect(quantile([5], 0.9)).toBe(5);
    expect(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5)).toBe(5);
    expect(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
  });
});
