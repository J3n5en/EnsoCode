import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type {
  SessionListEntry,
  SessionReadResult,
  SessionReadTurn,
  SessionSearchHit,
} from '@shared/memory/v2';
import { parseSearchQuery, passesRelevanceGate } from './fts';
import {
  applySessionFtsAppendSync,
  applySessionFtsRebuildSync,
  buildFtsSearchTokens,
  type CachedMessageEntry,
  cleanupMissingSessionFtsFiles,
  clearSessionFtsRevoked,
  extractContentText,
  extractEntryFromJsonlLine,
  extractIndexedContentText,
  planSessionFtsSync,
  type SessionFtsFileRow,
  type SessionFtsSyncPlan,
  type SessionFtsTarget,
  sanitizeTranscriptText,
  stripIndexNoise,
} from './sessionSearchIndex';
import {
  enqueueSessionSearchIndexTargets,
  waitForSessionSearchIndexIdle,
} from './sessionSearchIndexWorkerClient';
import type { MemoryV2Store } from './store';

export { buildFtsSearchTokens };

const SNIPPET_RADIUS = 160;

/** 单次检索的总预算：读满字节数或耗时任一即停，返回已找到的命中（新会话优先拿到预算） */
export interface SessionSearchBudget {
  maxBytes: number;
  maxMs: number;
}

const DEFAULT_BUDGET: SessionSearchBudget = { maxBytes: 64 * 1024 * 1024, maxMs: 3_000 };
/** FTS 已命中/零命中回退只做有界抽样，避免每次零命中都打满 3 秒预算 */
const FTS_ZERO_HIT_FALLBACK_BUDGET: SessionSearchBudget = {
  maxBytes: 4 * 1024 * 1024,
  maxMs: 120,
};
/** 无法走 FTS 的极少数查询词（如单字 CJK）走更紧的内存扫描预算 */
const OTHER_TERM_FALLBACK_BUDGET: SessionSearchBudget = {
  maxBytes: 4 * 1024 * 1024,
  maxMs: 200,
};
const DEFAULT_INDEX_WAIT_MS = 1_500;
const SMALL_SYNC_DELTA_BYTES = 512 * 1024;
const SMALL_SYNC_TOTAL_BYTES = 2 * 1024 * 1024;

export interface SessionSearchFile {
  sessionId: string;
  projectId: string | null;
  spaceId?: string;
  filePath: string;
  rolloutSummary?: string | null;
  updatedAt?: string;
}

export interface SessionSearchResult {
  hits: SessionSearchHit[];
  /** 预算耗尽提前停止：结果只覆盖较新的会话 */
  truncated: boolean;
  /** 索引仍有后台补建/增量未完成：结果只覆盖当前已索引的会话 */
  stale?: boolean;
}

const MAX_CACHE_FILES = 64;
const MAX_CACHE_TOTAL_CHARS = 4 * 1024 * 1024;
const MAX_CACHE_SINGLE_FILE_CHARS = 512 * 1024;
const MAX_DIR_CACHE_ENTRIES = 32;
const CACHE_IDLE_CLEAR_MS = 5 * 60 * 1000;

const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const NON_ASCII_RE = /[^\x20-\x7e]/;

export interface SearchSessionTranscriptsOptions {
  sessionsDir: string;
  query: string;
  allowedFiles?: readonly SessionSearchFile[];
  /** Optional SQLite index db (MemoryV2Store.db) for incremental FTS5 L2 search without 64-file LRU thrash. */
  db?: MemoryV2Store['db'];
  /** Max time a search waits for background FTS backfill before returning partial/stale results. */
  indexWaitMs?: number;
  /** Optional single-session filter (matches target.sessionId). */
  sessionId?: string;
  limit?: number;
  /** Optional ISO date (YYYY-MM-DD) or ISO timestamp; prunes older files by mtimeMs and filters entries. */
  after?: string;
  /** Optional ISO date (YYYY-MM-DD, inclusive end-of-day) or ISO timestamp; filters out newer entries. */
  before?: string;
  budget?: Partial<SessionSearchBudget>;
}

export interface ListSessionTranscriptsOptions {
  sessionsDir: string;
  allowedFiles: readonly SessionSearchFile[];
  after?: string;
  before?: string;
  limit?: number;
}

export interface ListSessionTranscriptsResult {
  sessions: SessionListEntry[];
  total: number;
}

export interface ReadSessionTranscriptOptions {
  sessionsDir: string;
  allowedFiles: readonly SessionSearchFile[];
  /** Target session ID (required unless toolCallId is provided; when omitted with toolCallId, searches allowedFiles newest-first). */
  sessionId?: string;
  /** Center window around this entryId (from session_search hit). */
  entryId?: string;
  /** 0-based turn index to start reading from (used when entryId is omitted). */
  fromSeq?: number;
  /** Number of turns to return (or half-window radius when entryId is specified). */
  limit?: number;
  /** Radius of turns before/after entryId (default 3, max 10). */
  window?: number;
  /** Include tool call summaries and verbatim toolResult turns in paginated transcript windows (default false). */
  includeTools?: boolean;
  /** Retrieve a specific tool call invocation and its verbatim toolResult by toolCallId. */
  toolCallId?: string;
  /** Without sessionId, look for toolCallId in this session first: some providers reuse ids (call_0) across sessions. */
  preferSessionId?: string;
  /** Read budget for the cross-session toolCallId lookup; the first file is always scanned. */
  budget?: Partial<SessionSearchBudget>;
  /** 0-based character offset into toolResult output when reading by toolCallId (default 0). */
  offset?: number;
  maxTurnChars?: number;
  maxTotalChars?: number;
}

export interface SessionReadToolCallItem {
  toolCallId: string;
  toolName: string;
  arguments?: string;
  argumentsTruncated?: boolean;
}

