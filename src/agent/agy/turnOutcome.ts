import { lstatSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';

const require = createRequire(import.meta.url);
let BetterSqlite3: typeof Database | undefined | null;

function loadSqlite(): typeof Database | undefined {
  if (BetterSqlite3 === null) return undefined;
  if (BetterSqlite3 !== undefined) return BetterSqlite3;
  try {
    BetterSqlite3 = require('better-sqlite3') as typeof Database;
    return BetterSqlite3;
  } catch {
    BetterSqlite3 = null;
    return undefined;
  }
}

/** exa.cortex_pb: CORTEX_STEP_TYPE_ERROR_MESSAGE */
export const AGY_ERROR_STEP_TYPE = 17;
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const API_ERROR_RE =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
const STATUS_ERROR_RE = /((?<![A-Z_])[A-Z_]+|\d{3}) \(code (\d{3})\): (\P{Cc}+)/u;
const QUOTA_EXHAUSTED_RE = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/;
const INVALID_THINKING_SIGNATURE_RE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const INLINE_MEDIA_BUDGET_EXCEEDED_RE = /\bmediaresolve: request inline media budget exceeded\b/;
const INVALID_MEDIA_RE =
  /\breason"?\s*:\s*"?INVALID_MEDIA\b|Unable to process input: the file or media data is empty, corrupted, or malformed/i;
const VALIDATION_REQUIRED_RE = /\breason"?\s*:\s*"?VALIDATION_REQUIRED\b/;
const VALIDATION_URL_RE = /"validation_url"\s*:\s*"(https:\/\/[^"\s]+)"/;
const RESET_DELAY_RE =
  /\b(?:quotaResetDelay|retryDelay)"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)/;
const RESETS_IN_RE = /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/;
const RESET_TIMESTAMP_RE = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/;
const STREAM_IDLE_TIMEOUT_RE = /\brequest failed: stream idle timeout\b/;
const NETWORK_BANNER_RE = /There was a network issue connecting to the server, please try again\./;
const TRANSPORT_DROP_RE =
  /\b(?:stream reading error|request failed: (?:Post|Get) "https?:\/\/[^"\n]{1,512}"): [^\n]{0,256}(?:unexpected EOF|(?<![A-Za-z0-9_])EOF|connection reset by peer|broken pipe|network is unreachable|no such host|TLS handshake timeout|i\/o timeout|context deadline exceeded|connection refused)/;

export type AgyTurnFailureCode =
  | 'QUOTA_EXHAUSTED'
  | 'INVALID_THINKING_SIGNATURE'
  | 'INLINE_MEDIA_BUDGET_EXCEEDED'
  | 'INVALID_MEDIA'
  | 'VALIDATION_REQUIRED'
  | 'STREAM_IDLE_TIMEOUT'
  | 'NETWORK_ERROR'
  | 'UPSTREAM_ERROR';

export interface AgyTurnOutcomeDiagnosis {
  code: AgyTurnFailureCode;
  message: string;
  /** 会话历史已永久损坏（如非法 thinking 签名或坏媒体）：宿主应废弃该 agy sessionId，下一轮建新会话重放上下文 */
  brokenSession: boolean;
}

export class AgyTurnOutcomeError extends Error {
  readonly code: AgyTurnFailureCode;
  readonly brokenSession: boolean;

  constructor(diagnosis: AgyTurnOutcomeDiagnosis) {
    super(diagnosis.message);
    this.name = 'AgyTurnOutcomeError';
    this.code = diagnosis.code;
    this.brokenSession = diagnosis.brokenSession;
  }
}

/** 从启动参数提取 `--gemini-dir` 对应的 `antigravity-cli` 目录；未传时回落到 `~/.gemini/antigravity-cli`。 */
export function resolveAgyCliDirFromArgs(args: readonly string[], homeDir = os.homedir()): string {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg.startsWith('--gemini-dir=')) {
      const dir = arg.slice('--gemini-dir='.length).trim();
      if (dir) return path.join(dir, 'antigravity-cli');
    }
    if (arg === '--gemini-dir') {
      const next = (args[i + 1] ?? '').trim();
      if (next) return path.join(next, 'antigravity-cli');
    }
  }
  return path.join(homeDir, '.gemini', 'antigravity-cli');
}

