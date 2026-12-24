import { describe, expect, it } from 'vitest';
import {
  applyHeadlessGoalSignal,
  applyHeadlessQueueAction,
  emptyHeadlessRuntime,
  GOAL_AUTO_TURN_LIMIT,
  onHeadlessIdle,
} from './headlessQueue';

const ids = () => {
  let n = 0;
  return () => `q${++n}`;
};

describe('headless queue', () => {
  it('enqueues while running and flushes the head item on idle', () => {
    const running = { ...emptyHeadlessRuntime(), started: true, status: 'running' };
    const queued = applyHeadlessQueueAction(
      running,
      { type: 'enqueue', sessionId: 's', text: 'later' },
      ids()
    );
    expect(queued.deliver).toBeUndefined();
    expect(queued.runtime.queued).toHaveLength(1);
    const idle = onHeadlessIdle(queued.runtime);
    expect(idle.deliver).toEqual({
      kind: 'prompt',
      text: 'later',
      images: undefined,
      queuedId: 'q1',
    });
    expect(idle.runtime.queued).toHaveLength(0);
  });

  it('does not auto-deliver after a user abort', () => {
    const runtime = {
      ...emptyHeadlessRuntime(),
      started: true,
      status: 'running',
      abortRequested: true,
      queued: [{ id: 'q1', text: 'nope' }],
    };
    const idle = onHeadlessIdle(runtime);
    expect(idle.deliver).toBeUndefined();
    expect(idle.runtime.abortRequested).toBe(false);
    expect(idle.runtime.queued).toHaveLength(1);
  });

  it('steers a queued item into the current turn', () => {
    const runtime = {
      ...emptyHeadlessRuntime(),
      started: true,
      status: 'running',
      queued: [{ id: 'q1', text: 'now' }],
    };
    const sent = applyHeadlessQueueAction(
      runtime,
      { type: 'queue-send-now', sessionId: 's', messageId: 'q1' },
      ids()
    );
    expect(sent.deliver).toEqual({
      kind: 'steer',
      text: 'now',
      images: undefined,
      queuedId: 'q1',
    });
  });

  it('pauses goal continuation at the automatic turn cap', () => {
    const runtime = {
      ...emptyHeadlessRuntime(),
      started: true,
      status: 'idle',
      goal: { text: 'ship it', status: 'active' as const, autoTurns: GOAL_AUTO_TURN_LIMIT },
    };
    const idle = onHeadlessIdle(runtime);
    expect(idle.deliver).toBeUndefined();
    expect(idle.runtime.goal?.status).toBe('paused');
    expect(idle.runtime.goal?.note).toBe('automatic-turn limit (25) reached');
  });

  it('does not continue the goal while the turn awaits its own reminder, but still flushes the queue', () => {
    const goal = { text: 'ship it', status: 'active' as const, autoTurns: 0 };
    const idleRuntime = { ...emptyHeadlessRuntime(), started: true, status: 'running', goal };
    expect(onHeadlessIdle(idleRuntime).deliver?.kind).toBe('prompt');
    const waiting = onHeadlessIdle(idleRuntime, { awaitingReminder: true });
    expect(waiting.deliver).toBeUndefined();
    expect(waiting.runtime.goal).toEqual(goal);
    const queued = onHeadlessIdle(
      { ...idleRuntime, queued: [{ id: 'q1', text: 'user says' }] },
      { awaitingReminder: true }
    );
    expect(queued.deliver).toEqual({
      kind: 'prompt',
      text: 'user says',
      images: undefined,
      queuedId: 'q1',
    });
  });

  it('stops continuation after a goal signal', () => {
    const runtime = {
      ...emptyHeadlessRuntime(),
      started: true,
      status: 'idle' as const,
      goal: { text: 'ship it', status: 'active' as const, autoTurns: 1 },
    };
    const completed = applyHeadlessGoalSignal(runtime, 'complete', 'shipped');
    expect(completed.goal).toMatchObject({ status: 'completed', note: 'shipped' });
    expect(onHeadlessIdle(completed).deliver).toBeUndefined();

    const blocked = applyHeadlessGoalSignal(runtime, 'blocked', 'need a token');
    expect(blocked.goal?.status).toBe('blocked');
    const waiting = applyHeadlessGoalSignal(runtime, 'wait', 'ci');
    expect(waiting.goal?.status).toBe('waiting');
    expect(applyHeadlessGoalSignal(emptyHeadlessRuntime(), 'complete', 'x').goal).toBeUndefined();
  });

  it('honors a caller-supplied automatic turn limit', () => {
    const runtime = {
      ...emptyHeadlessRuntime(),
      started: true,
      status: 'idle' as const,
      goal: { text: 'ship it', status: 'active' as const, autoTurns: 1 },
    };
    const idle = onHeadlessIdle(runtime, { autoTurnLimit: 1 });
    expect(idle.deliver).toBeUndefined();
    expect(idle.runtime.goal?.note).toBe('automatic-turn limit (1) reached');
  });

  it('skips a held head item and delivers the next executable one', () => {
    const runtime = {
      ...emptyHeadlessRuntime(),
      started: true,
      status: 'idle',
      queued: [
        { id: 'q1', text: 'editing', held: true },
        { id: 'q2', text: 'next' },
      ],
    };
    const idle = onHeadlessIdle(runtime);
    expect(idle.deliver).toEqual({
      kind: 'prompt',
      text: 'next',
      images: undefined,
      queuedId: 'q2',
    });
    expect(idle.runtime.queued).toEqual([{ id: 'q1', text: 'editing', held: true }]);
  });

  it('delivers nothing while the only queued item is held', () => {
    const runtime = {
      ...emptyHeadlessRuntime(),
      started: true,
      status: 'idle',
      queued: [{ id: 'q1', text: 'editing', held: true }],
    };
    const idle = onHeadlessIdle(runtime);
    expect(idle.deliver).toBeUndefined();
    expect(idle.runtime.queued).toEqual([{ id: 'q1', text: 'editing', held: true }]);
  });

  it('saving an edited held item clears held and flushes its new text when idle', () => {
    const runtime = {
      ...emptyHeadlessRuntime(),
      started: true,
      status: 'idle',
      queued: [{ id: 'q1', text: 'old', held: true }],
    };
    const saved = applyHeadlessQueueAction(
      runtime,
      { type: 'queue-update', sessionId: 's', messageId: 'q1', text: 'new' },
      ids()
    );
    expect(saved.deliver).toEqual({
      kind: 'prompt',
      text: 'new',
      images: undefined,
      queuedId: 'q1',
    });
    expect(saved.runtime.queued).toEqual([]);
  });

  it('does not send a held item through send-now or interrupt-send', () => {
    const runtime = {
      ...emptyHeadlessRuntime(),
      started: true,
      status: 'running',
      queued: [{ id: 'q1', text: 'editing', held: true }],
    };
    const sent = applyHeadlessQueueAction(
      runtime,
      { type: 'queue-send-now', sessionId: 's', messageId: 'q1' },
      ids()
    );
    expect(sent.deliver).toBeUndefined();
    expect(sent.runtime.queued).toEqual([{ id: 'q1', text: 'editing', held: true }]);
    const interrupted = applyHeadlessQueueAction(
      runtime,
      { type: 'queue-interrupt-send', sessionId: 's', messageId: 'q1' },
      ids()
    );
    expect(interrupted.abort).toBeUndefined();
    expect(interrupted.runtime.queued).toEqual([{ id: 'q1', text: 'editing', held: true }]);
  });
});
