import { parseProfile } from '@shared/secretary/parse';
import type { ConversationAuthority, ProjectAuthority } from '@shared/types/agent';
import type {
  SecretaryAuditEntry,
  SecretaryDispatchFile,
  SecretaryProfile,
} from '@shared/types/secretary';
import { describe, expect, it, vi } from 'vitest';
import {
  computeDeliveryFingerprint,
  DeliveryRevisionFence,
  formatDeliveryConflict,
  parseDeliveryRevisionKey,
} from './deliveryRevision';
import { createSecretaryDispatchHandlers, type SecretaryDispatchPorts } from './dispatch';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('deliveryRevision helpers', () => {
  it('computeDeliveryFingerprint 忽略键顺序与 undefined 字段，对内容变更敏感', () => {
    const a = computeDeliveryFingerprint({
      b: 2,
      a: 1,
      ignored: undefined,
      nested: { y: true, x: 'ok' },
    });
    const b = computeDeliveryFingerprint({ nested: { x: 'ok', y: true }, a: 1, b: 2 });
    const c = computeDeliveryFingerprint({ a: 1, b: 3, nested: { x: 'ok', y: true } });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('parseDeliveryRevisionKey 校验合法与非法参数并支持 fallbackTaskId', () => {
    expect(parseDeliveryRevisionKey({})).toEqual({ ok: true, key: null });
    expect(parseDeliveryRevisionKey({ deliveryRevision: 0 }, { fallbackTaskId: 'conv-1' })).toEqual(
      { ok: true, key: { taskId: 'conv-1', deliveryRevision: 0 } }
    );
    expect(parseDeliveryRevisionKey({ taskId: ' task-9 ', deliveryRevision: 3 })).toEqual({
      ok: true,
      key: { taskId: 'task-9', deliveryRevision: 3 },
    });
    expect(parseDeliveryRevisionKey({ deliveryRevision: -1, taskId: 't1' })).toMatchObject({
      ok: false,
    });
    expect(parseDeliveryRevisionKey({ deliveryRevision: 1.5, taskId: 't1' })).toMatchObject({
      ok: false,
    });
    expect(parseDeliveryRevisionKey({ deliveryRevision: 1 })).toMatchObject({ ok: false });
    expect(parseDeliveryRevisionKey({ taskId: '   ', deliveryRevision: 1 })).toMatchObject({
      ok: false,
    });
  });
});

describe('DeliveryRevisionFence', () => {
  it('相同 taskId + deliveryRevision + 相同指令重放幂等返回既有 turn', async () => {
    let clock = 1000;
    const fence = new DeliveryRevisionFence<{ status: string }>({ now: () => (clock += 10) });
    const run = vi.fn(async () => ({
      commit: true,
      turnId: 'turn-1',
      conversationId: 'conv-1',
      result: { status: 'sent' },
    }));

    const first = await fence.execute(
      { taskId: 'task-1', deliveryRevision: 1, payload: { message: 'fix bug', mode: 'steer' } },
      run
    );
    expect(first.status).toBe('executed');
    if (first.status !== 'executed') throw new Error('unexpected');
    expect(first.record).toMatchObject({
      taskId: 'task-1',
      deliveryRevision: 1,
      turnId: 'turn-1',
      conversationId: 'conv-1',
      result: { status: 'sent' },
    });

    const replay = await fence.execute(
      { taskId: 'task-1', deliveryRevision: 1, payload: { mode: 'steer', message: 'fix bug' } },
      run
    );
    expect(replay.status).toBe('replayed');
    if (replay.status !== 'replayed') throw new Error('unexpected');
    expect(replay.record.turnId).toBe('turn-1');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('已消费 revision 携带不同指令直接返回结构化 payload_mismatch conflict', async () => {
    const fence = new DeliveryRevisionFence();
    await fence.execute(
      { taskId: 'task-1', deliveryRevision: 2, payload: { message: 'step 2' } },
      () => ({ commit: true, turnId: 'turn-2', conversationId: 'conv-1', result: { ok: true } })
    );

    const run = vi.fn();
    const res = await fence.execute(
      { taskId: 'task-1', deliveryRevision: 2, payload: { message: 'different step 2' } },
      run
    );
    expect(run).not.toHaveBeenCalled();
    expect(res).toEqual({
      status: 'conflict',
      conflict: {
        code: 'delivery_revision_conflict',
        reason: 'payload_mismatch',
        taskId: 'task-1',
        deliveryRevision: 2,
        latestRevision: 2,
        existingTurnId: 'turn-2',
        existingConversationId: 'conv-1',
        message: expect.stringContaining('already consumed by turn "turn-2"'),
      },
    });
    if (res.status === 'conflict') {
      expect(formatDeliveryConflict(res.conflict)).toContain(
        'delivery_revision_conflict:payload_mismatch'
      );
    }
  });

  it('低于最新已消费 revision 的未知旧 revision 返回 stale_revision conflict', async () => {
    const fence = new DeliveryRevisionFence();
    await fence.execute(
      { taskId: 'task-1', deliveryRevision: 3, payload: { message: 'step 3' } },
      () => ({ commit: true, turnId: 'turn-3', result: { ok: true } })
    );

    const stale = await fence.execute(
      { taskId: 'task-1', deliveryRevision: 1, payload: { message: 'late step 1' } },
      () => ({ commit: true, turnId: 'turn-1', result: { ok: true } })
    );
    expect(stale.status).toBe('conflict');
    if (stale.status === 'conflict') {
      expect(stale.conflict).toMatchObject({
        code: 'delivery_revision_conflict',
        reason: 'stale_revision',
        taskId: 'task-1',
        deliveryRevision: 1,
        latestRevision: 3,
      });
    }
  });

  it('并发在途相同 revision：相同指令合并等待且只执行一次，不同指令立刻返回 in_flight_conflict', async () => {
    const fence = new DeliveryRevisionFence();
    const gate = deferred<{ commit: boolean; turnId: string; result: { status: string } }>();
    const run = vi.fn(() => gate.promise);

    const p1 = fence.execute(
      { taskId: 'task-1', deliveryRevision: 1, payload: { message: 'go' } },
      run
    );
    const p2 = fence.execute(
      { taskId: 'task-1', deliveryRevision: 1, payload: { message: 'go' } },
      run
    );
    const conflict = await fence.execute(
      { taskId: 'task-1', deliveryRevision: 1, payload: { message: 'other' } },
      run
    );
    expect(conflict.status).toBe('conflict');
    if (conflict.status === 'conflict') {
      expect(conflict.conflict.reason).toBe('in_flight_conflict');
    }

    gate.resolve({ commit: true, turnId: 'turn-live', result: { status: 'sent' } });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(r1.status).toBe('executed');
    expect(r2.status).toBe('replayed');
    if (r2.status === 'replayed') {
      expect(r2.record.turnId).toBe('turn-live');
    }
  });

  it('未提交失败或抛错不消费 revision，后续重试可正常执行', async () => {
    const fence = new DeliveryRevisionFence();
    const failed = await fence.execute(
      { taskId: 'task-1', deliveryRevision: 1, payload: { message: 'retry me' } },
      () => ({ commit: false, result: { ok: false, error: 'transient' } })
    );
    expect(failed).toEqual({ status: 'uncommitted', result: { ok: false, error: 'transient' } });
    expect(fence.latestRevisionOf('task-1')).toBeUndefined();

    await expect(
      fence.execute(
        { taskId: 'task-1', deliveryRevision: 1, payload: { message: 'retry me' } },
        async () => {
          throw new Error('network down');
        }
      )
    ).rejects.toThrow('network down');
    expect(fence.latestRevisionOf('task-1')).toBeUndefined();

    const succeeded = await fence.execute(
      { taskId: 'task-1', deliveryRevision: 1, payload: { message: 'retry me' } },
      () => ({ commit: true, turnId: 'turn-ok', result: { ok: true } })
    );
    expect(succeeded.status).toBe('executed');
    expect(fence.latestRevisionOf('task-1')).toBe(1);
  });

  it('受限于 maxTasks 与 maxRevisionsPerTask 淘汰最旧记录', async () => {
    const fence = new DeliveryRevisionFence({ maxTasks: 2, maxRevisionsPerTask: 2 });
    await fence.execute({ taskId: 't1', deliveryRevision: 1, payload: 'a' }, () => ({
      commit: true,
      turnId: 't1-1',
      result: 1,
    }));
    await fence.execute({ taskId: 't1', deliveryRevision: 2, payload: 'b' }, () => ({
      commit: true,
      turnId: 't1-2',
      result: 2,
    }));
    await fence.execute({ taskId: 't1', deliveryRevision: 3, payload: 'c' }, () => ({
      commit: true,
      turnId: 't1-3',
      result: 3,
    }));
    expect(fence.getRecord('t1', 1)).toBeUndefined();
    expect(fence.getRecord('t1', 2)?.turnId).toBe('t1-2');
    expect(fence.getRecord('t1', 3)?.turnId).toBe('t1-3');

    await fence.execute({ taskId: 't2', deliveryRevision: 1, payload: 'x' }, () => ({
      commit: true,
      turnId: 't2-1',
      result: 1,
    }));
    await fence.execute({ taskId: 't3', deliveryRevision: 1, payload: 'y' }, () => ({
      commit: true,
      turnId: 't3-1',
      result: 1,
    }));
    expect(fence.latestRevisionOf('t1')).toBeUndefined();
    expect(fence.latestRevisionOf('t2')).toBe(1);
    expect(fence.latestRevisionOf('t3')).toBe(1);
  });
});

function makeDispatchPorts(): {
  ports: SecretaryDispatchPorts;
  audits: SecretaryAuditEntry[];
  createSession: ReturnType<typeof vi.fn>;
  prompt: ReturnType<typeof vi.fn>;
  steer: ReturnType<typeof vi.fn>;
} {
  let file: SecretaryDispatchFile = {
    version: 1,
    dispatched: {
      'conv-existing': {
        conversationId: 'conv-existing',
        projectId: 'proj-1',
        secretaryConversationId: 'sec-1',
        createdAt: 100,
        turn: 1,
        lastState: 'idle',
        lastEventAt: 100,
        stateSince: 100,
        goal: 'finish feature',
      },
    },
    named: [],
    proposals: {},
    outbox: [],
    pending: {},
  };
  const audits: SecretaryAuditEntry[] = [];
  let seq = 0;
  let now = 1000;
  const parsedProfile = parseProfile({ name: 'Mia' });
  if (!parsedProfile) throw new Error('default profile');
  const profile: SecretaryProfile = {
    ...parsedProfile,
    visibleProjectIds: ['proj-1'],
  };

  const createSession = vi.fn(async () => ({
    ok: true as const,
    conversationId: `conv-new-${++seq}`,
  }));
  const prompt = vi.fn(async () => ({ ok: true as const }));
  const steer = vi.fn(async () => ({ ok: true as const }));

  const ports: SecretaryDispatchPorts = {
    profile: () => profile,
    persona: () => '',
    dispatchFile: () => file,
    saveDispatch: (next) => {
      file = next;
    },
    todos: () => [],
    saveTodos: () => {},
    audit: (entry) => audits.push(entry),
    projects: () => [
      {
        projectId: 'proj-1',
        canonicalPath: '/tmp/proj-1',
        state: 'active',
        version: 1,
      } as ProjectAuthority,
    ],
    conversations: () => [
      {
        conversationId: 'conv-existing',
        projectId: 'proj-1',
        kind: 'root',
        lifecycle: 'ready',
        version: 1,
      } as ConversationAuthority,
    ],
    rows: () => ({
      'conv-existing': {
        conversationId: 'conv-existing',
        goal: { text: 'finish feature', status: 'active' },
      },
    }),
    status: () => ({ state: 'idle', pendingAsks: 0, pendingApprovals: 0 }),
    createSession,
    prompt,
    resume: vi.fn(async () => ({ ok: true })),
    alive: () => true,
    abort: vi.fn(),
    steer,
    appendQueued: vi.fn(async () => true),
    dropQueued: vi.fn(async () => 0),
    pauseGoal: vi.fn(),
    cleanup: {} as never,
    applyProfile: vi.fn(async () => ({ ok: true })),
    applySkill: vi.fn(async () => ({ ok: true })),
    applyTool: vi.fn(async () => ({ ok: true })),
    newId: () => `id-${++seq}`,
    now: () => (now += 10),
    baseFacts: async () => ({
      knownCheckout: true,
      sameRepo: true,
      baseRefExists: true,
      branchExists: false,
      branchValid: true,
    }),
    answer: vi.fn(async () => ({ ok: true })),
    relayAsk: vi.fn(),
    tasks: () => [],
    stopTask: vi.fn(async () => ({ ok: true })),
    resolveModel: async (ref) => ({ ok: true, model: ref }),
  };

  return { ports, audits, createSession, prompt, steer };
}

describe('secretary dispatch deliveryRevision integration', () => {
  it('session_create 相同 taskId+deliveryRevision 重放幂等返回既有会话，不同指令返回结构化 conflict', async () => {
    const { ports, createSession } = makeDispatchPorts();
    const handlers = createSecretaryDispatchHandlers(ports);
    const ctx = { secretaryConversationId: 'sec-1' };

    const first = await handlers.session_create(
      {
        projectId: 'proj-1',
        prompt: 'implement lock',
        taskId: 'handoff-1',
        deliveryRevision: 1,
      },
      ctx
    );
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected ok');
    expect(first.result).toMatchObject({
      status: 'created',
      conversationId: 'conv-new-1',
      taskId: 'handoff-1',
      deliveryRevision: 1,
      turnId: 'conv-new-1:0',
    });

    const replay = await handlers.session_create(
      {
        projectId: 'proj-1',
        prompt: 'implement lock',
        taskId: 'handoff-1',
        deliveryRevision: 1,
      },
      ctx
    );
    expect(replay.ok).toBe(true);
    if (!replay.ok) throw new Error('expected ok');
    expect(replay.result).toMatchObject({
      status: 'created',
      conversationId: 'conv-new-1',
      replayed: true,
      taskId: 'handoff-1',
      deliveryRevision: 1,
      turnId: 'conv-new-1:0',
    });
    expect(createSession).toHaveBeenCalledTimes(1);

    const conflict = await handlers.session_create(
      {
        projectId: 'proj-1',
        prompt: 'implement something else',
        taskId: 'handoff-1',
        deliveryRevision: 1,
      },
      ctx
    );
    expect(conflict.ok).toBe(false);
    if (conflict.ok) throw new Error('expected conflict');
    expect(conflict.error).toContain('delivery_revision_conflict:payload_mismatch');
    expect((conflict as { conflict?: unknown }).conflict).toMatchObject({
      code: 'delivery_revision_conflict',
      reason: 'payload_mismatch',
      taskId: 'handoff-1',
      deliveryRevision: 1,
      existingTurnId: 'conv-new-1:0',
      existingConversationId: 'conv-new-1',
    });
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it('session_send 相同 taskId+deliveryRevision 重放幂等，不同新指令返回 conflict，更高 revision 正常投递', async () => {
    const { ports, prompt } = makeDispatchPorts();
    const handlers = createSecretaryDispatchHandlers(ports);
    const ctx = { secretaryConversationId: 'sec-1' };

    const first = await handlers.session_send(
      {
        conversationId: 'conv-existing',
        message: 'run tests now',
        taskId: 'handoff-2',
        deliveryRevision: 1,
      },
      ctx
    );
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected ok');
    const firstResult = first.result as { turnId: string };
    expect(firstResult).toMatchObject({
      status: 'sent',
      taskId: 'handoff-2',
      deliveryRevision: 1,
    });
    expect(firstResult.turnId).toBeTruthy();

    const replay = await handlers.session_send(
      {
        conversationId: 'conv-existing',
        message: 'run tests now',
        taskId: 'handoff-2',
        deliveryRevision: 1,
      },
      ctx
    );
    expect(replay.ok).toBe(true);
    if (!replay.ok) throw new Error('expected ok');
    expect(replay.result).toMatchObject({
      status: 'sent',
      replayed: true,
      taskId: 'handoff-2',
      deliveryRevision: 1,
      turnId: firstResult.turnId,
    });
    expect(prompt).toHaveBeenCalledTimes(1);

    const conflict = await handlers.session_send(
      {
        conversationId: 'conv-existing',
        message: 'delete files instead',
        taskId: 'handoff-2',
        deliveryRevision: 1,
      },
      ctx
    );
    expect(conflict.ok).toBe(false);
    if (conflict.ok) throw new Error('expected conflict');
    expect((conflict as { conflict?: unknown }).conflict).toMatchObject({
      code: 'delivery_revision_conflict',
      reason: 'payload_mismatch',
      taskId: 'handoff-2',
      deliveryRevision: 1,
      existingTurnId: firstResult.turnId,
    });
    expect(prompt).toHaveBeenCalledTimes(1);

    // 递增 revision 正常执行
    const next = await handlers.session_send(
      {
        conversationId: 'conv-existing',
        message: 'also run lint',
        taskId: 'handoff-2',
        deliveryRevision: 2,
      },
      ctx
    );
    expect(next.ok).toBe(true);
    expect(prompt).toHaveBeenCalledTimes(2);

    // 未传 deliveryRevision 时保持向后兼容，不触发栅栏
    const plain = await handlers.session_send(
      {
        conversationId: 'conv-existing',
        message: 'plain follow-up',
      },
      ctx
    );
    expect(plain.ok).toBe(true);
    expect(prompt).toHaveBeenCalledTimes(3);
  });

  it('session_send 投递失败时不消费 deliveryRevision，修复后重试可成功', async () => {
    const { ports, prompt } = makeDispatchPorts();
    prompt.mockResolvedValueOnce({ ok: false, error: 'worker-busy' });
    const handlers = createSecretaryDispatchHandlers(ports);
    const ctx = { secretaryConversationId: 'sec-1' };

    const first = await handlers.session_send(
      {
        conversationId: 'conv-existing',
        message: 'please check',
        taskId: 'handoff-retry',
        deliveryRevision: 1,
      },
      ctx
    );
    expect(first).toEqual({ ok: false, error: 'worker-busy' });

    const retry = await handlers.session_send(
      {
        conversationId: 'conv-existing',
        message: 'please check',
        taskId: 'handoff-retry',
        deliveryRevision: 1,
      },
      ctx
    );
    expect(retry.ok).toBe(true);
    expect(prompt).toHaveBeenCalledTimes(2);
  });
});
