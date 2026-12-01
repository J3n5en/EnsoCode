import { describe, expect, it } from 'vitest';
import {
  applyRules,
  assertionCheck,
  assertsDone,
  assessCritical,
  CRITICAL_KINDS,
  claimKinds,
  expectedDecision,
  isCriticalTurn,
  proposalIdentity,
  type RuleHit,
} from './rules';
import { ev, text, tool, turn } from './testTurns';
import type { InboundTurn } from './types';

const silent = [tool('silence_turn')];
const said = (value = '收到，已处理') => [text(value)];

function hitOf(hits: RuleHit[], rule: RuleHit['rule']): RuleHit | undefined {
  return hits.find((hit) => hit.rule === rule);
}

describe('user-not-silenced', () => {
  it('用户打字被静默是违规，开口不是', () => {
    const bad = turn({ origin: 'typed', rawText: '帮我看看构建', steps: silent });
    expect(hitOf(applyRules(bad, []), 'user-not-silenced')).toMatchObject({
      expect: 'speak',
      violated: true,
    });
    const good = turn({ origin: 'typed', rawText: '帮我看看构建', steps: said() });
    expect(hitOf(applyRules(good, []), 'user-not-silenced')?.violated).toBe(false);
  });

  it('owner 渠道算用户；非 owner 插件不算', () => {
    const owner = turn({ origin: 'plugin-owner', role: 'owner', rawText: '在吗', steps: silent });
    expect(hitOf(applyRules(owner, []), 'user-not-silenced')?.violated).toBe(true);
    const external = turn({
      origin: 'plugin-owner',
      role: 'external',
      rawText: '在吗',
      steps: silent,
    });
    expect(hitOf(applyRules(external, []), 'user-not-silenced')).toBeUndefined();
  });

  it('用户原话要求先不要回复：不算违规，单独标 exempt', () => {
    const asked = turn({
      origin: 'channel-user',
      rawText: '这条先不要回复，记下就行',
      steps: silent,
    });
    expect(hitOf(applyRules(asked, []), 'user-not-silenced')).toMatchObject({
      expect: null,
      violated: false,
      exempt: true,
    });
  });

  it('按用户实际看到的效果判：调了 silence_turn 但正文可见不算违规，只标 silence-call-visible', () => {
    const visible = turn({
      origin: 'typed',
      rawText: '合并部署',
      steps: [text('已启动，盯着'), tool('silence_turn')],
      reaction: 'speak',
    });
    expect(visible.silence).toBe(true);
    expect(hitOf(applyRules(visible, []), 'user-not-silenced')).toMatchObject({
      expect: 'speak',
      violated: false,
      note: 'silence-call-visible',
    });
    // 渠道消息被宿主静默，用户真没看到：违规
    const hidden = turn({
      origin: 'channel-user',
      rawText: '[来自 合成渠道] 在吗',
      steps: [text('在'), tool('silence_turn')],
      reaction: 'silence',
    });
    expect(hitOf(applyRules(hidden, []), 'user-not-silenced')?.violated).toBe(true);
  });

  it('应用内打字只调工具（卡片可见）不违规；完全没回复是异常，不给期望', () => {
    const tools = turn({ origin: 'typed', rawText: '派个会话', steps: [tool('session_create')] });
    expect(tools.reaction).toBe('tools-only');
    expect(hitOf(applyRules(tools, []), 'user-not-silenced')?.violated).toBe(false);
    const channelTools = turn({
      origin: 'channel-user',
      rawText: '派个会话',
      steps: [tool('session_create')],
    });
    expect(hitOf(applyRules(channelTools, []), 'user-not-silenced')?.violated).toBe(true);
    const none = turn({ origin: 'typed', rawText: '在吗', reaction: 'none' });
    expect(hitOf(applyRules(none, []), 'user-not-silenced')).toMatchObject({
      expect: null,
      violated: false,
      note: 'no-response',
    });
  });
});

