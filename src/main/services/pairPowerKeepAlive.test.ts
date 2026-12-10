import type { SessionIdentity } from '@shared/builtinAgents';
import type { RendererAgentEvent, SessionSnapshot } from '@shared/types/agent';
import { describe, expect, it } from 'vitest';
import {
  applyPairPowerSubagentRuns,
  applyPairPowerTaskEvent,
  parseTrayPreventDisplaySleep,
  parseTraySleepPolicy,
  powerSaveBlockerKind,
  shouldHoldPairPowerKeepAlive,
} from './pairPowerKeepAlive';

const identity = (sessionId: string): SessionIdentity => ({
  sessionId,
  generation: '11111111-1111-4111-8111-111111111111',
});

const snapshot = (sessionId: string, status: SessionSnapshot['status']): SessionSnapshot =>
  ({
    identity: identity(sessionId),
    status,
    messages: [],
    commands: [],
  }) as SessionSnapshot;

describe('shouldHoldPairPowerKeepAlive', () => {
  it('默认策略：只有 agent 在跑才持锁', () => {
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', 0)).toBe(false);
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', 1)).toBe(true);
  });

  it('永远不休眠：没有 agent 也持锁', () => {
    expect(shouldHoldPairPowerKeepAlive('never', 0)).toBe(true);
  });

  it('脏值回落到有 agent 才持锁', () => {
    expect(parseTraySleepPolicy(undefined)).toBe('when-agent-running');
    expect(parseTraySleepPolicy('never')).toBe('never');
    expect(parseTraySleepPolicy('always')).toBe('when-agent-running');
  });

  it('只有显式 true 才在不休眠时阻止息屏', () => {
    expect(parseTrayPreventDisplaySleep(true)).toBe(true);
    expect(parseTrayPreventDisplaySleep(false)).toBe(false);
    expect(parseTrayPreventDisplaySleep('true')).toBe(false);
    expect(parseTrayPreventDisplaySleep(undefined)).toBe(false);
    expect(powerSaveBlockerKind(false)).toBe('prevent-app-suspension');
    expect(powerSaveBlockerKind(true)).toBe('prevent-display-sleep');
  });
});

describe('applyPairPowerTaskEvent', () => {
  it('status=running 记入任务，idle/failed 清除', () => {
    let running = new Set<string>();
    running = applyPairPowerTaskEvent(running, {
      type: 'status',
      identity: identity('a'),
      seq: 1,
      status: 'running',
    });
    expect([...running]).toEqual(['a']);

    running = applyPairPowerTaskEvent(running, {
      type: 'status',
      identity: identity('a'),
      seq: 2,
      status: 'idle',
    });
    expect(running.size).toBe(0);
  });

  it('全量 snapshot 以 running 会话重置集合', () => {
    let running = new Set(['stale']);
    running = applyPairPowerTaskEvent(running, {
      type: 'snapshot',
      sessions: [snapshot('a', 'running'), snapshot('b', 'idle')],
    });
    expect([...running]).toEqual(['a']);
  });

  it('worker-exited 清空任务', () => {
    const running = applyPairPowerTaskEvent(new Set(['a', 'b']), { type: 'worker-exited' });
    expect(running.size).toBe(0);
  });

  it('无关事件不改集合', () => {
    const prev = new Set(['a']);
    const next = applyPairPowerTaskEvent(prev, {
      type: 'message-upsert',
      identity: identity('a'),
      seq: 1,
      index: 0,
      message: { role: 'assistant', content: [] },
    } as RendererAgentEvent);
    expect(next).toEqual(prev);
  });

  it('父会话回到空闲后，仍在跑的后台子代理继续持锁，全部结束后释放', () => {
    let running = applyPairPowerTaskEvent(new Set<string>(), {
      type: 'status',
      identity: identity('parent'),
      seq: 1,
      status: 'running',
    });
    running = applyPairPowerTaskEvent(running, subagentUpdate('parent', 'bg-a', 'running'));
    running = applyPairPowerTaskEvent(running, subagentUpdate('parent', 'bg-b', 'running'));
    running = applyPairPowerTaskEvent(running, {
      type: 'status',
      identity: identity('parent'),
      seq: 2,
      status: 'idle',
    });
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', running.size)).toBe(true);

    running = applyPairPowerTaskEvent(running, subagentUpdate('parent', 'bg-a', 'done'));
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', running.size)).toBe(true);

    running = applyPairPowerTaskEvent(running, subagentUpdate('parent', 'bg-b', 'failed'));
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', running.size)).toBe(false);
  });

  it('worker 退出或会话消失时释放后台子代理持锁', () => {
    const held = applyPairPowerTaskEvent(
      new Set<string>(),
      subagentUpdate('parent', 'bg', 'running')
    );
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', held.size)).toBe(true);

    const exited = applyPairPowerTaskEvent(held, { type: 'worker-exited' });
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', exited.size)).toBe(false);

    const ended = applyPairPowerTaskEvent(held, {
      type: 'parent-ended',
      identity: identity('parent'),
      seq: 3,
      reason: 'closed',
    });
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', ended.size)).toBe(false);

    const cleared = applyPairPowerTaskEvent(held, { type: 'snapshot', sessions: [] });
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', cleared.size)).toBe(false);
  });

  it('全量快照没列出子代理时不丢掉仍在跑的后台子代理；列出空列表则释放', () => {
    const held = applyPairPowerTaskEvent(
      new Set<string>(),
      subagentUpdate('parent', 'bg', 'running')
    );
    const kept = applyPairPowerTaskEvent(held, {
      type: 'snapshot',
      sessions: [snapshot('parent', 'idle'), snapshot('other', 'idle')],
    });
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', kept.size)).toBe(true);

    const released = applyPairPowerTaskEvent(held, {
      type: 'snapshot',
      partial: true,
      sessions: [{ ...snapshot('parent', 'idle'), subagents: [] }],
    });
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', released.size)).toBe(false);
  });
});

