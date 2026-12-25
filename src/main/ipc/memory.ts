import path from 'node:path';
import { app, ipcMain, shell } from '@platform';
import {
  isMemoryEditPatch,
  isMemoryListQuery,
  type MemoryDeletionImpact,
  type MemoryDetail,
  type MemoryJobsSnapshot,
  type MemoryListResult,
  type MemoryMutationResult,
  type MemorySpaceKind,
  type MemoryStats,
} from '@shared/memory/dto';
import type { MemoryGraphDto } from '@shared/memory/graphDto';
import type {
  MemoryV2DiffRecordWithProvenance,
  MemoryV2StatsWithTrust,
  MemoryV2UndoDiffResult,
} from '@shared/memory/trust';
import type {
  MemoryV2CleanupModelsResult,
  MemoryV2Doc,
  MemoryV2DreamResult,
  MemoryV2MigrationResult,
  MemoryV2MigrationStatus,
  MemoryV2RepairBrokenLinksResult,
  MemoryV2SearchHit,
  MemoryV2SpaceSummary,
} from '@shared/memory/v2';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { BotStore } from '../services/bots/botStore';
import { BotChatStore } from '../services/bots/chatStore';
import { getMemoryV2Service, setMemoryChangeListener } from '../services/memoryHost';
import { createMemorySpaceLabeler } from '../services/memoryV2/spaceLabel';
import { broadcastToRenderers, isMainRenderer } from '../services/renderers';
import { readSettingsState } from './settings';

const PROJECT_SPACE_PREFIX = 'proj:';

const EMPTY_LIST: MemoryListResult = { items: [], total: 0 };
const EMPTY_STATS: MemoryStats = {
  total: 0,
  bySpace: {},
  spaceLabels: {},
  crystals: 0,
  entities: 0,
  embedded: 0,
  databaseBytes: 0,
  neverHit: 0,
  addedLast7Days: 0,
  forgetting: { lastRunAt: null, lastRun: null, candidates: 0 },
};
const EMPTY_JOBS: MemoryJobsSnapshot = { distill: [], kg: [], reembed: null, kgFailed: 0 };
const EMPTY_GRAPH: MemoryGraphDto = { nodes: [], edges: [], totalEntities: 0 };
const EMPTY_V2_STATS: MemoryV2StatsWithTrust = {
  totalDocs: 0,
  totalSpaces: 0,
  diskBytes: 0,
  tombstoneCount: 0,
  diffCount: 0,
  lastDreamAt: null,
  pendingSessions: 0,
  hasV1Db: false,
  v1Migrated: false,
  lastDreamRun: null,
};
const EMPTY_MIGRATION_STATUS: MemoryV2MigrationStatus = {
  hasV1Db: false,
  v1ActiveCount: 0,
  v1SpaceCount: 0,
  migrated: false,
  migratedAt: null,
  backupPath: null,
  legacyModelCount: 0,
  legacyModelBytes: 0,
};

function isTrustedWindow(webContentsId: number): boolean {
  return isMainRenderer(webContentsId);
}

