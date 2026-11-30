export const TASK_LOG_URI_SCHEME = 'enso-task-log://';
export const TASK_ID_RE = /^task-\d+-[0-9a-z]+$/;
export const TASK_LOG_FILENAME_RE = /^(task-\d+-[0-9a-z]+)\.log$/;

/** 单次分页读取的默认/最大字节数 */
export const TASK_LOG_DEFAULT_CHUNK_BYTES = 128 * 1024;
export const TASK_LOG_MAX_CHUNK_BYTES = 512 * 1024;
/** 超过此体积且从非零偏移切入时不扫全文计行号，避免 256MB 日志全盘扫描 */
export const TASK_LOG_EXACT_LINE_COUNT_MAX_BYTES = 4 * 1024 * 1024;
/** 磁盘日志触达 logMaxBytes 时由 BackgroundTaskManager 写入的截断标记前缀 */
export const TASK_LOG_CAPPED_MARKER_PREFIX = '[log truncated: reached ';

export const TASK_LOG_SEARCH_DEFAULT_LIMIT = 200;
export const TASK_LOG_SEARCH_MAX_LIMIT = 500;
export const TASK_LOG_SEARCH_MAX_QUERY_CHARS = 500;
export const TASK_LOG_SEARCH_PREVIEW_CHARS = 500;

/** 模型侧读取任务日志的授权结果：拒绝时 error 直接作为工具报错给模型 */
export type TaskLogAccess = { ok: true; path: string } | { ok: false; error: string };

export type TaskLogReadMode = 'tail' | 'forward' | 'backward';

export interface TaskLogReadRequest {
  taskId: string;
  mode: TaskLogReadMode;
  /** forward 时为起始字节偏移，backward 时为结束字节偏移，tail 时忽略 */
  offset?: number;
  /** 期望读取的最大字节数，Main 夹到 [1, TASK_LOG_MAX_CHUNK_BYTES] */
  maxBytes?: number;
}

export type TaskLogReadError = 'invalid-task-id' | 'not-found' | 'unavailable';

export type TaskLogReadResult =
  | {
      ok: true;
      taskId: string;
      text: string;
      startOffset: number;
      endOffset: number;
      fileSize: number;
      hasMoreBefore: boolean;
      hasMoreAfter: boolean;
      /** startOffset === 0 时为 1；小文件精确计算；大文件从中部/尾部切入时为 null */
      startLine: number | null;
      capped: boolean;
    }
  | { ok: false; error: TaskLogReadError };

export interface TaskLogSearchRequest {
  taskId: string;
  query: string;
  regex?: boolean;
  ignoreCase?: boolean;
  limit?: number;
}

export interface TaskLogSearchMatch {
  byteOffset: number;
  lineNumber: number;
  preview: string;
}

export type TaskLogSearchError = 'invalid-task-id' | 'invalid-query' | 'not-found' | 'unavailable';

export type TaskLogSearchResult =
  | {
      ok: true;
      taskId: string;
      matches: TaskLogSearchMatch[];
      truncated: boolean;
      fileSize: number;
    }
  | { ok: false; error: TaskLogSearchError };

export function isValidTaskId(value: unknown): value is string {
  return typeof value === 'string' && TASK_ID_RE.test(value);
}

export function taskLogUri(taskId: string): string {
  return `${TASK_LOG_URI_SCHEME}${taskId}`;
}

