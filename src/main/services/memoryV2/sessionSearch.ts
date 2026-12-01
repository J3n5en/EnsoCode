import fs from 'node:fs';
import path from 'node:path';
import type { SessionSearchHit } from '@shared/memory/v2';
import { parseSearchQuery, passesRelevanceGate } from './fts';

const MAX_FILES_SCANNED = 60;
const MAX_FILE_BYTES = 1_500_000;
const SNIPPET_RADIUS = 160;

const MAX_CACHE_FILES = 64;
const MAX_CACHE_TOTAL_CHARS = 16 * 1024 * 1024;
const MAX_CACHE_SINGLE_FILE_CHARS = 512 * 1024;

const LONG_TERM_MEMORY_RE = /<long_term_memory>[\s\S]*?<\/long_term_memory>/g;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const NON_ASCII_RE = /[^\x20-\x7e]/;

// 2048-bit (256-byte) 2-hash per-file bigram bloom filter: skips non-matching cached files in O(terms) with 0 false negatives.
const BLOOM_WORDS = 64;
const BLOOM_MASK = BLOOM_WORDS * 32 - 1;

export interface SearchSessionTranscriptsOptions {
  sessionsDir: string;
  query: string;
  allowedFiles?: readonly { sessionId: string; projectId: string | null; filePath: string }[];
  limit?: number;
  /** Optional ISO date (YYYY-MM-DD) or ISO timestamp; prunes older files by mtimeMs and filters entries. */
  after?: string;
  /** Optional ISO date (YYYY-MM-DD, inclusive end-of-day) or ISO timestamp; filters out newer entries. */
  before?: string;
}

interface CachedMessageEntry {
  role: 'user' | 'assistant';
  text: string;
  lowerText: string;
  entryId?: string;
  timestamp?: string;
  timestampMs: number | null;
}

interface CachedTranscriptFile {
  mtimeMs: number;
  size: number;
  entries: CachedMessageEntry[];
  charCount: number;
  minTsMs: number | null;
  maxTsMs: number | null;
  allHaveTimestamps: boolean;
  bloom: Uint32Array;
}

interface TargetFile {
  sessionId: string;
  projectId: string | null;
  filePath: string;
  mtimeMs: number;
  size: number;
}

const transcriptCache = new Map<string, CachedTranscriptFile>();
let cacheTotalChars = 0;

/** 清空会话搜索内存 LRU 缓存（供测试或主动释放内存使用） */
export function clearSessionSearchCache(): void {
  transcriptCache.clear();
  cacheTotalChars = 0;
}

/** 返回当前会话搜索 LRU 缓存统计（供单测验证容量与驱逐边界） */
export function getSessionSearchCacheStats(): { files: number; totalChars: number } {
  return { files: transcriptCache.size, totalChars: cacheTotalChars };
}

function getCachedFile(
  filePath: string,
  mtimeMs: number,
  size: number
): CachedTranscriptFile | null {
  const cached = transcriptCache.get(filePath);
  if (!cached) return null;
  if (cached.mtimeMs !== mtimeMs || cached.size !== size) {
    transcriptCache.delete(filePath);
    cacheTotalChars = Math.max(0, cacheTotalChars - cached.charCount);
    return null;
  }
  // 刷新 LRU 位置（Map 尾部为最新使用）
  transcriptCache.delete(filePath);
  transcriptCache.set(filePath, cached);
  return cached;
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
    const oldestKey = transcriptCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = transcriptCache.get(oldestKey);
    transcriptCache.delete(oldestKey);
    if (oldest) {
      cacheTotalChars = Math.max(0, cacheTotalChars - oldest.charCount);
    }
  }
  transcriptCache.set(filePath, entry);
  cacheTotalChars += entry.charCount;
}

function addTextToBloom(bloom: Uint32Array, lowerText: string): void {
  for (let i = 0; i + 1 < lowerText.length; i++) {
    const c0 = lowerText.charCodeAt(i);
    const c1 = lowerText.charCodeAt(i + 1);
    const h1 = ((c0 * 31 + c1) ^ (c0 >>> 3)) & BLOOM_MASK;
    const h2 = ((c0 * 131 + c1 * 17) ^ (c1 >>> 2)) & BLOOM_MASK;
    bloom[h1 >>> 5] |= 1 << (h1 & 31);
    bloom[h2 >>> 5] |= 1 << (h2 & 31);
  }
}

