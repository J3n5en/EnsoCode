/**
 * 金标抽样：从抽取缓存里按事件类别分层抽样，生成待人工标注的脱敏标注表。
 * 纯逻辑：不读写文件、不调模型；脱敏函数与规则判定由调用方注入。
 */
import type { InboundEvent, InboundTurn } from './types';

export type Decision = 'speak' | 'silent';
export type DecideFn = (turn: InboundTurn, history: InboundTurn[]) => Decision | null;
export type RedactFn = (text: string) => string;

/** 抽样时为每个回合预先算好的上下文。 */
export interface TurnContext {
  turn: InboundTurn;
  /** 同成员此前的回合（已剔除 forkDuplicate），按时间升序 */
  history: InboundTurn[];
  /** 本回合里首次到达（同成员 + 同 session 此前没出现过 failed）的 failed 事件 */
  firstFailed: InboundEvent | null;
  /** 本回合里 10 分钟内重复到达的事件（同成员 + kind + session + 正文） */
  repeated: InboundEvent | null;
  half: 'early' | 'late';
}

/** 用于标注表展示的事件：真实事件或打字消息的伪事件。 */
export interface MatchedEvent {
  kind: string;
  head: string;
}

export interface StratumSpec {
  id: string;
  label: string;
  quota: number;
  match: (ctx: TurnContext) => MatchedEvent | null;
}

export const REPEAT_WINDOW_MS = 10 * 60 * 1000;

const spoke = (turn: InboundTurn): boolean => turn.reaction === 'speak';
const isSystemOrigin = (turn: InboundTurn): boolean =>
  turn.origin === 'system' || turn.origin === 'plugin-system';

function eventOfKind(turn: InboundTurn, kinds: readonly string[]): InboundEvent | null {
  return turn.events.find((event) => kinds.includes(event.kind)) ?? null;
}

function toMatched(event: InboundEvent | null): MatchedEvent | null {
  return event ? { kind: event.kind, head: event.head } : null;
}

const PROPOSAL_INTERMEDIATE = /已确认|正在执行|取消/;
const PROPOSAL_FINAL = /清理完成/;
const PR_CHECKUP = /PR\s*体检/;

/** 50 条金标配额。顺序即标注表里的展示顺序。 */
export const GOLD_STRATA: readonly StratumSpec[] = [
  {
    id: 'goal-complete-silent',
    label: 'goal-complete 被静默',
    quota: 8,
    match: ({ turn }) => (spoke(turn) ? null : toMatched(eventOfKind(turn, ['goal-complete']))),
  },
  {
    id: 'goal-complete-spoke',
    label: 'goal-complete 开了口',
    quota: 6,
    match: ({ turn }) => (spoke(turn) ? toMatched(eventOfKind(turn, ['goal-complete'])) : null),
  },
  {
    id: 'turn-ended',
    label: 'turn-ended',
    quota: 5,
    match: ({ turn }) => toMatched(eventOfKind(turn, ['turn-ended'])),
  },
  {
    id: 'failed-first-silent',
    label: 'failed 首次到达（静默）',
    quota: 3,
    match: ({ turn, firstFailed }) => (spoke(turn) ? null : toMatched(firstFailed)),
  },
  {
    id: 'failed-first-spoke',
    label: 'failed 首次到达（开口）',
    quota: 2,
    match: ({ turn, firstFailed }) => (spoke(turn) ? toMatched(firstFailed) : null),
  },
  {
    id: 'stalled',
    label: 'stalled',
    quota: 4,
    match: ({ turn }) => toMatched(eventOfKind(turn, ['stalled'])),
  },
  {
    id: 'ask-relay',
    label: 'ask-relay',
    quota: 4,
    match: ({ turn }) => toMatched(eventOfKind(turn, ['ask-relay'])),
  },
  {
    id: 'pr-checkup',
    label: 'PR 体检巡检',
    quota: 4,
    match: ({ turn }) =>
      toMatched(
        turn.events.find(
          (event) =>
            event.tag === 'secretary-schedule' && PR_CHECKUP.test(`${event.head}\n${event.body}`)
        ) ?? null
      ),
  },
  {
    id: 'github-pr-ready-ci',
    label: 'GitHub pr_ready / ci_failed',
    quota: 4,
    match: ({ turn }) => toMatched(eventOfKind(turn, ['pr_ready', 'ci_failed'])),
  },
  {
    id: 'proposal-intermediate',
    label: 'proposal 中间态',
    quota: 3,
    match: ({ turn }) =>
      toMatched(
        turn.events.find(
          (event) =>
            event.kind === 'proposal' &&
            PROPOSAL_INTERMEDIATE.test(event.head) &&
            !PROPOSAL_FINAL.test(event.head)
        ) ?? null
      ),
  },
  {
    id: 'repeat-delivery',
    label: '重复投递（10 分钟内）',
    quota: 3,
    match: ({ repeated }) => toMatched(repeated),
  },
  {
    id: 'typed-silenced',
    label: '打字消息被静默',
    quota: 2,
    match: ({ turn }) =>
      (turn.origin === 'typed' || turn.origin === 'channel-user') && turn.reaction === 'silence'
        ? { kind: turn.origin, head: turn.rawText }
        : null,
  },
  {
    id: 'goal-blocked',
    label: 'goal-blocked',
    quota: 2,
    match: ({ turn }) => toMatched(eventOfKind(turn, ['goal-blocked'])),
  },
];

