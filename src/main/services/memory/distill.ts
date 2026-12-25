import { redactSecrets as sharedRedactSecrets } from '@shared/redactSecrets';

/**
 * 记忆整理共享纯逻辑与类型（零 SQLite / 本地模型依赖）。
 * 供 Memory v2（Dreaming / v1 迁移）、Bot、秘书与 Agent IPC 复用。
 */

export interface CompleteMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface CompleteOptions {
  maxTokens?: number;
  stage?: 'extract' | 'consolidate';
  signal?: AbortSignal;
  /** 可选原生多轮消息数组（append-only 前缀稳定，便于命中各厂商 Prompt Cache） */
  messages?: readonly CompleteMessage[];
  /** 可选缓存会话 ID（透传到 pi-ai sessionId，启用会话级缓存路由） */
  cacheSessionId?: string;
  /** 可选 Prompt Cache 保留档（多轮整理推荐 'short'，5 分钟热缓存） */
  cacheRetention?: 'none' | 'short' | 'long';
}

export type Complete = ((
  systemPrompt: string,
  userText: string,
  options?: CompleteOptions
) => Promise<string>) & {
  searchTimeoutMs?: number;
};

export interface TranscriptMessage {
  role: 'user' | 'assistant';
  text: string;
  entryId?: string;
  /** 源消息的 ISO-8601 时间戳，用于把相对时间表述锚定为明确绝对日期 */
  timestamp?: string;
}

export interface DistillBatchMember {
  sessionId: string;
  sessionFile: string;
  fromEntryId?: string;
  toEntryId?: string;
  endedAt: string;
}

export interface DistillPayload {
  sessionId: string;
  language?: string;
  sessionFile: string;
  projectId: string | null;
  botId?: string;
  chatId?: string;
  fromEntryId?: string;
  toEntryId?: string;
  sessions?: DistillBatchMember[];
}

export type DistillStatus = 'pending' | 'running' | 'done' | 'failed';

export interface DistillNote {
  kind: 'low_importance' | 'candidates_found' | 'deduplicated' | 'rejected';
  title: string | null;
  detail: string;
}

export interface DistillJob {
  id: number;
  fingerprint: string;
  payload: DistillPayload;
  status: DistillStatus;
  attempts: number;
  total: number;
  done: number;
  failed: number;
  error: string | null;
  notes: DistillNote[];
  createdAt: string;
  updatedAt: string;
}

export function redactSecrets(text: string): string {
  return sharedRedactSecrets(text);
}

const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * 将源消息时间戳归一化为 ISO-8601 字符串：
 * - 已带时区偏移的合法 ISO 字符串原样保留（保留用户当地日期锚点，避免跨日错位）；
 * - 合法日期串或正整数毫秒 epoch 转为标准 UTC ISO 字符串；
 * - 脏输入返回 undefined。
 */
export function normalizeMessageTimestamp(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) return undefined;
    return ISO_DATETIME_RE.test(trimmed) ? trimmed : new Date(ms).toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  }
  return undefined;
}

/**
 * 会话条目落盘的都是 UTC 时间：换成用户当地时间并带偏移，模型直接取日期部分就是用户说话那天，
 * 否则东八区凌晨说的「今天」会记成前一天。已带偏移的原样返回。
 */
export function toLocalIsoTimestamp(iso: string): string {
  const date = new Date(iso);
  const offset = -date.getTimezoneOffset();
  if (!iso.endsWith('Z') || !offset) return iso;
  const pad = (value: number) => String(Math.floor(value)).padStart(2, '0');
  const local = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 19);
  const minutes = Math.abs(offset);
  return `${local}${offset > 0 ? '+' : '-'}${pad(minutes / 60)}:${pad(minutes % 60)}`;
}

export const MEMORY_TEMPORAL_ANCHORING_GUIDANCE =
  'Each transcript turn may carry an ISO-8601 source message timestamp prefix (e.g. `[2026-05-10T14:30:00.000Z] User: ...`). Whenever a message uses relative time expressions ("today", "tomorrow", "yesterday", "next week", "last Friday", "今天", "明天", "昨天", "下周"), resolve them into explicit absolute dates (YYYY-MM-DD) or date ranges anchored to that source message timestamp. Never store unanchored relative time expressions in extracted memories.';

const MESSAGE_SEP = '\n\n';

export function buildTranscript(messages: readonly TranscriptMessage[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    const text = m.text.trim();
    if (!text) continue;
    const ts = normalizeMessageTimestamp(m.timestamp);
    const prefix = ts ? `[${ts}] ` : '';
    parts.push(`${prefix}${m.role === 'user' ? 'User' : 'Assistant'}: ${redactSecrets(text)}`);
  }
  return parts.join(MESSAGE_SEP);
}

// ---------------------------------------------------------------------------
// 容错 JSON 解析（剥离思考块、代码围栏、尾逗号与截断补齐）
// ---------------------------------------------------------------------------

function stripThinkAndFences(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/```(?:json)?/gi, '')
    .trim();
}

function sliceBalanced(text: string, open: string, close: string): string | null {
  const start = text.indexOf(open);
  if (start < 0) return null;
  const end = text.lastIndexOf(close);
  return end > start ? text.slice(start, end + 1) : text.slice(start);
}

const stripTrailingCommas = (t: string) => t.replace(/,\s*([}\]])/g, '$1');

function closeTruncated(t: string): string {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const ch of t) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') stack.pop();
  }
  let out = t;
  if (inString) out += '"';
  out = out.replace(/("(?:[^"\\]|\\.)*")\s*:?\s*$/, (_m, key: string) => `${key}: null`);
  out = out.replace(/,\s*$/, '');
  while (stack.length) out += stack.pop();
  return out;
}

function parseSlicedJson(text: string): unknown {
  const brace = text.indexOf('{');
  const bracket = text.indexOf('[');
  const sliced =
    bracket >= 0 && (brace < 0 || bracket < brace)
      ? sliceBalanced(text, '[', ']')
      : sliceBalanced(text, '{', '}');
  if (sliced === null) return undefined;
  const attempts = [
    sliced,
    stripTrailingCommas(sliced),
    stripTrailingCommas(closeTruncated(sliced)),
  ];
  for (const t of attempts) {
    try {
      return JSON.parse(t);
    } catch {
      /* 尝试下一种 */
    }
  }
  return undefined;
}

export function looseParse(raw: string): unknown {
  for (const text of [stripThinkAndFences(raw), raw.replace(/```(?:json)?/gi, '').trim()]) {
    const parsed = parseSlicedJson(text);
    if (parsed !== undefined) return parsed;
  }
  return null;
}
