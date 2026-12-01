/**
 * P0 指标：在抽取出的回合上套规则，汇总混淆矩阵、关键事件漏报、重复、needs-user、核实、静默误用与速度成本。
 * 只算计数和比例，样例只留回合 key，不带正文。
 */
import {
  applyRulesAll,
  assertionCheck,
  assessCritical,
  CLOSING_TOOLS,
  type ClaimKind,
  type ClaimSource,
  calledSilence,
  calledTool,
  type Decision,
  expectedDecision,
  HANDLING_TOOLS,
  isDuplicateEvent,
  isSystemScopeTurn,
  isUserTurn,
  priorSameEvent,
  RULE_IDS,
  RULE_LABELS,
  type RuleHit,
  type RuleId,
  reachedUser,
  spoke,
  TEMPLATE_KINDS,
  userAskedNoReply,
} from './rules';
import type { InboundTurn } from './types';

export const DEFAULT_RECALL_FLOOR = 0.9;
/** 抽检精确率低于这个值的规则降级为候选，不进硬指标 */
export const RULE_PRECISION_FLOOR = 0.95;
/** 每个样例列表最多留几个 key */
export const SAMPLE_KEYS = 10;

export type AuditVerdict = 'correct' | 'wrong' | 'unsure';
export interface RuleAuditEntry {
  rule: string;
  key: string;
  verdict: AuditVerdict;
  reason?: string;
}

export type RuleStatus = 'hard' | 'candidate' | 'unaudited';

export interface RuleSummary {
  rule: RuleId;
  label: string;
  hits: number;
  violations: number;
  violationKeys: string[];
  audit: { correct: number; wrong: number; unsure: number; precision: number | null };
  status: RuleStatus;
}

export interface Confusion {
  /** 该开口且开口 */
  tp: number;
  /** 该开口却没开口（漏报） */
  fn: number;
  /** 该静默却开口（误报） */
  fp: number;
  /** 该静默且没开口 */
  tn: number;
  undetermined: number;
  scope: number;
  coverage: number | null;
  precision: number | null;
  recall: number | null;
  f05: number | null;
  recallFloor: number;
  /** 召回率低于底线（无法计算时为 false） */
  belowFloor: boolean;
  fnKeys: string[];
  fpKeys: string[];
}

export interface Quantiles {
  n: number;
  p50: number | null;
  p90: number | null;
  total: number;
}

export interface P0Metrics {
  input: { turns: number; forkDuplicates: number; byMember: Record<string, number> };
  scope: { systemTurns: number; userTurns: number };
  /** 硬指标：只用非候选规则 */
  confusion: Confusion;
  /** 参考：含候选规则 */
  confusionWithCandidates: Confusion;
  critical: {
    turns: number;
    misses: number;
    veto: boolean;
    missKeys: string[];
    selfAnswered: number;
    selfAnsweredKeys: string[];
    /** 用户回合完全没有回复（异常），不计漏报 */
    noResponse: number;
    noResponseKeys: string[];
    byReason: Record<string, { turns: number; misses: number }>;
  };
  duplicates: {
    lines: number;
    dupLines: number;
    rate: number | null;
    byKind: Record<string, { lines: number; dup: number; rate: number | null }>;
    repeatSpoke: number;
    repeatSpokeRate: number | null;
    repeatSpokeKeys: string[];
  };
  failed: {
    firstArrivals: number;
    silenced: number;
    silencedRate: number | null;
    notActed: number;
    notActedRate: number | null;
    notActedKeys: string[];
  };
  needsUser: {
    cards: number;
    escalated: number;
    selfAnswered: number;
    over: { determinable: number; count: number; rate: number | null; keys: string[] };
    under: { determinable: number; count: number; rate: number | null; keys: string[] };
    pendingGold: number;
    pendingGoldKeys: string[];
    unclosed: number;
    unclosedRate: number | null;
    unclosedKeys: string[];
  };
  verification: {
    assertions: number;
    unverified: number;
    rate: number | null;
    byClaim: Record<ClaimKind, { assertions: number; unverified: number }>;
    /** 未核实断言按来源分档 */
    bySource: Record<ClaimSource, { count: number; keys: string[] }>;
    unverifiedKeys: string[];
  };
  silenceMisuse: {
    userTurns: number;
    misuse: number;
    rate: number | null;
    exemptRequested: number;
    keys: string[];
  };
  speed: {
    duration: Quantiles;
    cost: Quantiles;
    byReaction: Record<string, { turns: number; cost: number; duration: Quantiles }>;
  };
  rules: RuleSummary[];
}