export interface SessionReadTurnWithTools {
  seq: number;
  role: 'user' | 'assistant' | 'toolResult';
  text: string;
  entryId?: string;
  timestamp?: string;
  truncated?: boolean;
  toolCalls?: SessionReadToolCallItem[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}

export interface SessionReadToolCallDetail {
  toolCallId: string;
  toolName?: string;
  arguments?: string;
  argumentsTruncated?: boolean;
  hasResult: boolean;
  isError?: boolean;
  output: string;
  totalOutputChars: number;
  offset: number;
  nextOffset: number | null;
  truncated: boolean;
  callEntryId?: string;
  resultEntryId?: string;
  callTimestamp?: string;
  resultTimestamp?: string;
}

export type SessionReadToolCallResult =
  | {
      found: true;
      sessionId: string;
      projectId: string | null;
      toolCall: SessionReadToolCallDetail;
    }
  | {
      found: false;
      sessionId: string;
      reason: 'session_deleted' | 'empty_session' | 'tool_call_not_found';
      /** 预算耗尽提前停止：更旧的会话没有查 */
      truncated?: true;
    };

export type SessionReadWindowWithToolsResult =
  | {
      found: true;
      sessionId: string;
      projectId: string | null;
      totalTurns: number;
      fromSeq: number;
      toSeq: number;
      hasMoreBefore: boolean;
      hasMoreAfter: boolean;
      turns: SessionReadTurnWithTools[];
    }
  | {
      found: false;
      sessionId: string;
      reason: 'session_deleted' | 'empty_session' | 'entry_not_found';
    };

export type SessionTranscriptReadResult =
  | SessionReadResult
  | SessionReadWindowWithToolsResult
  | SessionReadToolCallResult;

interface CachedTranscriptFile {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  entries: CachedMessageEntry[];
  charCount: number;
  minTsMs: number | null;
  maxTsMs: number | null;
  allHaveTimestamps: boolean;
  /** Per-file inverted index: ASCII word ([a-z0-9]+) and CJK 2-gram -> sorted unique entry indices */
  tokenIndex: Map<string, number[]>;
  /** '\0'-delimited unique ASCII words for exact + substring completeness lookup */
  asciiVocab: string;
  lastAccessSeq: number;
}

interface CachedDirListing {
  dirs: { dirPath: string; mtimeMs: number; ctimeMs: number }[];
  files: TargetFile[];
  lastAccessSeq: number;
}

interface TargetFile {
  sessionId: string;
  projectId: string | null;
  spaceId?: string;
  filePath: string;
  rolloutSummary?: string | null;
  updatedAt?: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino?: number;
}

type TermKind = 'ascii' | 'cjk2' | 'other';

const transcriptCache = new Map<string, CachedTranscriptFile>();
const dirListingCache = new Map<string, CachedDirListing>();
let cacheTotalChars = 0;
let lruAccessSeq = 0;
let idleClearTimer: ReturnType<typeof setTimeout> | undefined;

function touchCacheIdleTimer(): void {
  if (idleClearTimer) clearTimeout(idleClearTimer);
  idleClearTimer = setTimeout(() => {
    idleClearTimer = undefined;
    clearSessionSearchCache();
  }, CACHE_IDLE_CLEAR_MS);
  idleClearTimer.unref?.();
}

// Reusable single-threaded scratch buffers for inverted-index entry counting (zero per-query allocs).
let scratchCounts = new Uint16Array(256);
let scratchSeenStamp = new Uint32Array(256);
let scratchStamp = 0;
const scratchTouched: number[] = [];
const scratchSinglePostings: (readonly number[])[] = [];
const scratchMultiPostings: (readonly (readonly number[])[])[] = [];
const scratchCandidates: number[] = [];

/** 清空会话搜索内存 LRU 缓存（供测试或主动释放内存使用） */
export function clearSessionSearchCache(): void {
  if (idleClearTimer) {
    clearTimeout(idleClearTimer);
    idleClearTimer = undefined;
  }
  transcriptCache.clear();
  dirListingCache.clear();
  cacheTotalChars = 0;
  lruAccessSeq = 0;
}

/** 删会话时立即从内存 LRU 缓存驱逐单个会话文件 */
export function evictSessionSearchCacheFile(filePath: string): void {
  const resolved = path.resolve(filePath);
  for (const key of [filePath, resolved]) {
    const cached = transcriptCache.get(key);
    if (cached) {
      transcriptCache.delete(key);
      cacheTotalChars = Math.max(0, cacheTotalChars - cached.charCount);
    }
  }
}

/** 返回当前会话搜索 LRU 缓存统计（供单测验证容量与驱逐边界） */
export function getSessionSearchCacheStats(): { files: number; totalChars: number } {
  return { files: transcriptCache.size, totalChars: cacheTotalChars };
}

function getCachedFile(
  filePath: string,
  mtimeMs: number,
  ctimeMs: number,
  size: number
): CachedTranscriptFile | null {
  const cached = transcriptCache.get(filePath);
  if (!cached) return null;
  if (cached.mtimeMs !== mtimeMs || cached.ctimeMs !== ctimeMs || cached.size !== size) {
    transcriptCache.delete(filePath);
    cacheTotalChars = Math.max(0, cacheTotalChars - cached.charCount);
    return null;
  }
  cached.lastAccessSeq = ++lruAccessSeq;
  touchCacheIdleTimer();
  return cached;
}

function evictLeastRecentlyUsedFile(): void {
  let oldestKey: string | undefined;
  let oldestSeq = Number.POSITIVE_INFINITY;
  for (const [k, v] of transcriptCache) {
    if (v.lastAccessSeq < oldestSeq) {
      oldestSeq = v.lastAccessSeq;
      oldestKey = k;
    }
  }
  if (oldestKey !== undefined) {
    const oldest = transcriptCache.get(oldestKey);
    transcriptCache.delete(oldestKey);
    if (oldest) {
      cacheTotalChars = Math.max(0, cacheTotalChars - oldest.charCount);
    }
  }
}

function putCachedFile(filePath: string, entry: CachedTranscriptFile): void {
  if (entry.charCount > MAX_CACHE_SINGLE_FILE_CHARS) return;
  const prev = transcriptCache.get(filePath);
  if (prev) {
    transcriptCache.delete(filePath);
    cacheTotalChars = Math.max(0, cacheTotalChars - prev.charCount);
  }
  while (
    transcriptCache.size > 0 &&
    (transcriptCache.size >= MAX_CACHE_FILES ||
      cacheTotalChars + entry.charCount > MAX_CACHE_TOTAL_CHARS)
  ) {
    evictLeastRecentlyUsedFile();
  }
  entry.lastAccessSeq = ++lruAccessSeq;
  transcriptCache.set(filePath, entry);
  cacheTotalChars += entry.charCount;
  touchCacheIdleTimer();
}

function isAsciiLower(c: number): boolean {
  return c >= 97 && c <= 122;
}

function isAsciiAlnum(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
}

function isCjk(c: number): boolean {
  return c >= 0x3400 && c <= 0x9fff;
}

function classifyTerm(term: string): TermKind {
  const len = term.length;
  if (len === 2 && isCjk(term.charCodeAt(0)) && isCjk(term.charCodeAt(1))) {
    return 'cjk2';
  }
  if (len < 2) return 'other';
  let hasLetter = false;
  let hasAlnum = false;
  for (let i = 0; i < len; i++) {
    const c = term.charCodeAt(i);
    // FTS5 unicode61 会把下划线当分隔符，引号短语仍能按连续 token 匹配标识符
    if (c === 95) continue;
    if (!isAsciiAlnum(c)) return 'other';
    hasAlnum = true;
    if (!hasLetter && isAsciiLower(c)) hasLetter = true;
  }
  return hasAlnum && (hasLetter || len >= 4) ? 'ascii' : 'other';
}

function indexEntryTokens(
  entryIdx: number,
  lowerText: string,
  tokenIndex: Map<string, number[]>,
  asciiWords: string[]
): void {
  const len = lowerText.length;
  let i = 0;
  while (i < len) {
    const c = lowerText.charCodeAt(i);
    if (isAsciiAlnum(c)) {
      const start = i;
      let hasLetter = isAsciiLower(c);
      i += 1;
      while (i < len) {
        const nc = lowerText.charCodeAt(i);
        if (!isAsciiAlnum(nc)) break;
        if (!hasLetter && isAsciiLower(nc)) hasLetter = true;
        i += 1;
      }
      const wLen = i - start;
      if ((hasLetter && wLen >= 2) || (!hasLetter && wLen >= 4)) {
        const w = lowerText.slice(start, i);
        const list = tokenIndex.get(w);
        if (list === undefined) {
          tokenIndex.set(w, [entryIdx]);
          asciiWords.push(w);
        } else if (list[list.length - 1] !== entryIdx) {
          list.push(entryIdx);
        }
      }
      continue;
    }

    if (isCjk(c)) {
      const start = i;
      i += 1;
      while (i < len && isCjk(lowerText.charCodeAt(i))) i += 1;
      for (let k = start; k + 1 < i; k++) {
        const bg = lowerText.slice(k, k + 2);
        const list = tokenIndex.get(bg);
        if (list === undefined) {
          tokenIndex.set(bg, [entryIdx]);
        } else if (list[list.length - 1] !== entryIdx) {
          list.push(entryIdx);
        }
      }
      continue;
    }

    i += 1;
  }
}

function ensureScratchCapacity(size: number): void {
  if (scratchCounts.length >= size) return;
  let next = scratchCounts.length;
  while (next < size) next *= 2;
  scratchCounts = new Uint16Array(next);
  scratchSeenStamp = new Uint32Array(next);
  scratchStamp = 0;
}

function nextScratchStamp(): number {
  scratchStamp += 1;
  if (scratchStamp >= 0xffffffff) {
    scratchSeenStamp.fill(0);
    scratchStamp = 1;
  }
  return scratchStamp;
}

function collectSubstringWordPostings(
  cached: CachedTranscriptFile,
  term: string,
  firstPos: number
): (readonly number[])[] {
  const vocab = cached.asciiVocab;
  const lists: (readonly number[])[] = [];
  let pos = firstPos;
  let lastWordEnd = -1;
  while (pos >= 0) {
    let wordStart = pos;
    while (wordStart > 0 && vocab.charCodeAt(wordStart - 1) !== 0) wordStart -= 1;
    let wordEnd = pos + term.length;
    while (wordEnd < vocab.length && vocab.charCodeAt(wordEnd) !== 0) wordEnd += 1;
    if (wordEnd > lastWordEnd) {
      lastWordEnd = wordEnd;
      const word = vocab.slice(wordStart, wordEnd);
      const list = cached.tokenIndex.get(word);
      if (list) lists.push(list);
    }
    pos = vocab.indexOf(term, wordEnd + 1);
  }
  return lists;
}

function computeMinMatchedTerms(termCount: number): number {
  if (termCount < 4) return 1;
  let needed = 2;
  while (needed / termCount < 0.22) {
    needed += 1;
  }
  return needed;
}

/**
 * Resolve exact candidate entry indices in a cached transcript file via its inverted token index.
 * Returns null if no entries can pass the relevance gate; otherwise writes sorted indices into `out`.
 */
function findCandidateEntries(
  cached: CachedTranscriptFile,
  terms: readonly string[],
  termKinds: readonly TermKind[],
  minMatchedTerms: number,
  out: number[]
): boolean {
  out.length = 0;
  scratchSinglePostings.length = 0;
  scratchMultiPostings.length = 0;

  const totalTerms = terms.length;
  for (let i = 0; i < totalTerms; i++) {
    const term = terms[i];
    if (termKinds[i] === 'cjk2') {
      const list = cached.tokenIndex.get(term);
      if (list !== undefined) {
        scratchSinglePostings.push(list);
      }
    } else {
      const vocab = cached.asciiVocab;
      const pos = vocab.indexOf(term);
      if (pos >= 0) {
        const exactEnd = pos + term.length;
        if (
          vocab.charCodeAt(pos - 1) === 0 &&
          vocab.charCodeAt(exactEnd) === 0 &&
          vocab.indexOf(term, exactEnd) < 0
        ) {
          const list = cached.tokenIndex.get(term);
          if (list !== undefined) {
            scratchSinglePostings.push(list);
          }
        } else {
          const lists = collectSubstringWordPostings(cached, term, pos);
          if (lists.length === 1) {
            scratchSinglePostings.push(lists[0]);
          } else if (lists.length > 1) {
            scratchMultiPostings.push(lists);
          }
        }
      }
    }

    const matchedSoFar = scratchSinglePostings.length + scratchMultiPostings.length;
    const remaining = totalTerms - 1 - i;
    if (matchedSoFar + remaining < minMatchedTerms) {
      return false;
    }
  }

  const singleLen = scratchSinglePostings.length;
  const multiLen = scratchMultiPostings.length;
  if (singleLen + multiLen < minMatchedTerms) return false;

  // Fast path: only one posting list matched and minMatchedTerms === 1 (already sorted & unique)
  if (minMatchedTerms === 1 && singleLen === 1 && multiLen === 0) {
    const onlyList = scratchSinglePostings[0];
    for (let j = 0; j < onlyList.length; j++) {
      out.push(onlyList[j]);
    }
    return out.length > 0;
  }

  ensureScratchCapacity(cached.entries.length);
  scratchTouched.length = 0;

  for (let i = 0; i < singleLen; i++) {
    const list = scratchSinglePostings[i];
    for (let j = 0; j < list.length; j++) {
      const idx = list[j];
      const prev = scratchCounts[idx];
      if (prev === 0) scratchTouched.push(idx);
      scratchCounts[idx] = prev + 1;
    }
  }

  for (let i = 0; i < multiLen; i++) {
    const lists = scratchMultiPostings[i];
    const stamp = nextScratchStamp();
    for (let k = 0; k < lists.length; k++) {
      const list = lists[k];
      for (let j = 0; j < list.length; j++) {
        const idx = list[j];
        if (scratchSeenStamp[idx] === stamp) continue;
        scratchSeenStamp[idx] = stamp;
        const prev = scratchCounts[idx];
        if (prev === 0) scratchTouched.push(idx);
        scratchCounts[idx] = prev + 1;
      }
    }
  }

  for (let j = 0; j < scratchTouched.length; j++) {
    const idx = scratchTouched[j];
    const count = scratchCounts[idx];
    scratchCounts[idx] = 0;
    if (count >= minMatchedTerms) {
      out.push(idx);
    }
  }
  scratchTouched.length = 0;

  if (out.length > 1) {
    out.sort((a, b) => a - b);
  }
  return out.length > 0;
}

function parseTimeBound(raw: string | undefined, bound: 'after' | 'before'): number | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (ISO_DATE_ONLY_RE.test(trimmed)) {
    const startMs = Date.parse(`${trimmed}T00:00:00.000Z`);
    if (!Number.isFinite(startMs)) return undefined;
    return bound === 'before' ? startMs + 86_400_000 - 1 : startMs;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : undefined;
}

function serializeSanitizedArguments(rawArgs: unknown): string | undefined {
  if (rawArgs === undefined || rawArgs === null) return undefined;
  if (typeof rawArgs === 'string') return sanitizeTranscriptText(rawArgs);
  try {
    return sanitizeTranscriptText(JSON.stringify(rawArgs));
  } catch {
    return undefined;
  }
}

function extractToolCallsFromContent(content: unknown): SessionReadToolCallItem[] {
  if (!Array.isArray(content)) return [];
  const calls: SessionReadToolCallItem[] = [];
  for (let i = 0; i < content.length; i++) {
    const p = content[i];
    if (!p || typeof p !== 'object') continue;
    const rec = p as Record<string, unknown>;
    if (rec.type !== 'toolCall' && rec.type !== 'tool_use') continue;
    const id =
      typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim()
        : typeof rec.toolCallId === 'string' && rec.toolCallId.trim()
          ? rec.toolCallId.trim()
          : '';
    if (!id) continue;
    const toolName = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : 'unknown';
    const rawArgs = rec.arguments !== undefined ? rec.arguments : rec.input;
    const argsStr = serializeSanitizedArguments(rawArgs);
    calls.push({
      toolCallId: id,
      toolName,
      ...(argsStr !== undefined ? { arguments: argsStr } : {}),
    });
  }
  return calls;
}

function parseTranscriptFileForCache(
  raw: string,
  mtimeMs: number,
  ctimeMs: number,
  size: number
): CachedTranscriptFile {
  const entries: CachedMessageEntry[] = [];
  const tokenIndex = new Map<string, number[]>();
  const asciiWords: string[] = [];
  let charCount = 0;
  let minTsMs: number | null = null;
  let maxTsMs: number | null = null;
  let allHaveTimestamps = true;

  let start = 0;
  while (start < raw.length) {
    let end = raw.indexOf('\n', start);
    if (end < 0) end = raw.length;
    const line = raw.slice(start, end);
    start = end + 1;

    const entry = extractEntryFromJsonlLine(line);
    if (!entry) continue;

    const entryIdx = entries.length;
    entries.push(entry);
    charCount += entry.text.length;
    indexEntryTokens(entryIdx, stripIndexNoise(entry.text).toLowerCase(), tokenIndex, asciiWords);
    if (entry.timestampMs !== null) {
      if (minTsMs === null || entry.timestampMs < minTsMs) minTsMs = entry.timestampMs;
      if (maxTsMs === null || entry.timestampMs > maxTsMs) maxTsMs = entry.timestampMs;
    } else {
      allHaveTimestamps = false;
    }
  }

  const asciiVocab = asciiWords.length > 0 ? `\0${asciiWords.join('\0')}\0` : '';

  return {
    mtimeMs,
    ctimeMs,
    size,
    entries,
    charCount,
    minTsMs,
    maxTsMs,
    allHaveTimestamps: entries.length > 0 && allHaveTimestamps,
    tokenIndex,
    asciiVocab,
    lastAccessSeq: 0,
  };
}

function makeSnippet(text: string, lowerText: string, terms: readonly string[]): string {
  let bestIdx = -1;
  for (let i = 0; i < terms.length; i++) {
    const idx = lowerText.indexOf(terms[i]);
    if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) bestIdx = idx;
  }
  if (bestIdx < 0) return text.slice(0, SNIPPET_RADIUS * 2);
  const start = Math.max(0, bestIdx - SNIPPET_RADIUS);
  const end = Math.min(text.length, bestIdx + SNIPPET_RADIUS);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`;
}

function matchesTimeWindow(
  entryTsMs: number | null,
  fileMtimeMs: number,
  afterMs: number | undefined,
  beforeMs: number | undefined
): boolean {
  const refMs = entryTsMs ?? fileMtimeMs;
  if (afterMs !== undefined && refMs < afterMs) return false;
  if (beforeMs !== undefined && refMs > beforeMs) return false;
  return true;
}

function lineMayMatchAnyTerm(
  line: string,
  terms: readonly string[],
  hasNonAsciiTerm: boolean
): boolean {
  if (hasNonAsciiTerm && line.includes('\\u')) return true;
  const lineLower = line.toLowerCase();
  for (let i = 0; i < terms.length; i++) {
    if (lineLower.includes(terms[i])) return true;
  }
  return false;
}

function putDirListingCache(rootDir: string, entry: CachedDirListing): void {
  dirListingCache.delete(rootDir);
  while (dirListingCache.size >= MAX_DIR_CACHE_ENTRIES) {
    let oldestKey: string | undefined;
    let oldestSeq = Number.POSITIVE_INFINITY;
    for (const [k, v] of dirListingCache) {
      if (v.lastAccessSeq < oldestSeq) {
        oldestSeq = v.lastAccessSeq;
        oldestKey = k;
      }
    }
    if (oldestKey === undefined) break;
    dirListingCache.delete(oldestKey);
  }
  entry.lastAccessSeq = ++lruAccessSeq;
  dirListingCache.set(rootDir, entry);
  touchCacheIdleTimer();
}

function buildTargetsFromListing(
  files: readonly TargetFile[],
  afterMs: number | undefined
): TargetFile[] {
  const targets: TargetFile[] = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    // files is sorted by mtimeMs DESC, so once mtimeMs < afterMs no later file can pass
    if (afterMs !== undefined && f.mtimeMs < afterMs) break;
    if (f.size === 0) continue;
    targets.push(f);
  }
  return targets;
}

function tryReuseDirListing(rootDir: string): CachedDirListing | null {
  const cached = dirListingCache.get(rootDir);
  if (!cached) return null;

  for (let i = 0; i < cached.dirs.length; i++) {
    const d = cached.dirs[i];
    let st: fs.Stats;
    try {
      st = fs.statSync(d.dirPath);
    } catch {
      dirListingCache.delete(rootDir);
      return null;
    }
    if (!st.isDirectory() || st.mtimeMs !== d.mtimeMs || st.ctimeMs !== d.ctimeMs) {
      dirListingCache.delete(rootDir);
      return null;
    }
  }

  // Re-stat each file so in-place edits (which do not change parent dir mtime on POSIX) invalidate immediately.
  let orderDirty = false;
  for (let i = 0; i < cached.files.length; i++) {
    const f = cached.files[i];
    let st: fs.Stats;
    try {
      st = fs.statSync(f.filePath);
    } catch {
      dirListingCache.delete(rootDir);
      return null;
    }
    if (st.mtimeMs !== f.mtimeMs) {
      f.mtimeMs = st.mtimeMs;
      orderDirty = true;
    }
    f.ctimeMs = st.ctimeMs;
    f.size = st.size;
    f.ino = st.ino;
  }
  if (orderDirty) {
    cached.files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  cached.lastAccessSeq = ++lruAccessSeq;
  touchCacheIdleTimer();
  return cached;
}

function collectRecentJsonlTargets(rootDir: string, afterMs: number | undefined): TargetFile[] {
  const reused = tryReuseDirListing(rootDir);
  if (reused) {
    return buildTargetsFromListing(reused.files, afterMs);
  }

  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(rootDir);
  } catch {
    dirListingCache.delete(rootDir);
    return [];
  }
  if (!rootStat.isDirectory()) return [];

  const dirs: CachedDirListing['dirs'] = [
    { dirPath: rootDir, mtimeMs: rootStat.mtimeMs, ctimeMs: rootStat.ctimeMs },
  ];
  const files: TargetFile[] = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        try {
          const st = fs.statSync(full);
          if (st.isDirectory()) {
            dirs.push({ dirPath: full, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs });
            stack.push(full);
          }
        } catch {}
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const st = fs.statSync(full);
          files.push({
            filePath: full,
            sessionId: entry.name.slice(0, -6),
            projectId: null,
            mtimeMs: st.mtimeMs,
            ctimeMs: st.ctimeMs,
            size: st.size,
            ino: st.ino,
          });
        } catch {}
      }
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const listing: CachedDirListing = { dirs, files, lastAccessSeq: 0 };
  putDirListingCache(rootDir, listing);
  return buildTargetsFromListing(files, afterMs);
}

/** 限定在 sessionsDir 内、非空的文件，按 mtime 新→旧排序 */
function resolveAllowedTargets(
  root: string,
  allowedFiles: readonly SessionSearchFile[],
  afterMs: number | undefined,
  sessionIdFilter?: string
): TargetFile[] {
  const targets: TargetFile[] = [];
  for (const f of allowedFiles) {
    if (sessionIdFilter && f.sessionId !== sessionIdFilter) continue;
    const resolved = path.resolve(f.filePath);
    if (!resolved.startsWith(`${root}${path.sep}`)) continue;
    let st: fs.Stats;
    try {
      st = fs.statSync(resolved);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size === 0) continue;
    if (afterMs !== undefined && st.mtimeMs < afterMs) continue;
    targets.push({
      sessionId: f.sessionId,
      projectId: f.projectId,
      ...(f.spaceId ? { spaceId: f.spaceId } : {}),
      filePath: resolved,
      ...(f.rolloutSummary ? { rolloutSummary: f.rolloutSummary } : {}),
      ...(f.updatedAt ? { updatedAt: f.updatedAt } : {}),
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      size: st.size,
      ino: st.ino,
    });
  }
  targets.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return targets;
}

/** 已登记到这些 space 的会话文件（与 Dreaming 同口径：session_cursors.space_id） */
export function sessionFilesInSpaces(
  store: Pick<MemoryV2Store, 'db'>,
  spaceIds: readonly string[]
): SessionSearchFile[] {
  if (spaceIds.length === 0) return [];
  const rows = store.db
    .prepare(
      `SELECT session_id, space_id, session_file, rollout_summary, updated_at FROM session_cursors
       WHERE space_id IN (${spaceIds.map(() => '?').join(',')})`
    )
    .all(...spaceIds) as {
    session_id: string;
    space_id: string;
    session_file: string;
    rollout_summary: string | null;
    updated_at: string;
  }[];
  return rows.map((r) => ({
    sessionId: r.session_id,
    projectId: r.space_id.startsWith('proj:') ? r.space_id.slice('proj:'.length) : null,
    spaceId: r.space_id,
    filePath: r.session_file,
    rolloutSummary: r.rollout_summary,
    updatedAt: r.updated_at,
  }));
}

/**
 * L2 原始会话证据检索：只读扫描 EnsoCode 已落盘的 sessions/*.jsonl，不重复存储流水账。
 * 供 Agent 通过 `session_search` 溯源，也供 Dreaming Stage 2 / Agentic Dream 核验原始上下文。
 * 小/中等会话走每文件倒排索引 LRU 缓存；超大文件逐行流式读取；新会话优先，总字节/耗时预算耗尽即返回已有命中。
 * allowedFiles 缺省时扫描整个 sessionsDir（不分项目），模型侧调用必须传入限定集合。
 */
export async function searchSessionTranscripts(
  opts: SearchSessionTranscriptsOptions
): Promise<SessionSearchResult> {
  const parsed = parseSearchQuery(opts.query, {
    stripIntentScaffolding: false,
    buildFtsMatch: false,
  });
  if (parsed.substantiveTerms.length === 0) return { hits: [], truncated: false };

  const afterMs = parseTimeBound(opts.after, 'after');
  const beforeMs = parseTimeBound(opts.before, 'before');
  if (afterMs !== undefined && beforeMs !== undefined && afterMs > beforeMs) {
    return { hits: [], truncated: false };
  }

  const limit = Math.max(1, Math.min(20, opts.limit ?? 8));
  const root = path.resolve(opts.sessionsDir);

  const sessionIdFilter =
    typeof opts.sessionId === 'string' && opts.sessionId.trim() ? opts.sessionId.trim() : undefined;

  const targets: TargetFile[] = opts.allowedFiles
    ? resolveAllowedTargets(root, opts.allowedFiles, afterMs, sessionIdFilter)
    : collectRecentJsonlTargets(root, afterMs).filter(
        (t) => !sessionIdFilter || t.sessionId === sessionIdFilter
      );

  const terms = parsed.substantiveTerms;
  const termKinds: TermKind[] = new Array(terms.length);
  let hasOtherTerm = false;
  for (let i = 0; i < terms.length; i++) {
    const kind = classifyTerm(terms[i]);
    termKinds[i] = kind;
    if (kind === 'other') hasOtherTerm = true;
  }

  let pendingIndex = false;
  // 当传入 SQLite index.db 且所有检索词均可由 FTS5 表达时，走增量 FTS5 路径（无 64 文件 LRU 颠簸与预算截断）
  if (opts.db && !hasOtherTerm && targets.length > 0) {
    const preparation = await prepareSessionFtsTargets(
      opts.db,
      targets,
      opts.indexWaitMs ?? DEFAULT_INDEX_WAIT_MS
    );
    pendingIndex = preparation.stale;
    const ftsRes =
      preparation.queryable.length > 0
        ? await searchSessionTranscriptsViaFts({
            db: opts.db,
            targets: preparation.queryable,
            terms,
            termKinds,
            afterMs,
            beforeMs,
            limit,
            hasSessionIdFilter: Boolean(sessionIdFilter),
          })
        : null;
    // FTS5 只做整词/前缀匹配；零命中时回落内存扫描，保住 ASCII 子串（"socket" ⊂ "websocket"）等召回
    if (ftsRes && ftsRes.hits.length > 0) {
      return pendingIndex ? { ...ftsRes, truncated: true, stale: true } : ftsRes;
    }
  }
  const budget = opts.budget
    ? { ...DEFAULT_BUDGET, ...opts.budget }
    : opts.db
      ? hasOtherTerm
        ? { ...OTHER_TERM_FALLBACK_BUDGET }
        : { ...FTS_ZERO_HIT_FALLBACK_BUDGET }
      : { ...DEFAULT_BUDGET };
  const minMatchedTerms = computeMinMatchedTerms(terms.length);
  const hasNonAsciiTerm = terms.some((t) => NON_ASCII_RE.test(t));
  const scored: {
    target: TargetFile;
    role: 'user' | 'assistant' | 'summary';
    text: string;
    entryId?: string;
    seq?: number;
    timestamp?: string;
    score: number;
  }[] = [];

  const startedAt = Date.now();
  let bytesRead = 0;
  const exhausted = () => bytesRead >= budget.maxBytes || Date.now() - startedAt >= budget.maxMs;
  let truncated = false;

  const scoreEntry = (target: TargetFile, entry: CachedMessageEntry, seq: number): boolean => {
    if (!matchesTimeWindow(entry.timestampMs, target.mtimeMs, afterMs, beforeMs)) return false;
    const gate = passesRelevanceGate(terms, entry.text.toLowerCase());
    if (!gate.pass) return false;
    scored.push({
      target,
      role: entry.role,
      text: entry.text,
      entryId: entry.entryId,
      seq,
      timestamp: entry.timestamp,
      score: gate.coverage * 10 + gate.matchedCount + (entry.role === 'user' ? 0.5 : 0),
    });
    return true;
  };

  const scoreSummary = (target: TargetFile): void => {
    const summary = target.rolloutSummary?.trim();
    if (!summary) return;
    const tsMs = target.updatedAt ? Date.parse(target.updatedAt) : target.mtimeMs;
    const refTsMs = Number.isFinite(tsMs) ? tsMs : target.mtimeMs;
    if (!matchesTimeWindow(refTsMs, target.mtimeMs, afterMs, beforeMs)) return;
    const lower = summary.toLowerCase();
    const gate = passesRelevanceGate(terms, lower);
    if (!gate.pass) return;
    // 摘要命中作为高信息气味入口，分数略低于同等覆盖度的原文命中，避免盖过精确原文
    scored.push({
      target,
      role: 'summary',
      text: summary,
      timestamp: target.updatedAt ?? new Date(target.mtimeMs).toISOString(),
      score: gate.coverage * 8 + gate.matchedCount * 0.8,
    });
  };

  const yieldBetweenFiles = Boolean(opts.db);
  let targetIndex = 0;
  for (const target of targets) {
    if (yieldBetweenFiles && targetIndex > 0 && targetIndex % 8 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    targetIndex += 1;
    if (exhausted()) {
      truncated = true;
      break;
    }

    let matchedInSession = false;

    // 超大单文件跳过 LRU 缓存，逐行流式预检再 JSON.parse，避免整文件常驻内存与 OOM
    if (target.size > MAX_CACHE_SINGLE_FILE_CHARS) {
      const stream = fs.createReadStream(target.filePath, { encoding: 'utf8' });
      const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
      let fileHits = 0;
      let seq = 0;
      try {
        for await (const line of lines) {
          bytesRead += Buffer.byteLength(line) + 1;
          if (line.length >= 10 && (line.includes('"user"') || line.includes('"assistant"'))) {
            const entry = extractEntryFromJsonlLine(line);
            if (entry) {
              const currentSeq = seq++;
              if (
                lineMayMatchAnyTerm(line, terms, hasNonAsciiTerm) &&
                scoreEntry(target, entry, currentSeq)
              ) {
                matchedInSession = true;
                // 单个会话最多贡献 limit 条，够了就不再读它的剩余部分
                if (++fileHits >= limit) break;
              }
            }
          }
          if (exhausted()) {
            truncated = true;
            break;
          }
        }
      } catch {
        // 读失败的文件跳过，不影响其它会话
      } finally {
        lines.close();
        stream.destroy();
      }
      if (!matchedInSession) scoreSummary(target);
      if (truncated) break;
      continue;
    }

    let cached = getCachedFile(target.filePath, target.mtimeMs, target.ctimeMs, target.size);
    if (!cached) {
      let raw: string;
      try {
        raw = fs.readFileSync(target.filePath, 'utf8');
      } catch {
        continue;
      }
      cached = parseTranscriptFileForCache(raw, target.mtimeMs, target.ctimeMs, target.size);
      putCachedFile(target.filePath, cached);
    }

    bytesRead += target.size;

    if (cached.entries.length === 0) {
      scoreSummary(target);
      continue;
    }
    if (cached.allHaveTimestamps) {
      if (beforeMs !== undefined && cached.minTsMs !== null && cached.minTsMs > beforeMs) continue;
      if (afterMs !== undefined && cached.maxTsMs !== null && cached.maxTsMs < afterMs) continue;
    }

    if (hasOtherTerm) {
      for (let i = 0; i < cached.entries.length; i++) {
        if (scoreEntry(target, cached.entries[i], i)) matchedInSession = true;
      }
      if (!matchedInSession) scoreSummary(target);
      continue;
    }

    if (!findCandidateEntries(cached, terms, termKinds, minMatchedTerms, scratchCandidates)) {
      scoreSummary(target);
      continue;
    }
    for (let i = 0; i < scratchCandidates.length; i++) {
      const idx = scratchCandidates[i];
      if (scoreEntry(target, cached.entries[idx], idx)) matchedInSession = true;
    }
    if (!matchedInSession) scoreSummary(target);
  }

  const selected = rankAndDiversifyCandidates(scored, limit, Boolean(sessionIdFilter));
  return {
    hits: selected.map((item) => ({
      sessionId: item.target.sessionId,
      projectId: item.target.projectId,
      role: item.role,
      snippet: makeSnippet(item.text, item.text.toLowerCase(), terms),
      ...(item.entryId ? { entryId: item.entryId } : {}),
      ...(item.seq !== undefined ? { seq: item.seq } : {}),
      ...(item.timestamp ? { timestamp: item.timestamp } : {}),
    })),
    truncated: truncated || pendingIndex,
    ...(pendingIndex ? { stale: true } : {}),
  };
}

/** 后台预建 FTS 索引（启动空闲/会话结束调用）；不阻塞调用方，返回入队目标数 */
export function enqueueSessionSearchPrewarm(opts: {
  sessionsDir: string;
  allowedFiles: readonly SessionSearchFile[];
  db: MemoryV2Store['db'];
}): number {
  const dbPath = (opts.db as { name?: string }).name ?? '';
  if (!dbPath || dbPath === ':memory:' || dbPath.startsWith('file::memory:')) return 0;
  const root = path.resolve(opts.sessionsDir);
  const targets = resolveAllowedTargets(root, opts.allowedFiles, undefined);
  if (targets.length === 0) return 0;
  const ftsTargets = targets.map(targetToSessionFtsTarget);
  clearSessionFtsRevoked(opts.db, {
    sessionIds: ftsTargets.map((target) => target.sessionId),
    spaceIds: [...new Set(ftsTargets.map((target) => target.spaceId))],
  });
  enqueueSessionSearchIndexTargets(dbPath, ftsTargets);
  return targets.length;
}

/** 单个会话文件的增量/重建入队（会话结束刷新） */
export function enqueueSessionSearchPrewarmFile(opts: {
  db: MemoryV2Store['db'];
  sessionsDir: string;
  sessionId: string;
  filePath: string;
  spaceId?: string;
  projectId?: string | null;
}): boolean {
  const dbPath = (opts.db as { name?: string }).name ?? '';
  if (!dbPath || dbPath === ':memory:' || dbPath.startsWith('file::memory:')) return false;
  const resolved = path.resolve(opts.filePath);
  const root = path.resolve(opts.sessionsDir);
  if (!resolved.startsWith(`${root}${path.sep}`)) return false;
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch {
    return false;
  }
  if (!st.isFile() || st.size === 0) return false;
  const target: SessionFtsTarget = {
    sessionId: opts.sessionId,
    spaceId: opts.spaceId ?? (opts.projectId ? `proj:${opts.projectId}` : 'global'),
    filePath: resolved,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    size: st.size,
    ino: st.ino,
  };
  clearSessionFtsRevoked(opts.db, {
    sessionIds: [target.sessionId],
    spaceIds: [target.spaceId],
  });
  enqueueSessionSearchIndexTargets(dbPath, [target]);
  return true;
}

const DEFAULT_SESSION_LIST_LIMIT = 20;
const MAX_SESSION_LIST_LIMIT = 50;
const DEFAULT_SESSION_READ_LIMIT = 8;
const MAX_SESSION_READ_LIMIT = 20;
const DEFAULT_SESSION_READ_WINDOW = 3;
const MAX_SESSION_READ_WINDOW = 10;
const DEFAULT_SESSION_READ_TURN_CHARS = 2_000;
const DEFAULT_SESSION_READ_TOTAL_CHARS = 10_000;
const MAX_TOOL_OUTPUT_CHARS = 20_000;
const DEFAULT_TOOL_CALL_ARGS_MAX_CHARS = 4_000;
const MAX_TOOL_CALL_ARGS_CHARS = 8_000;
const DEFAULT_TOOL_CALL_SUMMARY_ARGS_MAX_CHARS = 500;

function clipTurnText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let cut = Math.max(0, maxChars - 1);
  const prev = text.charCodeAt(cut - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) cut -= 1;
  return { text: `${text.slice(0, cut)}…`, truncated: true };
}

function sliceBoundedText(
  text: string,
  rawOffset: number,
  maxChars: number
): { text: string; offset: number; nextOffset: number | null; truncated: boolean } {
  const total = text.length;
  let start = Math.max(0, Math.min(total, Math.floor(rawOffset)));
  if (start > 0 && start < total) {
    const ch = text.charCodeAt(start);
    if (ch >= 0xdc00 && ch <= 0xdfff) start -= 1;
  }
  if (start >= total || maxChars <= 0) {
    return {
      text: '',
      offset: start,
      nextOffset: start < total ? start : null,
      truncated: start < total,
    };
  }
  let end = Math.min(total, start + maxChars);
  if (end < total && end > start) {
    const prev = text.charCodeAt(end - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
    if (end === start) end = Math.min(total, start + 2);
  }
  const truncated = end < total;
  return {
    text: text.slice(start, end),
    offset: start,
    nextOffset: truncated ? end : null,
    truncated,
  };
}

const FTS_MAX_CANDIDATES = 200;
const INTERLEAVE_MAX_PER_SESSION = 2;
const DPP_MAX_POOL = 20;
const DPP_TOP_TERMS = 32;

interface RankableCandidate {
  target: TargetFile;
  text: string;
  score: number;
}

function interleaveBySession<T extends RankableCandidate>(
  sorted: readonly T[],
  limit: number,
  hasSessionIdFilter: boolean
): T[] {
  const poolLimit = Math.min(DPP_MAX_POOL, limit * 3);
  if (hasSessionIdFilter || sorted.length <= 1) {
    return sorted.slice(0, poolLimit);
  }
  const buckets = new Map<string, T[]>();
  for (let i = 0; i < sorted.length; i++) {
    const item = sorted[i];
    const sid = item.target.sessionId;
    const bucket = buckets.get(sid);
    if (bucket) {
      bucket.push(item);
    } else {
      buckets.set(sid, [item]);
    }
  }
  if (buckets.size < 2) {
    return sorted.slice(0, poolLimit);
  }

  const orderedBuckets = [...buckets.values()];
  const out: T[] = [];
  for (let round = 0; round < INTERLEAVE_MAX_PER_SESSION && out.length < poolLimit; round++) {
    for (let b = 0; b < orderedBuckets.length && out.length < poolLimit; b++) {
      const bucket = orderedBuckets[b];
      if (round < bucket.length) out.push(bucket[round]);
    }
  }
  for (let round = INTERLEAVE_MAX_PER_SESSION; out.length < limit; round++) {
    let added = false;
    for (let b = 0; b < orderedBuckets.length && out.length < limit; b++) {
      const bucket = orderedBuckets[b];
      if (round < bucket.length) {
        out.push(bucket[round]);
        added = true;
      }
    }
    if (!added) break;
  }
  return out;
}

function extractTermCounts(text: string): Map<string, number> {
  const lower = stripIndexNoise(text).toLowerCase();
  const counts = new Map<string, number>();
  const len = lower.length;
  let i = 0;
  while (i < len) {
    const c = lower.charCodeAt(i);
    if (isAsciiAlnum(c)) {
      const start = i;
      let hasLetter = isAsciiLower(c);
      i += 1;
      while (i < len) {
        const nc = lower.charCodeAt(i);
        if (!isAsciiAlnum(nc)) break;
        if (!hasLetter && isAsciiLower(nc)) hasLetter = true;
        i += 1;
      }
      const wLen = i - start;
      if ((hasLetter && wLen >= 2) || (!hasLetter && wLen >= 4)) {
        const w = lower.slice(start, i);
        counts.set(w, (counts.get(w) ?? 0) + 1);
      }
      continue;
    }
    if (isCjk(c)) {
      const start = i;
      i += 1;
      while (i < len && isCjk(lower.charCodeAt(i))) i += 1;
      for (let k = start; k + 1 < i; k++) {
        const bg = lower.slice(k, k + 2);
        counts.set(bg, (counts.get(bg) ?? 0) + 1);
      }
      continue;
    }
    i += 1;
  }
  return counts;
}

function buildNormalizedTfIdfVectors(
  candidates: readonly RankableCandidate[]
): Map<string, number>[] {
  const n = candidates.length;
  const termCounts = candidates.map((c) => extractTermCounts(c.text));
  const df = new Map<string, number>();
  for (const counts of termCounts) {
    for (const term of counts.keys()) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }
  return termCounts.map((counts) => {
    const weighted: [string, number][] = [];
    for (const [term, tf] of counts) {
      const idf = Math.log((n + 1) / ((df.get(term) ?? 0) + 1)) + 1;
      weighted.push([term, (1 + Math.log(tf)) * idf]);
    }
    if (weighted.length > DPP_TOP_TERMS) {
      weighted.sort((a, b) => b[1] - a[1]);
      weighted.length = DPP_TOP_TERMS;
    }
    let normSq = 0;
    for (let i = 0; i < weighted.length; i++) normSq += weighted[i][1] * weighted[i][1];
    const norm = Math.sqrt(normSq);
    const vec = new Map<string, number>();
    if (norm > 0) {
      for (let i = 0; i < weighted.length; i++) vec.set(weighted[i][0], weighted[i][1] / norm);
    }
    return vec;
  });
}

function sparseCosine(a: Map<string, number>, b: Map<string, number>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let dot = 0;
  for (const [term, w] of small) {
    const lw = large.get(term);
    if (lw !== undefined) dot += w * lw;
  }
  return dot;
}

/** 轻量增量 Cholesky DPP 多样化：首位必保最高分，后续惩罚近重复栈帧与上下文 */
function diversifyWithCholeskyDpp<T extends RankableCandidate>(
  candidates: readonly T[],
  limit: number
): T[] {
  const n = candidates.length;
  if (n <= 1 || limit <= 0) return candidates.slice(0, Math.max(0, limit));
  let maxScore = 0;
  for (let i = 0; i < n; i++) {
    if (candidates[i].score > maxScore) maxScore = candidates[i].score;
  }
  if (maxScore <= 0) return candidates.slice(0, limit);

  const s = candidates.map((c) => Math.max(0, c.score) / maxScore);
  const vecs = buildNormalizedTfIdfVectors(candidates);
  const d2 = s.map((v) => v * v);
  const c: number[][] = Array.from({ length: n }, () => []);
  const used = new Uint8Array(n);
  const selected: T[] = [];
  const targetCount = Math.min(limit, n);

  for (let step = 0; step < targetCount; step++) {
    let best = -1;
    let bestVal = -1;
    for (let i = 0; i < n; i++) {
      if (!used[i] && d2[i] > bestVal) {
        bestVal = d2[i];
        best = i;
      }
    }
    if (best < 0) break;
    if (bestVal <= 1e-12) {
      // 剩余候选与已选几乎完全重复：按原始分数补齐，避免截断或除零
      let fallback = best;
      for (let i = 0; i < n; i++) {
        if (!used[i] && candidates[i].score > candidates[fallback].score) fallback = i;
      }
      used[fallback] = 1;
      selected.push(candidates[fallback]);
      continue;
    }

    used[best] = 1;
    selected.push(candidates[best]);
    if (selected.length >= targetCount) break;

    const dBest = Math.sqrt(bestVal);
    const cBest = c[best];
    for (let i = 0; i < n; i++) {
      if (used[i]) continue;
      const ci = c[i];
      let dot = 0;
      for (let t = 0; t < cBest.length; t++) dot += cBest[t] * ci[t];
      const kernel = s[best] * s[i] * sparseCosine(vecs[best], vecs[i]);
      const e = (kernel - dot) / dBest;
      ci.push(e);
      d2[i] = Math.max(0, d2[i] - e * e);
    }
  }
  return selected;
}

function rankAndDiversifyCandidates<T extends RankableCandidate>(
  scored: T[],
  limit: number,
  hasSessionIdFilter: boolean
): T[] {
  if (scored.length === 0) return [];
  scored.sort((a, b) => b.score - a.score);
  const interleaved = interleaveBySession(scored, limit, hasSessionIdFilter);
  return diversifyWithCholeskyDpp(interleaved, limit);
}

function buildFtsMatchParts(terms: readonly string[], termKinds: readonly TermKind[]): string[] {
  const parts: string[] = [];
  for (let i = 0; i < terms.length; i++) {
    const t = terms[i];
    const kind = termKinds[i];
    if (kind === 'cjk2') {
      parts.push(`"${t.replace(/"/g, '')}"`);
    } else if (kind === 'ascii') {
      const safe = t.replace(/"/g, '');
      parts.push(safe.length >= 3 ? `"${safe}"*` : `"${safe}"`);
    }
  }
  return parts;
}