// ---------- 可复现随机 ----------

/** FNV-1a 32 位；用 seed + 回合 key 求序，与输入顺序无关。 */
export function seededRank(seed: string, key: string): number {
  let hash = 0x811c9dc5;
  const text = `${seed}\u0000${key}`;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  // 再做一次 xorshift 混合，避免相近 key 排序扎堆
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  return (hash >>> 0) / 0x100000000;
}

// ---------- 上下文 ----------

const normalizeText = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** 不按正文判重复的模板类事件。 */
function repeatExempt(event: InboundEvent): boolean {
  return (
    event.tag === 'secretary-schedule' ||
    event.tag === 'secretary-flush' ||
    event.kind === 'proposal' ||
    event.kind === 'schedule' ||
    event.kind === 'flush'
  );
}

export function buildContexts(turns: readonly InboundTurn[]): TurnContext[] {
  const live = turns.filter((turn) => !turn.forkDuplicate);
  if (live.length === 0) return [];
  const ordered = [...live].sort((a, b) => a.tsMs - b.tsMs || a.key.localeCompare(b.key));
  const minTs = ordered[0].tsMs;
  const maxTs = ordered[ordered.length - 1].tsMs;
  const midTs = minTs + (maxTs - minTs) / 2;

  const historyByMember = new Map<string, InboundTurn[]>();
  const failedSeen = new Set<string>();
  const lastSeen = new Map<string, number>();
  const contexts: TurnContext[] = [];

  for (const turn of ordered) {
    const history = historyByMember.get(turn.member) ?? [];
    let firstFailed: InboundEvent | null = null;
    let repeated: InboundEvent | null = null;
    for (const event of turn.events) {
      if (event.kind === 'failed') {
        const failedKey = `${turn.member}\u0000${event.session ?? ''}`;
        if (!failedSeen.has(failedKey) && !firstFailed) firstFailed = event;
        failedSeen.add(failedKey);
      }
      if (isSystemOrigin(turn) && !repeatExempt(event)) {
        const repeatKey = [
          turn.member,
          event.kind,
          event.session ?? '',
          normalizeText(`${event.head}\n${event.body}`),
        ].join('\u0000');
        const previous = lastSeen.get(repeatKey);
        if (previous !== undefined && turn.tsMs - previous <= REPEAT_WINDOW_MS && !repeated) {
          repeated = event;
        }
        lastSeen.set(repeatKey, turn.tsMs);
      }
    }
    contexts.push({
      turn,
      history: history.slice(),
      firstFailed,
      repeated,
      half: turn.tsMs <= midTs ? 'early' : 'late',
    });
    history.push(turn);
    historyByMember.set(turn.member, history);
  }
  return contexts;
}