function bloomMayContainTerm(bloom: Uint32Array, term: string): boolean {
  if (term.length < 2) return true;
  for (let i = 0; i + 1 < term.length; i++) {
    const c0 = term.charCodeAt(i);
    const c1 = term.charCodeAt(i + 1);
    const h1 = ((c0 * 31 + c1) ^ (c0 >>> 3)) & BLOOM_MASK;
    if ((bloom[h1 >>> 5] & (1 << (h1 & 31))) === 0) return false;
    const h2 = ((c0 * 131 + c1 * 17) ^ (c1 >>> 2)) & BLOOM_MASK;
    if ((bloom[h2 >>> 5] & (1 << (h2 & 31))) === 0) return false;
  }
  return true;
}

function bloomMayMatchFile(bloom: Uint32Array, terms: readonly string[]): boolean {
  // Aligns with passesRelevanceGate: queries with >= 4 terms require >= 2 matching terms.
  const minNeeded = terms.length >= 4 ? 2 : 1;
  let matched = 0;
  for (let i = 0; i < terms.length; i++) {
    if (bloomMayContainTerm(bloom, terms[i])) {
      matched += 1;
      if (matched >= minNeeded) return true;
    }
  }
  return false;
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
    lowerText: text.toLowerCase(),
    entryId: typeof obj.id === 'string' ? obj.id : undefined,
    timestamp,
    timestampMs,
  };
}

function parseTranscriptFileForCache(
  raw: string,
  mtimeMs: number,
  size: number
): CachedTranscriptFile {
  const entries: CachedMessageEntry[] = [];
  const bloom = new Uint32Array(BLOOM_WORDS);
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

    entries.push(entry);
    charCount += entry.text.length + entry.lowerText.length;
    addTextToBloom(bloom, entry.lowerText);
    if (entry.timestampMs !== null) {
      if (minTsMs === null || entry.timestampMs < minTsMs) minTsMs = entry.timestampMs;
      if (maxTsMs === null || entry.timestampMs > maxTsMs) maxTsMs = entry.timestampMs;
    } else {
      allHaveTimestamps = false;
    }
  }

  return {
    mtimeMs,
    size,
    entries,
    charCount,
    minTsMs,
    maxTsMs,
    allHaveTimestamps: entries.length > 0 && allHaveTimestamps,
    bloom,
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

function collectRecentJsonlFiles(
  rootDir: string,
  afterMs: number | undefined
): { file: string; mtimeMs: number; size: number }[] {
  if (!fs.existsSync(rootDir)) return [];
  const found: { file: string; mtimeMs: number; size: number }[] = [];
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
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const st = fs.statSync(full);
          if (st.size === 0 || st.size > MAX_FILE_BYTES) continue;
          // 时间剪枝：文件最后修改时间早于 afterMs 时直接跳过，避免读盘
          if (afterMs !== undefined && st.mtimeMs < afterMs) continue;
          found.push({ file: full, mtimeMs: st.mtimeMs, size: st.size });
        } catch {}
      }
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, MAX_FILES_SCANNED);
}

function resolveAllowedTargets(
  root: string,
  allowedFiles: readonly { sessionId: string; projectId: string | null; filePath: string }[],
  afterMs: number | undefined
): TargetFile[] {
  const targets: TargetFile[] = [];
  for (const f of allowedFiles) {
    if (targets.length >= MAX_FILES_SCANNED) break;
    const resolved = path.resolve(f.filePath);
    if (!resolved.startsWith(`${root}${path.sep}`)) continue;
    let st: fs.Stats;
    try {
      st = fs.statSync(resolved);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size === 0 || st.size > MAX_FILE_BYTES) continue;
    if (afterMs !== undefined && st.mtimeMs < afterMs) continue;
    targets.push({
      sessionId: f.sessionId,
      projectId: f.projectId,
      filePath: resolved,
      mtimeMs: st.mtimeMs,
      size: st.size,
    });
  }
  return targets;
}