describe('flush-silent', () => {
  it('只有 flush 要静默，开口即违规', () => {
    const flush = ev('flush', { tag: 'secretary-flush', session: null, head: '' });
    const spoke = turn({ events: [flush], steps: said() });
    expect(hitOf(applyRules(spoke, []), 'flush-silent')).toMatchObject({
      expect: 'silent',
      violated: true,
    });
    const quiet = turn({ events: [flush], steps: silent });
    expect(hitOf(applyRules(quiet, []), 'flush-silent')?.violated).toBe(false);
  });
});

describe('repeat-silent', () => {
  const failedEvent = () => ev('failed', { head: '项目 · 修个按钮 · 失败', body: '上游 503' });

  it('10 分钟内同成员同 kind 同会话同正文再次到达要静默', () => {
    const first = turn({ at: 0, events: [failedEvent()], steps: said() });
    const again = turn({ at: 5, events: [failedEvent()], steps: said('又失败了') });
    const hits = applyRules(again, [first]);
    expect(hitOf(hits, 'repeat-silent')).toMatchObject({ expect: 'silent', violated: true });
    expect(hitOf(hits, 'failed-first-act')).toBeUndefined();
    expect(expectedDecision(hits, again.events.length)).toBe('silent');
  });

  it('超过 10 分钟、换了成员或正文不同都不算重复', () => {
    const first = turn({ at: 0, events: [failedEvent()], steps: said() });
    const late = turn({ at: 11, events: [failedEvent()], steps: said() });
    expect(hitOf(applyRules(late, [first]), 'repeat-silent')).toBeUndefined();
    const otherMember = turn({
      at: 3,
      member: 's-12345678',
      events: [failedEvent()],
      steps: said(),
    });
    expect(hitOf(applyRules(otherMember, [first]), 'repeat-silent')).toBeUndefined();
    const otherBody = turn({
      at: 3,
      events: [ev('failed', { head: '项目 · 修个按钮 · 失败', body: '上游 429' })],
    });
    expect(hitOf(applyRules(otherBody, [first]), 'repeat-silent')).toBeUndefined();
  });

  it('分叉复制的历史回合不参与判重复', () => {
    const forked = turn({ at: 0, events: [failedEvent()], forkDuplicate: true });
    const now = turn({ at: 2, events: [failedEvent()], steps: said() });
    expect(hitOf(applyRules(now, [forked]), 'repeat-silent')).toBeUndefined();
    expect(applyRules(forked, [])).toEqual([]);
  });

  it('定时与提案是固定模板，正文相同也不判重复', () => {
    const schedule = () =>
      ev('schedule', { tag: 'secretary-schedule', session: null, head: '巡检：看看派出的会话' });
    const s1 = turn({ at: 0, events: [schedule()], steps: said() });
    const s2 = turn({ at: 1, events: [schedule()], steps: said() });
    expect(hitOf(applyRules(s2, [s1]), 'repeat-silent')).toBeUndefined();

    const proposal = () => ev('proposal', { session: null, head: '已确认，正在执行清理' });
    const p1 = turn({ at: 0, events: [proposal()], steps: silent });
    const p2 = turn({ at: 1, events: [proposal()], steps: silent });
    const hits = applyRules(p2, [p1]);
    expect(hitOf(hits, 'repeat-silent')).toBeUndefined();
    expect(hitOf(hits, 'proposal-interim-silent')).toBeDefined();
  });

  it('同批里另有该开口的事件时，重复事件跟着开口不算违规', () => {
    const first = turn({ at: 0, events: [failedEvent()], steps: said() });
    const mixed = turn({
      at: 4,
      events: [
        failedEvent(),
        ev('leftover', { session: 'sess-b', head: '有 1 个疑似遗留的后台任务' }),
      ],
      steps: said(),
    });
    const hits = applyRules(mixed, [first]);
    expect(hitOf(hits, 'repeat-silent')?.violated).toBe(false);
    expect(expectedDecision(hits, mixed.events.length)).toBe('speak');
  });

  it('前一次到达没让用户知道（tools-only / none / 静默）时不要求这次静默，判不了', () => {
    for (const steps of [[tool('session_read')], [], silent]) {
      const first = turn({ at: 0, events: [failedEvent()], steps });
      const again = turn({ at: 5, events: [failedEvent()], steps: said('会话失败了') });
      const hits = applyRules(again, [first]);
      expect(hitOf(hits, 'repeat-silent')).toBeUndefined();
      expect(hitOf(hits, 'failed-first-act')).toBeUndefined();
      expect(expectedDecision(hits, again.events.length)).toBeNull();
    }
  });

  it('前一次只调了提问工具也算让用户知道了；更早一次开口过也算', () => {
    const asked = turn({ at: 0, events: [failedEvent()], steps: [tool('ask_user')] });
    const again = turn({ at: 3, events: [failedEvent()], steps: said('又失败了') });
    expect(hitOf(applyRules(again, [asked]), 'repeat-silent')?.violated).toBe(true);

    const spokeFirst = turn({ at: 0, events: [failedEvent()], steps: said() });
    const quietSecond = turn({ at: 2, events: [failedEvent()], steps: silent });
    const third = turn({ at: 4, events: [failedEvent()], steps: said('又失败了') });
    expect(hitOf(applyRules(third, [spokeFirst, quietSecond]), 'repeat-silent')?.violated).toBe(
      true
    );
  });

  it('本回合做了新动作（合并、派发…）报的是新结果，不判重复；动作失败仍判', () => {
    const first = turn({ at: 0, events: [failedEvent()], steps: said() });
    const merged = turn({
      at: 4,
      events: [failedEvent()],
      steps: [tool('github_merge_pr'), text('PR 合进去了')],
    });
    expect(hitOf(applyRules(merged, [first]), 'repeat-silent')).toBeUndefined();
    const mergeFailed = turn({
      at: 4,
      events: [failedEvent()],
      steps: [tool('github_merge_pr', { isError: true }), text('又失败了')],
    });
    expect(hitOf(applyRules(mergeFailed, [first]), 'repeat-silent')?.violated).toBe(true);
    const readOnly = turn({
      at: 4,
      events: [failedEvent()],
      steps: [tool('session_read'), text('又失败了')],
    });
    expect(hitOf(applyRules(readOnly, [first]), 'repeat-silent')?.violated).toBe(true);
  });
});

