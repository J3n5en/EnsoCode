import path from 'node:path';
import { app, ipcMain } from '@platform';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { parseWorkspaceSearchQueryRequest } from '@shared/workspaceSearchQuery';
import { isMainRenderer } from '../services/renderers';
import { queryWorkspaceSearchIndex } from '../services/workspaceSearchIndex';
import { getSourceAuthorityRegistry } from './agent';

const activeQueries = new Map<number, AbortController>();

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
    try {
      const hits = await queryWorkspaceSearchIndex(
        parsed,
        {
          sessionDir,
          listReady: () =>
            projection.conversations.flatMap((conversation) => {
              if (conversation.lifecycle !== 'ready' || !conversation.sessionFile) return [];
              return [
                {
                  conversationId: conversation.conversationId,
                  projectId: conversation.projectId,
                  projectName: projectName.get(conversation.projectId) ?? conversation.projectId,
                  sessionFile: conversation.sessionFile,
                },
              ];
            }),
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