function targetToSessionFtsTarget(target: TargetFile): SessionFtsTarget {
  return {
    sessionId: target.sessionId,
    spaceId: target.spaceId ?? (target.projectId ? `proj:${target.projectId}` : 'global'),
    filePath: target.filePath,
    mtimeMs: target.mtimeMs,
    ctimeMs: target.ctimeMs,
    size: target.size,
    ...(target.ino !== undefined ? { ino: target.ino } : {}),
  };
}

interface SessionFtsPreparation {
  queryable: TargetFile[];
  pending: number;
  stale: boolean;
}

async function prepareSessionFtsTargets(
  db: MemoryV2Store['db'],
  targets: readonly TargetFile[],
  waitMs: number
): Promise<SessionFtsPreparation> {
  const ftsTargets = targets.map(targetToSessionFtsTarget);
  const existingRows = db.prepare('SELECT * FROM session_fts_files').all() as SessionFtsFileRow[];
  const rowById = new Map(existingRows.map((r) => [r.session_id, r] as const));
  const dbPath = (db as { name?: string }).name ?? '';
  const canUseWorker =
    Boolean(dbPath) && dbPath !== ':memory:' && !dbPath.startsWith('file::memory:');

  const queryable: TargetFile[] = [];
  const pendingTargets: SessionFtsTarget[] = [];
  const pendingSource = new Map<string, TargetFile>();
  let smallDeltaBudget = SMALL_SYNC_TOTAL_BYTES;

  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    const ftsTarget = ftsTargets[i];
    const row = rowById.get(target.sessionId) ?? null;
    const plan: SessionFtsSyncPlan = planSessionFtsSync(ftsTarget, row);
    if (plan.mode === 'noop') {
      queryable.push(target);
      continue;
    }
    if (
      plan.mode === 'append' &&
      plan.deltaBytes <= SMALL_SYNC_DELTA_BYTES &&
      plan.deltaBytes <= smallDeltaBudget
    ) {
      try {
        applySessionFtsAppendSync(db, ftsTarget, plan);
        smallDeltaBudget -= plan.deltaBytes;
        queryable.push(target);
        continue;
      } catch {
        // fall through to background rebuild
      }
    }
    pendingTargets.push(ftsTarget);
    pendingSource.set(target.sessionId, target);
  }

  if (pendingTargets.length > 0) {
    clearSessionFtsRevoked(db, {
      sessionIds: pendingTargets.map((target) => target.sessionId),
      spaceIds: [...new Set(pendingTargets.map((target) => target.spaceId))],
    });
    if (canUseWorker) {
      enqueueSessionSearchIndexTargets(dbPath, pendingTargets);
      if (waitMs > 0) await waitForSessionSearchIndexIdle(waitMs);
      const refreshed = db.prepare('SELECT * FROM session_fts_files').all() as SessionFtsFileRow[];
      const refreshedById = new Map(refreshed.map((r) => [r.session_id, r] as const));
      for (const [sessionId, target] of pendingSource) {
        const row = refreshedById.get(sessionId);
        const ftsTarget = targetToSessionFtsTarget(target);
        if (
          row?.prefix_hash &&
          row.space_id === ftsTarget.spaceId &&
          row.file_path === target.filePath &&
          row.mtime_ms === target.mtimeMs &&
          row.size === target.size &&
          row.indexed_offset === row.indexed_size
        ) {
          queryable.push(target);
        }
      }
    } else {
      for (const ftsTarget of pendingTargets) {
        try {
          const plan = planSessionFtsSync(ftsTarget, rowById.get(ftsTarget.sessionId) ?? null);
          if (plan.mode === 'append') applySessionFtsAppendSync(db, ftsTarget, plan);
          else if (plan.mode === 'rebuild') applySessionFtsRebuildSync(db, ftsTarget);
          const target = pendingSource.get(ftsTarget.sessionId);
          if (target) queryable.push(target);
        } catch {
          // 单文件读失败不阻断其它会话索引
        }
      }
      try {
        cleanupMissingSessionFtsFiles(db);
      } catch {}
    }
  }

  if (queryable.length > 1) {
    const order = new Map(targets.map((t, i) => [t.sessionId, i] as const));
    queryable.sort((a, b) => (order.get(a.sessionId) ?? 0) - (order.get(b.sessionId) ?? 0));
  }
  const pending = targets.length - queryable.length;
  return { queryable, pending, stale: pending > 0 };
}

