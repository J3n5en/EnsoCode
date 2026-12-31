import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  MemoryV2DiffOpWithProvenance,
  MemoryV2DiffRecordWithProvenance,
  MemoryV2DreamRunRecord,
  MemoryV2UndoConflict,
  MemoryV2UndoDiffOptions,
  MemoryV2UndoDiffResult,
} from '@shared/memory/trust';
import {
  buildFrozenMemorySnapshot,
  computeEffectiveMemoryWeight,
  computeSpaceActivity,
  deriveAbstractFromBody,
  deriveTitleFromBody,
  estimateTextTokens,
  extractWikiLinks,
  type IndexDocEntry,
  inferCategoryFromRelPath,
  isMemoryVerificationFresh,
  MEMORY_V2_INDEX_FILE,
  MEMORY_V2_MAX_KEYWORDS,
  MEMORY_V2_MAX_SNAPSHOT_LINES,
  type MemoryV2Category,
  type MemoryV2CodeAnchor,
  type MemoryV2DiffRecord,
  type MemoryV2Doc,
  type MemoryV2Frontmatter,
  type MemoryV2SearchHit,
  type MemoryV2Source,
  type MemoryV2SpaceSummary,
  type MemoryV2Status,
  normalizeCodeAnchors,
  normalizeMemoryRelPath,
  parseMemoryMarkdown,
  renderIndexMarkdown,
  serializeMemoryMarkdown,
  sortMemorySpaces,
  spaceIdToSubdir,
  subdirToSpaceId,
} from '@shared/memory/v2';
import { hasRedactableSecret, redactSecrets } from '@shared/redactSecrets';
import type Database from 'better-sqlite3';
import { scanMemoryInjection } from '../memory/injectionScan';
import {
  evaluateConceptGate,
  extractDefaultKeywords,
  parseSearchQuery,
  tokenizeToArray,
} from './fts';
import { openMemoryV2IndexDb } from './indexDb';
import { markSessionFtsRevoked } from './sessionSearchIndex';

export interface WriteMemoryV2Input {
  spaceId: string;
  relPath: string;
  title?: string;
  abstract?: string;
  keywords?: string[];
  aliases?: string[];
  body: string;
  source?: MemoryV2Source;
  /** 生命周期状态（'active' | 'deprecated'）；缺省沿用旧值或 active */
  status?: MemoryV2Status;
  /** 废弃时指向替代它的同空间相对路径；传 null 显式清除 */
  supersededBy?: string | null;
  /** 核验 ISO 时间戳；传 null 显式清除 */
  verifiedAt?: string | null;
  /** 便捷标记：true 时以本次写入时间作为 verifiedAt，表示已通过人工或代码核验 */
  verify?: boolean;
  derivedFrom?: string[];
  /** true 时直接替换 derivedFrom 而不与旧值合并（用于 undoDiff 精确恢复） */
  replaceDerivedFrom?: boolean;
  /** 恢复旧版本时沿用它的创建时间；缺省沿用现有文件的，新建则取本次写入时间 */
  createdAt?: string;
  /** 防漂移代码锚点（最多 5 条）；缺省沿用旧值，传数组时归一化覆盖 */
  codeAnchors?: MemoryV2CodeAnchor[];
  /** true 表示用户显式主动写入，可覆盖同名墓碑；后台异步整理必须传 false（默认） */
  allowResurrect?: boolean;
  /** 写审计原因（可选） */
  now?: Date;
  /**
   * Dreaming 整理周期开始时捕获的空间代次（见 spaceGeneration）。
   * 与当前代次不一致（期间空间被删）时写入被拒绝；普通写入不传。
   */
  expectedSpaceGeneration?: number;
  /**
   * 乐观锁期望内容哈希（SHA-256 of existing body.trim()）。
   * 若目标文档已存在且其当前 contentHash 与之不一致，则拒绝写入且不修改磁盘与索引。
   */
  expectedContentHash?: string;
}

export interface WriteMemoryV2ConflictInfo {
  kind: 'overwrite_user_stated' | 'sibling_user_stated';
  existingPath: string;
  existingTitle: string;
  reason: string;
}

export type WriteMemoryV2Result =
  | {
      status: 'written';
      doc: MemoryV2Doc;
      beforeMarkdown: string | null;
      afterMarkdown: string;
      conflictExposed?: boolean;
      conflict?: WriteMemoryV2ConflictInfo;
      conflictWith?: string[];
      similarExisting?: SimilarMemoryHint[];
    }
  | { status: 'blocked_by_tombstone'; reason: string }
  | { status: 'blocked'; reason: string }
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
  /** 是否在结果中包含已废弃（deprecated）笔记（默认 false，隐藏过时结论；UI 搜索可传 true） */
  includeDeprecated?: boolean;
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
  rowid?: number;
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
  status?: string;
  superseded_by?: string | null;
  verified_at?: string | null;
  derived_json: string;
  code_anchors_json?: string;
  content_hash: string;
  created_at: string;
  updated_at: string;
  usage_count: number;
  appearances?: number;
  last_used_at: string | null;
}

interface IndexedDoc {
  slot: number;
  rowid: number;
  id: string;
  spaceId: string;
  relPath: string;
  category: MemoryV2Category;
  title: string;
  abstract: string;
  keywords: string[];
  aliases: string[];
  links: string[];
  body: string;
  source: MemoryV2Source;
  status: MemoryV2Status;
  supersededBy: string | null;
  verifiedAt: string | null;
  verificationFresh: boolean;
  createdAt: string;
  updatedAt: string;
  updatedMs: number;
  usageCount: number;
  appearances: number;
  lastUsedAt: string | null;
  lastUsedMs: number | null;
  contentHash: string;
  /** Packed 31-bit SMI per token: (titleTf << 20) | (kwTf << 10) | bodyTf */
  tokenPackedTf: Map<string, number>;
  weightedLen: number;
}

interface PostingList {
  docs: IndexedDoc[];
  /** Parallel packed 31-bit SMI TF per doc: (titleTf << 20) | (kwTf << 10) | bodyTf */
  packedTfs: number[];
}

interface SpaceInvertedIndex {
  docs: Map<string, IndexedDoc>;
  postings: Map<string, PostingList>;
  totalWeightedLen: number;
}

interface CachedSpaceFiles {
  profileSig: string;
  profileBody: string | null;
  indexSig: string;
  indexMarkdown: string | null;
  bytes: number;
}

interface CachedSnapshotResult {
  sig: string;
  result: { text: string; estimatedTokens: number };
}

interface CachedWrittenDoc {
  sig: string;
  markdown: string;
  frontmatter: MemoryV2Frontmatter;
  body: string;
  bytes: number;
}