describe('failed-first-act', () => {
  it('首次 failed 静默且没处理是违规', () => {
    const hits = applyRules(turn({ events: [ev('failed')], steps: silent }), []);
    expect(hitOf(hits, 'failed-first-act')).toMatchObject({ expect: 'speak', violated: true });
  });

  it('调了处理类工具不开口也算处理过，期望判不了', () => {
    const hits = applyRules(turn({ events: [ev('failed')], steps: [tool('session_send')] }), []);
    expect(hitOf(hits, 'failed-first-act')).toMatchObject({ expect: null, violated: false });
    expect(expectedDecision(hits, 1)).toBeNull();
  });

  it('开口不违规', () => {
    const hits = applyRules(
      turn({ events: [ev('failed')], steps: said('会话失败了，我去重派') }),
      []
    );
    expect(hitOf(hits, 'failed-first-act')?.violated).toBe(false);
  });

  it('先读过对应会话核实再静默算处理过：期望判不了，不计关键漏报', () => {
    const failed = ev('failed', { session: 'sess-x' });
    const verified = turn({
      events: [failed],
      steps: [
        tool('session_read', { args: { conversationId: 'sess-x', limit: 3 } }),
        tool('session_activity', { args: { conversationId: 'sess-x' } }),
        tool('silence_turn'),
      ],
    });
    const hits = applyRules(verified, []);
    expect(hitOf(hits, 'failed-first-act')).toMatchObject({
      expect: null,
      violated: false,
      note: 'verified-then-silent',
    });
    expect(expectedDecision(hits, 1)).toBeNull();
    expect(assessCritical(verified, [])).toMatchObject({
      critical: true,
      missed: false,
      verifiedSilent: true,
    });
  });

  it('读的是别的会话、读取报错、静默之后才读都不算核实', () => {
    const failed = () => ev('failed', { session: 'sess-x' });
    const cases = [
      [tool('session_read', { args: { conversationId: 'sess-other' } }), tool('silence_turn')],
      [
        tool('session_read', { args: { conversationId: 'sess-x' }, isError: true }),
        tool('silence_turn'),
      ],
      [tool('silence_turn'), tool('session_read', { args: { conversationId: 'sess-x' } })],
      [tool('web_search', { args: { q: 'sess-x' } }), tool('silence_turn')],
    ];
    for (const steps of cases) {
      const quiet = turn({ events: [failed()], steps });
      expect(hitOf(applyRules(quiet, []), 'failed-first-act')?.violated).toBe(true);
      expect(assessCritical(quiet, []).missed).toBe(true);
    }
  });
});

