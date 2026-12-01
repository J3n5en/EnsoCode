import type { ConversationsPatch } from '@shared/conversationsPatch';
import { DUPLICATE_QUEUED_DELIVERY, type RendererAgentEvent } from '@shared/types/agent';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rows: {} as Record<string, Record<string, unknown>>,
  mergedListeners: new Set<(patch: ConversationsPatch) => void>(),
}));

vi.mock('./remoteRenderer/conversationSync', () => ({
  onConversationsMerged: (listener: (patch: ConversationsPatch) => void) => {
    mocks.mergedListeners.add(listener);
    return () => mocks.mergedListeners.delete(listener);
  },
}));

vi.mock('../ipc/settings', () => ({
  readPersistedConversation: (id: string) => mocks.rows[id] ?? null,
  readPersistedConversations: () => mocks.rows,
  patchConversationsState: (
    mutate: (state: { conversations: Record<string, Record<string, unknown>> }) => void
  ) => {
    mutate({ conversations: mocks.rows });
    return true;
  },
}));

import {
  configurePairSessionHost,
  handlePairHeadlessAgentEvent,
  headlessIdleBlocks,
  type PairSessionHostAgent,
  resetStallBeatsForSystemResume,
  setPairHeadless,
} from './pairSessionHost';

const SID = 's1';

function fakeAgent(overrides: Partial<PairSessionHostAgent> = {}) {
  const agent = {
    isAlive: () => true,
    requestSnapshot: vi.fn(),
    spawn: vi.fn(async () => ({ ok: true })),
    prompt: vi.fn(),
    steer: vi.fn(),
    abort: vi.fn(),
    setModel: vi.fn(),
    setReasoning: vi.fn(),
    setThinking: vi.fn(),
    compact: vi.fn(),
    rewind: vi.fn(),
    retry: vi.fn(),
    stopTask: vi.fn(),
    stopSubagent: vi.fn(),
    createAuthority: vi.fn(),
    worktreePath: () => undefined,
    worktreeMissing: () => false,
    projectPath: () => undefined,
    loadLocalSkills: () => false,
    summarizeTitle: vi.fn(async () => ({ ok: true })),
    stallTimeoutMs: () => 60_000,
    liveStatus: () => 'idle' as const,
    ...overrides,
  };
  configurePairSessionHost(agent);
  return agent;
}

const status = (value: string) =>
  ({
    type: 'status',
    status: value,
    identity: { sessionId: SID },
  }) as unknown as RendererAgentEvent;
const event = (body: Record<string, unknown>) =>
  ({ identity: { sessionId: SID }, ...body }) as unknown as RendererAgentEvent;

const userMessage = (text: string) =>
  event({
    type: 'message-upsert',
    message: { role: 'user', content: [{ type: 'text', text }] },
  });

const emitMerged = (queuedMessages: { id: string; text: string }[]) => {
  mocks.rows[SID] = { ...mocks.rows[SID], queuedMessages };
  const patch: ConversationsPatch = {
    upserts: { [SID]: { set: { queuedMessages }, unset: [] } },
    removes: [],
  };
  for (const listener of mocks.mergedListeners) listener(patch);
};

beforeEach(() => {
  vi.useFakeTimers();
  mocks.rows = { [SID]: { id: SID, title: '', projectId: 'p' } };
});

afterEach(() => {
  setPairHeadless(false);
  vi.useRealTimers();
});

