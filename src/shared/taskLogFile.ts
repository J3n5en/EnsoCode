import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';
import {
  alignTaskLogSlice,
  collapseCarriageReturns,
  isValidTaskId,
  TASK_LOG_CAPPED_MARKER_PREFIX,
  TASK_LOG_DEFAULT_CHUNK_BYTES,
  TASK_LOG_EXACT_LINE_COUNT_MAX_BYTES,
  TASK_LOG_MAX_CHUNK_BYTES,
  TASK_LOG_SEARCH_DEFAULT_LIMIT,
  TASK_LOG_SEARCH_MAX_LIMIT,
  TASK_LOG_SEARCH_MAX_QUERY_CHARS,
  TASK_LOG_SEARCH_PREVIEW_CHARS,
  type TaskLogReadRequest,
  type TaskLogReadResult,
  type TaskLogSearchMatch,
  type TaskLogSearchRequest,
  type TaskLogSearchResult,
} from './taskLog';

const STREAM_CHUNK_BYTES = 64 * 1024;
/** 单行搜索/匹配缓冲上限：防 256MB 无换行单行把内存打爆 */
const MAX_SCAN_LINE_BYTES = 64 * 1024;
const DEFAULT_SEARCH_BUDGET_MS = 3_000;
const CAPPED_TAIL_PROBE_BYTES = 512;
const MODEL_GREP_DEFAULT_LIMIT = 100;
const MODEL_READ_DEFAULT_BYTES = 32 * 1024;
/** 一个 UTF-8 字符最多 4 字节：块再小就无法保证每页都有前进量 */
const MIN_CHUNK_BYTES = 4;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

function positiveInt(value: unknown): number | undefined {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * 按 taskId 解析 `<logDir>/<taskId>.log` 的真实路径：
 * 必须合法 taskId、必须是只有一个链接的普通文件（拒绝符号链接与指向目录外文件的硬链接），
 * 且 realpath 必须落在 logDir 之内。
 */
export function resolveTaskLogPath(logDir: string, taskId: string): string | null {
  if (!isValidTaskId(taskId)) return null;
  const file = path.join(logDir, `${taskId}.log`);
  try {
    const listed = lstatSync(file);
    if (!listed.isFile() || listed.isSymbolicLink() || listed.nlink !== 1) return null;
    const root = realpathSync(logDir);
    const real = realpathSync(file);
    const rel = path.relative(root, real);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    return real;
  } catch {
    return null;
  }
}

const OWNER_SUFFIX = '.owner.json';
const OWNER_MAX_BYTES = 4 * 1024;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

function ownerFile(logDir: string, taskId: string): string {
  return path.join(logDir, `${taskId}${OWNER_SUFFIX}`);
}

/**
 * 在日志旁记下任务归属的会话（`<taskId>.owner.json`），重启后模型侧据此校验会话树。
 * 先删再以 O_EXCL|O_NOFOLLOW 新建：预先放好的符号链接/硬链接不会把写入引到目录外。失败不抛。
 */
export function writeTaskLogOwner(logDir: string, taskId: string, sessionId: string): void {
  if (!isValidTaskId(taskId) || !sessionId) return;
  const file = ownerFile(logDir, taskId);
  try {
    rmSync(file, { force: true });
    const fd = openSync(
      file,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
      0o600
    );
    try {
      writeSync(fd, JSON.stringify({ sessionId }));
    } finally {
      closeSync(fd);
    }
  } catch {
    // 记不下归属只会让重启后模型侧读不到这份日志，不影响任务本身
  }
}

/** 读日志旁的归属记录；缺失、损坏、链接或超大一律视为无归属 */
export function readTaskLogOwner(logDir: string, taskId: string): string | null {
  if (!isValidTaskId(taskId)) return null;
  let fd: number | undefined;
  try {
    fd = openSync(ownerFile(logDir, taskId), constants.O_RDONLY | NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > OWNER_MAX_BYTES) return null;
    const buf = Buffer.alloc(stat.size);
    const got = readSync(fd, buf, 0, buf.length, 0);
    const parsed = JSON.parse(buf.subarray(0, got).toString('utf8')) as { sessionId?: unknown };
    return typeof parsed.sessionId === 'string' && parsed.sessionId ? parsed.sessionId : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * 打开已解析的日志文件：O_NOFOLLOW 让检查与打开之间被换成的符号链接直接失败，
 * 再在打开的句柄上复核普通文件且单链接，堵住检查到打开之间的替换。
 */
async function openTaskLogFile(file: string): Promise<FileHandle> {
  const fh = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await fh.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(`not a task log: ${file}`);
    return fh;
  } catch (error) {
    await fh.close().catch(() => {});
    throw error;
  }
}

async function readExact(
  fh: FileHandle,
  buffer: Buffer,
  length: number,
  position: number
): Promise<number> {
  let total = 0;
  while (total < length) {
    const { bytesRead } = await fh.read(buffer, total, length - total, position + total);
    if (bytesRead <= 0) break;
    total += bytesRead;
  }
  return total;
}

async function detectCappedTail(fh: FileHandle, fileSize: number): Promise<boolean> {
  if (fileSize <= 0) return false;
  const len = Math.min(fileSize, CAPPED_TAIL_PROBE_BYTES);
  const buf = Buffer.allocUnsafe(len);
  const got = await readExact(fh, buf, len, fileSize - len);
  if (got <= 0) return false;
  return buf.subarray(0, got).toString('utf8').includes(TASK_LOG_CAPPED_MARKER_PREFIX);
}

async function countLinesBefore(fh: FileHandle, endOffset: number): Promise<number> {
  let newlines = 0;
  let pos = 0;
  const buf = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, Math.max(1, endOffset)));
  while (pos < endOffset) {
    const want = Math.min(buf.length, endOffset - pos);
    const { bytesRead } = await fh.read(buf, 0, want, pos);
    if (bytesRead <= 0) break;
    for (let i = 0; i < bytesRead; i += 1) {
      if (buf[i] === 0x0a) newlines += 1;
    }
    pos += bytesRead;
  }
  return newlines + 1;
}