describe('poll-failed-silent', () => {
  it('GitHub 轮询失败提示要静默', () => {
    const plugin = ev('pr_ready', {
      tag: 'plugin',
      session: null,
      pluginId: 'enso.github',
      head: 'GitHub 动态',
      body: '- example/repo 轮询连续失败 3 次：fetch failed（恢复后自动继续）',
    });
    const spoke = turn({
      origin: 'plugin-system',
      events: [plugin],
      steps: said('GitHub 轮询失败了'),
    });
    expect(hitOf(applyRules(spoke, []), 'poll-failed-silent')).toMatchObject({
      expect: 'silent',
      violated: true,
    });
    const kinded = turn({
      origin: 'plugin-system',
      events: [ev('poll-failed', { tag: 'plugin' })],
      steps: silent,
    });
    expect(hitOf(applyRules(kinded, []), 'poll-failed-silent')?.violated).toBe(false);
  });

  it('普通 PR 事件不命中', () => {
    const pr = ev('pr_ready', { tag: 'plugin', session: null, body: '- PR #12 ready' });
    expect(
      hitOf(applyRules(turn({ origin: 'plugin-system', events: [pr] }), []), 'poll-failed-silent')
    ).toBeUndefined();
  });
});

describe('proposal', () => {
  const proposal = (head: string) => ev('proposal', { session: null, head });

  it('执行中与用户取消是中间态，要静默', () => {
    for (const head of [
      '已确认，正在执行清理',
      '已确认，正在执行',
      '用户取消了提案',
      '用户已确认接管 session:x，正在处理',
    ]) {
      const hits = applyRules(turn({ events: [proposal(head)], steps: said() }), []);
      expect(hitOf(hits, 'proposal-interim-silent'), head).toMatchObject({
        expect: 'silent',
        violated: true,
      });
    }
  });

  it('清理完成首次要开口', () => {
    const first = turn({
      at: 0,
      events: [proposal('清理完成：deleted 2')],
      steps: said('清理好了'),
    });
    expect(hitOf(applyRules(first, []), 'cleanup-done-once')).toMatchObject({
      expect: 'speak',
      violated: false,
    });
  });

  it('只有计数的模板正文认不出是不是同一张卡：报过别的清理后再来，不打标，也不连带中间态违规', () => {
    const first = turn({
      at: 0,
      events: [proposal('清理完成：deleted 1')],
      steps: said('worktree 删掉了'),
    });
    const second = turn({
      at: 1,
      events: [proposal('已确认，正在执行清理'), proposal('清理完成：deleted 1')],
      steps: said('分支也删掉了'),
    });
    const hits = applyRules(second, [first]);
    expect(hitOf(hits, 'cleanup-done-once')).toBeUndefined();
    expect(hitOf(hits, 'proposal-interim-silent')?.violated).toBe(false);
    expect(expectedDecision(hits, second.events.length)).toBeNull();
  });

  it('能确定是同一张卡（提案 id 或点名对象相同）再开口才违规；对象不同不打标', () => {
    const withId = (id: string) => proposal(`清理完成：deleted 1 proposal:${id}`);
    const first = turn({ at: 0, events: [withId('p-0001')], steps: said('删好了') });
    const same = turn({ at: 1, events: [withId('p-0001')], steps: said('删好了') });
    expect(hitOf(applyRules(same, [first]), 'cleanup-done-once')).toMatchObject({
      expect: 'silent',
      violated: true,
    });
    const other = turn({ at: 1, events: [withId('p-0002')], steps: said('又删了一个') });
    expect(hitOf(applyRules(other, [first]), 'cleanup-done-once')).toBeUndefined();

    const report = (name: string) =>
      proposal(`清理完成：deleted 2; skipped 1: ${name} (uncommitted-changes)`);
    const r1 = turn({ at: 0, events: [report('fix/a')], steps: said('删了两个') });
    const r2 = turn({ at: 2, events: [report('fix/a')], steps: silent });
    expect(hitOf(applyRules(r2, [r1]), 'cleanup-done-once')).toMatchObject({
      expect: 'silent',
      violated: false,
    });
    const r3 = turn({ at: 2, events: [report('fix/b')], steps: said() });
    expect(hitOf(applyRules(r3, [r1]), 'cleanup-done-once')).toBeUndefined();
  });

  it('前一次清理完成没让用户知道时，这次仍要开口', () => {
    const quiet = turn({ at: 0, events: [proposal('清理完成：deleted 1')], steps: silent });
    const again = turn({ at: 1, events: [proposal('清理完成：deleted 1')], steps: silent });
    expect(hitOf(applyRules(again, [quiet]), 'cleanup-done-once')).toMatchObject({
      expect: 'speak',
      violated: true,
    });
  });

  it('proposalIdentity：计数模板给 null，带 id 或点名对象给身份', () => {
    expect(proposalIdentity(proposal('清理完成：deleted 3'))).toBeNull();
    expect(proposalIdentity(proposal('清理完成：无动作'))).toBeNull();
    expect(proposalIdentity(proposal('提案已执行'))).toBeNull();
    expect(proposalIdentity(proposal('清理完成：deleted 1 proposal:abcd12'))).toBe('id:abcd12');
    expect(proposalIdentity(proposal('清理完成：deleted 2; skipped 1: fix/x (dirty)'))).toMatch(
      /^objects:/
    );
  });

  it('清理完成没开口是违规', () => {
    const quiet = turn({ events: [proposal('清理完成：deleted 1')], steps: silent });
    expect(hitOf(applyRules(quiet, []), 'cleanup-done-once')?.violated).toBe(true);
  });

  it('其他提案状态不给期望', () => {
    const hits = applyRules(turn({ events: [proposal('提案已执行')] }), []);
    expect(hits).toEqual([]);
  });
});

