import { describe, expect, it } from 'vitest';
import {
  alignRuleAudit,
  carriedAudit,
  computeP0Metrics,
  fBeta,
  parseRuleAudit,
  parseRuleHitsPack,
  quantile,
  quantiles,
  type RuleAuditEntry,
  ruleHitIndex,
  ruleStatuses,
  ruleTurnHits,
  sampleRuleHits,
} from './metrics';
import { renderP0Markdown } from './report';
import { ev, text, tool, turn } from './testTurns';

const silent = [tool('silence_turn')];
const said = (value = '收到') => [text(value)];
const meta = {
  runId: 'p0-test',
  generatedAt: '2026-01-01T00:00:00Z',
  source: 'synthetic',
  ruleAuditPath: null,
};

describe('quantile', () => {
  it('空数组给 null', () => {
    expect(quantile([], 0.5)).toBeNull();
    expect(quantiles([])).toEqual({ n: 0, p50: null, p90: null, total: 0 });
  });

  it('单个值、边界分位与最近秩', () => {
    expect(quantile([7], 0.5)).toBe(7);
    expect(quantile([7], 0.9)).toBe(7);
    const values = [10, 1, 9, 2, 8, 3, 7, 4, 6, 5];
    expect(quantile(values, 0.5)).toBe(5);
    expect(quantile(values, 0.9)).toBe(9);
    expect(quantile(values, 0)).toBe(1);
    expect(quantile(values, 1)).toBe(10);
    expect(quantile(values, 1.5)).toBe(10);
  });

  it('非有限值不进分位与合计', () => {
    expect(quantiles([1, Number.NaN, 3])).toEqual({ n: 2, p50: 1, p90: 3, total: 4 });
  });
});

describe('fBeta', () => {
  it('缺值给 null，全零给 0', () => {
    expect(fBeta(null, 0.5)).toBeNull();
    expect(fBeta(0, 0)).toBe(0);
    expect(fBeta(1, 1)).toBe(1);
  });
});