/** O(1) 字节窗口分页读取任务日志（支持 256MB，永不整读文件） */
export async function readTaskLogPage(
  logDir: string,
  request: TaskLogReadRequest
): Promise<TaskLogReadResult> {
  if (!isValidTaskId(request.taskId)) return { ok: false, error: 'invalid-task-id' };
  const file = resolveTaskLogPath(logDir, request.taskId);
  if (!file) return { ok: false, error: 'not-found' };

  const maxBytes = clampInt(
    request.maxBytes,
    TASK_LOG_DEFAULT_CHUNK_BYTES,
    MIN_CHUNK_BYTES,
    TASK_LOG_MAX_CHUNK_BYTES
  );
  let fh: FileHandle | undefined;
  try {
    fh = await openTaskLogFile(file);
    const stat = await fh.stat();
    const fileSize = stat.size;
    const capped = await detectCappedTail(fh, fileSize);
    if (fileSize === 0) {
      return {
        ok: true,
        taskId: request.taskId,
        text: '',
        startOffset: 0,
        endOffset: 0,
        fileSize: 0,
        hasMoreBefore: false,
        hasMoreAfter: false,
        startLine: 1,
        capped,
      };
    }

    let readStart = 0;
    let readLen = 0;
    if (request.mode === 'tail') {
      readStart = Math.max(0, fileSize - maxBytes);
      readLen = fileSize - readStart;
    } else if (request.mode === 'forward') {
      readStart = clampInt(request.offset, 0, 0, fileSize);
      readLen = Math.min(maxBytes, fileSize - readStart);
    } else {
      const readEnd = clampInt(request.offset, fileSize, 0, fileSize);
      readStart = Math.max(0, readEnd - maxBytes);
      readLen = readEnd - readStart;
    }

    if (readLen <= 0) {
      const startLine =
        readStart === 0
          ? 1
          : fileSize <= TASK_LOG_EXACT_LINE_COUNT_MAX_BYTES
            ? await countLinesBefore(fh, readStart)
            : null;
      return {
        ok: true,
        taskId: request.taskId,
        text: '',
        startOffset: readStart,
        endOffset: readStart,
        fileSize,
        hasMoreBefore: readStart > 0,
        hasMoreAfter: readStart < fileSize,
        startLine,
        capped,
      };
    }

    const buf = Buffer.allocUnsafe(readLen);
    const got = await readExact(fh, buf, readLen, readStart);
    const aligned = alignTaskLogSlice(buf.subarray(0, got), readStart, fileSize, request.mode);
    const text = Buffer.from(
      aligned.slice.buffer,
      aligned.slice.byteOffset,
      aligned.slice.byteLength
    ).toString('utf8');
    const startLine =
      aligned.startOffset === 0
        ? 1
        : fileSize <= TASK_LOG_EXACT_LINE_COUNT_MAX_BYTES
          ? await countLinesBefore(fh, aligned.startOffset)
          : null;
    return {
      ok: true,
      taskId: request.taskId,
      text,
      startOffset: aligned.startOffset,
      endOffset: aligned.endOffset,
      fileSize,
      hasMoreBefore: aligned.startOffset > 0,
      hasMoreAfter: aligned.endOffset < fileSize,
      startLine,
      capped,
    };
  } catch {
    return { ok: false, error: 'unavailable' };
  } finally {
    await fh?.close().catch(() => {});
  }
}

