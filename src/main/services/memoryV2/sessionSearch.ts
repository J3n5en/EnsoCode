import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { SessionSearchHit } from '@shared/memory/v2';
import { parseSearchQuery, passesRelevanceGate } from './fts';
import type { MemoryV2Store } from './store';

const SNIPPET_RADIUS = 160;

/** 单次检索的总预算：读满字节数或耗时任一即停，返回已找到的命中（新会话优先拿到预算） */
export interface SessionSearchBudget {
  maxBytes: number;
  maxMs: number;
}

const DEFAULT_BUDGET: SessionSearchBudget = { maxBytes: 64 * 1024 * 1024, maxMs: 3_000 };

export interface SessionSearchFile {
  sessionId: string;
  projectId: string | null;
  filePath: string;
}

export interface SessionSearchResult {
  hits: SessionSearchHit[];
  /** 预算耗尽提前停止：结果只覆盖较新的会话 */
  truncated: boolean;
}

const MAX_CACHE_FILES = 64;
const MAX_CACHE_TOTAL_CHARS = 4 * 1024 * 1024;
const MAX_CACHE_SINGLE_FILE_CHARS = 512 * 1024;
const MAX_DIR_CACHE_ENTRIES = 32;
const CACHE_IDLE_CLEAR_MS = 5 * 60 * 1000;

const LONG_TERM_MEMORY_RE = /<long_term_memory>[\s\S]*?<\/long_term_memory>/g;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const NON_ASCII_RE = /[^\x20-\x7e]/;

export interface SearchSessionTranscriptsOptions {
  sessionsDir: string;
  query: string;
  allowedFiles?: readonly SessionSearchFile[];
  limit?: number;
  /** Optional ISO date (YYYY-MM-DD) or ISO timestamp; prunes older files by mtimeMs and filters entries. */
  after?: string;
  /** Optional ISO date (YYYY-MM-DD, inclusive end-of-day) or ISO timestamp; filters out newer entries. */
  before?: string;
  budget?: Partial<SessionSearchBudget>;
}

interface CachedMessageEntry {
  role: 'user' | 'assistant';
  text: string;
  entryId?: string;
  timestamp?: string;
  timestampMs: number | null;
}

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
  filePath: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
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
  for (let i = 0; i < len; i++) {
    const c = term.charCodeAt(i);
    if (!isAsciiAlnum(c)) return 'other';
    if (!hasLetter && isAsciiLower(c)) hasLetter = true;
  }
  return hasLetter || len >= 4 ? 'ascii' : 'other';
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

function stripLongTermMemoryBlock(text: string): string {
  if (!text.includes('<long_term_memory>')) return text.trim();
  return text.replace(LONG_TERM_MEMORY_RE, '').trim();
}

