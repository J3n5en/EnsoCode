import { copyFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { app, type IpcInvokeEvent, ipcMain, shell } from '@platform';
import {
  type ArtifactApprovalStatus,
  type ArtifactCommentThread,
  type ArtifactExportResult,
  type ArtifactOpenWindowResult,
  type ArtifactProceedResult,
  type ArtifactReadResult,
  type ArtifactReviewSubmitResult,
  type ArtifactSaveEditResult,
  type ArtifactSelection,
  type ArtifactSnapshot,
  type ArtifactVersionSummary,
  artifactDisplayTitle,
  formatArtifactProceedMessage,
  formatArtifactReviewMessage,
  isArtifactSessionIdSafe,
  normalizeArtifactRelPath,
  parseArtifactSelection,
} from '@shared/artifacts';
import { isExternalFileOpenBlocked } from '@shared/fileOpening';
import { IPC_CHANNELS } from '@shared/types/ipc';
import {
  createCommentThread,
  deleteArtifact,
  deleteCommentThread,
  listArtifactSnapshots,
  listArtifactVersions,
  listCommentThreads,
  readArtifact,
  replyCommentThread,
  restoreArtifactVersion,
  setCommentThreadResolved,
  updateArtifactReviewState,
  writeArtifact,
} from '../../agent/artifacts/store';
import { ArtifactWatchManager } from '../services/artifacts/watchManager';
import { isMainRenderer } from '../services/renderers';

export interface ArtifactDesktopBridge {
  pickSavePath(event: IpcInvokeEvent, defaultFileName: string): Promise<string | null>;
  openStandaloneWindow?(
    event: IpcInvokeEvent,
    params: { conversationId: string; relPath: string; title: string }
  ): Promise<ArtifactOpenWindowResult>;
}

let desktopBridge: ArtifactDesktopBridge | null = null;
let watchManager: ArtifactWatchManager | null = null;

export function setArtifactDesktopBridge(bridge: ArtifactDesktopBridge | null): void {
  desktopBridge = bridge;
}

export function releaseArtifactWatch(conversationId: string): void {
  watchManager?.release(conversationId);
}

function agentDataDir(): string {
  return path.join(app.getPath('userData'), 'agent');
}

function getWatchManager(): ArtifactWatchManager {
  if (!watchManager) {
    watchManager = new ArtifactWatchManager(agentDataDir);
    app.once('before-quit', () => {
      watchManager?.dispose();
      watchManager = null;
    });
  }
  return watchManager;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function convIdOf(req: Record<string, unknown> | null): string | null {
  const id = req?.conversationId;
  return typeof id === 'string' && isArtifactSessionIdSafe(id) ? id : null;
}

function relPathOf(req: Record<string, unknown> | null): string | null {
  const raw = req?.relPath;
  return typeof raw === 'string' ? normalizeArtifactRelPath(raw) : null;
}

function extractDataUrlImages(
  threads: readonly ArtifactCommentThread[]
): Array<{ data: string; mimeType: string }> {
  const out: Array<{ data: string; mimeType: string }> = [];
  for (const thread of threads) {
    if (thread.selection.kind !== 'image' || !thread.selection.croppedDataUrl) continue;
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(
      thread.selection.croppedDataUrl
    );
    if (match) out.push({ mimeType: match[1], data: match[2] });
  }
  return out;
}

export function registerArtifactHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.ARTIFACTS_LIST, (event, raw: unknown): ArtifactSnapshot[] => {
    if (!isMainRenderer(event.sender.id)) return [];
    const id = convIdOf(asRecord(raw));
    return id ? listArtifactSnapshots(agentDataDir(), id) : [];
  });

  ipcMain.handle(IPC_CHANNELS.ARTIFACTS_READ, (event, raw: unknown): ArtifactReadResult => {
    if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'not authorized' };
    const req = asRecord(raw);
    const id = convIdOf(req);
    const relPath = relPathOf(req);
    if (!id || !relPath) return { ok: false, error: 'Invalid artifact request' };
    const version =
      typeof req?.version === 'number' && Number.isInteger(req.version) && req.version >= 1
        ? req.version
        : undefined;
    return readArtifact(agentDataDir(), id, relPath, version);
  });

  ipcMain.handle(IPC_CHANNELS.ARTIFACTS_WATCH, (event, raw: unknown): boolean => {
    if (!isMainRenderer(event.sender.id)) return false;
    const id = convIdOf(asRecord(raw));
    if (!id) return false;
    getWatchManager().watch(id);
    return true;
  });

  ipcMain.handle(IPC_CHANNELS.ARTIFACTS_UNWATCH, (event, raw: unknown): boolean => {
    if (!isMainRenderer(event.sender.id)) return false;
    const id = convIdOf(asRecord(raw));
    if (!id) return false;
    getWatchManager().unwatch(id);
    return true;
  });

  ipcMain.handle(
    IPC_CHANNELS.ARTIFACTS_SAVE_EDIT,
    (event, raw: unknown): ArtifactSaveEditResult => {
      if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'not authorized' };
      const req = asRecord(raw);
      const id = convIdOf(req);
      const relPath = relPathOf(req);
      const content = req?.content;
      if (!id || !relPath || typeof content !== 'string') {
        return { ok: false, error: 'Invalid save request' };
      }
      const note = typeof req?.note === 'string' ? req.note.slice(0, 120) : undefined;
      try {
        const snapshot = writeArtifact({
          agentDataDir: agentDataDir(),
          conversationId: id,
          relPath,
          content,
          source: 'user',
          versionNote: note ?? 'Edited in viewer',
        });
        getWatchManager().notifyChanged(id);
        return { ok: true, snapshot };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'Failed to save artifact',
        };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ARTIFACTS_VERSIONS,
    (event, raw: unknown): ArtifactVersionSummary[] => {
      if (!isMainRenderer(event.sender.id)) return [];
      const req = asRecord(raw);
      const id = convIdOf(req);
      const relPath = relPathOf(req);
      return id && relPath ? listArtifactVersions(agentDataDir(), id, relPath) : [];
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ARTIFACTS_RESTORE_VERSION,
    (event, raw: unknown): ArtifactSaveEditResult => {
      if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'not authorized' };
      const req = asRecord(raw);
      const id = convIdOf(req);
      const relPath = relPathOf(req);
      const version = req?.version;
      if (!id || !relPath || typeof version !== 'number' || !Number.isInteger(version)) {
        return { ok: false, error: 'Invalid restore request' };
      }
      const snapshot = restoreArtifactVersion(agentDataDir(), id, relPath, version);
      if (!snapshot) return { ok: false, error: `Version v${version} not found` };
      getWatchManager().notifyChanged(id);
      return { ok: true, snapshot };
    }
  );

  ipcMain.handle(IPC_CHANNELS.ARTIFACTS_DELETE, (event, raw: unknown): boolean => {
    if (!isMainRenderer(event.sender.id)) return false;
    const req = asRecord(raw);
    const id = convIdOf(req);
    const relPath = relPathOf(req);
    if (!id || !relPath) return false;
    const removed = deleteArtifact(agentDataDir(), id, relPath);
    if (removed) getWatchManager().notifyChanged(id);
    return removed;
  });

  ipcMain.handle(
    IPC_CHANNELS.ARTIFACTS_EXPORT,
    async (event, raw: unknown): Promise<ArtifactExportResult> => {
      if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'not authorized' };
      const req = asRecord(raw);
      const id = convIdOf(req);
      const relPath = relPathOf(req);
      if (!id || !relPath) return { ok: false, error: 'Invalid export request' };
      const snapshot = listArtifactSnapshots(agentDataDir(), id).find(
        (item) => item.relPath === relPath
      );
      if (!snapshot) return { ok: false, error: 'Artifact not found' };
      try {
        const dest = desktopBridge
          ? await desktopBridge.pickSavePath(event, snapshot.name)
          : path.join(app.getPath('downloads'), snapshot.name);
        if (!dest) return { ok: true, canceled: true };
        copyFileSync(snapshot.absolutePath, dest);
        return { ok: true, savedPath: dest };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'Failed to export artifact',
        };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ARTIFACTS_OPEN_WINDOW,
    async (event, raw: unknown): Promise<ArtifactOpenWindowResult> => {
      if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'not authorized' };
      const req = asRecord(raw);
      const id = convIdOf(req);
      const relPath = relPathOf(req);
      if (!id || !relPath) return { ok: false, error: 'Invalid open request' };
      const snapshot = listArtifactSnapshots(agentDataDir(), id).find(
        (item) => item.relPath === relPath
      );
      if (!snapshot) return { ok: false, error: 'Artifact not found' };
      if (snapshot.kind === 'url' && snapshot.urlPayload?.url) {
        await shell.openExternal(snapshot.urlPayload.url);
        return { ok: true };
      }
      if (desktopBridge?.openStandaloneWindow) {
        return desktopBridge.openStandaloneWindow(event, {
          conversationId: id,
          relPath,
          title: artifactDisplayTitle(snapshot),
        });
      }
      try {
        const st = statSync(snapshot.absolutePath);
        if ((st.mode & 0o111) !== 0 || isExternalFileOpenBlocked(snapshot.relPath)) {
          shell.showItemInFolder(snapshot.absolutePath);
          return { ok: true };
        }
      } catch {
        return { ok: false, error: 'Artifact file unreadable' };
      }
      const failure = await shell.openPath(snapshot.absolutePath);
      return failure ? { ok: false, error: failure } : { ok: true };
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ARTIFACTS_COMMENTS_LIST,
    (event, raw: unknown): ArtifactCommentThread[] => {
      if (!isMainRenderer(event.sender.id)) return [];
      const req = asRecord(raw);
      const id = convIdOf(req);
      if (!id) return [];
      const relPath =
        typeof req?.relPath === 'string'
          ? (normalizeArtifactRelPath(req.relPath) ?? undefined)
          : undefined;
      return listCommentThreads(agentDataDir(), id, relPath, req?.includeResolved !== false);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ARTIFACTS_COMMENTS_CREATE,
    (event, raw: unknown): ArtifactCommentThread | null => {
      if (!isMainRenderer(event.sender.id)) return null;
      const req = asRecord(raw);
      const id = convIdOf(req);
      const relPath = relPathOf(req);
      const body = req?.body;
      const selection = parseArtifactSelection(req?.selection);
      if (!id || !relPath || typeof body !== 'string' || !selection) return null;
      const created = createCommentThread({
        agentDataDir: agentDataDir(),
        conversationId: id,
        relPath,
        body,
        selection: selection as ArtifactSelection,
      });
      if (created) getWatchManager().notifyChanged(id);
      return created;
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ARTIFACTS_COMMENTS_REPLY,
    (event, raw: unknown): ArtifactCommentThread | null => {
      if (!isMainRenderer(event.sender.id)) return null;
      const req = asRecord(raw);
      const id = convIdOf(req);
      const relPath = relPathOf(req);
      const threadId = req?.threadId;
      const body = req?.body;
      if (!id || !relPath || typeof threadId !== 'string' || typeof body !== 'string') return null;
      const updated = replyCommentThread({
        agentDataDir: agentDataDir(),
        conversationId: id,
        relPath,
        threadId,
        author: 'user',
        body,
      });
      if (updated) getWatchManager().notifyChanged(id);
      return updated;
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ARTIFACTS_COMMENTS_RESOLVE,
    (event, raw: unknown): ArtifactCommentThread | null => {
      if (!isMainRenderer(event.sender.id)) return null;
      const req = asRecord(raw);
      const id = convIdOf(req);
      const relPath = relPathOf(req);
      const threadId = req?.threadId;
      const resolved = req?.resolved;
      if (!id || !relPath || typeof threadId !== 'string' || typeof resolved !== 'boolean') {
        return null;
      }
      const updated = setCommentThreadResolved({
        agentDataDir: agentDataDir(),
        conversationId: id,
        relPath,
        threadId,
        resolved,
      });
      if (updated) getWatchManager().notifyChanged(id);
      return updated;
    }
  );

  ipcMain.handle(IPC_CHANNELS.ARTIFACTS_COMMENTS_DELETE, (event, raw: unknown): boolean => {
    if (!isMainRenderer(event.sender.id)) return false;
    const req = asRecord(raw);
    const id = convIdOf(req);
    const relPath = relPathOf(req);
    const threadId = req?.threadId;
    if (!id || !relPath || typeof threadId !== 'string') return false;
    const ok = deleteCommentThread(agentDataDir(), id, relPath, threadId);
    if (ok) getWatchManager().notifyChanged(id);
    return ok;
  });

  ipcMain.handle(
    IPC_CHANNELS.ARTIFACTS_REVIEW_SUBMIT,
    (event, raw: unknown): ArtifactReviewSubmitResult => {
      if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'not authorized' };
      const req = asRecord(raw);
      const id = convIdOf(req);
      const relPath = relPathOf(req);
      if (!id || !relPath) return { ok: false, error: 'Invalid review request' };
      const rawApproval = req?.approvalStatus;
      const approvalStatus: ArtifactApprovalStatus =
        rawApproval === 'approved' || rawApproval === 'changes_requested'
          ? rawApproval
          : 'changes_requested';
      const note = typeof req?.note === 'string' ? req.note.trim() : undefined;
      const { snapshot, submittedThreads } = updateArtifactReviewState({
        agentDataDir: agentDataDir(),
        conversationId: id,
        relPath,
        approvalStatus,
        submitDraftThreads: true,
      });
      if (!snapshot) return { ok: false, error: 'Artifact not found' };
      if (submittedThreads.length === 0 && !note && approvalStatus !== 'approved') {
        return { ok: false, error: 'No draft comments or note to submit' };
      }
      const prompt = formatArtifactReviewMessage({
        relPath,
        title: artifactDisplayTitle(snapshot),
        approvalStatus,
        threads: submittedThreads,
        note,
      });
      const images = extractDataUrlImages(submittedThreads);
      getWatchManager().notifyChanged(id);
      return {
        ok: true,
        prompt,
        images,
        snapshots: listArtifactSnapshots(agentDataDir(), id),
        threads: listCommentThreads(agentDataDir(), id, relPath),
      };
    }
  );

  ipcMain.handle(IPC_CHANNELS.ARTIFACTS_PROCEED, (event, raw: unknown): ArtifactProceedResult => {
    if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'not authorized' };
    const req = asRecord(raw);
    const id = convIdOf(req);
    const relPath = relPathOf(req);
    if (!id || !relPath) return { ok: false, error: 'Invalid proceed request' };
    const note = typeof req?.note === 'string' ? req.note.trim() : undefined;
    const { snapshot, submittedThreads } = updateArtifactReviewState({
      agentDataDir: agentDataDir(),
      conversationId: id,
      relPath,
      approvalStatus: 'approved',
      submitDraftThreads: true,
    });
    if (!snapshot) return { ok: false, error: 'Artifact not found' };
    const prompt =
      submittedThreads.length > 0
        ? formatArtifactReviewMessage({
            relPath,
            title: artifactDisplayTitle(snapshot),
            approvalStatus: 'approved',
            threads: submittedThreads,
            note: note || 'Approved artifact — please proceed while addressing these notes.',
          })
        : formatArtifactProceedMessage({
            relPath,
            title: artifactDisplayTitle(snapshot),
            note,
          });
    getWatchManager().notifyChanged(id);
    return {
      ok: true,
      prompt,
      snapshots: listArtifactSnapshots(agentDataDir(), id),
    };
  });
}
