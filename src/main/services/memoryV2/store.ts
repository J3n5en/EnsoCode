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
}

interface DocRow {
  id: string;
  space_id: string;
  rel_path: string;
  category: string;
  title: string;
  abstract: string;
  keywords_json: string;
  links_json?: string;
  body: string;
  source: string;
  derived_json: string;
  content_hash: string;
  created_at: string;
  updated_at: string;
  usage_count: number;
  last_used_at: string | null;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 关键词清洗黑名单：过滤模型偶发截断或停用词碎片（如生产库曾出现的 'di'） */
const KEYWORD_NOISE_ASCII_2 = new Set([
  'an',
  'as',
  'at',
  'be',
  'by',
  'de',
  'di',
  'do',
  'en',
  'he',
  'if',
  'in',
  'is',
  'it',
  'la',
  'le',
  'll',
  'me',
  'my',
  'nd',
  'no',
  'of',
  'on',
  'or',
  'rd',
  're',
  'so',
  'st',
  'th',
  'to',
  'un',
  'up',
  've',
  'we',
]);

const MEMORY_V2_MAX_KEYWORDS = 8;

/**
 * 清洗并去重记忆关键词：
 * - 丢弃空串、纯标点、纯短数字、单字母 ASCII、单字中文，以及常见 2 字母小写停用/截断碎片（如 'di'）；
 * - 保留合法缩写（PR / UI / AI / DB / Go / v2 等）与 >=2 字中文术语；
 * - 按小写去重并限制上限，避免脏碎片污染词云与 FTS 权重。
 */
export function sanitizeMemoryKeywords(
  keywords: readonly string[],
  maxCount = MEMORY_V2_MAX_KEYWORDS
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const raw of keywords) {
    const cleaned = String(raw).replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned.length > 40) continue;
    // 剔除纯标点或纯短数字（<4 位）
    if (!/[\p{L}\p{N}]/u.test(cleaned)) continue;
    if (/^\d{1,3}$/.test(cleaned)) continue;

    // 纯 ASCII 词过滤单字符与小写 2 字符停用/截断碎片（保留大写缩写如 PR/UI/DB/Go）
    if (/^[\x20-\x7e]+$/.test(cleaned)) {
      if (cleaned.length < 2) continue;
      if (
        cleaned.length === 2 &&
        /^[a-z]{2}$/.test(cleaned) &&
        KEYWORD_NOISE_ASCII_2.has(cleaned)
      ) {
        continue;
      }
    } else if (/^[\u3400-\u9fff]+$/.test(cleaned) && Array.from(cleaned).length < 2) {
      continue;
    }

    const dedupKey = cleaned.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push(cleaned);
    if (out.length >= maxCount) break;
  }

  return out;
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

