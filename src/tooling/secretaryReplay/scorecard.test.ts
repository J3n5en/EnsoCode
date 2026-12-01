import { describe, expect, it } from 'vitest';
import { scoreReplay } from './score';
import { compareScorecards, renderScorecardMarkdown, type Scorecard } from './scorecard';

function card(overrides: Partial<Scorecard> = {}): Scorecard {
  return {
    version: 1,
    runId: 'run-b',
    createdAt: '2026-12-02T00:00:00.000Z',
    tier: 'A',
    split: 'test',
    model: 'p/m',
    promptHashes: { default: ['abc'] },
    samples: 0,
    sampleSetHash: 'set1',
    hostFilter: null,
    options: { maxDeviation: 1, recallFloor: 0.9, historyTurns: 10, historyTokenLimit: 15000 },
    metrics: scoreReplay([]),
    compare: null,
    ...overrides,
  };
}

describe('成绩单', () => {
  it('关键事件漏报醒目标「否决」，召回率低于底线标红，说明段写明口径', () => {
    const metrics = scoreReplay([]);
    metrics.critical = {
      total: 3,
      misses: 1,
      missKeys: ['k1'],
      noResponse: 1,
      noResponseKeys: ['k2'],
      untrusted: 1,
      untrustedKeys: ['k3'],
      veto: true,
    };
    metrics.recall = 0.5;
    metrics.recallBelowFloor = true;
    const md = renderScorecardMarkdown(card({ metrics }));
    const top = md.split('\n').slice(0, 6).join('\n');
    expect(top).toContain('[否决]');
    expect(top).toContain('k1');
    expect(top).toContain('[关键未送达]');
    expect(top).toContain('k2');
    expect(top).toContain('[待核] 因偏离不可信、未计入的关键样本 1 条');
    expect(top).toContain('k3');
    expect(top).toContain('[低于底线]');
    expect(md).toContain('该开口却静默');
    expect(md).toContain('## 说明');
    expect(md).toMatch(/不可信/);
    expect(md).toMatch(/F0\.5（仅参考）/);
    expect(md).toMatch(/候选」，不参与期望/);
    expect(md).toMatch(/unsure 的一律交人工/);
    expect(md).toMatch(/误报方向.*漏报方向/);
  });

  it('没有漏报时不出现否决，但「因偏离未计入的关键样本」照常显示；候选规则列在概况里', () => {
    const md = renderScorecardMarkdown(
      card({
        options: {
          maxDeviation: 1,
          recallFloor: 0.9,
          historyTurns: 10,
          historyTokenLimit: 15000,
          candidateRules: ['failed-first-act'],
        },
      })
    );
    expect(md).not.toContain('[否决]');
    expect(md).not.toContain('[关键未送达]');
    expect(md).toContain('[待核] 因偏离不可信、未计入的关键样本 0 条');
    expect(md).toContain('| 候选规则（不进期望） | failed-first-act |');
  });

  it('与上一次运行对比列出变化量，标出样本集或提示变化', () => {
    const before = card({ runId: 'run-a' });
    before.metrics.precision = 0.8;
    const after = card({ sampleSetHash: 'set2', promptHashes: { default: ['def'] } });
    after.metrics.precision = 0.9;
    const cmp = compareScorecards(after, before);
    expect(cmp.runId).toBe('run-a');
    expect(cmp.sameSampleSet).toBe(false);
    expect(cmp.samePrompt).toBe(false);
    expect(cmp.deltas.find((d) => d.metric === 'precision')?.delta).toBeCloseTo(0.1);
    expect(cmp.deltas.find((d) => d.metric === 'recall')?.delta).toBeNull();
    const md = renderScorecardMarkdown({ ...after, compare: cmp });
    expect(md).toContain('对比上次运行 run-a');
    expect(md).toContain('+0.100');
  });
});