describe('headless stall watchdog', () => {
  it('aborts a silent running turn, then retries once it settles', () => {
    const agent = fakeAgent();
    setPairHeadless(true);
    handlePairHeadlessAgentEvent(status('running'));

    vi.advanceTimersByTime(59_000);
    expect(agent.abort).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    expect(agent.abort).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_000);
    expect(agent.abort).toHaveBeenCalledTimes(1);

    handlePairHeadlessAgentEvent(status('idle'));
    vi.advanceTimersByTime(1_000);
    expect(agent.retry).toHaveBeenCalledWith(SID);
  });

  it('treats output and running tool deadlines as heartbeats', () => {
    const agent = fakeAgent();
    setPairHeadless(true);
    handlePairHeadlessAgentEvent(status('running'));
    vi.advanceTimersByTime(50_000);
    handlePairHeadlessAgentEvent(
      event({ type: 'tool-output', toolCallId: 't', output: 'x', deadlineAt: Date.now() + 120_000 })
    );
    vi.advanceTimersByTime(150_000);
    expect(agent.abort).not.toHaveBeenCalled();
    vi.advanceTimersByTime(40_000);
    expect(agent.abort).toHaveBeenCalledTimes(1);
  });

  it('stays off when the timeout setting is 0 or approvals are pending', () => {
    const off = fakeAgent({ stallTimeoutMs: () => 0 });
    setPairHeadless(true);
    handlePairHeadlessAgentEvent(status('running'));
    vi.advanceTimersByTime(600_000);
    expect(off.abort).not.toHaveBeenCalled();
    setPairHeadless(false);

    const agent = fakeAgent();
    setPairHeadless(true);
    handlePairHeadlessAgentEvent(status('running'));
    handlePairHeadlessAgentEvent(event({ type: 'approval-request' }));
    vi.advanceTimersByTime(600_000);
    expect(agent.abort).not.toHaveBeenCalled();
  });

  it('审批处理完后生成再次卡住，看门狗照常中止', () => {
    const agent = fakeAgent();
    setPairHeadless(true);
    handlePairHeadlessAgentEvent(status('running'));
    handlePairHeadlessAgentEvent(event({ type: 'approval-request', request: { requestId: 'a1' } }));
    handlePairHeadlessAgentEvent(event({ type: 'approval-resolved', requestId: 'a1' }));
    vi.advanceTimersByTime(61_000);
    expect(agent.abort).toHaveBeenCalledTimes(1);
  });

  it('提问回答完后生成再次卡住，看门狗照常中止', () => {
    const agent = fakeAgent();
    setPairHeadless(true);
    handlePairHeadlessAgentEvent(status('running'));
    handlePairHeadlessAgentEvent(event({ type: 'ask-request', ask: { requestId: 'q1' } }));
    handlePairHeadlessAgentEvent(event({ type: 'ask-resolved', requestId: 'q1' }));
    vi.advanceTimersByTime(61_000);
    expect(agent.abort).toHaveBeenCalledTimes(1);
  });

  it('同一审批从代审转真人重发，处理完一次就不再算挂起', () => {
    const agent = fakeAgent();
    setPairHeadless(true);
    handlePairHeadlessAgentEvent(status('running'));
    handlePairHeadlessAgentEvent(
      event({ type: 'approval-request', request: { requestId: 'a1', phase: 'reviewing' } })
    );
    handlePairHeadlessAgentEvent(event({ type: 'approval-request', request: { requestId: 'a1' } }));
    handlePairHeadlessAgentEvent(event({ type: 'approval-resolved', requestId: 'a1' }));
    vi.advanceTimersByTime(61_000);
    expect(agent.abort).toHaveBeenCalledTimes(1);
  });

  it('gives up after repeated stalls', () => {
    const agent = fakeAgent();
    setPairHeadless(true);
    for (let round = 0; round < 4; round++) {
      handlePairHeadlessAgentEvent(status('running'));
      vi.advanceTimersByTime(61_000);
      handlePairHeadlessAgentEvent(status('idle'));
      vi.advanceTimersByTime(1_000);
    }
    expect(agent.abort).toHaveBeenCalledTimes(4);
    expect(agent.retry).toHaveBeenCalledTimes(3);
  });

  it('系统唤醒重置心跳后，睡眠前的静默不立即触发中止', () => {
    const agent = fakeAgent();
    setPairHeadless(true);
    handlePairHeadlessAgentEvent(status('running'));
    vi.advanceTimersByTime(30_000);
    resetStallBeatsForSystemResume();
    vi.advanceTimersByTime(59_000);
    expect(agent.abort).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    expect(agent.abort).toHaveBeenCalledTimes(1);
  });

  it('唤醒重置不是永久豁免：之后静默满一个超时周期照常中止', () => {
    const agent = fakeAgent();
    setPairHeadless(true);
    handlePairHeadlessAgentEvent(status('running'));
    resetStallBeatsForSystemResume();
    vi.advanceTimersByTime(61_000);
    expect(agent.abort).toHaveBeenCalledTimes(1);
  });
});