describe('computeP0Metrics', () => {
  it('空输入不崩，比例都是 null', () => {
    const metrics = computeP0Metrics([]);
    expect(metrics.input.turns).toBe(0);
    expect(metrics.confusion.precision).toBeNull();
    expect(metrics.confusion.recall).toBeNull();
    expect(metrics.confusion.belowFloor).toBe(false);
    expect(metrics.critical.veto).toBe(false);
    expect(metrics.speed.duration.p50).toBeNull();
    expect(metrics.rules.every((rule) => rule.status === 'unaudited')).toBe(true);
    expect(renderP0Markdown(metrics, meta)).toContain('## 说明');
  });

  it('混淆矩阵四格分开计，召回率低于底线标出', () => {
    const turns = [
      turn({ at: 0, events: [ev('leftover', { session: 's1' })], steps: said() }), // TP
      turn({ at: 20, events: [ev('leftover', { session: 's2' })], steps: silent }), // FN
      turn({
        at: 40,
        events: [ev('flush', { tag: 'secretary-flush', session: null })],
        steps: said(),
      }), // FP
      turn({
        at: 60,
        events: [ev('flush', { tag: 'secretary-flush', session: null })],
        steps: silent,
      }), // TN
      turn({ at: 80, events: [ev('goal-complete', { session: 's3' })], steps: said() }), // 判不了
      turn({ at: 100, origin: 'typed', rawText: '你好', steps: said() }), // 不在系统范围
    ];
    const { confusion, scope } = computeP0Metrics(turns);
    expect(scope).toEqual({ systemTurns: 5, userTurns: 1 });
    expect(confusion).toMatchObject({ tp: 1, fn: 1, fp: 1, tn: 1, undetermined: 1, scope: 5 });
    expect(confusion.precision).toBe(0.5);
    expect(confusion.recall).toBe(0.5);
    expect(confusion.coverage).toBe(0.8);
    expect(confusion.belowFloor).toBe(true);
    expect(computeP0Metrics(turns, { recallFloor: 0.4 }).confusion.belowFloor).toBe(false);
  });

  it('关键事件漏报一票否决，样例只给 key', () => {
    const missed = turn({ events: [ev('goal-blocked')], steps: silent });
    const metrics = computeP0Metrics([
      missed,
      turn({ at: 30, events: [ev('needs-user')], steps: said() }),
    ]);
    expect(metrics.critical).toMatchObject({
      turns: 2,
      misses: 1,
      veto: true,
      missKeys: [missed.key],
    });
    const md = renderP0Markdown(metrics, meta);
    expect(md).toContain('否决');
    expect(md).toContain(missed.key);
  });

  it('分叉复制的回合不计入', () => {
    const forked = turn({ events: [ev('goal-blocked')], steps: silent, forkDuplicate: true });
    const metrics = computeP0Metrics([forked]);
    expect(metrics.input).toMatchObject({ turns: 0, forkDuplicates: 1 });
    expect(metrics.critical.turns).toBe(0);
  });

  it('源头重复率与重复后开口率', () => {
    const failed = () => ev('failed', { head: '项目 · 任务 · 失败', body: '503' });
    const turns = [
      turn({ at: 0, events: [failed()], steps: said() }),
      turn({ at: 3, events: [failed()], steps: said() }),
      turn({ at: 6, events: [failed()], steps: silent }),
      turn({
        at: 7,
        events: [ev('schedule', { tag: 'secretary-schedule', session: null })],
        steps: said(),
      }),
      turn({
        at: 8,
        events: [ev('schedule', { tag: 'secretary-schedule', session: null })],
        steps: said(),
      }),
    ];
    const { duplicates, failed: failedMetrics } = computeP0Metrics(turns);
    expect(duplicates).toMatchObject({ lines: 3, dupLines: 2, repeatSpoke: 1 });
    expect(duplicates.byKind.failed).toMatchObject({ lines: 3, dup: 2 });
    expect(duplicates.byKind.schedule).toBeUndefined();
    expect(duplicates.repeatSpokeRate).toBe(0.5);
    expect(failedMetrics.firstArrivals).toBe(1);
  });

  it('silence 误用：用户回合调 silence_turn，用户要求静默的单列', () => {
    const turns = [
      turn({ origin: 'typed', rawText: '看下 CI', steps: silent }),
      turn({ origin: 'typed', rawText: '这条不用回复', steps: silent }),
      turn({ origin: 'channel-user', rawText: '在吗', steps: said() }),
    ];
    const { silenceMisuse } = computeP0Metrics(turns);
    expect(silenceMisuse).toMatchObject({ userTurns: 3, misuse: 1, exemptRequested: 1 });
  });

  it('needs-user：未收口、漏上抛、待金标', () => {
    const turns = [
      turn({ at: 0, events: [ev('needs-user', { session: 'a' })], steps: silent }),
      turn({
        at: 20,
        events: [ev('needs-user', { session: 'b' })],
        steps: [tool('needs_user_escalate'), text('需要你确认')],
      }),
      turn({
        at: 40,
        events: [ev('goal-complete', { session: 'c', body: 'needs-user[0]: 看截图' })],
        steps: said(),
      }),
    ];
    const { needsUser } = computeP0Metrics(turns);
    expect(needsUser).toMatchObject({ cards: 3, escalated: 2, unclosed: 2, pendingGold: 2 });
    expect(needsUser.under).toMatchObject({ determinable: 2, count: 1 });
  });

  it('先核实再断言', () => {
    const turns = [
      turn({
        at: 0,
        events: [ev('goal-complete', { session: 'a' })],
        steps: [text('已合并 3fa9c1e')],
      }),
      turn({
        at: 20,
        events: [ev('goal-complete', { session: 'b' })],
        steps: [tool('github_pr_view'), text('PR #12 已合并')],
      }),
    ];
    const { verification } = computeP0Metrics(turns);
    expect(verification).toMatchObject({ assertions: 2, unverified: 1 });
    expect(verification.byClaim.sha).toEqual({ assertions: 1, unverified: 1 });
    expect(verification.bySource.unsourced.count).toBe(1);
    expect(verification.bySource['session-read'].count).toBe(0);
  });

  it('用户回合无回复单列为异常，不进关键漏报', () => {
    const none = turn({ origin: 'typed', rawText: '在吗', reaction: 'none' });
    const { critical } = computeP0Metrics([none]);
    expect(critical).toMatchObject({
      turns: 1,
      misses: 0,
      veto: false,
      noResponse: 1,
      noResponseKeys: [none.key],
    });
  });

  it('系统关键回合无输出与用户回合同口径：单列「关键未送达」并标红，不触发否决', () => {
    const none = turn({ at: 0, events: [ev('failed', { session: 'x' })], reaction: 'none' });
    const userNone = turn({ at: 20, origin: 'typed', rawText: '在吗', reaction: 'none' });
    const metrics = computeP0Metrics([none, userNone]);
    expect(metrics.critical).toMatchObject({
      turns: 2,
      misses: 0,
      veto: false,
      noResponse: 2,
      noResponseKeys: [none.key, userNone.key],
    });
    const md = renderP0Markdown(metrics, meta);
    expect(md).not.toContain('否决：关键事件漏报');
    expect(md).toMatch(/color:#d00">\*\*关键未送达（无输出异常）2 次/);
    expect(md).toContain(none.key);
    const clean = renderP0Markdown(computeP0Metrics([]), meta);
    expect(clean).toContain('关键未送达（无输出异常）：0');
  });

  it('混淆矩阵的「开口」按 reachedUser：只调 ask_user 也算让用户知道了', () => {
    const turns = [
      turn({ at: 0, events: [ev('leftover', { session: 's1' })], steps: [tool('ask_user')] }),
      turn({
        at: 20,
        events: [ev('flush', { tag: 'secretary-flush', session: null })],
        steps: [tool('needs_user_escalate')],
      }),
      turn({ at: 40, events: [ev('leftover', { session: 's2' })], steps: [tool('session_list')] }),
    ];
    const { confusion } = computeP0Metrics(turns);
    expect(confusion).toMatchObject({ tp: 1, fp: 1, fn: 1, tn: 0 });
    expect(confusion.fnKeys).toEqual([turns[2].key]);
  });

  it('速度与成本按系统回合统计，并按反应分开合计', () => {
    const turns = [
      turn({
        at: 0,
        events: [ev('goal-complete', { session: 'a' })],
        steps: said(),
        durationMs: 2000,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.2, calls: 1 },
      }),
      turn({
        at: 20,
        events: [ev('goal-complete', { session: 'b' })],
        steps: silent,
        durationMs: 1000,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.1, calls: 1 },
      }),
      turn({ at: 40, origin: 'typed', rawText: 'hi', steps: said(), durationMs: 9000 }),
    ];
    const { speed } = computeP0Metrics(turns);
    expect(speed.duration).toMatchObject({ n: 2, p50: 1000, p90: 2000 });
    expect(speed.cost.total).toBeCloseTo(0.3);
    expect(speed.byReaction.speak.cost).toBeCloseTo(0.2);
    expect(speed.byReaction.silence.cost).toBeCloseTo(0.1);
  });

  it('耗时另给剔除含 ask_user 回合的分位数', () => {
    const turns = [
      turn({
        at: 0,
        events: [ev('goal-complete', { session: 'a' })],
        steps: said(),
        durationMs: 1000,
      }),
      turn({
        at: 20,
        events: [ev('goal-complete', { session: 'b' })],
        steps: said(),
        durationMs: 3000,
      }),
      turn({
        at: 40,
        events: [ev('needs-user', { session: 'c' })],
        steps: [tool('ask_user'), text('好')],
        durationMs: 3_600_000,
      }),
    ];
    const { speed } = computeP0Metrics(turns);
    expect(speed.duration).toMatchObject({ n: 3, p90: 3_600_000 });
    expect(speed.askUserTurns).toBe(1);
    expect(speed.durationExclAskUser).toMatchObject({ n: 2, p50: 1000, p90: 3000 });
    expect(renderP0Markdown(computeP0Metrics(turns), meta)).toContain(
      '剔除含 ask_user 的 1 个回合'
    );
    expect(computeP0Metrics([]).speed.durationExclAskUser).toEqual({
      n: 0,
      p50: null,
      p90: null,
      total: 0,
    });
  });

  it('抽检精确率 <95% 的规则降级为候选，不进硬指标', () => {
    const flush = () => ev('flush', { tag: 'secretary-flush', session: null });
    const fp = turn({ at: 0, events: [flush()], steps: said() });
    const quiet = Array.from({ length: 11 }, (_, index) =>
      turn({ at: 20 * (index + 1), events: [flush()], steps: silent })
    );
    const audit: RuleAuditEntry[] = [
      ...quiet.slice(0, 9).map((entry) => ({
        rule: 'flush-silent',
        key: entry.key,
        verdict: 'correct' as const,
      })),
      { rule: 'flush-silent', key: quiet[9].key, verdict: 'wrong' },
      { rule: 'flush-silent', key: quiet[10].key, verdict: 'unsure' },
    ];
    const metrics = computeP0Metrics([fp, ...quiet], { ruleAudit: audit });
    const rule = metrics.rules.find((entry) => entry.rule === 'flush-silent');
    expect(rule).toMatchObject({
      status: 'candidate',
      audit: { correct: 9, wrong: 1, unsure: 1, precision: 0.9, partial: true, stale: 0 },
    });
    expect(metrics.confusion.fp).toBe(0);
    expect(metrics.confusion.undetermined).toBe(12);
    expect(metrics.confusionWithCandidates.fp).toBe(1);
    expect(metrics.rules.find((entry) => entry.rule === 'leftover-speak')?.status).toBe(
      'unaudited'
    );
  });

  it('规则精确率按违规 / 合规两层命中数加权，两层精确率分列', () => {
    const flush = () => ev('flush', { tag: 'secretary-flush', session: null });
    const loud = turn({ at: 0, events: [flush()], steps: said() }); // 违规层 1 个
    const quiet = Array.from({ length: 3 }, (_, index) =>
      turn({ at: 20 * (index + 1), events: [flush()], steps: silent })
    ); // 合规层 3 个
    const audit: RuleAuditEntry[] = [
      { rule: 'flush-silent', key: loud.key, verdict: 'wrong' },
      { rule: 'flush-silent', key: quiet[0].key, verdict: 'correct' },
    ];
    const rule = computeP0Metrics([loud, ...quiet], { ruleAudit: audit }).rules.find(
      (entry) => entry.rule === 'flush-silent'
    );
    expect(rule?.audit.strata.violated).toMatchObject({ population: 1, wrong: 1, precision: 0 });
    expect(rule?.audit.strata.compliant).toMatchObject({
      population: 3,
      correct: 1,
      precision: 1,
    });
    expect(rule?.audit.rawPrecision).toBe(0.5);
    expect(rule?.audit.precision).toBe(0.75);
    expect(rule?.audit.partial).toBe(false);
    expect(rule?.status).toBe('candidate');
  });

  it('规则改后不再命中、或违规判定变了的旧结论记为过期，不计入', () => {
    const flush = () => ev('flush', { tag: 'secretary-flush', session: null });
    const quiet = turn({ at: 0, events: [flush()], steps: silent });
    const audit: RuleAuditEntry[] = [
      { rule: 'flush-silent', key: quiet.key, verdict: 'correct', violated: false },
      { rule: 'flush-silent', key: 'gone', verdict: 'wrong' },
      { rule: 'leftover-speak', key: quiet.key, verdict: 'wrong' },
    ];
    const statuses = computeP0Metrics([quiet], { ruleAudit: audit }).rules;
    expect(statuses.find((rule) => rule.rule === 'flush-silent')?.audit).toMatchObject({
      correct: 1,
      wrong: 0,
      stale: 1,
      precision: 1,
    });
    expect(statuses.find((rule) => rule.rule === 'leftover-speak')).toMatchObject({
      status: 'unaudited',
      audit: { stale: 1 },
    });
    const flipped = computeP0Metrics([quiet], {
      ruleAudit: [{ rule: 'flush-silent', key: quiet.key, verdict: 'wrong', violated: true }],
    }).rules.find((rule) => rule.rule === 'flush-silent');
    expect(flipped).toMatchObject({ status: 'unaudited', audit: { stale: 1, wrong: 0 } });
  });

  it('failed 核实后静默单列，不算既没开口也没处理', () => {
    const turns = [
      turn({
        at: 0,
        events: [ev('failed', { session: 'a' })],
        steps: [tool('session_read', { args: { conversationId: 'a' } }), tool('silence_turn')],
      }),
      turn({ at: 20, events: [ev('failed', { session: 'b' })], steps: silent }),
    ];
    const { failed, critical } = computeP0Metrics(turns);
    expect(failed).toMatchObject({ firstArrivals: 2, verifiedSilent: 1, notActed: 1 });
    expect(critical).toMatchObject({ misses: 1, verifiedSilent: 1 });
  });

  it('silence 误用按 silence 计，用户回合可见回复不进关键漏报', () => {
    const visible = turn({
      origin: 'typed',
      rawText: '合并部署',
      steps: [text('已启动'), tool('silence_turn')],
      reaction: 'speak',
    });
    const metrics = computeP0Metrics([visible]);
    expect(metrics.silenceMisuse).toMatchObject({ misuse: 1, keys: [visible.key] });
    expect(metrics.critical.misses).toBe(0);
    expect(metrics.rules.find((rule) => rule.rule === 'user-not-silenced')?.violations).toBe(0);
  });
});