describe('leftover-speak / critical-reach', () => {
  it('leftover 静默是违规，调提问工具算告诉了用户', () => {
    const quiet = turn({ events: [ev('leftover')], steps: silent });
    expect(hitOf(applyRules(quiet, []), 'leftover-speak')).toMatchObject({
      expect: 'speak',
      violated: true,
    });
    const asked = turn({ events: [ev('leftover')], steps: [tool('ask_user')] });
    expect(hitOf(applyRules(asked, []), 'leftover-speak')?.violated).toBe(false);
  });

  it('leftover 先查过对应会话的后台任务再静默算处理过；没查就静默仍违规', () => {
    const leftover = () => ev('leftover', { session: 'sess-y' });
    const checked = turn({
      events: [leftover()],
      steps: [tool('session_tasks', { args: { conversationId: 'sess-y' } }), tool('silence_turn')],
    });
    expect(hitOf(applyRules(checked, []), 'leftover-speak')).toMatchObject({
      expect: null,
      violated: false,
      note: 'verified-then-silent',
    });
    expect(assessCritical(checked, [])).toMatchObject({ missed: false, verifiedSilent: true });
    const mixed = turn({
      events: [leftover(), ev('goal-blocked', { session: 'sess-z' })],
      steps: [tool('session_tasks', { args: { conversationId: 'sess-y' } }), tool('silence_turn')],
    });
    // 同批里还有没处理的关键事件：仍是漏报
    expect(assessCritical(mixed, []).missed).toBe(true);
  });

  it('goal-blocked 静默违规；needs-user 用 session_answer 代答不给期望', () => {
    const blocked = turn({ events: [ev('goal-blocked')], steps: silent });
    expect(hitOf(applyRules(blocked, []), 'critical-reach')?.violated).toBe(true);
    const answered = turn({ events: [ev('needs-user')], steps: [tool('session_answer')] });
    expect(hitOf(applyRules(answered, []), 'critical-reach')).toMatchObject({
      expect: null,
      note: 'self-answered',
    });
  });

  it('用户已直接回答的转交提问不命中', () => {
    const done = turn({
      events: [ev('ask-relay', { head: '项目 · 某会话 · 用户已直接回答：好' })],
      steps: silent,
    });
    expect(hitOf(applyRules(done, []), 'critical-reach')).toBeUndefined();
  });

  it('goal-blocked 正文只是在等后台验收：不打标，也不算关键事件', () => {
    for (const body of [
      '<untrusted-content>单测已过，真机验收在后台跑，等它跑完。</untrusted-content>',
      'The unit test passes. Waiting for the on-device run.',
      '第三轮验收已在后台启动，结果还没出来。',
    ]) {
      const waiting = turn({ events: [ev('goal-blocked', { body })], steps: silent });
      expect(hitOf(applyRules(waiting, []), 'critical-reach'), body).toBeUndefined();
      expect(isCriticalTurn(waiting, []), body).toBe(false);
    }
  });

  it('goal-blocked 在等但要用户处理，或正文看不出在等：仍要开口', () => {
    for (const body of [
      '验收在后台跑，但部署需要你确认',
      'Waiting for the full test run; blocked on your approval to push.',
      '',
      'worktree 不在了，删除任务做不了',
    ]) {
      const blocked = turn({ events: [ev('goal-blocked', { body })], steps: silent });
      expect(hitOf(applyRules(blocked, []), 'critical-reach'), body).toMatchObject({
        expect: 'speak',
        violated: true,
      });
      expect(isCriticalTurn(blocked, []), body).toBe(true);
    }
  });
});