function extractEntryFromJsonlLine(line: string): CachedMessageEntry | null {
  if (line.length < 10) return null;
  if (!line.includes('"user"') && !line.includes('"assistant"')) return null;

  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  const msg =
    obj.type === 'message' && obj.message && typeof obj.message === 'object'
      ? (obj.message as Record<string, unknown>)
      : obj;
  const role = msg.role;
  if (role !== 'user' && role !== 'assistant') return null;

  let rawText = '';
  if (typeof msg.content === 'string') {
    rawText = msg.content;
  } else if (Array.isArray(msg.content)) {
    const parts: string[] = [];
    for (let i = 0; i < msg.content.length; i++) {
      const p = msg.content[i];
      if (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string') {
        parts.push((p as { text: string }).text);
      }
    }
    rawText = parts.join('\n');
  } else if (typeof obj.text === 'string') {
    rawText = obj.text;
  }

  const text = stripLongTermMemoryBlock(rawText);
  if (!text) return null;

  const timestamp =
    typeof obj.timestamp === 'string'
      ? obj.timestamp
      : typeof msg.timestamp === 'string'
        ? msg.timestamp
        : undefined;
  let timestampMs: number | null = null;
  if (timestamp) {
    const parsedTs = Date.parse(timestamp);
    if (Number.isFinite(parsedTs)) timestampMs = parsedTs;
  }

  return {
    role,
    text,
    entryId: typeof obj.id === 'string' ? obj.id : undefined,
    timestamp,
    timestampMs,
  };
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
    indexEntryTokens(entryIdx, entry.text.toLowerCase(), tokenIndex, asciiWords);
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
  afterMs: number | undefined
): TargetFile[] {
  const targets: TargetFile[] = [];
  for (const f of allowedFiles) {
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
      filePath: resolved,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      size: st.size,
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
      `SELECT session_id, space_id, session_file FROM session_cursors
       WHERE space_id IN (${spaceIds.map(() => '?').join(',')})`
    )
    .all(...spaceIds) as { session_id: string; space_id: string; session_file: string }[];
  return rows.map((r) => ({
    sessionId: r.session_id,
    projectId: r.space_id.startsWith('proj:') ? r.space_id.slice('proj:'.length) : null,
    filePath: r.session_file,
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
  const budget = { ...DEFAULT_BUDGET, ...opts.budget };

  const targets: TargetFile[] = opts.allowedFiles
    ? resolveAllowedTargets(root, opts.allowedFiles, afterMs)
    : collectRecentJsonlTargets(root, afterMs);

  const terms = parsed.substantiveTerms;
  const termKinds: TermKind[] = new Array(terms.length);
  let hasOtherTerm = false;
  for (let i = 0; i < terms.length; i++) {
    const kind = classifyTerm(terms[i]);
    termKinds[i] = kind;
    if (kind === 'other') hasOtherTerm = true;
  }
  const minMatchedTerms = computeMinMatchedTerms(terms.length);
  const hasNonAsciiTerm = terms.some((t) => NON_ASCII_RE.test(t));
  const scored: { target: TargetFile; entry: CachedMessageEntry; score: number }[] = [];

  const startedAt = Date.now();
  let bytesRead = 0;
  const exhausted = () => bytesRead >= budget.maxBytes || Date.now() - startedAt >= budget.maxMs;
  let truncated = false;

  const scoreEntry = (target: TargetFile, entry: CachedMessageEntry): boolean => {
    if (!matchesTimeWindow(entry.timestampMs, target.mtimeMs, afterMs, beforeMs)) return false;
    const gate = passesRelevanceGate(terms, entry.text.toLowerCase());
    if (!gate.pass) return false;
    scored.push({
      target,
      entry,
      score: gate.coverage * 10 + gate.matchedCount + (entry.role === 'user' ? 0.5 : 0),
    });
    return true;
  };

  for (const target of targets) {
    if (exhausted()) {
      truncated = true;
      break;
    }

    // 超大单文件跳过 LRU 缓存，逐行流式预检再 JSON.parse，避免整文件常驻内存与 OOM
    if (target.size > MAX_CACHE_SINGLE_FILE_CHARS) {
      const stream = fs.createReadStream(target.filePath, { encoding: 'utf8' });
      const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
      let fileHits = 0;
      try {
        for await (const line of lines) {
          bytesRead += Buffer.byteLength(line) + 1;
          if (
            line.length >= 10 &&
            (line.includes('"user"') || line.includes('"assistant"')) &&
            lineMayMatchAnyTerm(line, terms, hasNonAsciiTerm)
          ) {
            const entry = extractEntryFromJsonlLine(line);
            if (entry && scoreEntry(target, entry)) {
              // 单个会话最多贡献 limit 条，够了就不再读它的剩余部分
              if (++fileHits >= limit) break;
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

    if (cached.entries.length === 0) continue;
    if (cached.allHaveTimestamps) {
      if (beforeMs !== undefined && cached.minTsMs !== null && cached.minTsMs > beforeMs) continue;
      if (afterMs !== undefined && cached.maxTsMs !== null && cached.maxTsMs < afterMs) continue;
    }

    if (hasOtherTerm) {
      for (let i = 0; i < cached.entries.length; i++) {
        scoreEntry(target, cached.entries[i]);
      }
      continue;
    }

    if (!findCandidateEntries(cached, terms, termKinds, minMatchedTerms, scratchCandidates)) {
      continue;
    }
    for (let i = 0; i < scratchCandidates.length; i++) {
      scoreEntry(target, cached.entries[scratchCandidates[i]]);
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return {
    hits: scored.slice(0, limit).map(({ target, entry }) => ({
      sessionId: target.sessionId,
      projectId: target.projectId,
      role: entry.role,
      snippet: makeSnippet(entry.text, entry.text.toLowerCase(), terms),
      entryId: entry.entryId,
      timestamp: entry.timestamp,
    })),
    truncated,
  };
}
