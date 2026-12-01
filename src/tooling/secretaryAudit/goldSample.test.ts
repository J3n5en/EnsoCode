import { describe, expect, it } from 'vitest';
import {
  buildContexts,
  buildLabelRows,
  GOLD_STRATA,
  hasHumanLabels,
  mergeRuleAuditUnsure,
  REPLY_MAX,
  sampleGold,
  seededRank,
} from './goldSample';
import type { InboundEvent, InboundTurn, Reaction, TurnOrigin } from './types';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2030, 0, 1);

function ev(kind: string, head = `${kind} 事件`, extra: Partial<InboundEvent> = {}): InboundEvent {
  return {
    tag: 'session-updates',
    kind,
    session: 'sess-1',
    head,
    body: '',
    pluginId: null,
    hostVerified: false,
    ...extra,
  };
}

let seq = 0;
function turn(
  events: InboundEvent[],
  opts: {
    member?: string;
    ts?: number;
    reaction?: Reaction;
    origin?: TurnOrigin;
    finalText?: string;
    rawText?: string;
    forkDuplicate?: boolean;
  } = {}
): InboundTurn {
  seq += 1;
  const member = opts.member ?? 'default';
  const reaction = opts.reaction ?? 'silence';
  return {
    key: `${member}:conv:${seq}`,
    member,
    conversationId: 'conv',
    generation: 0,
    sessionFile: '/tmp/x.jsonl',
    entryId: String(seq),
    tsMs: opts.ts ?? T0 + seq * 60_000,
    endMs: opts.ts ?? T0 + seq * 60_000,
    durationMs: 1000,
    origin: opts.origin ?? 'system',
    role: null,
    pluginId: null,
    rawText: opts.rawText ?? '',
    events,
    steps: [],
    finalText: opts.finalText ?? (reaction === 'speak' ? '好的，已处理' : ''),
    reaction,
    silence: reaction === 'silence',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, calls: 0 },
    model: null,
    forkDuplicate: opts.forkDuplicate ?? false,
  };
}

/** 每个类别都富余的合成数据：3 个成员 × 30 天。 */
function richCorpus(): InboundTurn[] {
  const members = ['default', 's-aaaa1111', 's-bbbb2222'];
  const out: InboundTurn[] = [];
  let day = 0;
  for (let round = 0; round < 12; round += 1) {
    for (const member of members) {
      const base = T0 + (day % 30) * DAY + round * 1000;
      day += 1;
      const at = (offset: number) => base + offset * 60 * 60 * 1000;
      const session = `${member}-s${round}`;
      out.push(turn([ev('goal-complete', `完成 ${round}`, { session })], { member, ts: at(0) }));
      out.push(
        turn([ev('goal-complete', `完成说话 ${round}`, { session })], {
          member,
          ts: at(1),
          reaction: 'speak',
        })
      );
      out.push(turn([ev('turn-ended', `回合结束 ${round}`, { session })], { member, ts: at(2) }));
      out.push(
        turn([ev('failed', `失败 ${round}`, { session: `${session}-f` })], {
          member,
          ts: at(3),
          reaction: round % 2 === 0 ? 'speak' : 'silence',
        })
      );
      out.push(turn([ev('stalled', `卡住 ${round}`, { session })], { member, ts: at(4) }));
      out.push(turn([ev('ask-relay', `转问 ${round}`, { session })], { member, ts: at(5) }));
      out.push(
        turn(
          [
            ev('schedule', 'open PR 体检：CI 红/卡住', {
              tag: 'secretary-schedule',
              session: null,
            }),
          ],
          { member, ts: at(6) }
        )
      );
      out.push(
        turn(
          [
            ev(round % 2 ? 'pr_ready' : 'ci_failed', `PR #${round}`, {
              tag: 'plugin',
              session: null,
            }),
          ],
          {
            member,
            ts: at(7),
            origin: 'plugin-system',
          }
        )
      );
      out.push(turn([ev('proposal', '已确认，正在执行清理', { session })], { member, ts: at(8) }));
      out.push(
        turn([ev('stalled', `重复体 ${round}`, { session: `${session}-r` })], { member, ts: at(9) })
      );
      out.push(
        turn([ev('stalled', `重复体 ${round}`, { session: `${session}-r` })], {
          member,
          ts: at(9) + 5 * 60 * 1000,
        })
      );
      out.push(turn([], { member, ts: at(10), origin: 'typed', rawText: `先别回复 ${round}` }));
      out.push(turn([ev('goal-blocked', `阻塞 ${round}`, { session })], { member, ts: at(11) }));
    }
  }
  return out;
}

