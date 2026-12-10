import { describe, expect, it, vi } from 'vitest';
import { snapshotBuiltinOccupancyTools } from './builtinOccupancy';
import { CODEMODE_FORBIDDEN_TOOLS } from './codemode';
import {
  CALL_TOOL_NAME,
  type CatalogToolInfo,
  createMcpCatalogTools,
  formatToolSearchResult,
  measureToolSchemaBytes,
  prepareCallToolArguments,
  prepareToolSearchArguments,
  searchDeferredTools,
  TOOL_SEARCH_TOOL_NAME,
} from './mcpToolCatalog';

const deferredTool = (
  name: string,
  description: string,
  parameters: Record<string, unknown> = { type: 'object', properties: {} },
  namespace?: CatalogToolInfo['namespace']
): CatalogToolInfo => ({
  name,
  description,
  parameters,
  exposure: 'deferred',
  ...(namespace ? { namespace } : {}),
});

const directTool = (name: string, description = name): CatalogToolInfo => ({
  name,
  description,
  parameters: { type: 'object', properties: {} },
  exposure: 'direct',
});

describe('prepareToolSearchArguments', () => {
  it('归一化 query 空白、字符串 limit、超界钳位与空 limit', () => {
    expect(prepareToolSearchArguments({ query: '  github issues  ', limit: '5' })).toEqual({
      query: 'github issues',
      limit: 5,
    });
    expect(prepareToolSearchArguments({ query: 'docs', limit: 999 })).toEqual({
      query: 'docs',
      limit: 32,
    });
    expect(prepareToolSearchArguments({ query: 'docs', limit: '' })).toEqual({ query: 'docs' });
    expect(prepareToolSearchArguments({ query: 'docs', limit: null })).toEqual({ query: 'docs' });
    expect(prepareToolSearchArguments('{"query":"  mcp  ","limit":3.9}')).toEqual({
      query: 'mcp',
      limit: 3,
    });
    expect(prepareToolSearchArguments('not-json')).toEqual({});
  });
});

describe('prepareCallToolArguments', () => {
  it('归一化 name、缺省 arguments、JSON 字符串 arguments 与 args 别名', () => {
    expect(prepareCallToolArguments({ name: '  mcp__a__x  ' })).toEqual({
      name: 'mcp__a__x',
      arguments: {},
    });
    expect(
      prepareCallToolArguments({ name: 'mcp__a__x', arguments: '{"q":"hello","limit":3}' })
    ).toEqual({
      name: 'mcp__a__x',
      arguments: { q: 'hello', limit: 3 },
    });
    expect(prepareCallToolArguments({ name: 'mcp__a__x', arguments: '   ' })).toEqual({
      name: 'mcp__a__x',
      arguments: {},
    });
    expect(prepareCallToolArguments({ name: 'mcp__a__x', args: { id: 1 } })).toEqual({
      name: 'mcp__a__x',
      arguments: { id: 1 },
    });
    expect(prepareCallToolArguments('{"name":"mcp__a__x","arguments":{"ok":true}}')).toEqual({
      name: 'mcp__a__x',
      arguments: { ok: true },
    });
  });
});