/**
 * L2 原始会话证据检索：只读扫描 EnsoCode 已落盘的 sessions/*.jsonl，不重复存储流水账。
 * 供 Agent 通过 `session_search` 溯源，也供 Dreaming Stage 2 / Agentic Dream 核验原始上下文。
 */
export function searchSessionTranscripts(
  opts: SearchSessionTranscriptsOptions
): SessionSearchHit[] {
  const parsed = parseSearchQuery(opts.query);
  if (parsed.substantiveTerms.length === 0) return [];

  const afterMs = parseTimeBound(opts.after, 'after');
  const beforeMs = parseTimeBound(opts.before, 'before');
  if (afterMs !== undefined && beforeMs !== undefined && afterMs > beforeMs) {
    return [];
  }

  const limit = Math.max(1, Math.min(20, opts.limit ?? 8));
  const root = path.resolve(opts.sessionsDir);

  const targets: TargetFile[] = opts.allowedFiles
    ? resolveAllowedTargets(root, opts.allowedFiles, afterMs)
    : collectRecentJsonlFiles(root, afterMs).map((f) => ({
        sessionId: path.basename(f.file, '.jsonl'),
        projectId: null,
        filePath: f.file,
        mtimeMs: f.mtimeMs,
        size: f.size,
      }));

  const terms = parsed.substantiveTerms;
  const hasNonAsciiTerm = terms.some((t) => NON_ASCII_RE.test(t));
  const scored: { target: TargetFile; entry: CachedMessageEntry; score: number }[] = [];

  const scoreEntries = (target: TargetFile, entries: readonly CachedMessageEntry[]) => {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!matchesTimeWindow(entry.timestampMs, target.mtimeMs, afterMs, beforeMs)) continue;
      const gate = passesRelevanceGate(terms, entry.lowerText);
      if (!gate.pass) continue;
      scored.push({
        target,
        entry,
        score: gate.coverage * 10 + gate.matchedCount + (entry.role === 'user' ? 0.5 : 0),
      });
    }
  };

  for (const target of targets) {
    let cached = getCachedFile(target.filePath, target.mtimeMs, target.size);
    if (!cached) {
      let raw: string;
      try {
        raw = fs.readFileSync(target.filePath, 'utf8');
      } catch {
        continue;
      }

      // 超大单文件跳过 LRU 缓存，逐行先做大小写无关子串预检再 JSON.parse，避免整文件小写拷贝
      if (raw.length > MAX_CACHE_SINGLE_FILE_CHARS) {
        let start = 0;
        while (start < raw.length) {
          let end = raw.indexOf('\n', start);
          if (end < 0) end = raw.length;
          const line = raw.slice(start, end);
          start = end + 1;
          if (line.length < 10) continue;
          if (!line.includes('"user"') && !line.includes('"assistant"')) continue;
          if (!lineMayMatchAnyTerm(line, terms, hasNonAsciiTerm)) continue;
          const entry = extractEntryFromJsonlLine(line);
          if (!entry) continue;
          if (!matchesTimeWindow(entry.timestampMs, target.mtimeMs, afterMs, beforeMs)) continue;
          const gate = passesRelevanceGate(terms, entry.lowerText);
          if (!gate.pass) continue;
          scored.push({
            target,
            entry,
            score: gate.coverage * 10 + gate.matchedCount + (entry.role === 'user' ? 0.5 : 0),
          });
        }
        continue;
      }

      cached = parseTranscriptFileForCache(raw, target.mtimeMs, target.size);
      putCachedFile(target.filePath, cached);
    }

    if (cached.entries.length === 0) continue;
    if (cached.allHaveTimestamps) {
      if (beforeMs !== undefined && cached.minTsMs !== null && cached.minTsMs > beforeMs) continue;
      if (afterMs !== undefined && cached.maxTsMs !== null && cached.maxTsMs < afterMs) continue;
    }
    if (!bloomMayMatchFile(cached.bloom, terms)) continue;

    scoreEntries(target, cached.entries);
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ target, entry }) => ({
    sessionId: target.sessionId,
    projectId: target.projectId,
    role: entry.role,
    snippet: makeSnippet(entry.text, entry.lowerText, terms),
    entryId: entry.entryId,
    timestamp: entry.timestamp,
  }));
}
