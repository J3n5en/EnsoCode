import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildFrozenMemorySnapshot,
  computeSpaceActivity,
  deriveAbstractFromBody,
  deriveTitleFromBody,
  estimateTextTokens,
  extractWikiLinks,
  inferCategoryFromRelPath,
  MEMORY_V2_INDEX_FILE,
  MEMORY_V2_MAX_SNAPSHOT_LINES,
  type MemoryV2Category,
  type MemoryV2DiffOp,
  type MemoryV2DiffRecord,
  type MemoryV2Doc,
  type MemoryV2SearchHit,
  type MemoryV2Source,
  type MemoryV2SpaceSummary,
  normalizeMemoryRelPath,
  parseMemoryMarkdown,
  renderIndexMarkdown,
  serializeMemoryMarkdown,
  sortMemorySpaces,
  spaceIdToSubdir,
  subdirToSpaceId,
} from '@shared/memory/v2';
import { redactSecrets } from '@shared/redactSecrets';
import type Database from 'better-sqlite3';
import { scanMemoryInjection } from '../memory/injectionScan';
import {
  computeTermCoverage,
  detectQueryIntent,
  extractDefaultKeywords,
  parseSearchQuery,
  passesRelevanceGate,
  tokenizeForFtsIndex,
} from './fts';
import { openMemoryV2IndexDb } from './indexDb';

export interface WriteMemoryV2Input {
  spaceId: string;
  relPath: string;
  title?: string;
  abstract?: string;
  keywords?: string[];
  aliases?: string[];
  body: string;
  source?: MemoryV2Source;
  derivedFrom?: string[];
  /** true 表示用户显式主动写入，可覆盖同名墓碑；后台异步整理必须传 false（默认） */
  allowResurrect?: boolean;
  /** 写审计原因（可选） */
  now?: Date;
}

export type WriteMemoryV2Result =
  | { status: 'written'; doc: MemoryV2Doc; beforeMarkdown: string | null; afterMarkdown: string }
  | { status: 'blocked_by_tombstone'; reason: string }
  | { status: 'rejected'; reason: string };

export interface SearchMemoryV2Input {
  query: string;
  spaceIds: readonly string[];
  limit?: number;
  category?: MemoryV2Category;
  /** ISO 日期或时间戳下界（含） */
  updatedAfter?: string;
  /** ISO 日期或时间戳上界（含） */
  updatedBefore?: string;
  /** 是否在存在直接命中时做 1-hop Wiki 互链扩展（默认 true） */
  includeLinked?: boolean;
  /** 是否记录本次检索曝光计数 appearances 与 last_used_at（默认 true；只读 UI/内部去重可传 false） */
  recordAppearances?: boolean;
  /** 供单测注入的当前时间戳（毫秒），默认 Date.now() */
  nowMs?: number;
}

export interface SimilarMemoryHint {
  path: string;
  title: string;
  abstract: string;
  score: number;
}

interface DocRow {
  id: string;
  space_id: string;
  rel_path: string;
  category: string;
  title: string;
  abstract: string;
  keywords_json: string;
  aliases_json?: string;
  links_json?: string;
  body: string;
  source: string;
  derived_json: string;
  content_hash: string;
  created_at: string;
  updated_at: string;
  usage_count: number;
  appearances?: number;
  last_used_at: string | null;
}

interface SearchRow {
  id: string;
  space_id: string;
  rel_path: string;
  category: string;
  title: string;
  abstract: string;
  keywords_json: string;
  aliases_json: string;
  links_json: string;
  body: string;
  source: string;
  updated_at: string;
  usage_count: number;
  appearances: number;
  bm25_rank: number;
}

interface CachedSpaceFiles {
  profileSig: string;
  profileBody: string | null;
  indexSig: string;
  indexMarkdown: string | null;
}

interface CachedSnapshotResult {
  sig: string;
  result: { text: string; estimatedTokens: number };
}

