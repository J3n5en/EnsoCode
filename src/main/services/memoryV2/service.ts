import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  MemoryDeletionImpact,
  MemoryDetail,
  MemoryEditPatch,
  MemoryListItem,
  MemoryListQuery,
  MemoryListResult,
  MemoryMutationResult,
  MemoryStats,
} from '@shared/memory/dto';
import { lintMemoryWorkspace, stripBrokenMemoryLinks } from '@shared/memory/lint';
import {
  MEMORY_QUOTE_MIN_CHARS,
  memoryQuoteHasMinimumLength,
  memoryQuoteMatchesAnyUserMessage,
} from '@shared/memory/quoteVerification';
import type { MemoryRecallHit } from '@shared/memory/recall';
import type {
  MemoryV2DiffRecordWithProvenance,
  MemoryV2DreamTrigger,
  MemoryV2StatsWithTrust,
  MemoryV2UndoDiffOptions,
  MemoryV2UndoDiffResult,
} from '@shared/memory/trust';
import {
  extractMarkdownHeadings,
  isDatedLogMemoryPath,
  isMemoryV2Status,
  isMemoryVerificationFresh,
  isOversizedTopicDoc,
  MEMORY_V2_CATEGORIES,
  MEMORY_V2_TOPIC_OVERSIZE_CHARS,
  type MemoryV2Category,
  type MemoryV2CleanupModelsResult,
  type MemoryV2DiffOp,
  type MemoryV2Doc,
  type MemoryV2DreamProgress,
  type MemoryV2DreamResult,
  type MemoryV2MigrationProgress,
  type MemoryV2MigrationResult,
  type MemoryV2MigrationStatus,
  type MemoryV2RepairBrokenLinksResult,
  type MemoryV2SearchHit,
  type MemoryV2SpaceSummary,
  type MemoryV2Status,
  normalizeMemoryRelPath,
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
import { GLOBAL_SPACE, parseSpaceId, projectSpaceId } from '../memory/types';
import { MAX_AGENTIC_STEPS, runAgenticDreamCycle } from './agenticDream';
import { markSessionPendingDream, runDreamCycle } from './dream';
import { cleanupLegacyV1Models, getV1MigrationStatus, migrateV1ToV2 } from './migrateV1';
import {
  enqueueSessionSearchPrewarm,
  enqueueSessionSearchPrewarmFile,
  evictSessionSearchCacheFile,
  listSessionTranscripts,
  readSessionTranscriptWindow,
  type SessionSearchFile,
  searchSessionTranscripts,
  sessionFilesInSpaces,
} from './sessionSearch';
import { MemoryV2Store, splitDocId } from './store';

/**
 * Memory v2 主进程单实例服务（完全运行于 Main 进程，无需独立 utilityProcess）。
 * - 检索走进程内 BM25F 倒排索引（FTS5 只用于 session_search 的 L2 会话原文）；
 * - 同时服务：Agent 4 工具、会话启动 Frozen Snapshot、秘书派发召回、两阶段 Dreaming、v1 迁移、
 *   以及新版双栏记忆本 + 既有 Bot/秘书面板。
 */

export const AUTO_DREAM_THRESHOLD = 6;
const AUTO_DREAM_INTERVAL_MS = 12 * 3_600_000;
/** 成功自动整理后的最小冷却窗口：即使待整理会话数达标，4 小时内也不再自动触发 */
export const AUTO_DREAM_MIN_COOLDOWN_MS = 4 * 3_600_000;
/** 深度 Agentic Dream 独立长周期：默认满 10 个待整理会话或距上次深度整理满 24 小时才自动触发 */
export const AUTO_DEEP_DREAM_THRESHOLD = 10;
export const AUTO_DEEP_DREAM_INTERVAL_MS = 24 * 3_600_000;
/** 空闲定时器每个本地自然日最多自行发起的整理次数（会话结束等事件触发的不计入） */
export const IDLE_DREAM_DAILY_CAP = 3;
const IDLE_DREAM_RUNS_META_KEY = 'idle_dream_runs';
/** 整理失败后自动触发的冷却：30 分钟起逐次翻倍，封顶 6 小时；成功即清零，手动整理不受限 */
const AUTO_DREAM_FAILURE_COOLDOWN_MS = 30 * 60_000;
const AUTO_DREAM_FAILURE_COOLDOWN_MAX_MS = 6 * 3_600_000;
/** `memory_read` 工具单次返回正文的安全上限（防止 2 万字历史汇总文件直接撑爆会话上下文） */
export const MEMORY_READ_MAX_CHARS = 6_000;
/** 单次 `memory_search` / 秘书派发召回自动记录命中的 Top-N 篇数 */
const SEARCH_USAGE_RECORD_TOP_K = 3;
/** user_stated quote 校验最多回溯的可见会话数（当前会话文件始终优先） */
const MAX_QUOTE_SOURCE_SESSIONS = 80;

export interface DreamRunInput {
  pendingCount: number;
  oldestPendingAt: number | null;
  lastFastAt: number | null;
  lastDeepAt: number | null;
  deepEnabled: boolean;
  /** 失败冷却截止时刻；失败不推进 last_dream_at，没有它每个信号都会重试 */
  cooldownUntil: number;
  now: number;
}

export type DreamRunDecision = { kind: 'none' } | { kind: 'fast' } | { kind: 'deep' };

function dueSince(refMs: number | null, now: number, intervalMs: number): boolean {
  return refMs !== null && Number.isFinite(refMs) && now - refMs >= intervalMs;
}

function withinCooldown(refMs: number | null, now: number, cooldownMs: number): boolean {
  return refMs !== null && Number.isFinite(refMs) && now - refMs < cooldownMs;
}

/** 快速整理：距上次整理 ≥4h 冷却后，≥6 个待整理会话或 ≥12h；深度整理（开启时）：距上次深度整理 ≥4h 冷却后，≥10 个或 ≥24h */
export function decideDreamRun(input: DreamRunInput): DreamRunDecision {
  if (input.pendingCount < 1 || input.now < input.cooldownUntil) return { kind: 'none' };
  const deepDue =
    input.deepEnabled &&
    !withinCooldown(input.lastDeepAt, input.now, AUTO_DREAM_MIN_COOLDOWN_MS) &&
    (input.pendingCount >= AUTO_DEEP_DREAM_THRESHOLD ||
      dueSince(input.lastDeepAt ?? input.oldestPendingAt, input.now, AUTO_DEEP_DREAM_INTERVAL_MS));
  if (deepDue) return { kind: 'deep' };
  if (withinCooldown(input.lastFastAt, input.now, AUTO_DREAM_MIN_COOLDOWN_MS)) {
    return { kind: 'none' };
  }
  const fastDue =
    input.pendingCount >= AUTO_DREAM_THRESHOLD ||
    dueSince(input.lastFastAt ?? input.oldestPendingAt, input.now, AUTO_DREAM_INTERVAL_MS);
  return fastDue ? { kind: 'fast' } : { kind: 'none' };
}

function parseMetaTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function localDayKey(nowMs: number): string {
  const d = new Date(nowMs);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function readIdleDreamRuns(raw: string | null): { day: string; count: number } {
  try {
    const v = asRecord(raw ? JSON.parse(raw) : null);
    if (typeof v.day === 'string' && typeof v.count === 'number') {
      return { day: v.day, count: v.count };
    }
  } catch {}
  return { day: '', count: 0 };
}

export interface FormatBoundedMemoryReadOptions {
  maxChars?: number;
  offset?: number;
  heading?: string;
}

export interface BoundedMemoryReadContent {
  content: string;
  truncated: boolean;
  totalChars: number;
  offset: number;
  nextOffset: number | null;
  hasMore: boolean;
  headings?: string[];
  contentHash: string;
  /** 传了 heading 但正文里没有匹配的章节标题；此时 content 只有提示与可用标题，不含正文 */
  headingNotFound?: true;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 在代码块之外查找匹配 Markdown `#`/`##`/`###` 标题的行首字符偏移（大小写不敏感子串匹配） */
function findMarkdownHeadingOffset(body: string, headingQuery: string): number | null {
  const needle = headingQuery
    .trim()
    .replace(/^#{1,3}\s+/, '')
    .toLowerCase();
  if (!needle) return null;

  let fence: string | null = null;
  let pos = 0;
  while (pos < body.length) {
    const nl = body.indexOf('\n', pos);
    const lineEnd = nl === -1 ? body.length : nl;
    const line = body.slice(pos, lineEnd);

    if (fence !== null) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
    } else {
      const open = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
      if (open) {
        fence = open;
      } else {
        const headingText = line.match(/^#{1,3}\s+(.+?)\s*$/)?.[1]?.trim();
        if (headingText?.toLowerCase().includes(needle)) {
          return pos;
        }
      }
    }

    if (nl === -1) break;
    pos = nl + 1;
  }
  return null;
}

/**
 * 对 Agent `memory_read` 返回的正文做渐进式分页与有界截断保护：
 * - 支持 `offset` 字符偏移续读与 `heading` 章节直跳（忽略围栏代码块中的 `#` 注释）；
 * - 未超限时原样直出，超限时优先在换行处截断、绝不切开代理对，并给出 `nextOffset` / `hasMore` / `headings` / `contentHash`。
 */
export function formatBoundedMemoryReadContent(
  body: string,
  maxCharsOrOpts: number | FormatBoundedMemoryReadOptions = MEMORY_READ_MAX_CHARS,
  extraOpts?: Omit<FormatBoundedMemoryReadOptions, 'maxChars'>
): BoundedMemoryReadContent {
  const maxChars =
    typeof maxCharsOrOpts === 'number'
      ? maxCharsOrOpts
      : (maxCharsOrOpts.maxChars ?? MEMORY_READ_MAX_CHARS);
  const rawOffset = typeof maxCharsOrOpts === 'number' ? extraOpts?.offset : maxCharsOrOpts.offset;
  const rawHeading =
    typeof maxCharsOrOpts === 'number' ? extraOpts?.heading : maxCharsOrOpts.heading;

  const totalChars = body.length;
  const contentHash = sha256Hex(body.trim());

  let startOffset =
    typeof rawOffset === 'number' && Number.isFinite(rawOffset)
      ? Math.max(0, Math.floor(rawOffset))
      : 0;
  if (typeof rawHeading === 'string' && rawHeading.trim()) {
    const headingPos = findMarkdownHeadingOffset(body, rawHeading);
    if (headingPos === null) {
      const headings = extractMarkdownHeadings(body);
      const query = rawHeading.trim();
      return {
        content:
          `[heading not found: "${query}". ` +
          (headings.length > 0
            ? `Available headings: ${headings.join(' | ')}. Pass one of them as heading, `
            : 'This note has no section headings. ') +
          'or pass offset=0 to read from the start.]',
        truncated: false,
        totalChars,
        offset: 0,
        nextOffset: totalChars > 0 ? 0 : null,
        hasMore: totalChars > 0,
        contentHash,
        headingNotFound: true,
        ...(headings.length > 0 ? { headings } : {}),
      };
    }
    startOffset = headingPos;
  }
  if (startOffset > totalChars) startOffset = totalChars;
  if (startOffset > 0 && startOffset < totalChars) {
    const cur = body.charCodeAt(startOffset);
    const prev = body.charCodeAt(startOffset - 1);
    if (cur >= 0xdc00 && cur <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
      startOffset -= 1;
    }
  }

  const remaining = totalChars - startOffset;
  if (remaining <= maxChars) {
    return {
      content: startOffset === 0 ? body : body.slice(startOffset),
      truncated: false,
      totalChars,
      offset: startOffset,
      nextOffset: null,
      hasMore: false,
      contentHash,
    };
  }

  const headings = extractMarkdownHeadings(body);
  const buildNotice = (nextPos: number) =>
    `\n\n...[truncated: showing chars ${startOffset}-${nextPos} of ${totalChars} to protect context window. ` +
    (headings.length > 0 ? 'See `headings` for the section outline. ' : '') +
    `Pass offset=${nextPos} or heading to read further.]`;

  const maxNoticeLen = buildNotice(totalChars).length;
  const sliceBudget = Math.max(0, maxChars - maxNoticeLen);
  let cut = Math.min(totalChars, startOffset + sliceBudget);
  const lastNl = body.lastIndexOf('\n', cut);
  if (lastNl >= startOffset + Math.floor(sliceBudget * 0.7) && lastNl > startOffset) {
    cut = lastNl;
  } else if (cut > startOffset && cut < totalChars) {
    const prev = body.charCodeAt(cut - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) cut -= 1;
  }
  if (cut <= startOffset && sliceBudget > 0 && startOffset < totalChars) {
    const code = body.charCodeAt(startOffset);
    cut = Math.min(totalChars, startOffset + (code >= 0xd800 && code <= 0xdbff ? 2 : 1));
  }

  const nextOffset =
    cut < totalChars ? (body.charCodeAt(cut) === 10 && cut + 1 < totalChars ? cut + 1 : cut) : null;
  const hasMore = nextOffset !== null && nextOffset < totalChars;
  const notice = buildNotice(nextOffset ?? cut);

  return {
    content: `${body.slice(startOffset, cut).trimEnd()}${notice}`,
    truncated: true,
    totalChars,
    offset: startOffset,
    nextOffset,
    hasMore,
    contentHash,
    ...(headings.length > 0 ? { headings } : {}),
  };
}

export interface MemoryV2ServiceDeps {
  memoryRoot: () => string;
  legacyGpuBackendsDir?: () => string;
  sessionsDir: () => string;
  llmResolver: () => Promise<Complete | null>;
  transcriptReader: (sessionFile: string) => Promise<TranscriptMessage[]>;
  /** 会话 id -> 当前及旧代 jsonl 文件；未注入时退回 session_cursors 里已登记的会话 */
  sessionFilesResolver?: (sessionId: string) => readonly string[];
  onChanged: () => void;
  isAutoDreamEnabled: () => boolean;
  isDeepDreamEnabled?: () => boolean;
  projectRootResolver?: (spaceId: string) => string | null;
  /** 隐身会话的 id 与 jsonl 路径；读侧据此把它们从 session_search / transcript 里排除 */
  memoryHiddenSessionKeys?: () => ReadonlySet<string>;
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

function searchHitReadScope(
  spaceId: string,
  ctx: MemorySpaceContext
): { space?: 'global' | 'project' | 'bot' | 'chat'; projectId?: string } {
  if (spaceId === GLOBAL_SPACE) return { space: 'global' };
  if (ctx.projectId && spaceId === projectSpaceId(ctx.projectId)) return { space: 'project' };
  const parsed = parseSpaceId(spaceId);
  if (parsed?.kind === 'bot' && ctx.botId === parsed.id) return { space: 'bot' };
  if (parsed?.kind === 'chat' && ctx.chatId === parsed.id) return { space: 'chat' };
  if (parsed?.kind === 'project') return { projectId: parsed.id };
  return {};
}

function profileBodyIncluded(text: string, label: string, spaceId: string): boolean {
  const header = `### ${label} (${spaceId}) — Profile`;
  const index = text.indexOf(header);
  if (index < 0) return false;
  const nextLine =
    text
      .slice(index + header.length)
      .replace(/^\n/, '')
      .split('\n', 1)[0] ?? '';
  return nextLine.trim().length > 0 && !nextLine.startsWith('### ');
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
    appearances: doc.appearances ?? doc.usageCount,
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
  private dreamFailures = 0;
  private dreamCooldownUntil = 0;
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

  /** 删会话时同步清理 session_cursors 与内存 LRU 缓存，避免僵尸会话或隐私残留 */
  forgetSession(sessionId: string): boolean {
    if (!this.store && !fs.existsSync(path.join(this.v2RootDir, 'index.db'))) return false;
    const store = this.getStore();
    const res = store.forgetSession(sessionId);
    if (res.sessionFile) evictSessionSearchCacheFile(res.sessionFile);
    return res.deleted;
  }

  /** 启动空闲后台预建会话 FTS 索引（只处理已登记且非隐身的会话） */
  prewarmSessionSearchIndex(): number {
    const dbFile = path.join(this.v2RootDir, 'index.db');
    if (!this.store && !fs.existsSync(dbFile)) return 0;
    const store = this.getStore();
    const rows = store.db.prepare('SELECT DISTINCT space_id FROM session_cursors').all() as {
      space_id: string;
    }[];
    const spaceIds = rows.map((row) => row.space_id);
    if (spaceIds.length === 0) return 0;
    const files = this.sessionFilesFor(spaceIds);
    if (files.length === 0) return 0;
    return enqueueSessionSearchPrewarm({
      sessionsDir: this.deps.sessionsDir(),
      allowedFiles: files,
      db: store.db,
    });
  }

  /** 会话结束刷新：把单个会话文件排队进后台增量索引（调用方保证非隐身） */
  prewarmSessionSearchIndexFile(sessionId: string, filePath: string, spaceId: string): boolean {
    const dbFile = path.join(this.v2RootDir, 'index.db');
    if (!this.store && !fs.existsSync(dbFile)) return false;
    const hidden = this.deps.memoryHiddenSessionKeys?.();
    if (hidden && (hidden.has(sessionId) || hidden.has(filePath))) return false;
    return enqueueSessionSearchPrewarmFile({
      db: this.getStore().db,
      sessionsDir: this.deps.sessionsDir(),
      sessionId,
      filePath,
      spaceId,
    });
  }

  private notify(): void {
    try {
      this.deps.onChanged();
    } catch {}
  }

  /**
   * user_stated 写入前校验 quote：必须是当前会话（含旧代）或可见空间会话里
   * 某条真实用户消息的精确子串；宿主注入块、助手消息、不可见/隐身会话不算。
   */
  private async verifyUserStatedQuote(
    quote: string,
    ctx: MemorySpaceContext,
    authoritativeSessionId: string | undefined
  ): Promise<boolean> {
    const candidateFiles: string[] = [];
    const seen = new Set<string>();
    const hidden = this.deps.memoryHiddenSessionKeys?.();
    const isHiddenKey = (key: string): boolean =>
      Boolean(hidden?.has(key) || hidden?.has(path.resolve(key)));
    const addFile = (file: string | null | undefined) => {
      if (!file) return;
      const resolved = path.resolve(file);
      if (seen.has(resolved)) return;
      seen.add(resolved);
      candidateFiles.push(resolved);
    };

    if (authoritativeSessionId && !isHiddenKey(authoritativeSessionId)) {
      for (const file of this.deps.sessionFilesResolver?.(authoritativeSessionId) ?? []) {
        if (isHiddenKey(file)) continue;
        addFile(file);
      }
    }

    const allowed = this.sessionFilesFor(resolveTargetSpace(undefined, undefined, ctx, false));
    if (authoritativeSessionId) {
      for (const file of allowed) {
        if (file.sessionId === authoritativeSessionId) addFile(file.filePath);
      }
    }
    const others = allowed
      .filter((file) => !authoritativeSessionId || file.sessionId !== authoritativeSessionId)
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    for (const file of others.slice(0, MAX_QUOTE_SOURCE_SESSIONS)) addFile(file.filePath);

    for (const file of candidateFiles) {
      let messages: TranscriptMessage[];
      try {
        messages = await this.deps.transcriptReader(file);
      } catch {
        continue;
      }
      const userTexts = messages.filter((m) => m.role === 'user').map((m) => m.text);
      if (memoryQuoteMatchesAnyUserMessage(quote, userTexts)) return true;
    }
    return false;
  }

  /** 这些 space 里可供检索与注入的会话；隐身会话一律不含 */
  sessionFilesFor(spaceIds: readonly string[]): SessionSearchFile[] {
    const files = sessionFilesInSpaces(this.getStore(), spaceIds);
    const hidden = this.deps.memoryHiddenSessionKeys?.();
    if (!hidden || hidden.size === 0) return files;
    return files.filter((file) => !hidden.has(file.sessionId) && !hidden.has(file.filePath));
  }

  // ---------------------------------------------------------------------------
  // 1. Frozen Snapshot（会话启动热前缀注入，< 2ms）
  // ---------------------------------------------------------------------------

  /**
   * 删除一个记忆空间（Bot / 聊天 / 项目被删时调用）。索引行、游标、Diff 与 Markdown 目录一起清，
   * 其它空间与 global 不受影响；之后新会话的 Frozen Snapshot 不会再读到它。
   */
  removeSpace(spaceId: string): { removed: boolean; docs: number } {
    const result = this.getStore().removeSpace(spaceId);
    // L2 搜索缓存按会话文件记内存，删空间后立即失效，避免原文继续从缓存里被召回
    for (const sessionFile of result.sessionFiles) evictSessionSearchCacheFile(sessionFile);
    if (result.removed) this.notify();
    return { removed: result.removed, docs: result.docs };
  }

  getHotSnapshot(ctx: MemorySpaceContext, labeler: (spaceId: string) => string = (s) => s): string {
    const store = this.getStore();
    const spaceIds = resolveSpaceIds('all', ctx);
    // 优先级：global -> 当前项目 -> bot / chat（保持稳定顺序命中 Prompt Cache）
    const ordered = [
      ...spaceIds.filter((s) => s === GLOBAL_SPACE),
      ...spaceIds.filter((s) => s !== GLOBAL_SPACE),
    ];
    if (ordered.length === 0) return '';
    const text = store.getHotSnapshot(
      ordered.map((spaceId) => ({ spaceId, label: labeler(spaceId) }))
    ).text;
    const profileIds = ordered
      .filter((spaceId) => profileBodyIncluded(text, labeler(spaceId), spaceId))
      .map((spaceId) => `${spaceId}/profile.md`);
    if (profileIds.length > 0) store.recordUsage(profileIds);
    return text;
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
      const offset =
        typeof params.offset === 'number' && Number.isFinite(params.offset)
          ? Math.max(0, Math.floor(params.offset))
          : undefined;
      const heading = asNonEmptyString(params.heading);
      const spaceIds = resolveTargetSpace(params.spaceId, params.projectId, ctx, false);
      for (const sp of spaceIds) {
        const doc = store.readDoc(sp, rawPath, { recordUsage: true });
        if (doc) {
          const bounded = formatBoundedMemoryReadContent(doc.body, {
            ...(offset !== undefined ? { offset } : {}),
            ...(heading ? { heading } : {}),
          });
          return {
            found: true,
            id: doc.id,
            spaceId: doc.spaceId,
            path: doc.relPath,
            title: doc.title,
            abstract: doc.abstract,
            keywords: doc.keywords,
            ...(doc.aliases && doc.aliases.length > 0 ? { aliases: doc.aliases } : {}),
            ...(doc.links && doc.links.length > 0 ? { links: doc.links } : {}),
            ...(doc.derivedFrom && doc.derivedFrom.length > 0
              ? { derivedFrom: doc.derivedFrom }
              : {}),
            source: doc.source,
            ...(doc.status === 'deprecated' ? { status: 'deprecated' as const } : {}),
            ...(doc.supersededBy ? { supersededBy: doc.supersededBy } : {}),
            ...(doc.verifiedAt
              ? {
                  verifiedAt: doc.verifiedAt,
                  verificationFresh: isMemoryVerificationFresh(doc),
                }
              : {}),
            updatedAt: doc.updatedAt,
            content: bounded.content,
            // 短文档且未翻页时保持分页前的返回形状，不给每次读取都加分页字段
            ...(bounded.truncated || offset !== undefined || heading
              ? {
                  totalChars: bounded.totalChars,
                  offset: bounded.offset,
                  nextOffset: bounded.nextOffset,
                  hasMore: bounded.hasMore,
                  contentHash: bounded.contentHash,
                  ...(bounded.truncated ? { truncated: true } : {}),
                  ...(bounded.headingNotFound ? { headingNotFound: true } : {}),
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
      const rawCategory = asNonEmptyString(params.category)?.toLowerCase();
      const category =
        rawCategory && (MEMORY_V2_CATEGORIES as readonly string[]).includes(rawCategory)
          ? (rawCategory as MemoryV2Category)
          : undefined;
      const updatedAfter = asNonEmptyString(params.updatedAfter);
      const updatedBefore = asNonEmptyString(params.updatedBefore);
      const hits = store.search({
        query,
        spaceIds,
        limit,
        category,
        updatedAfter,
        updatedBefore,
        recordAppearances: false,
      });
      if (hits.length > 0) {
        store.recordAppearances(hits.slice(0, SEARCH_USAGE_RECORD_TOP_K).map((h) => h.id));
      }
      return {
        hits: hits.map((h) => ({
          id: h.id,
          spaceId: h.spaceId,
          path: h.relPath,
          category: h.category,
          title: h.title,
          abstract: h.abstract,
          keywords: h.keywords,
          updatedAt: h.updatedAt,
          score: Number(h.score.toFixed(3)),
          ...searchHitReadScope(h.spaceId, ctx),
          ...(h.relatedPaths && h.relatedPaths.length > 0 ? { relatedPaths: h.relatedPaths } : {}),
          ...(h.linkedFrom ? { linkedFrom: h.linkedFrom } : {}),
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
      const sessionId =
        asNonEmptyString(params.sessionId) ?? ctx.sessionId ?? ctx.secretary?.sessionId;

      if (action === 'delete') {
        const targetPath =
          rawPath ??
          (asNonEmptyString(params.id) ? splitDocId(String(params.id))?.relPath : undefined);
        if (!targetPath) throw new Error('path is required for delete');
        const prevDoc = store.readDoc(spaceId, targetPath);
        const del = store.deleteDoc(spaceId, targetPath, 'agent_forget');
        let diffId: string | undefined;
        if (del.deleted) {
          const diff = store.recordDiff({
            spaceId,
            trigger: 'manual',
            summary: `Forgot memory: ${prevDoc?.title ?? targetPath}`,
            operations: [
              {
                op: 'delete',
                spaceId,
                relPath: prevDoc?.relPath ?? targetPath,
                title: prevDoc?.title ?? targetPath,
                beforeMarkdown: del.beforeMarkdown,
                afterMarkdown: null,
                reason: 'memory_write',
                ...(sessionId ? { sessionId, sourceSessionIds: [sessionId] } : {}),
              },
            ],
          });
          diffId = diff.id;
          this.notify();
        }
        return {
          status: del.deleted ? 'deleted' : 'not_found',
          spaceId,
          path: targetPath,
          snapshotInvalidated: del.deleted,
          ...(diffId ? { diffId } : {}),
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
      const aliases = Array.isArray(params.aliases)
        ? params.aliases.map((a) => String(a).trim()).filter(Boolean)
        : undefined;
      const abstract = asNonEmptyString(params.abstract);

      const isNewPath = !store.docExists(spaceId, relPath);
      if (isNewPath && isDatedLogMemoryPath(relPath)) {
        return {
          status: 'rejected',
          error:
            'Dated diary/batch paths (e.g. YYYY-MM-DD-*.md, *-pr-batch-*.md) are disallowed. Write into a durable topic path (e.g. decisions/<topic>.md, preferences/<topic>.md, experiences/<topic>.md) and update existing topic files in place.',
        };
      }
      const similarExisting = isNewPath
        ? store.findSimilarDocs({
            spaceId,
            excludeRelPath: relPath,
            title,
            abstract,
            keywords,
            aliases,
            body: content,
            limit: 3,
          })
        : [];

      const rawSource = asNonEmptyString(params.source)?.toLowerCase();
      const explicitSource: 'observed' | 'user_stated' | undefined =
        rawSource === 'user_stated' || rawSource === 'observed' ? rawSource : undefined;
      const quote = asNonEmptyString(params.quote);
      const existingSource = isNewPath ? undefined : store.readDoc(spaceId, relPath)?.source;
      const requiresUserQuote =
        explicitSource === 'user_stated' ||
        (explicitSource === undefined && existingSource === 'user_stated');
      if (requiresUserQuote) {
        if (!quote) {
          return {
            status: 'rejected',
            error:
              'Rejected: source="user_stated" requires `quote` — an exact excerpt (at least ' +
              `${MEMORY_QUOTE_MIN_CHARS} characters) from a real user message in this session ` +
              '(or a visible session transcript). Memory was not saved.',
          };
        }
        if (!memoryQuoteHasMinimumLength(quote)) {
          return {
            status: 'rejected',
            error:
              `Rejected: \`quote\` is too short — provide at least ${MEMORY_QUOTE_MIN_CHARS} ` +
              'characters of the user’s own wording. Memory was not saved.',
          };
        }
        const authoritativeSessionId = ctx.sessionId ?? ctx.secretary?.sessionId;
        const matched = await this.verifyUserStatedQuote(quote, ctx, authoritativeSessionId);
        if (!matched) {
          return {
            status: 'rejected',
            error:
              'Rejected: `quote` does not match any real user message in this session or its ' +
              'visible session transcripts. Copy the user’s exact wording into `quote` and retry. ' +
              'Memory was not saved.',
          };
        }
      }
      const rawStatus = asNonEmptyString(params.status)?.toLowerCase();
      const explicitStatus: MemoryV2Status | undefined = isMemoryV2Status(rawStatus)
        ? rawStatus
        : undefined;
      const supersededBy =
        asNonEmptyString(params.supersededBy) ?? asNonEmptyString(params.superseded_by);
      const verify = params.verified === true;

      const res = store.writeDoc({
        spaceId,
        relPath,
        title,
        abstract,
        keywords,
        aliases,
        body: content,
        ...(explicitSource ? { source: explicitSource } : {}),
        ...(explicitStatus ? { status: explicitStatus } : {}),
        ...(supersededBy ? { supersededBy } : {}),
        ...(verify ? { verify: true } : {}),
        ...(sessionId ? { derivedFrom: [sessionId] } : {}),
        allowResurrect: explicitSource === 'user_stated',
      });

      if (res.status !== 'written') {
        return { status: res.status, error: res.reason };
      }
      const diff = store.recordDiff({
        spaceId: res.doc.spaceId,
        trigger: 'manual',
        summary:
          res.beforeMarkdown === null
            ? `Remembered: ${res.doc.title}`
            : `Updated memory: ${res.doc.title}`,
        operations: [
          {
            op: res.beforeMarkdown === null ? 'add' : 'update',
            spaceId: res.doc.spaceId,
            relPath: res.doc.relPath,
            title: res.doc.title,
            beforeMarkdown: res.beforeMarkdown,
            afterMarkdown: res.afterMarkdown,
            reason: 'memory_write',
            ...(sessionId ? { sessionId, sourceSessionIds: [sessionId] } : {}),
          },
        ],
      });
      this.notify();
      return {
        status: res.beforeMarkdown === null ? 'created' : 'updated',
        id: res.doc.id,
        diffId: diff.id,
        spaceId: res.doc.spaceId,
        path: res.doc.relPath,
        title: res.doc.title,
        source: res.doc.source,
        ...(res.doc.status === 'deprecated' ? { docStatus: 'deprecated' as const } : {}),
        ...(res.doc.supersededBy ? { supersededBy: res.doc.supersededBy } : {}),
        ...(res.doc.verifiedAt ? { verifiedAt: res.doc.verifiedAt } : {}),
        ...(isOversizedTopicDoc(res.doc)
          ? {
              oversizedWarning: `Note body is ${res.doc.body.length} chars (over ${MEMORY_V2_TOPIC_OVERSIZE_CHARS}c limit); distill durable rules concisely instead of appending chronological logs.`,
            }
          : {}),
        ...(res.conflictExposed ? { conflictExposed: true, conflict: res.conflict } : {}),
        ...(similarExisting.length > 0 ? { similarExisting } : {}),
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
      const after = asNonEmptyString(params.after);
      const before = asNonEmptyString(params.before);
      const sessionId = asNonEmptyString(params.sessionId);
      // 只搜当前会话可见 space 已登记的会话（与 memory_search 同口径）；无项目上下文时只剩 global，
      // 绝不回退到扫描全部项目的 transcript
      const spaceIds = resolveTargetSpace(undefined, undefined, ctx, false);
      const { hits, truncated, stale } = await searchSessionTranscripts({
        sessionsDir: this.deps.sessionsDir(),
        query,
        limit,
        db: store.db,
        ...(after ? { after } : {}),
        ...(before ? { before } : {}),
        ...(sessionId ? { sessionId } : {}),
        allowedFiles: this.sessionFilesFor(spaceIds),
      });
      return {
        hits,
        total: hits.length,
        ...(truncated ? { truncated: true } : {}),
        ...(stale ? { stale: true } : {}),
      };
    }

    if (op === 'transcript_list') {
      const limit =
        typeof params.limit === 'number' && Number.isFinite(params.limit)
          ? Math.max(1, Math.min(50, Math.floor(params.limit)))
          : 20;
      const after = asNonEmptyString(params.after);
      const before = asNonEmptyString(params.before);
      const spaceIds = resolveTargetSpace(undefined, undefined, ctx, false);
      return listSessionTranscripts({
        sessionsDir: this.deps.sessionsDir(),
        allowedFiles: this.sessionFilesFor(spaceIds),
        limit,
        ...(after ? { after } : {}),
        ...(before ? { before } : {}),
      });
    }

    if (op === 'transcript_read') {
      const sessionId = asNonEmptyString(params.sessionId);
      const toolCallId = asNonEmptyString(params.toolCallId);
      if (!sessionId && !toolCallId) throw new Error('sessionId or toolCallId is required');
      const includeTools = params.includeTools === true;
      const offset =
        typeof params.offset === 'number' && Number.isFinite(params.offset)
          ? Math.max(0, Math.floor(params.offset))
          : undefined;
      const entryId = asNonEmptyString(params.entryId);
      const fromSeq =
        typeof params.fromSeq === 'number' && Number.isFinite(params.fromSeq)
          ? Math.max(0, Math.floor(params.fromSeq))
          : undefined;
      const limit =
        typeof params.limit === 'number' && Number.isFinite(params.limit)
          ? Math.max(1, Math.min(20, Math.floor(params.limit)))
          : undefined;
      const window =
        typeof params.window === 'number' && Number.isFinite(params.window)
          ? Math.max(0, Math.min(10, Math.floor(params.window)))
          : undefined;
      const spaceIds = resolveTargetSpace(undefined, undefined, ctx, false);
      return readSessionTranscriptWindow({
        sessionsDir: this.deps.sessionsDir(),
        allowedFiles: this.sessionFilesFor(spaceIds),
        ...(sessionId ? { sessionId } : {}),
        ...(toolCallId ? { toolCallId } : {}),
        ...(ctx.sessionId ? { preferSessionId: ctx.sessionId } : {}),
        ...(includeTools ? { includeTools } : {}),
        ...(offset !== undefined ? { offset } : {}),
        ...(entryId ? { entryId } : {}),
        ...(fromSeq !== undefined ? { fromSeq } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(window !== undefined ? { window } : {}),
      });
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
      recordAppearances: false,
    });
    if (hits.length === 0) return [];
    store.recordAppearances(hits.slice(0, SEARCH_USAGE_RECORD_TOP_K).map((h) => h.id));
    const maxScore = Math.max(...hits.map((h) => h.score), 1);
    return hits.map((h) => ({
      id: h.id,
      title: h.title,
      abstract: h.abstract,
      path: h.relPath,
      spaceId: h.spaceId,
      // 归一化到 [0.55, 0.99]，确保通过 dispatchRecall.ts 的 >=0.4 门槛（已经过 v2 BM25F 覆盖度门控）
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

    const decision = this.decidePendingDream(Date.now());
    if (decision.kind !== 'none' && !this.dreamRunning) {
      void this.runDreamNow({ mode: decision.kind, trigger: 'auto' }).catch((err) => {
        console.warn('[memory-v2] auto dream failed:', err);
      });
    }
    return payload.toEntryId;
  }

  /** 空闲定时检查：不登记任何会话，只看已有待整理会话是否到门槛；每个本地自然日至多 IDLE_DREAM_DAILY_CAP 次 */
  async runIdleDreamTick(now = Date.now()): Promise<MemoryV2DreamResult | null> {
    if (!this.deps.isAutoDreamEnabled() || this.dreamRunning) return null;
    const decision = this.decidePendingDream(now);
    if (decision.kind === 'none') return null;

    const store = this.getStore();
    const day = localDayKey(now);
    const used = readIdleDreamRuns(store.getMeta(IDLE_DREAM_RUNS_META_KEY));
    const count = used.day === day ? used.count : 0;
    if (count >= IDLE_DREAM_DAILY_CAP) return null;
    store.setMeta(IDLE_DREAM_RUNS_META_KEY, JSON.stringify({ day, count: count + 1 }));
    return this.runDreamNow({ mode: decision.kind, trigger: 'idle' });
  }

  private decidePendingDream(now: number): DreamRunDecision {
    const store = this.getStore();
    const pendingRow = store.db
      .prepare(
        "SELECT count(*) AS c, min(updated_at) AS oldest FROM session_cursors WHERE stage1_status = 'pending'"
      )
      .get() as { c: number; oldest: string | null };
    return decideDreamRun({
      pendingCount: pendingRow.c,
      oldestPendingAt: parseMetaTime(pendingRow.oldest),
      lastFastAt: parseMetaTime(store.getMeta('last_dream_at')),
      lastDeepAt: parseMetaTime(store.getMeta('last_deep_dream_at')),
      deepEnabled: this.deps.isDeepDreamEnabled?.() === true,
      cooldownUntil: this.dreamCooldownUntil,
      now,
    });
  }

  private recordDreamOutcome(ok: boolean): void {
    this.dreamFailures = ok ? 0 : this.dreamFailures + 1;
    this.dreamCooldownUntil = ok
      ? 0
      : Date.now() +
        Math.min(
          AUTO_DREAM_FAILURE_COOLDOWN_MS * 2 ** (this.dreamFailures - 1),
          AUTO_DREAM_FAILURE_COOLDOWN_MAX_MS
        );
  }

  async runDreamNow(
    opts: { mode?: 'auto' | 'fast' | 'deep'; spaceId?: string; trigger?: MemoryV2DreamTrigger } = {}
  ): Promise<MemoryV2DreamResult> {
    const requestedMode = opts.mode ?? 'auto';
    const targetSpaceId = asNonEmptyString(opts.spaceId);
    const useDeep =
      Boolean(targetSpaceId) ||
      requestedMode === 'deep' ||
      (requestedMode === 'auto' && this.deps.isDeepDreamEnabled?.() === true);
    const effectiveMode: 'fast' | 'deep' = useDeep ? 'deep' : 'fast';
    const trigger: MemoryV2DreamTrigger = opts.trigger ?? 'manual';

    if (this.dreamRunning) {
      return {
        ok: false,
        error: '记忆整理正在进行中，请稍后再试。',
        mode: effectiveMode,
        sessionsScanned: 0,
        stage1Extracted: 0,
        stage1Noop: 0,
        stage2Applied: 0,
        diffId: null,
        summary: 'Another consolidation is already running.',
      };
    }

    let trackedProgress = false;
    const hadPreviousFailure = this.getStore().getLastDreamRun()?.ok === false;
    this.dreamRunning = (async () => {
      const store = this.getStore();
      const complete = await this.deps.llmResolver();
      if (!complete) {
        const res: MemoryV2DreamResult = {
          ok: false,
          mode: effectiveMode,
          error: 'No LLM model is configured for memory consolidation.',
          sessionsScanned: 0,
          stage1Extracted: 0,
          stage1Noop: 0,
          stage2Applied: 0,
          diffId: null,
          summary: 'No LLM model available.',
        };
        store.recordDreamRun({
          ok: false,
          mode: effectiveMode,
          trigger,
          reason: 'no_model',
          error: res.error ?? null,
          summary: res.summary,
          sessionsScanned: 0,
          stage1Extracted: 0,
          stage1Noop: 0,
          stage2Applied: 0,
          diffId: null,
        });
        this.recordDreamOutcome(false);
        this.notify();
        return res;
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
          maxSteps: MAX_AGENTIC_STEPS,
          codeChecks: 0,
          appliedChanges: 0,
          startedAt: new Date().toISOString(),
        };
        this.notify();
      }
      const res = useDeep
        ? await runAgenticDreamCycle(store, this.deps.transcriptReader, complete, {
            sessionsDir: this.deps.sessionsDir(),
            projectRootResolver: this.deps.projectRootResolver,
            auditExistingWhenIdle: requestedMode === 'deep' || Boolean(targetSpaceId),
            ...(targetSpaceId ? { targetSpaceId } : {}),
            onProgress: (progress) => {
              this.dreamProgress = progress;
              this.notify();
            },
          })
        : await runDreamCycle(store, this.deps.transcriptReader, complete);
      if (useDeep && res.ok) {
        store.setMeta('last_deep_dream_at', new Date().toISOString());
      }
      store.recordDreamRun({
        ok: res.ok,
        mode: res.mode ?? effectiveMode,
        trigger,
        reason: res.ok ? null : 'error',
        error: res.error ?? null,
        summary: res.summary,
        sessionsScanned: res.sessionsScanned,
        stage1Extracted: res.stage1Extracted,
        stage1Noop: res.stage1Noop,
        stage2Applied: res.stage2Applied,
        diffId: res.diffId,
      });
      this.recordDreamOutcome(res.ok);
      if (!res.ok || hadPreviousFailure || (res.stage2Applied > 0 && !trackedProgress)) {
        this.notify();
      }
      return res;
    })();
    try {
      return await this.dreamRunning;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.getStore().recordDreamRun({
        ok: false,
        mode: effectiveMode,
        trigger,
        reason: 'error',
        error: message,
        summary: message,
        sessionsScanned: 0,
        stage1Extracted: 0,
        stage1Noop: 0,
        stage2Applied: 0,
        diffId: null,
      });
      this.recordDreamOutcome(false);
      this.notify();
      throw err;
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
    aliases?: string[];
    status?: MemoryV2Status;
    supersededBy?: string | null;
    verify?: boolean;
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
    return store.search({
      query,
      spaceIds: spaces,
      limit,
      recordAppearances: false,
      includeDeprecated: true,
    });
  }

  getStats(): MemoryV2StatsWithTrust {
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
      diffCount: store.diffCount(),
      lastDreamAt: store.getMeta('last_dream_at'),
      pendingSessions: pendingRow.c,
      hasV1Db: mig.hasV1Db,
      v1Migrated: mig.migrated,
      dreamProgress: this.dreamProgress,
      lastDreamRun: store.getLastDreamRun(),
    };
  }

  listDiffs(
    limit = 20,
    opts?: { sessionId?: string; diffIds?: readonly string[] }
  ): MemoryV2DiffRecordWithProvenance[] {
    if (opts?.diffIds?.length) return this.getStore().listDiffsByIds(opts.diffIds);
    if (opts?.sessionId) return this.getStore().listDiffsForSession(opts.sessionId, { limit });
    return this.getStore().listDiffs(limit);
  }

  undoDiff(diffId: string, opts?: MemoryV2UndoDiffOptions): MemoryV2UndoDiffResult {
    const res = this.getStore().undoDiff(diffId, opts);
    if (res.restored > 0) this.notify();
    return res;
  }

  undoDiffOp(diffId: string, opIndex: number, opts?: { force?: boolean }): MemoryV2UndoDiffResult {
    return this.undoDiff(diffId, { opIndex, force: opts?.force });
  }

  /**
   * 零 Token 本地一键清理失效断链：
   * 将指向同空间不存在路径的 `[[target]]` / `[label](target.md)` 脱链为纯文本，并清空失效 `superseded_by`；
   * 保留文档原有权威 source 与新鲜核验态，并按空间记录可一键撤回的 Diff。
   */
  repairBrokenLinks(spaceId?: string): MemoryV2RepairBrokenLinksResult {
    const store = this.getStore();
    const docs = store.listDocs(spaceId);
    const report = lintMemoryWorkspace(docs);
    if (report.brokenLinks.length === 0) {
      return { ok: true, repairedDocs: 0, removedLinks: 0, diffIds: [] };
    }

    const targetsByDoc = new Map<
      string,
      { spaceId: string; relPath: string; missingWiki: Set<string>; clearSupersededBy: boolean }
    >();
    for (const issue of report.brokenLinks) {
      const key = `${issue.spaceId}/${issue.relPath}`;
      let entry = targetsByDoc.get(key);
      if (!entry) {
        entry = {
          spaceId: issue.spaceId,
          relPath: issue.relPath,
          missingWiki: new Set<string>(),
          clearSupersededBy: false,
        };
        targetsByDoc.set(key, entry);
      }
      if (issue.kind === 'superseded_by') {
        entry.clearSupersededBy = true;
      } else {
        entry.missingWiki.add(issue.target);
      }
    }

    let repairedDocs = 0;
    let removedLinks = 0;
    let error: string | undefined;
    const opsBySpace = new Map<string, MemoryV2DiffOp[]>();

    try {
      for (const entry of targetsByDoc.values()) {
        const doc = store.readDoc(entry.spaceId, entry.relPath);
        if (!doc) continue;
        const stripped = stripBrokenMemoryLinks(doc.body, entry.missingWiki);
        const removedHere = stripped.removedCount + (entry.clearSupersededBy ? 1 : 0);
        if (removedHere === 0) continue;

        const keepFresh = isMemoryVerificationFresh(doc);
        // 后台式清理，不是用户显式重写：不得复活或清除用户删除留下的墓碑
        const writeRes = store.writeDoc({
          spaceId: doc.spaceId,
          relPath: doc.relPath,
          title: doc.title,
          abstract: doc.abstract,
          keywords: doc.keywords,
          aliases: doc.aliases,
          body: stripped.body,
          source: doc.source,
          ...(doc.status ? { status: doc.status } : {}),
          ...(entry.clearSupersededBy
            ? { supersededBy: null }
            : doc.supersededBy
              ? { supersededBy: doc.supersededBy }
              : {}),
          ...(keepFresh ? { verify: true } : {}),
          derivedFrom: doc.derivedFrom,
        });
        if (writeRes.status !== 'written') continue;

        repairedDocs += 1;
        removedLinks += removedHere;
        const list = opsBySpace.get(doc.spaceId) ?? [];
        list.push({
          op: 'update',
          spaceId: doc.spaceId,
          relPath: doc.relPath,
          title: writeRes.doc.title,
          beforeMarkdown: writeRes.beforeMarkdown,
          afterMarkdown: writeRes.afterMarkdown,
          reason: `auto-clean ${removedHere} broken link(s)`,
        });
        opsBySpace.set(doc.spaceId, list);
      }
    } catch (err) {
      // 已写入的文档仍要落 Diff，保证中途失败后也能一键撤回
      error = err instanceof Error ? err.message : String(err);
    }

    const diffIds: string[] = [];
    for (const [sp, operations] of opsBySpace) {
      const diff = store.recordDiff({
        spaceId: sp,
        trigger: 'manual',
        summary: `清理失效断链：自动修复 ${operations.length} 篇记忆`,
        operations,
      });
      diffIds.push(diff.id);
    }

    if (repairedDocs > 0) this.notify();
    return error
      ? { ok: false, error, repairedDocs, removedLinks, diffIds }
      : { ok: true, repairedDocs, removedLinks, diffIds };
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
      const hits = store.search({
        query: query.query.trim(),
        spaceIds,
        limit: 100,
        recordAppearances: false,
      });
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
      aliases: existing.aliases,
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

  /**
   * 删除前的影响预览。v2 删除只移除选中的文档（写墓碑），不连带历史版本、
   * 不维护 evolves 关系边，也没有 crystal 来源边；因此 deleted 只列真实存在的目标，
   * 其余字段保持空集/0，与实际删除行为一致。文档存在性按 deleteDoc 的口径判断：
   * 磁盘文件或索引记录任一存在即算存在。
   */
  deletePreviewLegacy(ids: readonly string[]): MemoryDeletionImpact | null {
    const store = this.getStore();
    const seen = new Set<string>();
    const rowsBySpace = new Map<string, Map<string, MemoryV2Doc>>();
    const deleted: MemoryDeletionImpact['deleted'] = [];
    for (const id of ids) {
      const split = splitDocId(id);
      if (!split) continue;
      const normRel = normalizeMemoryRelPath(split.relPath);
      if (!normRel) continue;
      const canonicalId = `${split.spaceId}/${normRel}`;
      if (seen.has(canonicalId)) continue;
      seen.add(canonicalId);
      const doc = store.readDocById(canonicalId);
      if (doc) {
        deleted.push({ id: doc.id, title: doc.title, spaceId: doc.spaceId, role: 'target' });
        continue;
      }
      let rows = rowsBySpace.get(split.spaceId);
      if (!rows) {
        rows = new Map(store.listDocs(split.spaceId).map((d) => [d.id, d]));
        rowsBySpace.set(split.spaceId, rows);
      }
      const row = rows.get(canonicalId);
      if (row) {
        deleted.push({ id: row.id, title: row.title, spaceId: row.spaceId, role: 'target' });
      }
    }
    if (deleted.length === 0) return null;
    return {
      deleted,
      bridges: [],
      relations: [],
      crystalsUpdated: [],
      crystalsDemoted: [],
      releasedSources: 0,
    };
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
      if (d.usageCount === 0 && (d.appearances ?? 0) === 0) neverHit += 1;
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