async function searchSessionTranscriptsViaFts(opts: {
  db: MemoryV2Store['db'];
  targets: readonly TargetFile[];
  terms: readonly string[];
  termKinds: readonly TermKind[];
  afterMs: number | undefined;
  beforeMs: number | undefined;
  limit: number;
  hasSessionIdFilter: boolean;
}): Promise<SessionSearchResult | null> {
  const parts = buildFtsMatchParts(opts.terms, opts.termKinds);
  if (parts.length === 0 || opts.targets.length === 0) return null;

  const targetById = new Map(opts.targets.map((t) => [t.sessionId, t]));
  const ids = [...targetById.keys()];
  const placeholders = ids.map(() => '?').join(',');
  const stmt = opts.db.prepare(
    `SELECT t.session_id, t.entry_id, t.seq, t.role, t.ts, t.text,
            bm25(session_turns_fts) AS rank
     FROM session_turns_fts
     JOIN session_turns t ON t.id = session_turns_fts.rowid
     WHERE session_turns_fts MATCH ? AND t.session_id IN (${placeholders})
     ORDER BY rank
     LIMIT ?`
  );

  type FtsRow = {
    session_id: string;
    entry_id: string;
    seq: number;
    role: 'user' | 'assistant';
    ts: string;
    text: string;
    rank: number | null;
  };

  // 先跑 AND 交集（极快且高精度）；仅当结果不足 limit 且多词时回退 OR 补齐部分匹配
  const rows = stmt.all(parts.join(' AND '), ...ids, FTS_MAX_CANDIDATES) as FtsRow[];
  if (parts.length > 1 && rows.length < opts.limit) {
    const seen = new Set(rows.map((r) => `${r.session_id}:${r.seq}`));
    const orRows = stmt.all(parts.join(' OR '), ...ids, FTS_MAX_CANDIDATES) as FtsRow[];
    for (const r of orRows) {
      const k = `${r.session_id}:${r.seq}`;
      if (!seen.has(k)) {
        seen.add(k);
        rows.push(r);
      }
    }
  }

  const scored: {
    target: TargetFile;
    role: 'user' | 'assistant' | 'summary';
    text: string;
    lowerText: string;
    entryId?: string;
    seq?: number;
    timestamp?: string;
    score: number;
  }[] = [];
  const matchedSessions = new Set<string>();

  for (const r of rows) {
    const target = targetById.get(r.session_id);
    if (!target) continue;
    const tsMs = r.ts ? Date.parse(r.ts) : Number.NaN;
    const entryTsMs = Number.isFinite(tsMs) ? tsMs : null;
    if (!matchesTimeWindow(entryTsMs, target.mtimeMs, opts.afterMs, opts.beforeMs)) continue;
    const lowerText = r.text.toLowerCase();
    const gate = passesRelevanceGate(opts.terms, lowerText);
    if (!gate.pass) continue;
    matchedSessions.add(target.sessionId);
    const bm25Pos = Math.max(0, -(r.rank ?? 0));
    const score =
      (1 + Math.log1p(bm25Pos)) * (0.4 + gate.coverage * 1.2) * (r.role === 'user' ? 1.08 : 1.0);
    scored.push({
      target,
      role: r.role,
      text: r.text,
      lowerText,
      ...(r.entry_id ? { entryId: r.entry_id } : {}),
      seq: r.seq,
      ...(r.ts ? { timestamp: r.ts } : {}),
      score,
    });
  }

  // 对原文未命中的会话补充 rolloutSummary 高信息气味匹配
  for (const target of opts.targets) {
    if (matchedSessions.has(target.sessionId)) continue;
    const summary = target.rolloutSummary?.trim();
    if (!summary) continue;
    const tsMs = target.updatedAt ? Date.parse(target.updatedAt) : target.mtimeMs;
    const refTsMs = Number.isFinite(tsMs) ? tsMs : target.mtimeMs;
    if (!matchesTimeWindow(refTsMs, target.mtimeMs, opts.afterMs, opts.beforeMs)) continue;
    const lower = summary.toLowerCase();
    const gate = passesRelevanceGate(opts.terms, lower);
    if (!gate.pass) continue;
    scored.push({
      target,
      role: 'summary',
      text: summary,
      lowerText: lower,
      timestamp: target.updatedAt ?? new Date(target.mtimeMs).toISOString(),
      score: (0.4 + gate.coverage * 1.2) * 0.8,
    });
  }

  const selected = rankAndDiversifyCandidates(scored, opts.limit, opts.hasSessionIdFilter);
  return {
    hits: selected.map((item) => ({
      sessionId: item.target.sessionId,
      projectId: item.target.projectId,
      role: item.role,
      snippet: makeSnippet(item.text, item.lowerText, opts.terms),
      ...(item.entryId ? { entryId: item.entryId } : {}),
      ...(item.seq !== undefined ? { seq: item.seq } : {}),
      ...(item.timestamp ? { timestamp: item.timestamp } : {}),
    })),
    truncated: false,
  };
}