interface LinkGraph {
  outgoing: Map<string, string[]>;
  incoming: Map<string, string[]>;
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SNAPSHOT_CACHE_ENTRIES = 32;
const RECENCY_DECAY_PARAMS: Record<MemoryV2Category, { halfLifeDays: number; floor: number }> = {
  profile: { halfLifeDays: 365, floor: 0.9 },
  preferences: { halfLifeDays: 240, floor: 0.85 },
  decisions: { halfLifeDays: 120, floor: 0.76 },
  experiences: { halfLifeDays: 60, floor: 0.7 },
  context: { halfLifeDays: 45, floor: 0.65 },
};

/** 按分类半衰期与底线计算轻量时间衰减乘子（稳定决策/偏好衰减慢，排障/上下文衰减快） */
export function computeRecencyMultiplier(
  category: MemoryV2Category,
  updatedAt: string,
  nowMs: number = Date.now()
): number {
  const updatedMs = Date.parse(updatedAt);
  if (!Number.isFinite(updatedMs)) return 1;
  const ageDays = Math.max(0, (nowMs - updatedMs) / 86_400_000);
  const { halfLifeDays, floor } = RECENCY_DECAY_PARAMS[category];
  return floor + (1 - floor) * 0.5 ** (ageDays / halfLifeDays);
}

function parseDateBoundMs(raw: string | undefined, endOfDayIfDateOnly: boolean): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized =
    endOfDayIfDateOnly && DATE_ONLY_RE.test(trimmed) ? `${trimmed}T23:59:59.999Z` : trimmed;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 归一化内容指纹：去掉空白与标点后取哈希，捕获轻微措辞改写的同一事实防删后复活 */
export function topicFingerprint(text: string): string {
  const norm = text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
  return sha256(norm);
}

function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

function statFileSig(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

function readFileIfExists(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function parseStringArrayJson(raw: string | undefined): string[] {
  if (!raw || raw === '[]') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function rowToDoc(r: DocRow): MemoryV2Doc {
  const keywords = parseStringArrayJson(r.keywords_json);
  const aliases = parseStringArrayJson(r.aliases_json);
  const links = parseStringArrayJson(r.links_json);
  const derivedFrom = parseStringArrayJson(r.derived_json);
  return {
    id: r.id,
    spaceId: r.space_id,
    relPath: r.rel_path,
    category: inferCategoryFromRelPath(r.rel_path),
    title: r.title,
    abstract: r.abstract,
    keywords,
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(links.length > 0 ? { links } : {}),
    body: r.body,
    source: (r.source as MemoryV2Source) || 'observed',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(derivedFrom.length > 0 ? { derivedFrom } : {}),
    usageCount: r.usage_count,
    appearances: r.appearances ?? 0,
    lastUsedAt: r.last_used_at,
  };
}

function dirSizeBytes(target: string): number {
  if (!fs.existsSync(target)) return 0;
  let total = 0;
  const stack = [target];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let st: fs.Stats;
    try {
      st = fs.statSync(cur);
    } catch {
      continue;
    }
    if (st.isFile()) total += st.size;
    else if (st.isDirectory()) {
      for (const name of fs.readdirSync(cur)) stack.push(path.join(cur, name));
    }
  }
  return total;
}

function buildKeywordsIndexSource(doc: {
  keywords: readonly string[];
  aliases?: readonly string[];
  abstract: string;
}): string {
  return doc.aliases && doc.aliases.length > 0
    ? `${doc.keywords.join(' ')} ${doc.aliases.join(' ')} ${doc.abstract}`
    : `${doc.keywords.join(' ')} ${doc.abstract}`;
}

/**
 * EnsoCode Memory v2 核心存储引擎：
 * - Markdown 语义目录是唯一权威数据源（用户可直接编辑、备份、审阅）；
 * - index.db 是纯可重建加速索引（FTS5 BM25 + Tombstone + Diff + 游标 + 引用/曝光统计）。
 */
export class MemoryV2Store {
  readonly rootDir: string;
  readonly db: Database.Database;
  private closed = false;
  private mutationVersion = 0;
  private linkGraph: LinkGraph | null = null;
  private readonly spaceFileCache = new Map<string, CachedSpaceFiles>();
  private readonly snapshotCache = new Map<string, CachedSnapshotResult>();
  private readonly searchStmtCache = new Map<string, Database.Statement>();

  private readonly stmts: {
    countDocs: Database.Statement;
    hasTombstones: Database.Statement;
    isTombstoned: Database.Statement;
    clearTombstones: Database.Statement;
    upsertDoc: Database.Statement;
    insertDoc: Database.Statement;
    deleteFtsByDocId: Database.Statement;
    insertFts: Database.Statement;
    selectSpaceIndexRows: Database.Statement;
    selectDocStats: Database.Statement;
    bumpUsage: Database.Statement;
    bumpAppearance: Database.Statement;
    selectDocBody: Database.Statement;
    selectDocById: Database.Statement;
    deleteDocById: Database.Statement;
    insertTombstone: Database.Statement;
    listDocsBySpace: Database.Statement;
    listDocsAll: Database.Statement;
    selectAllDocStats: Database.Statement;
    selectLinkedDocs: Database.Statement;
    insertDiff: Database.Statement;
    listDiffs: Database.Statement;
    getDiffById: Database.Statement;
    markDiffReverted: Database.Statement;
    getMeta: Database.Statement;
    setMeta: Database.Statement;
    countTombstones: Database.Statement;
  };

  private readonly upsertIndexTx: (
    doc: MemoryV2Doc,
    contentHash: string,
    titleTok: string,
    keywordsTok: string,
    bodyTok: string
  ) => void;

  private readonly deleteDocTx: (
    id: string,
    spaceId: string,
    normRel: string,
    cHash: string,
    tFp: string,
    reason: string,
    nowIso: string
  ) => void;

  private readonly bumpAppearancesTx: (ids: readonly string[], nowIso: string) => void;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
    fs.mkdirSync(this.rootDir, { recursive: true });
    this.db = openMemoryV2IndexDb(path.join(this.rootDir, 'index.db'));

    this.stmts = {
      countDocs: this.db.prepare('SELECT count(*) AS c FROM docs'),
      hasTombstones: this.db.prepare('SELECT 1 FROM tombstones LIMIT 1'),
      isTombstoned: this.db.prepare(
        `SELECT 1 FROM tombstones
         WHERE space_id = ? AND (rel_path = ? OR content_hash = ? OR topic_fingerprint = ?)
         LIMIT 1`
      ),
      clearTombstones: this.db.prepare(
        `DELETE FROM tombstones
         WHERE space_id = ? AND (rel_path = ? OR content_hash = ? OR topic_fingerprint = ?)`
      ),
      upsertDoc: this.db.prepare(
        `INSERT INTO docs (
           id, space_id, rel_path, category, title, abstract, keywords_json, aliases_json, links_json,
           body, source, derived_json, content_hash, created_at, updated_at,
           usage_count, appearances, last_used_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           category = excluded.category,
           title = excluded.title,
           abstract = excluded.abstract,
           keywords_json = excluded.keywords_json,
           aliases_json = excluded.aliases_json,
           links_json = excluded.links_json,
           body = excluded.body,
           source = excluded.source,
           derived_json = excluded.derived_json,
           content_hash = excluded.content_hash,
           updated_at = excluded.updated_at`
      ),
      insertDoc: this.db.prepare(
        `INSERT INTO docs (
           id, space_id, rel_path, category, title, abstract, keywords_json, aliases_json, links_json,
           body, source, derived_json, content_hash, created_at, updated_at,
           usage_count, appearances, last_used_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ),
      deleteFtsByDocId: this.db.prepare('DELETE FROM docs_fts WHERE doc_id = ?'),
      insertFts: this.db.prepare(
        'INSERT INTO docs_fts (doc_id, space_id, title_tok, keywords_tok, body_tok) VALUES (?, ?, ?, ?, ?)'
      ),
      selectSpaceIndexRows: this.db.prepare(
        `SELECT rel_path, category, title, abstract, updated_at, usage_count, appearances
         FROM docs WHERE space_id = ?`
      ),
      selectDocStats: this.db.prepare(
        'SELECT content_hash, usage_count, appearances, last_used_at FROM docs WHERE id = ?'
      ),
      bumpUsage: this.db.prepare(
        'UPDATE docs SET usage_count = usage_count + 1, last_used_at = ? WHERE id = ?'
      ),
      bumpAppearance: this.db.prepare(
        'UPDATE docs SET appearances = appearances + 1, last_used_at = ? WHERE id = ?'
      ),
      selectDocBody: this.db.prepare('SELECT body FROM docs WHERE id = ?'),
      selectDocById: this.db.prepare('SELECT * FROM docs WHERE id = ?'),
      deleteDocById: this.db.prepare('DELETE FROM docs WHERE id = ?'),
      insertTombstone: this.db.prepare(
        `INSERT INTO tombstones (space_id, rel_path, content_hash, topic_fingerprint, reason, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ),
      listDocsBySpace: this.db.prepare(
        'SELECT * FROM docs WHERE space_id = ? ORDER BY updated_at DESC, id ASC'
      ),
      listDocsAll: this.db.prepare(
        'SELECT * FROM docs ORDER BY space_id ASC, updated_at DESC, id ASC'
      ),
      selectAllDocStats: this.db.prepare(
        'SELECT id, usage_count, appearances, last_used_at FROM docs'
      ),
      selectLinkedDocs: this.db.prepare(
        "SELECT id, space_id, rel_path, links_json FROM docs WHERE links_json != '[]'"
      ),
      insertDiff: this.db.prepare(
        `INSERT INTO memory_diffs (id, space_id, trigger, created_at, reverted_at, summary, operations_json)
         VALUES (?, ?, ?, ?, NULL, ?, ?)`
      ),
      listDiffs: this.db.prepare('SELECT * FROM memory_diffs ORDER BY created_at DESC LIMIT ?'),
      getDiffById: this.db.prepare('SELECT * FROM memory_diffs WHERE id = ?'),
      markDiffReverted: this.db.prepare('UPDATE memory_diffs SET reverted_at = ? WHERE id = ?'),
      getMeta: this.db.prepare('SELECT value FROM meta WHERE key = ?'),
      setMeta: this.db.prepare(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      ),
      countTombstones: this.db.prepare('SELECT count(*) AS c FROM tombstones'),
    };

    const rawUpsertTx = this.db.transaction(
      (
        doc: MemoryV2Doc,
        contentHash: string,
        titleTok: string,
        keywordsTok: string,
        bodyTok: string
      ) => {
        this.stmts.upsertDoc.run(
          doc.id,
          doc.spaceId,
          doc.relPath,
          doc.category,
          doc.title,
          doc.abstract,
          JSON.stringify(doc.keywords),
          JSON.stringify(doc.aliases ?? []),
          JSON.stringify(doc.links ?? extractWikiLinks(doc.body, doc.relPath)),
          doc.body,
          doc.source,
          JSON.stringify(doc.derivedFrom ?? []),
          contentHash,
          doc.createdAt,
          doc.updatedAt,
          doc.usageCount,
          doc.appearances ?? 0,
          doc.lastUsedAt
        );
        this.stmts.deleteFtsByDocId.run(doc.id);
        this.stmts.insertFts.run(doc.id, doc.spaceId, titleTok, keywordsTok, bodyTok);
      }
    );
    this.upsertIndexTx = (doc, contentHash, titleTok, keywordsTok, bodyTok) => {
      rawUpsertTx.immediate(doc, contentHash, titleTok, keywordsTok, bodyTok);
    };

    const rawDeleteTx = this.db.transaction(
      (
        id: string,
        spaceId: string,
        normRel: string,
        cHash: string,
        tFp: string,
        reason: string,
        nowIso: string
      ) => {
        this.stmts.deleteDocById.run(id);
        this.stmts.deleteFtsByDocId.run(id);
        this.stmts.insertTombstone.run(spaceId, normRel, cHash, tFp, reason, nowIso);
      }
    );
    this.deleteDocTx = (id, spaceId, normRel, cHash, tFp, reason, nowIso) => {
      rawDeleteTx.immediate(id, spaceId, normRel, cHash, tFp, reason, nowIso);
    };

    const rawBumpAppearancesTx = this.db.transaction((ids: readonly string[], nowIso: string) => {
      for (let i = 0; i < ids.length; i++) {
        this.stmts.bumpAppearance.run(nowIso, ids[i]);
      }
    });
    this.bumpAppearancesTx = (ids, nowIso) => {
      rawBumpAppearancesTx.immediate(ids, nowIso);
    };

    // 若磁盘已有 .md 而索引表为空（例如用户删掉 index.db 重建），自动 100ms 恢复
    const countRow = this.stmts.countDocs.get() as { c: number };
    if (countRow.c === 0) {
      this.rebuildIndexFromDisk();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.spaceFileCache.clear();
    this.snapshotCache.clear();
    this.searchStmtCache.clear();
    this.linkGraph = null;
    this.db.close();
  }

  private invalidateCaches(spaceId?: string): void {
    this.mutationVersion += 1;
    this.linkGraph = null;
    this.snapshotCache.clear();
    if (spaceId) {
      this.spaceFileCache.delete(spaceId);
    } else {
      this.spaceFileCache.clear();
    }
  }

  private resolveSpaceDir(spaceId: string): string {
    const sub = spaceIdToSubdir(spaceId);
    if (!sub) throw new Error(`invalid memory spaceId: ${spaceId}`);
    const full = path.resolve(this.rootDir, sub);
    if (!full.startsWith(`${this.rootDir}${path.sep}`)) {
      throw new Error(`space path escapes root: ${spaceId}`);
    }
    return full;
  }

  private resolveDocPath(spaceId: string, relPath: string): { absPath: string; normRel: string } {
    const normRel = normalizeMemoryRelPath(relPath);
    if (!normRel) throw new Error(`invalid memory relative path: ${relPath}`);
    const spaceDir = this.resolveSpaceDir(spaceId);
    const absPath = path.resolve(spaceDir, normRel);
    if (!absPath.startsWith(`${spaceDir}${path.sep}`)) {
      throw new Error(`doc path escapes space root: ${relPath}`);
    }
    return { absPath, normRel };
  }

  /** 判断指定空间与相对路径对应的 Markdown 文件是否已在磁盘存在 */
  docExists(spaceId: string, relPath: string): boolean {
    try {
      const { absPath } = this.resolveDocPath(spaceId, relPath);
      return fs.existsSync(absPath);
    } catch {
      return false;
    }
  }

  /** 判断某条写入是否命中 Tombstone（按路径 / 精确内容哈希 / 归一化指纹） */
  isBlockedByTombstone(spaceId: string, relPath: string, body: string): boolean {
    if (!this.stmts.hasTombstones.get()) return false;
    const cHash = sha256(body.trim());
    const tFp = topicFingerprint(body);
    const hit = this.stmts.isTombstoned.get(spaceId, relPath, cHash, tFp);
    return Boolean(hit);
  }

  private clearMatchingTombstones(spaceId: string, relPath: string, body: string): void {
    if (!this.stmts.hasTombstones.get()) return;
    const cHash = sha256(body.trim());
    const tFp = topicFingerprint(body);
    this.stmts.clearTombstones.run(spaceId, relPath, cHash, tFp);
  }

  private upsertIndexRow(doc: MemoryV2Doc): void {
    const contentHash = sha256(doc.body.trim());
    const titleTok = tokenizeForFtsIndex(doc.title);
    const keywordsTok = tokenizeForFtsIndex(buildKeywordsIndexSource(doc));
    const bodyTok = tokenizeForFtsIndex(doc.body);
    this.upsertIndexTx(doc, contentHash, titleTok, keywordsTok, bodyTok);
  }

  /** 1ms 纯模板重渲染空间根目录 INDEX.md */
  refreshSpaceIndex(spaceId: string): string {
    const spaceDir = this.resolveSpaceDir(spaceId);
    const rows = this.stmts.selectSpaceIndexRows.all(spaceId) as {
      rel_path: string;
      category: string;
      title: string;
      abstract: string;
      updated_at: string;
      usage_count: number;
      appearances: number;
    }[];
    const entries = rows.map((r) => ({
      relPath: r.rel_path,
      category: inferCategoryFromRelPath(r.rel_path),
      title: r.title,
      abstract: r.abstract,
      updatedAt: r.updated_at,
      usageCount: r.usage_count,
      appearances: r.appearances ?? 0,
    }));
    const md = renderIndexMarkdown(spaceId, entries);
    if (entries.length > 0 || fs.existsSync(spaceDir)) {
      writeFileAtomic(path.join(spaceDir, MEMORY_V2_INDEX_FILE), md);
    }
    this.invalidateCaches(spaceId);
    return md;
  }

  /**
   * 同步写入或原地更新一篇记忆文档：
   * - 脱敏 + Prompt 注入扫描 + Tombstone 防复活；
   * - 原子写盘 + 1ms 刷新 INDEX.md + 同步更新 FTS5。
   */
  writeDoc(input: WriteMemoryV2Input): WriteMemoryV2Result {
    const rawBody = input.body.trim();
    if (!rawBody) return { status: 'rejected', reason: 'Memory content cannot be empty.' };

    let absPath: string;
    let normRel: string;
    try {
      ({ absPath, normRel } = this.resolveDocPath(input.spaceId, input.relPath));
    } catch (error) {
      return {
        status: 'rejected',
        reason: error instanceof Error ? error.message : 'Invalid memory path.',
      };
    }

    const safeBody = redactSecrets(rawBody);
    const safeTitle = redactSecrets(
      (input.title ?? '').trim() || deriveTitleFromBody(safeBody, normRel)
    );
    const safeAbstract = redactSecrets(
      (input.abstract ?? '').trim() || deriveAbstractFromBody(safeBody, safeTitle)
    );

    if (scanMemoryInjection(`${safeTitle}\n${safeAbstract}\n${safeBody}`).length > 0) {
      return { status: 'rejected', reason: 'Rejected due to suspected prompt injection content.' };
    }

    const allowResurrect = input.allowResurrect === true;
    if (!allowResurrect && this.isBlockedByTombstone(input.spaceId, normRel, safeBody)) {
      return {
        status: 'blocked_by_tombstone',
        reason: 'Memory was explicitly deleted and is blocked from background write-back.',
      };
    }
    if (allowResurrect) {
      this.clearMatchingTombstones(input.spaceId, normRel, safeBody);
    }

    const nowIso = (input.now ?? new Date()).toISOString();
    const beforeMarkdown = readFileIfExists(absPath);
    const prevParsed = beforeMarkdown ? parseMemoryMarkdown(beforeMarkdown, normRel, nowIso) : null;

    const keywords =
      input.keywords && input.keywords.length > 0
        ? input.keywords
        : prevParsed?.frontmatter.keywords.length
          ? prevParsed.frontmatter.keywords
          : extractDefaultKeywords(safeTitle, safeBody);

    const rawAliases =
      input.aliases !== undefined
        ? input.aliases.map((a) => redactSecrets(a.trim())).filter(Boolean)
        : (prevParsed?.frontmatter.aliases ?? []);
    const aliases = [...new Set(rawAliases)];

    const mergedDerived = [
      ...new Set([...(prevParsed?.frontmatter.derivedFrom ?? []), ...(input.derivedFrom ?? [])]),
    ];

    const frontmatter = {
      title: safeTitle,
      abstract: safeAbstract,
      keywords,
      ...(aliases.length > 0 ? { aliases } : {}),
      source: input.source ?? prevParsed?.frontmatter.source ?? 'observed',
      createdAt: prevParsed?.frontmatter.createdAt ?? nowIso,
      updatedAt: nowIso,
      ...(mergedDerived.length > 0 ? { derivedFrom: mergedDerived } : {}),
    };

    const afterMarkdown = serializeMemoryMarkdown(frontmatter, safeBody);
    writeFileAtomic(absPath, afterMarkdown);

    const id = `${input.spaceId}/${normRel}`;
    const existingRow = this.stmts.selectDocStats.get(id) as
      | {
          content_hash: string;
          usage_count: number;
          appearances: number;
          last_used_at: string | null;
        }
      | undefined;

    const links = extractWikiLinks(safeBody, normRel);
    const doc: MemoryV2Doc = {
      id,
      spaceId: input.spaceId,
      relPath: normRel,
      category: inferCategoryFromRelPath(normRel),
      title: frontmatter.title,
      abstract: frontmatter.abstract,
      keywords: frontmatter.keywords,
      ...(aliases.length > 0 ? { aliases } : {}),
      ...(links.length > 0 ? { links } : {}),
      body: safeBody,
      source: frontmatter.source,
      createdAt: frontmatter.createdAt,
      updatedAt: frontmatter.updatedAt,
      ...(frontmatter.derivedFrom ? { derivedFrom: frontmatter.derivedFrom } : {}),
      usageCount: existingRow?.usage_count ?? 0,
      appearances: existingRow?.appearances ?? 0,
      lastUsedAt: existingRow?.last_used_at ?? null,
    };

    this.upsertIndexRow(doc);
    this.refreshSpaceIndex(input.spaceId);
    return { status: 'written', doc, beforeMarkdown, afterMarkdown };
  }

  /** 用户在双栏记忆本里直接编辑完整 Markdown（含 frontmatter 或纯正文） */
  writeRawMarkdown(spaceId: string, relPath: string, rawMarkdown: string): WriteMemoryV2Result {
    const parsed = parseMemoryMarkdown(rawMarkdown, relPath);
    return this.writeDoc({
      spaceId,
      relPath,
      title: parsed.frontmatter.title,
      abstract: parsed.frontmatter.abstract,
      keywords: parsed.frontmatter.keywords,
      aliases: parsed.frontmatter.aliases,
      body: parsed.body,
      source: 'user_stated',
      derivedFrom: parsed.frontmatter.derivedFrom,
      allowResurrect: true,
    });
  }

  /** 读取单篇记忆（从磁盘权威文件读，若磁盘曾被外部编辑器改动则顺手同步索引） */
  readDoc(
    spaceId: string,
    relPath: string,
    opts: { recordUsage?: boolean } = {}
  ): MemoryV2Doc | null {
    let absPath: string;
    let normRel: string;
    try {
      ({ absPath, normRel } = this.resolveDocPath(spaceId, relPath));
    } catch {
      return null;
    }
    const raw = readFileIfExists(absPath);
    if (raw === null) return null;
    const st = fs.statSync(absPath);
    const parsed = parseMemoryMarkdown(raw, normRel, st.mtime.toISOString());
    const id = `${spaceId}/${normRel}`;

    const row = this.stmts.selectDocStats.get(id) as
      | {
          content_hash: string;
          usage_count: number;
          appearances: number;
          last_used_at: string | null;
        }
      | undefined;

    let usageCount = row?.usage_count ?? 0;
    const appearances = row?.appearances ?? 0;
    let lastUsedAt = row?.last_used_at ?? null;

    const links = extractWikiLinks(parsed.body, normRel);
    const aliases = parsed.frontmatter.aliases;
    const doc: MemoryV2Doc = {
      id,
      spaceId,
      relPath: normRel,
      category: inferCategoryFromRelPath(normRel),
      title: parsed.frontmatter.title,
      abstract: parsed.frontmatter.abstract,
      keywords: parsed.frontmatter.keywords,
      ...(aliases && aliases.length > 0 ? { aliases } : {}),
      ...(links.length > 0 ? { links } : {}),
      body: parsed.body,
      source: parsed.frontmatter.source,
      createdAt: parsed.frontmatter.createdAt,
      updatedAt: parsed.frontmatter.updatedAt,
      ...(parsed.frontmatter.derivedFrom ? { derivedFrom: parsed.frontmatter.derivedFrom } : {}),
      usageCount,
      appearances,
      lastUsedAt,
    };

    const diskHash = sha256(doc.body.trim());
    if (!row || row.content_hash !== diskHash) {
      this.upsertIndexRow(doc);
      this.invalidateCaches(spaceId);
    }

    if (opts.recordUsage) {
      const nowIso = new Date().toISOString();
      usageCount += 1;
      lastUsedAt = nowIso;
      this.stmts.bumpUsage.run(nowIso, id);
      doc.usageCount = usageCount;
      doc.lastUsedAt = lastUsedAt;
    }

    return doc;
  }

  /** 按逻辑 id (`${spaceId}/${relPath}`) 读取 */
  readDocById(id: string, opts: { recordUsage?: boolean } = {}): MemoryV2Doc | null {
    const split = splitDocId(id);
    if (!split) return null;
    return this.readDoc(split.spaceId, split.relPath, opts);
  }

  /**
   * 同步删除文档并写入 Tombstone：
   * 1. 立即移除磁盘 .md 与 FTS5/docs 索引；
   * 2. 写入 tombstones 表阻断后台异步任务复活；
   * 3. 1ms 重刷新 INDEX.md。
   */
  deleteDoc(
    spaceId: string,
    relPath: string,
    reason = 'user_delete'
  ): { deleted: boolean; beforeMarkdown: string | null } {
    let absPath: string;
    let normRel: string;
    try {
      ({ absPath, normRel } = this.resolveDocPath(spaceId, relPath));
    } catch {
      return { deleted: false, beforeMarkdown: null };
    }

    const id = `${spaceId}/${normRel}`;
    const beforeMarkdown = readFileIfExists(absPath);
    const existedOnDisk = beforeMarkdown !== null;
    const parsed = beforeMarkdown ? parseMemoryMarkdown(beforeMarkdown, normRel) : null;
    const row = this.stmts.selectDocBody.get(id) as { body: string } | undefined;
    const bodyText = parsed?.body ?? row?.body ?? '';

    if (!existedOnDisk && !row) return { deleted: false, beforeMarkdown: null };

    if (existedOnDisk) {
      try {
        fs.unlinkSync(absPath);
      } catch {}
    }

    const nowIso = new Date().toISOString();
    this.deleteDocTx(
      id,
      spaceId,
      normRel,
      sha256(bodyText.trim()),
      topicFingerprint(bodyText),
      reason,
      nowIso
    );

    this.refreshSpaceIndex(spaceId);
    return { deleted: true, beforeMarkdown };
  }

  deleteDocById(
    id: string,
    reason = 'user_delete'
  ): { deleted: boolean; beforeMarkdown: string | null } {
    const split = splitDocId(id);
    if (!split) return { deleted: false, beforeMarkdown: null };
    return this.deleteDoc(split.spaceId, split.relPath, reason);
  }

  private getSearchStatement(spaceCount: number, hasCategory: boolean): Database.Statement {
    const key = `${spaceCount}:${hasCategory ? 1 : 0}`;
    let stmt = this.searchStmtCache.get(key);
    if (!stmt) {
      const placeholders = Array.from({ length: spaceCount }, () => '?').join(',');
      const categoryClause = hasCategory ? ' AND d.category = ?' : '';
      stmt = this.db.prepare(
        `SELECT d.id, d.space_id, d.rel_path, d.category, d.title, d.abstract,
                d.keywords_json, d.aliases_json, d.links_json, d.body, d.source,
                d.updated_at, d.usage_count, d.appearances,
                bm25(docs_fts, 4.0, 3.0, 1.0) AS bm25_rank
         FROM docs_fts
         JOIN docs d ON d.id = docs_fts.doc_id
         WHERE docs_fts MATCH ? AND docs_fts.space_id IN (${placeholders})${categoryClause}
         ORDER BY bm25_rank ASC, d.updated_at DESC
         LIMIT ?`
      );
      this.searchStmtCache.set(key, stmt);
    }
    return stmt;
  }

  private getLinkGraph(): LinkGraph {
    if (this.linkGraph) return this.linkGraph;
    const outgoing = new Map<string, string[]>();
    const incoming = new Map<string, string[]>();
    const rows = this.stmts.selectLinkedDocs.all() as {
      id: string;
      space_id: string;
      rel_path: string;
      links_json: string;
    }[];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const links = parseStringArrayJson(r.links_json);
      if (links.length === 0) continue;
      const targets: string[] = [];
      for (let j = 0; j < links.length; j++) {
        const targetId = `${r.space_id}/${links[j]}`;
        if (targetId === r.id) continue;
        targets.push(targetId);
        let rev = incoming.get(targetId);
        if (!rev) {
          rev = [];
          incoming.set(targetId, rev);
        }
        rev.push(r.id);
      }
      if (targets.length > 0) outgoing.set(r.id, targets);
    }
    this.linkGraph = { outgoing, incoming };
    return this.linkGraph;
  }

  /**
   * 毫秒级双语 FTS5 BM25 检索 + 覆盖度门控 + 分类时间衰减 + 零成本意图加权 + 1-hop Wiki 互链召回。
   * 无关查询干净返回空数组，绝不硬凑垃圾。
   */
  search(input: SearchMemoryV2Input): MemoryV2SearchHit[] {
    const limit = Math.max(1, Math.min(50, input.limit ?? 10));
    if (!input.query.trim() || input.spaceIds.length === 0) return [];

    const parsed = parseSearchQuery(input.query);
    if (!parsed.ftsMatch) return [];

    const afterMs = parseDateBoundMs(input.updatedAfter, false);
    const beforeMs = parseDateBoundMs(input.updatedBefore, true);
    const nowMs = input.nowMs ?? Date.now();
    const hasCategory = Boolean(input.category);
    const pool = Math.max(limit * 4, 30);

    let rows: SearchRow[] = [];
    try {
      const stmt = this.getSearchStatement(input.spaceIds.length, hasCategory);
      rows = (
        hasCategory
          ? stmt.all(parsed.ftsMatch, ...input.spaceIds, input.category, pool)
          : stmt.all(parsed.ftsMatch, ...input.spaceIds, pool)
      ) as SearchRow[];
    } catch {
      return [];
    }

    if (rows.length === 0) return [];

    const intent = detectQueryIntent(input.query);
    const directHits: MemoryV2SearchHit[] = [];

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (afterMs !== null || beforeMs !== null) {
        const updatedMs = Date.parse(r.updated_at);
        if (!Number.isFinite(updatedMs)) continue;
        if (afterMs !== null && updatedMs < afterMs) continue;
        if (beforeMs !== null && updatedMs > beforeMs) continue;
      }

      const keywords = parseStringArrayJson(r.keywords_json);
      const aliases = parseStringArrayJson(r.aliases_json);
      const headerTextLower =
        aliases.length > 0
          ? `${r.title}\n${r.abstract}\n${keywords.join(' ')}\n${aliases.join(' ')}`.toLowerCase()
          : `${r.title}\n${r.abstract}\n${keywords.join(' ')}`.toLowerCase();
      const haystack = `${headerTextLower}\n${r.body.toLowerCase()}`;

      const gate = passesRelevanceGate(parsed.substantiveTerms, haystack);
      if (!gate.pass) continue;

      const headerCov = computeTermCoverage(parsed.substantiveTerms, headerTextLower).coverage;
      const category = inferCategoryFromRelPath(r.rel_path);
      const bm25Score = 1 + Math.max(0, -r.bm25_rank);
      const lexicalFactor = 0.35 + gate.coverage * 1.15 + headerCov * 0.5;
      const effectiveHits = r.usage_count + (r.appearances ?? 0) * 0.5;
      const usageBoost = 1 + Math.min(0.18, Math.log1p(effectiveHits) * 0.055);
      const recency = computeRecencyMultiplier(category, r.updated_at, nowMs);
      const intentMult = intent.categories.includes(category) ? intent.boost : 1;
      const score = bm25Score * lexicalFactor * usageBoost * recency * intentMult;

      directHits.push({
        id: r.id,
        spaceId: r.space_id,
        relPath: r.rel_path,
        category,
        title: r.title,
        abstract: r.abstract,
        body: r.body,
        keywords,
        source: (r.source as MemoryV2Source) || 'observed',
        updatedAt: r.updated_at,
        score,
      });
    }

    if (directHits.length === 0) return [];

    directHits.sort(
      (a, b) =>
        b.score - a.score ||
        (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0) ||
        a.id.localeCompare(b.id)
    );

    // 1-hop Wiki 互链召回（仅在 directHits > 0 时触发，100% 保持无关查询拒答率）
    const linkedHits: MemoryV2SearchHit[] = [];
    const graph = this.getLinkGraph();
    if (graph.outgoing.size > 0 || graph.incoming.size > 0) {
      const allowedSpaces = new Set(input.spaceIds);
      const directById = new Map<string, MemoryV2SearchHit>();
      for (let i = 0; i < directHits.length; i++) {
        directById.set(directHits[i].id, directHits[i]);
      }

      const candidateSeeds = new Map<string, { score: number; relPath: string; row: DocRow }>();
      const fetchedNeighbors = new Map<string, DocRow | null>();
      const seedLimit = Math.min(3, directHits.length);

      for (let i = 0; i < directHits.length; i++) {
        const hit = directHits[i];
        const outIds = graph.outgoing.get(hit.id);
        const inIds = graph.incoming.get(hit.id);
        if (!outIds && !inIds) continue;

        const neighborIds = new Set<string>();
        if (outIds) for (const id of outIds) neighborIds.add(id);
        if (inIds) for (const id of inIds) neighborIds.add(id);

        const related: string[] = [];
        for (const neighborId of neighborIds) {
          const existingDirect = directById.get(neighborId);
          if (existingDirect) {
            related.push(existingDirect.relPath);
            if (i < seedLimit && existingDirect.score < hit.score) {
              existingDirect.score *= 1.06;
            }
            continue;
          }
          const split = splitDocId(neighborId);
          if (!split || !allowedSpaces.has(split.spaceId)) continue;
          let neighborRow = fetchedNeighbors.get(neighborId);
          if (neighborRow === undefined) {
            neighborRow = (this.stmts.selectDocById.get(neighborId) as DocRow | undefined) ?? null;
            fetchedNeighbors.set(neighborId, neighborRow);
          }
          if (!neighborRow) continue;
          related.push(neighborRow.rel_path);

          if (i < seedLimit && input.includeLinked !== false) {
            const prev = candidateSeeds.get(neighborId);
            if (!prev || hit.score > prev.score) {
              candidateSeeds.set(neighborId, {
                score: hit.score,
                relPath: hit.relPath,
                row: neighborRow,
              });
            }
          }
        }
        if (related.length > 0) {
          hit.relatedPaths = related;
        }
      }

      if (input.includeLinked !== false && candidateSeeds.size > 0) {
        const minDirectScore = directHits[directHits.length - 1].score;
        for (const [, seed] of candidateSeeds) {
          const row = seed.row;
          const category = inferCategoryFromRelPath(row.rel_path);
          if (input.category && category !== input.category) continue;
          if (afterMs !== null || beforeMs !== null) {
            const updatedMs = Date.parse(row.updated_at);
            if (!Number.isFinite(updatedMs)) continue;
            if (afterMs !== null && updatedMs < afterMs) continue;
            if (beforeMs !== null && updatedMs > beforeMs) continue;
          }

          const keywords = parseStringArrayJson(row.keywords_json);
          const aliases = parseStringArrayJson(row.aliases_json);
          const haystack =
            aliases.length > 0
              ? `${row.title}\n${row.abstract}\n${keywords.join(' ')}\n${aliases.join(' ')}\n${row.body}`.toLowerCase()
              : `${row.title}\n${row.abstract}\n${keywords.join(' ')}\n${row.body}`.toLowerCase();
          const { coverage } = computeTermCoverage(parsed.substantiveTerms, haystack);
          const recency = computeRecencyMultiplier(category, row.updated_at, nowMs);
          const intentMult = intent.categories.includes(category) ? intent.boost : 1;
          const rawLinkedScore = seed.score * (0.45 + 0.25 * coverage) * recency * intentMult;
          const score = Math.min(rawLinkedScore, minDirectScore * 0.92, seed.score * 0.82);

          linkedHits.push({
            id: row.id,
            spaceId: row.space_id,
            relPath: row.rel_path,
            category,
            title: row.title,
            abstract: row.abstract,
            body: row.body,
            keywords,
            source: (row.source as MemoryV2Source) || 'observed',
            updatedAt: row.updated_at,
            score,
            linkedFrom: seed.relPath,
          });
        }
        linkedHits.sort(
          (a, b) =>
            b.score - a.score ||
            (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0) ||
            a.id.localeCompare(b.id)
        );
      }

      // 若有直接命中因互链佐证略微提分，保持降序一致
      directHits.sort(
        (a, b) =>
          b.score - a.score ||
          (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0) ||
          a.id.localeCompare(b.id)
      );
    }

    const result =
      linkedHits.length > 0
        ? [...directHits, ...linkedHits].slice(0, limit)
        : directHits.slice(0, limit);

    if (input.recordAppearances !== false && result.length > 0) {
      const nowIso = new Date(nowMs).toISOString();
      if (result.length === 1) {
        this.stmts.bumpAppearance.run(nowIso, result[0].id);
      } else {
        this.bumpAppearancesTx(
          result.map((h) => h.id),
          nowIso
        );
      }
    }

    return result;
  }

  /**
   * 写入前毫秒级同主题/去重探测（无最小字数门槛，覆盖 <100 字短决策）。
   * 返回同空间已有高度相似的笔记提示，便于 Agent 就地合并更新。
   */
  findSimilarDocs(input: {
    spaceId: string;
    excludeRelPath?: string;
    title?: string;
    abstract?: string;
    keywords?: readonly string[];
    aliases?: readonly string[];
    body?: string;
    limit?: number;
  }): SimilarMemoryHint[] {
    const limit = Math.max(1, Math.min(5, input.limit ?? 3));
    const parts: string[] = [];
    if (input.title?.trim()) parts.push(input.title.trim());
    if (input.keywords && input.keywords.length > 0) parts.push(input.keywords.join(' '));
    if (input.aliases && input.aliases.length > 0) parts.push(input.aliases.join(' '));
    const coreQuery = parts.join(' ').trim();
    const coreParsed = coreQuery ? parseSearchQuery(coreQuery) : null;
    if (!coreParsed || coreParsed.substantiveTerms.length < 3) {
      if (input.abstract?.trim()) parts.push(input.abstract.trim());
      else if (input.body?.trim()) parts.push(input.body.trim().slice(0, 120));
    }
    const query = parts.join(' ').trim();
    if (!query) return [];

    const excludeNorm = input.excludeRelPath ? normalizeMemoryRelPath(input.excludeRelPath) : null;
    const hits = this.search({
      query,
      spaceIds: [input.spaceId],
      limit: limit + 2,
      includeLinked: false,
      recordAppearances: false,
    });

    const out: SimilarMemoryHint[] = [];
    for (let i = 0; i < hits.length && out.length < limit; i++) {
      const h = hits[i];
      if (excludeNorm && h.relPath === excludeNorm) continue;
      out.push({
        path: h.relPath,
        title: h.title,
        abstract: h.abstract,
        score: Number(h.score.toFixed(3)),
      });
    }
    return out;
  }

  /** 会话启动热前缀（Frozen Snapshot）：带磁盘 stat 校验的内存缓存，未变更时零磁盘读取 */
  getHotSnapshot(
    spaces: readonly { spaceId: string; label?: string }[],
    maxLines = MEMORY_V2_MAX_SNAPSHOT_LINES
  ): { text: string; estimatedTokens: number } {
    const sigParts: string[] = [String(this.mutationVersion), String(maxLines)];
    const inputs: {
      spaceId: string;
      label: string;
      profileBody?: string | null;
      indexMarkdown?: string | null;
    }[] = new Array(spaces.length);

    for (let i = 0; i < spaces.length; i++) {
      const sp = spaces[i];
      const label = sp.label ?? sp.spaceId;
      let spaceDir: string;
      try {
        spaceDir = this.resolveSpaceDir(sp.spaceId);
      } catch {
        sigParts.push(`${sp.spaceId}:${label}:invalid`);
        inputs[i] = { spaceId: sp.spaceId, label };
        continue;
      }

      const profileFile = path.join(spaceDir, 'profile.md');
      const indexFile = path.join(spaceDir, MEMORY_V2_INDEX_FILE);
      const profileSig = statFileSig(profileFile);
      const indexSig = statFileSig(indexFile);
      sigParts.push(`${sp.spaceId}:${label}:${profileSig}:${indexSig}`);

      let cached = this.spaceFileCache.get(sp.spaceId);
      if (!cached || cached.profileSig !== profileSig || cached.indexSig !== indexSig) {
        const profileRaw = profileSig ? readFileIfExists(profileFile) : null;
        const profileBody =
          profileRaw !== null ? parseMemoryMarkdown(profileRaw, 'profile.md').body : null;
        const indexMarkdown = indexSig ? readFileIfExists(indexFile) : null;
        cached = { profileSig, profileBody, indexSig, indexMarkdown };
        this.spaceFileCache.set(sp.spaceId, cached);
      }

      inputs[i] = {
        spaceId: sp.spaceId,
        label,
        profileBody: cached.profileBody,
        indexMarkdown: cached.indexMarkdown,
      };
    }

    const cacheKey = `${maxLines}:${spaces.map((s) => `${s.spaceId}=${s.label ?? s.spaceId}`).join(',')}`;
    const fullSig = sigParts.join('|');
    const cachedSnap = this.snapshotCache.get(cacheKey);
    if (cachedSnap && cachedSnap.sig === fullSig) {
      return cachedSnap.result;
    }

    const text = buildFrozenMemorySnapshot(inputs, maxLines);
    const result = { text, estimatedTokens: text ? estimateTextTokens(text) : 0 };
    if (this.snapshotCache.size >= MAX_SNAPSHOT_CACHE_ENTRIES) {
      this.snapshotCache.clear();
    }
    this.snapshotCache.set(cacheKey, { sig: fullSig, result });
    return result;
  }

  listDocs(spaceId?: string): MemoryV2Doc[] {
    const rows = spaceId
      ? (this.stmts.listDocsBySpace.all(spaceId) as DocRow[])
      : (this.stmts.listDocsAll.all() as DocRow[]);
    return rows.map(rowToDoc);
  }

  listSpaces(labeler: (spaceId: string) => string = (s) => s): MemoryV2SpaceSummary[] {
    const all = this.listDocs();
    const bySpace = new Map<string, MemoryV2Doc[]>();
    for (const d of all) {
      const list = bySpace.get(d.spaceId) ?? [];
      list.push(d);
      bySpace.set(d.spaceId, list);
    }
    const spaces: MemoryV2SpaceSummary[] = [];
    for (const [spaceId, docs] of bySpace) {
      const kind =
        spaceId === 'global'
          ? 'global'
          : spaceId.startsWith('proj:') || spaceId.startsWith('project:')
            ? 'project'
            : spaceId.startsWith('bot:')
              ? 'bot'
              : 'chat';
      const activity = computeSpaceActivity(docs);
      spaces.push({
        spaceId,
        label: labeler(spaceId),
        kind,
        docCount: docs.length,
        totalUsage: activity.totalUsage,
        lastActiveAt: activity.lastActiveAt,
        activityScore: activity.activityScore,
        docs: docs.map((d) => ({
          id: d.id,
          relPath: d.relPath,
          category: d.category,
          title: d.title,
          abstract: d.abstract,
          keywords: d.keywords,
          ...(d.aliases && d.aliases.length > 0 ? { aliases: d.aliases } : {}),
          ...(d.links && d.links.length > 0 ? { links: d.links } : {}),
          source: d.source,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
          lastUsedAt: d.lastUsedAt,
          usageCount: d.usageCount,
          appearances: d.appearances ?? 0,
          derivedFrom: d.derivedFrom,
        })),
      });
    }
    return sortMemorySpaces(spaces, 'activity');
  }

  /** 扫描磁盘全部 .md，100ms 无损重建 docs + docs_fts + INDEX.md */
  rebuildIndexFromDisk(): { indexed: number; spaces: number } {
    const foundSpaces = new Set<string>();
    const discovered: MemoryV2Doc[] = [];

    const scanSpace = (spaceId: string, spaceDir: string) => {
      if (!fs.existsSync(spaceDir)) return;
      foundSpaces.add(spaceId);
      const walk = (dir: string, prefix: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name.startsWith('.')) continue;
          const full = path.join(dir, entry.name);
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            walk(full, rel);
          } else if (entry.isFile() && entry.name.endsWith('.md')) {
            if (rel.toLowerCase() === MEMORY_V2_INDEX_FILE.toLowerCase()) continue;
            const normRel = normalizeMemoryRelPath(rel);
            if (!normRel) continue;
            const raw = fs.readFileSync(full, 'utf8');
            const st = fs.statSync(full);
            const parsed = parseMemoryMarkdown(raw, normRel, st.mtime.toISOString());
            const links = extractWikiLinks(parsed.body, normRel);
            const aliases = parsed.frontmatter.aliases;
            const id = `${spaceId}/${normRel}`;
            discovered.push({
              id,
              spaceId,
              relPath: normRel,
              category: inferCategoryFromRelPath(normRel),
              title: parsed.frontmatter.title,
              abstract: parsed.frontmatter.abstract,
              keywords: parsed.frontmatter.keywords,
              ...(aliases && aliases.length > 0 ? { aliases } : {}),
              ...(links.length > 0 ? { links } : {}),
              body: parsed.body,
              source: parsed.frontmatter.source,
              createdAt: parsed.frontmatter.createdAt,
              updatedAt: parsed.frontmatter.updatedAt,
              ...(parsed.frontmatter.derivedFrom
                ? { derivedFrom: parsed.frontmatter.derivedFrom }
                : {}),
              usageCount: 0,
              appearances: 0,
              lastUsedAt: null,
            });
          }
        }
      };
      walk(spaceDir, '');
    };