function invalidRequest(): MemoryMutationResult {
  return { ok: false, error: 'Invalid request.' };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asNonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function memoryChanged(): void {
  broadcastToRenderers(IPC_CHANNELS.MEMORY_CHANGED);
}

async function spaceKinder(): Promise<(spaceId: string) => MemorySpaceKind> {
  const { getSourceAuthorityRegistry } = await import('./agent');
  const secretary = new Set(
    (getSourceAuthorityRegistry()?.projection().projects ?? [])
      .filter((project) => project.kind === 'secretary')
      .map((project) => project.projectId)
  );
  return (spaceId) => {
    if (spaceId.startsWith('bot:')) return 'bot';
    if (spaceId.startsWith('chat:')) return 'chat';
    if (!spaceId.startsWith(PROJECT_SPACE_PREFIX)) return 'global';
    return secretary.has(spaceId.slice(PROJECT_SPACE_PREFIX.length)) ? 'secretary' : 'project';
  };
}

async function spaceLabeler(): Promise<(spaceId: string) => string> {
  const { getSourceAuthorityRegistry } = await import('./agent');
  const projects = getSourceAuthorityRegistry()?.projection().projects ?? [];
  let secretaryName: (projectId: string) => string | undefined = () => undefined;
  if (projects.some((project) => project.kind === 'secretary')) {
    const { secretaryIdOfProject, secretaryRegistry } = await import(
      '../services/secretary/secretaries'
    );
    const { SecretaryStore } = await import('../services/secretary/store');
    secretaryName = (projectId) => {
      const id = secretaryIdOfProject(projectId);
      if (!id) return undefined;
      return new SecretaryStore(secretaryRegistry().dir(id)).profile()?.name;
    };
  }
  const bots = new BotStore(path.join(app.getPath('userData'), 'bots'));
  const chats = new BotChatStore(path.join(app.getPath('userData'), 'bot-chats'));
  return createMemorySpaceLabeler({
    settingsProjects: readSettingsState().projects,
    registryProjects: projects,
    secretaryName,
    botName: (botId) => bots.get(botId)?.name,
    chatTitle: (chatId) => chats.get(chatId)?.title,
  });
}

export function registerMemoryHandlers(): void {
  setMemoryChangeListener(memoryChanged);

  // =========================================================================
  // Memory v2 原生 IPC（极简设置页 + 双栏 Markdown 记忆本 + Dream Diff + 迁移）
  // =========================================================================

  ipcMain.handle(IPC_CHANNELS.MEMORY_V2_SPACES, async (event): Promise<MemoryV2SpaceSummary[]> => {
    if (!isTrustedWindow(event.sender.id)) return [];
    const label = await spaceLabeler();
    return getMemoryV2Service().listSpaces(label);
  });

  ipcMain.handle(
    IPC_CHANNELS.MEMORY_V2_READ,
    async (event, raw: unknown): Promise<MemoryV2Doc | null> => {
      if (!isTrustedWindow(event.sender.id)) return null;
      const req = asRecord(raw);
      const spaceId = asNonEmptyString(req?.spaceId);
      const relPath = asNonEmptyString(req?.relPath);
      if (!spaceId || !relPath) return null;
      return getMemoryV2Service().readDoc(spaceId, relPath);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.MEMORY_V2_WRITE,
    async (event, raw: unknown): Promise<{ ok: boolean; doc?: MemoryV2Doc; error?: string }> => {
      if (!isTrustedWindow(event.sender.id)) return { ok: false, error: 'Unauthorized.' };
      const req = asRecord(raw);
      const spaceId = asNonEmptyString(req?.spaceId);
      const relPath = asNonEmptyString(req?.relPath);
      const body = typeof req?.body === 'string' ? req.body : '';
      if (!spaceId || !relPath || !body.trim()) {
        return { ok: false, error: 'spaceId, relPath, and body are required.' };
      }
      const title = asNonEmptyString(req?.title) ?? undefined;
      const abstract = asNonEmptyString(req?.abstract) ?? undefined;
      const keywords = Array.isArray(req?.keywords)
        ? req.keywords.map((k) => String(k).trim()).filter(Boolean)
        : undefined;
      return getMemoryV2Service().writeDocFromUi({
        spaceId,
        relPath,
        title,
        abstract,
        keywords,
        body,
      });
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.MEMORY_V2_DELETE,
    async (event, raw: unknown): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedWindow(event.sender.id)) return { ok: false, error: 'Unauthorized.' };
      const req = asRecord(raw);
      const spaceId = asNonEmptyString(req?.spaceId);
      const relPath = asNonEmptyString(req?.relPath);
      if (!spaceId || !relPath) return { ok: false, error: 'Invalid request.' };
      return getMemoryV2Service().deleteDocFromUi(spaceId, relPath);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.MEMORY_V2_SEARCH,
    async (event, raw: unknown): Promise<MemoryV2SearchHit[]> => {
      if (!isTrustedWindow(event.sender.id)) return [];
      const req = asRecord(raw);
      const query = asNonEmptyString(req?.query);
      if (!query) return [];
      const spaceIds = Array.isArray(req?.spaceIds)
        ? req.spaceIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : undefined;
      const limit =
        typeof req?.limit === 'number' && Number.isFinite(req.limit)
          ? Math.max(1, Math.min(50, Math.floor(req.limit)))
          : 20;
      return getMemoryV2Service().searchDocs(query, spaceIds, limit);
    }
  );

  ipcMain.handle(IPC_CHANNELS.MEMORY_V2_STATS, async (event): Promise<MemoryV2StatsWithTrust> => {
    if (!isTrustedWindow(event.sender.id)) return EMPTY_V2_STATS;
    const stats = getMemoryV2Service().getStats();
    const progress = stats.dreamProgress;
    if (!progress?.currentSpaceId) return stats;
    const label = await spaceLabeler();
    return {
      ...stats,
      dreamProgress: { ...progress, currentSpaceLabel: label(progress.currentSpaceId) },
    };
  });

  ipcMain.handle(
    IPC_CHANNELS.MEMORY_V2_DREAM_NOW,
    async (event, raw?: unknown): Promise<MemoryV2DreamResult> => {
      if (!isTrustedWindow(event.sender.id)) {
        return {
          ok: false,
          error: 'Unauthorized.',
          sessionsScanned: 0,
          stage1Extracted: 0,
          stage1Noop: 0,
          stage2Applied: 0,
          diffId: null,
          summary: 'Unauthorized.',
        };
      }
      const req = asRecord(raw);
      const mode =
        req?.mode === 'fast' || req?.mode === 'deep' || req?.mode === 'auto' ? req.mode : 'auto';
      const spaceId = asNonEmptyString(req?.spaceId);
      return getMemoryV2Service().runDreamNow({
        mode,
        ...(spaceId ? { spaceId } : {}),
      });
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.MEMORY_V2_DIFFS,
    async (event, raw: unknown): Promise<MemoryV2DiffRecordWithProvenance[]> => {
      if (!isTrustedWindow(event.sender.id)) return [];
      const req = asRecord(raw);
      const limit =
        typeof req?.limit === 'number' && Number.isFinite(req.limit)
          ? Math.max(1, Math.min(50, Math.floor(req.limit)))
          : 20;
      const sessionId = asNonEmptyString(req?.sessionId) ?? undefined;
      const diffIds = Array.isArray(req?.diffIds)
        ? req.diffIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : undefined;
      return getMemoryV2Service().listDiffs(limit, {
        ...(sessionId ? { sessionId } : {}),
        ...(diffIds && diffIds.length > 0 ? { diffIds } : {}),
      });
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.MEMORY_V2_UNDO_DIFF,
    async (event, raw: unknown): Promise<MemoryV2UndoDiffResult> => {
      if (!isTrustedWindow(event.sender.id)) {
        return { ok: false, error: 'Unauthorized.', restored: 0 };
      }
      const req = asRecord(raw);
      const diffId = asNonEmptyString(req?.diffId);
      if (!diffId) return { ok: false, error: 'diffId is required.', restored: 0 };
      const opIndex =
        typeof req?.opIndex === 'number' && Number.isInteger(req.opIndex) ? req.opIndex : undefined;
      const relPath = asNonEmptyString(req?.relPath) ?? undefined;
      // 给了单条目标却解析不出来时必须拒绝：丢掉它就变成撤回整批
      if (
        (req?.opIndex !== undefined && opIndex === undefined) ||
        (req?.relPath !== undefined && relPath === undefined)
      ) {
        return { ok: false, error: 'Invalid opIndex or relPath.', restored: 0 };
      }
      const force = req?.force === true;
      return getMemoryV2Service().undoDiff(diffId, {
        ...(opIndex !== undefined ? { opIndex } : {}),
        ...(relPath ? { relPath } : {}),
        ...(force ? { force: true } : {}),
      });
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.MEMORY_V2_REPAIR_BROKEN_LINKS,
    async (event, raw?: unknown): Promise<MemoryV2RepairBrokenLinksResult> => {
      if (!isTrustedWindow(event.sender.id)) {
        return { ok: false, error: 'Unauthorized.', repairedDocs: 0, removedLinks: 0, diffIds: [] };
      }
      const req = asRecord(raw);
      const spaceId = asNonEmptyString(req?.spaceId) ?? undefined;
      return getMemoryV2Service().repairBrokenLinks(spaceId);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.MEMORY_V2_MIGRATION_STATUS,
    async (event): Promise<MemoryV2MigrationStatus> => {
      if (!isTrustedWindow(event.sender.id)) return EMPTY_MIGRATION_STATUS;
      return getMemoryV2Service().getMigrationStatus();
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.MEMORY_V2_MIGRATE,
    async (event, raw: unknown): Promise<MemoryV2MigrationResult> => {
      if (!isTrustedWindow(event.sender.id)) {
        return {
          ok: false,
          error: 'Unauthorized.',
          sourceCount: 0,
          writtenDocs: 0,
          spacesMigrated: 0,
          usedLlm: false,
          backupCreated: false,
        };
      }
      const req = asRecord(raw);
      const useLlm = req?.useLlm !== false;
      return getMemoryV2Service().runMigration({ useLlm });
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.MEMORY_V2_CLEANUP_LEGACY_MODELS,
    async (event): Promise<MemoryV2CleanupModelsResult> => {
      if (!isTrustedWindow(event.sender.id)) {
        return { ok: false, removedCount: 0, freedBytes: 0, error: 'Unauthorized.' };
      }
      return getMemoryV2Service().cleanupLegacyModels();
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.MEMORY_V2_OPEN_FOLDER,
    async (event): Promise<{ ok: boolean; path?: string; error?: string }> => {
      if (!isTrustedWindow(event.sender.id)) return { ok: false, error: 'Unauthorized.' };
      const dir = getMemoryV2Service().ensureRootExists();
      const failure = await shell.openPath(dir);
      return failure ? { ok: false, path: dir, error: failure } : { ok: true, path: dir };
    }
  );

  // =========================================================================
  // 既有面板兼容通道（Bot MemorySpaceList + SecretaryMemoryPanel 无缝切入 v2）
  // =========================================================================

  ipcMain.handle(IPC_CHANNELS.MEMORY_LIST, async (event, request: unknown) => {
    if (!isTrustedWindow(event.sender.id) || !isMemoryListQuery(request)) return EMPTY_LIST;
    const label = await spaceLabeler();
    return getMemoryV2Service().listLegacy(request, label);
  });

  ipcMain.handle(
    IPC_CHANNELS.MEMORY_DETAIL,
    async (event, id: unknown): Promise<MemoryDetail | null> => {
      if (!isTrustedWindow(event.sender.id) || typeof id !== 'string' || !id) return null;
      const label = await spaceLabeler();
      return getMemoryV2Service().detailLegacy(id, label);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.MEMORY_UPDATE,
    async (event, id: unknown, patch: unknown): Promise<MemoryMutationResult> => {
      if (!isTrustedWindow(event.sender.id) || typeof id !== 'string' || !id) {
        return invalidRequest();
      }
      if (!isMemoryEditPatch(patch)) return invalidRequest();
      return getMemoryV2Service().updateLegacy(id, patch);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.MEMORY_DELETE_PREVIEW,
    async (event, ids: unknown): Promise<MemoryDeletionImpact | null> => {
      if (!isTrustedWindow(event.sender.id) || !Array.isArray(ids) || ids.length === 0) return null;
      const validIds = ids.filter((x): x is string => typeof x === 'string' && x.length > 0);
      if (validIds.length === 0) return null;
      return getMemoryV2Service().deletePreviewLegacy(validIds);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.MEMORY_DELETE,
    async (event, id: unknown): Promise<MemoryMutationResult> => {
      if (!isTrustedWindow(event.sender.id) || typeof id !== 'string' || !id)
        return invalidRequest();
      return getMemoryV2Service().deleteLegacy(id);
    }
  );

  ipcMain.handle(IPC_CHANNELS.MEMORY_STATS, async (event) => {
    if (!isTrustedWindow(event.sender.id)) return EMPTY_STATS;
    const label = await spaceLabeler();
    const kind = await spaceKinder();
    const stats = getMemoryV2Service().statsLegacy(label);
    return {
      ...stats,
      spaceKinds: Object.fromEntries(
        Object.keys(stats.bySpace).map((spaceId) => [spaceId, kind(spaceId)])
      ),
    };
  });

  // ---- 已废弃的 v1 通道：注册为空安全回退，避免未注册通道抛错 ----
  ipcMain.handle(IPC_CHANNELS.MEMORY_ARCHIVE, async () => invalidRequest());
  ipcMain.handle(IPC_CHANNELS.MEMORY_RESTORE, async () => invalidRequest());
  ipcMain.handle(IPC_CHANNELS.MEMORY_FORGETTING_RUN, async () => null);
  ipcMain.handle(IPC_CHANNELS.MEMORY_RECONCILE_RUN, async () => null);
  ipcMain.handle(IPC_CHANNELS.MEMORY_ARCHIVE_CANDIDATES, async () => ({ items: [], total: 0 }));
  ipcMain.handle(IPC_CHANNELS.MEMORY_ARCHIVE_CANDIDATES_CONFIRM, async () => ({
    archived: 0,
    skipped: 0,
  }));
  ipcMain.handle(IPC_CHANNELS.MEMORY_JOBS, async () => EMPTY_JOBS);
  ipcMain.handle(IPC_CHANNELS.MEMORY_JOBS_CLEAR, async () => 0);
  ipcMain.handle(IPC_CHANNELS.MEMORY_KG_RETRY_FAILED, async () => 0);
  ipcMain.handle(IPC_CHANNELS.MEMORY_EVOLVES_PENDING, async () => []);
  ipcMain.handle(IPC_CHANNELS.MEMORY_EVOLVES_REVIEW, async () => invalidRequest());
  ipcMain.handle(IPC_CHANNELS.MEMORY_PENDING_WRITES, async () => []);
  ipcMain.handle(IPC_CHANNELS.MEMORY_PENDING_WRITE_REVIEW, async () => invalidRequest());
  ipcMain.handle(IPC_CHANNELS.MEMORY_MODELS, async () => []);
  ipcMain.handle(IPC_CHANNELS.MEMORY_MODEL_DOWNLOAD, async () => false);
  ipcMain.handle(IPC_CHANNELS.MEMORY_MODEL_CANCEL, async () => false);
  ipcMain.handle(IPC_CHANNELS.MEMORY_MODEL_DELETE, async () => false);
  ipcMain.handle(IPC_CHANNELS.MEMORY_CHAT_MODELS, async () => []);
  ipcMain.handle(IPC_CHANNELS.MEMORY_CHAT_MODEL_DOWNLOAD, async () => false);
  ipcMain.handle(IPC_CHANNELS.MEMORY_CHAT_MODEL_CANCEL, async () => false);
  ipcMain.handle(IPC_CHANNELS.MEMORY_CHAT_MODEL_DELETE, async () => false);
  ipcMain.handle(IPC_CHANNELS.MEMORY_REEMBED, async () => false);
  ipcMain.handle(IPC_CHANNELS.MEMORY_GRAPH, async () => EMPTY_GRAPH);
  ipcMain.handle(IPC_CHANNELS.MEMORY_GRAPH_ENTITY, async () => []);
  ipcMain.handle(IPC_CHANNELS.MEMORY_TREE, async () => []);
  ipcMain.handle(IPC_CHANNELS.MEMORY_INSIGHT, async () => ({ ok: false, error: 'Removed in v2.' }));
  ipcMain.handle(IPC_CHANNELS.MEMORY_CRYSTALLIZE, async () => ({
    ok: false,
    error: 'Removed in v2.',
  }));
  ipcMain.handle(IPC_CHANNELS.MEMORY_DISTILLABLE_SESSIONS, async () => []);
  ipcMain.handle(IPC_CHANNELS.MEMORY_DISTILL_SESSION, async () => false);
}