interface ScannedLine {
  byteOffset: number;
  lineNumber: number;
  text: string;
}

/**
 * 64KB 分块流式按行扫描：单行超过 MAX_SCAN_LINE_BYTES 时丢弃行内超出部分防 OOM，
 * 回调返回 false 即提前停止扫描。
 */
async function scanLines(
  fh: FileHandle,
  onLine: (line: ScannedLine) => boolean,
  options?: { budgetMs?: number }
): Promise<{ stoppedEarly: boolean; totalLines: number }> {
  const deadline =
    options?.budgetMs !== undefined ? Date.now() + options.budgetMs : Number.POSITIVE_INFINITY;
  const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  let filePos = 0;
  let lineStartOffset = 0;
  let lineNumber = 1;
  let chunks: Buffer[] = [];
  let collected = 0;
  let stoppedEarly = false;

  const pushSlice = (slice: Buffer) => {
    const room = MAX_SCAN_LINE_BYTES - collected;
    if (room <= 0 || slice.length === 0) return;
    const copy = Buffer.from(slice.subarray(0, Math.min(slice.length, room)));
    chunks.push(copy);
    collected += copy.length;
  };

  const emitLine = (): boolean => {
    let text = chunks.length === 0 ? '' : Buffer.concat(chunks, collected).toString('utf8');
    if (text.endsWith('\r')) text = text.slice(0, -1);
    const keepGoing = onLine({ byteOffset: lineStartOffset, lineNumber, text });
    chunks = [];
    collected = 0;
    lineNumber += 1;
    return keepGoing;
  };

  for (;;) {
    if (Date.now() > deadline) {
      stoppedEarly = true;
      break;
    }
    const { bytesRead } = await fh.read(buf, 0, buf.length, filePos);
    if (bytesRead <= 0) break;
    const view = buf.subarray(0, bytesRead);
    let cursor = 0;
    while (cursor < bytesRead) {
      const nl = view.indexOf(0x0a, cursor);
      if (nl === -1) {
        pushSlice(view.subarray(cursor, bytesRead));
        break;
      }
      pushSlice(view.subarray(cursor, nl));
      const keep = emitLine();
      lineStartOffset = filePos + nl + 1;
      cursor = nl + 1;
      if (!keep) {
        stoppedEarly = true;
        break;
      }
    }
    filePos += bytesRead;
    if (stoppedEarly) break;
  }

  if (!stoppedEarly && collected > 0) {
    if (!emitLine()) stoppedEarly = true;
  }

  return { stoppedEarly, totalLines: lineNumber - 1 };
}

