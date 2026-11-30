import fs from 'node:fs';
import path from 'node:path';
import type {
  MemoryDetail,
  MemoryEditPatch,
  MemoryListItem,
  MemoryListQuery,
  MemoryListResult,
  MemoryMutationResult,
  MemoryStats,
} from '@shared/memory/dto';
import type { MemoryRecallHit } from '@shared/memory/recall';
import {
  type MemoryV2CleanupModelsResult,
  type MemoryV2DiffRecord,
  type MemoryV2Doc,
  type MemoryV2DreamProgress,
  type MemoryV2DreamResult,
  type MemoryV2MigrationProgress,
  type MemoryV2MigrationResult,
  type MemoryV2MigrationStatus,
  type MemoryV2SearchHit,
  type MemoryV2SpaceSummary,
  type MemoryV2Stats,
  normalizeMemoryRelPath,
  type SessionSearchHit,
  slugifyTopic,
} from '@shared/memory/v2';
import type { MemoryOp } from '@shared/types/agent';
import type { Complete, DistillPayload, TranscriptMessage } from '../memory/distill';
import {
  defaultCaptureSpace,
  distillSpaceId,
  type MemorySpaceContext,
  resolveSpaceIds,
} from '../memory/space';
import { GLOBAL_SPACE, projectSpaceId } from '../memory/types';
import { runAgenticDreamCycle } from './agenticDream';
import { markSessionPendingDream, runDreamCycle } from './dream';
import { cleanupLegacyV1Models, getV1MigrationStatus, migrateV1ToV2 } from './migrateV1';
import { searchSessionTranscripts } from './sessionSearch';
import { MemoryV2Store, splitDocId } from './store';

/**
 * Memory v2 主进程单实例服务（完全运行于 Main 进程，无需独立 utilityProcess）。
 * - 开库 ~3ms、热前缀 ~1ms、FTS5 检索 ~1-4ms；
 * - 同时服务：Agent 4 工具、会话启动 Frozen Snapshot、秘书派发召回、两阶段 Dreaming、v1 迁移、
 *   以及新版双栏记忆本 + 既有 Bot/秘书面板。
 */

const AUTO_DREAM_THRESHOLD = 3;
const AUTO_DREAM_INTERVAL_MS = 12 * 3_600_000;
/** 深度 Agentic Dream 独立长周期：默认满 10 个待整理会话或距上次深度整理满 24 小时才自动触发 */
export const AUTO_DEEP_DREAM_THRESHOLD = 10;
export const AUTO_DEEP_DREAM_INTERVAL_MS = 24 * 3_600_000;
/** `memory_read` 工具单次返回正文的安全上限（防止 2 万字历史汇总文件直接撑爆会话上下文） */
export const MEMORY_READ_MAX_CHARS = 6_000;
/** 单次 `memory_search` / 秘书派发召回自动记录命中的 Top-N 篇数 */
const SEARCH_USAGE_RECORD_TOP_K = 3;

export interface BoundedMemoryReadContent {
  content: string;
  truncated: boolean;
  totalChars: number;
  headings?: string[];
}

