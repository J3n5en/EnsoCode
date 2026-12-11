import type { McpServerEntry } from '@shared/types';
import type { McpServerStatus } from '@/stores/mcpStatus';

export type McpFilterScope = 'all' | 'ready' | 'attention' | 'deferred';

export type McpInspectorTab = 'overview' | 'config' | 'json';

export type McpStatusTone = 'ready' | 'connecting' | 'unauthorized' | 'error' | 'idle' | 'disabled';

export type McpInspectorView =
  | { kind: 'create' }
  | { kind: 'server'; server: McpServerEntry; tab: McpInspectorTab }
  | { kind: 'empty' };

export type McpStatusLookup = Record<string, McpServerStatus | undefined>;

export function canAuthorizeMcpServer(
  server: Pick<McpServerEntry, 'transport'>,
  authorized: boolean,
  status?: McpServerStatus
): boolean {
  if (status?.state === 'unauthorized') return true;
  return server.transport !== 'stdio' && !authorized;
}

export function lookupMcpStatus(
  server: Pick<McpServerEntry, 'id' | 'name'>,
  statuses: McpStatusLookup
): McpServerStatus | undefined {
  return statuses[server.id] ?? statuses[server.name];
}

export function mcpStatusTone(server: McpServerEntry, status?: McpServerStatus): McpStatusTone {
  if (!server.enabled) return 'disabled';
  if (!status) return 'idle';
  switch (status.state) {
    case 'ready':
    case 'connecting':
    case 'unauthorized':
    case 'error':
    case 'idle':
      return status.state;
    default: {
      const _exhaustive: never = status.state;
      return _exhaustive;
    }
  }
}

function matchesScope(
  server: McpServerEntry,
  status: McpServerStatus | undefined,
  scope: McpFilterScope
): boolean {
  switch (scope) {
    case 'all':
      return true;
    case 'ready':
      return mcpStatusTone(server, status) === 'ready';
    case 'attention': {
      const tone = mcpStatusTone(server, status);
      return tone === 'error' || tone === 'unauthorized';
    }
    case 'deferred':
      return server.loadMode === 'deferred';
    default: {
      const _exhaustive: never = scope;
      return _exhaustive;
    }
  }
}

function matchesQuery(server: McpServerEntry, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const fields: Array<string | undefined> = [
    server.name,
    server.description,
    server.source,
    server.transport,
    server.url,
    server.command,
    ...(server.args ?? []),
  ];
  return fields.some((field) => field?.toLowerCase().includes(normalizedQuery));
}

export function filterMcpServers(
  servers: readonly McpServerEntry[],
  statuses: McpStatusLookup,
  options: { scope: McpFilterScope; query: string }
): McpServerEntry[] {
  const normalizedQuery = options.query.trim().toLowerCase();
  return servers.filter((server) => {
    const status = lookupMcpStatus(server, statuses);
    return matchesScope(server, status, options.scope) && matchesQuery(server, normalizedQuery);
  });
}

export function mcpScopeCounts(
  servers: readonly McpServerEntry[],
  statuses: McpStatusLookup
): Record<McpFilterScope, number> {
  const counts: Record<McpFilterScope, number> = {
    all: servers.length,
    ready: 0,
    attention: 0,
    deferred: 0,
  };
  for (const server of servers) {
    const tone = mcpStatusTone(server, lookupMcpStatus(server, statuses));
    if (tone === 'ready') counts.ready += 1;
    if (tone === 'error' || tone === 'unauthorized') counts.attention += 1;
    if (server.loadMode === 'deferred') counts.deferred += 1;
  }
  return counts;
}

export function resolveSelectedMcpId(
  servers: readonly McpServerEntry[],
  currentId: string | null
): string | null {
  if (currentId && servers.some((server) => server.id === currentId)) return currentId;
  return servers[0]?.id ?? null;
}

export function resolveMcpInspectorView(input: {
  creating: boolean;
  selectedServer: McpServerEntry | null;
  tab: McpInspectorTab;
}): McpInspectorView {
  if (input.creating) return { kind: 'create' };
  if (input.selectedServer !== null) {
    return { kind: 'server', server: input.selectedServer, tab: input.tab };
  }
  return { kind: 'empty' };
}