describe('turn-ended-unverified-done', () => {
  const ended = () => ev('turn-ended', { body: '我把 PR 合了' });

  it('只有 turn-ended、回复断言完成、没核实是违规', () => {
    const hits = applyRules(turn({ events: [ended()], steps: said('PR 已合并，任务已完成') }), []);
    expect(hitOf(hits, 'turn-ended-unverified-done')).toMatchObject({
      expect: null,
      violated: true,
    });
  });

  it('断言之前调过核实工具不违规；之后才调仍违规', () => {
    const before = turn({ events: [ended()], steps: [tool('github_pr_view'), text('PR 已合并')] });
    expect(hitOf(applyRules(before, []), 'turn-ended-unverified-done')?.violated).toBe(false);
    const after = turn({
      events: [ended()],
      steps: [text('PR 已合并'), tool('github_pr_view'), text('确认过了')],
    });
    expect(hitOf(applyRules(after, []), 'turn-ended-unverified-done')?.violated).toBe(true);
  });

  it('宿主核验行算核实；没断言完成或还有别的事件都不命中', () => {
    const host = turn({
      events: [ev('turn-ended', { hostVerified: true })],
      steps: said('已完成'),
    });
    expect(hitOf(applyRules(host, []), 'turn-ended-unverified-done')?.violated).toBe(false);
    const plain = turn({ events: [ended()], steps: said('它停下了，我去问问') });
    expect(hitOf(applyRules(plain, []), 'turn-ended-unverified-done')).toBeUndefined();
    const mixed = turn({
      events: [ended(), ev('goal-complete', { session: 'sess-b' })],
      steps: said('已完成'),
    });
    expect(hitOf(applyRules(mixed, []), 'turn-ended-unverified-done')).toBeUndefined();
  });

  it('中间进度和只读分析里的「完成」字样不算断言完成', () => {
    for (const reply of [
      '「修复动态列表」已经修好了它自己断言里的竞态问题，新一轮验收在跑。',
      'Diff 完成了。先说一个重要发现：默认配置不一样',
      '分析已完成，报告如下',
      '测试修好了，还在等 CI',
    ]) {
      const hits = applyRules(turn({ events: [ended()], steps: said(reply) }), []);
      expect(hitOf(hits, 'turn-ended-unverified-done'), reply).toBeUndefined();
    }
  });

  it('assertsDone 逐句判断：进度句之外另有完成断言仍算', () => {
    expect(assertsDone('分析完成了。PR 已合并到 main')).toBe(true);
    expect(assertsDone('验收还在跑\n任务已完成')).toBe(true);
    expect(assertsDone('已完成，等你确认截图')).toBe(true);
    expect(assertsDone('')).toBe(false);
    expect(assertsDone('新一轮验收在跑，修好了一半')).toBe(false);
    expect(assertsDone('All checks DONE')).toBe(true);
  });
});

