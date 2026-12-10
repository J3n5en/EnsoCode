import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type KnownHarnessId = 'pi' | 'agy' | 'cursorSdk';
export type HarnessId = KnownHarnessId | (string & {});

export interface ContextRecoveryBoundary {
  sessionId: string;
  fromHarness: HarnessId;
  toHarness: HarnessId;
  boundaryMessageId: string | null;
  createdAt: number;
  attemptCount: number;
  fromAccount?: string;
  toAccount?: string;
  lastAttemptAt?: number;
}

export interface MarkPendingRecoveryInput {
  sessionId: string;
  fromHarness: HarnessId;
  toHarness: HarnessId;
  boundaryMessageId?: string | null;
  createdAt?: number;
  fromAccount?: string;
  toAccount?: string;
}

export interface RecoveryHistoryMessage {
  id?: string;
  role: string;
  content?: unknown;
  timestamp?: number;
  customType?: string;
}

export interface BoundedRecoveryHistoryOptions {
  /** 保留的最近有效对话消息条数上限，默认 200 */
  maxMessages?: number;
  /** 序列化后恢复上下文的 UTF-8 字节数上限，默认 64 KiB */
  maxBytes?: number;
  /** 若提供且在消息列表中命中对应 id，则只截取到该边界消息（含）为止 */
  boundaryMessageId?: string | null;
}

export interface BoundedRecoveryHistory {
  text: string;
  includedCount: number;
  totalCount: number;
  truncated: boolean;
  byteLength: number;
}

export interface ContextRecoveryPayload {
  boundary: ContextRecoveryBoundary;
  history: BoundedRecoveryHistory;
  promptBlock: string;
}

export interface PrepareRecoveryPayloadOptions extends BoundedRecoveryHistoryOptions {
  /** 指定目标 Harness 过滤；与待恢复记录的 toHarness 不一致时返回 undefined */
  toHarness?: HarnessId;
}

export interface ContextRecoveryStoreOptions {
  /** 可选 JSON 持久化文件路径；不传则仅驻留内存 */
  filePath?: string;
  /** 可选时钟注入，便于测试 */
  now?: () => number;
}

export const DEFAULT_RECOVERY_MAX_MESSAGES = 200;
export const DEFAULT_RECOVERY_MAX_BYTES = 64 * 1024;

const TRUNCATION_HEADER = '...[earlier conversation truncated]...\n\n';
const ENTRY_SEPARATOR = '\n\n';

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const record = block as { type?: unknown; text?: unknown };
    if (record.type === 'text' && typeof record.text === 'string' && record.text) {
      parts.push(record.text);
    }
  }
  return parts.join('\n');
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/** 按 UTF-8 字节上限从尾部安全截断，不劈开多字节字符或 UTF-16 代理对 */
function truncateUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const chars = Array.from(text);
  let usedBytes = 0;
  let startIndex = chars.length;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const chBytes = Buffer.byteLength(chars[i]!, 'utf8');
    if (usedBytes + chBytes > maxBytes) break;
    usedBytes += chBytes;
    startIndex = i;
  }
  return chars.slice(startIndex).join('');
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * 提取当前待发送 user 消息之前的历史消息，避免把本轮用户输入重复塞进恢复上下文。
 */
export function slicePriorHistoryMessages<T extends RecoveryHistoryMessage>(
  messages: readonly T[]
): T[] {
  let splitAt = messages.length;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const role = messages[i]?.role;
    if (role === 'assistant' || role === 'toolResult') {
      splitAt = i + 1;
      break;
    }
    if (role === 'user') {
      splitAt = i;
    }
  }
  return messages.slice(0, splitAt);
}

/**
 * 按条数与 UTF-8 字节双上限截取最近对话历史并序列化为稳定恢复上下文。
 */
