import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { describe, expect, it, vi } from 'vitest';
import { applyDirectMcpBudget, groupMcpToolsByServer } from './mcpDirectBudget';

const mcpTool = (server: string, name: string, padding = 0): ToolDefinition =>
  ({
    name: `mcp__${server}__${name}`,
    label: `${server}: ${name}`,
    description: `${server} ${name} ${'x'.repeat(padding)}`,
    parameters: { type: 'object', properties: {} },
    namespace: { name: `mcp__${server}`, description: server },
    execute: vi.fn(),
  }) as unknown as ToolDefinition;

const plainTool = (name: string): ToolDefinition =>
  ({
    name,
    label: name,
    description: name,
    parameters: { type: 'object', properties: {} },
    execute: vi.fn(),
  }) as unknown as ToolDefinition;

const servers = [{ name: 'gitlab' }, { name: 'small' }];

describe('groupMcpToolsByServer', () => {
  it('认 namespace 归账，一台服务器一组', () => {
    const grouped = groupMcpToolsByServer(servers, [
      mcpTool('gitlab', 'a'),
      mcpTool('small', 'b'),
      mcpTool('gitlab', 'c'),
    ]);
    expect(grouped.map((entry) => [entry.server.name, entry.tools.length])).toEqual([
      ['gitlab', 2],
      ['small', 1],
    ]);
  });

  it('没有 namespace 时退回工具名前缀，不把工具算到别的服务器头上', () => {
    const bare = {
      name: 'mcp__small__b',
      description: 'b',
      parameters: { type: 'object', properties: {} },
      execute: vi.fn(),
    } as unknown as ToolDefinition;
    const grouped = groupMcpToolsByServer(servers, [bare, mcpTool('gitlab', 'a')]);
    expect(grouped.map((entry) => [entry.server.name, entry.tools.length])).toEqual([
      ['gitlab', 1],
      ['small', 1],
    ]);
  });

  it('前缀退路认最长的命名空间：a 不吞掉 a__b 的工具', () => {
    const bare = {
      name: 'mcp__a__b__ping',
      description: 'ping',
      parameters: { type: 'object', properties: {} },
      execute: vi.fn(),
    } as unknown as ToolDefinition;
    const grouped = groupMcpToolsByServer([{ name: 'a' }, { name: 'a__b' }], [bare]);
    expect(grouped.map((entry) => [entry.server.name, entry.tools.length])).toEqual([
      ['a', 0],
      ['a__b', 1],
    ]);
  });
});

describe('applyDirectMcpBudget', () => {
  it('降级 a 时不撤掉 a__b 的工具：工具名共享前缀不等于同一台服务器', () => {
    const aTools = Array.from({ length: 100 }, (_, index) => mcpTool('a', `tool_${index}`, 2_000));
    const nested = mcpTool('a__b', 'ping');
    const outcome = applyDirectMcpBudget({
      declaredTools: [plainTool('read'), ...aTools, nested],
      mcpTools: [...aTools, nested],
      servers: [{ name: 'a' }, { name: 'a__b' }],
      reach: 'codemode',
      budget: { maxTools: 128, maxBytes: 150_000 },
    });
    expect(outcome.demoted.map((server) => server.name)).toEqual(['a']);
    expect(outcome.keep.map((server) => server.name)).toEqual(['a__b']);
    expect(outcome.keepTools.map((tool) => tool.name)).toEqual(['mcp__a__b__ping']);
    expect(outcome.declaredTools.map((tool) => tool.name)).toEqual(['read', 'mcp__a__b__ping']);
  });

  it('超预算时整台降级，声明列表与 MCP 工具一起收窄，并交代怎么办', () => {
    const gitlabTools = Array.from({ length: 100 }, (_, index) =>
      mcpTool('gitlab', `tool_${index}`, 2_000)
    );
    const smallTools = [mcpTool('small', 'ping')];
    const declared = [plainTool('read'), plainTool('bash'), ...gitlabTools, ...smallTools];
    const outcome = applyDirectMcpBudget({
      declaredTools: declared,
      mcpTools: [...gitlabTools, ...smallTools],
      servers,
      reach: 'codemode',
      budget: { maxTools: 128, maxBytes: 150_000 },
    });
    expect(outcome.demoted.map((server) => server.name)).toEqual(['gitlab']);
    expect(outcome.keep.map((server) => server.name)).toEqual(['small']);
    expect(outcome.declaredTools.map((tool) => tool.name)).toEqual([
      'read',
      'bash',
      'mcp__small__ping',
    ]);
    expect(outcome.keepTools.map((tool) => tool.name)).toEqual(['mcp__small__ping']);
    expect(outcome.notice).toContain('Direct tool budget exceeded');
    expect(outcome.notice).toContain('gitlab (100 tools');
    expect(outcome.notice).toContain('searchTools');
  });

  it('没有超预算就原样放行，也不留提示', () => {
    const tools = [mcpTool('small', 'ping')];
    const declared = [plainTool('read'), ...tools];
    const outcome = applyDirectMcpBudget({
      declaredTools: declared,
      mcpTools: tools,
      servers,
      reach: 'tool_search',
      budget: { maxTools: 128, maxBytes: 150_000 },
    });
    expect(outcome.demoted).toEqual([]);
    expect(outcome.declaredTools).toEqual(declared);
    expect(outcome.notice).toBeUndefined();
  });

  it('按需路径不同，提示里教的调用方式也跟着换', () => {
    const tools = Array.from({ length: 200 }, (_, index) => mcpTool('gitlab', `tool_${index}`));
    const outcome = applyDirectMcpBudget({
      declaredTools: tools,
      mcpTools: tools,
      servers,
      reach: 'tool_search',
      budget: { maxTools: 128, maxBytes: 10_000_000 },
    });
    expect(outcome.notice).toContain('tool_search');
    expect(outcome.notice).not.toContain('codemode scripts');
  });

  it('环境变量能改预算，改了就不降级', () => {
    const tools = Array.from({ length: 200 }, (_, index) => mcpTool('gitlab', `tool_${index}`));
    const outcome = applyDirectMcpBudget({
      declaredTools: tools,
      mcpTools: tools,
      servers,
      reach: 'codemode',
      env: { ENSO_DIRECT_TOOL_BUDGET: '400/10000000' },
    });
    expect(outcome.demoted).toEqual([]);
  });
});