/** 提取正文中的二级/三级 Markdown 标题，便于超长文档截断时给出章节大纲 */
export function extractMarkdownHeadings(body: string, limit = 18): string[] {
  const headings: string[] = [];
  for (const line of body.split('\n')) {
    const m = line.match(/^(#{2,3})\s+(.+?)\s*$/);
    if (!m) continue;
    const text = m[2].trim();
    if (!text) continue;
    headings.push(text);
    if (headings.length >= limit) break;
  }
  return headings;
}

/**
 * 对 Agent `memory_read` 返回的正文做有界截断保护：
 * - 普通文档（<= maxChars）原样直出，零额外开销；
 * - 超长历史汇总（如 20k+ 字的 v1-decisions.md）按换行边界安全截断，并附带章节大纲与检索提示。
 */
export function formatBoundedMemoryReadContent(
  body: string,
  maxChars = MEMORY_READ_MAX_CHARS
): BoundedMemoryReadContent {
  const totalChars = body.length;
  if (totalChars <= maxChars) {
    return { content: body, truncated: false, totalChars };
  }

  const headings = extractMarkdownHeadings(body);
  const outlineBlock =
    headings.length > 0
      ? `\n\n[Section outline (${headings.length}${headings.length >= 18 ? '+' : ''}): ${headings.join(' | ')}]`
      : '';
  const notice =
    `\n\n...[truncated: showing first section of ${totalChars} chars to protect context window. ` +
    `Use memory_search with specific keywords to fetch targeted sections.]` +
    outlineBlock;

  const sliceBudget = Math.max(200, maxChars - notice.length);
  let cut = sliceBudget;
  const lastNewline = body.lastIndexOf('\n', sliceBudget);
  if (lastNewline >= Math.floor(sliceBudget * 0.7)) {
    cut = lastNewline;
  }

  return {
    content: `${body.slice(0, cut).trimEnd()}${notice}`,
    truncated: true,
    totalChars,
    ...(headings.length > 0 ? { headings } : {}),
  };
}

export interface MemoryV2ServiceDeps {
  memoryRoot: () => string;
  legacyGpuBackendsDir?: () => string;
  sessionsDir: () => string;
  llmResolver: () => Promise<Complete | null>;
  transcriptReader: (sessionFile: string) => Promise<TranscriptMessage[]>;
  onChanged: () => void;
  isAutoDreamEnabled: () => boolean;
  isDeepDreamEnabled?: () => boolean;
  projectRootResolver?: (spaceId: string) => string | null;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asNonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function resolveScope(scope: MemorySpaceContext | string | null): MemorySpaceContext {
  if (!scope) return {};
  if (typeof scope === 'string') {
    if (scope === GLOBAL_SPACE) return {};
    if (scope.startsWith('proj:')) return { projectId: scope.slice('proj:'.length) };
    if (scope.startsWith('bot:')) return { botId: scope.slice('bot:'.length) };
    if (scope.startsWith('chat:')) return { chatId: scope.slice('chat:'.length) };
    return { projectId: scope };
  }
  return scope;
}

function resolveTargetSpace(
  rawSpace: unknown,
  rawProjectId: unknown,
  ctx: MemorySpaceContext,
  forWrite: boolean
): string[] {
  // 秘书跨项目访问：显式 projectId
  if (typeof rawProjectId === 'string' && rawProjectId.trim() && ctx.secretary) {
    const pid = rawProjectId.trim();
    if (ctx.secretary.projectIds.includes(pid) || ctx.projectId === pid) {
      return [projectSpaceId(pid)];
    }
  }
  const spaceArg = asNonEmptyString(rawSpace);
  if (forWrite) {
    const target = (spaceArg ?? defaultCaptureSpace(ctx)) as 'global' | 'project' | 'bot' | 'chat';
    const ids = resolveSpaceIds(target, ctx);
    return ids.length > 0 ? [ids[0]] : [GLOBAL_SPACE];
  }
  const searchSpace = (spaceArg ?? 'all') as 'all' | 'global' | 'project' | 'bot' | 'chat';
  const ids = resolveSpaceIds(searchSpace, ctx);
  return ids.length > 0 ? ids : [GLOBAL_SPACE];
}

function docToLegacyListItem(doc: MemoryV2Doc, spaceLabel: string): MemoryListItem {
  const unitType =
    doc.category === 'preferences' || doc.category === 'profile'
      ? 'preference'
      : doc.category === 'decisions'
        ? 'decision'
        : doc.category === 'experiences'
          ? 'learning'
          : 'context';
  return {
    id: doc.id,
    title: doc.title,
    contentSummary: doc.abstract,
    unitType,
    spaceId: doc.spaceId,
    spaceLabel,
    importance: doc.source === 'user_stated' ? 0.9 : 0.7,
    isCrystal: false,
    isLatest: true,
    lifecycleState: 'active',
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    appearances: doc.usageCount,
    hitCount: doc.usageCount,
    lastHitAt: doc.lastUsedAt,
    archiveCandidateAt: null,
  };
}

function docToLegacyDetail(doc: MemoryV2Doc, spaceLabel: string): MemoryDetail {
  return {
    ...docToLegacyListItem(doc, spaceLabel),
    content: doc.body,
    eventStart: null,
    eventEnd: null,
    temporalPrecision: null,
    embeddingModel: null,
    evolves: [],
    entityNames: doc.keywords,
    crystalSources: [],
  };
}

export class MemoryV2Service {
  private store: MemoryV2Store | null = null;
  private dreamRunning: Promise<MemoryV2DreamResult> | null = null;
  private dreamProgress: MemoryV2DreamProgress | null = null;
  private migrationRunning: Promise<MemoryV2MigrationResult> | null = null;
  private migrationProgress: MemoryV2MigrationProgress | null = null;

  constructor(private readonly deps: MemoryV2ServiceDeps) {}

  get v2RootDir(): string {
    return path.join(this.deps.memoryRoot(), 'v2');
  }

  getStore(): MemoryV2Store {
    if (!this.store) {
      this.store = new MemoryV2Store(this.v2RootDir);
    }
    return this.store;
  }

  close(): void {
    if (this.store) {
      this.store.close();
      this.store = null;
    }
  }

  private notify(): void {
    try {
      this.deps.onChanged();
    } catch {}
  }

  // ---------------------------------------------------------------------------
  // 1. Frozen Snapshot（会话启动热前缀注入，< 2ms）
  // ---------------------------------------------------------------------------

  getHotSnapshot(ctx: MemorySpaceContext, labeler: (spaceId: string) => string = (s) => s): string {
    const store = this.getStore();
    const spaceIds = resolveSpaceIds('all', ctx);
    // 优先级：global -> 当前项目 -> bot / chat（保持稳定顺序命中 Prompt Cache）
    const ordered = [
      ...spaceIds.filter((s) => s === GLOBAL_SPACE),
      ...spaceIds.filter((s) => s !== GLOBAL_SPACE),
    ];
    if (ordered.length === 0) return '';
    return store.getHotSnapshot(ordered.map((spaceId) => ({ spaceId, label: labeler(spaceId) })))
      .text;
  }

  // ---------------------------------------------------------------------------
  // 2. Agent 工具统一入口（read / search / write / session_search + 兼容旧 op）
  // ---------------------------------------------------------------------------

  async invokeTool(
    op: MemoryOp,
    rawParams: unknown,
    scope: MemorySpaceContext | string | null
  ): Promise<unknown> {
    const ctx = resolveScope(scope);
    const params = asRecord(rawParams);
    const store = this.getStore();

    if (op === 'read') {
      const rawPath = asNonEmptyString(params.path);
      if (!rawPath) throw new Error('path is required');
      const maxChars =
        typeof params.maxChars === 'number' && Number.isFinite(params.maxChars)
          ? Math.max(500, Math.min(20_000, Math.floor(params.maxChars)))
          : MEMORY_READ_MAX_CHARS;
      const spaceIds = resolveTargetSpace(params.spaceId, params.projectId, ctx, false);
      for (const sp of spaceIds) {
        const doc = store.readDoc(sp, rawPath, { recordUsage: true });
        if (doc) {
          const bounded = formatBoundedMemoryReadContent(doc.body, maxChars);
          return {
            found: true,
            id: doc.id,
            spaceId: doc.spaceId,
            path: doc.relPath,
            title: doc.title,
            abstract: doc.abstract,
            keywords: doc.keywords,
            ...(doc.links && doc.links.length > 0 ? { links: doc.links } : {}),
            source: doc.source,
            updatedAt: doc.updatedAt,
            content: bounded.content,
            ...(bounded.truncated
              ? {
                  truncated: true,
                  totalChars: bounded.totalChars,
                  ...(bounded.headings ? { headings: bounded.headings } : {}),
                }
              : {}),
          };
        }
      }
      return { found: false, path: rawPath };
    }

    if (op === 'search') {
      const query = asNonEmptyString(params.query);
      if (!query) throw new Error('query is required');
      const spaceIds = resolveTargetSpace(params.spaceId, params.projectId, ctx, false);
      const limit =
        typeof params.limit === 'number' && Number.isFinite(params.limit)
          ? Math.max(1, Math.min(20, Math.floor(params.limit)))
          : 8;
      const hits = store.search({ query, spaceIds, limit });
      if (hits.length > 0) {
        store.recordUsage(hits.slice(0, SEARCH_USAGE_RECORD_TOP_K).map((h) => h.id));
      }
      return {
        hits: hits.map((h) => ({
          id: h.id,
          spaceId: h.spaceId,
          path: h.relPath,
          category: h.category,
          title: h.title,
          abstract: h.abstract,
          content: h.body,
          keywords: h.keywords,
          updatedAt: h.updatedAt,
          score: Number(h.score.toFixed(3)),
        })),
        total: hits.length,
      };
    }

    if (op === 'write' || op === 'capture') {
      const action = params.action === 'delete' ? 'delete' : 'upsert';
      const spaceId = resolveTargetSpace(params.spaceId, params.projectId, ctx, true)[0];
      const rawPath = asNonEmptyString(params.path);
      const title = asNonEmptyString(params.title);
      const content = asNonEmptyString(params.content);

      if (action === 'delete') {
        const targetPath =
          rawPath ??
          (asNonEmptyString(params.id) ? splitDocId(String(params.id))?.relPath : undefined);
        if (!targetPath) throw new Error('path is required for delete');
        const del = store.deleteDoc(spaceId, targetPath, 'agent_forget');
        if (del.deleted) this.notify();
        return {
          status: del.deleted ? 'deleted' : 'not_found',
          spaceId,
          path: targetPath,
          snapshotInvalidated: del.deleted,
        };
      }

      if (!content) throw new Error('content is required');
      const relPath =
        rawPath ??
        (() => {
          const unit = asNonEmptyString(params.unitType);
          const dir =
            unit === 'preference'
              ? 'preferences'
              : unit === 'decision'
                ? 'decisions'
                : 'experiences';
          return `${dir}/${slugifyTopic(title ?? content.slice(0, 36), 'note')}.md`;
        })();

      const keywords = Array.isArray(params.keywords)
        ? params.keywords.map((k) => String(k).trim()).filter(Boolean)
        : undefined;

      const res = store.writeDoc({
        spaceId,
        relPath,
        title,
        abstract: asNonEmptyString(params.abstract),
        keywords,
        body: content,
        source: 'user_stated',
        allowResurrect: true,
      });

      if (res.status !== 'written') {
        return { status: res.status, error: res.reason };
      }
      this.notify();
      return {
        status: res.beforeMarkdown === null ? 'created' : 'updated',
        id: res.doc.id,
        spaceId: res.doc.spaceId,
        path: res.doc.relPath,
        title: res.doc.title,
      };
    }

    if (op === 'delete') {
      const id = asNonEmptyString(params.id);
      const rawPath = asNonEmptyString(params.path);
      if (id) {
        const del = store.deleteDocById(id, 'agent_delete');
        if (del.deleted) this.notify();
        return { status: del.deleted ? 'deleted' : 'not_found', id };
      }
      if (rawPath) {
        const spaceId = resolveTargetSpace(params.spaceId, params.projectId, ctx, true)[0];
        const del = store.deleteDoc(spaceId, rawPath, 'agent_delete');
        if (del.deleted) this.notify();
        return { status: del.deleted ? 'deleted' : 'not_found', path: rawPath };
      }
      throw new Error('id or path is required');
    }

    if (op === 'session_search') {
      const query = asNonEmptyString(params.query);
      if (!query) throw new Error('query is required');
      const limit =
        typeof params.limit === 'number' && Number.isFinite(params.limit)
          ? Math.max(1, Math.min(15, Math.floor(params.limit)))
          : 6;
      const hits: SessionSearchHit[] = searchSessionTranscripts({
        sessionsDir: this.deps.sessionsDir(),
        query,
        limit,
      });
      return { hits, total: hits.length };
    }

    if (op === 'crystallize') {
      return {
        status: 'deprecated',
        message:
          'Memory v2 consolidates topics automatically via Dreaming; use memory_write to update a topic file directly.',
      };
    }

    throw new Error(`Unsupported memory op: ${String(op)}`);
  }

  // ---------------------------------------------------------------------------
  // 3. 秘书派发召回（替代旧版向量余弦门控，毫秒直返）
  // ---------------------------------------------------------------------------

  recallForDispatch(opts: { query: string; spaceIds: string[]; limit: number }): MemoryRecallHit[] {
    const store = this.getStore();
    const hits = store.search({
      query: opts.query,
      spaceIds: opts.spaceIds,
      limit: opts.limit,
    });
    if (hits.length === 0) return [];
    store.recordUsage(hits.slice(0, SEARCH_USAGE_RECORD_TOP_K).map((h) => h.id));
    const maxScore = Math.max(...hits.map((h) => h.score), 1);
    return hits.map((h) => ({
      id: h.id,
      title: h.title,
      content: h.body,
      spaceId: h.spaceId,
      // 归一化到 [0.55, 0.99]，确保通过 dispatchRecall.ts 的 >=0.4 门槛（已经过 v2 FTS5 覆盖度门控）
      relevance: Number((0.55 + 0.44 * Math.min(1, h.score / maxScore)).toFixed(3)),
    }));
  }

  // ---------------------------------------------------------------------------
  // 4. Dreaming 调度与手动触发
  // ---------------------------------------------------------------------------

  async scheduleSessionDream(payload: DistillPayload): Promise<string | undefined> {
    const store = this.getStore();
    const spaceId = distillSpaceId({
      projectId: payload.projectId,
      botId: payload.botId,
      chatId: payload.chatId,
    });
    markSessionPendingDream(store, {
      sessionId: payload.sessionId,
      spaceId,
      sessionFile: payload.sessionFile,
      lastEntryId: payload.toEntryId,
    });

    if (!this.deps.isAutoDreamEnabled()) return payload.toEntryId;

    const pendingRow = store.db
      .prepare(
        "SELECT count(*) AS c, min(updated_at) AS oldest FROM session_cursors WHERE stage1_status = 'pending'"
      )
      .get() as { c: number; oldest: string | null };
    const lastDreamAt = store.getMeta('last_dream_at');
    const lastDeepDreamAt = store.getMeta('last_deep_dream_at');
    const nowMs = Date.now();
    const oldestMs = pendingRow.oldest ? Date.parse(pendingRow.oldest) : Number.NaN;
    const refTimeMs = lastDreamAt ? Date.parse(lastDreamAt) : oldestMs;
    const dueByTime =
      pendingRow.c >= 1 &&
      Number.isFinite(refTimeMs) &&
      nowMs - refTimeMs >= AUTO_DREAM_INTERVAL_MS;

    // 深度整理采用独立长周期（≥10 待整理会话或距上次深度整理 ≥24h），日常 3 会话仍走低成本快速整理
    const deepRefMs = lastDeepDreamAt ? Date.parse(lastDeepDreamAt) : oldestMs;
    const deepDueByTime =
      pendingRow.c >= 1 &&
      Number.isFinite(deepRefMs) &&
      nowMs - deepRefMs >= AUTO_DEEP_DREAM_INTERVAL_MS;
    const deepDue =
      this.deps.isDeepDreamEnabled?.() === true &&
      (pendingRow.c >= AUTO_DEEP_DREAM_THRESHOLD || deepDueByTime);
    const fastDue = pendingRow.c >= AUTO_DREAM_THRESHOLD || dueByTime;

    if ((deepDue || fastDue) && !this.dreamRunning) {
      const targetMode = deepDue ? 'deep' : 'fast';
      void this.runDreamNow({ mode: targetMode }).catch((err) => {
        console.warn('[memory-v2] auto dream failed:', err);
      });
    }
    return payload.toEntryId;
  }

  async runDreamNow(
    opts: { mode?: 'auto' | 'fast' | 'deep'; spaceId?: string } = {}
  ): Promise<MemoryV2DreamResult> {
    if (this.dreamRunning) return this.dreamRunning;
    let trackedProgress = false;
    this.dreamRunning = (async () => {
      const requestedMode = opts.mode ?? 'auto';
      const targetSpaceId = asNonEmptyString(opts.spaceId);
      const useDeep =
        Boolean(targetSpaceId) ||
        requestedMode === 'deep' ||
        (requestedMode === 'auto' && this.deps.isDeepDreamEnabled?.() === true);
      const complete = await this.deps.llmResolver();
      if (!complete) {
        return {
          ok: false,
          mode: useDeep ? 'deep' : 'fast',
          error: 'No LLM model is configured for memory consolidation.',
          sessionsScanned: 0,
          stage1Extracted: 0,
          stage1Noop: 0,
          stage2Applied: 0,
          diffId: null,
          summary: 'No LLM model available.',
        };
      }
      if (useDeep) {
        trackedProgress = true;
        this.dreamProgress = {
          mode: 'deep',
          phase: 'stage1',
          completedSpaces: 0,
          totalSpaces: targetSpaceId ? 1 : 0,
          ...(targetSpaceId ? { currentSpaceId: targetSpaceId } : {}),
          currentStep: 0,
          maxSteps: 8,
          codeChecks: 0,
          appliedChanges: 0,
          startedAt: new Date().toISOString(),
        };
        this.notify();
      }
      const res = useDeep
        ? await runAgenticDreamCycle(this.getStore(), this.deps.transcriptReader, complete, {
            sessionsDir: this.deps.sessionsDir(),
            projectRootResolver: this.deps.projectRootResolver,
            auditExistingWhenIdle: requestedMode === 'deep' || Boolean(targetSpaceId),
            ...(targetSpaceId ? { targetSpaceId } : {}),
            onProgress: (progress) => {
              this.dreamProgress = progress;
              this.notify();
            },
          })
        : await runDreamCycle(this.getStore(), this.deps.transcriptReader, complete);
      if (useDeep && res.ok) {
        this.getStore().setMeta('last_deep_dream_at', new Date().toISOString());
      }
      if (res.stage2Applied > 0 && !trackedProgress) this.notify();
      return res;
    })();
    try {
      return await this.dreamRunning;
    } finally {
      this.dreamRunning = null;
      if (trackedProgress || this.dreamProgress) {
        this.dreamProgress = null;
        this.notify();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 5. v2 双栏记忆本 API
  // ---------------------------------------------------------------------------

  listSpaces(labeler: (spaceId: string) => string): MemoryV2SpaceSummary[] {
    return this.getStore().listSpaces(labeler);
  }

  readDoc(spaceId: string, relPath: string): MemoryV2Doc | null {
    return this.getStore().readDoc(spaceId, relPath);
  }

  writeDocFromUi(input: {
    spaceId: string;
    relPath: string;
    title?: string;
    abstract?: string;
    keywords?: string[];
    body: string;
  }): { ok: boolean; doc?: MemoryV2Doc; error?: string } {
    const res = this.getStore().writeDoc({
      ...input,
      source: 'user_stated',
      allowResurrect: true,
    });
    if (res.status !== 'written') {
      return { ok: false, error: res.reason };
    }
    this.notify();
    return { ok: true, doc: res.doc };
  }

  deleteDocFromUi(spaceId: string, relPath: string): { ok: boolean; error?: string } {
    const res = this.getStore().deleteDoc(spaceId, relPath, 'ui_delete');
    if (res.deleted) this.notify();
    return res.deleted ? { ok: true } : { ok: false, error: 'Memory file not found.' };
  }

  searchDocs(query: string, spaceIds?: string[], limit = 20): MemoryV2SearchHit[] {
    const store = this.getStore();
    const spaces =
      spaceIds && spaceIds.length > 0 ? spaceIds : store.listSpaces().map((s) => s.spaceId);
    return store.search({ query, spaceIds: spaces, limit });
  }

  getStats(): MemoryV2Stats {
    const store = this.getStore();
    const docs = store.listDocs();
    const spaces = new Set(docs.map((d) => d.spaceId));
    const pendingRow = store.db
      .prepare("SELECT count(*) AS c FROM session_cursors WHERE stage1_status = 'pending'")
      .get() as { c: number };
    const mig = getV1MigrationStatus(
      this.deps.memoryRoot(),
      store,
      this.deps.legacyGpuBackendsDir?.()
    );
    return {
      totalDocs: docs.length,
      totalSpaces: spaces.size,
      diskBytes: store.diskBytes(),
      tombstoneCount: store.tombstoneCount(),
      lastDreamAt: store.getMeta('last_dream_at'),
      pendingSessions: pendingRow.c,
      hasV1Db: mig.hasV1Db,
      v1Migrated: mig.migrated,
      dreamProgress: this.dreamProgress,
    };
  }

  listDiffs(limit = 20): MemoryV2DiffRecord[] {
    return this.getStore().listDiffs(limit);
  }

  undoDiff(diffId: string): { ok: boolean; error?: string; restored: number } {
    const res = this.getStore().undoDiff(diffId);
    if (res.ok) this.notify();
    return res;
  }

  getMigrationStatus(): MemoryV2MigrationStatus {
    const base = getV1MigrationStatus(
      this.deps.memoryRoot(),
      this.getStore(),
      this.deps.legacyGpuBackendsDir?.()
    );
    return {
      ...base,
      progress: this.migrationProgress,
    };
  }

  async runMigration(opts: { useLlm?: boolean } = {}): Promise<MemoryV2MigrationResult> {
    if (this.migrationRunning) return this.migrationRunning;
    this.migrationRunning = (async () => {
      const useLlm = opts.useLlm !== false;
      this.migrationProgress = {
        phase: 'backup',
        useLlm,
        completedSpaces: 0,
        totalSpaces: 0,
        processedRows: 0,
        totalRows: 0,
        writtenDocs: 0,
        startedAt: new Date().toISOString(),
      };
      this.notify();

      const complete = useLlm ? await this.deps.llmResolver() : null;
      const res = await migrateV1ToV2(this.deps.memoryRoot(), this.getStore(), {
        complete,
        useLlm,
        onProgress: (progress) => {
          this.migrationProgress = progress;
          this.notify();
        },
      });
      return res;
    })();

    try {
      return await this.migrationRunning;
    } finally {
      this.migrationRunning = null;
      this.migrationProgress = null;
      this.notify();
    }
  }

  cleanupLegacyModels(): MemoryV2CleanupModelsResult {
    const res = cleanupLegacyV1Models(this.deps.memoryRoot(), this.deps.legacyGpuBackendsDir?.());
    if (res.ok && (res.removedCount > 0 || res.freedBytes > 0)) this.notify();
    return res;
  }

  ensureRootExists(): string {
    fs.mkdirSync(this.v2RootDir, { recursive: true });
    return this.v2RootDir;
  }

  // ---------------------------------------------------------------------------
  // 6. 兼容既有 Bot / 秘书面板的 Legacy List / Detail / Update / Delete 适配
  // ---------------------------------------------------------------------------

  listLegacy(query: MemoryListQuery, labeler: (spaceId: string) => string): MemoryListResult {
    const store = this.getStore();
    const spaceFilter =
      typeof query.spaceId === 'string' && query.spaceId ? query.spaceId : undefined;
    let docs = store.listDocs(spaceFilter);
    if (!spaceFilter && Array.isArray(query.spaceIds)) {
      if (query.spaceIds.length === 0) return { items: [], total: 0 };
      const allowed = new Set(query.spaceIds);
      docs = docs.filter((d) => allowed.has(d.spaceId));
    }
    if (query.query?.trim()) {
      const spaceIds = spaceFilter ? [spaceFilter] : [...new Set(docs.map((d) => d.spaceId))];
      const hits = store.search({ query: query.query.trim(), spaceIds, limit: 100 });
      const byId = new Map(docs.map((d) => [d.id, d]));
      docs = hits.map((h) => byId.get(h.id)).filter((d): d is MemoryV2Doc => Boolean(d));
    }
    const items = docs.map((d) => docToLegacyListItem(d, labeler(d.spaceId)));
    const offset = query.offset ?? 0;
    const limit = query.limit ?? 50;
    return {
      items: items.slice(offset, offset + limit),
      total: items.length,
    };
  }

  detailLegacy(id: string, labeler: (spaceId: string) => string): MemoryDetail | null {
    const doc = this.getStore().readDocById(id);
    return doc ? docToLegacyDetail(doc, labeler(doc.spaceId)) : null;
  }

  updateLegacy(id: string, patch: Partial<MemoryEditPatch>): MemoryMutationResult {
    const split = splitDocId(id);
    if (!split) return { ok: false, error: 'Invalid memory id.' };
    const existing = this.getStore().readDoc(split.spaceId, split.relPath);
    if (!existing) return { ok: false, error: 'Memory not found.' };
    const res = this.getStore().writeDoc({
      spaceId: split.spaceId,
      relPath: split.relPath,
      title: patch.title ?? existing.title,
      body: patch.content ?? existing.body,
      keywords: existing.keywords,
      source: 'user_stated',
      allowResurrect: true,
    });
    if (res.status !== 'written') return { ok: false, error: res.reason };
    this.notify();
    return { ok: true };
  }

  deleteLegacy(id: string): MemoryMutationResult {
    const res = this.getStore().deleteDocById(id, 'legacy_ui_delete');
    if (res.deleted) this.notify();
    return res.deleted ? { ok: true } : { ok: false, error: 'Memory not found.' };
  }

  statsLegacy(labeler: (spaceId: string) => string): MemoryStats {
    const docs = this.getStore().listDocs();
    const bySpace: Record<string, number> = {};
    const spaceLabels: Record<string, string> = {};
    const sevenDaysAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
    let addedLast7Days = 0;
    let neverHit = 0;

    for (const d of docs) {
      bySpace[d.spaceId] = (bySpace[d.spaceId] ?? 0) + 1;
      if (!spaceLabels[d.spaceId]) spaceLabels[d.spaceId] = labeler(d.spaceId);
      if (d.createdAt >= sevenDaysAgo) addedLast7Days += 1;
      if (d.usageCount === 0) neverHit += 1;
    }

    return {
      total: docs.length,
      bySpace,
      spaceLabels,
      crystals: 0,
      entities: 0,
      embedded: docs.length,
      databaseBytes: this.getStore().diskBytes(),
      neverHit,
      addedLast7Days,
      forgetting: { lastRunAt: null, lastRun: null, candidates: 0 },
    };
  }
}

export { normalizeMemoryRelPath };