export function buildBoundedRecoveryHistory(
  messages: readonly RecoveryHistoryMessage[],
  options?: BoundedRecoveryHistoryOptions
): BoundedRecoveryHistory {
  const maxMessages = normalizeLimit(options?.maxMessages, DEFAULT_RECOVERY_MAX_MESSAGES);
  const maxBytes = normalizeLimit(options?.maxBytes, DEFAULT_RECOVERY_MAX_BYTES);

  let scoped = messages;
  const boundaryId = options?.boundaryMessageId?.trim();
  if (boundaryId) {
    const boundaryIndex = messages.findIndex((msg) => msg.id === boundaryId);
    if (boundaryIndex >= 0) {
      scoped = messages.slice(0, boundaryIndex + 1);
    }
  }

  const formatted: string[] = [];
  for (const msg of scoped) {
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    const text = extractMessageText(msg.content).trim();
    if (!text) continue;
    const speaker = msg.role === 'user' ? 'User' : 'Assistant';
    formatted.push(`${speaker}:\n${text}`);
  }

  const totalCount = formatted.length;
  if (totalCount === 0 || maxMessages === 0 || maxBytes === 0) {
    return {
      text: '',
      includedCount: 0,
      totalCount,
      truncated: totalCount > 0,
      byteLength: 0,
    };
  }

  let truncated = false;
  let candidates = formatted;
  if (candidates.length > maxMessages) {
    candidates = candidates.slice(-maxMessages);
    truncated = true;
  }

  const sepBytes = Buffer.byteLength(ENTRY_SEPARATOR, 'utf8');
  const headerBytes = Buffer.byteLength(TRUNCATION_HEADER, 'utf8');

  const selectFromTail = (budgetBytes: number): string[] => {
    const picked: string[] = [];
    let used = 0;
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const entry = candidates[i]!;
      const entryBytes = Buffer.byteLength(entry, 'utf8');
      const needed = picked.length > 0 ? entryBytes + sepBytes : entryBytes;
      if (used + needed > budgetBytes) break;
      picked.push(entry);
      used += needed;
    }
    picked.reverse();
    return picked;
  };

  let picked: string[];
  if (!truncated) {
    picked = selectFromTail(maxBytes);
    if (picked.length < candidates.length) {
      truncated = true;
    }
  } else {
    picked = [];
  }

  if (truncated) {
    if (maxBytes > headerBytes) {
      const contentBudget = maxBytes - headerBytes;
      picked = selectFromTail(contentBudget);
      if (picked.length === 0) {
        const tailClip = truncateUtf8Tail(candidates[candidates.length - 1]!, contentBudget);
        const text = tailClip ? `${TRUNCATION_HEADER}${tailClip}` : TRUNCATION_HEADER.trimEnd();
        const safeText = truncateUtf8Tail(text, maxBytes);
        return {
          text: safeText,
          includedCount: tailClip ? 1 : 0,
          totalCount,
          truncated: true,
          byteLength: Buffer.byteLength(safeText, 'utf8'),
        };
      }
      const text = `${TRUNCATION_HEADER}${picked.join(ENTRY_SEPARATOR)}`;
      return {
        text,
        includedCount: picked.length,
        totalCount,
        truncated: true,
        byteLength: Buffer.byteLength(text, 'utf8'),
      };
    }

    const tailClip = truncateUtf8Tail(candidates[candidates.length - 1]!, maxBytes);
    return {
      text: tailClip,
      includedCount: tailClip ? 1 : 0,
      totalCount,
      truncated: true,
      byteLength: Buffer.byteLength(tailClip, 'utf8'),
    };
  }

  const text = picked.join(ENTRY_SEPARATOR);
  return {
    text,
    includedCount: picked.length,
    totalCount,
    truncated: false,
    byteLength: Buffer.byteLength(text, 'utf8'),
  };
}

export function formatContextRecoveryBlock(
  boundary: ContextRecoveryBoundary,
  history: BoundedRecoveryHistory
): string {
  if (!history.text) return '';
  const attrs = [
    `from_harness="${escapeXmlAttr(boundary.fromHarness)}"`,
    `to_harness="${escapeXmlAttr(boundary.toHarness)}"`,
    ...(boundary.boundaryMessageId
      ? [`boundary_message_id="${escapeXmlAttr(boundary.boundaryMessageId)}"`]
      : []),
    ...(boundary.fromAccount ? [`from_account="${escapeXmlAttr(boundary.fromAccount)}"`] : []),
    ...(boundary.toAccount ? [`to_account="${escapeXmlAttr(boundary.toAccount)}"`] : []),
    `attempt="${boundary.attemptCount}"`,
  ].join(' ');
  return `<context_recovery ${attrs}>\n${history.text}\n</context_recovery>`;
}

function cloneBoundary(boundary: ContextRecoveryBoundary): ContextRecoveryBoundary {
  return { ...boundary };
}

function parseBoundary(raw: unknown): ContextRecoveryBoundary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.sessionId !== 'string' ||
    !rec.sessionId.trim() ||
    typeof rec.fromHarness !== 'string' ||
    !rec.fromHarness.trim() ||
    typeof rec.toHarness !== 'string' ||
    !rec.toHarness.trim() ||
    typeof rec.createdAt !== 'number' ||
    !Number.isFinite(rec.createdAt) ||
    typeof rec.attemptCount !== 'number' ||
    !Number.isFinite(rec.attemptCount) ||
    rec.attemptCount < 0
  ) {
    return undefined;
  }
  const boundaryMessageId =
    typeof rec.boundaryMessageId === 'string' && rec.boundaryMessageId.trim()
      ? rec.boundaryMessageId
      : null;
  return {
    sessionId: rec.sessionId,
    fromHarness: rec.fromHarness,
    toHarness: rec.toHarness,
    boundaryMessageId,
    createdAt: rec.createdAt,
    attemptCount: Math.floor(rec.attemptCount),
    ...(typeof rec.fromAccount === 'string' && rec.fromAccount
      ? { fromAccount: rec.fromAccount }
      : {}),
    ...(typeof rec.toAccount === 'string' && rec.toAccount ? { toAccount: rec.toAccount } : {}),
    ...(typeof rec.lastAttemptAt === 'number' && Number.isFinite(rec.lastAttemptAt)
      ? { lastAttemptAt: rec.lastAttemptAt }
      : {}),
  };
}