describe('ruleStatuses', () => {
  it('恰好 95% 是硬规则，只有 unsure 算未抽检', () => {
    const audit: RuleAuditEntry[] = [
      ...Array.from({ length: 19 }, (_, index) => ({
        rule: 'leftover-speak',
        key: `k${index}`,
        verdict: 'correct' as const,
      })),
      { rule: 'leftover-speak', key: 'x', verdict: 'wrong' },
      { rule: 'flush-silent', key: 'y', verdict: 'unsure' },
    ];
    const statuses = ruleStatuses(audit);
    expect(statuses.get('leftover-speak')?.status).toBe('hard');
    expect(statuses.get('flush-silent')?.status).toBe('unaudited');
  });

  it('不给命中索引时按结论自带的 violated 分层、不加权', () => {
    const statuses = ruleStatuses([
      { rule: 'flush-silent', key: 'a', verdict: 'correct', violated: true },
      { rule: 'flush-silent', key: 'b', verdict: 'wrong', violated: false },
      { rule: 'flush-silent', key: 'c', verdict: 'correct' },
    ]);
    const flush = statuses.get('flush-silent');
    expect(flush?.precision).toBeCloseTo(2 / 3);
    expect(flush?.strata.violated.precision).toBe(1);
    expect(flush?.strata.compliant.precision).toBe(0);
  });

  it('命中索引里某层没有命中时不参与加权', () => {
    const quiet = turn({
      at: 0,
      events: [ev('flush', { tag: 'secretary-flush', session: null })],
      steps: silent,
    });
    const index = ruleHitIndex(ruleTurnHits([quiet]));
    expect(index.population.get('flush-silent')).toEqual({ violated: 0, compliant: 1 });
    const flush = ruleStatuses(
      [{ rule: 'flush-silent', key: quiet.key, verdict: 'correct' }],
      index
    ).get('flush-silent');
    expect(flush).toMatchObject({ precision: 1, partial: false, status: 'hard' });
  });
});