describe('applyPairPowerSubagentRuns', () => {
  it('父会话空闲时，未结束的子代理 Run 仍持锁，替换为空后释放', () => {
    let running = applyPairPowerTaskEvent(new Set<string>(), {
      type: 'status',
      identity: identity('parent'),
      seq: 1,
      status: 'idle',
    });
    running = applyPairPowerSubagentRuns(running, 'parent', ['run-1', 'run-2']);
    running = applyPairPowerSubagentRuns(running, 'other', ['run-3']);
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', running.size)).toBe(true);

    running = applyPairPowerSubagentRuns(running, 'parent', ['run-2']);
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', running.size)).toBe(true);

    running = applyPairPowerSubagentRuns(running, 'parent', []);
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', running.size)).toBe(true);

    running = applyPairPowerTaskEvent(running, {
      type: 'status',
      identity: identity('other'),
      seq: 2,
      status: 'idle',
    });
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', running.size)).toBe(true);

    running = applyPairPowerSubagentRuns(running, 'other', []);
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', running.size)).toBe(false);
  });

  it('worker 退出、会话结束、空全量快照都会放掉进度租约', () => {
    const held = applyPairPowerSubagentRuns(new Set<string>(), 'parent', ['run-1']);
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', held.size)).toBe(true);

    expect(
      shouldHoldPairPowerKeepAlive(
        'when-agent-running',
        applyPairPowerTaskEvent(held, { type: 'worker-exited' }).size
      )
    ).toBe(false);
    expect(
      shouldHoldPairPowerKeepAlive(
        'when-agent-running',
        applyPairPowerTaskEvent(held, {
          type: 'parent-ended',
          identity: identity('parent'),
          seq: 4,
          reason: 'closed',
        }).size
      )
    ).toBe(false);
    expect(
      shouldHoldPairPowerKeepAlive(
        'when-agent-running',
        applyPairPowerTaskEvent(held, { type: 'snapshot', sessions: [] }).size
      )
    ).toBe(false);
  });

  it('放掉子代理租约时，仍在跑的父会话继续持锁', () => {
    let running = applyPairPowerTaskEvent(new Set<string>(), {
      type: 'status',
      identity: identity('parent'),
      seq: 1,
      status: 'running',
    });
    running = applyPairPowerSubagentRuns(running, 'parent', ['run-1']);
    running = applyPairPowerSubagentRuns(running, 'parent', []);
    expect(shouldHoldPairPowerKeepAlive('when-agent-running', running.size)).toBe(true);
  });
});

const subagentUpdate = (
  sessionId: string,
  agentId: string,
  status: 'running' | 'done' | 'failed'
): RendererAgentEvent =>
  ({
    type: 'subagent-update',
    identity: identity(sessionId),
    seq: 1,
    agent: { id: agentId, status },
  }) as RendererAgentEvent;