describe('searchDeferredTools', () => {
  const catalog: CatalogToolInfo[] = [
    directTool('read', 'Read a local file'),
    deferredTool(
      'mcp__github__list_issues',
      'List repository issues with filters',
      {
        type: 'object',
        properties: {
          repo: { type: 'string', description: 'Repository slug owner/name' },
          state: { type: 'string', enum: ['open', 'closed'] },
        },
        required: ['repo'],
      },
      { name: 'github', description: 'GitHub API tools' }
    ),
    deferredTool('mcp__docs__search', 'Search internal engineering documentation', {
      type: 'object',
      properties: { query: { type: 'string', description: 'Documentation query' } },
      required: ['query'],
    }),
    deferredTool('todo', 'Forbidden interactive tool'),
  ];

  it('只检索 deferred 工具，自动排除 direct 与禁用工具', () => {
    const res = searchDeferredTools(catalog, '*', { forbidden: CODEMODE_FORBIDDEN_TOOLS });
    expect(res.totalCandidates).toBe(2);
    expect(res.matches.map((m) => m.name)).toEqual([
      'mcp__github__list_issues',
      'mcp__docs__search',
    ]);
  });

  it('精确工具名或 __ 后缀查询排在最前，同时支持 schema 字段和描述匹配', () => {
    const exact = searchDeferredTools(catalog, 'list_issues', {
      forbidden: CODEMODE_FORBIDDEN_TOOLS,
    });
    expect(exact.matches[0]?.name).toBe('mcp__github__list_issues');

    const bySchema = searchDeferredTools(catalog, 'repository slug', {
      forbidden: CODEMODE_FORBIDDEN_TOOLS,
    });
    expect(bySchema.matches[0]?.name).toBe('mcp__github__list_issues');
  });

  it('formatToolSearchResult 输出完整参数 schema 并提示用 call_tool 调用', () => {
    const { matches, totalCandidates } = searchDeferredTools(catalog, 'docs', {
      forbidden: CODEMODE_FORBIDDEN_TOOLS,
    });
    const text = formatToolSearchResult('docs', matches, totalCandidates);
    expect(text).toContain('mcp__docs__search');
    expect(text).toContain('"required":["query"]');
    expect(text).toContain(CALL_TOOL_NAME);
  });
});

describe('createMcpCatalogTools', () => {
  it('声明完整类型 schema 与 prepareArguments', () => {
    const [toolSearch, callTool] = createMcpCatalogTools({
      getTools: () => [],
      forbiddenTools: CODEMODE_FORBIDDEN_TOOLS,
    });
    expect(toolSearch.name).toBe(TOOL_SEARCH_TOOL_NAME);
    expect(callTool.name).toBe(CALL_TOOL_NAME);
    expect(toolSearch.prepareArguments).toBeTypeOf('function');
    expect(callTool.prepareArguments).toBeTypeOf('function');

    const searchSchema = toolSearch.parameters as unknown as Record<string, unknown>;
    expect(searchSchema).toMatchObject({
      type: 'object',
      required: ['query'],
      additionalProperties: false,
    });
    const callSchema = callTool.parameters as unknown as Record<string, unknown>;
    expect(callSchema).toMatchObject({
      type: 'object',
      required: ['name'],
      additionalProperties: false,
    });
  });

  it('call_tool 转发 deferred 工具并保留文本与图片结果，失败时还原原始错误', async () => {
    const tools: CatalogToolInfo[] = [
      directTool('read', 'Read local file'),
      deferredTool('mcp__img__render', 'Render diagram image'),
      deferredTool('todo', 'Forbidden'),
    ];
    const [, callTool] = createMcpCatalogTools({
      getTools: () => tools,
      forbiddenTools: CODEMODE_FORBIDDEN_TOOLS,
    });
    const image = { type: 'image' as const, data: 'AAAA', mimeType: 'image/png' };
    const executeTool = vi
      .fn()
      .mockResolvedValueOnce({
        isError: false,
        result: {
          content: [{ type: 'text' as const, text: 'rendered' }, image],
          details: { width: 100 },
        },
      })
      .mockResolvedValueOnce({
        isError: true,
        result: {
          content: [{ type: 'text' as const, text: 'Permission denied by approval gate' }],
          details: undefined,
        },
      });

    const ok = await callTool.execute(
      'c1',
      { name: 'mcp__img__render', arguments: { theme: 'dark' } },
      undefined,
      undefined,
      { executeTool } as never
    );
    expect(executeTool).toHaveBeenCalledWith(
      'mcp__img__render',
      { theme: 'dark' },
      { signal: undefined, onUpdate: undefined }
    );
    expect(ok.content).toEqual([{ type: 'text', text: 'rendered' }, image]);
    expect(ok.details).toEqual({ toolName: 'mcp__img__render', toolDetails: { width: 100 } });

    await expect(
      callTool.execute('c2', { name: 'mcp__img__render', arguments: {} }, undefined, undefined, {
        executeTool,
      } as never)
    ).rejects.toThrow('Permission denied by approval gate');
  });

  it('call_tool 严格守住边界：拒绝 direct、禁用、元工具与未知工具', async () => {
    const tools: CatalogToolInfo[] = [
      directTool('read', 'Read local file'),
      deferredTool('todo', 'Forbidden'),
      deferredTool('mcp__docs__search', 'Search docs'),
    ];
    const [, callTool] = createMcpCatalogTools({
      getTools: () => tools,
      forbiddenTools: CODEMODE_FORBIDDEN_TOOLS,
    });
    const executeTool = vi.fn();
    const run = (input: Record<string, unknown>) =>
      callTool.execute('c', input, undefined, undefined, { executeTool } as never);

    await expect(run({ name: 'read', arguments: {} })).rejects.toThrow(
      'already available directly'
    );
    await expect(run({ name: 'todo', arguments: {} })).rejects.toThrow('cannot be called through');
    await expect(run({ name: 'call_tool', arguments: {} })).rejects.toThrow(
      'cannot be called through'
    );
    await expect(run({ name: 'tool_search', arguments: {} })).rejects.toThrow(
      'cannot be called through'
    );
    await expect(run({ name: 'mcp__missing__x', arguments: {} })).rejects.toThrow('Unknown tool');
    expect(executeTool).not.toHaveBeenCalled();
  });
});

