import type { AgentControlToolRequest, AgentTypeSpawnConfig } from '@shared/types/agent';
import { describe, expect, it, vi } from 'vitest';
import { createUnifiedSubagentTool } from './subagent';
import {
  normalizeWriteScopePrefix,
  normalizeWriteScopePrefixes,
  WriteScopeLock,
  WriteScopeLockError,
  writeScopePrefixesOverlap,
  writeScopesOverlap,
} from './writeScopeLock';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('writeScope prefix normalization & overlap', () => {
  it('规范化 glob、斜杠、相对段与盘符前缀', () => {
    expect(normalizeWriteScopePrefix('src/agent/**')).toBe('src/agent');
    expect(normalizeWriteScopePrefix('./src/agent/')).toBe('src/agent');
    expect(normalizeWriteScopePrefix('src\\agent\\foo.ts')).toBe('src/agent/foo.ts');
    expect(normalizeWriteScopePrefix('src/a/../b/*.ts')).toBe('src/b');
    expect(normalizeWriteScopePrefix('src/agent/foo*.ts')).toBe('src/agent');
    expect(normalizeWriteScopePrefix('src/*/../bar')).toBe('src');
    expect(normalizeWriteScopePrefix('**')).toBe('');
    expect(normalizeWriteScopePrefix('*.md')).toBe('');
    expect(normalizeWriteScopePrefix('/')).toBe('');
    expect(normalizeWriteScopePrefix('.')).toBe('');
    expect(normalizeWriteScopePrefix('C:\\Repo\\src\\**')).toBe('c:/Repo/src');
  });

  it('按路径段边界判断重叠，避免 src/a 与 src/ab 误判', () => {
    expect(writeScopePrefixesOverlap('src/a', 'src/a')).toBe(true);
    expect(writeScopePrefixesOverlap('src/a', 'src/a/file.ts')).toBe(true);
    expect(writeScopePrefixesOverlap('src/a/file.ts', 'src/a')).toBe(true);
    expect(writeScopePrefixesOverlap('src/a', 'src/ab')).toBe(false);
    expect(writeScopePrefixesOverlap('src/a', 'src/b')).toBe(false);
    expect(writeScopePrefixesOverlap('', 'src/a')).toBe(true);
    expect(writeScopePrefixesOverlap('src/a', '')).toBe(true);
  });

  it('折叠冗余子前缀并正确判定多模式写范围重叠', () => {
    expect(normalizeWriteScopePrefixes(['src/agent/subagent.ts', 'src/agent/**'])).toEqual([
      'src/agent',
    ]);
    expect(normalizeWriteScopePrefixes(undefined)).toEqual(['']);
    expect(normalizeWriteScopePrefixes([])).toEqual(['']);
    expect(writeScopesOverlap(['src/renderer/**'], ['src/main/**'])).toBe(false);
    expect(writeScopesOverlap(['src/agent/**'], ['src/agent/writeScopeLock.ts'])).toBe(true);
    expect(writeScopesOverlap(undefined, ['docs/*.md'])).toBe(true);
  });
});

