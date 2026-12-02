import type { SecretaryTodo } from '@shared/types/secretary';
import { describe, expect, it } from 'vitest';
import {
  evaluatePrSnapshot,
  evaluateReleaseSnapshot,
  evaluateSessionEndTodo,
  GH_TRIGGER_POLL_MS,
  TodoGhTriggerPoller,
} from './todoTriggers';

function makeTodo(patch: Partial<SecretaryTodo> = {}): SecretaryTodo {
  return {
    id: 't1',
    text: '验证发版',
    createdAt: 1_000,
    updatedAt: 1_000,
    ...patch,
  };
}

describe('todoTriggers', () => {
  it('evaluatePrSnapshot handles pr_merged and closed-unmerged', () => {
    expect(
      evaluatePrSnapshot('pr_merged', 'org/repo', 12, { state: 'OPEN', mergedAt: null })
    ).toEqual({ hit: false });
    expect(
      evaluatePrSnapshot('pr_merged', 'org/repo', 12, {
        state: 'MERGED',
        mergedAt: '2026-11-30T00:00:00Z',
      })
    ).toEqual({ hit: true, firedText: 'org/repo PR #12 已合并' });
    expect(
      evaluatePrSnapshot('pr_merged', 'org/repo', 12, { state: 'CLOSED', mergedAt: null })
    ).toEqual({ hit: true, firedText: 'org/repo PR #12 已关闭（未合并）' });
  });

  it('evaluatePrSnapshot handles ci_passed safely (empty checks do not false-trigger; mixed CheckRun + StatusContext)', () => {
    expect(
      evaluatePrSnapshot('ci_passed', 'org/repo', 9, { state: 'OPEN', statusCheckRollup: [] })
    ).toEqual({ hit: false });
    expect(
      evaluatePrSnapshot('ci_passed', 'org/repo', 9, {
        state: 'OPEN',
        statusCheckRollup: [
          { status: 'COMPLETED', conclusion: 'SUCCESS' },
          { status: 'IN_PROGRESS', conclusion: null },
        ],
      })
    ).toEqual({ hit: false });
    expect(
      evaluatePrSnapshot('ci_passed', 'org/repo', 9, {
        state: 'OPEN',
        statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { state: 'SUCCESS' }],
      })
    ).toEqual({ hit: true, firedText: 'org/repo PR #9 CI 已全部通过（2 项）' });
    expect(
      evaluatePrSnapshot('ci_passed', 'org/repo', 9, { state: 'CLOSED', statusCheckRollup: [] })
    ).toEqual({ hit: true, firedText: 'org/repo PR #9 已关闭' });
  });

  it('evaluateReleaseSnapshot checks tag match, tag ref fallback, and uses since for untagged release', () => {
    const since = Date.parse('2026-11-29T00:00:00Z');
    expect(
      evaluateReleaseSnapshot('org/repo', undefined, since, [
        { tagName: 'v0.3.14', publishedAt: '2026-11-28T00:00:00Z' },
      ])
    ).toEqual({ hit: false });
    expect(
      evaluateReleaseSnapshot('org/repo', undefined, since, [
        { tagName: 'v0.3.15', publishedAt: '2026-11-30T00:00:00Z' },
      ])
    ).toEqual({ hit: true, firedText: 'org/repo 发布了新版本 v0.3.15' });
    expect(evaluateReleaseSnapshot('org/repo', 'v0.3.15', since, [], true)).toEqual({
      hit: true,
      firedText: 'org/repo 已打标签 v0.3.15',
    });
  });

  it('evaluateSessionEndTodo reuses dependencyState for done/failed/waiting', () => {
    const todo = makeTodo({
      waitFor: {
        text: '等会话结束',
        event: { kind: 'session_end', conversationId: 'c1' },
        since: 1000,
      },
    });
    expect(
      evaluateSessionEndTodo(
        todo,
        { conversationId: 'c1', present: true, state: 'running', stopped: false, tracked: true },
        '重构设置页'
      )
    ).toBeNull();
    expect(
      evaluateSessionEndTodo(
        todo,
        {
          conversationId: 'c1',
          present: true,
          state: 'idle',
          result: 'goal-complete',
          stopped: false,
          tracked: true,
        },
        '重构设置页'
      )
    ).toEqual({ todoId: 't1', firedText: '会话「重构设置页」已结束' });
  });

  it('TodoGhTriggerPoller deduplicates repo queries and backs off on gh errors without crashing', async () => {
    const poller = new TodoGhTriggerPoller();
    let calls = 0;
    let now = 10_000;
    const todos = [
      makeTodo({
        id: 'a',
        waitFor: { text: '等 PR', event: { kind: 'pr_merged', repo: 'o/r', pr: 7 }, since: 1000 },
      }),
      makeTodo({
        id: 'b',
        waitFor: { text: '等 CI', event: { kind: 'ci_passed', repo: 'o/r', pr: 7 }, since: 1000 },
      }),
    ];
    const first = await poller.poll(todos, {
      now: () => now,
      gh: async () => {
        calls += 1;
        return { code: 1, stdout: '', stderr: 'not logged into any GitHub hosts' };
      },
    });
    expect(calls).toBe(1);
    expect(first.hits).toEqual([]);
    expect(first.errorsChanged).toBe(true);
    expect(poller.currentErrors().a).toContain('gh 未登录');

    // Within backoff window: does not call gh again
    now += 60_000;
    await poller.poll(todos, {
      now: () => now,
      gh: async () => {
        calls += 1;
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    expect(calls).toBe(1);

    // After backoff expires: recovers and triggers hits
    now += GH_TRIGGER_POLL_MS;
    const recovered = await poller.poll(todos, {
      now: () => now,
      gh: async () => {
        calls += 1;
        return {
          code: 0,
          stdout: JSON.stringify({
            state: 'MERGED',
            mergedAt: '2026-11-30T01:00:00Z',
            statusCheckRollup: [],
          }),
          stderr: '',
        };
      },
    });
    expect(calls).toBe(2);
    expect(recovered.hits).toHaveLength(2);
    expect(poller.currentErrors()).toEqual({});
  });

  it('同一仓库同一 tag 的 tag 查询一轮只查一次', async () => {
    const poller = new TodoGhTriggerPoller();
    const calls: string[] = [];
    const wait = {
      text: '等 v1',
      event: { kind: 'release' as const, repo: 'o/r', tag: 'v1' },
      since: 1,
    };
    const hits = await poller.poll(
      [makeTodo({ id: 'a', waitFor: wait }), makeTodo({ id: 'b', waitFor: wait })],
      {
        now: () => 10_000,
        gh: async (args) => {
          calls.push(args[0] ?? '');
          if (args[0] === 'release') return { code: 0, stdout: '[]', stderr: '' };
          return { code: 0, stdout: '{}', stderr: '' };
        },
      }
    );
    expect(calls).toEqual(['release', 'api']);
    expect(hits.hits.map((hit) => hit.todoId)).toEqual(['a', 'b']);
  });

  it('命中结果带上等待条件快照，供落盘前核对', async () => {
    const poller = new TodoGhTriggerPoller();
    const waitFor = {
      text: '等 PR',
      event: { kind: 'pr_merged' as const, repo: 'o/r', pr: 7 },
      since: 42,
    };
    const { hits } = await poller.poll([makeTodo({ id: 'a', waitFor })], {
      now: () => 10_000,
      gh: async () => ({ code: 0, stdout: JSON.stringify({ state: 'MERGED' }), stderr: '' }),
    });
    expect(hits).toEqual([expect.objectContaining({ todoId: 'a', waitFor })]);
  });
});