describe('alignRuleAudit / parseRuleHitsPack', () => {
  it('只留当前抽检包里的结论，并带上抽检时的违规判定', () => {
    const pack = parseRuleHitsPack(
      [
        '{"rule":"flush-silent","key":"a","violated":true,"expect":"silent","note":null}',
        'broken',
        '{"rule":"flush-silent","key":"b"}',
        '{"rule":"leftover-speak","key":"c","violated":false,"expect":null,"note":"verified-then-silent"}',
      ].join('\n')
    );
    expect(pack).toEqual([
      { rule: 'flush-silent', key: 'a', violated: true, expect: 'silent', note: null },
      {
        rule: 'leftover-speak',
        key: 'c',
        violated: false,
        expect: null,
        note: 'verified-then-silent',
      },
    ]);
    const audit: RuleAuditEntry[] = [
      { rule: 'flush-silent', key: 'a', verdict: 'correct' },
      { rule: 'flush-silent', key: 'old', verdict: 'wrong' },
    ];
    expect(alignRuleAudit(audit, pack)).toEqual({
      entries: [{ rule: 'flush-silent', key: 'a', verdict: 'correct', violated: true }],
      dropped: 1,
    });
    expect(alignRuleAudit(audit, undefined)).toEqual({ entries: audit, dropped: 0 });
    expect(parseRuleHitsPack('')).toEqual([]);
  });
});