describe('WriteScopeLock', () => {
  it('写范围重叠的并发任务按 FIFO 自动串行执行', async () => {
    const lock = new WriteScopeLock();
    const events: string[] = [];
    const gate = deferred();

    const first = lock.runExclusive(
      { writeScope: ['src/agent/**'], ownerId: 'first' },
      async () => {
        events.push('first:start');
        await gate.promise;
        events.push('first:end');
        return 'one';
      }
    );

    const second = lock.runExclusive(
      { writeScope: ['src/agent/subagent.ts'], ownerId: 'second' },
      async (lease) => {
        expect(lease.waited).toBe(true);
        events.push('second:start');
        events.push('second:end');
        return 'two';
      }
    );

    await Promise.resolve();
    expect(events).toEqual(['first:start']);
    expect(lock.snapshot()).toMatchObject({ activeCount: 1, waitingCount: 1 });

    gate.resolve();
    const results = await Promise.all([first, second]);
    expect(results).toEqual(['one', 'two']);
    expect(events).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
    expect(lock.snapshot()).toEqual({ activeCount: 0, waitingCount: 0, activeScopes: [] });
  });

  it('readOnly 与不相交写范围保持并行，互不阻塞', async () => {
    const lock = new WriteScopeLock();
    const gateA = deferred();
    const gateB = deferred();
    const started: string[] = [];

    const taskA = lock.runExclusive({ writeScope: ['src/agent/**'], ownerId: 'a' }, async () => {
      started.push('a');
      await gateA.promise;
    });
    const taskB = lock.runExclusive({ writeScope: ['src/main/**'], ownerId: 'b' }, async () => {
      started.push('b');
      await gateB.promise;
    });
    const taskRO = lock.runExclusive({ readOnly: true, ownerId: 'ro' }, async (lease) => {
      expect(lease.readOnly).toBe(true);
      expect(lease.waited).toBe(false);
      started.push('ro');
    });

    await taskRO;
    expect(started).toEqual(['a', 'b', 'ro']);
    expect(lock.snapshot().activeCount).toBe(2);

    gateA.resolve();
    gateB.resolve();
    await Promise.all([taskA, taskB]);
    expect(lock.snapshot().activeCount).toBe(0);
  });

  it('防止宽范围写入者饥饿，同时允许完全不相交的写范围继续并行', async () => {
    const lock = new WriteScopeLock();
    const order: string[] = [];
    const gateA = deferred();
    const gateWide = deferred();

    const leaseA = await lock.acquire({ writeScope: ['src/a/**'], ownerId: 'a' });
    const widePromise = lock.acquire({ writeScope: ['src/**'], ownerId: 'wide' }).then((lease) => {
      order.push('wide');
      return gateWide.promise.then(() => lease.release());
    });
    const bPromise = lock.acquire({ writeScope: ['src/b/**'], ownerId: 'b' }).then((lease) => {
      order.push('b');
      lease.release();
    });
    // docs/** 与 src/a/** 和 src/** 都不相交，可以立刻拿到锁
    const docsLease = await lock.acquire({ writeScope: ['docs/**'], ownerId: 'docs' });
    order.push('docs');
    docsLease.release();

    expect(order).toEqual(['docs']);
    gateA.resolve();
    leaseA.release();

    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['docs', 'wide']);

    gateWide.resolve();
    await Promise.all([widePromise, bPromise]);
    expect(order).toEqual(['docs', 'wide', 'b']);
  });

  it('支持 AbortSignal 取消等待并在取消后唤醒被公平性挡住的后续排队者', async () => {
    const lock = new WriteScopeLock();
    const leaseA = await lock.acquire({ writeScope: ['src/a/**'], ownerId: 'a' });

    const controller = new AbortController();
    const wideWait = lock.acquire({
      writeScope: ['src/**'],
      signal: controller.signal,
      ownerId: 'wide',
    });
    const bWait = lock.acquire({ writeScope: ['src/b/**'], ownerId: 'b' });

    expect(lock.snapshot().waitingCount).toBe(2);
    controller.abort();

    await expect(wideWait).rejects.toMatchObject({
      name: 'WriteScopeLockError',
      code: 'WRITE_SCOPE_LOCK_ABORTED',
    });

    // wide 取消后，src/b/** 与当前持有的 src/a/** 不重叠，应立刻获锁
    const leaseB = await bWait;
    expect(leaseB.waited).toBe(true);
    leaseB.release();
    leaseA.release();
    expect(lock.snapshot()).toEqual({ activeCount: 0, waitingCount: 0, activeScopes: [] });
  });

  it('支持 timeoutMs 超时取消与已 abort 信号立即拒绝', async () => {
    const lock = new WriteScopeLock();
    const lease = await lock.acquire({ writeScope: ['src/agent/**'] });

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      lock.acquire({ writeScope: ['src/agent/**'], signal: aborted.signal })
    ).rejects.toBeInstanceOf(WriteScopeLockError);

    await expect(
      lock.acquire({ writeScope: ['src/agent/**'], timeoutMs: 0 })
    ).rejects.toMatchObject({ code: 'WRITE_SCOPE_LOCK_TIMEOUT' });

    await expect(
      lock.acquire({ writeScope: ['src/agent/**'], timeoutMs: 25 })
    ).rejects.toMatchObject({ code: 'WRITE_SCOPE_LOCK_TIMEOUT' });

    lease.release();
    // 幂等重复释放不出错
    lease.release();
    expect(lock.snapshot()).toEqual({ activeCount: 0, waitingCount: 0, activeScopes: [] });
  });

  it('runExclusive 在回调抛错或拒绝时必释放锁', async () => {
    const lock = new WriteScopeLock();
    await expect(
      lock.runExclusive({ writeScope: ['src/agent/**'] }, async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    expect(lock.snapshot()).toEqual({ activeCount: 0, waitingCount: 0, activeScopes: [] });
    const next = await lock.runExclusive({ writeScope: ['src/agent/**'] }, () => 'recovered');
    expect(next).toBe('recovered');
  });
});