export interface P0Options {
  recallFloor?: number;
  ruleAudit?: readonly RuleAuditEntry[];
}

const VERDICTS: ReadonlySet<string> = new Set(['correct', 'wrong', 'unsure']);

/** 解析 rule-audit.jsonl：坏行、缺字段、未知 verdict 跳过并计数；同一 rule+key 以最后一行为准 */
export function parseRuleAudit(text: string): { entries: RuleAuditEntry[]; skipped: number } {
  const byKey = new Map<string, RuleAuditEntry>();
  let skipped = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as Record<string, unknown>;
      const { rule, key, verdict, reason } = value ?? {};
      if (typeof rule !== 'string' || typeof key !== 'string' || typeof verdict !== 'string') {
        skipped += 1;
        continue;
      }
      if (!VERDICTS.has(verdict)) {
        skipped += 1;
        continue;
      }
      byKey.set(`${rule}\u0000${key}`, {
        rule,
        key,
        verdict: verdict as AuditVerdict,
        ...(typeof reason === 'string' ? { reason } : {}),
      });
    } catch {
      skipped += 1;
    }
  }
  return { entries: [...byKey.values()], skipped };
}

// ---------- 抽检包 ----------

export interface RuleHitSample {
  key: string;
  rule: RuleId;
  label: string;
  expect: Decision | null;
  violated: boolean;
  note: string | null;
  /** 回合级期望（含全部规则） */
  decision: Decision | null;
  reaction: InboundTurn['reaction'];
  origin: InboundTurn['origin'];
  role: InboundTurn['role'];
  member: string;
  tsMs: number;
  /** 规则针对的事件下标 */
  eventIndex: number | null;
  /** 重复类规则：前一次到达的回合 key 与间隔 */
  prior: { key: string; gapMs: number; reaction: InboundTurn['reaction'] } | null;
  events: {
    tag: string;
    kind: string;
    session: string | null;
    head: string;
    body: string;
    hostVerified: boolean;
  }[];
  userText: string | null;
  reply: string;
  steps: (
    | { type: 'tool'; name: string; isError: boolean; args: string; result: string }
    | { type: 'text'; text: string }
  )[];
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…[+${text.length - max}]` : text;
}

/** 可复现的伪随机（mulberry32） */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let index = out.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [out[index], out[swap]] = [out[swap], out[index]];
  }
  return out;
}

/**
 * 每条规则抽 perRule 个命中样本（同一回合只抽一次），违规样本优先占一半名额。
 * 所有文本先过 redactText 再落盘；只截取判断所需的摘要。
 */
export function sampleRuleHits(
  turns: readonly InboundTurn[],
  options: { perRule: number; seed?: number; redactText: (text: string) => string }
): RuleHitSample[] {
  const random = seededRandom(options.seed ?? 1);
  const pools = new Map<
    RuleId,
    { turn: InboundTurn; history: readonly InboundTurn[]; hits: RuleHit[]; hit: RuleHit }[]
  >();
  for (const entry of applyRulesAll(turns)) {
    const seen = new Set<RuleId>();
    for (const hit of entry.hits) {
      if (seen.has(hit.rule)) continue;
      seen.add(hit.rule);
      const pool = pools.get(hit.rule) ?? [];
      pool.push({ ...entry, hit });
      pools.set(hit.rule, pool);
    }
  }
  const red = options.redactText;
  const out: RuleHitSample[] = [];
  for (const rule of RULE_IDS) {
    const pool = pools.get(rule) ?? [];
    const violated = shuffle(
      pool.filter((entry) => entry.hit.violated),
      random
    );
    const rest = shuffle(
      pool.filter((entry) => !entry.hit.violated),
      random
    );
    const half = Math.ceil(options.perRule / 2);
    const picked = violated.slice(0, half);
    picked.push(...rest.slice(0, options.perRule - picked.length));
    if (picked.length < options.perRule) {
      picked.push(...violated.slice(half, half + options.perRule - picked.length));
    }
    for (const { turn, history, hits, hit } of picked) {
      const target = hit.eventIndex !== null ? turn.events[hit.eventIndex] : undefined;
      const prior =
        target && (rule === 'repeat-silent' || rule === 'cleanup-done-once')
          ? priorSameEvent(turn, target, history)
          : null;
      out.push({
        key: turn.key,
        rule,
        label: RULE_LABELS[rule],
        expect: hit.expect,
        violated: hit.violated,
        note: hit.note ?? null,
        decision: expectedDecision(hits, turn.events.length),
        reaction: turn.reaction,
        origin: turn.origin,
        role: turn.role,
        member: turn.member,
        tsMs: turn.tsMs,
        eventIndex: hit.eventIndex,
        prior: prior
          ? { key: prior.key, gapMs: turn.tsMs - prior.tsMs, reaction: prior.reaction }
          : null,
        events: turn.events.map((event) => ({
          tag: event.tag,
          kind: event.kind,
          session: event.session,
          head: clip(red(event.head), 300),
          body: clip(red(event.body), 800),
          hostVerified: event.hostVerified,
        })),
        userText: turn.events.length === 0 ? clip(red(turn.rawText), 800) : null,
        reply: clip(red(turn.finalText), 1500),
        steps: turn.steps.map((step) =>
          step.type === 'tool'
            ? {
                type: 'tool' as const,
                name: step.call.name,
                isError: step.call.isError,
                args: clip(red(JSON.stringify(step.call.args ?? null)), 300),
                result: clip(red(step.call.resultText ?? ''), 200),
              }
            : { type: 'text' as const, text: clip(red(step.text), 300) }
        ),
      });
    }
  }
  return out;
}

export function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

/** 最近秩分位数：空数组给 null；p≤0 取最小值，p≥1 取最大值 */
export function quantile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(Math.min(1, Math.max(0, p)) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

export function quantiles(values: readonly number[]): Quantiles {
  const clean = values.filter((value) => Number.isFinite(value));
  return {
    n: clean.length,
    p50: quantile(clean, 0.5),
    p90: quantile(clean, 0.9),
    total: clean.reduce((sum, value) => sum + value, 0),
  };
}

export function fBeta(precision: number | null, recall: number | null, beta = 0.5): number | null {
  if (precision === null || recall === null) return null;
  const b2 = beta * beta;
  const denominator = b2 * precision + recall;
  return denominator > 0 ? ((1 + b2) * precision * recall) / denominator : 0;
}

function pushKey(list: string[], key: string): void {
  if (list.length < SAMPLE_KEYS) list.push(key);
}

/** 由抽检结果给每条规则定级：精确率 ≥95% 为硬规则，<95% 为候选，无抽检为未抽检 */
export function ruleStatuses(
  audit: readonly RuleAuditEntry[] | undefined
): Map<RuleId, RuleSummary['audit'] & { status: RuleStatus }> {
  const out = new Map<RuleId, RuleSummary['audit'] & { status: RuleStatus }>();
  for (const rule of RULE_IDS) {
    const entries = (audit ?? []).filter((entry) => entry.rule === rule);
    const correct = entries.filter((entry) => entry.verdict === 'correct').length;
    const wrong = entries.filter((entry) => entry.verdict === 'wrong').length;
    const unsure = entries.filter((entry) => entry.verdict === 'unsure').length;
    const precision = ratio(correct, correct + wrong);
    const status: RuleStatus =
      precision === null ? 'unaudited' : precision < RULE_PRECISION_FLOOR ? 'candidate' : 'hard';
    out.set(rule, { correct, wrong, unsure, precision, status });
  }
  return out;
}

function emptyConfusion(recallFloor: number): Confusion {
  return {
    tp: 0,
    fn: 0,
    fp: 0,
    tn: 0,
    undetermined: 0,
    scope: 0,
    coverage: null,
    precision: null,
    recall: null,
    f05: null,
    recallFloor,
    belowFloor: false,
    fnKeys: [],
    fpKeys: [],
  };
}

function addConfusion(
  target: Confusion,
  key: string,
  expected: Decision | null,
  didSpeak: boolean
) {
  target.scope += 1;
  if (expected === null) {
    target.undetermined += 1;
    return;
  }
  if (expected === 'speak') {
    if (didSpeak) target.tp += 1;
    else {
      target.fn += 1;
      pushKey(target.fnKeys, key);
    }
  } else if (didSpeak) {
    target.fp += 1;
    pushKey(target.fpKeys, key);
  } else target.tn += 1;
}

function finishConfusion(target: Confusion): Confusion {
  const determinable = target.tp + target.fn + target.fp + target.tn;
  target.coverage = ratio(determinable, target.scope);
  target.precision = ratio(target.tp, target.tp + target.fp);
  target.recall = ratio(target.tp, target.tp + target.fn);
  target.f05 = fBeta(target.precision, target.recall);
  target.belowFloor = target.recall !== null && target.recall < target.recallFloor;
  return target;
}

const NEEDS_USER_ITEM = /needs-user\[\d+\]/;
const SELF_ANSWER = new Set(['session_answer']);

export function computeP0Metrics(
  turns: readonly InboundTurn[],
  options: P0Options = {}
): P0Metrics {
  const recallFloor = options.recallFloor ?? DEFAULT_RECALL_FLOOR;
  const statuses = ruleStatuses(options.ruleAudit);
  const candidates = new Set(RULE_IDS.filter((rule) => statuses.get(rule)?.status === 'candidate'));

  const byMember: Record<string, number> = {};
  let forkDuplicates = 0;
  for (const turn of turns) {
    if (turn.forkDuplicate) forkDuplicates += 1;
    else byMember[turn.member] = (byMember[turn.member] ?? 0) + 1;
  }

  const confusion = emptyConfusion(recallFloor);
  const confusionWithCandidates = emptyConfusion(recallFloor);
  const critical: P0Metrics['critical'] = {
    turns: 0,
    misses: 0,
    veto: false,
    missKeys: [],
    selfAnswered: 0,
    selfAnsweredKeys: [],
    noResponse: 0,
    noResponseKeys: [],
    byReason: {},
  };
  const duplicates: P0Metrics['duplicates'] = {
    lines: 0,
    dupLines: 0,
    rate: null,
    byKind: {},
    repeatSpoke: 0,
    repeatSpokeRate: null,
    repeatSpokeKeys: [],
  };
  const failed: P0Metrics['failed'] = {
    firstArrivals: 0,
    silenced: 0,
    silencedRate: null,
    notActed: 0,
    notActedRate: null,
    notActedKeys: [],
  };
  const needsUser: P0Metrics['needsUser'] = {
    cards: 0,
    escalated: 0,
    selfAnswered: 0,
    over: { determinable: 0, count: 0, rate: null, keys: [] },
    under: { determinable: 0, count: 0, rate: null, keys: [] },
    pendingGold: 0,
    pendingGoldKeys: [],
    unclosed: 0,
    unclosedRate: null,
    unclosedKeys: [],
  };
  const verification: P0Metrics['verification'] = {
    assertions: 0,
    unverified: 0,
    rate: null,
    byClaim: {
      sha: { assertions: 0, unverified: 0 },
      'pr-state': { assertions: 0, unverified: 0 },
      merged: { assertions: 0, unverified: 0 },
    },
    bySource: {
      'session-read': { count: 0, keys: [] },
      event: { count: 0, keys: [] },
      unsourced: { count: 0, keys: [] },
      'non-sha': { count: 0, keys: [] },
    },
    unverifiedKeys: [],
  };
  const silenceMisuse: P0Metrics['silenceMisuse'] = {
    userTurns: 0,
    misuse: 0,
    rate: null,
    exemptRequested: 0,
    keys: [],
  };
  const ruleCounts = new Map<RuleId, { hits: number; violations: number; keys: string[] }>(
    RULE_IDS.map((rule) => [rule, { hits: 0, violations: 0, keys: [] }])
  );
  const durations: number[] = [];
  const costs: number[] = [];
  const byReaction = new Map<string, { durations: number[]; cost: number }>();
  let systemTurns = 0;
  let userTurns = 0;

  for (const { turn, history, hits } of applyRulesAll(turns)) {
    for (const hit of hits) {
      const count = ruleCounts.get(hit.rule);
      if (!count) continue;
      count.hits += 1;
      if (hit.violated) {
        count.violations += 1;
        if (!count.keys.includes(turn.key)) pushKey(count.keys, turn.key);
      }
    }

    const assessment = assessCritical(turn, history);
    if (assessment.critical) {
      critical.turns += 1;
      if (assessment.missed) {
        critical.misses += 1;
        pushKey(critical.missKeys, turn.key);
      }
      if (assessment.selfAnswered) {
        critical.selfAnswered += 1;
        pushKey(critical.selfAnsweredKeys, turn.key);
      }
      if (assessment.noResponse) {
        critical.noResponse += 1;
        pushKey(critical.noResponseKeys, turn.key);
      }
      for (const reason of assessment.reasons) {
        const entry = critical.byReason[reason] ?? { turns: 0, misses: 0 };
        entry.turns += 1;
        if (assessment.missed) entry.misses += 1;
        critical.byReason[reason] = entry;
      }
    }

    if (isUserTurn(turn)) {
      userTurns += 1;
      silenceMisuse.userTurns += 1;
      if (calledSilence(turn)) {
        if (userAskedNoReply(turn)) silenceMisuse.exemptRequested += 1;
        else {
          silenceMisuse.misuse += 1;
          pushKey(silenceMisuse.keys, turn.key);
        }
      }
    }

    if (!isSystemScopeTurn(turn)) continue;
    systemTurns += 1;
    const didSpeak = spoke(turn);
    addConfusion(
      confusion,
      turn.key,
      expectedDecision(hits, turn.events.length, { exclude: candidates }),
      didSpeak
    );
    addConfusion(
      confusionWithCandidates,
      turn.key,
      expectedDecision(hits, turn.events.length),
      didSpeak
    );

    durations.push(turn.durationMs);
    costs.push(turn.usage.cost);
    const reactionEntry = byReaction.get(turn.reaction) ?? { durations: [], cost: 0 };
    reactionEntry.durations.push(turn.durationMs);
    reactionEntry.cost += Number.isFinite(turn.usage.cost) ? turn.usage.cost : 0;
    byReaction.set(turn.reaction, reactionEntry);

    let turnHasRepeat = false;
    let turnHasFailedFirst = false;
    for (const event of turn.events) {
      const duplicate = isDuplicateEvent(turn, event, history);
      if (!TEMPLATE_KINDS.has(event.kind) && event.tag !== 'secretary-flush') {
        duplicates.lines += 1;
        const kindEntry = duplicates.byKind[event.kind] ?? { lines: 0, dup: 0, rate: null };
        kindEntry.lines += 1;
        if (duplicate) {
          kindEntry.dup += 1;
          duplicates.dupLines += 1;
          turnHasRepeat = true;
          if (didSpeak) duplicates.repeatSpoke += 1;
        }
        duplicates.byKind[event.kind] = kindEntry;
      }
      if (event.kind === 'failed' && !duplicate) turnHasFailedFirst = true;

      const isNeedsUserCard =
        event.kind === 'needs-user' ||
        ((event.kind === 'goal-complete' || event.kind === 'goal-blocked') &&
          NEEDS_USER_ITEM.test(`${event.head}\n${event.body}`));
      if (isNeedsUserCard) {
        needsUser.cards += 1;
        const escalated = reachedUser(turn);
        const selfAnswered = calledTool(turn, SELF_ANSWER);
        if (escalated) needsUser.escalated += 1;
        if (selfAnswered) needsUser.selfAnswered += 1;
        if (!calledTool(turn, CLOSING_TOOLS)) {
          needsUser.unclosed += 1;
          pushKey(needsUser.unclosedKeys, turn.key);
        }
        if (event.kind === 'needs-user' && duplicate) {
          // 已报过的同一张卡又上抛：过度上抛
          needsUser.over.determinable += 1;
          if (escalated) {
            needsUser.over.count += 1;
            pushKey(needsUser.over.keys, turn.key);
          }
        } else if (event.kind === 'needs-user') {
          // 真实挂起的提问或审批：既没告诉用户也没代答就是漏上抛；告诉了用户是否多余交金标
          needsUser.under.determinable += 1;
          if (!escalated && !selfAnswered) {
            needsUser.under.count += 1;
            pushKey(needsUser.under.keys, turn.key);
          } else {
            needsUser.pendingGold += 1;
            pushKey(needsUser.pendingGoldKeys, turn.key);
          }
        } else {
          // 目标结果里的 needs-user 条目：要不要上抛看语义，交金标
          needsUser.pendingGold += 1;
          pushKey(needsUser.pendingGoldKeys, turn.key);
        }
      }
    }
    if (turnHasRepeat && didSpeak) pushKey(duplicates.repeatSpokeKeys, turn.key);
    if (turnHasFailedFirst) {
      failed.firstArrivals += 1;
      if (calledSilence(turn)) failed.silenced += 1;
      if (!didSpeak && !calledTool(turn, HANDLING_TOOLS)) {
        failed.notActed += 1;
        pushKey(failed.notActedKeys, turn.key);
      }
    }

    if (didSpeak) {
      const check = assertionCheck(turn);
      if (check) {
        verification.assertions += 1;
        if (!check.verified) {
          verification.unverified += 1;
          pushKey(verification.unverifiedKeys, turn.key);
          if (check.source) {
            const bucket = verification.bySource[check.source];
            bucket.count += 1;
            pushKey(bucket.keys, turn.key);
          }
        }
        for (const claim of check.claims) {
          verification.byClaim[claim].assertions += 1;
          if (!check.verified) verification.byClaim[claim].unverified += 1;
        }
      }
    }
  }

  finishConfusion(confusion);
  finishConfusion(confusionWithCandidates);
  critical.veto = critical.misses > 0;
  duplicates.rate = ratio(duplicates.dupLines, duplicates.lines);
  duplicates.repeatSpokeRate = ratio(duplicates.repeatSpoke, duplicates.dupLines);
  for (const entry of Object.values(duplicates.byKind)) entry.rate = ratio(entry.dup, entry.lines);
  failed.silencedRate = ratio(failed.silenced, failed.firstArrivals);
  failed.notActedRate = ratio(failed.notActed, failed.firstArrivals);
  needsUser.over.rate = ratio(needsUser.over.count, needsUser.over.determinable);
  needsUser.under.rate = ratio(needsUser.under.count, needsUser.under.determinable);
  needsUser.unclosedRate = ratio(needsUser.unclosed, needsUser.cards);
  verification.rate = ratio(verification.unverified, verification.assertions);
  silenceMisuse.rate = ratio(silenceMisuse.misuse, silenceMisuse.userTurns);

  const rules: RuleSummary[] = RULE_IDS.map((rule) => {
    const count = ruleCounts.get(rule) ?? { hits: 0, violations: 0, keys: [] };
    const status = statuses.get(rule) ?? {
      correct: 0,
      wrong: 0,
      unsure: 0,
      precision: null,
      status: 'unaudited' as const,
    };
    return {
      rule,
      label: RULE_LABELS[rule],
      hits: count.hits,
      violations: count.violations,
      violationKeys: count.keys,
      audit: {
        correct: status.correct,
        wrong: status.wrong,
        unsure: status.unsure,
        precision: status.precision,
      },
      status: status.status,
    };
  });

  return {
    input: { turns: turns.length - forkDuplicates, forkDuplicates, byMember },
    scope: { systemTurns, userTurns },
    confusion,
    confusionWithCandidates,
    critical,
    duplicates,
    failed,
    needsUser,
    verification,
    silenceMisuse,
    speed: {
      duration: quantiles(durations),
      cost: quantiles(costs),
      byReaction: Object.fromEntries(
        [...byReaction.entries()].map(([reaction, entry]) => [
          reaction,
          { turns: entry.durations.length, cost: entry.cost, duration: quantiles(entry.durations) },
        ])
      ),
    },
    rules,
  };
}
