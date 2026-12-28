import crypto from 'node:crypto';
import fs from 'node:fs';
import { redactSecrets } from '@shared/redactSecrets';
import type Database from 'better-sqlite3';

const LONG_TERM_MEMORY_RE = /<long_term_memory>[\s\S]*?<\/long_term_memory>/g;

export const SESSION_FTS_PREFIX_BYTES = 4096;
export const SESSION_FTS_TAIL_BYTES = 4096;
export const SESSION_FTS_REBUILD_BATCH_ENTRIES = 500;
export const SESSION_FTS_REBUILD_BATCH_CHARS = 2 * 1024 * 1024;

export interface CachedMessageEntry {
  role: 'user' | 'assistant';
  text: string;
  entryId?: string;
  timestamp?: string;
  timestampMs: number | null;
}

export interface SessionFtsTarget {
  sessionId: string;
  spaceId: string;
  filePath: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino?: number;
}

export interface SessionFtsFileRow {
  session_id: string;
  space_id: string;
  file_path: string;
  mtime_ms: number;
  size: number;
  indexed_offset: number;
  indexed_size: number;
  last_entry_id: string | null;
  next_seq: number;
  inode: string | null;
  prefix_hash: string | null;
  tail_hash: string | null;
}

export type SessionFtsSyncPlan =
  | { mode: 'noop' }
  | {
      mode: 'append';
      startOffset: number;
      deltaBytes: number;
      nextSeq: number;
      row: SessionFtsFileRow;
    }
  | { mode: 'rebuild' };

export interface SessionFtsSyncResult {
  mode: 'noop' | 'append' | 'rebuild';
  entries: number;
  bytes: number;
  lastEntryId: string | null;
}

function stripLongTermMemoryBlock(text: string): string {
  if (!text.includes('<long_term_memory>')) return text.trim();
  return text.replace(LONG_TERM_MEMORY_RE, '').trim();
}

/** 条目文本与工具入参/输出的唯一脱敏出口：剥离记忆注入块并统一走 redactSecrets */
export function sanitizeTranscriptText(rawText: string): string {
  return redactSecrets(stripLongTermMemoryBlock(rawText));
}

export function extractContentText(content: unknown, fallbackText?: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (let i = 0; i < content.length; i++) {
      const p = content[i];
      if (!p || typeof p !== 'object') continue;
      if (typeof (p as { text?: unknown }).text === 'string') {
        parts.push((p as { text: string }).text);
      } else if ((p as { type?: unknown }).type === 'image') {
        const mime = (p as { mimeType?: unknown }).mimeType;
        parts.push(typeof mime === 'string' && mime.trim() ? `[image: ${mime.trim()}]` : '[image]');
      }
    }
    return parts.join('\n');
  }
  if (typeof fallbackText === 'string') return fallbackText;
  return '';
}

/** 默认（不含工具）路径的正文提取：只取字符串/文本块，与 extractEntryFromJsonlLine 完全一致 */
export function extractIndexedContentText(content: unknown, fallbackText?: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (let i = 0; i < content.length; i++) {
      const p = content[i];
      if (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string') {
        parts.push((p as { text: string }).text);
      }
    }
    return parts.join('\n');
  }
  return typeof fallbackText === 'string' ? fallbackText : '';
}

