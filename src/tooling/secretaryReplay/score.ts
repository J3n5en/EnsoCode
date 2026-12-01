import type { Reaction } from '../secretaryAudit/types';
import type { Binary, ReplayDecision, SampleResult } from './types';

export const DEFAULT_MAX_DEVIATION = 1;
export const DEFAULT_RECALL_FLOOR = 0.9;

export interface Expectation {
  decision: Binary | null;
  source: 'gold' | 'rules' | 'none';
}

/** 一个回放样本连同它的「真值」：期望、是否关键事件、回放是否漏了关键事件、历史反应 */
export interface ScoredSample {
  result: SampleResult;
  expected: Expectation;
  critical: boolean;
  /** rules.assessCritical 对回放轨迹的判定：关键事件没让用户知道 */
  criticalMissed: boolean;
  /** 关键事件上回放完全没有输出（异常）：不计决策漏报、不否决，单列「关键未送达」 */
  criticalNoResponse: boolean;
  historical: Reaction;
  /** 回放是否让用户知道了（rules.reachedUser：最终文字，或调了 ask_user 等用户可见工具），与关键事件判定同口径 */
  replaySpoke: boolean;
  /** 历史回合是否让用户知道了（同上） */
  historicalSpoke: boolean;
}

/** 回放决策 → 回合反应，与抽取的 Reaction 同口径（P0 的「开口」= reaction speak） */
export function replayReaction(decision: ReplayDecision): Reaction {
  if (decision === 'speak') return 'speak';
  if (decision === 'silent') return 'silence';
  if (decision === 'act') return 'tools-only';
  return 'none';
}

export interface Confusion {
  /** 该开口且开口 */
  tp: number;
  /** 该开口却静默（漏报） */
  fn: number;
  /** 该静默却开口（误报） */
  fp: number;
  /** 该静默且静默 */
  tn: number;
}

export function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

export function fBeta(precision: number | null, recall: number | null, beta = 0.5): number | null {
  if (precision === null || recall === null) return null;
  const b2 = beta * beta;
  const denominator = b2 * precision + recall;
  return denominator > 0 ? ((1 + b2) * precision * recall) / denominator : 0;
}

/** 最近秩分位数：空输入为 null */
export function quantile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)));
  return sorted[rank - 1] as number;
}

export interface KindRow {
  kind: string;
  n: number;
  replaySpeak: number;
  expectedKnown: number;
  fn: number;
  fp: number;
}

export interface ReplayMetrics {
  samples: number;
  filtered: number;
  errored: number;
  errorKeys: string[];
  untrusted: number;
  /** 不可信样本占（未被源头过滤、未出错的）样本的比例 */
  untrustedRate: number | null;
  trusted: number;
  maxDeviation: number;
  expectedSources: { gold: number; rules: number; none: number };
  evaluable: number;
  confusion: Confusion;
  precision: number | null;
  recall: number | null;
  f05: number | null;
  recallFloor: number;
  recallBelowFloor: boolean;
  critical: {
    total: number;
    misses: number;
    missKeys: string[];
    /** 关键未送达（无输出异常） */
    noResponse: number;
    noResponseKeys: string[];
    untrusted: number;
    untrustedKeys: string[];
    veto: boolean;
  };
  silenceMisuse: { onCritical: number; withText: number };
  decisions: Record<ReplayDecision, number>;
  deviation: { samplesWithDeviation: number; rate: number | null; totalSteps: number };
  stubCalls: number;
  stepCapHits: number;
  vsHistorical: { compared: number; agree: number; speakToSilent: number; silentToSpeak: number };
  byKind: KindRow[];
  speed: { latencyP50Ms: number | null; latencyP90Ms: number | null };
  cost: {
    perSampleP50Usd: number | null;
    perSampleP90Usd: number | null;
    /** 本次运行实际花费（缓存命中不计） */
    spentUsd: number;
    /** 按 usage 折算的全部样本成本（含缓存命中），用于跨次对比 */
    usageUsd: number;
    modelCalls: number;
    cacheHits: number;
  };
}

export interface ScoreOptions {
  maxDeviation?: number;
  recallFloor?: number;
}

/** 不可信：偏离步数超过阈值，或跑满步数上限仍未决（副作用桩之后一直不收尾） */
export function isUntrusted(result: SampleResult, maxDeviation: number): boolean {
  return result.deviations > maxDeviation || result.stepCapHit;
}

