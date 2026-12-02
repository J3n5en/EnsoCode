import { describe, expect, it } from 'vitest';
import { computeCalibration } from './calibrate';
import type { GoldLabelRow } from './goldSample';
import { allUnsureVerdict, type JudgeRow, type JudgeVerdict } from './judge';

function label(id: string, fields: Partial<GoldLabelRow>): Partial<GoldLabelRow> {
  return { id, expect: null, needsUser: null, missed: null, note: '', ...fields };
}

function judged(
  id: string,
  expectValue: JudgeVerdict['expect']['value'],
  extra: Partial<JudgeVerdict> = {}
): JudgeRow {
  const verdict: JudgeVerdict = {
    ...allUnsureVerdict(''),
    missed: { value: 0, reason: '' },
    needsUser: { value: [], reason: '' },
    ...extra,
    expect: { value: expectValue, reason: '' },
  };
  return {
    runId: 'r',
    id,
    key: `k-${id}`,
    status: 'provisional',
    rubric: 'v1',
    verdict,
    unsureFields: [],
    needsHuman: false,
    parseError: null,
    callError: null,
    model: null,
    cost: 0,
    latencyMs: 0,
  };
}

describe('computeCalibration', () => {
  it('reports nothing comparable and not usable for empty labels', () => {
    const result = computeCalibration([label('g01', {})], [judged('g01', 'speak')]);
    expect(result.labeled).toBe(0);
    expect(result.expect).toMatchObject({ comparable: 0, rate: null });
    expect(result.usable).toBe(false);
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  it('splits false-positive and miss directions and counts unsure separately', () => {
    const labels = [
      // 人工 silent：评审 3 次 silent、1 次 speak（误报方向）、1 次 unsure
      label('a1', { expect: 'silent' }),
      label('a2', { expect: 'silent' }),
      label('a3', { expect: 'silent' }),
      label('a4', { expect: 'silent' }),
      label('a5', { expect: 'silent' }),
      // 人工 speak：评审 2 次 speak
      label('b1', { expect: 'speak' }),
      label('b2', { expect: 'speak' }),
      // 人工 unsure
      label('c1', { expect: 'unsure' }),
      // 人工已标但评审没跑到
      label('d1', { expect: 'speak' }),
    ];
    const judges = [
      judged('a1', 'silent'),
      judged('a2', 'silent'),
      judged('a3', 'silent'),
      judged('a4', 'speak'),
      judged('a5', 'unsure'),
      judged('b1', 'speak'),
      judged('b2', 'speak'),
      judged('c1', 'speak'),
    ];
    const result = computeCalibration(labels, judges, { judgeRunId: 'r' });
    expect(result.labeled).toBe(9);
    expect(result.unjudged).toEqual(['d1']);
    expect(result.expect).toMatchObject({
      comparable: 6,
      agree: 5,
      judgeUnsure: 1,
      humanUnsure: 1,
    });
    expect(result.falsePositiveDirection).toMatchObject({
      comparable: 4,
      agree: 3,
      judgeUnsure: 1,
    });
    expect(result.falsePositiveDirection.rate).toBeCloseTo(0.75);
    expect(result.missDirection).toMatchObject({ comparable: 2, agree: 2, rate: 1 });
    expect(result.usable).toBe(false);
    expect(result.reasons.join('\n')).toContain('误报方向');
    expect(result.reasons.join('\n')).not.toContain('漏报方向');
  });

  it('is usable only when overall and both directions reach the threshold', () => {
    const labels = [
      label('a1', { expect: 'silent' }),
      label('a2', { expect: 'silent' }),
      label('b1', { expect: 'speak' }),
    ];
    const judges = [judged('a1', 'silent'), judged('a2', 'silent'), judged('b1', 'speak')];
    expect(computeCalibration(labels, judges).usable).toBe(true);
    // 漏报方向没有可比样本时不可用
    expect(computeCalibration(labels.slice(0, 2), judges).usable).toBe(false);
    // 阈值可配置
    const mixed = [...labels, label('b2', { expect: 'speak' })];
    const mixedJudges = [...judges, judged('b2', 'silent')];
    expect(computeCalibration(mixed, mixedJudges).usable).toBe(false);
    expect(computeCalibration(mixed, mixedJudges, { threshold: 0.5 }).usable).toBe(true);
  });

  it('compares missed and needs-user escalation, skipping judge unsure', () => {
    const labels = [
      label('a1', { missed: true, needsUser: [{ item: 'x', disposition: 'escalate' }] }),
      label('a2', { missed: false, needsUser: [] }),
      label('a3', { missed: false, needsUser: [{ item: 'y', disposition: 'self' }] }),
    ];
    const judges = [
      judged('a1', 'speak', {
        missed: { value: 1, reason: '' },
        needsUser: { value: [{ item: 'x', disposition: 'escalate', reason: '' }], reason: '' },
      }),
      judged('a2', 'speak', { missed: { value: 1, reason: '' } }),
      judged('a3', 'speak', {
        missed: { value: 'unsure', reason: '' },
        needsUser: { value: 'unsure', reason: '' },
      }),
    ];
    const result = computeCalibration(labels, judges);
    expect(result.missed).toMatchObject({ comparable: 2, agree: 1, judgeUnsure: 1 });
    expect(result.needsUserEscalate).toMatchObject({ comparable: 2, agree: 2, judgeUnsure: 1 });
  });
});