/**
 * L2 会话目录列表（对齐 ls 心智模型）：列出当前可见空间中磁盘仍存在的会话，
 * 附带 Stage 1 产出的 `rolloutSummary` 作为高信息气味入口，支持 after/before 时间过滤。
 */
export function listSessionTranscripts(
  opts: ListSessionTranscriptsOptions
): ListSessionTranscriptsResult {
  const afterMs = parseTimeBound(opts.after, 'after');
  const beforeMs = parseTimeBound(opts.before, 'before');
  if (afterMs !== undefined && beforeMs !== undefined && afterMs > beforeMs) {
    return { sessions: [], total: 0 };
  }
  const limit = Math.max(
    1,
    Math.min(MAX_SESSION_LIST_LIMIT, opts.limit ?? DEFAULT_SESSION_LIST_LIMIT)
  );
  const root = path.resolve(opts.sessionsDir);
  const targets = resolveAllowedTargets(root, opts.allowedFiles, afterMs);

  const filtered: SessionListEntry[] = [];
  for (const t of targets) {
    const parsedUpdated = t.updatedAt ? Date.parse(t.updatedAt) : Number.NaN;
    const refMs = Number.isFinite(parsedUpdated) ? parsedUpdated : t.mtimeMs;
    if (afterMs !== undefined && refMs < afterMs) continue;
    if (beforeMs !== undefined && refMs > beforeMs) continue;
    const summary = t.rolloutSummary?.trim();
    filtered.push({
      sessionId: t.sessionId,
      projectId: t.projectId,
      ...(t.spaceId ? { spaceId: t.spaceId } : {}),
      updatedAt: t.updatedAt ?? new Date(t.mtimeMs).toISOString(),
      ...(summary ? { rolloutSummary: summary } : {}),
    });
  }
  filtered.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return {
    sessions: filtered.slice(0, limit),
    total: filtered.length,
  };
}

