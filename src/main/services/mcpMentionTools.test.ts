import type { McpServerEntry } from '@shared/types';
import { describe, expect, it, vi } from 'vitest';
import { assignMcpToolNames } from '../../agent/mcpNames';
import { collectMcpMentionTools } from './mcpMentionTools';

const server = (patch: Partial<McpServerEntry> = {}): McpServerEntry => ({
  id: 's1',
  name: 'search',
  transport: 'stdio',
  command: 'search-mcp',
  source: 'manual',
  enabled: true,
  ...patch,
});

describe('collectMcpMentionTools', () => {
  it('缓存命中时不探测，返回 wireName 候选并回落 server 描述', async () => {
    const probe = vi.fn();
    const rows = await collectMcpMentionTools([server({ description: 'Search server' })], {
      names: () => ['find', 'fetch'],
      probe,
    });
    expect(probe).not.toHaveBeenCalled();
    expect(rows).toEqual([
      {
        kind: 'mcp-tool',
        id: 'mcp__search__find',
        label: 'find',
        server: 'search',
        tool: 'find',
        wireName: 'mcp__search__find',
        description: 'Search server',
      },
      {
        kind: 'mcp-tool',
        id: 'mcp__search__fetch',
        label: 'fetch',
        server: 'search',
        tool: 'fetch',
        wireName: 'mcp__search__fetch',
        description: 'Search server',
      },
    ]);
  });

  it('未缓存时探测并读回目录，优先使用工具描述', async () => {
    let recorded: string[] | undefined;
    const rows = await collectMcpMentionTools([server({ description: 'Server description' })], {
      names: () => recorded,
      probe: async () => {
        recorded = ['find'];
        return [{ name: 'mcp__search__find', description: 'Find files' }];
      },
    });
    expect(rows).toEqual([
      {
        kind: 'mcp-tool',
        id: 'mcp__search__find',
        label: 'find',
        server: 'search',
        tool: 'find',
        wireName: 'mcp__search__find',
        description: 'Find files',
      },
    ]);
  });

  it('跳过禁用的 server，不触发探测', async () => {
    const probe = vi.fn();
    const rows = await collectMcpMentionTools([server({ enabled: false })], {
      names: () => ['find'],
      probe,
    });
    expect(rows).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });

  it('探测失败只跳过该 server', async () => {
    const rows = await collectMcpMentionTools([server(), server({ id: 's2', name: 'browser' })], {
      names: (entry) => (entry.name === 'browser' ? ['navigate'] : undefined),
      probe: async () => {
        throw new Error('boom');
      },
    });
    expect(rows.map((row) => row.wireName)).toEqual(['mcp__browser__navigate']);
  });

  it('工具名撞名时沿用 assignMcpToolNames 的哈希 wireName', async () => {
    const rows = await collectMcpMentionTools([server({ name: 'my server' })], {
      names: () => ['a-b', 'a_b'],
      probe: vi.fn(),
    });
    expect(rows.map((row) => row.wireName)).toEqual(
      assignMcpToolNames('my server', ['a-b', 'a_b'])
    );
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
  });

  it('命名空间冲突只保留先出现的 server（与 session 的 partitionMcpNamespaces 一致）', async () => {
    const rows = await collectMcpMentionTools(
      [server({ id: 's1', name: 'a-b' }), server({ id: 's2', name: 'a_b' })],
      {
        names: (entry) => (entry.name === 'a-b' ? ['find'] : ['fetch']),
        probe: vi.fn(),
      }
    );
    expect(rows.map((row) => row.wireName)).toEqual(['mcp__a_b__find']);
  });

  it('不同 server 生成相同 wireName 时只保留首个候选', async () => {
    const rows = await collectMcpMentionTools(
      [server({ id: 's1', name: 'search' }), server({ id: 's2', name: 'search' })],
      { names: () => ['find'], probe: vi.fn() }
    );
    expect(rows.map((row) => row.wireName)).toEqual(['mcp__search__find']);
  });
});