describe('subagent tool writeScopeLock integration', () => {
  const agentTypes: AgentTypeSpawnConfig[] = [
    {
      name: 'agent-writer',
      description: 'writes src/agent',
      systemPrompt: '',
      tools: 'all',
      writeScope: ['src/agent/**'],
    },
    {
      name: 'subagent-writer',
      description: 'writes src/agent/subagent.ts',
      systemPrompt: '',
      tools: 'all',
      writeScope: ['src/agent/subagent.ts'],
    },
    {
      name: 'docs-writer',
      description: 'writes docs',
      systemPrompt: '',
      tools: 'all',
      writeScope: ['docs/**'],
    },
    {
      name: 'reviewer',
      description: 'read only reviewer',
      systemPrompt: '',
      tools: 'readonly',
    },
  ];

  it('重叠 writeScope 子代理串行执行，readonly 与不相交 writeScope 保持并行', async () => {
    const events: string[] = [];
    const firstGate = deferred();
    const docsGate = deferred();
    const invoke = vi.fn(async (request: AgentControlToolRequest) => {
      if (request.operation !== 'spawn') return { ok: true as const, value: {} };
      events.push(`start:${request.agentType}`);
      if (request.agentType === 'agent-writer') {
        await firstGate.promise;
      } else if (request.agentType === 'docs-writer') {
        await docsGate.promise;
      }
      events.push(`end:${request.agentType}`);
      return {
        ok: true as const,
        value: {
          agentId: `a-${request.agentType}`,
          runId: `r-${request.agentType}`,
          status: 'done',
        },
      };
    });

    const tool = createUnifiedSubagentTool({ agentTypes, models: [], invoke });
    const run = (id: string, agentType: string) =>
      tool.execute(
        id,
        {
          operation: 'spawn',
          agent_type: agentType,
          description: agentType,
          prompt: 'go',
          wait: true,
        },
        undefined,
        undefined,
        {} as never
      );

    const p1 = run('c1', 'agent-writer');
    const p2 = run('c2', 'subagent-writer');
    const p3 = run('c3', 'docs-writer');
    const p4 = run('c4', 'reviewer');

    await p4;
    // agent-writer、docs-writer、reviewer 全部并行启动；subagent-writer 排队等待 agent-writer
    expect(events).toEqual([
      'start:agent-writer',
      'start:docs-writer',
      'start:reviewer',
      'end:reviewer',
    ]);

    firstGate.resolve();
    docsGate.resolve();
    await Promise.all([p1, p2, p3]);
    expect(events.indexOf('end:agent-writer')).toBeLessThan(
      events.indexOf('start:subagent-writer')
    );
  });

  it('首个 spawn 异常时必释放写范围锁，排队中的 spawn 可立即继续', async () => {
    const gate = deferred();
    let calls = 0;
    const invoke = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        await gate.promise;
        throw new Error('first spawn failed');
      }
      return { ok: true as const, value: { agentId: 'a2', runId: 'r2', status: 'running' } };
    });

    const lock = new WriteScopeLock();
    const tool = createUnifiedSubagentTool({
      agentTypes,
      models: [],
      invoke,
      writeScopeLock: lock,
    });
    const p1 = tool.execute(
      'c1',
      { operation: 'spawn', agent_type: 'agent-writer', description: 'w1', prompt: 'p1' },
      undefined,
      undefined,
      {} as never
    );
    const p2 = tool.execute(
      'c2',
      { operation: 'spawn', agent_type: 'subagent-writer', description: 'w2', prompt: 'p2' },
      undefined,
      undefined,
      {} as never
    );

    gate.resolve();
    await expect(p1).rejects.toThrow('first spawn failed');
    const second = await p2;
    expect(second.details).toMatchObject({ agentId: 'a2', runId: 'r2' });
    expect(lock.snapshot()).toEqual({ activeCount: 0, waitingCount: 0, activeScopes: [] });
  });

  it('排队等待写范围锁期间 abort 不调用 invoke 且不泄露锁', async () => {
    const gate = deferred();
    const invoke = vi.fn(async () => {
      await gate.promise;
      return { ok: true as const, value: { agentId: 'a1', runId: 'r1', status: 'running' } };
    });

    const lock = new WriteScopeLock();
    const tool = createUnifiedSubagentTool({
      agentTypes,
      models: [],
      invoke,
      writeScopeLock: lock,
    });
    const p1 = tool.execute(
      'c1',
      { operation: 'spawn', agent_type: 'agent-writer', description: 'w1', prompt: 'p1' },
      undefined,
      undefined,
      {} as never
    );
    const controller = new AbortController();
    const p2 = tool.execute(
      'c2',
      { operation: 'spawn', agent_type: 'subagent-writer', description: 'w2', prompt: 'p2' },
      controller.signal,
      undefined,
      {} as never
    );

    controller.abort();
    await expect(p2).rejects.toMatchObject({ code: 'WRITE_SCOPE_LOCK_ABORTED' });
    expect(invoke).toHaveBeenCalledTimes(1);

    gate.resolve();
    await p1;
    expect(lock.snapshot()).toEqual({ activeCount: 0, waitingCount: 0, activeScopes: [] });
  });
});