async function loadEntriesForRead(target: TargetFile): Promise<CachedMessageEntry[]> {
  if (target.size <= MAX_CACHE_SINGLE_FILE_CHARS) {
    let cached = getCachedFile(target.filePath, target.mtimeMs, target.ctimeMs, target.size);
    if (!cached) {
      const raw = fs.readFileSync(target.filePath, 'utf8');
      cached = parseTranscriptFileForCache(raw, target.mtimeMs, target.ctimeMs, target.size);
      putCachedFile(target.filePath, cached);
    }
    return cached.entries;
  }
  const entries: CachedMessageEntry[] = [];
  const stream = fs.createReadStream(target.filePath, { encoding: 'utf8' });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const entry = extractEntryFromJsonlLine(line);
      if (entry) entries.push(entry);
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return entries;
}

interface ParsedEntryWithTools {
  role: 'user' | 'assistant' | 'toolResult';
  text: string;
  entryId?: string;
  timestamp?: string;
  toolCalls?: SessionReadToolCallItem[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}

interface LargeTranscriptMeta {
  mtimeMs: number;
  size: number;
  totalTurns: number;
  totalTurnsWithTools: number;
}

const MAX_LARGE_TRANSCRIPT_META = 64;
const largeTranscriptMetaCache = new Map<string, LargeTranscriptMeta>();

function readBytesAt(fd: number, position: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const n = fs.readSync(fd, buf, read, length - read, position + read);
    if (n <= 0) break;
    read += n;
  }
  return read === length ? buf : buf.subarray(0, read);
}

/** 仅判断一行是否产出条目，不执行脱敏/构造对象；用于大文件精确计数 totalTurns */
function lineProducesTranscriptEntry(line: string, includeTools: boolean): boolean {
  if (line.length < 10) return false;
  if (includeTools) {
    if (
      !line.includes('"user"') &&
      !line.includes('"assistant"') &&
      !line.includes('"toolResult"')
    ) {
      return false;
    }
  } else if (!line.includes('"user"') && !line.includes('"assistant"')) {
    return false;
  }
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (includeTools && typeof obj.type === 'string' && obj.type !== 'message') return false;
  const msg =
    obj.type === 'message' && obj.message && typeof obj.message === 'object'
      ? (obj.message as Record<string, unknown>)
      : obj;
  const role = msg.role;
  if (role === 'toolResult') return includeTools;
  if (role !== 'user' && role !== 'assistant') return false;
  const rawText = includeTools
    ? extractContentText(msg.content, obj.text)
    : extractIndexedContentText(msg.content, obj.text);
  const hasText =
    rawText.trim().length > 0 &&
    (!rawText.includes('<long_term_memory>') || sanitizeTranscriptText(rawText).length > 0);
  if (hasText) return true;
  if (!includeTools || role !== 'assistant') return false;
  if (!Array.isArray(msg.content)) return false;
  for (const part of msg.content) {
    if (!part || typeof part !== 'object') continue;
    const rec = part as Record<string, unknown>;
    if (rec.type !== 'toolCall' && rec.type !== 'tool_use') continue;
    const id =
      typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim()
        : typeof rec.toolCallId === 'string' && rec.toolCallId.trim()
          ? rec.toolCallId.trim()
          : '';
    if (id) return true;
  }
  return false;
}

function countTranscriptEntries(filePath: string, includeTools: boolean): number {
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunkSize = 1024 * 1024;
    const buf = Buffer.allocUnsafe(chunkSize);
    let carry = Buffer.alloc(0);
    let count = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, chunkSize, null);
      if (n <= 0) break;
      let data: Buffer = Buffer.from(buf.subarray(0, n));
      if (carry.length > 0) data = Buffer.concat([carry, data]);
      let start = 0;
      while (true) {
        const nl = data.indexOf(0x0a, start);
        if (nl < 0) break;
        let lineBuf = data.subarray(start, nl);
        if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
          lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
        }
        if (lineBuf.length > 0) {
          if (lineProducesTranscriptEntry(lineBuf.toString('utf8'), includeTools)) count += 1;
        }
        start = nl + 1;
      }
      carry = start < data.length ? Buffer.from(data.subarray(start)) : Buffer.alloc(0);
    }
    if (carry.length > 0 && lineProducesTranscriptEntry(carry.toString('utf8'), includeTools)) {
      count += 1;
    }
    return count;
  } finally {
    fs.closeSync(fd);
  }
}

function getLargeTranscriptTotalTurns(
  filePath: string,
  mtimeMs: number,
  size: number,
  includeTools: boolean
): number {
  const key = path.resolve(filePath);
  const cached = largeTranscriptMetaCache.get(key);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    const existing = includeTools ? cached.totalTurnsWithTools : cached.totalTurns;
    if (existing >= 0) return existing;
  }
  const count = countTranscriptEntries(key, includeTools);
  const entry: LargeTranscriptMeta =
    cached && cached.mtimeMs === mtimeMs && cached.size === size
      ? cached
      : { mtimeMs, size, totalTurns: -1, totalTurnsWithTools: -1 };
  if (includeTools) entry.totalTurnsWithTools = count;
  else entry.totalTurns = count;
  if (
    !largeTranscriptMetaCache.has(key) &&
    largeTranscriptMetaCache.size >= MAX_LARGE_TRANSCRIPT_META
  ) {
    const oldest = largeTranscriptMetaCache.keys().next().value;
    if (oldest !== undefined) largeTranscriptMetaCache.delete(oldest);
  }
  largeTranscriptMetaCache.set(key, entry);
  return count;
}

/** 从文件尾部倒序读取最近 limit 个条目，不解析整文件 */
function readTailEntries<T>(
  filePath: string,
  limit: number,
  parseLine: (line: string) => T | null
): T[] {
  if (limit <= 0) return [];
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return [];
    const chunkSize = 256 * 1024;
    let pos = size;
    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    const reversed: T[] = [];
    const pushLine = (lineBuf: Buffer): boolean => {
      let trimmed = lineBuf;
      if (trimmed.length > 0 && trimmed[trimmed.length - 1] === 0x0d) {
        trimmed = trimmed.subarray(0, trimmed.length - 1);
      }
      if (trimmed.length === 0) return false;
      const entry = parseLine(trimmed.toString('utf8'));
      if (!entry) return false;
      reversed.push(entry);
      return reversed.length >= limit;
    };
    while (pos > 0 && reversed.length < limit) {
      const readSize = Math.min(chunkSize, pos);
      pos -= readSize;
      const chunk = readBytesAt(fd, pos, readSize);
      const data = pending.length > 0 ? Buffer.concat([chunk, pending]) : chunk;
      const newlineIndices: number[] = [];
      let idx = data.indexOf(0x0a);
      while (idx >= 0) {
        newlineIndices.push(idx);
        idx = data.indexOf(0x0a, idx + 1);
      }
      if (newlineIndices.length === 0) {
        pending = data;
        continue;
      }
      const firstNl = newlineIndices[0];
      // 从最后一段开始倒序处理；首段在 pos>0 时可能是半行，留到下一块拼接
      let segEnd = data.length;
      for (let i = newlineIndices.length - 1; i >= 0; i--) {
        const nl = newlineIndices[i];
        if (nl + 1 < segEnd && pushLine(data.subarray(nl + 1, segEnd))) {
          return reversed.reverse();
        }
        segEnd = nl;
      }
      // 第一段（到第一个换行）在 pos===0 时是完整行，否则留作 pending
      if (pos === 0) {
        if (pushLine(data.subarray(0, firstNl))) return reversed.reverse();
      } else {
        pending = Buffer.from(data.subarray(0, firstNl));
      }
    }
    if (pos === 0 && pending.length > 0 && reversed.length < limit) {
      // 文件没有换行或最后残留行
      pushLine(pending);
    }
    return reversed.reverse();
  } finally {
    fs.closeSync(fd);
  }
}

