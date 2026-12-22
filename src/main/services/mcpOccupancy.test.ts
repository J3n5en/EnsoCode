import type { McpServerEntry } from '@shared/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mcp = {
  listTools: vi.fn(async () => ({ tools: [] as { name: string; inputSchema: unknown }[] })),
  connect: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  record: vi.fn(),
};

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    connect(...args: unknown[]) {
      return mcp.connect(...(args as []));
    }

    listTools(...args: unknown[]) {
      return mcp.listTools(...(args as []));
    }

    close(...args: unknown[]) {
      return mcp.close(...(args as []));
    }
  },
}));
vi.mock('../../agent/mcpStdio', () => ({ createStdioTransport: vi.fn(async () => ({})) }));
vi.mock('./mcpToolCatalog', () => ({ getMcpToolCatalog: () => ({ record: mcp.record }) }));

const { clearMcpOccupancyCache, listMcpOccupancyTools } = await import('./mcpOccupancy');

const server = (): McpServerEntry => ({
  id: 's1',
  name: 'search',
  transport: 'stdio',
  command: 'search-mcp',
  source: 'manual',
  enabled: true,
});

beforeEach(() => {
  clearMcpOccupancyCache();
  for (const fn of Object.values(mcp)) fn.mockReset();
  mcp.connect.mockResolvedValue(undefined);
  mcp.close.mockResolvedValue(undefined);
});

describe('listMcpOccupancyTools', () => {
  it('并发探测同一 server 只建立一次连接，只记录一次目录', async () => {
    const resolvers: ((value: { tools: unknown[] }) => void)[] = [];
    mcp.listTools.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        })
    );
    const first = listMcpOccupancyTools(server());
    // 等第一次探测进入 pending 状态后再并发发起第二次，避免 Vitest 并发首次动态 import 的 mock 竞态
    await new Promise((resolve) => setImmediate(resolve));
    const second = listMcpOccupancyTools(server());
    await new Promise((resolve) => setImmediate(resolve));
    for (const resolve of resolvers) {
      resolve({ tools: [{ name: 'find', description: 'Find', inputSchema: {} }] });
    }
    const [a, b] = await Promise.all([first, second]);
    expect(mcp.connect).toHaveBeenCalledTimes(1);
    expect(mcp.listTools).toHaveBeenCalledTimes(1);
    expect(mcp.record).toHaveBeenCalledTimes(1);
    expect(a).toEqual([{ name: 'mcp__search__find', description: 'Find', parameters: {} }]);
    expect(b).toEqual(a);
  });

  it('探测失败后短时间内复用失败结果，不重复连接', async () => {
    mcp.listTools.mockRejectedValue(new Error('boom'));
    await expect(listMcpOccupancyTools(server())).rejects.toThrow('boom');
    await expect(listMcpOccupancyTools(server())).rejects.toThrow('boom');
    expect(mcp.listTools).toHaveBeenCalledTimes(1);
    clearMcpOccupancyCache();
    await expect(listMcpOccupancyTools(server())).rejects.toThrow('boom');
    expect(mcp.listTools).toHaveBeenCalledTimes(2);
  });
});