interface LinkGraph {
  outgoing: Map<string, string[]>;
  incoming: Map<string, string[]>;
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const PENDING_CONFLICT_HEADING_RE = /^##\s+Pending Conflict\b/im;
const MAX_SNAPSHOT_CACHE_ENTRIES = 32;
const MAX_WRITTEN_DOC_CACHE_ENTRIES = 256;
const MAX_WRITTEN_DOC_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_SPACE_FILE_CACHE_ENTRIES = 256;
const MAX_SPACE_FILE_CACHE_BYTES = 8 * 1024 * 1024;
const APPEARANCE_FLUSH_THRESHOLD = 256;
const APPEARANCE_FLUSH_DEBOUNCE_MS = 2500;

// BM25F 字段权重与饱和参数（与 FTS5 bm25(4.0, 3.0, 1.0) 对齐）
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const BM25_W_TITLE = 4.0;
const BM25_W_KEYWORDS = 3.0;
const BM25_W_BODY = 1.0;

const USER_STATED_AUTHORITY_BOOST = 1.14;
const USAGE_RECENCY_HALF_LIFE_DAYS = 30;

const RECENCY_DECAY_PARAMS: Record<
  MemoryV2Category,
  { halfLifeDays: number; floor: number; oneMinusFloor: number; negLn2OverHalfLife: number }
> = {
  profile: {
    halfLifeDays: 365,
    floor: 0.9,
    oneMinusFloor: 0.1,
    negLn2OverHalfLife: -Math.LN2 / 365,
  },
  preferences: {
    halfLifeDays: 240,
    floor: 0.82,
    oneMinusFloor: 0.18,
    negLn2OverHalfLife: -Math.LN2 / 240,
  },
  decisions: {
    halfLifeDays: 60,
    floor: 0.62,
    oneMinusFloor: 0.38,
    negLn2OverHalfLife: -Math.LN2 / 60,
  },
  experiences: {
    halfLifeDays: 50,
    floor: 0.6,
    oneMinusFloor: 0.4,
    negLn2OverHalfLife: -Math.LN2 / 50,
  },
  context: {
    halfLifeDays: 35,
    floor: 0.52,
    oneMinusFloor: 0.48,
    negLn2OverHalfLife: -Math.LN2 / 35,
  },
};

const NEG_LN2_OVER_USAGE_HALF_LIFE = -Math.LN2 / USAGE_RECENCY_HALF_LIFE_DAYS;
const INV_MS_PER_DAY = 1 / 86_400_000;

let atomicTmpSeq = 0;

function computeRecencyMultiplierFromMs(
  category: MemoryV2Category,
  updatedMs: number,
  nowMs: number
): number {
  if (!Number.isFinite(updatedMs) || updatedMs <= 0) return 1;
  const diff = nowMs - updatedMs;
  if (diff <= 0) return 1;
  const p = RECENCY_DECAY_PARAMS[category];
  return p.floor + p.oneMinusFloor * Math.exp(diff * INV_MS_PER_DAY * p.negLn2OverHalfLife);
}

/** 按分类半衰期与底线计算轻量时间衰减乘子（profile > preferences > decisions > experiences > context） */
export function computeRecencyMultiplier(
  category: MemoryV2Category,
  updatedAt: string,
  nowMs: number = Date.now()
): number {
  const updatedMs = Date.parse(updatedAt);
  if (!Number.isFinite(updatedMs)) return 1;
  return computeRecencyMultiplierFromMs(category, updatedMs, nowMs);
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

function maxIsoTimestamp(
  a: string | null | undefined,
  b: string | null | undefined
): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return b > a ? b : a;
}

function writeFileAtomicWithSig(filePath: string, content: string, knownDirs: Set<string>): string {
  const dir = path.dirname(filePath);
  if (!knownDirs.has(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    knownDirs.add(dir);
  }
  const tmp = `${filePath}.${process.pid}.${++atomicTmpSeq}.tmp`;
  let fd: number;
  try {
    fd = fs.openSync(tmp, 'w');
  } catch {
    fs.mkdirSync(dir, { recursive: true });
    knownDirs.add(dir);
    fd = fs.openSync(tmp, 'w');
  }
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.closeSync(fd);
    fs.renameSync(tmp, filePath);
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

function statFileSig(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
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

function parseCodeAnchorsJson(raw: string | undefined): MemoryV2CodeAnchor[] {
  if (!raw || raw === '[]') return [];
  try {
    return normalizeCodeAnchors(JSON.parse(raw));
  } catch {
    return [];
  }
}

function rowToDoc(
  r: DocRow,
  pending?: { delta: number; lastUsedAt: string } | undefined
): MemoryV2Doc {
  const keywords = parseStringArrayJson(r.keywords_json);
  const aliases = parseStringArrayJson(r.aliases_json);
  const links = parseStringArrayJson(r.links_json);
  const derivedFrom = parseStringArrayJson(r.derived_json);
  const codeAnchors = parseCodeAnchorsJson(r.code_anchors_json);
  const appearances = (r.appearances ?? 0) + (pending?.delta ?? 0);
  const lastUsedAt = maxIsoTimestamp(r.last_used_at, pending?.lastUsedAt);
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
    ...(r.status === 'deprecated' ? { status: 'deprecated' as const } : {}),
    ...(r.superseded_by ? { supersededBy: r.superseded_by } : {}),
    ...(r.verified_at ? { verifiedAt: r.verified_at } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(derivedFrom.length > 0 ? { derivedFrom } : {}),
    ...(codeAnchors.length > 0 ? { codeAnchors } : {}),
    usageCount: r.usage_count,
    appearances,
    lastUsedAt,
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

function extractRelPathSegmentText(relPath: string | undefined): string {
  if (!relPath) return '';
  return relPath
    .replace(/\.md$/i, '')
    .split(/[/\-_]+/)
    .filter(Boolean)
    .join(' ');
}

function buildKeywordsIndexSource(doc: {
  relPath?: string;
  keywords: readonly string[];
  aliases?: readonly string[];
  abstract: string;
}): string {
  const parts: string[] = [];
  const pathText = extractRelPathSegmentText(doc.relPath);
  if (pathText) parts.push(pathText);
  if (doc.keywords.length > 0) parts.push(doc.keywords.join(' '));
  if (doc.aliases && doc.aliases.length > 0) parts.push(doc.aliases.join(' '));
  if (doc.abstract) parts.push(doc.abstract);
  return parts.join(' ');
}

function buildPackedTokenMap(
  titleToks: readonly string[],
  kwToks: readonly string[],
  bodyToks: readonly string[]
): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < titleToks.length; i++) {
    const t = titleToks[i];
    const prev = map.get(t) ?? 0;
    const tf = prev >>> 20;
    if (tf < 255) map.set(t, prev + (1 << 20));
  }
  for (let i = 0; i < kwToks.length; i++) {
    const t = kwToks[i];
    const prev = map.get(t) ?? 0;
    const tf = (prev >>> 10) & 0x3ff;
    if (tf < 1023) map.set(t, prev + (1 << 10));
  }
  for (let i = 0; i < bodyToks.length; i++) {
    const t = bodyToks[i];
    const prev = map.get(t) ?? 0;
    const tf = prev & 0x3ff;
    if (tf < 1023) map.set(t, prev + 1);
  }
  return map;
}

function splitPendingConflictSection(body: string): {
  coreBody: string;
  conflictSection: string;
} {
  const match = PENDING_CONFLICT_HEADING_RE.exec(body);
  if (!match || match.index === undefined) {
    return { coreBody: body.trim(), conflictSection: '' };
  }
  return {
    coreBody: body.slice(0, match.index).trim(),
    conflictSection: body.slice(match.index).trim(),
  };
}

function normalizeWhitespaceLower(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** 挂起冲突条目只增不减：incoming 漏掉的旧条目按原文接回，incoming 新加的条目排在其后 */
export function mergePendingConflictSections(
  existingConflict: string,
  incomingConflict: string
): string {
  if (!incomingConflict) return existingConflict;
  const entryLines = (section: string) =>
    section
      .split('\n')
      .slice(1)
      .map((line) => line.trim())
      .filter(Boolean);
  const existingEntries = entryLines(existingConflict);
  const incomingNorm = normalizeWhitespaceLower(incomingConflict);
  if (existingEntries.every((entry) => incomingNorm.includes(normalizeWhitespaceLower(entry)))) {
    return incomingConflict;
  }
  const existingNorms = new Set(existingEntries.map(normalizeWhitespaceLower));
  const addedEntries = entryLines(incomingConflict).filter(
    (line) => !existingNorms.has(normalizeWhitespaceLower(line))
  );
  return [incomingConflict.split('\n')[0].trim(), ...existingEntries, ...addedEntries].join('\n');
}

function appendPendingConflictBlock(
  existingBody: string,
  incomingBody: string,
  dateTag: string
): string {
  const { coreBody, conflictSection } = splitPendingConflictSection(existingBody);
  const compactIncoming = incomingBody.replace(/\s+/g, ' ').trim().slice(0, 400);
  if (
    conflictSection &&
    compactIncoming &&
    conflictSection.toLowerCase().includes(compactIncoming.toLowerCase())
  ) {
    return existingBody.trim();
  }
  const bullet = `- [${dateTag}] Unconfirmed conflicting observation: ${compactIncoming}`;
  if (conflictSection) {
    return `${coreBody}\n\n${conflictSection}\n${bullet}`;
  }
  return `${coreBody}\n\n## Pending Conflict\n${bullet}`;
}

export interface MemoryV2StoreOptions {
  /** 检索曝光计数防抖落盘间隔（毫秒，默认 2500ms） */
  appearanceFlushDebounceMs?: number;
}

/**
 * EnsoCode Memory v2 核心存储引擎：
 * - Markdown 语义目录是唯一权威数据源（用户可直接编辑、备份、审阅）；
 * - index.db 是纯可重建持久化索引（docs 快照表 + Tombstone + Diff + 游标 + 引用/曝光统计）；
 * - 内存增量 BM25F 倒排索引 + 防抖曝光缓冲提供冷查询亚毫秒检索，并通过 PRAGMA data_version 保持多实例强一致。
 */
export class MemoryV2Store {
  readonly rootDir: string;
  readonly db: Database.Database;
  private closed = false;
  /**
   * 每空间单调递增代次：removeSpace 时 +1。Dreaming 在整理周期开始捕获代次、写回时带上，
   * 捕获后空间被删（代次已变）的迟到写回被拒；直接写入不带代次不受限，
   * 同 id 空间重建后新会话/新一轮 dreaming 用的是新代次，不会被误伤。
   */
  private readonly spaceGenerations = new Map<string, number>();
  private mutationVersion = 0;
  private lastDataVersion = 0;

  // 内存增量检索索引（首次检索时懒加载一次，此后写/删 O(tokens) 增量维护）
  private indexLoaded = false;
  private nextDocSlot = 0;
  private visitStamp = new Uint32Array(256);
  private slotMatchCount = new Uint16Array(256);
  private slotMatchedWeight = new Float32Array(256);
  private slotMatchedIdf = new Float32Array(256);
  private slotHeaderWeight = new Float32Array(256);
  private slotTitleWeight = new Float32Array(256);
  private slotBm25 = new Float32Array(256);
  private slotFlags = new Uint8Array(256);
  private visitEpoch = 0;
  private readonly docById = new Map<string, IndexedDoc>();
  private readonly spaceIndexes = new Map<string, SpaceInvertedIndex>();
  private linkGraph: LinkGraph | null = null;

  // 曝光计数写缓冲（避免每次 search 执行同步 SQLite 写事务，带 unref 防抖定时器限制崩溃丢失窗口）
  private readonly pendingAppearances = new Map<string, { delta: number; lastUsedAt: string }>();
  private readonly appearanceFlushDebounceMs: number;
  private appearanceFlushTimer: ReturnType<typeof setTimeout> | null = null;

  // 空间目录与文件 I/O 缓存
  private readonly spaceCatalog = new Map<string, Map<string, IndexDocEntry>>();
  private readonly lastRenderedIndex = new Map<string, string>();
  private readonly knownIndexFiles = new Set<string>();
  private readonly knownDirs = new Set<string>();
  private readonly writtenDocCache = new Map<string, CachedWrittenDoc>();
  private writtenDocCacheBytes = 0;
  private hasTombstonesCache: boolean | null = null;

  private readonly spaceFileCache = new Map<string, CachedSpaceFiles>();
  private spaceFileCacheBytes = 0;
  private readonly snapshotCache = new Map<string, CachedSnapshotResult>();

  private readonly stmts: {
    dataVersion: Database.Statement;
    countDocs: Database.Statement;
    hasTombstones: Database.Statement;
    isTombstoned: Database.Statement;
    clearTombstones: Database.Statement;
    upsertDocReturningRowid: Database.Statement;
    insertDocWithRowid: Database.Statement;
    selectSpaceIndexRows: Database.Statement;
    selectDocStats: Database.Statement;
    selectDocSyncRow: Database.Statement;
    selectDocRowid: Database.Statement;
    bumpUsage: Database.Statement;
    bumpAppearanceDelta: Database.Statement;
    selectDocBodyAndRowid: Database.Statement;
    deleteDocByIdReturningRowid: Database.Statement;
    insertTombstone: Database.Statement;
    listDocsBySpace: Database.Statement;
    listDocsAll: Database.Statement;
    selectAllDocsForIndex: Database.Statement;
    selectAllDocStats: Database.Statement;
    insertDiff: Database.Statement;
    listDiffs: Database.Statement;
    getDiffById: Database.Statement;
    listDiffsByIds: Database.Statement;
    markDiffReverted: Database.Statement;
    updateDiffRevertedOps: Database.Statement;
    insertDreamRun: Database.Statement;
    pruneDreamRuns: Database.Statement;
    getLastDreamRun: Database.Statement;
    listDreamRuns: Database.Statement;
    getMeta: Database.Statement;
    setMeta: Database.Statement;
    countTombstones: Database.Statement;
    countDiffs: Database.Statement;
  };

  private readonly upsertIndexTx: (doc: MemoryV2Doc, contentHash: string) => number;

  private readonly deleteDocTx: (
    id: string,
    spaceId: string,
    normRel: string,
    cHash: string,
    tFp: string,
    reason: string,
    nowIso: string
  ) => void;

  private readonly undoDeleteDocTx: (id: string) => void;

  private readonly flushAppearancesTx: (
    entries: readonly [string, { delta: number; lastUsedAt: string }][]
  ) => void;

  constructor(rootDir: string, opts?: MemoryV2StoreOptions) {
    this.rootDir = path.resolve(rootDir);
    this.appearanceFlushDebounceMs = Math.max(
      1,
      opts?.appearanceFlushDebounceMs ?? APPEARANCE_FLUSH_DEBOUNCE_MS
    );
    fs.mkdirSync(this.rootDir, { recursive: true });
    this.knownDirs.add(this.rootDir);
    this.db = openMemoryV2IndexDb(path.join(this.rootDir, 'index.db'));

    this.stmts = {
      dataVersion: this.db.prepare('PRAGMA data_version').pluck(),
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
      upsertDocReturningRowid: this.db.prepare(
        `INSERT INTO docs (
           id, space_id, rel_path, category, title, abstract, keywords_json, aliases_json, links_json,
           body, source, status, superseded_by, verified_at, derived_json, code_anchors_json, content_hash, created_at, updated_at,
           usage_count, appearances, last_used_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           category = excluded.category,
           title = excluded.title,
           abstract = excluded.abstract,
           keywords_json = excluded.keywords_json,
           aliases_json = excluded.aliases_json,
           links_json = excluded.links_json,
           body = excluded.body,
           source = excluded.source,
           status = excluded.status,
           superseded_by = excluded.superseded_by,
           verified_at = excluded.verified_at,
           derived_json = excluded.derived_json,
           code_anchors_json = excluded.code_anchors_json,
           content_hash = excluded.content_hash,
           updated_at = excluded.updated_at,
           appearances = excluded.appearances,
           last_used_at = excluded.last_used_at
         RETURNING rowid`
      ),
      insertDocWithRowid: this.db.prepare(
        `INSERT INTO docs (
           rowid, id, space_id, rel_path, category, title, abstract, keywords_json, aliases_json, links_json,
           body, source, status, superseded_by, verified_at, derived_json, code_anchors_json, content_hash, created_at, updated_at,
           usage_count, appearances, last_used_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ),
      selectSpaceIndexRows: this.db.prepare(
        `SELECT rel_path, category, title, abstract, updated_at, usage_count, appearances, status
         FROM docs WHERE space_id = ?`
      ),
      selectDocStats: this.db.prepare(
        'SELECT rowid, content_hash, usage_count, appearances, last_used_at FROM docs WHERE id = ?'
      ),
      selectDocSyncRow: this.db.prepare(
        `SELECT rowid, title, abstract, keywords_json, aliases_json, links_json, source, status, superseded_by, verified_at, derived_json,
                code_anchors_json, content_hash, usage_count, appearances, last_used_at
         FROM docs WHERE id = ?`
      ),
      selectDocRowid: this.db.prepare('SELECT rowid FROM docs WHERE id = ?'),
      bumpUsage: this.db.prepare(
        'UPDATE docs SET usage_count = usage_count + 1, last_used_at = ? WHERE id = ?'
      ),
      bumpAppearanceDelta: this.db.prepare(
        `UPDATE docs
         SET appearances = appearances + ?,
             last_used_at = CASE WHEN last_used_at IS NULL OR last_used_at < ? THEN ? ELSE last_used_at END
         WHERE id = ?`
      ),
      selectDocBodyAndRowid: this.db.prepare('SELECT rowid, body FROM docs WHERE id = ?'),
      deleteDocByIdReturningRowid: this.db.prepare('DELETE FROM docs WHERE id = ? RETURNING rowid'),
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
      selectAllDocsForIndex: this.db.prepare('SELECT rowid, * FROM docs'),
      selectAllDocStats: this.db.prepare(
        'SELECT id, usage_count, appearances, last_used_at FROM docs'
      ),
      insertDiff: this.db.prepare(
        `INSERT INTO memory_diffs (id, space_id, trigger, created_at, reverted_at, reverted_ops_json, summary, operations_json)
         VALUES (?, ?, ?, ?, NULL, '[]', ?, ?)`
      ),
      listDiffs: this.db.prepare(
        'SELECT * FROM memory_diffs ORDER BY created_at DESC, rowid DESC LIMIT ?'
      ),
      getDiffById: this.db.prepare('SELECT * FROM memory_diffs WHERE id = ?'),
      listDiffsByIds: this.db.prepare(
        'SELECT * FROM memory_diffs WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC, rowid DESC'
      ),
      markDiffReverted: this.db.prepare('UPDATE memory_diffs SET reverted_at = ? WHERE id = ?'),
      updateDiffRevertedOps: this.db.prepare(
        'UPDATE memory_diffs SET reverted_ops_json = ?, reverted_at = ? WHERE id = ?'
      ),
      insertDreamRun: this.db.prepare(
        `INSERT INTO dream_runs (
           id, ok, mode, trigger, reason, error, summary,
           sessions_scanned, stage1_extracted, stage1_noop, stage2_applied, diff_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ),
      pruneDreamRuns: this.db.prepare(
        `DELETE FROM dream_runs
         WHERE id NOT IN (SELECT id FROM dream_runs ORDER BY created_at DESC, rowid DESC LIMIT 50)`
      ),
      getLastDreamRun: this.db.prepare(
        'SELECT * FROM dream_runs ORDER BY created_at DESC, rowid DESC LIMIT 1'
      ),
      listDreamRuns: this.db.prepare(
        'SELECT * FROM dream_runs ORDER BY created_at DESC, rowid DESC LIMIT ?'
      ),
      getMeta: this.db.prepare('SELECT value FROM meta WHERE key = ?'),
      setMeta: this.db.prepare(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      ),
      countTombstones: this.db.prepare('SELECT count(*) AS c FROM tombstones'),
      countDiffs: this.db.prepare('SELECT count(*) AS c FROM memory_diffs'),
    };

    const rawUpsertTx = this.db.transaction((doc: MemoryV2Doc, contentHash: string): number => {
      const linksArr =
        doc.links ?? (doc.body.includes('[[') ? extractWikiLinks(doc.body, doc.relPath) : []);
      const row = this.stmts.upsertDocReturningRowid.get(
        doc.id,
        doc.spaceId,
        doc.relPath,
        doc.category,
        doc.title,
        doc.abstract,
        doc.keywords.length > 0 ? JSON.stringify(doc.keywords) : '[]',
        doc.aliases && doc.aliases.length > 0 ? JSON.stringify(doc.aliases) : '[]',
        linksArr.length > 0 ? JSON.stringify(linksArr) : '[]',
        doc.body,
        doc.source,
        doc.status === 'deprecated' ? 'deprecated' : 'active',
        doc.supersededBy ?? null,
        doc.verifiedAt ?? null,
        doc.derivedFrom && doc.derivedFrom.length > 0 ? JSON.stringify(doc.derivedFrom) : '[]',
        doc.codeAnchors && doc.codeAnchors.length > 0 ? JSON.stringify(doc.codeAnchors) : '[]',
        contentHash,
        doc.createdAt,
        doc.updatedAt,
        doc.usageCount,
        doc.appearances ?? 0,
        doc.lastUsedAt
      ) as { rowid: number };
      return row.rowid;
    });
    this.upsertIndexTx = (doc, contentHash) => rawUpsertTx.immediate(doc, contentHash);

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
        this.stmts.deleteDocByIdReturningRowid.get(id);
        this.stmts.insertTombstone.run(spaceId, normRel, cHash, tFp, reason, nowIso);
      }
    );
    this.deleteDocTx = (id, spaceId, normRel, cHash, tFp, reason, nowIso) => {
      rawDeleteTx.immediate(id, spaceId, normRel, cHash, tFp, reason, nowIso);
    };

    const rawUndoDeleteTx = this.db.transaction((id: string) => {
      this.stmts.deleteDocByIdReturningRowid.get(id);
    });
    this.undoDeleteDocTx = (id) => {
      rawUndoDeleteTx.immediate(id);
    };

    const rawFlushAppearancesTx = this.db.transaction(
      (entries: readonly [string, { delta: number; lastUsedAt: string }][]) => {
        for (let i = 0; i < entries.length; i++) {
          const [id, info] = entries[i];
          this.stmts.bumpAppearanceDelta.run(info.delta, info.lastUsedAt, info.lastUsedAt, id);
        }
      }
    );
    this.flushAppearancesTx = (entries) => {
      rawFlushAppearancesTx.immediate(entries);
    };

    // 若磁盘已有 .md 而索引表为空（例如用户删掉 index.db 重建），自动 50ms 恢复
    const countRow = this.stmts.countDocs.get() as { c: number };
    if (countRow.c === 0) {
      this.rebuildIndexFromDisk();
    }
    this.lastDataVersion = this.readDataVersion();
  }

  private readDataVersion(): number {
    return Number(this.stmts.dataVersion.get() ?? 0);
  }

  /** 检测其它 SQLite 连接是否写入了 index.db；若版本号变化则立即失效本实例全部内存缓存 */
  private syncExternalDbChanges(): void {
    if (this.closed) return;
    const dv = this.readDataVersion();
    if (dv === this.lastDataVersion) return;
    this.lastDataVersion = dv;
    this.indexLoaded = false;
    this.spaceIndexes.clear();
    this.docById.clear();
    this.linkGraph = null;
    this.spaceCatalog.clear();
    this.lastRenderedIndex.clear();
    this.knownIndexFiles.clear();
    this.hasTombstonesCache = null;
    this.invalidateCaches(undefined, true);
  }

  private clearAppearanceFlushTimer(): void {
    if (this.appearanceFlushTimer !== null) {
      clearTimeout(this.appearanceFlushTimer);
      this.appearanceFlushTimer = null;
    }
  }

  private scheduleAppearanceFlush(): void {
    if (this.closed || this.appearanceFlushTimer !== null) return;
    this.appearanceFlushTimer = setTimeout(() => {
      this.appearanceFlushTimer = null;
      this.flushPendingAppearances();
    }, this.appearanceFlushDebounceMs);
    this.appearanceFlushTimer.unref();
  }

  /** 将内存中缓冲的检索曝光计数批量刷回 SQLite */
  flushPendingAppearances(): void {
    this.clearAppearanceFlushTimer();
    if (this.closed || this.pendingAppearances.size === 0) return;
    const entries = [...this.pendingAppearances.entries()];
    this.pendingAppearances.clear();
    this.flushAppearancesTx(entries);
  }

  close(): void {
    if (this.closed) return;
    this.flushPendingAppearances();
    this.clearAppearanceFlushTimer();
    this.closed = true;
    this.clearSpaceFileCache();
    this.snapshotCache.clear();
    this.spaceCatalog.clear();
    this.lastRenderedIndex.clear();
    this.knownIndexFiles.clear();
    this.clearWrittenDocCache();
    this.spaceIndexes.clear();
    this.docById.clear();
    this.indexLoaded = false;
    this.linkGraph = null;
    this.db.close();
  }

  private invalidateCaches(spaceId?: string, invalidateLinks = true): void {
    this.mutationVersion += 1;
    if (invalidateLinks) this.linkGraph = null;
    this.snapshotCache.clear();
    if (spaceId) {
      this.deleteSpaceFileCache(spaceId);
    } else {
      this.clearSpaceFileCache();
    }
  }

  private getWrittenDocCache(absPath: string): CachedWrittenDoc | undefined {
    const entry = this.writtenDocCache.get(absPath);
    if (!entry) return undefined;
    this.writtenDocCache.delete(absPath);
    this.writtenDocCache.set(absPath, entry);
    return entry;
  }

  private setWrittenDocCache(absPath: string, entry: Omit<CachedWrittenDoc, 'bytes'>): void {
    this.deleteWrittenDocCache(absPath);
    const bytes = (entry.markdown.length + entry.body.length) * 2;
    if (bytes > MAX_WRITTEN_DOC_CACHE_BYTES) return;
    while (
      this.writtenDocCache.size > 0 &&
      (this.writtenDocCache.size >= MAX_WRITTEN_DOC_CACHE_ENTRIES ||
        this.writtenDocCacheBytes + bytes > MAX_WRITTEN_DOC_CACHE_BYTES)
    ) {
      const oldestKey = this.writtenDocCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.deleteWrittenDocCache(oldestKey);
    }
    this.writtenDocCache.set(absPath, { ...entry, bytes });
    this.writtenDocCacheBytes += bytes;
  }

  private deleteWrittenDocCache(absPath: string): void {
    const existing = this.writtenDocCache.get(absPath);
    if (!existing) return;
    this.writtenDocCache.delete(absPath);
    this.writtenDocCacheBytes = Math.max(0, this.writtenDocCacheBytes - existing.bytes);
  }

  private clearWrittenDocCache(): void {
    this.writtenDocCache.clear();
    this.writtenDocCacheBytes = 0;
  }

  private getSpaceFileCache(spaceId: string): CachedSpaceFiles | undefined {
    const entry = this.spaceFileCache.get(spaceId);
    if (!entry) return undefined;
    this.spaceFileCache.delete(spaceId);
    this.spaceFileCache.set(spaceId, entry);
    return entry;
  }

  private setSpaceFileCache(spaceId: string, entry: Omit<CachedSpaceFiles, 'bytes'>): void {
    this.deleteSpaceFileCache(spaceId);
    const bytes = ((entry.profileBody?.length ?? 0) + (entry.indexMarkdown?.length ?? 0)) * 2;
    if (bytes > MAX_SPACE_FILE_CACHE_BYTES) return;
    while (
      this.spaceFileCache.size > 0 &&
      (this.spaceFileCache.size >= MAX_SPACE_FILE_CACHE_ENTRIES ||
        this.spaceFileCacheBytes + bytes > MAX_SPACE_FILE_CACHE_BYTES)
    ) {
      const oldestKey = this.spaceFileCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.deleteSpaceFileCache(oldestKey);
    }
    this.spaceFileCache.set(spaceId, { ...entry, bytes });
    this.spaceFileCacheBytes += bytes;
  }

  private deleteSpaceFileCache(spaceId: string): void {
    const existing = this.spaceFileCache.get(spaceId);
    if (!existing) return;
    this.spaceFileCache.delete(spaceId);
    this.spaceFileCacheBytes = Math.max(0, this.spaceFileCacheBytes - existing.bytes);
  }

  private clearSpaceFileCache(): void {
    this.spaceFileCache.clear();
    this.spaceFileCacheBytes = 0;
  }

  // ---------------------------------------------------------------------------
  // 内存增量 BM25F 倒排索引维护
  // ---------------------------------------------------------------------------

  private getOrCreateSpaceIndex(spaceId: string): SpaceInvertedIndex {
    let idx = this.spaceIndexes.get(spaceId);
    if (!idx) {
      idx = { docs: new Map(), postings: new Map(), totalWeightedLen: 0 };
      this.spaceIndexes.set(spaceId, idx);
    }
    return idx;
  }

  private addIndexedDoc(indexed: IndexedDoc): void {
    const spaceIdx = this.getOrCreateSpaceIndex(indexed.spaceId);
    spaceIdx.docs.set(indexed.id, indexed);
    spaceIdx.totalWeightedLen += indexed.weightedLen;
    this.docById.set(indexed.id, indexed);

    for (const [tok, packed] of indexed.tokenPackedTf) {
      let posting = spaceIdx.postings.get(tok);
      if (!posting) {
        posting = { docs: [indexed], packedTfs: [packed] };
        spaceIdx.postings.set(tok, posting);
      } else {
        posting.docs.push(indexed);
        posting.packedTfs.push(packed);
      }
    }
  }

  private removeIndexedDoc(id: string): IndexedDoc | undefined {
    const prev = this.docById.get(id);
    if (!prev) return undefined;
    this.docById.delete(id);
    const spaceIdx = this.spaceIndexes.get(prev.spaceId);
    if (spaceIdx) {
      spaceIdx.docs.delete(id);
      spaceIdx.totalWeightedLen = Math.max(0, spaceIdx.totalWeightedLen - prev.weightedLen);
      for (const tok of prev.tokenPackedTf.keys()) {
        const posting = spaceIdx.postings.get(tok);
        if (posting) {
          const docs = posting.docs;
          const idx = docs.indexOf(prev);
          if (idx >= 0) {
            const last = docs.length - 1;
            if (idx !== last) {
              docs[idx] = docs[last];
              posting.packedTfs[idx] = posting.packedTfs[last];
            }
            docs.pop();
            posting.packedTfs.pop();
            if (docs.length === 0) spaceIdx.postings.delete(tok);
          }
        }
      }
    }
    return prev;
  }

  private allocDocSlot(): number {
    const slot = this.nextDocSlot++;
    if (slot >= this.visitStamp.length) {
      const nextLen = this.visitStamp.length * 2;
      const nextVisit = new Uint32Array(nextLen);
      nextVisit.set(this.visitStamp);
      this.visitStamp = nextVisit;
      this.slotMatchCount = new Uint16Array(nextLen);
      this.slotMatchedWeight = new Float32Array(nextLen);
      this.slotMatchedIdf = new Float32Array(nextLen);
      this.slotHeaderWeight = new Float32Array(nextLen);
      this.slotTitleWeight = new Float32Array(nextLen);
      this.slotBm25 = new Float32Array(nextLen);
      this.slotFlags = new Uint8Array(nextLen);
    }
    return slot;
  }

  private createIndexedDoc(
    doc: MemoryV2Doc,
    rowid: number,
    contentHash: string,
    titleToks: readonly string[],
    kwToks: readonly string[],
    bodyToks: readonly string[]
  ): IndexedDoc {
    const tokenPackedTf = buildPackedTokenMap(titleToks, kwToks, bodyToks);
    const weightedLen = Math.max(
      1,
      BM25_W_TITLE * titleToks.length +
        BM25_W_KEYWORDS * kwToks.length +
        BM25_W_BODY * bodyToks.length
    );
    const updatedMs = Date.parse(doc.updatedAt);
    const lastUsedMs = doc.lastUsedAt ? Date.parse(doc.lastUsedAt) : Number.NaN;
    return {
      slot: this.allocDocSlot(),
      rowid,
      id: doc.id,
      spaceId: doc.spaceId,
      relPath: doc.relPath,
      category: doc.category,
      title: doc.title,
      abstract: doc.abstract,
      keywords: doc.keywords,
      aliases: doc.aliases ?? [],
      links: doc.links ?? [],
      body: doc.body,
      source: doc.source,
      status: doc.status === 'deprecated' ? 'deprecated' : 'active',
      supersededBy: doc.supersededBy ?? null,
      verifiedAt: doc.verifiedAt ?? null,
      verificationFresh: isMemoryVerificationFresh(doc),
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      updatedMs: Number.isFinite(updatedMs) ? updatedMs : 0,
      usageCount: doc.usageCount,
      appearances: doc.appearances ?? 0,
      lastUsedAt: doc.lastUsedAt,
      lastUsedMs: Number.isFinite(lastUsedMs) ? lastUsedMs : null,
      contentHash,
      tokenPackedTf,
      weightedLen,
    };
  }

  private ensureSearchIndexLoaded(): void {
    this.syncExternalDbChanges();
    if (this.indexLoaded) return;
    this.spaceIndexes.clear();
    this.docById.clear();
    this.nextDocSlot = 0;
    this.visitEpoch = 0;
    this.visitStamp.fill(0);
    this.linkGraph = null;

    const rows = this.stmts.selectAllDocsForIndex.all() as DocRow[];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const pending = this.pendingAppearances.get(r.id);
      const doc = rowToDoc(r, pending);
      const titleToks = tokenizeToArray(doc.title);
      const kwToks = tokenizeToArray(buildKeywordsIndexSource(doc));
      const bodyToks = tokenizeToArray(doc.body);
      const indexed = this.createIndexedDoc(
        doc,
        r.rowid ?? i + 1,
        r.content_hash,
        titleToks,
        kwToks,
        bodyToks
      );
      this.addIndexedDoc(indexed);
    }
    this.indexLoaded = true;
  }

  private getLinkGraph(): LinkGraph {
    if (this.linkGraph) return this.linkGraph;
    this.ensureSearchIndexLoaded();
    const outgoing = new Map<string, string[]>();
    const incoming = new Map<string, string[]>();

    for (const doc of this.docById.values()) {
      if (doc.links.length === 0) continue;
      const targets: string[] = [];
      for (let j = 0; j < doc.links.length; j++) {
        const targetId = `${doc.spaceId}/${doc.links[j]}`;
        if (targetId === doc.id) continue;
        targets.push(targetId);
        let rev = incoming.get(targetId);
        if (!rev) {
          rev = [];
          incoming.set(targetId, rev);
        }
        rev.push(doc.id);
      }
      if (targets.length > 0) outgoing.set(doc.id, targets);
    }

    this.linkGraph = { outgoing, incoming };
    return this.linkGraph;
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

  private hasAnyTombstones(): boolean {
    if (this.hasTombstonesCache === null) {
      this.hasTombstonesCache = Boolean(this.stmts.hasTombstones.get());
    }
    return this.hasTombstonesCache;
  }

  /** 判断某条写入是否命中 Tombstone（按路径 / 精确内容哈希 / 归一化指纹） */
  isBlockedByTombstone(spaceId: string, relPath: string, body: string): boolean {
    this.syncExternalDbChanges();
    if (!this.hasAnyTombstones()) return false;
    const cHash = sha256(body.trim());
    const tFp = topicFingerprint(body);
    const hit = this.stmts.isTombstoned.get(spaceId, relPath, cHash, tFp);
    return Boolean(hit);
  }

  private clearMatchingTombstones(spaceId: string, relPath: string, body: string): void {
    if (!this.hasAnyTombstones()) return;
    const cHash = sha256(body.trim());
    const tFp = topicFingerprint(body);
    const res = this.stmts.clearTombstones.run(spaceId, relPath, cHash, tFp);
    if (res.changes > 0) {
      this.hasTombstonesCache = null;
    }
  }

  private upsertIndexRow(doc: MemoryV2Doc, contentHash?: string): number {
    const hash = contentHash ?? sha256(doc.body.trim());
    const rowid = this.upsertIndexTx(doc, hash);

    if (this.indexLoaded) {
      const titleToks = tokenizeToArray(doc.title);
      const kwToks = tokenizeToArray(buildKeywordsIndexSource(doc));
      const bodyToks = tokenizeToArray(doc.body);
      const prev = this.removeIndexedDoc(doc.id);
      const indexed = this.createIndexedDoc(doc, rowid, hash, titleToks, kwToks, bodyToks);
      this.addIndexedDoc(indexed);
      const prevLinks = prev?.links ?? [];
      const nextLinks = indexed.links;
      if (
        prevLinks.length !== nextLinks.length ||
        prevLinks.some((l, idx) => l !== nextLinks[idx])
      ) {
        this.linkGraph = null;
      }
    }

    return rowid;
  }

  private getOrLoadSpaceCatalog(spaceId: string): Map<string, IndexDocEntry> {
    let cat = this.spaceCatalog.get(spaceId);
    if (!cat) {
      cat = new Map();
      const rows = this.stmts.selectSpaceIndexRows.all(spaceId) as {
        rel_path: string;
        category: string;
        title: string;
        abstract: string;
        updated_at: string;
        usage_count: number;
        appearances: number;
        status?: string;
      }[];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const id = `${spaceId}/${r.rel_path}`;
        const pending = this.pendingAppearances.get(id);
        cat.set(r.rel_path, {
          relPath: r.rel_path,
          category: inferCategoryFromRelPath(r.rel_path),
          title: r.title,
          abstract: r.abstract,
          updatedAt: r.updated_at,
          usageCount: r.usage_count,
          appearances: (r.appearances ?? 0) + (pending?.delta ?? 0),
          ...(r.status === 'deprecated' ? { status: 'deprecated' as const } : {}),
        });
      }
      this.spaceCatalog.set(spaceId, cat);
    }
    return cat;
  }

  /** 1ms 纯模板重渲染空间根目录 INDEX.md（目录内容字节一致时跳过冗余写盘） */
  refreshSpaceIndex(
    spaceId: string,
    opts?: { forceWrite?: boolean; invalidateLinks?: boolean }
  ): string {
    const spaceDir = this.resolveSpaceDir(spaceId);
    const cat = this.getOrLoadSpaceCatalog(spaceId);
    const entries = [...cat.values()];
    const md = renderIndexMarkdown(spaceId, entries);

    const unchanged =
      !opts?.forceWrite &&
      this.knownIndexFiles.has(spaceId) &&
      this.lastRenderedIndex.get(spaceId) === md;

    if (!unchanged && (entries.length > 0 || fs.existsSync(spaceDir))) {
      writeFileAtomicWithSig(path.join(spaceDir, MEMORY_V2_INDEX_FILE), md, this.knownDirs);
      this.lastRenderedIndex.set(spaceId, md);
      this.knownIndexFiles.add(spaceId);
      this.invalidateCaches(spaceId, opts?.invalidateLinks ?? true);
    } else if (opts?.invalidateLinks) {
      this.linkGraph = null;
    }

    return md;
  }

  /**
   * 同步写入或原地更新一篇记忆文档：
   * - 脱敏 + Prompt 注入扫描 + Tombstone 防复活；
   * - 高权威记忆冲突护栏（非 user_stated 后台写入绝不静默覆写 user_stated）；
   * - 原子写盘 + 增量索引 + INDEX.md 按需刷新。
   */
  writeDoc(input: WriteMemoryV2Input): WriteMemoryV2Result {
    this.syncExternalDbChanges();
    const rawBody = input.body.trim();
    if (!rawBody) return { status: 'rejected', reason: 'Memory content cannot be empty.' };
    // 统一落盘边界：主内容命中密钥/凭据直接拒绝，不写盘、不回显命中片段。
    // codeAnchors 摘录仍走下方 redactSecrets 脱敏后保留（来自代码的派生片段不是用户写入正文）。
    const secretScanFields = [
      rawBody,
      input.title ?? '',
      input.abstract ?? '',
      input.relPath,
      input.supersededBy ?? '',
      ...(input.keywords ?? []),
      ...(input.aliases ?? []),
    ];
    if (secretScanFields.some((field) => hasRedactableSecret(field))) {
      return {
        status: 'rejected',
        reason: 'Rejected: memory contains sensitive secrets or credentials and was not saved.',
      };
    }
    // 在途 Dreaming 的迟到写回：捕获代次后空间被删则拒绝，不把刚删掉的目录重建出来。
    // 只约束带 expectedSpaceGeneration 的 dreaming 写回；直接写入与重建空间的新会话不受影响。
    if (
      input.expectedSpaceGeneration !== undefined &&
      input.expectedSpaceGeneration !== this.spaceGeneration(input.spaceId)
    ) {
      return {
        status: 'rejected',
        reason: 'Memory space was deleted since consolidation started.',
      };
    }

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

    const nowIso = (input.now ?? new Date()).toISOString();
    let beforeMarkdown: string | null = null;
    let prevParsed: { frontmatter: MemoryV2Frontmatter; body: string } | null = null;

    const cachedPrev = this.getWrittenDocCache(absPath);
    if (cachedPrev) {
      const curSig = statFileSig(absPath);
      if (curSig && curSig === cachedPrev.sig) {
        beforeMarkdown = cachedPrev.markdown;
        prevParsed = { frontmatter: cachedPrev.frontmatter, body: cachedPrev.body };
      } else if (curSig) {
        beforeMarkdown = readFileIfExists(absPath);
        prevParsed = beforeMarkdown ? parseMemoryMarkdown(beforeMarkdown, normRel, nowIso) : null;
      } else {
        this.deleteWrittenDocCache(absPath);
      }
    } else {
      beforeMarkdown = readFileIfExists(absPath);
      prevParsed = beforeMarkdown ? parseMemoryMarkdown(beforeMarkdown, normRel, nowIso) : null;
    }

    if (input.expectedContentHash !== undefined && prevParsed !== null) {
      const existingHash = sha256(prevParsed.body.trim());
      if (existingHash !== input.expectedContentHash) {
        return {
          status: 'blocked',
          reason: 'Concurrent modification detected (contentHash mismatch).',
        };
      }
    }

    if (allowResurrect) {
      this.clearMatchingTombstones(input.spaceId, normRel, safeBody);
    }

    const incomingSource: MemoryV2Source =
      input.source ?? prevParsed?.frontmatter.source ?? 'observed';
    const category = inferCategoryFromRelPath(normRel);

    let finalTitle = safeTitle;
    let finalAbstract = safeAbstract;
    let finalBody = safeBody;
    let finalSource: MemoryV2Source = incomingSource;
    const rawKeywords =
      input.keywords && input.keywords.length > 0
        ? input.keywords
        : prevParsed?.frontmatter.keywords.length
          ? prevParsed.frontmatter.keywords
          : extractDefaultKeywords(safeTitle, safeBody);
    const cleanedKeywords = sanitizeMemoryKeywords(rawKeywords);
    let finalKeywords =
      cleanedKeywords.length > 0
        ? cleanedKeywords
        : sanitizeMemoryKeywords(extractDefaultKeywords(safeTitle, safeBody));

    let conflictExposed = false;
    let conflict: WriteMemoryV2ConflictInfo | undefined;
    let conflictWith: string[] | undefined;
    let similarExisting: SimilarMemoryHint[] | undefined;

    // 高权威记忆写护栏（仅在后台/非显式 user_stated 写入且非 allowResurrect 时触发）
    if (input.source !== 'user_stated' && !allowResurrect) {
      if (prevParsed && prevParsed.frontmatter.source === 'user_stated') {
        // Case A：试图覆写已有 user_stated 记忆 -> 保留原核心正文与 user_stated 权威，幂等追加 Pending Conflict
        const { coreBody: existingCore, conflictSection: existingConflict } =
          splitPendingConflictSection(prevParsed.body);
        const existingNorm = normalizeWhitespaceLower(existingCore);
        const incomingNorm = normalizeWhitespaceLower(safeBody);
        finalSource = 'user_stated';
        if (existingNorm && !incomingNorm.includes(existingNorm)) {
          finalTitle = prevParsed.frontmatter.title;
          finalAbstract = prevParsed.frontmatter.abstract;
          finalKeywords = [
            ...new Set([...prevParsed.frontmatter.keywords, ...finalKeywords]),
          ].slice(0, MEMORY_V2_MAX_KEYWORDS);
          finalBody = appendPendingConflictBlock(prevParsed.body, safeBody, nowIso.slice(0, 10));
          conflictExposed = true;
          conflict = {
            kind: 'overwrite_user_stated',
            existingPath: normRel,
            existingTitle: prevParsed.frontmatter.title,
            reason:
              'Preserved existing user_stated memory and appended conflicting observation under ## Pending Conflict.',
          };
          conflictWith = [normRel];
        } else if (existingConflict) {
          // 挂起冲突只有用户明确裁决（user_stated 写入）才能解除
          const { coreBody: incomingCore, conflictSection: incomingConflict } =
            splitPendingConflictSection(safeBody);
          const conflict = mergePendingConflictSections(existingConflict, incomingConflict);
          if (conflict !== incomingConflict) finalBody = `${incomingCore}\n\n${conflict}`;
        }
      } else if (
        beforeMarkdown === null &&
        (category === 'decisions' || category === 'preferences')
      ) {
        // Case B：在 decisions/ 或 preferences/ 新建 observed 文档 -> 快速探测同空间 user_stated 兄弟冲突
        const candidates = this.findSimilarDocs({
          spaceId: input.spaceId,
          excludeRelPath: normRel,
          title: safeTitle,
          abstract: safeAbstract,
          keywords: finalKeywords,
          aliases: input.aliases,
          body: safeBody,
          limit: 3,
        });
        if (candidates.length > 0) {
          this.ensureSearchIndexLoaded();
          const userStatedHits = candidates.filter((hint) => {
            const existingDoc = this.docById.get(`${input.spaceId}/${hint.path}`);
            return (
              existingDoc?.source === 'user_stated' &&
              (existingDoc.category === category ||
                existingDoc.category === 'decisions' ||
                existingDoc.category === 'preferences' ||
                existingDoc.category === 'profile')
            );
          });
          if (userStatedHits.length > 0) {
            conflictExposed = true;
            conflictWith = userStatedHits.map((h) => h.path);
            similarExisting = userStatedHits;
            conflict = {
              kind: 'sibling_user_stated',
              existingPath: userStatedHits[0].path,
              existingTitle: userStatedHits[0].title,
              reason: `Incoming observed ${category} note overlaps existing user_stated memory ${userStatedHits[0].path}.`,
            };
          }
        }
      }
    }

    const rawAliases =
      input.aliases !== undefined
        ? input.aliases.map((a) => redactSecrets(a.trim())).filter(Boolean)
        : (prevParsed?.frontmatter.aliases ?? []);
    const aliases = [...new Set(rawAliases)];

    const mergedDerived = input.replaceDerivedFrom
      ? [...new Set(input.derivedFrom ?? [])]
      : [
          ...new Set([
            ...(prevParsed?.frontmatter.derivedFrom ?? []),
            ...(input.derivedFrom ?? []),
          ]),
        ];

    const finalStatus: MemoryV2Status | undefined =
      input.status === 'deprecated'
        ? 'deprecated'
        : input.status === 'active'
          ? undefined
          : prevParsed?.frontmatter.status;
    const rawSuperseded =
      input.supersededBy === null
        ? undefined
        : input.supersededBy !== undefined
          ? (normalizeMemoryRelPath(input.supersededBy) ?? undefined)
          : finalStatus === 'deprecated'
            ? prevParsed?.frontmatter.supersededBy
            : undefined;
    const finalSupersededBy =
      rawSuperseded && rawSuperseded !== normRel ? rawSuperseded : undefined;
    const finalVerifiedAt =
      input.verify === true
        ? nowIso
        : input.verifiedAt === null
          ? undefined
          : input.verifiedAt !== undefined
            ? input.verifiedAt.trim() || undefined
            : prevParsed?.frontmatter.verifiedAt;

    const finalCodeAnchors =
      input.codeAnchors !== undefined
        ? normalizeCodeAnchors(input.codeAnchors).map((anchor) => ({
            ...anchor,
            excerpt: redactSecrets(anchor.excerpt),
          }))
        : (prevParsed?.frontmatter.codeAnchors ?? []);

    const frontmatter: MemoryV2Frontmatter = {
      title: finalTitle,
      abstract: finalAbstract,
      keywords: finalKeywords,
      ...(aliases.length > 0 ? { aliases } : {}),
      source: finalSource,
      ...(finalStatus ? { status: finalStatus } : {}),
      ...(finalSupersededBy ? { supersededBy: finalSupersededBy } : {}),
      ...(finalVerifiedAt ? { verifiedAt: finalVerifiedAt } : {}),
      createdAt: input.createdAt ?? prevParsed?.frontmatter.createdAt ?? nowIso,
      updatedAt: nowIso,
      ...(mergedDerived.length > 0 ? { derivedFrom: mergedDerived } : {}),
      ...(finalCodeAnchors.length > 0 ? { codeAnchors: finalCodeAnchors } : {}),
    };

    const afterMarkdown = serializeMemoryMarkdown(frontmatter, finalBody);
    const writtenSig = writeFileAtomicWithSig(absPath, afterMarkdown, this.knownDirs);
    this.setWrittenDocCache(absPath, {
      sig: writtenSig,
      markdown: afterMarkdown,
      frontmatter,
      body: finalBody,
    });

    const id = `${input.spaceId}/${normRel}`;
    const pending = this.pendingAppearances.get(id);
    if (pending) this.pendingAppearances.delete(id);

    let usageCount = 0;
    let appearances = 0;
    let lastUsedAt: string | null = null;

    if (this.indexLoaded) {
      const memDoc = this.docById.get(id);
      if (memDoc) {
        usageCount = memDoc.usageCount;
        // memDoc.appearances 已实时叠加了 pending.delta，不可重复加
        appearances = memDoc.appearances;
        lastUsedAt = memDoc.lastUsedAt;
      }
    } else {
      const existingRow = this.stmts.selectDocStats.get(id) as
        | {
            rowid: number;
            content_hash: string;
            usage_count: number;
            appearances: number;
            last_used_at: string | null;
          }
        | undefined;
      if (existingRow) {
        usageCount = existingRow.usage_count;
        appearances = (existingRow.appearances ?? 0) + (pending?.delta ?? 0);
        lastUsedAt = maxIsoTimestamp(existingRow.last_used_at, pending?.lastUsedAt);
      }
    }

    const links = finalBody.includes('[[') ? extractWikiLinks(finalBody, normRel) : [];
    const doc: MemoryV2Doc = {
      id,
      spaceId: input.spaceId,
      relPath: normRel,
      category,
      title: frontmatter.title,
      abstract: frontmatter.abstract,
      keywords: frontmatter.keywords,
      ...(aliases.length > 0 ? { aliases } : {}),
      ...(links.length > 0 ? { links } : {}),
      body: finalBody,
      source: frontmatter.source,
      ...(frontmatter.status ? { status: frontmatter.status } : {}),
      ...(frontmatter.supersededBy ? { supersededBy: frontmatter.supersededBy } : {}),
      ...(frontmatter.verifiedAt ? { verifiedAt: frontmatter.verifiedAt } : {}),
      createdAt: frontmatter.createdAt,
      updatedAt: frontmatter.updatedAt,
      ...(frontmatter.derivedFrom ? { derivedFrom: frontmatter.derivedFrom } : {}),
      ...(frontmatter.codeAnchors && frontmatter.codeAnchors.length > 0
        ? { codeAnchors: frontmatter.codeAnchors }
        : {}),
      usageCount,
      appearances,
      lastUsedAt,
    };

    const contentHash = sha256(doc.body.trim());
    this.upsertIndexRow(doc, contentHash);

    // 增量更新空间目录缓存并按需刷新 INDEX.md
    const cat = this.getOrLoadSpaceCatalog(input.spaceId);
    cat.set(normRel, {
      relPath: normRel,
      category,
      title: doc.title,
      abstract: doc.abstract,
      updatedAt: doc.updatedAt,
      usageCount: doc.usageCount,
      appearances: doc.appearances ?? 0,
      ...(doc.status === 'deprecated' ? { status: 'deprecated' as const } : {}),
    });
    this.refreshSpaceIndex(input.spaceId, { invalidateLinks: false });

    // profile.md 变更或外部热前缀缓存需立即失效
    if (normRel === 'profile.md') {
      this.invalidateCaches(input.spaceId, false);
    }

    return {
      status: 'written',
      doc,
      beforeMarkdown,
      afterMarkdown,
      ...(conflictExposed ? { conflictExposed, conflict, conflictWith } : {}),
      ...(similarExisting && similarExisting.length > 0 ? { similarExisting } : {}),
    };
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
      status: parsed.frontmatter.status ?? 'active',
      supersededBy: parsed.frontmatter.supersededBy ?? null,
      verifiedAt: parsed.frontmatter.verifiedAt ?? null,
      derivedFrom: parsed.frontmatter.derivedFrom,
      codeAnchors: parsed.frontmatter.codeAnchors ?? [],
      allowResurrect: true,
    });
  }

  /** 读取单篇记忆（从磁盘权威文件读，若磁盘曾被外部编辑器改动则顺手同步索引） */
  readDoc(
    spaceId: string,
    relPath: string,
    opts: { recordUsage?: boolean } = {}
  ): MemoryV2Doc | null {
    this.syncExternalDbChanges();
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

    const row = this.stmts.selectDocSyncRow.get(id) as
      | {
          rowid: number;
          title: string;
          abstract: string;
          keywords_json: string;
          aliases_json: string;
          links_json: string;
          source: string;
          status?: string;
          superseded_by?: string | null;
          verified_at?: string | null;
          derived_json: string;
          code_anchors_json?: string;
          content_hash: string;
          usage_count: number;
          appearances: number;
          last_used_at: string | null;
        }
      | undefined;

    const pending = this.pendingAppearances.get(id);
    let usageCount = row?.usage_count ?? 0;
    const appearances = (row?.appearances ?? 0) + (pending?.delta ?? 0);
    let lastUsedAt = maxIsoTimestamp(row?.last_used_at, pending?.lastUsedAt);

    const links = extractWikiLinks(parsed.body, normRel);
    const derivedFrom = parsed.frontmatter.derivedFrom;
    const derivedSessions =
      derivedFrom && derivedFrom.length > 0 ? this.lookupDerivedSessions(derivedFrom) : undefined;
    const aliases = parsed.frontmatter.aliases;
    const codeAnchors = parsed.frontmatter.codeAnchors;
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
      ...(parsed.frontmatter.status ? { status: parsed.frontmatter.status } : {}),
      ...(parsed.frontmatter.supersededBy ? { supersededBy: parsed.frontmatter.supersededBy } : {}),
      ...(parsed.frontmatter.verifiedAt ? { verifiedAt: parsed.frontmatter.verifiedAt } : {}),
      createdAt: parsed.frontmatter.createdAt,
      updatedAt: parsed.frontmatter.updatedAt,
      ...(derivedFrom ? { derivedFrom } : {}),
      ...(codeAnchors && codeAnchors.length > 0 ? { codeAnchors } : {}),
      ...(derivedSessions && derivedSessions.length > 0 ? { derivedSessions } : {}),
      usageCount,
      appearances,
      lastUsedAt,
    };

    const diskHash = sha256(doc.body.trim());
    const needsSync =
      !row ||
      row.content_hash !== diskHash ||
      row.title !== doc.title ||
      row.abstract !== doc.abstract ||
      row.source !== doc.source ||
      (row.status ?? 'active') !== (doc.status ?? 'active') ||
      (row.superseded_by ?? null) !== (doc.supersededBy ?? null) ||
      (row.verified_at ?? null) !== (doc.verifiedAt ?? null) ||
      row.keywords_json !== JSON.stringify(doc.keywords) ||
      (row.aliases_json ?? '[]') !== JSON.stringify(doc.aliases ?? []) ||
      (row.links_json ?? '[]') !== JSON.stringify(doc.links ?? []) ||
      (row.derived_json ?? '[]') !== JSON.stringify(doc.derivedFrom ?? []) ||
      (row.code_anchors_json ?? '[]') !== JSON.stringify(doc.codeAnchors ?? []);

    if (needsSync) {
      if (pending) this.pendingAppearances.delete(id);
      this.upsertIndexRow(doc, diskHash);
      const cat = this.getOrLoadSpaceCatalog(spaceId);
      cat.set(normRel, {
        relPath: normRel,
        category: doc.category,
        title: doc.title,
        abstract: doc.abstract,
        updatedAt: doc.updatedAt,
        usageCount: doc.usageCount,
        appearances: doc.appearances ?? 0,
        ...(doc.status === 'deprecated' ? { status: 'deprecated' as const } : {}),
      });
      this.refreshSpaceIndex(spaceId, { invalidateLinks: true });
      this.setWrittenDocCache(absPath, {
        sig: `${st.mtimeMs}:${st.ctimeMs}:${st.size}`,
        markdown: raw,
        frontmatter: parsed.frontmatter,
        body: parsed.body,
      });
      this.invalidateCaches(spaceId);
    }

    if (opts.recordUsage) {
      const nowIso = new Date().toISOString();
      usageCount += 1;
      lastUsedAt = maxIsoTimestamp(lastUsedAt, nowIso);
      this.stmts.bumpUsage.run(nowIso, id);
      doc.usageCount = usageCount;
      doc.lastUsedAt = lastUsedAt;
      if (this.indexLoaded) {
        const memDoc = this.docById.get(id);
        if (memDoc) {
          memDoc.usageCount = usageCount;
          memDoc.lastUsedAt = lastUsedAt;
          memDoc.lastUsedMs = lastUsedAt ? Date.parse(lastUsedAt) : null;
        }
      }
      const catEntry = this.spaceCatalog.get(spaceId)?.get(normRel);
      if (catEntry) catEntry.usageCount = usageCount;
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
   * 1. 立即移除磁盘 .md 与 docs 表/内存索引；
   * 2. 写入 tombstones 表阻断后台异步任务复活；
   * 3. 1ms 重刷新 INDEX.md。
   */
  deleteDoc(
    spaceId: string,
    relPath: string,
    reason = 'user_delete'
  ): { deleted: boolean; beforeMarkdown: string | null } {
    this.syncExternalDbChanges();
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
    const row = this.stmts.selectDocBodyAndRowid.get(id) as
      | { rowid: number; body: string }
      | undefined;
    const bodyText = parsed?.body ?? row?.body ?? '';

    if (!existedOnDisk && !row) return { deleted: false, beforeMarkdown: null };

    if (existedOnDisk) {
      try {
        fs.unlinkSync(absPath);
      } catch {}
    }

    this.deleteWrittenDocCache(absPath);
    this.pendingAppearances.delete(id);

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
    this.hasTombstonesCache = true;

    if (this.indexLoaded) {
      const removed = this.removeIndexedDoc(id);
      if (removed && removed.links.length > 0) this.linkGraph = null;
    }

    const cat = this.spaceCatalog.get(spaceId);
    if (cat) cat.delete(normRel);
    this.refreshSpaceIndex(spaceId, { invalidateLinks: true });
    if (normRel === 'profile.md') {
      this.invalidateCaches(spaceId, false);
    }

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

  /** 空间当前代次：removeSpace 每执行一次 +1；Dreaming 用它识别「捕获后空间已被删」 */
  spaceGeneration(spaceId: string): number {
    return this.spaceGenerations.get(spaceId) ?? 0;
  }

  /**
   * 彻底删除一个记忆空间（Bot / 聊天 / 项目被删时调用）：
   * 1. 清 index.db 里属于它的行：docs、墓碑、会话游标、可撤回 Diff、L2 会话 FTS 索引；
   * 2. 清本实例里属于它的内存索引与缓存（BM25F 倒排、空间目录、热快照、写入与目录缓存）；
   * 3. 删掉 `<root>/<group>/<id>` 目录（Markdown 权威源 + INDEX.md），空了的分组目录一并收掉；
   * 4. 空间代次 +1：捕获旧代次的在途 Dreaming 写回被拒绝，不会重建目录；
   *    同 id 空间重建后的直接写入与新一轮 dreaming 用的是新代次，不受影响。
   * global 与其他空间的行、内存索引、目录一概不动。spaceId 非法时抛错而不是猜一个目录。
   */
  removeSpace(spaceId: string): { removed: boolean; docs: number; sessionFiles: string[] } {
    if (spaceId === 'global') {
      throw new Error('refusing to remove the global memory space');
    }
    const spaceDir = this.resolveSpaceDir(spaceId);
    this.syncExternalDbChanges();

    const docIds = (
      this.db.prepare('SELECT id FROM docs WHERE space_id = ?').all(spaceId) as { id: string }[]
    ).map((row) => row.id);
    // 该空间登记过的会话文件；删完要由调用方驱逐 L2 搜索缓存（同 forgetSession 的约定）
    const sessionFiles = [
      ...new Set([
        ...(
          this.db
            .prepare('SELECT session_file AS file FROM session_cursors WHERE space_id = ?')
            .all(spaceId) as { file: string }[]
        ).map((row) => row.file),
        ...(
          this.db
            .prepare('SELECT file_path AS file FROM session_fts_files WHERE space_id = ?')
            .all(spaceId) as { file: string }[]
        ).map((row) => row.file),
      ]),
    ].filter((file) => typeof file === 'string' && file.length > 0);

    const removedSessionIds = (
      this.db
        .prepare(
          `SELECT DISTINCT session_id FROM session_cursors WHERE space_id = ?
           UNION SELECT DISTINCT session_id FROM session_fts_files WHERE space_id = ?
           UNION SELECT DISTINCT session_id FROM session_turns WHERE space_id = ?`
        )
        .all(spaceId, spaceId, spaceId) as { session_id: string }[]
    ).map((row) => row.session_id);
    this.db
      .transaction(() => {
        markSessionFtsRevoked(this.db, { sessionIds: removedSessionIds, spaceIds: [spaceId] });
        this.db.prepare('DELETE FROM docs WHERE space_id = ?').run(spaceId);
        this.db.prepare('DELETE FROM tombstones WHERE space_id = ?').run(spaceId);
        this.db.prepare('DELETE FROM session_cursors WHERE space_id = ?').run(spaceId);
        this.db.prepare('DELETE FROM memory_diffs WHERE space_id = ?').run(spaceId);
        this.db.prepare('DELETE FROM session_fts_files WHERE space_id = ?').run(spaceId);
        // contentless FTS 只按 rowid 删除；先删 FTS 再删元数据表（同 forgetSession）
        this.db
          .prepare(
            'DELETE FROM session_turns_fts WHERE rowid IN (SELECT id FROM session_turns WHERE space_id = ?)'
          )
          .run(spaceId);
        this.db.prepare('DELETE FROM session_turns WHERE space_id = ?').run(spaceId);
      })
      .immediate();

    // 内存索引与缓存：删除后不能靠它们把已删空间还回来
    if (this.indexLoaded) {
      for (const id of docIds) this.removeIndexedDoc(id);
    }
    this.spaceIndexes.delete(spaceId);
    this.spaceCatalog.delete(spaceId);
    this.lastRenderedIndex.delete(spaceId);
    this.knownIndexFiles.delete(spaceId);
    for (const id of docIds) this.pendingAppearances.delete(id);
    const dirPrefix = `${spaceDir}${path.sep}`;
    for (const file of [...this.writtenDocCache.keys()]) {
      if (file === spaceDir || file.startsWith(dirPrefix)) this.writtenDocCache.delete(file);
    }
    for (const dir of [...this.knownDirs]) {
      if (dir === spaceDir || dir.startsWith(dirPrefix)) this.knownDirs.delete(dir);
    }
    this.linkGraph = null;
    // mutationVersion++ / snapshotCache / spaceFileCache 统一走这里
    this.invalidateCaches(spaceId, false);

    const existedOnDisk = fs.existsSync(spaceDir);
    if (existedOnDisk) {
      fs.rmSync(spaceDir, { recursive: true, force: true });
      // 分组目录空了也收掉（v2/projects|bots|chats），根目录永远保留；下次写入会 mkdirSync 重建
      const groupDir = path.dirname(spaceDir);
      try {
        if (groupDir !== this.rootDir && fs.readdirSync(groupDir).length === 0) {
          fs.rmdirSync(groupDir);
        }
      } catch {}
    }
    this.spaceGenerations.set(spaceId, this.spaceGeneration(spaceId) + 1);
    return { removed: existedOnDisk || docIds.length > 0, docs: docIds.length, sessionFiles };
  }

  /**
   * 批量递增主动精读/显式使用次数（`usage_count`）与最近使用时间。
   * 仅用于显式精读/应用信号；`memory_search` / 派发召回曝光请使用 `recordAppearances`，
   * 严格区分「检索曝光（Retrieval）」与「主动采纳（Application）」。
   */
  recordUsage(docIds: readonly string[], now = new Date()): number {
    const uniqueIds = [...new Set(docIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return 0;
    const nowIso = now.toISOString();
    const updatedIds: string[] = [];
    this.db
      .transaction(() => {
        for (const id of uniqueIds) {
          const info = this.stmts.bumpUsage.run(nowIso, id);
          if (info.changes > 0) updatedIds.push(id);
        }
      })
      .immediate();
    for (const id of updatedIds) {
      if (this.indexLoaded) {
        const memDoc = this.docById.get(id);
        if (memDoc) {
          memDoc.usageCount += 1;
          memDoc.lastUsedAt = maxIsoTimestamp(memDoc.lastUsedAt, nowIso);
          memDoc.lastUsedMs = memDoc.lastUsedAt ? Date.parse(memDoc.lastUsedAt) : null;
        }
      }
      const split = splitDocId(id);
      if (split) {
        const catEntry = this.spaceCatalog.get(split.spaceId)?.get(split.relPath);
        if (catEntry) {
          catEntry.usageCount += 1;
        }
      }
    }
    return updatedIds.length;
  }

  /**
   * 批量递增检索曝光次数（`appearances`）与最近触达时间（供 Agent `memory_search` 与秘书派发召回使用；
   * 绝不递增 `usage_count`，避免被动检索曝光冒充模型主动精读；UI 设置页搜索也不调用此方法）。
   */
  recordAppearances(docIds: readonly string[], now = new Date()): number {
    const uniqueIds = [...new Set(docIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return 0;
    const nowIso = now.toISOString();
    const stmt = this.db.prepare(
      `UPDATE docs
       SET appearances = appearances + 1,
           last_used_at = CASE WHEN last_used_at IS NULL OR last_used_at < ? THEN ? ELSE last_used_at END
       WHERE id = ?`
    );
    const updatedIds: string[] = [];
    this.db
      .transaction(() => {
        for (const id of uniqueIds) {
          const info = stmt.run(nowIso, nowIso, id);
          if (info.changes > 0) updatedIds.push(id);
        }
      })
      .immediate();
    for (const id of updatedIds) {
      if (this.indexLoaded) {
        const memDoc = this.docById.get(id);
        if (memDoc) {
          memDoc.appearances += 1;
          memDoc.lastUsedAt = maxIsoTimestamp(memDoc.lastUsedAt, nowIso);
          memDoc.lastUsedMs = memDoc.lastUsedAt ? Date.parse(memDoc.lastUsedAt) : null;
        }
      }
      const split = splitDocId(id);
      if (split) {
        const catEntry = this.spaceCatalog.get(split.spaceId)?.get(split.relPath);
        if (catEntry) {
          catEntry.appearances = (catEntry.appearances ?? 0) + 1;
        }
      }
    }
    return updatedIds.length;
  }

  /**
   * 亚毫秒级双语内存 BM25F 倒排检索 + 概念组覆盖度门控 + 分类/热度时间衰减 +
   * 权威度与意图加权 + 单调保序 1-hop Wiki 互链召回。
   * 无关查询干净返回空数组（0% FPR），且零同步写盘/写库开销。
   */
  search(input: SearchMemoryV2Input): MemoryV2SearchHit[] {
    const limit = Math.max(1, Math.min(50, input.limit ?? 10));
    if (!input.query.trim() || input.spaceIds.length === 0) return [];

    const parsed = parseSearchQuery(input.query, { buildFtsMatch: false });
    if (parsed.conceptGroups.length === 0) return [];

    this.ensureSearchIndexLoaded();

    // 1. 收集请求空间及其总文档数与平均加权文档长度
    const activeSpaces: SpaceInvertedIndex[] = [];
    const seenSpaces = new Set<string>();
    let totalDocs = 0;
    let totalWeightedLen = 0;
    for (let i = 0; i < input.spaceIds.length; i++) {
      const sid = input.spaceIds[i];
      if (seenSpaces.has(sid)) continue;
      seenSpaces.add(sid);
      const sp = this.spaceIndexes.get(sid);
      if (sp && sp.docs.size > 0) {
        activeSpaces.push(sp);
        totalDocs += sp.docs.size;
        totalWeightedLen += sp.totalWeightedLen;
      }
    }
    if (totalDocs === 0) return [];

    const avgWeightedLen = totalWeightedLen / totalDocs;
    const groups = parsed.conceptGroups;

    // 2. 预过滤在当前空间中 df>0 的活跃检索词，计算语料 IDF 与未见实词分母
    let epoch = ++this.visitEpoch;
    if (epoch >= 0xffff_fffe) {
      this.visitStamp.fill(0);
      this.visitEpoch = 1;
      epoch = 1;
    }
    const stamp = this.visitStamp;
    const candidates: IndexedDoc[] = [];

    const calcIdf = (df: number): number => Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
    const maxCorpusIdf = calcIdf(0);
    const rareCorpusIdf = calcIdf(Math.min(1, totalDocs));
    const unseenCjkIdf = Math.min(1.2, rareCorpusIdf * 0.4);

    interface CompiledSearchTerm {
      token: string;
      idf: number;
      weight: number;
      denomWeight: number;
      df: number;
      isStrong: boolean;
    }

    const activeTerms: CompiledSearchTerm[] = [];
    const numSpaces = activeSpaces.length;
    let effectiveTotalWeight = 0;
    let totalIdfWeight = 0;
    let unseenAsciiCount = 0;

    for (let g = 0; g < groups.length; g++) {
      const group = groups[g];
      const tok = group.token;
      effectiveTotalWeight += group.weight;

      let df = 0;
      for (let s = 0; s < numSpaces; s++) {
        const p = activeSpaces[s].postings.get(tok);
        if (p) df += p.docs.length;
      }

      if (df > 0) {
        const idf = calcIdf(df);
        const denomWeight = group.weight * idf;
        totalIdfWeight += denomWeight;
        activeTerms.push({
          token: tok,
          idf,
          weight: group.weight,
          denomWeight,
          df,
          isStrong: group.isStrong,
        });
      } else if (group.kind === 'ascii') {
        unseenAsciiCount += 1;
        totalIdfWeight += group.weight * maxCorpusIdf;
      } else {
        totalIdfWeight += group.weight * unseenCjkIdf;
      }
    }

    const activeCount = activeTerms.length;
    if (activeCount === 0 || effectiveTotalWeight <= 0 || totalIdfWeight <= 0) return [];

    // 2b. 基于实际语料 IDF 覆盖度 + 未见实词锚定的统一门控，按最稀缺词优先排序并做无损 WAND/MaxScore 候选剪枝
    const isSingleGroup = groups.length <= 1;
    const isShortQuery = !isSingleGroup && effectiveTotalWeight <= 3.2;
    const isFewGroups = groups.length <= 3;
    const minIdfCoverage = isSingleGroup
      ? 0
      : unseenAsciiCount >= 2
        ? 0.36
        : unseenAsciiCount === 1
          ? 0.32
          : 0.24;
    const minRequiredIdf = minIdfCoverage * totalIdfWeight - 1e-9;
    const minLongWeight = 0.22 * effectiveTotalWeight - 1e-9;
    const minShortHalfWeight = 0.5 * effectiveTotalWeight - 1e-9;

    const passesGate = (
      matchedCount: number,
      matchedWeight: number,
      matchedIdfWeight: number,
      hasStrongSingleMatch: boolean
    ): boolean => {
      if (matchedCount === 0) return false;
      if (isSingleGroup) return true;
      if (matchedIdfWeight < minRequiredIdf) return false;
      if (isShortQuery) {
        if (hasStrongSingleMatch) return true;
        return isFewGroups
          ? matchedCount >= 2 || matchedWeight >= minShortHalfWeight
          : matchedCount >= 2 && matchedWeight >= minLongWeight;
      }
      return matchedCount >= 2 && matchedWeight >= minLongWeight;
    };

    if (activeCount > 1) {
      activeTerms.sort((a, b) => a.df - b.df || b.denomWeight - a.denomWeight);
    }

    const suffixWeight = new Float64Array(activeCount + 1);
    const suffixIdf = new Float64Array(activeCount + 1);
    const suffixHasStrong = new Uint8Array(activeCount + 1);
    for (let i = activeCount - 1; i >= 0; i--) {
      suffixWeight[i] = suffixWeight[i + 1] + activeTerms[i].weight;
      suffixIdf[i] = suffixIdf[i + 1] + activeTerms[i].denomWeight;
      suffixHasStrong[i] = suffixHasStrong[i + 1] || activeTerms[i].isStrong ? 1 : 0;
    }

    // 若全语料所有活跃词全命中仍无法通过门控（如长查询绝大多数实体均未见），零候选遍历直接返回空集
    if (!passesGate(activeCount, suffixWeight[0], suffixIdf[0], suffixHasStrong[0] === 1)) {
      return [];
    }

    // 无损枢轴：找到最小 collectCount，使得未命中 [0..collectCount-1] 的文档在数学上不可能通过门控
    let collectCount = activeCount;
    if (!isSingleGroup) {
      for (let p = 1; p <= activeCount; p++) {
        if (!passesGate(activeCount - p, suffixWeight[p], suffixIdf[p], suffixHasStrong[p] === 1)) {
          collectCount = p;
          break;
        }
      }
    }

    // 3. Term-at-a-Time (TAAT) 线性倒排累加 + 高频项自适应 DAAT 回退（单 token 零 Map.get 哈希查找）
    const catFilter = input.category;
    const afterMs = parseDateBoundMs(input.updatedAfter, false);
    const beforeMs = parseDateBoundMs(input.updatedBefore, true);
    const hasDateFilter = afterMs !== null || beforeMs !== null;
    const c1 = BM25_K1 * (1 - BM25_B);
    const c2 = (BM25_K1 * BM25_B) / avgWeightedLen;
    const k1Plus1 = BM25_K1 + 1;

    const sMatchCount = this.slotMatchCount;
    const sMatchedWeight = this.slotMatchedWeight;
    const sMatchedIdf = this.slotMatchedIdf;
    const sHeaderWeight = this.slotHeaderWeight;
    const sTitleWeight = this.slotTitleWeight;
    const sBm25 = this.slotBm25;
    const sFlags = this.slotFlags;

    for (let g = 0; g < activeCount; g++) {
      const term = activeTerms[g];
      const allowNew = g < collectCount;
      if (!allowNew && candidates.length === 0) break;

      const tok = term.token;
      const groupWeight = term.weight;
      const groupDenom = term.denomWeight;
      const isStrong = term.isStrong;
      const idfScaled = term.idf * k1Plus1;

      // 高频非枢轴词且候选集极小时，对小候选集做 DAAT 查表避免扫描千级倒排表
      if (!allowNew && term.df > candidates.length * 2) {
        for (let ci = 0; ci < candidates.length; ci++) {
          const doc = candidates[ci];
          const packed = doc.tokenPackedTf.get(tok);
          if (packed === undefined) continue;
          const slot = doc.slot;
          const titleTf = packed >>> 20;
          const kwTf = (packed >>> 10) & 0x3ff;
          const wtf =
            BM25_W_TITLE * titleTf + BM25_W_KEYWORDS * kwTf + BM25_W_BODY * (packed & 0x3ff);
          const score = (idfScaled * wtf) / (wtf + c1 + c2 * doc.weightedLen);
          sMatchCount[slot] += 1;
          sMatchedWeight[slot] += groupWeight;
          sMatchedIdf[slot] += groupDenom;
          sBm25[slot] += score;
          if (titleTf > 0) {
            sTitleWeight[slot] += groupWeight;
            sHeaderWeight[slot] += groupWeight;
          } else if (kwTf > 0) {
            sHeaderWeight[slot] += groupWeight;
          }
          if (isStrong) sFlags[slot] = 1;
        }
        continue;
      }

      // TAAT 线性倒排累加：直接读取并行 packedTfs 数组，零哈希查找
      for (let s = 0; s < numSpaces; s++) {
        const posting = activeSpaces[s].postings.get(tok);
        if (!posting) continue;
        const pDocs = posting.docs;
        const pTfs = posting.packedTfs;
        const pLen = pDocs.length;

        if (!catFilter && !hasDateFilter) {
          for (let k = 0; k < pLen; k++) {
            const doc = pDocs[k];
            const slot = doc.slot;
            const visited = stamp[slot] === epoch;
            if (!visited) {
              if (!allowNew) continue;
              if (input.includeDeprecated !== true && doc.status === 'deprecated') continue;
            }

            const packed = pTfs[k];
            const titleTf = packed >>> 20;
            const kwTf = (packed >>> 10) & 0x3ff;
            const wtf =
              BM25_W_TITLE * titleTf + BM25_W_KEYWORDS * kwTf + BM25_W_BODY * (packed & 0x3ff);
            const score = (idfScaled * wtf) / (wtf + c1 + c2 * doc.weightedLen);
            const isTitle = titleTf > 0;
            const isHeader = isTitle || kwTf > 0;

            if (!visited) {
              stamp[slot] = epoch;
              sMatchCount[slot] = 1;
              sMatchedWeight[slot] = groupWeight;
              sMatchedIdf[slot] = groupDenom;
              sBm25[slot] = score;
              sHeaderWeight[slot] = isHeader ? groupWeight : 0;
              sTitleWeight[slot] = isTitle ? groupWeight : 0;
              sFlags[slot] = isStrong ? 1 : 0;
              candidates.push(doc);
            } else {
              sMatchCount[slot] += 1;
              sMatchedWeight[slot] += groupWeight;
              sMatchedIdf[slot] += groupDenom;
              sBm25[slot] += score;
              if (isHeader) sHeaderWeight[slot] += groupWeight;
              if (isTitle) sTitleWeight[slot] += groupWeight;
              if (isStrong) sFlags[slot] = 1;
            }
          }
          continue;
        }

        for (let k = 0; k < pLen; k++) {
          const doc = pDocs[k];
          const slot = doc.slot;
          const visited = stamp[slot] === epoch;
          if (!visited) {
            if (!allowNew) continue;
            if (input.includeDeprecated !== true && doc.status === 'deprecated') continue;
            if (catFilter && doc.category !== catFilter) continue;
            if (hasDateFilter) {
              if (!doc.updatedMs) continue;
              if (afterMs !== null && doc.updatedMs < afterMs) continue;
              if (beforeMs !== null && doc.updatedMs > beforeMs) continue;
            }
          }

          const packed = pTfs[k];
          const titleTf = packed >>> 20;
          const kwTf = (packed >>> 10) & 0x3ff;
          const wtf =
            BM25_W_TITLE * titleTf + BM25_W_KEYWORDS * kwTf + BM25_W_BODY * (packed & 0x3ff);
          const score = (idfScaled * wtf) / (wtf + c1 + c2 * doc.weightedLen);
          const isTitle = titleTf > 0;
          const isHeader = isTitle || kwTf > 0;

          if (!visited) {
            stamp[slot] = epoch;
            sMatchCount[slot] = 1;
            sMatchedWeight[slot] = groupWeight;
            sMatchedIdf[slot] = groupDenom;
            sBm25[slot] = score;
            sHeaderWeight[slot] = isHeader ? groupWeight : 0;
            sTitleWeight[slot] = isTitle ? groupWeight : 0;
            sFlags[slot] = isStrong ? 1 : 0;
            candidates.push(doc);
          } else {
            sMatchCount[slot] += 1;
            sMatchedWeight[slot] += groupWeight;
            sMatchedIdf[slot] += groupDenom;
            sBm25[slot] += score;
            if (isHeader) sHeaderWeight[slot] += groupWeight;
            if (isTitle) sTitleWeight[slot] += groupWeight;
            if (isStrong) sFlags[slot] = 1;
          }
        }
      }
    }

    if (candidates.length === 0) return [];

    const nowMs = input.nowMs ?? Date.now();
    const intent = parsed.intent;
    const intentCategories = intent.categories;
    const hasIntent = intentCategories.length > 0;
    const intentBoost = intent.boost;
    const cueTerms = parsed.optionalCueTerms;
    const cueLen = cueTerms.length;
    const maxCueMult = cueLen > 0 ? 1.35 : 1;
    const invEffectiveTotal = 1 / effectiveTotalWeight;
    const topCap = limit + 4;
    const topK: { doc: IndexedDoc; score: number }[] = [];
    let minTopScore = -1;

    // 3b. 精排与无损上界剪枝：跳过不可能进入 Top-K 的低分文档的超越函数与 cue 查表
    for (let ci = 0; ci < candidates.length; ci++) {
      const doc = candidates[ci];
      const slot = doc.slot;
      const matchedCount = sMatchCount[slot];
      if (matchedCount === 0) continue;

      const matchedWeight = sMatchedWeight[slot];
      if (!isSingleGroup) {
        if (sMatchedIdf[slot] < minRequiredIdf) continue;
        if (isShortQuery) {
          if (sFlags[slot] !== 1) {
            if (isFewGroups) {
              if (matchedCount < 2 && matchedWeight < minShortHalfWeight) continue;
            } else if (matchedCount < 2 || matchedWeight < minLongWeight) {
              continue;
            }
          }
        } else if (matchedCount < 2 || matchedWeight < minLongWeight) {
          continue;
        }
      }

      const coverage = matchedWeight * invEffectiveTotal;
      const headerCoverage = sHeaderWeight[slot] * invEffectiveTotal;
      const titleCoverage = sTitleWeight[slot] * invEffectiveTotal;
      const bm25Score = 1 + sBm25[slot];
      const lexicalFactor = 0.35 + coverage * 1.05 + headerCoverage * 0.35 + titleCoverage * 0.3;
      const authorityMult = doc.source === 'user_stated' ? USER_STATED_AUTHORITY_BOOST : 1;
      const intentMult = hasIntent && intentCategories.includes(doc.category) ? intentBoost : 1;
      const lifecycleMult = doc.status === 'deprecated' ? 0.25 : doc.verificationFresh ? 1.08 : 1;
      const baseScore = bm25Score * lexicalFactor * authorityMult * intentMult * lifecycleMult;
      const hasUsage = doc.usageCount > 0 || doc.appearances > 0;

      // 无损上界：recency <= 1、usageBoost <= 1.16（0 命中时 === 1）、cueMult <= maxCueMult
      if (topK.length === topCap) {
        const upperScore = baseScore * (hasUsage ? 1.16 : 1) * maxCueMult;
        if (upperScore < minTopScore) continue;
      }

      let cueMult = 1;
      if (cueLen > 0) {
        const tfMap = doc.tokenPackedTf;
        let cueBonus = 0;
        for (let c = 0; c < cueLen; c++) {
          const packed = tfMap.get(cueTerms[c]);
          if (packed !== undefined) {
            cueBonus += packed >>> 10 !== 0 ? 0.25 : 0.12;
          }
        }
        if (cueBonus > 0) cueMult = 1 + (cueBonus < 0.35 ? cueBonus : 0.35);
      }

      let usageBoost = 1;
      if (hasUsage) {
        const usageRefMs = doc.lastUsedMs ?? doc.updatedMs;
        const usageDiff = usageRefMs > 0 ? nowMs - usageRefMs : 365 * 86_400_000;
        const usageRecency =
          usageDiff <= 0 ? 1 : Math.exp(usageDiff * INV_MS_PER_DAY * NEG_LN2_OVER_USAGE_HALF_LIFE);
        const effectiveHits =
          computeEffectiveMemoryWeight(doc.usageCount, doc.appearances) * usageRecency;
        const rawBoost = Math.log1p(effectiveHits) * 0.05;
        usageBoost = 1 + (rawBoost < 0.16 ? rawBoost : 0.16);
      }

      const recency = computeRecencyMultiplierFromMs(doc.category, doc.updatedMs, nowMs);
      const score = baseScore * usageBoost * recency * cueMult;

      if (topK.length === topCap) {
        if (score < minTopScore) continue;
        if (score === minTopScore) {
          const last = topK[topCap - 1].doc;
          if (
            doc.updatedMs < last.updatedMs ||
            (doc.updatedMs === last.updatedMs && doc.id.localeCompare(last.id) >= 0)
          ) {
            continue;
          }
        }
      }

      let insertPos = topK.length;
      while (insertPos > 0) {
        const prev = topK[insertPos - 1];
        if (
          prev.score > score ||
          (prev.score === score &&
            (prev.doc.updatedMs > doc.updatedMs ||
              (prev.doc.updatedMs === doc.updatedMs && prev.doc.id.localeCompare(doc.id) <= 0)))
        ) {
          break;
        }
        insertPos -= 1;
      }

      if (topK.length < topCap) {
        topK.splice(insertPos, 0, { doc, score });
        if (topK.length === topCap) minTopScore = topK[topCap - 1].score;
      } else {
        for (let k = topCap - 1; k > insertPos; k--) {
          topK[k] = topK[k - 1];
        }
        topK[insertPos] = { doc, score };
        minTopScore = topK[topCap - 1].score;
      }
    }

    if (topK.length === 0) return [];

    // 仅物化 Top (limit + 4) 直接命中对象
    const materializeCap = topK.length;
    const directHits: MemoryV2SearchHit[] = new Array(materializeCap);
    for (let i = 0; i < materializeCap; i++) {
      const { doc, score } = topK[i];
      directHits[i] = {
        id: doc.id,
        spaceId: doc.spaceId,
        relPath: doc.relPath,
        category: doc.category,
        title: doc.title,
        abstract: doc.abstract,
        body: doc.body,
        keywords: doc.keywords,
        source: doc.source,
        ...(doc.status === 'deprecated' ? { status: 'deprecated' as const } : {}),
        ...(doc.supersededBy ? { supersededBy: doc.supersededBy } : {}),
        ...(doc.verifiedAt ? { verifiedAt: doc.verifiedAt } : {}),
        updatedAt: doc.updatedAt,
        score,
      };
    }

    // 4. 1-hop Wiki 互链召回（仅在 directHits > 0 时触发，100% 保持无关查询拒答率；单调缩放保序）
    const linkedHits: MemoryV2SearchHit[] = [];
    const graph = this.getLinkGraph();
    if (graph.outgoing.size > 0 || graph.incoming.size > 0) {
      const directById = new Map<string, MemoryV2SearchHit>();
      for (let i = 0; i < directHits.length; i++) {
        directById.set(directHits[i].id, directHits[i]);
      }

      const candidateSeeds = new Map<string, { score: number; relPath: string; doc: IndexedDoc }>();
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
          const neighborDoc = this.docById.get(neighborId);
          if (!neighborDoc || !seenSpaces.has(neighborDoc.spaceId)) continue;
          if (neighborDoc.status === 'deprecated') continue;
          related.push(neighborDoc.relPath);

          if (i < seedLimit && input.includeLinked !== false) {
            const prev = candidateSeeds.get(neighborId);
            if (!prev || hit.score > prev.score) {
              candidateSeeds.set(neighborId, {
                score: hit.score,
                relPath: hit.relPath,
                doc: neighborDoc,
              });
            }
          }
        }
        if (related.length > 0) {
          hit.relatedPaths = related;
        }
      }

      if (input.includeLinked !== false && candidateSeeds.size > 0) {
        directHits.sort(
          (a, b) =>
            b.score - a.score ||
            (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0) ||
            a.id.localeCompare(b.id)
        );
        const ceiling = directHits[0].score * 0.92;

        const scoredNeighbors: {
          doc: IndexedDoc;
          seedRelPath: string;
          rawLinkedScore: number;
        }[] = [];
        let maxRawLinkedScore = 0;

        for (const [, seed] of candidateSeeds) {
          const neighbor = seed.doc;
          if (input.category && neighbor.category !== input.category) continue;
          if (afterMs !== null || beforeMs !== null) {
            if (!neighbor.updatedMs) continue;
            if (afterMs !== null && neighbor.updatedMs < afterMs) continue;
            if (beforeMs !== null && neighbor.updatedMs > beforeMs) continue;
          }

          const { coverage } = evaluateConceptGate(groups, (tok) =>
            neighbor.tokenPackedTf.has(tok)
          );
          const recency = computeRecencyMultiplierFromMs(
            neighbor.category,
            neighbor.updatedMs,
            nowMs
          );
          const intentMult = intent.categories.includes(neighbor.category) ? intent.boost : 1;
          const rawLinkedScore = Math.min(
            seed.score * (0.45 + 0.25 * coverage) * recency * intentMult,
            seed.score * 0.82
          );
          if (rawLinkedScore > maxRawLinkedScore) maxRawLinkedScore = rawLinkedScore;
          scoredNeighbors.push({ doc: neighbor, seedRelPath: seed.relPath, rawLinkedScore });
        }

        // 单调缩放进 (0, ceiling]，严格保留邻居间的 rawLinkedScore 相对排序，且绝不反超 #1 直接命中
        const needScale = maxRawLinkedScore > ceiling && maxRawLinkedScore > 0;
        for (let i = 0; i < scoredNeighbors.length; i++) {
          const { doc: neighbor, seedRelPath, rawLinkedScore } = scoredNeighbors[i];
          const score = needScale
            ? ceiling * (0.35 + 0.65 * (rawLinkedScore / maxRawLinkedScore))
            : rawLinkedScore;
          linkedHits.push({
            id: neighbor.id,
            spaceId: neighbor.spaceId,
            relPath: neighbor.relPath,
            category: neighbor.category,
            title: neighbor.title,
            abstract: neighbor.abstract,
            body: neighbor.body,
            keywords: neighbor.keywords,
            source: neighbor.source,
            ...(neighbor.verifiedAt ? { verifiedAt: neighbor.verifiedAt } : {}),
            updatedAt: neighbor.updatedAt,
            score,
            linkedFrom: seedRelPath,
          });
        }
      } else {
        directHits.sort(
          (a, b) =>
            b.score - a.score ||
            (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0) ||
            a.id.localeCompare(b.id)
        );
      }
    }

    const result =
      linkedHits.length > 0
        ? [...directHits, ...linkedHits]
            .sort(
              (a, b) =>
                b.score - a.score ||
                (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0) ||
                a.id.localeCompare(b.id)
            )
            .slice(0, limit)
        : directHits.slice(0, limit);

    // 5. 内存缓冲曝光计数，即时同步内存视图，达到阈值或关闭时合批落盘
    if (input.recordAppearances !== false && result.length > 0) {
      const nowIso = new Date(nowMs).toISOString();
      for (let i = 0; i < result.length; i++) {
        const hit = result[i];
        const prev = this.pendingAppearances.get(hit.id);
        if (prev) {
          prev.delta += 1;
          if (nowIso > prev.lastUsedAt) prev.lastUsedAt = nowIso;
        } else {
          this.pendingAppearances.set(hit.id, { delta: 1, lastUsedAt: nowIso });
        }
        const memDoc = this.docById.get(hit.id);
        if (memDoc) {
          memDoc.appearances += 1;
          if (!memDoc.lastUsedAt || nowIso > memDoc.lastUsedAt) {
            memDoc.lastUsedAt = nowIso;
            memDoc.lastUsedMs = nowMs;
          }
        }
        const catEntry = this.spaceCatalog.get(hit.spaceId)?.get(hit.relPath);
        if (catEntry) {
          catEntry.appearances = (catEntry.appearances ?? 0) + 1;
        }
      }
      if (this.pendingAppearances.size >= APPEARANCE_FLUSH_THRESHOLD) {
        this.flushPendingAppearances();
      } else {
        this.scheduleAppearanceFlush();
      }
    }

    return result;
  }

  /**
   * 写入前亚毫秒级同主题/去重探测（无最小字数门槛，覆盖 <100 字短决策）。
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
    const coreParsed = coreQuery ? parseSearchQuery(coreQuery, { buildFtsMatch: false }) : null;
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

      let cached = this.getSpaceFileCache(sp.spaceId);
      if (!cached || cached.profileSig !== profileSig || cached.indexSig !== indexSig) {
        const profileRaw = profileSig ? readFileIfExists(profileFile) : null;
        const profileBody =
          profileRaw !== null ? parseMemoryMarkdown(profileRaw, 'profile.md').body : null;
        const indexMarkdown = indexSig ? readFileIfExists(indexFile) : null;
        this.setSpaceFileCache(sp.spaceId, { profileSig, profileBody, indexSig, indexMarkdown });
        cached = {
          profileSig,
          profileBody,
          indexSig,
          indexMarkdown,
          bytes: 0,
        };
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
    this.syncExternalDbChanges();
    const rows = spaceId
      ? (this.stmts.listDocsBySpace.all(spaceId) as DocRow[])
      : (this.stmts.listDocsAll.all() as DocRow[]);
    if (this.pendingAppearances.size === 0) {
      return rows.map((r) => rowToDoc(r));
    }
    return rows.map((r) => rowToDoc(r, this.pendingAppearances.get(r.id)));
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
          ...(d.status === 'deprecated' ? { status: 'deprecated' as const } : {}),
          ...(d.supersededBy ? { supersededBy: d.supersededBy } : {}),
          ...(d.verifiedAt ? { verifiedAt: d.verifiedAt } : {}),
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

  /** 扫描磁盘全部 .md，高速无损重建 docs + INDEX.md */
  rebuildIndexFromDisk(): { indexed: number; spaces: number } {
    this.flushPendingAppearances();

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
            // 仅在 frontmatter 缺少 created_at/updated_at 时回退 statSync，省去 1500 次 syscall
            const parsed = parseMemoryMarkdown(raw, normRel, '');
            let createdAt = parsed.frontmatter.createdAt;
            let updatedAt = parsed.frontmatter.updatedAt;
            if (!createdAt || !updatedAt) {
              const mtimeIso = fs.statSync(full).mtime.toISOString();
              if (!createdAt) createdAt = mtimeIso;
              if (!updatedAt) updatedAt = createdAt;
            }
            const links = parsed.body.includes('[[') ? extractWikiLinks(parsed.body, normRel) : [];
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
              ...(parsed.frontmatter.status ? { status: parsed.frontmatter.status } : {}),
              ...(parsed.frontmatter.supersededBy
                ? { supersededBy: parsed.frontmatter.supersededBy }
                : {}),
              ...(parsed.frontmatter.verifiedAt
                ? { verifiedAt: parsed.frontmatter.verifiedAt }
                : {}),
              createdAt,
              updatedAt,
              ...(parsed.frontmatter.derivedFrom
                ? { derivedFrom: parsed.frontmatter.derivedFrom }
                : {}),
              ...(parsed.frontmatter.codeAnchors && parsed.frontmatter.codeAnchors.length > 0
                ? { codeAnchors: parsed.frontmatter.codeAnchors }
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
        this.db.exec('DELETE FROM docs;');
        for (let i = 0; i < discovered.length; i++) {
          const doc = discovered[i];
          const prev = prevUsage.get(doc.id);
          if (prev) {
            doc.usageCount = prev.count;
            doc.appearances = prev.appearances;
            doc.lastUsedAt = prev.last;
          }
          const rowid = i + 1;
          const contentHash = sha256(doc.body.trim());
          this.stmts.insertDocWithRowid.run(
            rowid,
            doc.id,
            doc.spaceId,
            doc.relPath,
            doc.category,
            doc.title,
            doc.abstract,
            doc.keywords.length > 0 ? JSON.stringify(doc.keywords) : '[]',
            doc.aliases && doc.aliases.length > 0 ? JSON.stringify(doc.aliases) : '[]',
            doc.links && doc.links.length > 0 ? JSON.stringify(doc.links) : '[]',
            doc.body,
            doc.source,
            doc.status === 'deprecated' ? 'deprecated' : 'active',
            doc.supersededBy ?? null,
            doc.verifiedAt ?? null,
            doc.derivedFrom && doc.derivedFrom.length > 0 ? JSON.stringify(doc.derivedFrom) : '[]',
            doc.codeAnchors && doc.codeAnchors.length > 0 ? JSON.stringify(doc.codeAnchors) : '[]',
            contentHash,
            doc.createdAt,
            doc.updatedAt,
            doc.usageCount,
            doc.appearances ?? 0,
            doc.lastUsedAt
          );
        }
      })
      .immediate();

    // 重置内存状态并直接复用 discovered 填充 spaceCatalog，零 SQLite 重查刷新 INDEX.md
    this.indexLoaded = false;
    this.spaceIndexes.clear();
    this.docById.clear();
    this.clearWrittenDocCache();
    this.spaceCatalog.clear();
    this.lastRenderedIndex.clear();
    this.knownIndexFiles.clear();
    this.hasTombstonesCache = null;

    for (const sp of foundSpaces) {
      this.spaceCatalog.set(sp, new Map());
    }
    for (let i = 0; i < discovered.length; i++) {
      const d = discovered[i];
      const cat = this.spaceCatalog.get(d.spaceId);
      if (cat) {
        cat.set(d.relPath, {
          relPath: d.relPath,
          category: d.category,
          title: d.title,
          abstract: d.abstract,
          updatedAt: d.updatedAt,
          usageCount: d.usageCount,
          appearances: d.appearances ?? 0,
          ...(d.status === 'deprecated' ? { status: 'deprecated' as const } : {}),
        });
      }
    }

    for (const sp of foundSpaces) {
      const spaceDir = this.resolveSpaceDir(sp);
      const indexPath = path.join(spaceDir, MEMORY_V2_INDEX_FILE);
      const cat = this.spaceCatalog.get(sp)!;
      const md = renderIndexMarkdown(sp, [...cat.values()]);
      if (readFileIfExists(indexPath) !== md) {
        writeFileAtomicWithSig(indexPath, md, this.knownDirs);
      }
      this.lastRenderedIndex.set(sp, md);
      this.knownIndexFiles.add(sp);
    }
    this.invalidateCaches();

    return { indexed: discovered.length, spaces: foundSpaces.size };
  }

  // ---------------------------------------------------------------------------
  // Diff 审计与一键撤销 + Meta + Stats
  // ---------------------------------------------------------------------------

  recordDiff(input: {
    spaceId: string;
    trigger: MemoryV2DiffRecord['trigger'];
    summary: string;
    operations: MemoryV2DiffOpWithProvenance[];
  }): MemoryV2DiffRecordWithProvenance {
    const record: MemoryV2DiffRecordWithProvenance = {
      id: randomUUID(),
      spaceId: input.spaceId,
      trigger: input.trigger,
      createdAt: new Date().toISOString(),
      revertedAt: null,
      revertedOpIndices: [],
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

  private parseDiffRow(r: {
    id: string;
    space_id: string;
    trigger: MemoryV2DiffRecord['trigger'];
    created_at: string;
    reverted_at: string | null;
    reverted_ops_json?: string | null;
    summary: string;
    operations_json: string;
  }): MemoryV2DiffRecordWithProvenance {
    let operations: MemoryV2DiffOpWithProvenance[] = [];
    try {
      const parsed = JSON.parse(r.operations_json);
      if (Array.isArray(parsed)) operations = parsed as MemoryV2DiffOpWithProvenance[];
    } catch {}
    let revertedOpIndices: number[] = [];
    try {
      const parsed = r.reverted_ops_json ? JSON.parse(r.reverted_ops_json) : [];
      if (Array.isArray(parsed)) {
        revertedOpIndices = [
          ...new Set(
            parsed.filter(
              (n): n is number =>
                typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < operations.length
            )
          ),
        ].sort((a, b) => a - b);
      }
    } catch {}
    if (r.reverted_at && revertedOpIndices.length === 0 && operations.length > 0) {
      revertedOpIndices = operations.map((_, idx) => idx);
    }
    return {
      id: r.id,
      spaceId: r.space_id,
      trigger: r.trigger,
      createdAt: r.created_at,
      revertedAt: r.reverted_at,
      revertedOpIndices,
      summary: r.summary,
      operations,
    };
  }

  listDiffs(limit = 20): MemoryV2DiffRecordWithProvenance[] {
    const rows = this.stmts.listDiffs.all(limit) as Parameters<typeof this.parseDiffRow>[0][];
    return rows.map((r) => this.parseDiffRow(r));
  }

  /** 按变更 id 查询，新到旧；不受最近条数限制，查不到的 id 忽略 */
  listDiffsByIds(diffIds: readonly string[]): MemoryV2DiffRecordWithProvenance[] {
    const rows = this.stmts.listDiffsByIds.all(JSON.stringify(diffIds)) as Parameters<
      typeof this.parseDiffRow
    >[0][];
    return rows.map((r) => this.parseDiffRow(r));
  }

  /** 按会话 ID 查询与该会话关联的记忆变更记录 */
  listDiffsForSession(
    sessionId: string,
    opts?: { limit?: number }
  ): MemoryV2DiffRecordWithProvenance[] {
    const trimmed = sessionId.trim();
    const limit = Math.max(1, Math.min(50, opts?.limit ?? 20));
    if (!trimmed) return [];
    const scanLimit = Math.max(200, limit * 10);
    const all = this.listDiffs(scanLimit);
    const matched: MemoryV2DiffRecordWithProvenance[] = [];
    for (const diff of all) {
      const bySession = diff.operations.some(
        (op) =>
          op.sessionId === trimmed ||
          (Array.isArray(op.sourceSessionIds) && op.sourceSessionIds.includes(trimmed))
      );
      if (bySession) {
        matched.push(diff);
        if (matched.length >= limit) break;
      }
    }
    return matched;
  }

  /**
   * 安全撤销某次 Dream / Migration / memory_write 变更（支持整批撤销与单条 opIndex / relPath 撤销）：
   * - 默认（force !== true）先比对当前磁盘文件内容与 op.afterMarkdown：
   *   若用户在变更后手动修改、删除或重建了笔记，则跳过该条目并返回结构化 conflicts，绝不静默覆盖或删除用户编辑；
   * - 记录已撤销的 opIndex 集合（reverted_ops_json），保证局部撤销完全幂等，且仅当全部操作均已撤销时才标记 reverted_at；
   * - 写不回去的条目（被写护栏拒绝、磁盘错误）不算已撤销，返回 ok: false 并在 error 里列出。
   */
  undoDiff(diffId: string, opts?: MemoryV2UndoDiffOptions): MemoryV2UndoDiffResult {
    const row = this.stmts.getDiffById.get(diffId) as
      | {
          id: string;
          reverted_at: string | null;
          reverted_ops_json?: string | null;
          operations_json: string;
        }
      | undefined;
    if (!row) return { ok: false, error: 'Diff record not found.', restored: 0 };

    let ops: MemoryV2DiffOpWithProvenance[] = [];
    try {
      const parsed = JSON.parse(row.operations_json);
      if (Array.isArray(parsed)) ops = parsed as MemoryV2DiffOpWithProvenance[];
      else return { ok: false, error: 'Corrupted diff operations.', restored: 0 };
    } catch {
      return { ok: false, error: 'Corrupted diff operations.', restored: 0 };
    }

    const revertedSet = new Set<number>();
    try {
      const parsed = row.reverted_ops_json ? JSON.parse(row.reverted_ops_json) : [];
      if (Array.isArray(parsed)) {
        for (const n of parsed) {
          if (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < ops.length) {
            revertedSet.add(n);
          }
        }
      }
    } catch {}
    if (row.reverted_at && revertedSet.size === 0 && ops.length > 0) {
      for (let i = 0; i < ops.length; i++) revertedSet.add(i);
    }

    const isSingleTarget = opts?.opIndex !== undefined || opts?.relPath !== undefined;
    if (!isSingleTarget && row.reverted_at) {
      return {
        ok: false,
        error: 'Diff already reverted.',
        restored: 0,
        skipped: 0,
        conflicts: [],
        revertedOpIndices: [...revertedSet].sort((a, b) => a - b),
        fullyReverted: true,
      };
    }

    let targetIndices: number[];
    if (opts?.opIndex !== undefined) {
      if (!Number.isInteger(opts.opIndex) || opts.opIndex < 0 || opts.opIndex >= ops.length) {
        return { ok: false, error: 'Invalid opIndex.', restored: 0 };
      }
      targetIndices = [opts.opIndex];
    } else if (opts?.relPath !== undefined) {
      const normTarget = normalizeMemoryRelPath(opts.relPath) ?? opts.relPath.trim();
      targetIndices = [];
      for (let i = ops.length - 1; i >= 0; i--) {
        const opNorm = normalizeMemoryRelPath(ops[i].relPath) ?? ops[i].relPath;
        if (opNorm === normTarget) targetIndices.push(i);
      }
      if (targetIndices.length === 0) {
        return { ok: false, error: 'Operation not found for relPath.', restored: 0 };
      }
    } else {
      targetIndices = [];
      for (let i = ops.length - 1; i >= 0; i--) {
        targetIndices.push(i);
      }
    }

    const normalizeEol = (s: string): string => (s.includes('\r') ? s.replace(/\r\n/g, '\n') : s);
    const force = opts?.force === true;
    let restored = 0;
    const conflicts: MemoryV2UndoConflict[] = [];
    const failures: string[] = [];
    const recordFailure = (relPath: string, reason: unknown) =>
      failures.push(`${relPath}: ${reason instanceof Error ? reason.message : String(reason)}`);

    for (const opIndex of targetIndices) {
      // 局部撤销幂等：已撤销过的 op 直接跳过，不重复写盘也不报错
      if (revertedSet.has(opIndex)) continue;
      const op = ops[opIndex];
      if (!op) continue;

      let absPath: string;
      let normRel: string;
      try {
        ({ absPath, normRel } = this.resolveDocPath(op.spaceId, op.relPath));
      } catch (error) {
        recordFailure(op.relPath, error);
        continue;
      }

      if (!force) {
        const currentDisk = readFileIfExists(absPath);
        if (op.beforeMarkdown === null) {
          // 新增文档被用户再次修改 -> 严禁 unlinkSync 误删用户编辑
          if (
            currentDisk !== null &&
            op.afterMarkdown !== null &&
            normalizeEol(currentDisk) !== normalizeEol(op.afterMarkdown)
          ) {
            conflicts.push({
              opIndex,
              spaceId: op.spaceId,
              relPath: op.relPath,
              reason: 'modified_since_diff',
            });
            continue;
          }
        } else if (op.afterMarkdown !== null) {
          // 更新文档被用户再次修改或删除 -> 严禁静默覆盖或复活
          if (currentDisk === null) {
            conflicts.push({
              opIndex,
              spaceId: op.spaceId,
              relPath: op.relPath,
              reason: 'deleted_since_diff',
            });
            continue;
          }
          if (normalizeEol(currentDisk) !== normalizeEol(op.afterMarkdown)) {
            conflicts.push({
              opIndex,
              spaceId: op.spaceId,
              relPath: op.relPath,
              reason: 'modified_since_diff',
            });
            continue;
          }
        } else {
          // 删除文档后用户又手动新建了同名笔记 -> 严禁覆盖用户新笔记
          if (currentDisk !== null) {
            conflicts.push({
              opIndex,
              spaceId: op.spaceId,
              relPath: op.relPath,
              reason: 'recreated_since_diff',
            });
            continue;
          }
        }
      }

      if (op.beforeMarkdown === null) {
        // 原来不存在 -> 删除新增的文件（不写 tombstone，允许未来再整理）
        try {
          if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
          this.deleteWrittenDocCache(absPath);
          const id = `${op.spaceId}/${normRel}`;
          this.pendingAppearances.delete(id);
          this.undoDeleteDocTx(id);
          if (this.indexLoaded) {
            this.removeIndexedDoc(id);
          }
          const cat = this.spaceCatalog.get(op.spaceId);
          if (cat) cat.delete(normRel);
          this.refreshSpaceIndex(op.spaceId, { invalidateLinks: true });
          revertedSet.add(opIndex);
          restored += 1;
        } catch (error) {
          recordFailure(op.relPath, error);
        }
      } else {
        // 恢复修改前/删除前的完整 Markdown
        const parsed = parseMemoryMarkdown(op.beforeMarkdown, op.relPath);
        const fm = parsed.frontmatter;
        const parsedUpdatedMs = Date.parse(fm.updatedAt);
        const restoreNow = Number.isFinite(parsedUpdatedMs) ? new Date(parsedUpdatedMs) : undefined;
        try {
          const res = this.writeDoc({
            spaceId: op.spaceId,
            relPath: op.relPath,
            title: fm.title,
            abstract: fm.abstract,
            keywords: fm.keywords,
            aliases: fm.aliases,
            body: parsed.body,
            source: fm.source,
            status: fm.status ?? 'active',
            supersededBy: fm.supersededBy ?? null,
            verifiedAt: fm.verifiedAt ?? null,
            createdAt: fm.createdAt,
            derivedFrom: fm.derivedFrom ?? [],
            replaceDerivedFrom: true,
            codeAnchors: fm.codeAnchors ?? [],
            allowResurrect: true,
            ...(restoreNow ? { now: restoreNow } : {}),
          });
          if (res.status === 'written') {
            revertedSet.add(opIndex);
            restored += 1;
          } else {
            recordFailure(op.relPath, res.reason);
          }
        } catch (error) {
          recordFailure(op.relPath, error);
        }
      }
    }

    const revertedOpIndices = [...revertedSet].sort((a, b) => a - b);
    const fullyReverted = ops.length === 0 || revertedOpIndices.length >= ops.length;
    const nextRevertedAt = fullyReverted ? (row.reverted_at ?? new Date().toISOString()) : null;
    this.stmts.updateDiffRevertedOps.run(JSON.stringify(revertedOpIndices), nextRevertedAt, diffId);

    if (conflicts.length > 0 || failures.length > 0) {
      const problems = [
        ...(conflicts.length > 0
          ? [`Skipped ${conflicts.length} modified note(s) to preserve edits made after this diff.`]
          : []),
        ...(failures.length > 0
          ? [`Could not restore ${failures.length} note(s): ${failures.join('; ')}`]
          : []),
      ];
      return {
        ok: false,
        error: problems.join(' '),
        restored,
        skipped: conflicts.length,
        conflicts,
        revertedOpIndices,
        fullyReverted,
      };
    }

    return {
      ok: true,
      restored,
      skipped: 0,
      conflicts: [],
      revertedOpIndices,
      fullyReverted,
    };
  }

  /** 撤销单条 Diff 操作（支持安全冲突检测与 force 覆盖） */
  undoDiffOp(diffId: string, opIndex: number, opts?: { force?: boolean }): MemoryV2UndoDiffResult {
    return this.undoDiff(diffId, { opIndex, force: opts?.force });
  }

  /** 持久化记录每次睡眠整理（成功或失败）的结果与统计，供设置页与记忆页直接呈现 */
  recordDreamRun(
    input: Omit<MemoryV2DreamRunRecord, 'id' | 'createdAt'> & {
      id?: string;
      createdAt?: string;
    }
  ): MemoryV2DreamRunRecord {
    const record: MemoryV2DreamRunRecord = {
      id: input.id ?? randomUUID(),
      ok: input.ok,
      mode: input.mode,
      trigger: input.trigger,
      reason: input.reason ?? null,
      error: input.error ?? null,
      summary: input.summary,
      sessionsScanned: input.sessionsScanned,
      stage1Extracted: input.stage1Extracted,
      stage1Noop: input.stage1Noop,
      stage2Applied: input.stage2Applied,
      diffId: input.diffId ?? null,
      createdAt: input.createdAt ?? new Date().toISOString(),
    };
    this.stmts.insertDreamRun.run(
      record.id,
      record.ok ? 1 : 0,
      record.mode,
      record.trigger,
      record.reason,
      record.error,
      record.summary,
      record.sessionsScanned,
      record.stage1Extracted,
      record.stage1Noop,
      record.stage2Applied,
      record.diffId,
      record.createdAt
    );
    this.stmts.pruneDreamRuns.run();
    this.setMeta('last_dream_run', JSON.stringify(record));
    return record;
  }

  private parseDreamRunRow(r: {
    id: string;
    ok: number;
    mode: string;
    trigger: string;
    reason: string | null;
    error: string | null;
    summary: string;
    sessions_scanned: number;
    stage1_extracted: number;
    stage1_noop: number;
    stage2_applied: number;
    diff_id: string | null;
    created_at: string;
  }): MemoryV2DreamRunRecord {
    return {
      id: r.id,
      ok: r.ok === 1,
      mode: r.mode === 'deep' ? 'deep' : 'fast',
      trigger: r.trigger === 'auto' || r.trigger === 'idle' ? r.trigger : 'manual',
      reason: r.reason ?? null,
      error: r.error ?? null,
      summary: r.summary,
      sessionsScanned: r.sessions_scanned ?? 0,
      stage1Extracted: r.stage1_extracted ?? 0,
      stage1Noop: r.stage1_noop ?? 0,
      stage2Applied: r.stage2_applied ?? 0,
      diffId: r.diff_id ?? null,
      createdAt: r.created_at,
    };
  }

  getLastDreamRun(): MemoryV2DreamRunRecord | null {
    const row = this.stmts.getLastDreamRun.get() as
      | {
          id: string;
          ok: number;
          mode: string;
          trigger: string;
          reason: string | null;
          error: string | null;
          summary: string;
          sessions_scanned: number;
          stage1_extracted: number;
          stage1_noop: number;
          stage2_applied: number;
          diff_id: string | null;
          created_at: string;
        }
      | undefined;
    if (row) return this.parseDreamRunRow(row);
    const metaRaw = this.getMeta('last_dream_run');
    if (!metaRaw) return null;
    try {
      return JSON.parse(metaRaw) as MemoryV2DreamRunRecord;
    } catch {
      return null;
    }
  }

  listDreamRuns(limit = 20): MemoryV2DreamRunRecord[] {
    const safeLimit = Math.max(1, Math.min(50, limit));
    const rows = this.stmts.listDreamRuns.all(safeLimit) as {
      id: string;
      ok: number;
      mode: string;
      trigger: string;
      reason: string | null;
      error: string | null;
      summary: string;
      sessions_scanned: number;
      stage1_extracted: number;
      stage1_noop: number;
      stage2_applied: number;
      diff_id: string | null;
      created_at: string;
    }[];
    return rows.map((r) => this.parseDreamRunRow(r));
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

  /** 整理记录总条数：只数索引行，不读 operations_json 正文 */
  diffCount(): number {
    const row = this.stmts.countDiffs.get() as { c: number };
    return row.c;
  }

  /**
   * 删会话时同步移除 session_cursors 与 L2 FTS5 索引（保留 L1 Markdown 笔记），
   * 返回原 session_file 供驱逐搜索缓存。会话名下的子会话（`<id>::cw-x`）一起清，
   * 它们是同一段对话的派生正文，留着会在隐身/删除之后继续被整理与检索。
   */
  forgetSession(sessionId: string): { deleted: boolean; sessionFile: string | null } {
    const trimmed = sessionId.trim();
    if (!trimmed) return { deleted: false, sessionFile: null };
    const ownPrefix = `${trimmed}::`;
    // id 是 UUID，前缀里没有 LIKE 元字符，按字面前缀匹配即可
    const scoped = (column: string) => `${column} = ? OR ${column} LIKE ?`;
    const row = this.db
      .prepare('SELECT session_file FROM session_cursors WHERE session_id = ?')
      .get(trimmed) as { session_file: string } | undefined;
    const ftsRow = this.db
      .prepare('SELECT file_path FROM session_fts_files WHERE session_id = ?')
      .get(trimmed) as { file_path: string } | undefined;
    const tx = this.db.transaction(() => {
      const sessionIds = new Set<string>([trimmed]);
      for (const table of ['session_cursors', 'session_fts_files', 'session_turns']) {
        const rows = this.db
          .prepare(`SELECT DISTINCT session_id FROM ${table} WHERE ${scoped('session_id')}`)
          .all(trimmed, `${ownPrefix}%`) as { session_id: string }[];
        for (const row of rows) sessionIds.add(row.session_id);
      }
      markSessionFtsRevoked(this.db, { sessionIds: [...sessionIds] });
      // 子会话行不看父会话自己有没有游标行：父会话跑着就被切成隐身时，先结束的 coworker
      // 子会话已经有行，漏掉它等于这段派生正文继续被整理与检索
      this.db
        .prepare(`DELETE FROM session_cursors WHERE ${scoped('session_id')}`)
        .run(trimmed, `${ownPrefix}%`);
      this.db
        .prepare(
          `DELETE FROM session_turns_fts
           WHERE rowid IN (SELECT id FROM session_turns WHERE ${scoped('session_id')})`
        )
        .run(trimmed, `${ownPrefix}%`);
      this.db
        .prepare(`DELETE FROM session_turns WHERE ${scoped('session_id')}`)
        .run(trimmed, `${ownPrefix}%`);
      this.db
        .prepare(`DELETE FROM session_fts_files WHERE ${scoped('session_id')}`)
        .run(trimmed, `${ownPrefix}%`);
    });
    tx();
    return {
      deleted: Boolean(row || ftsRow),
      sessionFile: row?.session_file ?? ftsRow?.file_path ?? null,
    };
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