    // global/
    const globalDir = path.join(this.rootDir, 'global');
    if (fs.existsSync(globalDir)) scanSpace('global', globalDir);

    // projects/*, bots/*, chats/*
    for (const group of ['projects', 'bots', 'chats']) {
      const groupDir = path.join(this.rootDir, group);
      if (!fs.existsSync(groupDir)) continue;
      for (const entry of fs.readdirSync(groupDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const sp = subdirToSpaceId(`${group}/${entry.name}`);
        if (sp) scanSpace(sp, path.join(groupDir, entry.name));
      }
    }

    // 保留旧使用频次与曝光计数
    const prevUsage = new Map<
      string,
      { count: number; appearances: number; last: string | null }
    >();
    for (const r of this.stmts.selectAllDocStats.all() as {
      id: string;
      usage_count: number;
      appearances: number;
      last_used_at: string | null;
    }[]) {
      prevUsage.set(r.id, {
        count: r.usage_count,
        appearances: r.appearances ?? 0,
        last: r.last_used_at,
      });
    }

    this.db
      .transaction(() => {
        this.db.exec('DELETE FROM docs; DELETE FROM docs_fts;');
        for (let i = 0; i < discovered.length; i++) {
          const doc = discovered[i];
          const prev = prevUsage.get(doc.id);
          if (prev) {
            doc.usageCount = prev.count;
            doc.appearances = prev.appearances;
            doc.lastUsedAt = prev.last;
          }
          const contentHash = sha256(doc.body.trim());
          this.stmts.insertDoc.run(
            doc.id,
            doc.spaceId,
            doc.relPath,
            doc.category,
            doc.title,
            doc.abstract,
            JSON.stringify(doc.keywords),
            JSON.stringify(doc.aliases ?? []),
            JSON.stringify(doc.links ?? extractWikiLinks(doc.body, doc.relPath)),
            doc.body,
            doc.source,
            JSON.stringify(doc.derivedFrom ?? []),
            contentHash,
            doc.createdAt,
            doc.updatedAt,
            doc.usageCount,
            doc.appearances ?? 0,
            doc.lastUsedAt
          );
          this.stmts.insertFts.run(
            doc.id,
            doc.spaceId,
            tokenizeForFtsIndex(doc.title),
            tokenizeForFtsIndex(buildKeywordsIndexSource(doc)),
            tokenizeForFtsIndex(doc.body)
          );
        }
      })
      .immediate();

    this.invalidateCaches();
    for (const sp of foundSpaces) {
      this.refreshSpaceIndex(sp);
    }

    return { indexed: discovered.length, spaces: foundSpaces.size };
  }