describe('headless goal continuation', () => {
  it('pumps an active goal once across status idle and turn-completed', () => {
    mocks.rows[SID] = {
      id: SID,
      title: '',
      projectId: 'p',
      goal: { text: 'ship it', status: 'active', autoTurns: 0, noProgressRuns: 0 },
    };
    const agent = fakeAgent();
    setPairHeadless(true);
    const prompt = agent.prompt as Mock;
    handlePairHeadlessAgentEvent(status('running'));
    handlePairHeadlessAgentEvent(status('idle'));
    expect(prompt).not.toHaveBeenCalled();
    handlePairHeadlessAgentEvent(event({ type: 'turn-completed', turnId: 't1' }));
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(String(prompt.mock.calls[0]?.[1])).toContain('ship it');
  });

  it('does not continue after goal_complete', () => {
    mocks.rows[SID] = {
      id: SID,
      title: '',
      projectId: 'p',
      goal: { text: 'ship it', status: 'active', autoTurns: 0, noProgressRuns: 0 },
    };
    const agent = fakeAgent();
    setPairHeadless(true);
    handlePairHeadlessAgentEvent(event({ type: 'goal-signal', kind: 'complete', note: 'shipped' }));
    handlePairHeadlessAgentEvent(status('idle'));
    handlePairHeadlessAgentEvent(event({ type: 'turn-completed', turnId: 't2' }));
    expect(agent.prompt).not.toHaveBeenCalled();
    expect(mocks.rows[SID].goal).toMatchObject({ status: 'completed', note: 'shipped' });
  });

  it('still delivers queued messages after a failed turn without resuming the goal', () => {
    mocks.rows[SID] = {
      id: SID,
      title: '',
      projectId: 'p',
      goal: { text: 'ship it', status: 'active', autoTurns: 0, noProgressRuns: 0 },
      queuedMessages: [{ id: 'q1', text: 'next' }],
    };
    const agent = fakeAgent({ liveStatus: () => 'running' });
    setPairHeadless(true);
    handlePairHeadlessAgentEvent(event({ type: 'turn-failed', turnId: 't', error: 'boom' }));
    expect((agent.prompt as Mock).mock.calls.map((call) => call[1])).toEqual(['next']);
    expect(mocks.rows[SID].goal).toMatchObject({ status: 'paused', note: 'boom' });
  });
});

describe('headless first-message title', () => {
  it('titles an untitled session from its first prompt and applies the summary', async () => {
    const agent = fakeAgent();
    setPairHeadless(true);
    handlePairHeadlessAgentEvent(userMessage('继续\nFix the login redirect loop'));

    expect(mocks.rows[SID].title).toBe('Fix the login redirect loop');
    expect(agent.summarizeTitle).toHaveBeenCalledWith(
      SID,
      { kind: 'initial', text: 'Fix the login redirect loop' },
      undefined
    );

    handlePairHeadlessAgentEvent({
      type: 'title-generated',
      conversationId: SID,
      title: 'Login redirect fix',
    } as unknown as RendererAgentEvent);
    expect(mocks.rows[SID].title).toBe('Login redirect fix');
  });

  it('keeps existing, locked or user-renamed titles', () => {
    const agent = fakeAgent();
    mocks.rows[SID].title = 'Existing';
    setPairHeadless(true);
    handlePairHeadlessAgentEvent(userMessage('hello'));
    expect(mocks.rows[SID].title).toBe('Existing');
    expect(agent.summarizeTitle).not.toHaveBeenCalled();

    mocks.rows[SID].title = '';
    handlePairHeadlessAgentEvent(userMessage('second'));
    mocks.rows[SID].title = 'Renamed by user';
    handlePairHeadlessAgentEvent({
      type: 'title-generated',
      conversationId: SID,
      title: 'Model title',
    } as unknown as RendererAgentEvent);
    expect(mocks.rows[SID].title).toBe('Renamed by user');
  });
});

describe('Main 驱动的派出会话', () => {
  it('不播种到 headless 运行时，也不响应它的轮次事件', () => {
    mocks.rows[SID] = {
      id: SID,
      projectId: 'p',
      driver: 'main',
      queuedMessages: [{ id: 'q1', text: 'queued' }],
      goal: { text: 'ship it', status: 'active', autoTurns: 0 },
    };
    const agent = fakeAgent();
    setPairHeadless(true);
    expect(headlessIdleBlocks().queuedCount).toBe(0);

    handlePairHeadlessAgentEvent(event({ type: 'turn-completed', turnId: 't1' }));
    handlePairHeadlessAgentEvent(event({ type: 'goal-signal', kind: 'complete', note: 'done' }));

    expect(agent.prompt).not.toHaveBeenCalled();
    expect(mocks.rows[SID].goal).toMatchObject({ status: 'active' });
    expect(mocks.rows[SID].queuedMessages).toHaveLength(1);
  });
});