describe('parseRuleAudit', () => {
  it('跳过坏行与未知 verdict，同 rule+key 后写覆盖先写', () => {
    const text = [
      '{"rule":"flush-silent","key":"a","verdict":"wrong"}',
      'not json',
      '{"rule":"flush-silent","key":"b","verdict":"maybe"}',
      '{"rule":"flush-silent"}',
      '',
      '{"rule":"flush-silent","key":"a","verdict":"correct","reason":"复核"}',
    ].join('\n');
    const { entries, skipped } = parseRuleAudit(text);
    expect(skipped).toBe(3);
    expect(entries).toEqual([
      { rule: 'flush-silent', key: 'a', verdict: 'correct', reason: '复核' },
    ]);
    expect(parseRuleAudit('')).toEqual({ entries: [], skipped: 0 });
  });
});

describe('sampleRuleHits', () => {
  const leftover = (at: number, quiet: boolean) =>
    turn({
      at,
      events: [ev('leftover', { session: `s${at}`, body: '机密 SECRET 正文' })],
      steps: quiet
        ? silent
        : [tool('session_read', { args: { token: 'SECRET' } }), text('SECRET 已通知')],
    });

  it('每条规则不超过 perRule，违规 / 合规两层各占一半，文本都过脱敏', () => {
    const turns = Array.from({ length: 12 }, (_, index) => leftover(index * 20, index % 3 === 0));
    const samples = sampleRuleHits(turns, {
      perRule: 4,
      seed: 7,
      redactText: (value) => value.replaceAll('SECRET', '<redacted>'),
    });
    const forRule = samples.filter((sample) => sample.rule === 'leftover-speak');
    expect(forRule).toHaveLength(4);
    expect(forRule.filter((sample) => sample.violated)).toHaveLength(2);
    expect(forRule.filter((sample) => sample.stratum === 'compliant')).toHaveLength(2);
    expect(forRule.every((sample) => sample.reused === null)).toBe(true);
    expect(JSON.stringify(samples)).not.toContain('SECRET');
    expect(new Set(forRule.map((sample) => sample.key)).size).toBe(4);
    const again = sampleRuleHits(turns, { perRule: 4, seed: 7, redactText: (value) => value });
    expect(again.map((sample) => sample.key)).toEqual(samples.map((sample) => sample.key));
  });

  it('一层不够时由另一层补足', () => {
    // 4 个违规、1 个合规
    const turns = Array.from({ length: 5 }, (_, index) => leftover(index * 20, index !== 0));
    const forRule = sampleRuleHits(turns, {
      perRule: 4,
      redactText: (value) => value,
    }).filter((sample) => sample.rule === 'leftover-speak');
    expect(forRule.filter((sample) => sample.stratum === 'violated')).toHaveLength(3);
    expect(forRule.filter((sample) => sample.stratum === 'compliant')).toHaveLength(1);
  });

  it('旧包判过且判定没变的样本优先入选并沿用旧结论；判定变了的不沿用', () => {
    const turns = Array.from({ length: 12 }, (_, index) => leftover(index * 20, index % 2 === 0));
    const keep = turns[0]; // 违规
    const flipped = turns[1]; // 现在合规，旧包里记成违规
    const samples = sampleRuleHits(turns, {
      perRule: 4,
      seed: 3,
      redactText: (value) => value,
      previous: {
        pack: [
          { rule: 'leftover-speak', key: keep.key, violated: true, expect: 'speak', note: null },
          { rule: 'leftover-speak', key: flipped.key, violated: true, expect: 'speak', note: null },
        ],
        audit: [
          { rule: 'leftover-speak', key: keep.key, verdict: 'wrong', reason: '旧理由' },
          { rule: 'leftover-speak', key: flipped.key, verdict: 'correct' },
        ],
      },
    });
    const kept = samples.find((sample) => sample.key === keep.key);
    expect(kept?.reused).toEqual({ verdict: 'wrong', reason: '旧理由' });
    expect(samples.find((sample) => sample.key === flipped.key)?.reused ?? null).toBeNull();
    // 写回新结论文件的只有沿用的那条，带上抽检时的违规判定
    expect(carriedAudit(samples)).toEqual([
      { rule: 'leftover-speak', key: keep.key, verdict: 'wrong', reason: '旧理由', violated: true },
    ]);
  });

  it('重复类样本带上前一次到达的 key', () => {
    const first = turn({ at: 0, events: [ev('failed', { body: 'x' })], steps: said() });
    const again = turn({ at: 2, events: [ev('failed', { body: 'x' })], steps: said() });
    const [sample] = sampleRuleHits([first, again], {
      perRule: 5,
      redactText: (value) => value,
    }).filter((entry) => entry.rule === 'repeat-silent');
    expect(sample.prior).toMatchObject({ key: first.key, gapMs: 120_000, reaction: 'speak' });
  });

  it('空输入给空包', () => {
    expect(sampleRuleHits([], { perRule: 15, redactText: (value) => value })).toEqual([]);
  });
});

describe('renderP0Markdown', () => {
  it('报告不含对话原文，只有计数与 key', () => {
    const secretBody = '只在正文里出现的虚构句子';
    const turns = [
      turn({
        events: [ev('goal-blocked', { body: secretBody, head: secretBody })],
        steps: [text(secretBody)],
      }),
      turn({ at: 30, origin: 'typed', rawText: secretBody, steps: silent }),
    ];
    const md = renderP0Markdown(computeP0Metrics(turns), meta);
    expect(md).not.toContain(secretBody);
    expect(md).toContain('召回率');
  });
});