export function extractEntryFromJsonlLine(line: string): CachedMessageEntry | null {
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

  const rawText = extractIndexedContentText(msg.content, obj.text);

  // 条目文本的唯一出口：FTS 落盘、内存扫描片段与原文窗口都从这里取，统一在此脱敏
  const text = sanitizeTranscriptText(rawText);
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

const DATA_URI_BASE64_RE =
  /data:(?:image|font|audio|video|application)\/[^;\s"']+;base64,[A-Za-z0-9+/=]{64,}/gi;
const INLINE_SVG_RE = /<svg\b[\s\S]*?<\/svg>/gi;
const JWT_BLOB_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const LONG_BLOB_RE = /[A-Za-z0-9+/=_-]{64,}/g;
const HEX_BLOB_RE = /^[0-9a-fA-F]{64,}$/;
/** 相邻字符类别（小写/大写/数字/分隔符）切换比例：随机 base64 约 0.5–0.8，可读标识符与路径约 0.3 */
const RANDOM_BLOB_MIN_CLASS_SWITCH_RATIO = 0.45;

function charClass(c: number): number {
  if (c >= 97 && c <= 122) return 0;
  if (c >= 65 && c <= 90) return 1;
  if (c >= 48 && c <= 57) return 2;
  return 3;
}

function isOpaqueNoiseBlob(token: string): boolean {
  if (HEX_BLOB_RE.test(token)) return true;
  if (token.includes('+') || token.includes('=')) return true;
  let switches = 0;
  for (let i = 1; i < token.length; i++) {
    if (charClass(token.charCodeAt(i)) !== charClass(token.charCodeAt(i - 1))) switches += 1;
  }
  return switches / (token.length - 1) >= RANDOM_BLOB_MIN_CLASS_SWITCH_RATIO;
}

/** 索引前剥离 base64 data URI、内联 SVG 与 >=64 字符的 hex/base64/JWT 噪声块，防止膨胀索引和扭曲 BM25 avgdl */
export function stripIndexNoise(text: string): string {
  let out = text;
  if (out.includes('base64,') || out.includes('BASE64,')) {
    out = out.replace(DATA_URI_BASE64_RE, ' ');
  }
  if (out.includes('<svg') || out.includes('<SVG')) {
    out = out.replace(INLINE_SVG_RE, ' ');
  }
  if (out.length >= 64) {
    out = out.replace(JWT_BLOB_RE, ' ');
    out = out.replace(LONG_BLOB_RE, (m) => (isOpaqueNoiseBlob(m) ? ' ' : m));
  }
  return out;
}

function isCjk(c: number): boolean {
  return c >= 0x3400 && c <= 0x9fff;
}

/** 中英粘连处（"用pnpm跑"）补空格：unicode61 会把整段当一个 token，ASCII 词就检索不到 */
const CJK_ASCII_BOUNDARY_RE =
  /(?<=[\u3400-\u9fff])(?=[A-Za-z0-9])|(?<=[A-Za-z0-9])(?=[\u3400-\u9fff])/g;

/** 为 FTS5 构造双语可检索 token 串：先剥离噪声，再在中英边界断开（供 unicode61 分词）并追加 CJK 2-gram */
export function buildFtsSearchTokens(text: string): string {
  const cleaned = stripIndexNoise(text);
  const bigrams: string[] = [];
  const len = cleaned.length;
  let i = 0;
  while (i < len) {
    if (isCjk(cleaned.charCodeAt(i))) {
      const start = i;
      i += 1;
      while (i < len && isCjk(cleaned.charCodeAt(i))) i += 1;
      for (let k = start; k + 1 < i; k++) {
        bigrams.push(cleaned.slice(k, k + 2));
      }
      continue;
    }
    i += 1;
  }
  const spaced = cleaned.replace(CJK_ASCII_BOUNDARY_RE, ' ');
  return bigrams.length > 0 ? `${spaced}\n${bigrams.join(' ')}` : spaced;
}

function readBytes(fd: number, position: number, length: number): Buffer {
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

function hashBuffer(buf: Buffer): string {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

function computeHashesForOffset(
  fd: number,
  offset: number
): { prefixHash: string; tailHash: string } {
  const prefixLen = Math.min(SESSION_FTS_PREFIX_BYTES, offset);
  const tailLen = Math.min(SESSION_FTS_TAIL_BYTES, offset);
  return {
    prefixHash: hashBuffer(readBytes(fd, 0, prefixLen)),
    tailHash: hashBuffer(readBytes(fd, offset - tailLen, tailLen)),
  };
}

export function getSessionFtsFileRow(
  db: Database.Database,
  sessionId: string
): SessionFtsFileRow | null {
  const row = db.prepare('SELECT * FROM session_fts_files WHERE session_id = ?').get(sessionId) as
    | SessionFtsFileRow
    | undefined;
  return row ?? null;
}

const REVOKED_SESSION_KEY_PREFIX = 'session_fts_revoked:';
const REVOKED_SPACE_KEY_PREFIX = 'session_fts_revoked_space:';

function hasMetaKey(db: Database.Database, key: string): boolean {
  return Boolean(db.prepare('SELECT 1 AS found FROM meta WHERE key = ? LIMIT 1').get(key));
}

/** 标记会话/空间已撤销：后台 worker 不得再把它们的行写回索引 */
export function markSessionFtsRevoked(
  db: Database.Database,
  input: { sessionIds?: readonly string[]; spaceIds?: readonly string[] }
): void {
  const stmt = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
  const now = String(Date.now());
  for (const id of input.sessionIds ?? []) {
    if (id) stmt.run(`${REVOKED_SESSION_KEY_PREFIX}${id}`, now);
  }
  for (const spaceId of input.spaceIds ?? []) {
    if (spaceId) stmt.run(`${REVOKED_SPACE_KEY_PREFIX}${spaceId}`, now);
  }
}

/** 会话重新进入允许列表时解除撤销标记 */
export function clearSessionFtsRevoked(
  db: Database.Database,
  input: { sessionIds?: readonly string[]; spaceIds?: readonly string[] }
): void {
  const keys = [
    ...(input.sessionIds ?? []).filter(Boolean).map((id) => `${REVOKED_SESSION_KEY_PREFIX}${id}`),
    ...(input.spaceIds ?? []).filter(Boolean).map((id) => `${REVOKED_SPACE_KEY_PREFIX}${id}`),
  ];
  if (keys.length === 0) return;
  const existing = db
    .prepare(`SELECT key FROM meta WHERE key IN (${keys.map(() => '?').join(',')})`)
    .all(...keys) as { key: string }[];
  if (existing.length === 0) return;
  const del = db.prepare('DELETE FROM meta WHERE key = ?');
  for (const row of existing) del.run(row.key);
}

export function isSessionFtsRevoked(
  db: Database.Database,
  sessionId: string,
  spaceId?: string
): boolean {
  if (hasMetaKey(db, `${REVOKED_SESSION_KEY_PREFIX}${sessionId}`)) return true;
  return Boolean(spaceId && hasMetaKey(db, `${REVOKED_SPACE_KEY_PREFIX}${spaceId}`));
}

class SessionFtsRevokedError extends Error {
  constructor() {
    super('session fts index target revoked');
  }
}

export function planSessionFtsSync(
  target: SessionFtsTarget,
  row: SessionFtsFileRow | null
): SessionFtsSyncPlan {
  if (!row) return { mode: 'rebuild' };
  if (row.file_path !== target.filePath || row.space_id !== target.spaceId) {
    return { mode: 'rebuild' };
  }
  if (row.inode && target.ino !== undefined && row.inode !== String(target.ino)) {
    return { mode: 'rebuild' };
  }
  if (target.size < row.indexed_offset || target.size < row.indexed_size) {
    return { mode: 'rebuild' };
  }
  if (!row.prefix_hash || !row.tail_hash) return { mode: 'rebuild' };
  if (
    row.mtime_ms === target.mtimeMs &&
    row.size === target.size &&
    row.indexed_offset === row.indexed_size
  ) {
    return { mode: 'noop' };
  }

  let fd: number;
  try {
    fd = fs.openSync(target.filePath, 'r');
  } catch {
    return { mode: 'rebuild' };
  }
  try {
    const prefixLen = Math.min(SESSION_FTS_PREFIX_BYTES, row.indexed_offset);
    const tailLen = Math.min(SESSION_FTS_TAIL_BYTES, row.indexed_offset);
    const prefixHash = hashBuffer(readBytes(fd, 0, prefixLen));
    const tailHash = hashBuffer(readBytes(fd, row.indexed_offset - tailLen, tailLen));
    if (prefixHash !== row.prefix_hash || tailHash !== row.tail_hash) {
      return { mode: 'rebuild' };
    }
    if (target.size > row.indexed_offset) {
      return {
        mode: 'append',
        startOffset: row.indexed_offset,
        deltaBytes: target.size - row.indexed_offset,
        nextSeq: row.next_seq,
        row,
      };
    }
    if (target.size === row.indexed_offset) {
      return { mode: 'noop' };
    }
    return { mode: 'rebuild' };
  } finally {
    fs.closeSync(fd);
  }
}

interface TurnInsertStatements {
  insTurn: Database.Statement;
  insFts: Database.Statement;
  updateFile: Database.Statement;
}

function createTurnInsertStatements(db: Database.Database): TurnInsertStatements {
  return {
    insTurn: db.prepare(
      `INSERT INTO session_turns (session_id, space_id, entry_id, seq, role, ts, text)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ),
    insFts: db.prepare('INSERT INTO session_turns_fts (rowid, search_tokens) VALUES (?, ?)'),
    updateFile: db.prepare(
      `UPDATE session_fts_files
       SET space_id = ?, file_path = ?, mtime_ms = ?, size = ?,
           indexed_offset = ?, indexed_size = ?, last_entry_id = ?, next_seq = ?,
           inode = ?, prefix_hash = ?, tail_hash = ?
       WHERE session_id = ?`
    ),
  };
}

function insertTurns(
  stmts: TurnInsertStatements,
  target: SessionFtsTarget,
  entries: readonly CachedMessageEntry[],
  startSeq: number
): { nextSeq: number; lastEntryId: string | null } {
  let seq = startSeq;
  let lastEntryId: string | null = null;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const info = stmts.insTurn.run(
      target.sessionId,
      target.spaceId,
      e.entryId ?? '',
      seq,
      e.role,
      e.timestamp ?? '',
      e.text
    );
    stmts.insFts.run(info.lastInsertRowid, buildFtsSearchTokens(e.text));
    if (e.entryId) lastEntryId = e.entryId;
    seq += 1;
  }
  return { nextSeq: seq, lastEntryId };
}

export function deleteSessionFtsRows(db: Database.Database, sessionId: string): void {
  db.prepare(
    `DELETE FROM session_turns_fts
     WHERE rowid IN (SELECT id FROM session_turns WHERE session_id = ?)`
  ).run(sessionId);
  db.prepare('DELETE FROM session_turns WHERE session_id = ?').run(sessionId);
  db.prepare('DELETE FROM session_fts_files WHERE session_id = ?').run(sessionId);
}

export function applySessionFtsAppendSync(
  db: Database.Database,
  target: SessionFtsTarget,
  plan: Extract<SessionFtsSyncPlan, { mode: 'append' }>
): SessionFtsSyncResult {
  if (isSessionFtsRevoked(db, target.sessionId, target.spaceId)) {
    deleteSessionFtsRows(db, target.sessionId);
    return { mode: 'noop', entries: 0, bytes: 0, lastEntryId: null };
  }
  const fd = fs.openSync(target.filePath, 'r');
  const entries: CachedMessageEntry[] = [];
  let completeBytes = 0;
  let newOffset = plan.startOffset;
  try {
    const buf = readBytes(fd, plan.startOffset, plan.deltaBytes);
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl === buf.length - 1) {
      completeBytes = buf.length;
    } else {
      const tail = buf.subarray(lastNl + 1).toString('utf8');
      let tailComplete = false;
      if (tail.trim().length > 0) {
        try {
          JSON.parse(tail);
          tailComplete = true;
        } catch {
          tailComplete = false;
        }
      } else if (lastNl >= 0) {
        tailComplete = false;
      }
      completeBytes = tailComplete ? buf.length : lastNl >= 0 ? lastNl + 1 : 0;
    }
    if (completeBytes > 0) {
      const text = buf.subarray(0, completeBytes).toString('utf8');
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
        if (!line) continue;
        const entry = extractEntryFromJsonlLine(line);
        if (entry) entries.push(entry);
      }
      newOffset = plan.startOffset + completeBytes;
    }
    const hashes = computeHashesForOffset(fd, newOffset);
    const stmts = createTurnInsertStatements(db);
    const tx = db.transaction(() => {
      const inserted = insertTurns(stmts, target, entries, plan.nextSeq);
      stmts.updateFile.run(
        target.spaceId,
        target.filePath,
        target.mtimeMs,
        target.size,
        newOffset,
        newOffset,
        inserted.lastEntryId ?? plan.row.last_entry_id,
        inserted.nextSeq,
        target.ino !== undefined ? String(target.ino) : plan.row.inode,
        hashes.prefixHash,
        hashes.tailHash,
        target.sessionId
      );
    });
    tx();
    if (isSessionFtsRevoked(db, target.sessionId, target.spaceId)) {
      deleteSessionFtsRows(db, target.sessionId);
      return { mode: 'noop', entries: 0, bytes: 0, lastEntryId: null };
    }
    return {
      mode: 'append',
      entries: entries.length,
      bytes: completeBytes,
      lastEntryId: entries.length > 0 ? (entries[entries.length - 1].entryId ?? null) : null,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function applySessionFtsRebuildSync(
  db: Database.Database,
  target: SessionFtsTarget
): SessionFtsSyncResult {
  if (isSessionFtsRevoked(db, target.sessionId, target.spaceId)) {
    deleteSessionFtsRows(db, target.sessionId);
    return { mode: 'noop', entries: 0, bytes: 0, lastEntryId: null };
  }
  const fd = fs.openSync(target.filePath, 'r');
  const stmts = createTurnInsertStatements(db);
  const upsertDirty = db.prepare(
    `INSERT INTO session_fts_files
       (session_id, space_id, file_path, mtime_ms, size, indexed_offset, indexed_size,
        last_entry_id, next_seq, inode, prefix_hash, tail_hash)
     VALUES (?, ?, ?, ?, ?, 0, 0, NULL, 0, ?, NULL, NULL)
     ON CONFLICT(session_id) DO UPDATE SET
       space_id = excluded.space_id,
       file_path = excluded.file_path,
       mtime_ms = excluded.mtime_ms,
       size = excluded.size,
       indexed_offset = 0,
       indexed_size = 0,
       last_entry_id = NULL,
       next_seq = 0,
       inode = excluded.inode,
       prefix_hash = NULL,
       tail_hash = NULL`
  );
  const updateProgress = db.prepare(
    `UPDATE session_fts_files
     SET indexed_offset = ?, indexed_size = ?, last_entry_id = ?, next_seq = ?
     WHERE session_id = ?`
  );
  const updateFinal = db.prepare(
    `UPDATE session_fts_files
     SET space_id = ?, file_path = ?, mtime_ms = ?, size = ?,
         indexed_offset = ?, indexed_size = ?, last_entry_id = ?, next_seq = ?,
         inode = ?, prefix_hash = ?, tail_hash = ?
     WHERE session_id = ?`
  );

  let nextSeq = 0;
  let lastEntryId: string | null = null;
  let totalEntries = 0;
  let completeOffset = 0;
  let batch: CachedMessageEntry[] = [];
  let batchChars = 0;

  const flushBatch = (offset: number): void => {
    if (isSessionFtsRevoked(db, target.sessionId, target.spaceId)) {
      throw new SessionFtsRevokedError();
    }
    if (batch.length === 0) return;
    const tx = db.transaction(() => {
      const inserted = insertTurns(stmts, target, batch, nextSeq);
      nextSeq = inserted.nextSeq;
      if (inserted.lastEntryId) lastEntryId = inserted.lastEntryId;
      totalEntries += batch.length;
      updateProgress.run(offset, offset, lastEntryId, nextSeq, target.sessionId);
    });
    tx();
    batch = [];
    batchChars = 0;
  };

  try {
    const deleteTx = db.transaction(() => {
      db.prepare(
        `DELETE FROM session_turns_fts
         WHERE rowid IN (SELECT id FROM session_turns WHERE session_id = ?)`
      ).run(target.sessionId);
      db.prepare('DELETE FROM session_turns WHERE session_id = ?').run(target.sessionId);
      upsertDirty.run(
        target.sessionId,
        target.spaceId,
        target.filePath,
        target.mtimeMs,
        target.size,
        target.ino !== undefined ? String(target.ino) : null
      );
    });
    deleteTx();

    try {
      const chunkSize = 1024 * 1024;
      const chunk = Buffer.allocUnsafe(chunkSize);
      let carry = Buffer.alloc(0);
      let filePos = 0;
      let carryStart = 0;
      while (true) {
        const n = fs.readSync(fd, chunk, 0, chunkSize, filePos);
        if (n <= 0) break;
        filePos += n;
        let data = n === chunkSize ? Buffer.from(chunk) : Buffer.from(chunk.subarray(0, n));
        if (carry.length > 0) {
          data = Buffer.concat([carry, data]);
        }
        let lineStart = 0;
        while (true) {
          const nl = data.indexOf(0x0a, lineStart);
          if (nl < 0) break;
          const lineRawLen = nl - lineStart;
          let lineBuf = data.subarray(lineStart, nl);
          if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
            lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
          }
          const line = lineBuf.toString('utf8');
          const entry = extractEntryFromJsonlLine(line);
          if (entry) {
            batch.push(entry);
            batchChars += entry.text.length;
          }
          carryStart += lineRawLen + 1;
          lineStart = nl + 1;
          completeOffset = carryStart;
          if (
            batch.length >= SESSION_FTS_REBUILD_BATCH_ENTRIES ||
            batchChars >= SESSION_FTS_REBUILD_BATCH_CHARS
          ) {
            flushBatch(completeOffset);
          }
        }
        carry = lineStart < data.length ? Buffer.from(data.subarray(lineStart)) : Buffer.alloc(0);
      }
      if (carry.length > 0) {
        const tail = carry.toString('utf8');
        let complete = false;
        if (tail.trim().length > 0) {
          try {
            JSON.parse(tail);
            complete = true;
          } catch {
            complete = false;
          }
        }
        if (complete) {
          const entry = extractEntryFromJsonlLine(tail);
          if (entry) {
            batch.push(entry);
            batchChars += entry.text.length;
          }
          carryStart += carry.length;
          completeOffset = carryStart;
        }
      }
      flushBatch(completeOffset);
      if (isSessionFtsRevoked(db, target.sessionId, target.spaceId)) {
        throw new SessionFtsRevokedError();
      }
      const hashes = computeHashesForOffset(fd, completeOffset);
      const finalTx = db.transaction(() => {
        updateFinal.run(
          target.spaceId,
          target.filePath,
          target.mtimeMs,
          target.size,
          completeOffset,
          completeOffset,
          lastEntryId,
          nextSeq,
          target.ino !== undefined ? String(target.ino) : null,
          hashes.prefixHash,
          hashes.tailHash,
          target.sessionId
        );
      });
      finalTx();
      return {
        mode: 'rebuild',
        entries: totalEntries,
        bytes: completeOffset,
        lastEntryId,
      };
    } catch (error) {
      if (error instanceof SessionFtsRevokedError) {
        db.transaction(() => deleteSessionFtsRows(db, target.sessionId))();
        return { mode: 'noop', entries: totalEntries, bytes: completeOffset, lastEntryId: null };
      }
      throw error;
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function refreshTargetStat(target: SessionFtsTarget): SessionFtsTarget {
  const st = fs.statSync(target.filePath);
  return {
    ...target,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    size: st.size,
    ino: st.ino,
  };
}

export function syncSessionFtsTarget(
  db: Database.Database,
  rawTarget: SessionFtsTarget
): SessionFtsSyncResult {
  const target = refreshTargetStat(rawTarget);
  if (isSessionFtsRevoked(db, target.sessionId, target.spaceId)) {
    deleteSessionFtsRows(db, target.sessionId);
    return { mode: 'noop', entries: 0, bytes: 0, lastEntryId: null };
  }
  const row = getSessionFtsFileRow(db, target.sessionId);
  const plan = planSessionFtsSync(target, row);
  if (plan.mode === 'noop') {
    return { mode: 'noop', entries: 0, bytes: 0, lastEntryId: null };
  }
  let result: SessionFtsSyncResult;
  if (plan.mode === 'append') {
    result = applySessionFtsAppendSync(db, target, plan);
  } else {
    result = applySessionFtsRebuildSync(db, target);
  }
  if (isSessionFtsRevoked(db, target.sessionId, target.spaceId)) {
    deleteSessionFtsRows(db, target.sessionId);
    return { mode: 'noop', entries: 0, bytes: 0, lastEntryId: null };
  }
  return result;
}

export function cleanupMissingSessionFtsFiles(db: Database.Database): number {
  const rows = db.prepare('SELECT session_id, file_path FROM session_fts_files').all() as {
    session_id: string;
    file_path: string;
  }[];
  const missing: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (!fs.existsSync(rows[i].file_path)) missing.push(rows[i].session_id);
  }
  if (missing.length === 0) return 0;
  const tx = db.transaction(() => {
    for (const sessionId of missing) deleteSessionFtsRows(db, sessionId);
  });
  tx();
  return missing.length;
}

export function optimizeSessionSearchFts(db: Database.Database): void {
  try {
    db.exec("INSERT INTO session_turns_fts(session_turns_fts) VALUES('optimize')");
    db.pragma('optimize');
  } catch {
    // optimize is best-effort; never fail indexing or search because of it
  }
}