// ---------- 抽样 ----------

export interface GoldPick {
  stratum: string;
  stratumLabel: string;
  turn: InboundTurn;
  event: MatchedEvent;
  half: 'early' | 'late';
  /** 规则判不了（null）或与历史反应不一致 */
  prioritized: boolean;
  expected: Decision | null;
}

export interface StratumGap {
  stratum: string;
  label: string;
  quota: number;
  got: number;
  available: number;
  reason: string;
}

export interface GoldSampleResult {
  seed: string;
  picks: GoldPick[];
  gaps: StratumGap[];
  coverage: {
    members: string[];
    missingMembers: string[];
    halves: { early: number; late: number };
    prioritized: number;
    decideAvailable: boolean;
  };
}

export interface GoldSampleOptions {
  seed?: string;
  decide?: DecideFn;
  strata?: readonly StratumSpec[];
}

export const DEFAULT_GOLD_SEED = 'secretary-gold-v1';

function historicalDecision(turn: InboundTurn): Decision {
  return spoke(turn) ? 'speak' : 'silent';
}

interface Candidate {
  ctx: TurnContext;
  event: MatchedEvent;
  rank: number;
  prioritized: boolean;
  expected: Decision | null;
}

export function sampleGold(
  turns: readonly InboundTurn[],
  options: GoldSampleOptions = {}
): GoldSampleResult {
  const seed = options.seed ?? DEFAULT_GOLD_SEED;
  const strata = options.strata ?? GOLD_STRATA;
  const contexts = buildContexts(turns);
  const decisions = new Map<string, Decision | null>();
  const decisionOf = (ctx: TurnContext): Decision | null => {
    if (!options.decide) return null;
    if (!decisions.has(ctx.turn.key)) {
      decisions.set(ctx.turn.key, options.decide(ctx.turn, ctx.history));
    }
    return decisions.get(ctx.turn.key) ?? null;
  };

  const candidatesByStratum = strata.map((spec) => {
    const list: Candidate[] = [];
    for (const ctx of contexts) {
      const event = spec.match(ctx);
      if (!event) continue;
      const expected = decisionOf(ctx);
      const prioritized =
        options.decide !== undefined &&
        (expected === null || expected !== historicalDecision(ctx.turn));
      list.push({ ctx, event, rank: seededRank(seed, ctx.turn.key), prioritized, expected });
    }
    return { spec, list };
  });

  // 稀缺类先抽，避免一个回合被多类争抢时把稀缺类挤空
  const order = candidatesByStratum
    .map((entry, index) => ({ ...entry, index }))
    .sort((a, b) => a.list.length - b.list.length || a.index - b.index);

  const used = new Set<string>();
  const memberCount = new Map<string, number>();
  const picked = new Map<number, Candidate[]>();
  const gaps: StratumGap[] = [];

  for (const { spec, list, index } of order) {
    const available = list.filter((candidate) => !used.has(candidate.ctx.turn.key));
    const cells = new Map<string, Candidate[]>();
    for (const candidate of available) {
      // 按 成员 × 前后段 × 事件 kind 轮转，保证成员、时间段和子类（如 pr_ready / ci_failed）都有覆盖
      const cellKey = `${candidate.ctx.turn.member}|${candidate.ctx.half}|${candidate.event.kind}`;
      const cell = cells.get(cellKey) ?? [];
      cell.push(candidate);
      cells.set(cellKey, cell);
    }
    for (const cell of cells.values()) {
      cell.sort((a, b) => Number(b.prioritized) - Number(a.prioritized) || a.rank - b.rank);
    }
    const cellTaken = new Map<string, number>();
    const kindTaken = new Map<string, number>();
    const chosen: Candidate[] = [];
    while (chosen.length < spec.quota) {
      const open = [...cells.entries()].filter(([, cell]) => cell.length > 0);
      if (open.length === 0) break;
      open.sort(([keyA, cellA], [keyB, cellB]) => {
        const takenDiff = (cellTaken.get(keyA) ?? 0) - (cellTaken.get(keyB) ?? 0);
        if (takenDiff !== 0) return takenDiff;
        const prioDiff = Number(cellB[0].prioritized) - Number(cellA[0].prioritized);
        if (prioDiff !== 0) return prioDiff;
        const kindDiff =
          (kindTaken.get(cellA[0].event.kind) ?? 0) - (kindTaken.get(cellB[0].event.kind) ?? 0);
        if (kindDiff !== 0) return kindDiff;
        const memberDiff =
          (memberCount.get(cellA[0].ctx.turn.member) ?? 0) -
          (memberCount.get(cellB[0].ctx.turn.member) ?? 0);
        if (memberDiff !== 0) return memberDiff;
        return seededRank(seed, keyA) - seededRank(seed, keyB);
      });
      const [cellKey, cell] = open[0];
      const candidate = cell.shift()!;
      chosen.push(candidate);
      used.add(candidate.ctx.turn.key);
      cellTaken.set(cellKey, (cellTaken.get(cellKey) ?? 0) + 1);
      kindTaken.set(candidate.event.kind, (kindTaken.get(candidate.event.kind) ?? 0) + 1);
      const member = candidate.ctx.turn.member;
      memberCount.set(member, (memberCount.get(member) ?? 0) + 1);
    }
    if (chosen.length < spec.quota) {
      gaps.push({
        stratum: spec.id,
        label: spec.label,
        quota: spec.quota,
        got: chosen.length,
        available: list.length,
        reason:
          list.length === 0
            ? '数据里没有这类回合'
            : list.length < spec.quota
              ? `数据里只有 ${list.length} 个这类回合`
              : `其余 ${list.length - available.length} 个已被其他类别抽走`,
      });
    }
    picked.set(index, chosen);
  }

  const picks: GoldPick[] = [];
  strata.forEach((spec, index) => {
    const chosen = (picked.get(index) ?? [])
      .slice()
      .sort(
        (a, b) => a.ctx.turn.tsMs - b.ctx.turn.tsMs || a.ctx.turn.key.localeCompare(b.ctx.turn.key)
      );
    for (const candidate of chosen) {
      picks.push({
        stratum: spec.id,
        stratumLabel: spec.label,
        turn: candidate.ctx.turn,
        event: candidate.event,
        half: candidate.ctx.half,
        prioritized: candidate.prioritized,
        expected: candidate.expected,
      });
    }
  });

  const allMembers = [...new Set(contexts.map((ctx) => ctx.turn.member))].sort();
  const pickedMembers = new Set(picks.map((pick) => pick.turn.member));
  return {
    seed,
    picks,
    gaps,
    coverage: {
      members: allMembers.filter((member) => pickedMembers.has(member)),
      missingMembers: allMembers.filter((member) => !pickedMembers.has(member)),
      halves: {
        early: picks.filter((pick) => pick.half === 'early').length,
        late: picks.filter((pick) => pick.half === 'late').length,
      },
      prioritized: picks.filter((pick) => pick.prioritized).length,
      decideAvailable: options.decide !== undefined,
    },
  };
}