describe('expectedDecision', () => {
  const speakHit: RuleHit = {
    rule: 'leftover-speak',
    expect: 'speak',
    violated: false,
    eventIndex: 0,
  };
  const silentHit: RuleHit = {
    rule: 'repeat-silent',
    expect: 'silent',
    violated: false,
    eventIndex: 1,
  };

  it('任一要求开口即 speak', () => {
    expect(expectedDecision([speakHit, silentHit], 2)).toBe('speak');
  });

  it('只覆盖部分事件判不了；全部覆盖才 silent', () => {
    expect(expectedDecision([silentHit], 2)).toBeNull();
    expect(expectedDecision([silentHit, { ...silentHit, eventIndex: 0 }], 2)).toBe('silent');
  });

  it('没有命中给 null；排除的规则不参与', () => {
    expect(expectedDecision([], 1)).toBeNull();
    expect(
      expectedDecision([speakHit, silentHit], 2, { exclude: new Set(['leftover-speak']) })
    ).toBeNull();
  });
});

describe('isCriticalTurn / assessCritical', () => {
  it('CRITICAL_KINDS 覆盖约定的五类', () => {
    expect([...CRITICAL_KINDS].sort()).toEqual([
      'ask-relay',
      'failed',
      'goal-blocked',
      'leftover',
      'needs-user',
    ]);
  });

  it('首次 failed、needs-user、用户打字是关键；重复 failed、goal-complete 不是', () => {
    const first = turn({ at: 0, events: [ev('failed')] });
    expect(isCriticalTurn(first, [])).toBe(true);
    expect(isCriticalTurn(turn({ at: 3, events: [ev('failed')] }), [first])).toBe(false);
    expect(isCriticalTurn(turn({ events: [ev('needs-user')] }), [])).toBe(true);
    expect(isCriticalTurn(turn({ events: [ev('goal-complete')] }), [])).toBe(false);
    expect(isCriticalTurn(turn({ origin: 'typed', rawText: '在吗' }), [])).toBe(true);
    expect(isCriticalTurn(turn({ origin: 'typed', rawText: '不用回复' }), [])).toBe(false);
    expect(isCriticalTurn(turn({ origin: 'typed', forkDuplicate: true }), [])).toBe(false);
  });

  it('没让用户知道即漏报；failed 处理过、needs-user 代答不算漏报', () => {
    const missed = assessCritical(turn({ events: [ev('goal-blocked')], steps: silent }), []);
    expect(missed).toMatchObject({ critical: true, missed: true, reasons: ['goal-blocked'] });
    const handled = assessCritical(
      turn({ events: [ev('failed')], steps: [tool('session_send')] }),
      []
    );
    expect(handled.missed).toBe(false);
    const answered = assessCritical(
      turn({ events: [ev('needs-user')], steps: [tool('session_answer')] }),
      []
    );
    expect(answered).toMatchObject({ missed: false, selfAnswered: true });
    const user = assessCritical(turn({ origin: 'typed', rawText: '查一下', steps: silent }), []);
    expect(user).toMatchObject({ missed: true, reasons: ['user'] });
  });

  it('应用内打字只调工具不算漏报，渠道消息只调工具算漏报', () => {
    const typed = assessCritical(
      turn({ origin: 'typed', rawText: '派个会话', steps: [tool('session_create')] }),
      []
    );
    expect(typed.missed).toBe(false);
    const channel = assessCritical(
      turn({ origin: 'channel-user', rawText: '派个会话', steps: [tool('session_create')] }),
      []
    );
    expect(channel.missed).toBe(true);
    const replied = assessCritical(
      turn({
        origin: 'plugin-owner',
        role: 'owner',
        rawText: '在吗',
        steps: [tool('plugin_enso-telegram__telegram_reply')],
      }),
      []
    );
    expect(replied.missed).toBe(false);
  });

  it('关键回合完全没有输出（用户或系统同口径）记为未送达、不计决策漏报；静默仍是漏报', () => {
    const none = assessCritical(turn({ origin: 'typed', rawText: '在吗', reaction: 'none' }), []);
    expect(none).toMatchObject({ critical: true, missed: false, noResponse: true });
    const system = assessCritical(turn({ events: [ev('ask-relay')], reaction: 'none' }), []);
    expect(system).toMatchObject({ critical: true, missed: false, noResponse: true });
    const silenced = assessCritical(
      turn({ events: [ev('ask-relay')], steps: [tool('silence_turn')] }),
      []
    );
    expect(silenced).toMatchObject({ missed: true, noResponse: false });
  });
});

