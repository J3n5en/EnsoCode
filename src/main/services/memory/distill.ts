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

const MESSAGE_SEP = '\n\n';

export function buildTranscript(messages: readonly TranscriptMessage[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    const text = m.text.trim();
    if (!text) continue;
    parts.push(`${m.role === 'user' ? 'User' : 'Assistant'}: ${redactSecrets(text)}`);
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
