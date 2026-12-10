import type { McpServerEntry } from '@shared/types';
import { describe, expect, it } from 'vitest';
import type { McpServerStatus } from '@/stores/mcpStatus';
import {
  canAuthorizeMcpServer,
  filterMcpServers,
  lookupMcpStatus,
  mcpScopeCounts,
  mcpStatusTone,
  resolveMcpInspectorView,
  resolveSelectedMcpId,
} from './mcpWorkspaceModel';

const makeServer = (over: Partial<McpServerEntry> = {}): McpServerEntry => ({
  id: 'mcp-1',
  name: 'Filesystem',
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-filesystem'],
  source: 'Manual',
  enabled: true,
  ...over,
});

describe('lookupMcpStatus', () => {
  it('prefers server id and falls back to server name for legacy status events', () => {
    const server = makeServer({ id: 'id-1', name: 'Linear' });
    expect(
      lookupMcpStatus(server, {
        'id-1': { state: 'ready', toolCount: 4 },
        Linear: { state: 'error', error: 'stale' },
      })
    ).toEqual({ state: 'ready', toolCount: 4 });
    expect(lookupMcpStatus(server, { Linear: { state: 'unauthorized' } })).toEqual({
      state: 'unauthorized',
    });
    expect(lookupMcpStatus(server, {})).toBeUndefined();
  });
});

describe('mcpStatusTone', () => {
  it('returns disabled whenever server is disabled regardless of cached status', () => {
    const disabled = makeServer({ enabled: false });
    expect(mcpStatusTone(disabled, { state: 'ready', toolCount: 3 })).toBe('disabled');
    expect(mcpStatusTone(disabled, { state: 'error', error: 'boom' })).toBe('disabled');
    expect(mcpStatusTone(disabled, undefined)).toBe('disabled');
  });

  it('maps enabled server connection states and defaults missing status to idle', () => {
    const enabled = makeServer({ enabled: true });
    expect(mcpStatusTone(enabled, undefined)).toBe('idle');
    expect(mcpStatusTone(enabled, { state: 'ready', toolCount: 5 })).toBe('ready');
    expect(mcpStatusTone(enabled, { state: 'connecting' })).toBe('connecting');
    expect(mcpStatusTone(enabled, { state: 'unauthorized' })).toBe('unauthorized');
    expect(mcpStatusTone(enabled, { state: 'error', error: 'timeout' })).toBe('error');
    expect(mcpStatusTone(enabled, { state: 'idle' })).toBe('idle');
  });
});

describe('filterMcpServers & mcpScopeCounts', () => {
  const servers: McpServerEntry[] = [
    makeServer({
      id: 'fs',
      name: 'Filesystem',
      description: 'Read local files',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@mcp/fs'],
      source: 'Claude Code',
      enabled: true,
    }),
    makeServer({
      id: 'linear',
      name: 'Linear',
      transport: 'http',
      command: undefined,
      args: undefined,
      url: 'https://mcp.linear.app/sse',
      source: 'Cursor',
      enabled: true,
      loadMode: 'deferred',
    }),
    makeServer({
      id: 'broken',
      name: 'Broken API',
      transport: 'sse',
      command: undefined,
      args: undefined,
      url: 'https://broken.example.com',
      source: 'Manual',
      enabled: true,
    }),
    makeServer({
      id: 'off-err',
      name: 'Disabled Err',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      source: 'Manual',
      enabled: false,
      loadMode: 'deferred',
    }),
  ];

  const statuses: Record<string, McpServerStatus | undefined> = {
    fs: { state: 'ready', toolCount: 8 },
    Linear: { state: 'unauthorized' },
    broken: { state: 'error', error: 'ECONNREFUSED' },
    'off-err': { state: 'error', error: 'ignored while disabled' },
  };

  it('computes accurate counts per filter scope', () => {
    expect(mcpScopeCounts(servers, statuses)).toEqual({
      all: 4,
      ready: 1,
      attention: 2,
      deferred: 2,
    });
    expect(mcpScopeCounts([], {})).toEqual({
      all: 0,
      ready: 0,
      attention: 0,
      deferred: 0,
    });
  });

  it('filters by scope accurately', () => {
    expect(
      filterMcpServers(servers, statuses, { scope: 'all', query: '' }).map((s) => s.id)
    ).toEqual(['fs', 'linear', 'broken', 'off-err']);
    expect(
      filterMcpServers(servers, statuses, { scope: 'ready', query: '' }).map((s) => s.id)
    ).toEqual(['fs']);
    expect(
      filterMcpServers(servers, statuses, { scope: 'attention', query: '' }).map((s) => s.id)
    ).toEqual(['linear', 'broken']);
    expect(
      filterMcpServers(servers, statuses, { scope: 'deferred', query: '' }).map((s) => s.id)
    ).toEqual(['linear', 'off-err']);
  });

  it('combines scope and case-insensitive query across metadata fields', () => {
    expect(
      filterMcpServers(servers, statuses, { scope: 'all', query: '  READ LOCAL ' }).map((s) => s.id)
    ).toEqual(['fs']);
    expect(
      filterMcpServers(servers, statuses, { scope: 'all', query: 'linear.app' }).map((s) => s.id)
    ).toEqual(['linear']);
    expect(
      filterMcpServers(servers, statuses, { scope: 'all', query: '@mcp/fs' }).map((s) => s.id)
    ).toEqual(['fs']);
    expect(
      filterMcpServers(servers, statuses, { scope: 'attention', query: 'cursor' }).map((s) => s.id)
    ).toEqual(['linear']);
    expect(filterMcpServers(servers, statuses, { scope: 'ready', query: 'cursor' })).toEqual([]);
  });
});

describe('resolveSelectedMcpId', () => {
  const servers = [makeServer({ id: 'a' }), makeServer({ id: 'b' })];

  it('keeps currentId if present, else falls back to first server or null', () => {
    expect(resolveSelectedMcpId(servers, 'b')).toBe('b');
    expect(resolveSelectedMcpId(servers, 'missing')).toBe('a');
    expect(resolveSelectedMcpId(servers, null)).toBe('a');
    expect(resolveSelectedMcpId([], 'a')).toBeNull();
  });
});

describe('resolveMcpInspectorView', () => {
  const server = makeServer({ id: 's1' });

  it('prioritizes create mode over selected server', () => {
    expect(
      resolveMcpInspectorView({ creating: true, selectedServer: server, tab: 'json' })
    ).toEqual({ kind: 'create' });
  });

  it('returns server view with active tab when selected and empty when none', () => {
    expect(
      resolveMcpInspectorView({ creating: false, selectedServer: server, tab: 'config' })
    ).toEqual({ kind: 'server', server, tab: 'config' });

    expect(
      resolveMcpInspectorView({ creating: false, selectedServer: null, tab: 'overview' })
    ).toEqual({ kind: 'empty' });
  });
});

describe('canAuthorizeMcpServer', () => {
  it('exposes authorization for remote unauthorized or error servers, never for stdio unless unauthorized', () => {
    const stdio = makeServer({ id: 'a', name: 'A', transport: 'stdio' });
    const http = makeServer({ id: 'b', name: 'B', transport: 'http' });
    expect(canAuthorizeMcpServer(stdio, false, { state: 'error' })).toBe(false);
    expect(canAuthorizeMcpServer(http, false, { state: 'error' })).toBe(true);
    expect(canAuthorizeMcpServer(http, true, { state: 'ready' })).toBe(false);
    expect(canAuthorizeMcpServer(http, true, { state: 'unauthorized' })).toBe(true);
  });
});
