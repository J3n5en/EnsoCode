import { describe, expect, it, vi } from 'vitest';
import { ActionTimeoutError, createMemoryTools, MemoryInvoker } from './memory';

const IDENTITY = { sessionId: 'sess-1', generation: 'gen-1' };
const CTX = {} as never;

describe('Memory v2 agent tools', () => {
  it('等待超时抛 ActionTimeoutError，文案用调用方的名字并说明可能仍在进行', async () => {
    vi.useFakeTimers();
    try {
      const invoker = new MemoryInvoker<'cleanup_list'>(IDENTITY, () => {}, {
        label: 'Secretary tool',
      });
      const pending = invoker.invoke('cleanup_list', {}, undefined, 1_000);
      const caught = pending.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      const error = await caught;
      expect(error).toBeInstanceOf(ActionTimeoutError);
      expect((error as ActionTimeoutError).op).toBe('cleanup_list');
      expect((error as Error).message).toMatch(/^still-running: Secretary tool cleanup_list /);
      expect((error as Error).message).not.toContain('Memory action');
      expect(invoker.pendingCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('暴露 4 个极简工具（memory_read / memory_search / memory_write / session_search）', () => {
    const invoker = new MemoryInvoker(IDENTITY, () => {});
    const tools = createMemoryTools(invoker);
    expect(tools.map((t) => t.name)).toEqual([
      'memory_read',
      'memory_search',
      'memory_write',
      'session_search',
    ]);
  });

  it('memory_read / memory_search / memory_write / session_search 归一化并校验入参', async () => {
    const calls: { op: string; params: unknown }[] = [];
    const invoker = new MemoryInvoker(IDENTITY, (req) => {
      calls.push({ op: req.op, params: req.params });
      queueMicrotask(() =>
        invoker.resolve({ requestId: req.requestId, ok: true, result: { ok: true } })
      );
    });
    const tools = createMemoryTools(invoker);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    await byName.memory_read.execute(
      '1',
      { topic: 'decisions/storage.md', space: 'project' } as never,
      undefined,
      undefined,
      CTX
    );
    await byName.memory_search.execute(
      '2',
      { q: 'FTS5 主库', limit: 5 } as never,
      undefined,
      undefined,
      CTX
    );
    await byName.memory_write.execute(
      '3',
      {
        path: 'decisions/storage.md',
        title: '存储架构',
        body: '采用 Markdown + FTS5',
        keywords: ['Markdown', 'FTS5'],
      } as never,
      undefined,
      undefined,
      CTX
    );
    await byName.memory_write.execute(
      '4',
      { path: 'decisions/old.md', action: 'delete' } as never,
      undefined,
      undefined,
      CTX
    );
    await byName.session_search.execute(
      '5',
      { q: 'Apple ID 公证' } as never,
      undefined,
      undefined,
      CTX
    );

    expect(calls).toEqual([
      { op: 'read', params: { path: 'decisions/storage.md', spaceId: 'project' } },
      { op: 'search', params: { query: 'FTS5 主库', limit: 5 } },
      {
        op: 'write',
        params: {
          action: 'upsert',
          path: 'decisions/storage.md',
          title: '存储架构',
          content: '采用 Markdown + FTS5',
          keywords: ['Markdown', 'FTS5'],
        },
      },
      { op: 'write', params: { action: 'delete', path: 'decisions/old.md' } },
      { op: 'session_search', params: { query: 'Apple ID 公证' } },
    ]);

    await expect(
      byName.memory_write.execute(
        '6',
        { path: 'decisions/x.md' } as never,
        undefined,
        undefined,
        CTX
      )
    ).rejects.toThrow('content is required');
    await expect(
      byName.memory_search.execute('7', { query: '   ' } as never, undefined, undefined, CTX)
    ).rejects.toThrow('query is required');
  });

  it('secretary 模式下工具 schema 暴露 projectId 参数', () => {
    const invoker = new MemoryInvoker(IDENTITY, vi.fn());
    const tools = createMemoryTools(invoker, { secretary: true });
    const searchTool = tools.find((t) => t.name === 'memory_search');
    const searchProps = (
      searchTool?.parameters as { properties?: Record<string, unknown> } | undefined
    )?.properties;
    expect(searchProps).toHaveProperty('projectId');
  });
});