/** 64KB 流式全文搜索任务日志，返回每条命中的精确字节偏移与行号 */
export async function searchTaskLogFile(
  logDir: string,
  request: TaskLogSearchRequest,
  options?: { budgetMs?: number }
): Promise<TaskLogSearchResult> {
  if (!isValidTaskId(request.taskId)) return { ok: false, error: 'invalid-task-id' };
  const query = typeof request.query === 'string' ? request.query : '';
  if (!query || query.length > TASK_LOG_SEARCH_MAX_QUERY_CHARS) {
    return { ok: false, error: 'invalid-query' };
  }
  let re: RegExp;
  try {
    const source = request.regex === true ? query : escapeRegex(query);
    re = new RegExp(source, request.ignoreCase === false ? '' : 'i');
  } catch {
    return { ok: false, error: 'invalid-query' };
  }

  const file = resolveTaskLogPath(logDir, request.taskId);
  if (!file) return { ok: false, error: 'not-found' };

  const limit = clampInt(
    request.limit,
    TASK_LOG_SEARCH_DEFAULT_LIMIT,
    1,
    TASK_LOG_SEARCH_MAX_LIMIT
  );
  let fh: FileHandle | undefined;
  try {
    fh = await openTaskLogFile(file);
    const stat = await fh.stat();
    const matches: TaskLogSearchMatch[] = [];
    const { stoppedEarly } = await scanLines(
      fh,
      (line) => {
        const clean = collapseCarriageReturns(line.text);
        if (!re.test(clean)) return true;
        matches.push({
          byteOffset: line.byteOffset,
          lineNumber: line.lineNumber,
          preview: clean.slice(0, TASK_LOG_SEARCH_PREVIEW_CHARS),
        });
        return matches.length < limit;
      },
      { budgetMs: options?.budgetMs ?? DEFAULT_SEARCH_BUDGET_MS }
    );
    return {
      ok: true,
      taskId: request.taskId,
      matches,
      truncated: stoppedEarly,
      fileSize: stat.size,
    };
  } catch {
    return { ok: false, error: 'unavailable' };
  } finally {
    await fh?.close().catch(() => {});
  }
}

function utf8Prefix(text: string, maxBytes: number): string {
  let used = 0;
  let out = '';
  for (const ch of text) {
    const bytes = Buffer.byteLength(ch);
    if (used + bytes > maxBytes) break;
    out += ch;
    used += bytes;
  }
  return out;
}

/** 模型侧 read(path="enso-task-log://<taskId>", offset, limit)：流式按行读取，不整读 256MB */
export async function readTaskLogLines(
  file: string,
  params: { offset?: unknown; limit?: unknown; maxBytes?: number }
): Promise<string> {
  const start = positiveInt(params.offset) ?? 1;
  const limit = positiveInt(params.limit);
  const maxBytes = Math.max(256, params.maxBytes ?? MODEL_READ_DEFAULT_BYTES);
  const out: string[] = [];
  let usedBytes = 0;
  let lastShown = start - 1;
  let hasMore = false;

  const fh = await openTaskLogFile(file);
  try {
    const { totalLines } = await scanLines(fh, (line) => {
      if (line.lineNumber < start) return true;
      if (limit !== undefined && out.length >= limit) {
        hasMore = true;
        return false;
      }
      const clean = collapseCarriageReturns(line.text);
      const bytes = Buffer.byteLength(clean) + 1;
      if (usedBytes + bytes > maxBytes) {
        if (out.length === 0) {
          out.push(
            `${utf8Prefix(clean, maxBytes)}\n[line ${line.lineNumber} truncated; use grep to locate]`
          );
          lastShown = line.lineNumber;
          // 这一行已用满预算：之后的行留给下一页
          usedBytes = maxBytes;
          return true;
        }
        hasMore = true;
        return false;
      }
      out.push(clean);
      usedBytes += bytes;
      lastShown = line.lineNumber;
      return true;
    });

    if (out.length === 0) {
      if (totalLines === 0 && start === 1) return '(empty log)';
      throw new Error(`offset ${start} is beyond task log end (${totalLines} lines)`);
    }
    const body = out.join('\n');
    return hasMore
      ? `${body}\n\n[Showing lines ${start}-${lastShown} (more lines follow). Use offset=${lastShown + 1} to continue or grep to search.]`
      : body;
  } finally {
    await fh.close().catch(() => {});
  }
}