describe('headless 队列与磁盘补丁同步', () => {
  it('接管后回读磁盘上的 queuedMessages 并在轮次结束自动投递', () => {
    mocks.rows[SID] = {
      id: SID,
      projectId: 'p',
      queuedMessages: [{ id: 'q-disk', text: 'from disk' }],
    };
    const agent = fakeAgent({ isAlive: () => true });
    setPairHeadless(true);

    handlePairHeadlessAgentEvent(event({ type: 'turn-completed', turnId: 't1' }));

    expect(agent.prompt).toHaveBeenCalledTimes(1);
    expect(agent.prompt).toHaveBeenCalledWith(SID, 'from disk', undefined, 'q-disk');
    expect(mocks.rows[SID].queuedMessages).toEqual([]);
  });

  it('headless 态下经写回合并到达的新排队项：空闲立即投递，运行中等收束，只改字不误发', () => {
    const agent = fakeAgent({ isAlive: () => true });
    setPairHeadless(true);

    // 1. 空闲态收到新排队项 → 立即投递
    emitMerged([{ id: 'q1', text: 'arrived while idle' }]);
    expect(agent.prompt).toHaveBeenCalledTimes(1);
    expect(agent.prompt).toHaveBeenCalledWith(SID, 'arrived while idle', undefined, 'q1');
    expect(mocks.rows[SID].queuedMessages).toEqual([]);

    // 2. 运行中收到新排队项 → 先保留，等 turn-completed 投递
    (agent.prompt as Mock).mockClear();
    handlePairHeadlessAgentEvent(status('running'));
    emitMerged([{ id: 'q2', text: 'arrived while running' }]);
    expect(agent.prompt).not.toHaveBeenCalled();

    // 3. 轮次被中断：q2 留着；之后仅改字不触发投递
    handlePairHeadlessAgentEvent(event({ type: 'turn-completed', turnId: 't2', aborted: true }));
    expect(agent.prompt).not.toHaveBeenCalled();
    emitMerged([{ id: 'q2', text: 'edited after abort' }]);
    expect(agent.prompt).not.toHaveBeenCalled();
  });
});

describe('headless 交接时的在途投递', () => {
  const promptedTexts = (agent: ReturnType<typeof fakeAgent>) =>
    (agent.prompt as Mock).mock.calls.map((call) => call[1]);
  const duplicateFirst = () => {
    let first = true;
    return vi.fn(() => {
      if (!first) return { ok: true };
      first = false;
      return { ok: false, error: DUPLICATE_QUEUED_DELIVERY };
    });
  };

  it('排队投递带上排队 id，供 Main 判重', () => {
    const agent = fakeAgent();
    setPairHeadless(true);
    emitMerged([{ id: 'q1', text: 'first' }]);
    expect(agent.prompt).toHaveBeenCalledWith(SID, 'first', undefined, 'q1');
  });

  it('旧值写回把已投过的 q1 又带回来：Main 拒收后丢掉它，会话实时空闲就接着投 q2', () => {
    const agent = fakeAgent({ prompt: duplicateFirst() });
    setPairHeadless(true);
    emitMerged([
      { id: 'q1', text: 'already delivered' },
      { id: 'q2', text: 'next' },
    ]);
    expect(promptedTexts(agent)).toEqual(['already delivered', 'next']);
    expect(mocks.rows[SID].queuedMessages).toEqual([]);
    expect(headlessIdleBlocks().queuedCount).toBe(0);
  });

  it('上一个驱动方投的 q1 还在跑：拒收后不并发投 q2，等这一轮收束再投', () => {
    let live: 'idle' | 'running' = 'idle';
    const agent = fakeAgent({
      prompt: vi.fn(() => {
        if (live === 'idle') {
          live = 'running';
          return { ok: false, error: DUPLICATE_QUEUED_DELIVERY };
        }
        return { ok: true };
      }),
      liveStatus: () => live,
    });
    setPairHeadless(true);
    emitMerged([
      { id: 'q1', text: 'in flight elsewhere' },
      { id: 'q2', text: 'after it' },
    ]);
    expect(promptedTexts(agent)).toEqual(['in flight elsewhere']);
    expect(mocks.rows[SID].queuedMessages).toEqual([{ id: 'q2', text: 'after it' }]);

    live = 'idle';
    handlePairHeadlessAgentEvent(status('idle'));
    handlePairHeadlessAgentEvent(event({ type: 'turn-completed', turnId: 't1' }));
    expect(promptedTexts(agent)).toEqual(['in flight elsewhere', 'after it']);
  });

  it('没见过的会话 worker 正在跑：新排队项不轮中投递，等第一条收束再投', () => {
    mocks.rows = {};
    const agent = fakeAgent({ isAlive: () => true, liveStatus: () => 'running' });
    setPairHeadless(true);
    emitMerged([{ id: 'q1', text: 'merged while running' }]);
    expect(agent.prompt).not.toHaveBeenCalled();

    handlePairHeadlessAgentEvent(status('idle'));
    handlePairHeadlessAgentEvent(event({ type: 'turn-completed', turnId: 't1' }));
    expect(promptedTexts(agent)).toEqual(['merged while running']);
  });

  it('没见过的会话 worker 空闲：照旧立即投递', () => {
    mocks.rows = {};
    const agent = fakeAgent({ isAlive: () => true, liveStatus: () => 'idle' });
    setPairHeadless(true);
    emitMerged([{ id: 'q1', text: 'idle now' }]);
    expect(promptedTexts(agent)).toEqual(['idle now']);
  });
});