describe('default tool schema byte budget', () => {
  /**
   * 代理工具对自身 schema 预算：tool_search + call_tool 固定常驻顶层，
   * 体积必须保持极小（< 2 KiB），确保替代动态注入大量 MCP 工具 schema。
   */
  const CATALOG_PROXY_BUDGET_BYTES = 2_048;

  /**
   * 默认内置工具集序列化 JSON schema 总字节预算（防回归硬护栏）：
   * 防止无意间把冗长文案或超大枚举塞进默认工具 schema，挤占上下文与 Prompt Cache 前缀。
   */
  const DEFAULT_BUILTIN_SCHEMA_BUDGET_BYTES = 64 * 1024;
  const SINGLE_BUILTIN_TOOL_BUDGET_BYTES = 16 * 1024;

  it('tool_search + call_tool 代理对的顶层 schema 字节数极小且恒定', async () => {
    const manyDeferred: CatalogToolInfo[] = Array.from({ length: 50 }, (_, i) =>
      deferredTool(`mcp__big__tool_${i}`, `Big deferred tool #${i} ${'detail '.repeat(20)}`, {
        type: 'object',
        properties: {
          payload: { type: 'string', description: 'x'.repeat(300) },
          options: { type: 'object', properties: { mode: { type: 'string' } } },
        },
        required: ['payload'],
      })
    );
    const catalogTools = createMcpCatalogTools({
      getTools: () => manyDeferred,
      forbiddenTools: CODEMODE_FORBIDDEN_TOOLS,
    });
    const before = measureToolSchemaBytes(catalogTools);
    expect(before.totalBytes).toBeLessThanOrEqual(CATALOG_PROXY_BUDGET_BYTES);

    // 搜索大量 deferred 工具后，顶层代理工具 schema 字节数零增长
    await catalogTools[0].execute(
      'ts',
      { query: '*', limit: 20 },
      undefined,
      undefined,
      {} as never
    );
    const after = measureToolSchemaBytes(catalogTools);
    expect(after.totalBytes).toBe(before.totalBytes);
    expect(after.entries).toEqual(before.entries);
  });

  it('默认内置工具集 tool schema 总字节数与单工具字节数在预算内', () => {
    const groups = snapshotBuiltinOccupancyTools();
    const builtinTools = Object.values(groups).flat();
    const report = measureToolSchemaBytes(builtinTools);

    expect(builtinTools.length).toBeGreaterThan(0);
    expect(report.totalBytes).toBeLessThanOrEqual(DEFAULT_BUILTIN_SCHEMA_BUDGET_BYTES);
    for (const entry of report.entries) {
      expect(
        entry.bytes,
        `tool "${entry.name}" schema (${entry.bytes} B) exceeded per-tool budget`
      ).toBeLessThanOrEqual(SINGLE_BUILTIN_TOOL_BUDGET_BYTES);
    }
  });
});
