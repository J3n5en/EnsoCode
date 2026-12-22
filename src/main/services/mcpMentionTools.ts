import type { OccupancyTool } from '@shared/occupancy';
import type { McpServerEntry } from '@shared/types';
import type { McpToolMentionCandidate } from '@shared/types/mentions';
import { assignMcpToolNames, partitionMcpNamespaces } from '../../agent/mcpNames';

export interface McpMentionSources {
  /** 已缓存的工具原名；未探测过返回 undefined */
  names: (server: McpServerEntry) => string[] | undefined;
  /** 探测 server 并写入目录缓存 */
  probe: (server: McpServerEntry) => Promise<OccupancyTool[]>;
}

/** 输入框 @ 补全用的 MCP 工具候选：只用已启用的 server，缓存优先、未缓存才探测。
 * 命名空间冲突与 session 同口径（partitionMcpNamespaces）丢弃后者。 */
export async function collectMcpMentionTools(
  servers: readonly McpServerEntry[],
  sources: McpMentionSources
): Promise<McpToolMentionCandidate[]> {
  const enabled = servers.filter((server) => server.enabled !== false);
  const { kept } = partitionMcpNamespaces(enabled);
  const perServer = await Promise.all(
    kept.map(async (server): Promise<McpToolMentionCandidate[]> => {
      const serverDescription = server.description?.trim() || undefined;
      let rawNames = sources.names(server);
      let probed: OccupancyTool[] | undefined;
      if (!rawNames) {
        try {
          probed = await sources.probe(server);
        } catch {
          return [];
        }
        rawNames = sources.names(server);
      }
      if (!rawNames || rawNames.length === 0) return [];
      const wireNames = assignMcpToolNames(server.name, rawNames);
      return rawNames.map((tool, index) => {
        const wireName = wireNames[index] as string;
        const description = probed?.[index]?.description?.trim() || serverDescription;
        return {
          kind: 'mcp-tool' as const,
          id: wireName,
          label: tool,
          server: server.name,
          tool,
          wireName,
          ...(description ? { description } : {}),
        };
      });
    })
  );
  const seen = new Set<string>();
  return perServer.flat().filter((candidate) => {
    if (seen.has(candidate.wireName)) return false;
    seen.add(candidate.wireName);
    return true;
  });
}
