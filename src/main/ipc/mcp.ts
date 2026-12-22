import { ipcMain } from '@platform';
import type { McpServerEntry } from '@shared/types';
import type { McpStatusEvent } from '@shared/types/agent';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { pushMcpWarmup, readSettingsState } from '../services/agentHost';
import { collectMcpMentionTools } from '../services/mcpMentionTools';
import {
  authorizeMcpServer,
  resolveServerFromSettings,
  revokeMcpServer,
} from '../services/mcpOAuth';
import { getMcpOAuthStore } from '../services/mcpOAuthStore';
import { listMcpOccupancyTools } from '../services/mcpOccupancy';
import { mcpStatusSnapshot, recordMcpStatus } from '../services/mcpStatusCache';
import { getMcpToolCatalog } from '../services/mcpToolCatalog';
import { isMainRenderer } from '../services/renderers';
import { pushMcpStatus } from './agent';

function isTrustedWindow(webContentsId: number): boolean {
  return isMainRenderer(webContentsId);
}

function isMcpServerEntry(entry: unknown): entry is McpServerEntry {
  return (
    Boolean(entry) &&
    typeof entry === 'object' &&
    typeof (entry as McpServerEntry).id === 'string' &&
    typeof (entry as McpServerEntry).name === 'string'
  );
}

function emitStatus(event: McpStatusEvent): void {
  recordMcpStatus(event);
  pushMcpStatus(event);
}

/**
 * 授权成功后按 serverId 定向 warm：走 enabledMcpServers 会漏掉被禁用 / 只被某 agentType
 * 引用的条目，UI 会一直卡 connecting。worker 没在跑时直接标记「已授权，待连接」。
 */
function warmAuthorizedServer(serverId: string): void {
  if (pushMcpWarmup(serverId)) return;
  const name = resolveServerFromSettings(serverId)?.name;
  if (name) emitStatus({ type: 'mcp-status', serverId, serverName: name, state: 'idle' });
}

export function registerMcpHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.MCP_AUTHORIZE, async (event, serverId: unknown) => {
    if (!isTrustedWindow(event.sender.id) || typeof serverId !== 'string') {
      return { ok: false, error: 'Invalid request.' };
    }
    return authorizeMcpServer(serverId, { onAuthorized: warmAuthorizedServer });
  });

  ipcMain.handle(IPC_CHANNELS.MCP_REVOKE, (event, serverId: unknown) => {
    if (!isTrustedWindow(event.sender.id) || typeof serverId !== 'string') return { ok: false };
    revokeMcpServer(serverId);
    // 不同步缓存的话，另一个窗口（或稍后重开的设置页）拉快照会看到旧的 ready
    const name = resolveServerFromSettings(serverId)?.name;
    if (name) emitStatus({ type: 'mcp-status', serverId, serverName: name, state: 'unauthorized' });
    pushMcpWarmup();
    return { ok: true };
  });

  ipcMain.handle(IPC_CHANNELS.MCP_AUTH_STATE, (event) => {
    if (!isTrustedWindow(event.sender.id)) return {};
    return getMcpOAuthStore().authState();
  });

  ipcMain.handle(IPC_CHANNELS.MCP_STATUS_SNAPSHOT, (event) => {
    if (!isTrustedWindow(event.sender.id)) return [];
    return mcpStatusSnapshot();
  });

  ipcMain.handle(IPC_CHANNELS.MCP_LIST_TOOLS, async (event) => {
    if (!isTrustedWindow(event.sender.id)) return [];
    const state = readSettingsState();
    const servers = Array.isArray(state?.mcpServers)
      ? state.mcpServers.filter(isMcpServerEntry)
      : [];
    const catalog = getMcpToolCatalog();
    return collectMcpMentionTools(servers, {
      names: (server) => catalog.names(server),
      probe: listMcpOccupancyTools,
    });
  });
}