function extractEntryWithToolsFromJsonlLine(line: string): ParsedEntryWithTools | null {
  if (line.length < 10) return null;
  if (!line.includes('"user"') && !line.includes('"assistant"') && !line.includes('"toolResult"')) {
    return null;
  }

  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  // 跳过 context_edit / compaction / session 等元条目，确保恢复清理/压缩前的原始记录
  if (typeof obj.type === 'string' && obj.type !== 'message') return null;

  const msg =
    obj.type === 'message' && obj.message && typeof obj.message === 'object'
      ? (obj.message as Record<string, unknown>)
      : obj;
  const role = msg.role;
  const entryId = typeof obj.id === 'string' ? obj.id : undefined;
  const timestamp =
    typeof obj.timestamp === 'string'
      ? obj.timestamp
      : typeof msg.timestamp === 'string'
        ? msg.timestamp
        : undefined;

  if (role === 'user') {
    const text = sanitizeTranscriptText(extractContentText(msg.content, obj.text));
    if (!text) return null;
    return { role: 'user', text, entryId, timestamp };
  }

  if (role === 'assistant') {
    const text = sanitizeTranscriptText(extractContentText(msg.content, obj.text));
    const toolCalls = extractToolCallsFromContent(msg.content);
    if (!text && toolCalls.length === 0) return null;
    return {
      role: 'assistant',
      text,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      entryId,
      timestamp,
    };
  }

  if (role === 'toolResult') {
    const toolCallId =
      typeof msg.toolCallId === 'string' && msg.toolCallId.trim()
        ? msg.toolCallId.trim()
        : undefined;
    const toolName =
      typeof msg.toolName === 'string' && msg.toolName.trim() ? msg.toolName.trim() : undefined;
    const isError = msg.isError === true ? true : undefined;
    const text = sanitizeTranscriptText(extractContentText(msg.content, obj.text));
    return {
      role: 'toolResult',
      text,
      ...(toolCallId ? { toolCallId } : {}),
      ...(toolName ? { toolName } : {}),
      ...(isError ? { isError } : {}),
      entryId,
      timestamp,
    };
  }

  return null;
}

async function loadEntriesWithToolsForRead(filePath: string): Promise<ParsedEntryWithTools[]> {
  const entries: ParsedEntryWithTools[] = [];
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const entry = extractEntryWithToolsFromJsonlLine(line);
      if (entry) entries.push(entry);
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return entries;
}

interface RawToolCallMatch {
  toolCallId: string;
  toolName?: string;
  arguments?: string;
  hasResult: boolean;
  isError?: boolean;
  output: string;
  callEntryId?: string;
  resultEntryId?: string;
  callTimestamp?: string;
  resultTimestamp?: string;
}

async function scanFileForToolCall(
  filePath: string,
  targetToolCallId: string
): Promise<RawToolCallMatch | null> {
  const needle = JSON.stringify(targetToolCallId).slice(1, -1);
  const hasNonAscii = NON_ASCII_RE.test(targetToolCallId);
  let foundCall = false;
  let foundResult = false;
  let toolName: string | undefined;
  let argsStr: string | undefined;
  let output = '';
  let isError: boolean | undefined;
  let callEntryId: string | undefined;
  let resultEntryId: string | undefined;
  let callTimestamp: string | undefined;
  let resultTimestamp: string | undefined;

  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (line.length < 10) continue;
      if (!line.includes(needle) && !(hasNonAscii && line.includes('\\u'))) continue;

      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      // 跳过 context_edit 等覆盖条目，始终读取 .jsonl 中的原始调用与输出
      if (typeof obj.type === 'string' && obj.type !== 'message') continue;

      const msg =
        obj.type === 'message' && obj.message && typeof obj.message === 'object'
          ? (obj.message as Record<string, unknown>)
          : obj;
      const entryId = typeof obj.id === 'string' ? obj.id : undefined;
      const timestamp =
        typeof obj.timestamp === 'string'
          ? obj.timestamp
          : typeof msg.timestamp === 'string'
            ? msg.timestamp
            : undefined;

      if (!foundCall && msg.role === 'assistant' && Array.isArray(msg.content)) {
        const calls = extractToolCallsFromContent(msg.content);
        const match = calls.find((c) => c.toolCallId === targetToolCallId);
        if (match) {
          foundCall = true;
          toolName = match.toolName;
          argsStr = match.arguments;
          callEntryId = entryId;
          callTimestamp = timestamp;
        }
      } else if (
        !foundResult &&
        msg.role === 'toolResult' &&
        typeof msg.toolCallId === 'string' &&
        msg.toolCallId.trim() === targetToolCallId
      ) {
        foundResult = true;
        if (!toolName && typeof msg.toolName === 'string' && msg.toolName.trim()) {
          toolName = msg.toolName.trim();
        }
        if (msg.isError === true) isError = true;
        output = sanitizeTranscriptText(extractContentText(msg.content, obj.text));
        resultEntryId = entryId;
        resultTimestamp = timestamp;
      }

      if (foundCall && foundResult) break;
    }
  } finally {
    lines.close();
    stream.destroy();
  }

  if (!foundCall && !foundResult) return null;
  return {
    toolCallId: targetToolCallId,
    ...(toolName ? { toolName } : {}),
    ...(argsStr !== undefined ? { arguments: argsStr } : {}),
    hasResult: foundResult,
    ...(isError ? { isError } : {}),
    output,
    ...(callEntryId ? { callEntryId } : {}),
    ...(resultEntryId ? { resultEntryId } : {}),
    ...(callTimestamp ? { callTimestamp } : {}),
    ...(resultTimestamp ? { resultTimestamp } : {}),
  };
}

function formatToolCallDetail(
  raw: RawToolCallMatch,
  offset: number,
  maxOutputChars: number,
  maxArgsChars: number
): SessionReadToolCallDetail {
  const sliced = sliceBoundedText(raw.output, offset, maxOutputChars);
  let clippedArgs: { text: string; truncated: boolean } | undefined;
  if (raw.arguments !== undefined) {
    clippedArgs = clipTurnText(raw.arguments, maxArgsChars);
  }
  return {
    toolCallId: raw.toolCallId,
    ...(raw.toolName ? { toolName: raw.toolName } : {}),
    ...(clippedArgs !== undefined ? { arguments: clippedArgs.text } : {}),
    ...(clippedArgs?.truncated ? { argumentsTruncated: true } : {}),
    hasResult: raw.hasResult,
    ...(raw.isError ? { isError: true } : {}),
    output: sliced.text,
    totalOutputChars: raw.output.length,
    offset: sliced.offset,
    nextOffset: sliced.nextOffset,
    truncated: sliced.truncated,
    ...(raw.callEntryId ? { callEntryId: raw.callEntryId } : {}),
    ...(raw.resultEntryId ? { resultEntryId: raw.resultEntryId } : {}),
    ...(raw.callTimestamp ? { callTimestamp: raw.callTimestamp } : {}),
    ...(raw.resultTimestamp ? { resultTimestamp: raw.resultTimestamp } : {}),
  };
}

async function readSessionToolCallById(
  opts: ReadSessionTranscriptOptions,
  targetToolCallId: string
): Promise<SessionReadToolCallResult> {
  const root = path.resolve(opts.sessionsDir);
  const requestedSessionId = opts.sessionId?.trim() ?? '';
  const offset =
    typeof opts.offset === 'number' && Number.isFinite(opts.offset)
      ? Math.max(0, Math.floor(opts.offset))
      : 0;
  const maxOutputChars = Math.max(
    1,
    Math.min(
      MAX_TOOL_OUTPUT_CHARS,
      Math.floor(opts.maxTotalChars ?? DEFAULT_SESSION_READ_TOTAL_CHARS)
    )
  );
  const maxArgsChars = Math.max(
    1,
    Math.min(
      MAX_TOOL_CALL_ARGS_CHARS,
      Math.floor(opts.maxTurnChars ?? DEFAULT_TOOL_CALL_ARGS_MAX_CHARS)
    )
  );

  if (requestedSessionId) {
    const matched = opts.allowedFiles.find((f) => f.sessionId === requestedSessionId);
    if (!matched) {
      return { found: false, sessionId: requestedSessionId, reason: 'session_deleted' };
    }
    const resolved = path.resolve(matched.filePath);
    if (!resolved.startsWith(`${root}${path.sep}`)) {
      return { found: false, sessionId: requestedSessionId, reason: 'session_deleted' };
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(resolved);
    } catch {
      return { found: false, sessionId: requestedSessionId, reason: 'session_deleted' };
    }
    if (!st.isFile() || st.size === 0) {
      return { found: false, sessionId: requestedSessionId, reason: 'empty_session' };
    }
    let rawMatch: RawToolCallMatch | null;
    try {
      rawMatch = await scanFileForToolCall(resolved, targetToolCallId);
    } catch {
      return { found: false, sessionId: requestedSessionId, reason: 'session_deleted' };
    }
    if (!rawMatch) {
      return { found: false, sessionId: requestedSessionId, reason: 'tool_call_not_found' };
    }
    return {
      found: true,
      sessionId: matched.sessionId,
      projectId: matched.projectId,
      toolCall: formatToolCallDetail(rawMatch, offset, maxOutputChars, maxArgsChars),
    };
  }

  // 未指定 sessionId 时仅在 allowedFiles（且位于 sessionsDir 内）里按 mtime 新→旧检索，严格守住空间与隐身隔离
  const targets = resolveAllowedTargets(root, opts.allowedFiles, undefined);
  const own = targets.findIndex((target) => target.sessionId === opts.preferSessionId);
  if (own > 0) targets.unshift(...targets.splice(own, 1));
  const budget = { ...DEFAULT_BUDGET, ...opts.budget };
  const startedAt = Date.now();
  let bytesRead = 0;
  for (const target of targets) {
    if (bytesRead > 0 && (bytesRead >= budget.maxBytes || Date.now() - startedAt >= budget.maxMs)) {
      return { found: false, sessionId: '', reason: 'tool_call_not_found', truncated: true };
    }
    bytesRead += target.size;
    try {
      const rawMatch = await scanFileForToolCall(target.filePath, targetToolCallId);
      if (rawMatch) {
        return {
          found: true,
          sessionId: target.sessionId,
          projectId: target.projectId,
          toolCall: formatToolCallDetail(rawMatch, offset, maxOutputChars, maxArgsChars),
        };
      }
    } catch {
      // 单文件读取失败跳过，不泄露路径信息
    }
  }
  return { found: false, sessionId: '', reason: 'tool_call_not_found' };
}