function resolveSafeConversationDbPath(cliDir: string, sessionId: string): string | undefined {
  if (!cliDir || !SAFE_SESSION_ID.test(sessionId)) return undefined;
  let realCliDir: string;
  try {
    realCliDir = realpathSync(cliDir);
  } catch {
    return undefined;
  }
  const convDir = path.join(realCliDir, 'conversations');
  const dbPath = path.join(convDir, `${sessionId}.db`);
  try {
    const convStat = lstatSync(convDir);
    if (convStat.isSymbolicLink() || !convStat.isDirectory()) return undefined;
    const dbStat = lstatSync(dbPath);
    if (dbStat.isSymbolicLink() || !dbStat.isFile()) return undefined;
    return realpathSync(dbPath) === dbPath ? dbPath : undefined;
  } catch {
    return undefined;
  }
}

function withReadonlyStepsDb<T>(
  cliDir: string,
  sessionId: string,
  fn: (db: Database.Database) => T
): T | undefined {
  const Sqlite = loadSqlite();
  if (!Sqlite) return undefined;
  const dbPath = resolveSafeConversationDbPath(cliDir, sessionId);
  if (!dbPath) return undefined;
  let db: Database.Database | undefined;
  try {
    db = new Sqlite(dbPath, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 100');
    const hasSteps = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
      .get();
    if (!hasSteps) return undefined;
    return fn(db);
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

/** 发送 prompt 前记录当前 `<sessionId>.db` 的最大 step 序号（库尚未落盘时记为 -1）。 */
export function snapshotAgyStepBaseline(cliDir: string, sessionId: string): number {
  const idx = withReadonlyStepsDb(cliDir, sessionId, (db) => {
    const row = db.prepare('SELECT max(idx) AS idx FROM steps').get() as
      | { idx?: unknown }
      | undefined;
    return typeof row?.idx === 'number' ? row.idx : -1;
  });
  return idx ?? -1;
}

function extractResetHint(text: string): string | undefined {
  const delay = RESETS_IN_RE.exec(text)?.[1] ?? RESET_DELAY_RE.exec(text)?.[1];
  if (delay) return `resets in ${delay}`;
  const ts = RESET_TIMESTAMP_RE.exec(text)?.[1];
  if (ts && !Number.isNaN(Date.parse(ts))) return `resets at ${ts}`;
  return undefined;
}

/** 纯函数分类器：解析 `ERROR_STEP_TYPE (17)` 的原始 payload 文本，提取可读错误与会话损坏标记。 */
export function classifyAgyErrorStepPayload(
  rawText: string,
  hasStreamedReply = false
): AgyTurnOutcomeDiagnosis | undefined {
  if (INVALID_THINKING_SIGNATURE_RE.test(rawText)) {
    return {
      code: 'INVALID_THINKING_SIGNATURE',
      brokenSession: true,
      message:
        'Antigravity saved conversation has an incompatible thinking block signature and has been reset. Send your message again to continue in a fresh session with your conversation history.',
    };
  }
  if (INLINE_MEDIA_BUDGET_EXCEEDED_RE.test(rawText)) {
    return {
      code: 'INLINE_MEDIA_BUDGET_EXCEEDED',
      brokenSession: true,
      message:
        'Antigravity saved conversation exceeded its inline media budget and has been reset. Send your message again to continue in a fresh session.',
    };
  }
  if (INVALID_MEDIA_RE.test(rawText)) {
    return {
      code: 'INVALID_MEDIA',
      brokenSession: true,
      message:
        'Antigravity saved conversation contains empty or corrupted media and has been reset. Send your message again to continue in a fresh session.',
    };
  }
  if (VALIDATION_REQUIRED_RE.test(rawText)) {
    const url = VALIDATION_URL_RE.exec(rawText)?.[1];
    return {
      code: 'VALIDATION_REQUIRED',
      brokenSession: false,
      message: url
        ? `Google requires account verification before using Antigravity: ${url}`
        : 'Google requires account verification before using Antigravity. Complete verification and retry.',
    };
  }

  const apiMatch = API_ERROR_RE.exec(rawText);
  const statusMatch = apiMatch ? null : STATUS_ERROR_RE.exec(rawText);
  const httpCode = apiMatch?.[1] ?? statusMatch?.[2];
  const apiMessage = (apiMatch?.[2] ?? statusMatch?.[3])?.trim();
  const statusName = (apiMatch?.[3] ?? statusMatch?.[1])?.trim();

  if (
    QUOTA_EXHAUSTED_RE.test(rawText) ||
    httpCode === '429' ||
    statusName === 'RESOURCE_EXHAUSTED'
  ) {
    const reset = extractResetHint(rawText);
    const suffix = reset ? ` (${reset})` : '';
    const detail = apiMessage ? `: ${apiMessage}` : '.';
    return {
      code: 'QUOTA_EXHAUSTED',
      brokenSession: false,
      message: `Antigravity quota or rate limit reached${suffix}${detail}`,
    };
  }

  if (STREAM_IDLE_TIMEOUT_RE.test(rawText)) {
    return {
      code: 'STREAM_IDLE_TIMEOUT',
      brokenSession: false,
      message:
        'Antigravity upstream stream timed out waiting for a model response. Retry this turn.',
    };
  }
  if (NETWORK_BANNER_RE.test(rawText) || TRANSPORT_DROP_RE.test(rawText)) {
    return {
      code: 'NETWORK_ERROR',
      brokenSession: false,
      message:
        'Antigravity lost its network connection to the upstream model server. Retry this turn.',
    };
  }

  if (apiMessage) {
    const label = statusName ? `${statusName}${httpCode ? ` (${httpCode})` : ''}` : httpCode;
    return {
      code: 'UPSTREAM_ERROR',
      brokenSession: false,
      message: label ? `Antigravity upstream error [${label}]: ${apiMessage}` : apiMessage,
    };
  }

  if (!hasStreamedReply) {
    return {
      code: 'UPSTREAM_ERROR',
      brokenSession: false,
      message: 'Antigravity stopped this turn due to an upstream error.',
    };
  }
  return undefined;
}

/**
 * agy 遇到上游 429、非法 thinking 签名、坏媒体或网络断流时，常在 ACP 层以 `end_turn` 正常结束，
 * 但会在 `<sessionId>.db` 末尾写入一条 `step_type = 17` (`ERROR_MESSAGE`)。
 * 只读检查本轮新增的最后一步；若非错误步或库不可读，返回 undefined 不影响任何正常回合。
 */
export function diagnoseAgyTurnOutcome(input: {
  cliDir: string;
  sessionId: string;
  baselineIdx: number;
  hasStreamedReply: boolean;
}): AgyTurnOutcomeDiagnosis | undefined {
  return withReadonlyStepsDb(input.cliDir, input.sessionId, (db) => {
    const row = db
      .prepare(
        'SELECT idx, step_type AS type, substr(step_payload, 1, ?) AS payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1'
      )
      .get(MAX_ERROR_PAYLOAD_BYTES, input.baselineIdx) as
      | { idx?: unknown; type?: unknown; payload?: unknown }
      | undefined;
    if (!row || row.type !== AGY_ERROR_STEP_TYPE) return undefined;
    const bytes =
      row.payload instanceof Uint8Array
        ? row.payload
        : Buffer.isBuffer(row.payload)
          ? row.payload
          : undefined;
    const text = bytes ? new TextDecoder('utf-8', { fatal: false }).decode(bytes) : '';
    return classifyAgyErrorStepPayload(text, input.hasStreamedReply);
  });
}
