import { SECRETARY_TOOL_ALLOWLIST } from '@shared/secretary/tools';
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

  it('暴露 6 个工具（memory_read / memory_search / memory_write / session_search / transcript_list / transcript_read）', () => {
    const invoker = new MemoryInvoker(IDENTITY, () => {});
    const tools = createMemoryTools(invoker);
    expect(tools.map((t) => t.name)).toEqual([
      'memory_read',
      'memory_search',
      'memory_write',
      'session_search',
      'transcript_list',
      'transcript_read',
    ]);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.memory_search.description).toContain('no note body');
    expect(byName.memory_search.description).toContain('memory_read');
    expect(byName.memory_read.description).toMatch(/full/i);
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
      { q: 'Apple ID 公证', after: '2026-01-01', session_id: 'sess-1' } as never,
      undefined,
      undefined,
      CTX
    );
    await byName.transcript_list.execute(
      '5b',
      { limit: 10, after: '2026-01-01' } as never,
      undefined,
      undefined,
      CTX
    );
    await byName.transcript_read.execute(
      '5c',
      { session_id: 'sess-1', entry_id: 'e-42', window: 2 } as never,
      undefined,
      undefined,
      CTX
    );
    await byName.transcript_read.execute(
      '5d',
      { tool_call_id: 'call_99', offset: 1200 } as never,
      undefined,
      undefined,
      CTX
    );
    await byName.transcript_read.execute(
      '5e',
      { sessionId: 'sess-1', include_tools: true, from_seq: 0, limit: 5 } as never,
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
      {
        op: 'session_search',
        params: { query: 'Apple ID 公证', after: '2026-01-01', sessionId: 'sess-1' },
      },
      { op: 'transcript_list', params: { limit: 10, after: '2026-01-01' } },
      { op: 'transcript_read', params: { sessionId: 'sess-1', entryId: 'e-42', window: 2 } },
      { op: 'transcript_read', params: { toolCallId: 'call_99', offset: 1200 } },
      {
        op: 'transcript_read',
        params: { sessionId: 'sess-1', includeTools: true, fromSeq: 0, limit: 5 },
      },
    ]);

    await expect(
      byName.transcript_read.execute('5f', {} as never, undefined, undefined, CTX)
    ).rejects.toThrow('sessionId or toolCallId is required');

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

  it('secretary 模式只产出秘书白名单内的记忆工具（transcript_* 由 session_list / session_read 承担）', () => {
    const tools = createMemoryTools(new MemoryInvoker(IDENTITY, vi.fn()), { secretary: true });
    expect(tools.map((t) => t.name)).toEqual([
      'memory_read',
      'memory_search',
      'memory_write',
      'session_search',
    ]);
    for (const tool of tools) expect(SECRETARY_TOOL_ALLOWLIST.has(tool.name), tool.name).toBe(true);
    const sessionSearch = tools.find((t) => t.name === 'session_search');
    expect(sessionSearch?.description).not.toContain('transcript_read');
  });

  it('memory_write 在 source=user_stated 时要求 quote，并归一化 user_quote 别名', async () => {
    const invoker = new MemoryInvoker(IDENTITY, (req) => {
      queueMicrotask(() =>
        invoker.resolve({ requestId: req.requestId, ok: true, result: { ok: true } })
      );
    });
    const tools = Object.fromEntries(createMemoryTools(invoker).map((t) => [t.name, t]));
    const writeTool = tools.memory_write;
    const prepared = writeTool.prepareArguments?.({
      path: 'preferences/a.md',
      content: '只用 pnpm。',
      source: 'user_stated',
      user_quote: '  以后只用 pnpm  ',
    }) as Record<string, unknown>;
    expect(prepared).toMatchObject({ source: 'user_stated', quote: '以后只用 pnpm' });
    expect(
      (writeTool.parameters as { properties?: Record<string, unknown> }).properties
    ).toHaveProperty('quote');

    await expect(
      writeTool.execute(
        '1',
        { path: 'preferences/a.md', content: '只用 pnpm。', source: 'user_stated' } as never,
        undefined,
        undefined,
        CTX
      )
    ).rejects.toThrow('quote is required');
  });

  it('prepareArguments 严格满足各工具 JSON Schema（additionalProperties: false、枚举与类型校验）', () => {
    const invoker = new MemoryInvoker(IDENTITY, vi.fn());
    const regularTools = Object.fromEntries(createMemoryTools(invoker).map((t) => [t.name, t]));
    const secretaryTools = Object.fromEntries(
      createMemoryTools(invoker, { secretary: true }).map((t) => [t.name, t])
    );

    const assertConformsToSchema = (
      tool: (typeof regularTools)[string],
      prepared: Record<string, unknown>
    ) => {
      const schemaObj = tool.parameters as unknown as {
        properties: Record<
          string,
          { type: string; enum?: string[]; minimum?: number; maximum?: number }
        >;
        additionalProperties: boolean;
      };
      expect(schemaObj.additionalProperties).toBe(false);
      for (const [k, v] of Object.entries(prepared)) {
        expect(schemaObj.properties, `${tool.name} unexpected key ${k}`).toHaveProperty(k);
        const prop = schemaObj.properties[k];
        if (prop.type === 'string') {
          expect(typeof v, `${tool.name}.${k}`).toBe('string');
          if (prop.enum) expect(prop.enum, `${tool.name}.${k}`).toContain(v);
        } else if (prop.type === 'integer') {
          expect(typeof v, `${tool.name}.${k}`).toBe('number');
          expect(Number.isInteger(v), `${tool.name}.${k}`).toBe(true);
          if (prop.minimum !== undefined) expect(v as number).toBeGreaterThanOrEqual(prop.minimum);
          if (prop.maximum !== undefined) expect(v as number).toBeLessThanOrEqual(prop.maximum);
        } else if (prop.type === 'boolean') {
          expect(typeof v, `${tool.name}.${k}`).toBe('boolean');
        } else if (prop.type === 'array') {
          expect(Array.isArray(v), `${tool.name}.${k}`).toBe(true);
          for (const item of v as unknown[]) expect(typeof item).toBe('string');
        }
      }
    };

    // memory_search: 过滤字段归一、非法枚举剥离、非 secretary 剥离 projectId、支持 JSON 字符串
    const searchPrepared = regularTools.memory_search.prepareArguments?.({
      q: ' SQLite ',
      limit: '12',
      space: 'invalid-space',
      category: ' Decisions ',
      after: '2026-01-01',
      before: '2026-12-31',
      projectId: 'proj-secret',
      extraJunk: 123,
    }) as Record<string, unknown>;
    expect(searchPrepared).toEqual({
      query: 'SQLite',
      limit: 12,
      category: 'decisions',
      updatedAfter: '2026-01-01',
      updatedBefore: '2026-12-31',
    });
    assertConformsToSchema(regularTools.memory_search, searchPrepared);

    // 非法 category 被安全剥离而非破坏枚举校验
    const badCategory = regularTools.memory_search.prepareArguments?.(
      JSON.stringify({ query: 'SQLite', category: 'bogus', limit: 999 })
    ) as Record<string, unknown>;
    expect(badCategory).toEqual({ query: 'SQLite', limit: 50 });
    assertConformsToSchema(regularTools.memory_search, badCategory);

    // secretary 模式保留合法 projectId
    const secSearch = secretaryTools.memory_search.prepareArguments?.({
      query: 'SQLite',
      projectId: 'p-1',
    }) as Record<string, unknown>;
    expect(secSearch).toEqual({ query: 'SQLite', projectId: 'p-1' });
    assertConformsToSchema(secretaryTools.memory_search, secSearch);

    // memory_write: 支持 aliases（数组/逗号串）、生命周期 status/supersededBy/verified、剥离非法值与多余键
    const writePrepared = regularTools.memory_write.prepareArguments?.({
      topic: 'release/notary.md',
      title: 'macOS 公证',
      body: '使用 notarytool 提交公证。',
      keywords: 'notarytool, dmg, dmg',
      aliases: '["苹果公证", "codesign", "苹果公证"]',
      status: 'DEPRECATED',
      superseded_by: 'release/notary-v2.md',
      verified: 'true',
      spaceId: 'all',
      projectId: 'should-strip',
      unknownKey: true,
    }) as Record<string, unknown>;
    expect(writePrepared).toEqual({
      action: 'upsert',
      path: 'release/notary.md',
      title: 'macOS 公证',
      content: '使用 notarytool 提交公证。',
      keywords: ['notarytool', 'dmg'],
      aliases: ['苹果公证', 'codesign'],
      status: 'deprecated',
      supersededBy: 'release/notary-v2.md',
      verified: true,
    });
    assertConformsToSchema(regularTools.memory_write, writePrepared);

    const writeBadLifecycle = regularTools.memory_write.prepareArguments?.({
      path: 'decisions/x.md',
      content: 'body',
      status: 'archived',
      verified: 'false',
    }) as Record<string, unknown>;
    expect(writeBadLifecycle).toEqual({
      action: 'upsert',
      path: 'decisions/x.md',
      content: 'body',
    });
    assertConformsToSchema(regularTools.memory_write, writeBadLifecycle);

    // memory_read & session_search
    const readPrepared = regularTools.memory_read.prepareArguments?.({
      topic: 'profile.md',
      space: 'global',
      offset: '1200.9',
      heading: '  ## Release Checklist  ',
      projectId: 'strip-me',
    }) as Record<string, unknown>;
    expect(readPrepared).toEqual({
      path: 'profile.md',
      spaceId: 'global',
      offset: 1200,
      heading: '## Release Checklist',
    });
    assertConformsToSchema(regularTools.memory_read, readPrepared);

    const readNegativeOffset = regularTools.memory_read.prepareArguments?.({
      path: 'decisions/big.md',
      offset: -50,
      heading: '   ',
    }) as Record<string, unknown>;
    expect(readNegativeOffset).toEqual({ path: 'decisions/big.md', offset: 0 });
    assertConformsToSchema(regularTools.memory_read, readNegativeOffset);

    const sessionPrepared = regularTools.session_search.prepareArguments?.({
      q: 'ECONNREFUSED',
      limit: '99',
      junk: 'x',
    }) as Record<string, unknown>;
    expect(sessionPrepared).toEqual({ query: 'ECONNREFUSED', limit: 15 });
    assertConformsToSchema(regularTools.session_search, sessionPrepared);

    const transcriptReadPrepared = regularTools.transcript_read.prepareArguments?.({
      session_id: 'sess-1',
      call_id: 'call_abc',
      include_tools: 'true',
      offset: '400.7',
      limit: '50',
      window: '99',
      unknownExtra: 'drop-me',
    }) as Record<string, unknown>;
    expect(transcriptReadPrepared).toEqual({
      sessionId: 'sess-1',
      toolCallId: 'call_abc',
      includeTools: true,
      offset: 400,
      limit: 20,
      window: 10,
    });
    assertConformsToSchema(regularTools.transcript_read, transcriptReadPrepared);

    const transcriptReadFalseFlag = regularTools.transcript_read.prepareArguments?.({
      tool_call_id: 'call_xyz',
      includeTools: false,
      offset: -10,
    }) as Record<string, unknown>;
    expect(transcriptReadFalseFlag).toEqual({
      toolCallId: 'call_xyz',
      offset: 0,
    });
    assertConformsToSchema(regularTools.transcript_read, transcriptReadFalseFlag);
  });
});