  // ---------------------------------------------------------------------------
  // Diff 审计与一键撤销 + Meta + Stats
  // ---------------------------------------------------------------------------

  recordDiff(input: {
    spaceId: string;
    trigger: MemoryV2DiffRecord['trigger'];
    summary: string;
    operations: MemoryV2DiffOp[];
  }): MemoryV2DiffRecord {
    const record: MemoryV2DiffRecord = {
      id: randomUUID(),
      spaceId: input.spaceId,
      trigger: input.trigger,
      createdAt: new Date().toISOString(),
      revertedAt: null,
      summary: input.summary,
      operations: input.operations,
    };
    this.stmts.insertDiff.run(
      record.id,
      record.spaceId,
      record.trigger,
      record.createdAt,
      record.summary,
      JSON.stringify(record.operations)
    );
    return record;
  }

  listDiffs(limit = 20): MemoryV2DiffRecord[] {
    const rows = this.stmts.listDiffs.all(limit) as {
      id: string;
      space_id: string;
      trigger: MemoryV2DiffRecord['trigger'];
      created_at: string;
      reverted_at: string | null;
      summary: string;
      operations_json: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      spaceId: r.space_id,
      trigger: r.trigger,
      createdAt: r.created_at,
      revertedAt: r.reverted_at,
      summary: r.summary,
      operations: (() => {
        try {
          const parsed = JSON.parse(r.operations_json);
          return Array.isArray(parsed) ? (parsed as MemoryV2DiffOp[]) : [];
        } catch {
          return [];
        }
      })(),
    }));
  }

  /** 一键撤销某次 Dream / Migration 变更 */
  undoDiff(diffId: string): { ok: boolean; error?: string; restored: number } {
    const row = this.stmts.getDiffById.get(diffId) as
      | {
          id: string;
          reverted_at: string | null;
          operations_json: string;
        }
      | undefined;
    if (!row) return { ok: false, error: 'Diff record not found.', restored: 0 };
    if (row.reverted_at) return { ok: false, error: 'Diff already reverted.', restored: 0 };

    let ops: MemoryV2DiffOp[] = [];
    try {
      const parsed = JSON.parse(row.operations_json);
      if (Array.isArray(parsed)) ops = parsed as MemoryV2DiffOp[];
    } catch {
      return { ok: false, error: 'Corrupted diff operations.', restored: 0 };
    }

    let restored = 0;
    for (const op of [...ops].reverse()) {
      if (op.beforeMarkdown === null) {
        // 原来不存在 -> 删除新增的文件（不写 tombstone，允许未来再整理）
        try {
          const { absPath, normRel } = this.resolveDocPath(op.spaceId, op.relPath);
          if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
          const id = `${op.spaceId}/${normRel}`;
          this.stmts.deleteDocById.run(id);
          this.stmts.deleteFtsByDocId.run(id);
          this.refreshSpaceIndex(op.spaceId);
          restored += 1;
        } catch {}
      } else {
        // 恢复修改前/删除前的完整 Markdown
        const parsed = parseMemoryMarkdown(op.beforeMarkdown, op.relPath);
        const res = this.writeDoc({
          spaceId: op.spaceId,
          relPath: op.relPath,
          title: parsed.frontmatter.title,
          abstract: parsed.frontmatter.abstract,
          keywords: parsed.frontmatter.keywords,
          aliases: parsed.frontmatter.aliases,
          body: parsed.body,
          source: parsed.frontmatter.source,
          derivedFrom: parsed.frontmatter.derivedFrom,
          allowResurrect: true,
        });
        if (res.status === 'written') restored += 1;
      }
    }

    this.stmts.markDiffReverted.run(new Date().toISOString(), diffId);
    return { ok: true, restored };
  }

  getMeta(key: string): string | null {
    const row = this.stmts.getMeta.get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.stmts.setMeta.run(key, value);
  }

  diskBytes(): number {
    return dirSizeBytes(this.rootDir);
  }

  tombstoneCount(): number {
    const row = this.stmts.countTombstones.get() as { c: number };
    return row.c;
  }
}

export function splitDocId(id: string): { spaceId: string; relPath: string } | null {
  const slash = id.indexOf('/');
  if (slash <= 0) return null;
  const spaceId = id.slice(0, slash);
  const relPath = id.slice(slash + 1);
  if (!spaceIdToSubdir(spaceId) || !normalizeMemoryRelPath(relPath)) return null;
  return { spaceId, relPath };
}