/**
 * 跨 Harness / 跨账号幂等 Context Recovery 存储。
 * 协议：markPending -> preparePayload（未 ack 前可重复重放）-> ack(sessionId, newNativeSessionId) 清除。
 */
export class ContextRecoveryStore {
  private readonly records = new Map<string, ContextRecoveryBoundary>();
  private readonly filePath?: string;
  private readonly now: () => number;

  constructor(options?: ContextRecoveryStoreOptions) {
    this.filePath = options?.filePath;
    this.now = options?.now ?? Date.now;
    if (this.filePath) {
      this.loadFromDisk(this.filePath);
    }
  }

  markPending(input: MarkPendingRecoveryInput): ContextRecoveryBoundary {
    const sessionId = input.sessionId.trim();
    const fromHarness = input.fromHarness.trim();
    const toHarness = input.toHarness.trim();
    if (!sessionId) throw new Error('sessionId must be a non-empty string');
    if (!fromHarness) throw new Error('fromHarness must be a non-empty string');
    if (!toHarness) throw new Error('toHarness must be a non-empty string');

    const boundaryMessageId =
      typeof input.boundaryMessageId === 'string' && input.boundaryMessageId.trim()
        ? input.boundaryMessageId.trim()
        : null;

    const record: ContextRecoveryBoundary = {
      sessionId,
      fromHarness,
      toHarness,
      boundaryMessageId,
      createdAt:
        typeof input.createdAt === 'number' && Number.isFinite(input.createdAt)
          ? input.createdAt
          : this.now(),
      attemptCount: 0,
      ...(input.fromAccount?.trim() ? { fromAccount: input.fromAccount.trim() } : {}),
      ...(input.toAccount?.trim() ? { toAccount: input.toAccount.trim() } : {}),
    };
    this.records.set(sessionId, record);
    this.persistToDisk();
    return cloneBoundary(record);
  }

  getPending(sessionId: string): ContextRecoveryBoundary | undefined {
    const record = this.records.get(sessionId);
    return record ? cloneBoundary(record) : undefined;
  }

  hasPending(sessionId: string): boolean {
    return this.records.has(sessionId);
  }

  listPending(): ContextRecoveryBoundary[] {
    return Array.from(this.records.values(), cloneBoundary);
  }

  /**
   * 幂等准备恢复载荷：在收到有效 ack 前不会清除待恢复记录，支持崩溃/超时/启动失败后重复重放。
   */
  preparePayload(
    sessionId: string,
    messages: readonly RecoveryHistoryMessage[],
    options?: PrepareRecoveryPayloadOptions
  ): ContextRecoveryPayload | undefined {
    const record = this.records.get(sessionId);
    if (!record) return undefined;
    if (options?.toHarness && record.toHarness !== options.toHarness) {
      return undefined;
    }

    const updated: ContextRecoveryBoundary = {
      ...record,
      attemptCount: record.attemptCount + 1,
      lastAttemptAt: this.now(),
    };
    this.records.set(sessionId, updated);
    this.persistToDisk();

    const history = buildBoundedRecoveryHistory(messages, {
      maxMessages: options?.maxMessages,
      maxBytes: options?.maxBytes,
      boundaryMessageId:
        options?.boundaryMessageId !== undefined
          ? options.boundaryMessageId
          : updated.boundaryMessageId,
    });
    const boundary = cloneBoundary(updated);
    return {
      boundary,
      history,
      promptBlock: formatContextRecoveryBlock(boundary, history),
    };
  }

  /**
   * 仅当新 Harness 首轮落盘并拿到非空 native session ID 时清除待恢复记录。
   */
  ack(sessionId: string, newNativeSessionId: string): boolean {
    if (typeof newNativeSessionId !== 'string' || !newNativeSessionId.trim()) {
      return false;
    }
    if (!this.records.has(sessionId)) {
      return false;
    }
    this.records.delete(sessionId);
    this.persistToDisk();
    return true;
  }

  clear(sessionId: string): boolean {
    if (!this.records.delete(sessionId)) return false;
    this.persistToDisk();
    return true;
  }

  private loadFromDisk(filePath: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const entries =
      'pending' in parsed &&
      parsed.pending &&
      typeof parsed.pending === 'object' &&
      !Array.isArray(parsed.pending)
        ? (parsed.pending as Record<string, unknown>)
        : (parsed as Record<string, unknown>);
    for (const [key, raw] of Object.entries(entries)) {
      const boundary = parseBoundary(raw);
      if (boundary && boundary.sessionId === key) {
        this.records.set(key, boundary);
      }
    }
  }

  private persistToDisk(): void {
    if (!this.filePath) return;
    const payload = {
      version: 1,
      pending: Object.fromEntries(this.records.entries()),
    };
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tmp, this.filePath);
    } catch (error) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup errors
      }
      throw error;
    }
  }
}

export function createContextRecoveryStore(
  options?: ContextRecoveryStoreOptions
): ContextRecoveryStore {
  return new ContextRecoveryStore(options);
}