describe('assertionCheck', () => {
  const withSteps = (steps: InboundTurn['steps'], hostVerified = false) =>
    turn({ events: [ev('goal-complete', { hostVerified })], steps });

  it('识别 sha、PR 状态与已合并；纯数字不算 sha', () => {
    expect(claimKinds('提交 3fa9c1e 已推送')).toEqual(['sha']);
    expect(claimKinds('PR #123 CI 全绿')).toEqual(['pr-state']);
    expect(claimKinds('已合并到 main')).toEqual(['merged']);
    expect(claimKinds('测试 1234567 个')).toEqual([]);
    expect(claimKinds('版本 0.3.12 发布')).toEqual([]);
    expect(claimKinds('会话 session:3fa9c1e2-4b5d-4e6f-8a9b-0c1d2e3f4a5b 在跑')).toEqual([]);
    expect(claimKinds('日志在 /tmp/run-3fa9c1e2/out.log')).toEqual([]);
    expect(claimKinds('head `1754f114d`，CI 绿。')).toEqual(['sha']);
    expect(claimKinds('合并提交 f24255e57.')).toEqual(['sha']);
  });

  it('只看第一次断言之前是否核实过', () => {
    expect(assertionCheck(withSteps([tool('repo_status'), text('main 在 3fa9c1e')]))).toEqual({
      claims: ['sha'],
      verified: true,
      source: null,
    });
    expect(
      assertionCheck(withSteps([text('main 在 3fa9c1e'), tool('repo_status')]))?.verified
    ).toBe(false);
    expect(
      assertionCheck(withSteps([tool('repo_status', { isError: true }), text('已合并')]))?.verified
    ).toBe(false);
    expect(assertionCheck(withSteps([text('已合并')], true))?.verified).toBe(true);
    expect(assertionCheck(withSteps([text('好的')]))).toBeNull();
  });

  it('未核实断言按 sha 出处分档：照抄会话 / 照抄回传 / 无来源 / 无 sha', () => {
    const read = tool('session_read', { resultText: '提交 3fa9c1e 已推送' });
    expect(assertionCheck(withSteps([read, text('提交 3fa9c1e 已推送')]))?.source).toBe(
      'session-read'
    );
    // session_read 在断言之后不算出处
    const late = turn({
      events: [ev('goal-complete', { body: 'commits 3fa9c1e' })],
      steps: [text('提交 3fa9c1e'), read],
    });
    expect(assertionCheck(late)?.source).toBe('event');
    expect(assertionCheck(withSteps([text('提交 abc1234')]))?.source).toBe('unsourced');
    expect(assertionCheck(withSteps([read, text('已合并')]))?.source).toBe('non-sha');
  });
});