/** 模型侧 grep(path="enso-task-log://<taskId>", pattern, ...)：流式按行搜索带上下文 */
export async function grepTaskLogLines(
  file: string,
  params: {
    pattern?: unknown;
    literal?: unknown;
    ignoreCase?: unknown;
    context?: unknown;
    limit?: unknown;
  },
  options?: { budgetMs?: number; maxBytes?: number }
): Promise<string> {
  const pattern = typeof params.pattern === 'string' ? params.pattern : '';
  if (!pattern) throw new Error('pattern is required');
  const source = params.literal === true ? escapeRegex(pattern) : pattern;
  let re: RegExp;
  try {
    re = new RegExp(source, params.ignoreCase === true ? 'i' : '');
  } catch (error) {
    throw new Error(
      `invalid grep pattern: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const limit = positiveInt(params.limit) ?? MODEL_GREP_DEFAULT_LIMIT;
  const context = Math.max(0, Math.min(20, Math.floor(Number(params.context) || 0)));
  // 结果直接进模型上下文，不经工具输出外置：按字节封顶
  const maxBytes = Math.max(256, options?.maxBytes ?? MODEL_READ_DEFAULT_BYTES);
  const prevRing: Array<{ lineNumber: number; text: string }> = [];
  const emitted = new Map<number, { matched: boolean; text: string }>();
  let hitCount = 0;
  let afterRemaining = 0;
  let hitLimit = false;
  let byteLimit = false;
  let usedBytes = 0;
  /** 记一行输出；超出字节预算返回 false */
  const emit = (lineNumber: number, matched: boolean, text: string): boolean => {
    const existing = emitted.get(lineNumber);
    if (existing) {
      if (matched) existing.matched = true;
      return true;
    }
    const shown = text.slice(0, TASK_LOG_SEARCH_PREVIEW_CHARS);
    const bytes = Buffer.byteLength(`${lineNumber}: ${shown}\n`);
    if (usedBytes + bytes > maxBytes) {
      byteLimit = true;
      return false;
    }
    usedBytes += bytes;
    emitted.set(lineNumber, { matched, text: shown });
    return true;
  };

  const fh = await openTaskLogFile(file);
  try {
    const { stoppedEarly } = await scanLines(
      fh,
      (line) => {
        const clean = collapseCarriageReturns(line.text);
        const matched = hitCount < limit && re.test(clean);
        if (matched) {
          hitCount += 1;
          for (const prev of prevRing) {
            if (!emit(prev.lineNumber, false, prev.text)) return false;
          }
          if (!emit(line.lineNumber, true, clean)) return false;
          afterRemaining = context;
          if (hitCount >= limit) {
            hitLimit = true;
            if (afterRemaining === 0) return false;
          }
        } else if (afterRemaining > 0) {
          if (!emit(line.lineNumber, false, clean)) return false;
          afterRemaining -= 1;
          if (hitLimit && afterRemaining === 0) return false;
        }
        if (context > 0) {
          prevRing.push({ lineNumber: line.lineNumber, text: clean });
          if (prevRing.length > context) prevRing.shift();
        }
        return true;
      },
      { budgetMs: options?.budgetMs ?? DEFAULT_SEARCH_BUDGET_MS }
    );

    if (hitCount === 0) return 'No matches found';
    const out = [...emitted.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([lineNo, entry]) => `${lineNo}${entry.matched ? ':' : '-'} ${entry.text}`);
    if (byteLimit) {
      out.push(
        `\n[output size limit reached after ${hitCount} matches; refine the pattern or read with offset]`
      );
    } else if (hitLimit) out.push(`\n[${limit} matches limit reached; refine the pattern]`);
    else if (stoppedEarly) out.push('\n[search time budget reached; refine the pattern]');
    return out.join('\n');
  } finally {
    await fh.close().catch(() => {});
  }
}