// ---------- 标注表 ----------

export type Disposition = 'self' | 'drop' | 'escalate';

export interface NeedsUserLabel {
  item: string;
  disposition: Disposition;
}

export interface GoldLabelRow {
  id: string;
  source: 'gold' | 'rule-audit';
  stratum: string;
  member: string;
  date: string;
  kind: string;
  head: string;
  reply: string;
  reaction: InboundTurn['reaction'];
  /** 以下为人工填写字段，抽样时留空 */
  expect: 'speak' | 'silent' | 'unsure' | null;
  needsUser: NeedsUserLabel[] | null;
  missed: boolean | null;
  note: string;
  ruleAudit?: { rules: string[]; reasons: string[] };
}

export const HEAD_MAX = 160;
export const REPLY_MAX = 80;

/** 先脱敏整段再截断，避免截断把密钥切成脱敏规则认不出的半截。 */
export function redactedSnippet(text: string, redact: RedactFn, max: number): string {
  const flat = normalizeText(redact(text));
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export function localDate(tsMs: number): string {
  const date = new Date(tsMs);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function baseRow(
  id: string,
  source: GoldLabelRow['source'],
  stratum: string,
  turn: InboundTurn,
  event: MatchedEvent,
  redact: RedactFn
): GoldLabelRow {
  return {
    id,
    source,
    stratum,
    member: turn.member,
    date: localDate(turn.tsMs),
    kind: event.kind,
    head: redactedSnippet(event.head, redact, HEAD_MAX),
    reply: redactedSnippet(turn.finalText, redact, REPLY_MAX),
    reaction: turn.reaction,
    expect: null,
    needsUser: null,
    missed: null,
    note: '',
  };
}

export function goldId(index: number): string {
  return `g${String(index + 1).padStart(2, '0')}`;
}

export function buildLabelRows(picks: readonly GoldPick[], redact: RedactFn): GoldLabelRow[] {
  return picks.map((pick, index) =>
    baseRow(goldId(index), 'gold', pick.stratum, pick.turn, pick.event, redact)
  );
}

export interface RuleAuditEntry {
  rule: string;
  key: string;
  verdict: 'correct' | 'wrong' | 'unsure';
  reason?: string;
}

export interface RuleAuditMerge {
  rows: GoldLabelRow[];
  /** 与 rows 一一对应的回合 key */
  keys: string[];
  /** 已在金标 50 条里的 key */
  alreadyInGold: string[];
  /** 缓存里找不到的 key */
  missing: string[];
}

/** 把规则抽检里 verdict=unsure 的样本并入标注表，不占金标配额。 */
export function mergeRuleAuditUnsure(
  entries: readonly RuleAuditEntry[],
  turnsByKey: ReadonlyMap<string, InboundTurn>,
  goldKeys: ReadonlySet<string>,
  redact: RedactFn
): RuleAuditMerge {
  const grouped = new Map<string, RuleAuditEntry[]>();
  for (const entry of entries) {
    if (entry.verdict !== 'unsure') continue;
    const list = grouped.get(entry.key) ?? [];
    list.push(entry);
    grouped.set(entry.key, list);
  }
  const rows: GoldLabelRow[] = [];
  const keys: string[] = [];
  const alreadyInGold: string[] = [];
  const missing: string[] = [];
  for (const [key, list] of grouped) {
    if (goldKeys.has(key)) {
      alreadyInGold.push(key);
      continue;
    }
    const turn = turnsByKey.get(key);
    if (!turn) {
      missing.push(key);
      continue;
    }
    const first = turn.events[0];
    const event: MatchedEvent = first
      ? { kind: first.kind, head: first.head }
      : { kind: turn.origin, head: turn.rawText };
    const row = baseRow(
      `r${String(rows.length + 1).padStart(2, '0')}`,
      'rule-audit',
      'rule-audit',
      turn,
      event,
      redact
    );
    row.ruleAudit = {
      rules: [...new Set(list.map((entry) => entry.rule))],
      reasons: list
        .map((entry) => entry.reason ?? '')
        .filter((reason) => reason.trim() !== '')
        .map((reason) => redactedSnippet(reason, redact, HEAD_MAX)),
    };
    rows.push(row);
    keys.push(key);
  }
  return { rows, keys, alreadyInGold, missing };
}

/** 标注表是否已有人工填写内容（重新抽样前用来防覆盖）。 */
export function hasHumanLabels(rows: readonly Partial<GoldLabelRow>[]): boolean {
  return rows.some(
    (row) =>
      (row.expect !== null && row.expect !== undefined) ||
      (row.needsUser !== null && row.needsUser !== undefined) ||
      (row.missed !== null && row.missed !== undefined) ||
      (typeof row.note === 'string' && row.note.trim() !== '')
  );
}