describe('sampleGold', () => {
  it('fills every quota exactly when data is plentiful and totals 50', () => {
    const result = sampleGold(richCorpus());
    expect(GOLD_STRATA.reduce((sum, spec) => sum + spec.quota, 0)).toBe(50);
    expect(result.picks).toHaveLength(50);
    expect(result.gaps).toEqual([]);
    for (const spec of GOLD_STRATA) {
      expect(result.picks.filter((pick) => pick.stratum === spec.id)).toHaveLength(spec.quota);
    }
    expect(new Set(result.picks.map((pick) => pick.turn.key)).size).toBe(50);
    const github = result.picks.filter((pick) => pick.stratum === 'github-pr-ready-ci');
    expect(new Set(github.map((pick) => pick.event.kind))).toEqual(
      new Set(['pr_ready', 'ci_failed'])
    );
  });

  it('is reproducible for a fixed seed regardless of input order, and changes with the seed', () => {
    const corpus = richCorpus();
    const keys = (turns: InboundTurn[], seed?: string) =>
      sampleGold(turns, { seed }).picks.map((pick) => pick.turn.key);
    const first = keys(corpus);
    expect(keys([...corpus].reverse())).toEqual(first);
    expect(keys(corpus)).toEqual(first);
    expect(keys(corpus, 'another-seed')).not.toEqual(first);
  });

  it('covers all members and both time halves', () => {
    const result = sampleGold(richCorpus());
    expect(result.coverage.missingMembers).toEqual([]);
    expect(result.coverage.members).toHaveLength(3);
    expect(result.coverage.halves.early).toBeGreaterThan(0);
    expect(result.coverage.halves.late).toBeGreaterThan(0);
  });

  it('records a gap with the reason when a category is short', () => {
    const turns = [turn([ev('goal-blocked')]), turn([ev('goal-complete')], { reaction: 'speak' })];
    const result = sampleGold(turns);
    const blocked = result.gaps.find((gap) => gap.stratum === 'goal-blocked');
    expect(blocked).toMatchObject({ quota: 2, got: 1, available: 1 });
    expect(blocked?.reason).toContain('只有 1');
    const stalled = result.gaps.find((gap) => gap.stratum === 'stalled');
    expect(stalled).toMatchObject({ got: 0, available: 0, reason: '数据里没有这类回合' });
    expect(result.picks).toHaveLength(2);
  });

  it('excludes fork duplicates', () => {
    const turns = [turn([ev('goal-blocked')], { forkDuplicate: true })];
    expect(sampleGold(turns).picks).toEqual([]);
  });

  it('prefers samples the rules cannot decide or disagree with history', () => {
    const turns = Array.from({ length: 20 }, (_, index) =>
      turn([ev('goal-blocked', `阻塞 ${index}`)], { reaction: 'silence' })
    );
    const undecided = new Set([turns[4].key, turns[13].key]);
    const result = sampleGold(turns, {
      decide: (candidate) => (undecided.has(candidate.key) ? null : 'silent'),
    });
    const blocked = result.picks.filter((pick) => pick.stratum === 'goal-blocked');
    expect(new Set(blocked.map((pick) => pick.turn.key))).toEqual(undecided);
    expect(blocked.every((pick) => pick.prioritized)).toBe(true);

    const disagree = sampleGold(turns, {
      decide: (candidate) => (candidate.key === turns[7].key ? 'speak' : 'silent'),
    });
    expect(disagree.picks.map((pick) => pick.turn.key)).toContain(turns[7].key);
  });

  it('handles empty input', () => {
    const result = sampleGold([]);
    expect(result.picks).toEqual([]);
    expect(result.gaps).toHaveLength(GOLD_STRATA.length);
  });
});