function rowToDoc(r: DocRow): MemoryV2Doc {
  let keywords: string[] = [];
  let links: string[] = [];
  let derivedFrom: string[] = [];
  try {
    const parsed = JSON.parse(r.keywords_json);
    if (Array.isArray(parsed)) keywords = parsed.map(String);
  } catch {}
  try {
    const parsed = JSON.parse(r.links_json ?? '[]');
    if (Array.isArray(parsed)) links = parsed.map(String);
  } catch {}
  try {
    const parsed = JSON.parse(r.derived_json);
    if (Array.isArray(parsed)) derivedFrom = parsed.map(String);
  } catch {}
  return {
    id: r.id,
    spaceId: r.space_id,
    relPath: r.rel_path,
    category: inferCategoryFromRelPath(r.rel_path),
    title: r.title,
    abstract: r.abstract,
    keywords,
    ...(links.length > 0 ? { links } : {}),
    body: r.body,
    source: (r.source as MemoryV2Source) || 'observed',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(derivedFrom.length > 0 ? { derivedFrom } : {}),
    usageCount: r.usage_count,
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

/**
 * EnsoCode Memory v2 核心存储引擎：
 * - Markdown 语义目录是唯一权威数据源（用户可直接编辑、备份、审阅）；
 * - index.db 是纯可重建加速索引（FTS5 BM25 + Tombstone + Diff + 游标 + 引用统计）。
 */
export class MemoryV2Store {
  readonly rootDir: string;
  readonly db: Database.Database;
  private closed = false;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
    fs.mkdirSync(this.rootDir, { recursive: true });
    this.db = openMemoryV2IndexDb(path.join(this.rootDir, 'index.db'));
    // 若磁盘已有 .md 而索引表为空（例如用户删掉 index.db 重建），自动 100ms 恢复
    const countRow = this.db.prepare('SELECT count(*) AS c FROM docs').get() as { c: number };
    if (countRow.c === 0) {
      this.rebuildIndexFromDisk();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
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

  /** 判断某条写入是否命中 Tombstone（按路径 / 精确内容哈希 / 归一化指纹） */
  isBlockedByTombstone(spaceId: string, relPath: string, body: string): boolean {
    const cHash = sha256(body.trim());
    const tFp = topicFingerprint(body);
    const hit = this.db
      .prepare(
        `SELECT 1 FROM tombstones
         WHERE space_id = ? AND (rel_path = ? OR content_hash = ? OR topic_fingerprint = ?)
         LIMIT 1`
      )
      .get(spaceId, relPath, cHash, tFp);
    return Boolean(hit);
  }

  private clearMatchingTombstones(spaceId: string, relPath: string, body: string): void {
    const cHash = sha256(body.trim());
    const tFp = topicFingerprint(body);
    this.db
      .prepare(
        `DELETE FROM tombstones
         WHERE space_id = ? AND (rel_path = ? OR content_hash = ? OR topic_fingerprint = ?)`
      )
      .run(spaceId, relPath, cHash, tFp);
  }

  private upsertIndexRow(doc: MemoryV2Doc): void {
    const contentHash = sha256(doc.body.trim());
    const titleTok = tokenizeForFtsIndex(doc.title);
    const keywordsTok = tokenizeForFtsIndex(`${doc.keywords.join(' ')} ${doc.abstract}`);
    const bodyTok = tokenizeForFtsIndex(doc.body);

    this.db
      .transaction(() => {
        this.db
          .prepare(
            `INSERT INTO docs (
               id, space_id, rel_path, category, title, abstract, keywords_json, links_json,
               body, source, derived_json, content_hash, created_at, updated_at,
               usage_count, last_used_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               category = excluded.category,
               title = excluded.title,
               abstract = excluded.abstract,
               keywords_json = excluded.keywords_json,
               links_json = excluded.links_json,
               body = excluded.body,
               source = excluded.source,
               derived_json = excluded.derived_json,
               content_hash = excluded.content_hash,
               updated_at = excluded.updated_at`
          )
          .run(
            doc.id,
            doc.spaceId,
            doc.relPath,
            doc.category,
            doc.title,
            doc.abstract,
            JSON.stringify(doc.keywords),
            JSON.stringify(doc.links ?? extractWikiLinks(doc.body, doc.relPath)),
            doc.body,
            doc.source,
            JSON.stringify(doc.derivedFrom ?? []),
            contentHash,
            doc.createdAt,
            doc.updatedAt,
            doc.usageCount,
            doc.lastUsedAt
          );
        this.db.prepare('DELETE FROM docs_fts WHERE doc_id = ?').run(doc.id);
        this.db
          .prepare(
            'INSERT INTO docs_fts (doc_id, space_id, title_tok, keywords_tok, body_tok) VALUES (?, ?, ?, ?, ?)'
          )
          .run(doc.id, doc.spaceId, titleTok, keywordsTok, bodyTok);
      })
      .immediate();
  }

  /** 1ms 纯模板重渲染空间根目录 INDEX.md */
  refreshSpaceIndex(spaceId: string): string {
    const spaceDir = this.resolveSpaceDir(spaceId);
    const rows = this.db
      .prepare(
        `SELECT rel_path, category, title, abstract, updated_at, usage_count
         FROM docs WHERE space_id = ?`
      )
      .all(spaceId) as {
      rel_path: string;
      category: string;
      title: string;
      abstract: string;
      updated_at: string;
      usage_count: number;
    }[];
    const entries = rows.map((r) => ({
      relPath: r.rel_path,
      category: inferCategoryFromRelPath(r.rel_path),
      title: r.title,
      abstract: r.abstract,
      updatedAt: r.updated_at,
      usageCount: r.usage_count,
    }));
    const md = renderIndexMarkdown(spaceId, entries);
    if (entries.length > 0 || fs.existsSync(spaceDir)) {
      writeFileAtomic(path.join(spaceDir, MEMORY_V2_INDEX_FILE), md);
    }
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
    const beforeMarkdown = fs.existsSync(absPath) ? fs.readFileSync(absPath, 'utf8') : null;
    const prevParsed = beforeMarkdown ? parseMemoryMarkdown(beforeMarkdown, normRel, nowIso) : null;

    const rawKeywords =
      input.keywords && input.keywords.length > 0
        ? input.keywords
        : prevParsed?.frontmatter.keywords.length
          ? prevParsed.frontmatter.keywords
          : extractDefaultKeywords(safeTitle, safeBody);
    const cleanedKeywords = sanitizeMemoryKeywords(rawKeywords);
    const keywords =
      cleanedKeywords.length > 0
        ? cleanedKeywords
        : sanitizeMemoryKeywords(extractDefaultKeywords(safeTitle, safeBody));

    const mergedDerived = [
      ...new Set([...(prevParsed?.frontmatter.derivedFrom ?? []), ...(input.derivedFrom ?? [])]),
    ];

    const frontmatter = {
      title: safeTitle,
      abstract: safeAbstract,
      keywords,
      source: input.source ?? prevParsed?.frontmatter.source ?? 'observed',
      createdAt: prevParsed?.frontmatter.createdAt ?? nowIso,
      updatedAt: nowIso,
      ...(mergedDerived.length > 0 ? { derivedFrom: mergedDerived } : {}),
    };

    const afterMarkdown = serializeMemoryMarkdown(frontmatter, safeBody);
    writeFileAtomic(absPath, afterMarkdown);

    const id = `${input.spaceId}/${normRel}`;
    const existingRow = this.db
      .prepare('SELECT usage_count, last_used_at FROM docs WHERE id = ?')
      .get(id) as { usage_count: number; last_used_at: string | null } | undefined;

    const links = extractWikiLinks(safeBody, normRel);
    const doc: MemoryV2Doc = {
      id,
      spaceId: input.spaceId,
      relPath: normRel,
      category: inferCategoryFromRelPath(normRel),
      title: frontmatter.title,
      abstract: frontmatter.abstract,
      keywords: frontmatter.keywords,
      ...(links.length > 0 ? { links } : {}),
      body: safeBody,
      source: frontmatter.source,
      createdAt: frontmatter.createdAt,
      updatedAt: frontmatter.updatedAt,
      ...(frontmatter.derivedFrom ? { derivedFrom: frontmatter.derivedFrom } : {}),
      usageCount: existingRow?.usage_count ?? 0,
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
    if (!fs.existsSync(absPath)) return null;
    const raw = fs.readFileSync(absPath, 'utf8');
    const st = fs.statSync(absPath);
    const parsed = parseMemoryMarkdown(raw, normRel, st.mtime.toISOString());
    const id = `${spaceId}/${normRel}`;

    const row = this.db
      .prepare('SELECT content_hash, usage_count, last_used_at FROM docs WHERE id = ?')
      .get(id) as
      | { content_hash: string; usage_count: number; last_used_at: string | null }
      | undefined;

    let usageCount = row?.usage_count ?? 0;
    let lastUsedAt = row?.last_used_at ?? null;

    const links = extractWikiLinks(parsed.body, normRel);
    const derivedFrom = parsed.frontmatter.derivedFrom;
    const derivedSessions =
      derivedFrom && derivedFrom.length > 0 ? this.lookupDerivedSessions(derivedFrom) : undefined;
    const doc: MemoryV2Doc = {
      id,
      spaceId,
      relPath: normRel,
      category: inferCategoryFromRelPath(normRel),
      title: parsed.frontmatter.title,
      abstract: parsed.frontmatter.abstract,
      keywords: parsed.frontmatter.keywords,
      ...(links.length > 0 ? { links } : {}),
      body: parsed.body,
      source: parsed.frontmatter.source,
      createdAt: parsed.frontmatter.createdAt,
      updatedAt: parsed.frontmatter.updatedAt,
      ...(derivedFrom ? { derivedFrom } : {}),
      ...(derivedSessions && derivedSessions.length > 0 ? { derivedSessions } : {}),
      usageCount,
      lastUsedAt,
    };

    const diskHash = sha256(doc.body.trim());
    if (!row || row.content_hash !== diskHash) {
      this.upsertIndexRow(doc);
    }

    if (opts.recordUsage) {
      const nowIso = new Date().toISOString();
      usageCount += 1;
      lastUsedAt = nowIso;
      this.db
        .prepare('UPDATE docs SET usage_count = usage_count + 1, last_used_at = ? WHERE id = ?')
        .run(nowIso, id);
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

  /** 按 session_id 批量查 session_cursors 的提炼摘要，供前端把原始 UUID 渲染为人类可读血缘来源 */
  private lookupDerivedSessions(
    sessionIds: readonly string[]
  ): { sessionId: string; rolloutSummary: string | null; updatedAt: string | null }[] {
    const uniq = [...new Set(sessionIds.filter(Boolean))].slice(0, 12);
    if (uniq.length === 0) return [];
    const placeholders = uniq.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT session_id, rollout_summary, updated_at
         FROM session_cursors
         WHERE session_id IN (${placeholders})`
      )
      .all(...uniq) as {
      session_id: string;
      rollout_summary: string | null;
      updated_at: string | null;
    }[];
    return rows.map((r) => ({
      sessionId: r.session_id,
      rolloutSummary: r.rollout_summary,
      updatedAt: r.updated_at,
    }));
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
    const existedOnDisk = fs.existsSync(absPath);
    const beforeMarkdown = existedOnDisk ? fs.readFileSync(absPath, 'utf8') : null;
    const parsed = beforeMarkdown ? parseMemoryMarkdown(beforeMarkdown, normRel) : null;
    const row = this.db.prepare('SELECT body FROM docs WHERE id = ?').get(id) as
      | { body: string }
      | undefined;
    const bodyText = parsed?.body ?? row?.body ?? '';

    if (!existedOnDisk && !row) return { deleted: false, beforeMarkdown: null };

    if (existedOnDisk) {
      try {
        fs.unlinkSync(absPath);
      } catch {}
    }

    const nowIso = new Date().toISOString();
    this.db
      .transaction(() => {
        this.db.prepare('DELETE FROM docs WHERE id = ?').run(id);
        this.db.prepare('DELETE FROM docs_fts WHERE doc_id = ?').run(id);
        this.db
          .prepare(
            `INSERT INTO tombstones (space_id, rel_path, content_hash, topic_fingerprint, reason, deleted_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(
            spaceId,
            normRel,
            sha256(bodyText.trim()),
            topicFingerprint(bodyText),
            reason,
            nowIso
          );
      })
      .immediate();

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

  /**
   * 批量递增记忆命中次数与最近使用时间（供 Agent memory_search 与秘书派发召回使用；
   * UI 设置页搜索不调用此方法，避免人工浏览刷高命中数）。
   */
  recordUsage(docIds: readonly string[], now = new Date()): number {
    const uniqueIds = [...new Set(docIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return 0;
    const nowIso = now.toISOString();
    const stmt = this.db.prepare(
      'UPDATE docs SET usage_count = usage_count + 1, last_used_at = ? WHERE id = ?'
    );
    let updated = 0;
    this.db
      .transaction(() => {
        for (const id of uniqueIds) {
          const info = stmt.run(nowIso, id);
          updated += info.changes;
        }
      })
      .immediate();
    return updated;
  }

  /**
   * 毫秒级双语 FTS5 BM25 检索 + 覆盖度门控。
   * 无关查询干净返回空数组，绝不硬凑垃圾。
   */
  search(input: SearchMemoryV2Input): MemoryV2SearchHit[] {
    const limit = Math.max(1, Math.min(50, input.limit ?? 10));
    if (!input.query.trim() || input.spaceIds.length === 0) return [];

    const parsed = parseSearchQuery(input.query);
    if (!parsed.ftsMatch) return [];

    const placeholders = input.spaceIds.map(() => '?').join(',');
    const pool = Math.max(limit * 4, 30);

    let rows: (DocRow & { bm25_rank: number })[] = [];
    try {
      // BM25 权重：title=4.0, keywords/abstract=3.0, body=1.0（FTS5 bm25 返回越小越相关，通常为负数）
      rows = this.db
        .prepare(
          `SELECT d.*, bm25(docs_fts, 4.0, 3.0, 1.0) AS bm25_rank
           FROM docs_fts
           JOIN docs d ON d.id = docs_fts.doc_id
           WHERE docs_fts MATCH ? AND docs_fts.space_id IN (${placeholders})
           ORDER BY bm25_rank ASC, d.usage_count DESC, d.updated_at DESC
           LIMIT ?`
        )
        .all(parsed.ftsMatch, ...input.spaceIds, pool) as (DocRow & { bm25_rank: number })[];
    } catch {
      return [];
    }

    const scored: MemoryV2SearchHit[] = [];
    for (const r of rows) {
      const doc = rowToDoc(r);
      const haystack =
        `${doc.title}\n${doc.abstract}\n${doc.keywords.join(' ')}\n${doc.body}`.toLowerCase();
      const gate = passesRelevanceGate(parsed.substantiveTerms, haystack);
      if (!gate.pass) continue;

      // 将 bm25（负数，绝对值越大越好）转为正向分，叠加覆盖度与轻微使用频次加权
      const bm25Pos = Math.max(0.01, -r.bm25_rank);
      const usageBoost = 1 + Math.min(0.25, Math.log1p(doc.usageCount) * 0.08);
      const score = bm25Pos * (0.5 + gate.coverage) * usageBoost;
      scored.push({
        id: doc.id,
        spaceId: doc.spaceId,
        relPath: doc.relPath,
        category: doc.category,
        title: doc.title,
        abstract: doc.abstract,
        body: doc.body,
        keywords: doc.keywords,
        source: doc.source,
        updatedAt: doc.updatedAt,
        score,
      });
    }

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0) ||
        a.id.localeCompare(b.id)
    );
    return scored.slice(0, limit);
  }

  /** 会话启动热前缀（Frozen Snapshot）：直接读磁盘 profile.md + INDEX.md，耗时 < 1ms */
  getHotSnapshot(
    spaces: readonly { spaceId: string; label?: string }[],
    maxLines = MEMORY_V2_MAX_SNAPSHOT_LINES
  ): { text: string; estimatedTokens: number } {
    const inputs = spaces.map((sp) => {
      const label = sp.label ?? sp.spaceId;
      let spaceDir: string;
      try {
        spaceDir = this.resolveSpaceDir(sp.spaceId);
      } catch {
        return { spaceId: sp.spaceId, label };
      }
      const profileFile = path.join(spaceDir, 'profile.md');
      const indexFile = path.join(spaceDir, MEMORY_V2_INDEX_FILE);
      const profileBody = fs.existsSync(profileFile)
        ? parseMemoryMarkdown(fs.readFileSync(profileFile, 'utf8'), 'profile.md').body
        : null;
      const indexMarkdown = fs.existsSync(indexFile) ? fs.readFileSync(indexFile, 'utf8') : null;
      return { spaceId: sp.spaceId, label, profileBody, indexMarkdown };
    });

    const text = buildFrozenMemorySnapshot(inputs, maxLines);
    return { text, estimatedTokens: text ? estimateTextTokens(text) : 0 };
  }

  listDocs(spaceId?: string): MemoryV2Doc[] {
    const rows = spaceId
      ? (this.db
          .prepare('SELECT * FROM docs WHERE space_id = ? ORDER BY updated_at DESC, id ASC')
          .all(spaceId) as DocRow[])
      : (this.db
          .prepare('SELECT * FROM docs ORDER BY space_id ASC, updated_at DESC, id ASC')
          .all() as DocRow[]);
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
          ...(d.links && d.links.length > 0 ? { links: d.links } : {}),
          source: d.source,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
          lastUsedAt: d.lastUsedAt,
          usageCount: d.usageCount,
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
            const id = `${spaceId}/${normRel}`;
            discovered.push({
              id,
              spaceId,
              relPath: normRel,
              category: inferCategoryFromRelPath(normRel),
              title: parsed.frontmatter.title,
              abstract: parsed.frontmatter.abstract,
              keywords: parsed.frontmatter.keywords,
              ...(links.length > 0 ? { links } : {}),
              body: parsed.body,
              source: parsed.frontmatter.source,
              createdAt: parsed.frontmatter.createdAt,
              updatedAt: parsed.frontmatter.updatedAt,
              ...(parsed.frontmatter.derivedFrom
                ? { derivedFrom: parsed.frontmatter.derivedFrom }
                : {}),
              usageCount: 0,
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

    // 保留旧使用频次
    const prevUsage = new Map<string, { count: number; last: string | null }>();
    for (const r of this.db.prepare('SELECT id, usage_count, last_used_at FROM docs').all() as {
      id: string;
      usage_count: number;
      last_used_at: string | null;
    }[]) {
      prevUsage.set(r.id, { count: r.usage_count, last: r.last_used_at });
    }

    this.db
      .transaction(() => {
        this.db.exec('DELETE FROM docs; DELETE FROM docs_fts;');
        for (const doc of discovered) {
          const prev = prevUsage.get(doc.id);
          if (prev) {
            doc.usageCount = prev.count;
            doc.lastUsedAt = prev.last;
          }
          const contentHash = sha256(doc.body.trim());
          this.db
            .prepare(
              `INSERT INTO docs (
                 id, space_id, rel_path, category, title, abstract, keywords_json, links_json,
                 body, source, derived_json, content_hash, created_at, updated_at,
                 usage_count, last_used_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              doc.id,
              doc.spaceId,
              doc.relPath,
              doc.category,
              doc.title,
              doc.abstract,
              JSON.stringify(doc.keywords),
              JSON.stringify(doc.links ?? extractWikiLinks(doc.body, doc.relPath)),
              doc.body,
              doc.source,
              JSON.stringify(doc.derivedFrom ?? []),
              contentHash,
              doc.createdAt,
              doc.updatedAt,
              doc.usageCount,
              doc.lastUsedAt
            );
          this.db
            .prepare(
              'INSERT INTO docs_fts (doc_id, space_id, title_tok, keywords_tok, body_tok) VALUES (?, ?, ?, ?, ?)'
            )
            .run(
              doc.id,
              doc.spaceId,
              tokenizeForFtsIndex(doc.title),
              tokenizeForFtsIndex(`${doc.keywords.join(' ')} ${doc.abstract}`),
              tokenizeForFtsIndex(doc.body)
            );
        }
      })
      .immediate();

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
    this.db
      .prepare(
        `INSERT INTO memory_diffs (id, space_id, trigger, created_at, reverted_at, summary, operations_json)
         VALUES (?, ?, ?, ?, NULL, ?, ?)`
      )
      .run(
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
    const rows = this.db
      .prepare('SELECT * FROM memory_diffs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as {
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
    const row = this.db.prepare('SELECT * FROM memory_diffs WHERE id = ?').get(diffId) as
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
          this.db.prepare('DELETE FROM docs WHERE id = ?').run(id);
          this.db.prepare('DELETE FROM docs_fts WHERE doc_id = ?').run(id);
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
          body: parsed.body,
          source: parsed.frontmatter.source,
          derivedFrom: parsed.frontmatter.derivedFrom,
          allowResurrect: true,
        });
        if (res.status === 'written') restored += 1;
      }
    }

    this.db
      .prepare('UPDATE memory_diffs SET reverted_at = ? WHERE id = ?')
      .run(new Date().toISOString(), diffId);
    return { ok: true, restored };
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      )
      .run(key, value);
  }

  diskBytes(): number {
    return dirSizeBytes(this.rootDir);
  }

  tombstoneCount(): number {
    const row = this.db.prepare('SELECT count(*) AS c FROM tombstones').get() as { c: number };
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