/**
 * L2 原始会话窗口展开（对齐 open/read 心智模型）：
 * - 严格按 allowedFiles + sessionsDir 校验空间权限与路径边界；
 * - 若会话已被用户删除或不在白名单，返回 `{ found: false, reason: 'session_deleted' }` 优雅降级；
 * - 支持按 `toolCallId` 直接从 `.jsonl` 恢复清理/压缩前的原始工具调用与输出（带脱敏与偏移分页）；
 * - 支持 `includeTools: true` 在分页窗口中附带工具调用摘要与工具结果；
 * - 自动剥离 `<long_term_memory>` 注入块并对单条/总返回字符做有界截断。
 */
export function readSessionTranscriptWindow(
  opts: ReadSessionTranscriptOptions & { toolCallId: string }
): Promise<SessionReadToolCallResult>;
export function readSessionTranscriptWindow(
  opts: ReadSessionTranscriptOptions & { includeTools: true; toolCallId?: undefined }
): Promise<SessionReadWindowWithToolsResult>;
export function readSessionTranscriptWindow(
  opts: ReadSessionTranscriptOptions & { toolCallId?: undefined; includeTools?: false }
): Promise<SessionReadResult>;
export function readSessionTranscriptWindow(
  opts: ReadSessionTranscriptOptions
): Promise<SessionTranscriptReadResult>;
export async function readSessionTranscriptWindow(
  opts: ReadSessionTranscriptOptions
): Promise<SessionTranscriptReadResult> {
  const targetToolCallId = opts.toolCallId?.trim();
  if (targetToolCallId) {
    return readSessionToolCallById(opts, targetToolCallId);
  }

  const sessionId = opts.sessionId?.trim() ?? '';
  if (!sessionId) {
    return { found: false, sessionId: '', reason: 'session_deleted' };
  }
  const root = path.resolve(opts.sessionsDir);
  const matched = opts.allowedFiles.find((f) => f.sessionId === sessionId);
  if (!matched) {
    return { found: false, sessionId, reason: 'session_deleted' };
  }
  const resolved = path.resolve(matched.filePath);
  if (!resolved.startsWith(`${root}${path.sep}`)) {
    return { found: false, sessionId, reason: 'session_deleted' };
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch {
    return { found: false, sessionId, reason: 'session_deleted' };
  }
  if (!st.isFile() || st.size === 0) {
    return { found: false, sessionId, reason: 'empty_session' };
  }

  const maxTurnChars = opts.maxTurnChars ?? DEFAULT_SESSION_READ_TURN_CHARS;
  const maxTotalChars = opts.maxTotalChars ?? DEFAULT_SESSION_READ_TOTAL_CHARS;

  if (opts.includeTools) {
    let entries: ParsedEntryWithTools[];
    let entriesBaseSeq = 0;
    let totalTurns: number;
    const targetEntryId = opts.entryId?.trim();
    const fromSeqValue =
      typeof opts.fromSeq === 'number' && Number.isFinite(opts.fromSeq)
        ? Math.floor(opts.fromSeq)
        : undefined;
    const canTailRead =
      st.size > MAX_CACHE_SINGLE_FILE_CHARS && !targetEntryId && fromSeqValue === undefined;
    if (canTailRead) {
      const limit = Math.max(
        1,
        Math.min(MAX_SESSION_READ_LIMIT, opts.limit ?? DEFAULT_SESSION_READ_LIMIT)
      );
      totalTurns = getLargeTranscriptTotalTurns(resolved, st.mtimeMs, st.size, true);
      if (totalTurns === 0) {
        return { found: false, sessionId, reason: 'empty_session' };
      }
      const tailStart = Math.max(0, totalTurns - limit);
      const tailCount = totalTurns - tailStart;
      entries = readTailEntries(resolved, tailCount, extractEntryWithToolsFromJsonlLine);
      entriesBaseSeq = tailStart;
      if (entries.length !== tailCount) {
        try {
          entries = await loadEntriesWithToolsForRead(resolved);
        } catch {
          return { found: false, sessionId, reason: 'session_deleted' };
        }
        totalTurns = entries.length;
        entriesBaseSeq = 0;
      }
    } else {
      try {
        entries = await loadEntriesWithToolsForRead(resolved);
      } catch {
        return { found: false, sessionId, reason: 'session_deleted' };
      }
      totalTurns = entries.length;
    }
    if (totalTurns === 0) {
      return { found: false, sessionId, reason: 'empty_session' };
    }

    let start = 0;
    let end = totalTurns - 1;
    if (targetEntryId) {
      const idx = entries.findIndex((e) => e.entryId === targetEntryId);
      if (idx < 0) {
        return { found: false, sessionId, reason: 'entry_not_found' };
      }
      const radius = Math.max(
        0,
        Math.min(MAX_SESSION_READ_WINDOW, opts.window ?? DEFAULT_SESSION_READ_WINDOW)
      );
      start = Math.max(0, idx - radius);
      end = Math.min(totalTurns - 1, idx + radius);
    } else {
      const limit = Math.max(
        1,
        Math.min(MAX_SESSION_READ_LIMIT, opts.limit ?? DEFAULT_SESSION_READ_LIMIT)
      );
      if (typeof opts.fromSeq === 'number' && Number.isFinite(opts.fromSeq)) {
        start = Math.max(0, Math.min(totalTurns - 1, Math.floor(opts.fromSeq)));
        end = Math.min(totalTurns - 1, start + limit - 1);
      } else {
        start = Math.max(0, totalTurns - limit);
        end = totalTurns - 1;
      }
    }

    const turns: SessionReadTurnWithTools[] = [];
    let remainingChars = maxTotalChars;
    let actualEnd = start - 1;

    for (let i = start; i <= end; i++) {
      if (remainingChars <= 0) break;
      const e = entries[i - entriesBaseSeq];
      if (!e) break;
      const textBudget = Math.min(maxTurnChars, remainingChars);
      const clipped = clipTurnText(e.text, textBudget);
      remainingChars -= clipped.text.length;

      let boundedToolCalls: SessionReadToolCallItem[] | undefined;
      if (e.toolCalls && e.toolCalls.length > 0) {
        boundedToolCalls = e.toolCalls.map((tc) => {
          if (tc.arguments === undefined) return tc;
          const argsBudget = Math.min(
            DEFAULT_TOOL_CALL_SUMMARY_ARGS_MAX_CHARS,
            maxTurnChars,
            Math.max(0, remainingChars)
          );
          if (argsBudget <= 0) {
            return {
              toolCallId: tc.toolCallId,
              toolName: tc.toolName,
              argumentsTruncated: true,
            };
          }
          const clippedArgs = clipTurnText(tc.arguments, argsBudget);
          remainingChars -= clippedArgs.text.length;
          return {
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            arguments: clippedArgs.text,
            ...(clippedArgs.truncated ? { argumentsTruncated: true } : {}),
          };
        });
      }

      turns.push({
        seq: i,
        role: e.role,
        text: clipped.text,
        ...(e.entryId ? { entryId: e.entryId } : {}),
        ...(e.timestamp ? { timestamp: e.timestamp } : {}),
        ...(clipped.truncated ? { truncated: true } : {}),
        ...(boundedToolCalls ? { toolCalls: boundedToolCalls } : {}),
        ...(e.toolCallId ? { toolCallId: e.toolCallId } : {}),
        ...(e.toolName ? { toolName: e.toolName } : {}),
        ...(e.isError ? { isError: true } : {}),
      });
      actualEnd = i;
    }

    return {
      found: true,
      sessionId,
      projectId: matched.projectId,
      totalTurns,
      fromSeq: start,
      toSeq: Math.max(start, actualEnd),
      hasMoreBefore: start > 0,
      hasMoreAfter: actualEnd < totalTurns - 1,
      turns,
    };
  }

  const targetEntryId = opts.entryId?.trim();
  const fromSeqValue =
    typeof opts.fromSeq === 'number' && Number.isFinite(opts.fromSeq)
      ? Math.floor(opts.fromSeq)
      : undefined;
  const canTailRead =
    st.size > MAX_CACHE_SINGLE_FILE_CHARS && !targetEntryId && fromSeqValue === undefined;
  let entries: CachedMessageEntry[];
  let entriesBaseSeq = 0;
  let totalTurns: number;
  if (canTailRead) {
    const limit = Math.max(
      1,
      Math.min(MAX_SESSION_READ_LIMIT, opts.limit ?? DEFAULT_SESSION_READ_LIMIT)
    );
    totalTurns = getLargeTranscriptTotalTurns(resolved, st.mtimeMs, st.size, false);
    if (totalTurns === 0) {
      return { found: false, sessionId, reason: 'empty_session' };
    }
    const tailStart = Math.max(0, totalTurns - limit);
    const tailCount = totalTurns - tailStart;
    entries = readTailEntries(resolved, tailCount, extractEntryFromJsonlLine);
    entriesBaseSeq = tailStart;
    if (entries.length !== tailCount) {
      try {
        entries = await loadEntriesForRead({
          sessionId: matched.sessionId,
          projectId: matched.projectId,
          filePath: resolved,
          mtimeMs: st.mtimeMs,
          ctimeMs: st.ctimeMs,
          size: st.size,
        });
      } catch {
        return { found: false, sessionId, reason: 'session_deleted' };
      }
      totalTurns = entries.length;
      entriesBaseSeq = 0;
    }
  } else {
    try {
      entries = await loadEntriesForRead({
        sessionId: matched.sessionId,
        projectId: matched.projectId,
        filePath: resolved,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        size: st.size,
      });
    } catch {
      return { found: false, sessionId, reason: 'session_deleted' };
    }
    totalTurns = entries.length;
  }
  if (totalTurns === 0) {
    return { found: false, sessionId, reason: 'empty_session' };
  }

  let start = 0;
  let end = totalTurns - 1;

  if (targetEntryId) {
    const idx = entries.findIndex((e) => e.entryId === targetEntryId);
    if (idx < 0) {
      return { found: false, sessionId, reason: 'entry_not_found' };
    }
    const radius = Math.max(
      0,
      Math.min(MAX_SESSION_READ_WINDOW, opts.window ?? DEFAULT_SESSION_READ_WINDOW)
    );
    start = Math.max(0, idx - radius);
    end = Math.min(totalTurns - 1, idx + radius);
  } else {
    const limit = Math.max(
      1,
      Math.min(MAX_SESSION_READ_LIMIT, opts.limit ?? DEFAULT_SESSION_READ_LIMIT)
    );
    if (typeof opts.fromSeq === 'number' && Number.isFinite(opts.fromSeq)) {
      start = Math.max(0, Math.min(totalTurns - 1, Math.floor(opts.fromSeq)));
      end = Math.min(totalTurns - 1, start + limit - 1);
    } else {
      start = Math.max(0, totalTurns - limit);
      end = totalTurns - 1;
    }
  }

  const turns: SessionReadTurn[] = [];
  let remainingChars = maxTotalChars;
  let actualEnd = start - 1;

  for (let i = start; i <= end; i++) {
    if (remainingChars <= 0) break;
    const e = entries[i - entriesBaseSeq];
    if (!e) break;
    const budget = Math.min(maxTurnChars, remainingChars);
    const clipped = clipTurnText(e.text, budget);
    turns.push({
      seq: i,
      role: e.role,
      text: clipped.text,
      ...(e.entryId ? { entryId: e.entryId } : {}),
      ...(e.timestamp ? { timestamp: e.timestamp } : {}),
      ...(clipped.truncated ? { truncated: true } : {}),
    });
    remainingChars -= clipped.text.length;
    actualEnd = i;
  }

  return {
    found: true,
    sessionId,
    projectId: matched.projectId,
    totalTurns,
    fromSeq: start,
    toSeq: Math.max(start, actualEnd),
    hasMoreBefore: start > 0,
    hasMoreAfter: actualEnd < totalTurns - 1,
    turns,
  };
}