describe('buildContexts', () => {
  it('marks only the first failed per member+session and 10-minute repeats', () => {
    const a = turn([ev('failed', 'x', { session: 's1' })], { ts: T0 });
    const b = turn([ev('failed', 'x', { session: 's1' })], { ts: T0 + 60_000 });
    const c = turn([ev('failed', 'x', { session: 's1' })], { ts: T0 + 30 * 60_000 });
    const d = turn([ev('failed', 'x', { session: 's1' })], { ts: T0 + 60_000, member: 's-other' });
    const ctx = buildContexts([a, b, c, d]);
    const byKey = new Map(ctx.map((item) => [item.turn.key, item]));
    expect(byKey.get(a.key)?.firstFailed).not.toBeNull();
    expect(byKey.get(b.key)?.firstFailed).toBeNull();
    expect(byKey.get(d.key)?.firstFailed).not.toBeNull();
    expect(byKey.get(a.key)?.repeated).toBeNull();
    expect(byKey.get(b.key)?.repeated).not.toBeNull();
    expect(byKey.get(c.key)?.repeated).toBeNull();
  });

  it('does not treat template events (schedule/proposal) as repeats', () => {
    const schedule = (ts: number) =>
      turn([ev('schedule', '巡检', { tag: 'secretary-schedule', session: null })], { ts });
    const proposal = (ts: number) => turn([ev('proposal', '提案已执行')], { ts });
    const ctx = buildContexts([
      schedule(T0),
      schedule(T0 + 1000),
      proposal(T0 + 2000),
      proposal(T0 + 3000),
    ]);
    expect(ctx.every((item) => item.repeated === null)).toBe(true);
  });
});

describe('label rows', () => {
  const redact = (text: string) => text.replace(/sk-[A-Za-z0-9]+/g, '<token>');

  it('redacts before truncating and leaves human fields empty', () => {
    const secret = `sk-${'A'.repeat(90)}`;
    const picked = turn([ev('goal-complete', `完成了 ${secret}`)], {
      reaction: 'speak',
      finalText: `${'很'.repeat(70)} ${secret}`,
    });
    const [row] = buildLabelRows(sampleGold([picked]).picks, redact);
    expect(row).toMatchObject({
      id: 'g01',
      source: 'gold',
      kind: 'goal-complete',
      reaction: 'speak',
      expect: null,
      needsUser: null,
      missed: null,
      note: '',
    });
    expect(row.head).toBe('完成了 <token>');
    expect(row.reply).not.toContain('sk-');
    expect(row.reply.length).toBeLessThanOrEqual(REPLY_MAX + 1);
    expect(hasHumanLabels([row])).toBe(false);
    expect(hasHumanLabels([{ ...row, expect: 'silent' }])).toBe(true);
    expect(hasHumanLabels([{ ...row, note: '看过' }])).toBe(true);
  });

  it('merges rule-audit unsure samples outside the gold quota', () => {
    const inGold = turn([ev('goal-blocked')]);
    const extra = turn([ev('stalled', '卡住 sk-SECRET1')]);
    const merge = mergeRuleAuditUnsure(
      [
        { rule: 'dup-10min', key: extra.key, verdict: 'unsure', reason: '看不出 sk-SECRET2' },
        { rule: 'flush-silent', key: extra.key, verdict: 'unsure' },
        { rule: 'dup-10min', key: inGold.key, verdict: 'unsure' },
        { rule: 'dup-10min', key: 'nope', verdict: 'unsure' },
        { rule: 'dup-10min', key: 'x', verdict: 'correct' },
      ],
      new Map([
        [inGold.key, inGold],
        [extra.key, extra],
      ]),
      new Set([inGold.key]),
      redact
    );
    expect(merge.rows).toHaveLength(1);
    expect(merge.rows[0]).toMatchObject({
      id: 'r01',
      source: 'rule-audit',
      kind: 'stalled',
      head: '卡住 <token>',
      expect: null,
      ruleAudit: { rules: ['dup-10min', 'flush-silent'], reasons: ['看不出 <token>'] },
    });
    expect(merge.alreadyInGold).toEqual([inGold.key]);
    expect(merge.keys).toEqual([extra.key]);
    expect(merge.missing).toEqual(['nope']);
  });
});

describe('seededRank', () => {
  it('is deterministic and in [0,1)', () => {
    expect(seededRank('a', 'k')).toBe(seededRank('a', 'k'));
    expect(seededRank('a', 'k')).not.toBe(seededRank('b', 'k'));
    for (let index = 0; index < 100; index += 1) {
      const value = seededRank('s', String(index));
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });
});