/** 解析模型传入的 enso-task-log://<taskId>（兼容前导 @ 和空白） */
export function parseTaskLogUri(value: string): string | undefined {
  let trimmed = value.trim();
  if (trimmed.startsWith('@')) trimmed = trimmed.slice(1);
  if (!trimmed.startsWith(TASK_LOG_URI_SCHEME)) return undefined;
  const id = trimmed.slice(TASK_LOG_URI_SCHEME.length).split(/[\s?#]/)[0] ?? '';
  return isValidTaskId(id) ? id : undefined;
}

/**
 * 给模型看的日志地址：同时给出 enso-task-log://<taskId>（本地/SSH 均可用 read/grep）
 * 与本机路径（仅本地给出，允许模型按需用 bash/awk/jq 处理）。
 */
export function formatTaskLogReference(taskId: string, logPath?: string): string {
  const uri = taskLogUri(taskId);
  const local = logPath?.trim();
  return local ? `${uri} (${local})` : uri;
}

const LOG_URI_IN_TEXT = /enso-task-log:\/\/(task-\d+-[0-9a-z]+)\b/;
const LOG_PATH_IN_TEXT =
  /(?:read (?:\/|[A-Za-z]:[\\/]).+?[/\\](task-\d+-[0-9a-z]+)\.log for the complete log|Full log: (?:\/|[A-Za-z]:[\\/])\S+?[/\\](task-\d+-[0-9a-z]+)\.log|Log: (?:\/|[A-Za-z]:[\\/])\S+?[/\\](task-\d+-[0-9a-z]+)\.log)/;

/** 从完成通知或历史回执文本里提取 taskId（兼容新 URI 与旧磁盘路径） */
export function extractTaskIdFromLogText(text: string): string | null {
  const uriMatch = LOG_URI_IN_TEXT.exec(text);
  if (uriMatch?.[1] && isValidTaskId(uriMatch[1])) return uriMatch[1];
  const pathMatch = LOG_PATH_IN_TEXT.exec(text);
  const legacyId = pathMatch?.slice(1).find(Boolean);
  return legacyId && isValidTaskId(legacyId) ? legacyId : null;
}

function utf8LeadLength(lead: number): number {
  if ((lead & 0x80) === 0) return 1;
  if ((lead & 0xe0) === 0xc0) return 2;
  if ((lead & 0xf0) === 0xe0) return 3;
  if ((lead & 0xf8) === 0xf0) return 4;
  return 1;
}

/**
 * 把从 [readStart, readStart + bytes.length) 读到的原始字节对齐到合法 UTF-8 与行边界。
 * 保证：
 * 1. 不劈开多字节 UTF-8 字符；
 * 2. tail/backward 且非文件头时跳过首个残行，forward 且非文件尾时裁掉末尾残行；
 * 3. 单行超出整块时退回 UTF-8 边界硬切，保证恒有前进量、不死循环。
 */
export function alignTaskLogSlice(
  bytes: Uint8Array,
  readStart: number,
  fileSize: number,
  mode: TaskLogReadMode
): { startOffset: number; endOffset: number; slice: Uint8Array } {
  const len = bytes.length;
  if (len === 0) return { startOffset: readStart, endOffset: readStart, slice: bytes };

  let start = 0;
  if (readStart > 0) {
    let skipped = 0;
    while (start < len && skipped < 3 && (bytes[start] & 0xc0) === 0x80) {
      start += 1;
      skipped += 1;
    }
  }

  let end = len;
  if (readStart + len < fileSize && end > start) {
    let leadPos = end - 1;
    let back = 0;
    while (leadPos > start && back < 3 && (bytes[leadPos] & 0xc0) === 0x80) {
      leadPos -= 1;
      back += 1;
    }
    const lead = bytes[leadPos];
    if ((lead & 0xc0) !== 0x80) {
      const expected = utf8LeadLength(lead);
      if (leadPos + expected > end) end = leadPos;
    }
  }

  if (mode === 'tail' || mode === 'backward') {
    if (readStart + start > 0) {
      const firstNl = bytes.indexOf(0x0a, start);
      if (firstNl !== -1 && firstNl + 1 < end) start = firstNl + 1;
    }
  } else if (readStart + end < fileSize) {
    let lastNl = -1;
    for (let i = end - 1; i >= start; i -= 1) {
      if (bytes[i] === 0x0a) {
        lastNl = i;
        break;
      }
    }
    if (lastNl !== -1 && lastNl + 1 > start) end = lastNl + 1;
  }

  if (end < start) end = start;
  return {
    startOffset: readStart + start,
    endOffset: readStart + end,
    slice: bytes.subarray(start, end),
  };
}

/**
 * 按终端覆写语义折叠裸 `\r`（先统一 `\r\n` → `\n`）：
 * 同一行出现多次 `\r` 时保留最后一个非空覆写片段，行尾孤立 `\r` 不抹空整行。
 */
export function collapseCarriageReturns(text: string): string {
  if (!text.includes('\r')) return text;
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.includes('\r')) return normalized;
  return normalized
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line;
      const parts = line.split('\r');
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (parts[i].length > 0) return parts[i];
      }
      return '';
    })
    .join('\n');
}
