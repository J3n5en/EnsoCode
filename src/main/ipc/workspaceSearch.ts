import fs from 'node:fs';
import path from 'node:path';
import { app, ipcMain } from '@platform';
import { IPC_CHANNELS } from '@shared/types/ipc';
import type { WorkspaceSearchHit } from '@shared/workspaceSearch';
import { parseWorkspaceSearchQueryRequest } from '@shared/workspaceSearchQuery';
import { openMemoryV2IndexDb } from '../services/memoryV2/indexDb';
import { searchSessionTranscripts } from '../services/memoryV2/sessionSearch';
import { isMainRenderer } from '../services/renderers';
import {
  queryWorkspaceSearchIndex,
  type WorkspaceSearchReadyRow,
} from '../services/workspaceSearchIndex';
import { getSourceAuthorityRegistry } from './agent';

const activeQueries = new Map<number, AbortController>();

async function tryFtsColdSearch(
  query: string,
  currentProjectId: string,
  scope: 'project' | 'all' | 'all-including-archived',
  sessionDir: string,
  ready: WorkspaceSearchReadyRow[],
  excludeIds: ReadonlySet<string> | undefined
): Promise<WorkspaceSearchHit[] | null> {
  const dbPath = path.join(app.getPath('userData'), 'memory-v2', 'index.db');
  if (!fs.existsSync(dbPath)) return null;

  const filtered = ready.filter((row) => {
    if (excludeIds?.has(row.conversationId)) return false;
    if (scope === 'project') return row.projectId === currentProjectId && !row.archived;
    if (scope === 'all') return !row.archived;
    return true;
  });
  if (filtered.length === 0) return [];

  const byId = new Map(filtered.map((row) => [row.conversationId, row] as const));
  const allowedFiles = filtered.map((row) => ({
    sessionId: row.conversationId,
    projectId: row.projectId,
    filePath: path.resolve(row.sessionFile),
  }));
  let db: ReturnType<typeof openMemoryV2IndexDb> | undefined;
  try {
    db = openMemoryV2IndexDb(dbPath);
    const res = await searchSessionTranscripts({
      sessionsDir: sessionDir,
      query,
      limit: 20,
      allowedFiles,
      db,
      indexWaitMs: 250,
    });
    if (res.stale && res.hits.length === 0) return null;
    const hits: WorkspaceSearchHit[] = [];
    for (const hit of res.hits) {
      const row = byId.get(hit.sessionId);
      if (!row) continue;
      hits.push({
        conversationId: row.conversationId,
        projectId: row.projectId,
        title: row.conversationId,
        field: 'body',
        snippet: hit.snippet,
      });
    }
    return hits;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore close error */
    }
  }
}

export function registerWorkspaceSearchHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_SEARCH_QUERY, async (event, request: unknown) => {
    const parsed = parseWorkspaceSearchQueryRequest(request);
    const registry = getSourceAuthorityRegistry();
    if (!parsed || !registry || !isMainRenderer(event.sender.id)) {
      return { hits: [] };
    }
    activeQueries.get(event.sender.id)?.abort();
    const controller = new AbortController();
    activeQueries.set(event.sender.id, controller);
    const projection = registry.rendererProjection();
    const projectName = new Map(
      projection.projects.map((project) => {
        const base =
          project.canonicalPath.split(/[\\/]/).filter(Boolean).at(-1) ?? project.projectId;
        return [project.projectId, base] as const;
      })
    );
    const sessionDir = path.join(app.getPath('userData'), 'agent', 'sessions');
    const ready: WorkspaceSearchReadyRow[] = projection.conversations.flatMap((conversation) => {
      if (conversation.lifecycle !== 'ready' || !conversation.sessionFile) return [];
      return [
        {
          conversationId: conversation.conversationId,
          projectId: conversation.projectId,
          projectName: projectName.get(conversation.projectId) ?? conversation.projectId,
          sessionFile: conversation.sessionFile,
        },
      ];
    });
    try {
      const excluded = parsed.excludeConversationIds
        ? new Set(parsed.excludeConversationIds)
        : undefined;
      const ftsHits = await tryFtsColdSearch(
        parsed.query,
        parsed.currentProjectId,
        parsed.scope,
        sessionDir,
        ready,
        excluded
      );
      if (controller.signal.aborted) return { hits: [] };
      if (ftsHits !== null) return { hits: ftsHits };
      const hits = await queryWorkspaceSearchIndex(
        parsed,
        {
          sessionDir,
          listReady: () => ready,
        },
        controller.signal
      );
      return { hits };
    } catch (error) {
      if (controller.signal.aborted) return { hits: [] };
      throw error;
    } finally {
      if (activeQueries.get(event.sender.id) === controller) {
        activeQueries.delete(event.sender.id);
      }
    }
  });
}
