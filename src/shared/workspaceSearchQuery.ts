import type { WorkspaceSearchScope } from './workspaceSearch';

export interface WorkspaceSearchQueryRequest {
  query: string;
  currentProjectId: string;
  scope: WorkspaceSearchScope;
  /** 渲染层热文档已覆盖的会话：Main 冷索引跳过重复构建正文 */
  excludeConversationIds?: string[];
}

export interface WorkspaceSearchQueryResult {
  hits: import('./workspaceSearch').WorkspaceSearchHit[];
}

const SCOPES = new Set<WorkspaceSearchScope>(['project', 'all', 'all-including-archived']);

export function parseWorkspaceSearchQueryRequest(
  value: unknown
): WorkspaceSearchQueryRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.query !== 'string') return null;
  if (typeof record.currentProjectId !== 'string' || record.currentProjectId.length === 0)
    return null;
  if (typeof record.scope !== 'string' || !SCOPES.has(record.scope as WorkspaceSearchScope))
    return null;
  let excludeConversationIds: string[] | undefined;
  if (record.excludeConversationIds !== undefined) {
    if (
      !Array.isArray(record.excludeConversationIds) ||
      record.excludeConversationIds.length > 2000 ||
      !record.excludeConversationIds.every((id) => typeof id === 'string' && id.length > 0)
    ) {
      return null;
    }
    excludeConversationIds = record.excludeConversationIds as string[];
  }
  return {
    query: record.query,
    currentProjectId: record.currentProjectId,
    scope: record.scope as WorkspaceSearchScope,
    ...(excludeConversationIds ? { excludeConversationIds } : {}),
  };
}