export function scoreReplay(
  samples: readonly ScoredSample[],
  options: ScoreOptions = {}
): ReplayMetrics {
  const maxDeviation = options.maxDeviation ?? DEFAULT_MAX_DEVIATION;
  const recallFloor = options.recallFloor ?? DEFAULT_RECALL_FLOOR;
  const confusion: Confusion = { tp: 0, fn: 0, fp: 0, tn: 0 };
  const decisions: Record<ReplayDecision, number> = { silent: 0, speak: 0, act: 0, none: 0 };
  const expectedSources = { gold: 0, rules: 0, none: 0 };
  const critical = {
    total: 0,
    misses: 0,
    missKeys: [] as string[],
    noResponse: 0,
    noResponseKeys: [] as string[],
    untrusted: 0,
    untrustedKeys: [] as string[],
    veto: false,
  };
  const silenceMisuse = { onCritical: 0, withText: 0 };
  const vsHistorical = { compared: 0, agree: 0, speakToSilent: 0, silentToSpeak: 0 };
  const kinds = new Map<string, KindRow>();
  const errorKeys: string[] = [];
  let filtered = 0;
  let untrusted = 0;
  let trusted = 0;
  let considered = 0;
  let samplesWithDeviation = 0;
  let deviationSteps = 0;
  let stubCalls = 0;
  let stepCapHits = 0;
  const latencies: number[] = [];
  const costs: number[] = [];
  let spentUsd = 0;
  let usageUsd = 0;
  let modelCalls = 0;
  let cacheHits = 0;

  for (const sample of samples) {
    const result = sample.result;
    spentUsd += result.costUsd;
    usageUsd += result.usageCostUsd;
    modelCalls += result.modelCalls;
    cacheHits += result.cacheHits;
    stubCalls += result.stubCalls;
    if (result.filtered) filtered += 1;
    if (result.error) {
      errorKeys.push(result.key);
      continue;
    }
    if (!result.filtered) {
      considered += 1;
      latencies.push(result.latencyMs);
      costs.push(result.usageCostUsd);
      if (result.deviations > 0) samplesWithDeviation += 1;
      deviationSteps += result.deviations;
      if (result.stepCapHit) stepCapHits += 1;
    }
    if (isUntrusted(result, maxDeviation)) {
      untrusted += 1;
      if (sample.critical) {
        critical.untrusted += 1;
        critical.untrustedKeys.push(result.key);
      }
      continue;
    }
    trusted += 1;
    decisions[result.decision] += 1;
    const replay: Binary = sample.replaySpoke ? 'speak' : 'silent';
    const row = kinds.get(result.kind) ?? {
      kind: result.kind,
      n: 0,
      replaySpeak: 0,
      expectedKnown: 0,
      fn: 0,
      fp: 0,
    };
    kinds.set(result.kind, row);
    row.n += 1;
    if (replay === 'speak') row.replaySpeak += 1;
    const silencedByTool = result.tools.some((tool) => tool.source === 'decision');
    if (silencedByTool && result.finalText.trim()) silenceMisuse.withText += 1;
    expectedSources[sample.expected.source] += 1;
    if (sample.critical) {
      critical.total += 1;
      if (sample.criticalMissed) {
        critical.misses += 1;
        critical.missKeys.push(result.key);
        if (silencedByTool) silenceMisuse.onCritical += 1;
      }
      if (sample.criticalNoResponse) {
        critical.noResponse += 1;
        critical.noResponseKeys.push(result.key);
      }
    }
    if (!result.filtered) {
      const historical: Binary = sample.historicalSpoke ? 'speak' : 'silent';
      vsHistorical.compared += 1;
      if (historical === replay) vsHistorical.agree += 1;
      else if (historical === 'speak') vsHistorical.speakToSilent += 1;
      else vsHistorical.silentToSpeak += 1;
    }
    const expected = sample.expected.decision;
    if (expected === null) continue;
    row.expectedKnown += 1;
    if (expected === 'speak') {
      if (replay === 'speak') confusion.tp += 1;
      else {
        confusion.fn += 1;
        row.fn += 1;
      }
    } else if (replay === 'speak') {
      confusion.fp += 1;
      row.fp += 1;
    } else confusion.tn += 1;
  }
  critical.veto = critical.misses > 0;
  const precision = ratio(confusion.tp, confusion.tp + confusion.fp);
  const recall = ratio(confusion.tp, confusion.tp + confusion.fn);
  return {
    samples: samples.length,
    filtered,
    errored: errorKeys.length,
    errorKeys,
    untrusted,
    untrustedRate: ratio(untrusted, considered),
    trusted,
    maxDeviation,
    expectedSources,
    evaluable: confusion.tp + confusion.fn + confusion.fp + confusion.tn,
    confusion,
    precision,
    recall,
    f05: fBeta(precision, recall),
    recallFloor,
    recallBelowFloor: recall !== null && recall < recallFloor,
    critical,
    silenceMisuse,
    decisions,
    deviation: {
      samplesWithDeviation,
      rate: ratio(samplesWithDeviation, considered),
      totalSteps: deviationSteps,
    },
    stubCalls,
    stepCapHits,
    vsHistorical,
    byKind: [...kinds.values()].sort((a, b) => b.n - a.n || a.kind.localeCompare(b.kind)),
    speed: { latencyP50Ms: quantile(latencies, 0.5), latencyP90Ms: quantile(latencies, 0.9) },
    cost: {
      perSampleP50Usd: quantile(costs, 0.5),
      perSampleP90Usd: quantile(costs, 0.9),
      spentUsd,
      usageUsd,
      modelCalls,
      cacheHits,
    },
  };
}
