import { redactSecrets } from '@shared/redactSecrets';
import { humanMessagesOf, isDelegatedOpening } from './humanText';

export interface ArchiveFileYear {
  startedAt: number;
  endedAt: number;
  assistantMessages: number;
  toolCounts: Record<string, number>;
}

/** 单个会话 jsonl 里年度总结用得到的部分，按文件缓存 */
export interface ArchiveFile {
  sessionId: string;
  cwd: string;
  /** 父代理、群聊或例行任务发起的会话：除了转来的群消息，没有用户自己说的话 */
  delegated: boolean;
  years: Record<string, ArchiveFileYear>;
  /** 只含用户自己打的字，已脱敏并剥离代码块 */
  utterances: Array<{
    ts: number;
    text: string;
    rawLength: number;
    groupSeq?: string;
    /** 说完这句到下一条 user 消息之间调用了多少次工具 */
    toolCalls: number;
  }>;
}

export const MAX_SNIPPET_CHARS = 220;
const FENCED_CODE_RE = /```[\s\S]*?```/g;
const INLINE_CODE_LONG_RE = /`[^`]{40,}`/g;
const XML_TAG_BLOCK_RE =
  /<(?:system|context|attachment|file_content)[^>]*>[\s\S]*?<\/(?:system|context|attachment|file_content)>/gi;

/** 清理对话正文：剥离代码块、长行内代码、系统包裹块，并统一过 redactSecrets 脱敏 */
export function sanitizeConversationText(raw: string, maxChars = MAX_SNIPPET_CHARS): string {
  const cleaned = redactSecrets(
    raw
      .replace(XML_TAG_BLOCK_RE, ' ')
      .replace(FENCED_CODE_RE, ' [code] ')
      .replace(INLINE_CODE_LONG_RE, ' [code] ')
      .replace(/\s+/g, ' ')
      .trim()
  );
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

export interface SessionMessage {
  role: unknown;
  content: unknown;
  ts: number | null;
}

/** 工具输出占了会话原文的绝大部分，年度总结用不到，看行首就跳过，不做 JSON.parse */
function isSkippableLine(line: string): boolean {
  return line.startsWith('{"type":"custom') || line.slice(0, 400).includes('"role":"toolResult"');
}

/** 逐行读 pi 会话 jsonl；坏行跳过 */
export function readSessionLines(
  raw: string,
  on: {
    header?: (entry: Record<string, unknown>) => void;
    message: (message: SessionMessage) => void;
  }
): void {
  for (const line of raw.split('\n')) {
    if (!line.trim() || isSkippableLine(line)) continue;
    let entry: Record<string, unknown> | null;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type === 'session') {
      on.header?.(entry);
      continue;
    }
    if (entry.type !== 'message' || !entry.message || typeof entry.message !== 'object') continue;
    const message = entry.message as Record<string, unknown>;
    on.message({ role: message.role, content: message.content, ts: entryTs(entry, message) });
  }
}

function entryTs(entry: Record<string, unknown>, message: Record<string, unknown>): number | null {
  if (typeof message.timestamp === 'number' && Number.isFinite(message.timestamp)) {
    return message.timestamp;
  }
  if (typeof entry.timestamp === 'string') {
    const parsed = Date.parse(entry.timestamp);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function contentBlocks(content: unknown): Record<string, unknown>[] {
  return Array.isArray(content) ? content.filter((b) => b && typeof b === 'object') : [];
}

export function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  return contentBlocks(content)
    .flatMap((b) => (b.type === 'text' && typeof b.text === 'string' ? [b.text] : []))
    .join('\n');
}

function extractToolNames(content: unknown): string[] {
  return contentBlocks(content).flatMap((b) =>
    (b.type === 'toolCall' || b.type === 'tool_use') && typeof b.name === 'string' && b.name
      ? [b.name]
      : []
  );
}

export function isLateNight(ts: number): boolean {
  const h = new Date(ts).getHours();
  return h >= 22 || h < 5;
}

export function parseArchiveFile(fileName: string, raw: string): ArchiveFile {
  const out: ArchiveFile = {
    sessionId: fileName.replace(/\.jsonl$/, ''),
    cwd: '',
    // coworker / 子代理会话的文件名规则见 sessionFileCleanup
    delegated: fileName.includes('__cw-'),
    years: {},
    utterances: [],
  };
  let sawUser = false;
  /** 当前这一轮由哪句话引出；系统通知引出的轮次不归给用户 */
  let asked: ArchiveFile['utterances'][number] | null = null;

  readSessionLines(raw, {
    header: (entry) => {
      if (typeof entry.id === 'string' && entry.id) out.sessionId = entry.id;
      if (typeof entry.cwd === 'string') out.cwd = entry.cwd;
    },
    message: ({ role, content, ts }) => {
      if (role === 'user' && !sawUser) {
        sawUser = true;
        if (isDelegatedOpening(extractTextContent(content))) out.delegated = true;
      }
      if (role === 'user') asked = null;
      if (ts === null || (role !== 'user' && role !== 'assistant')) return;

      const key = String(new Date(ts).getFullYear());
      out.years[key] ??= {
        startedAt: ts,
        endedAt: ts,
        assistantMessages: 0,
        toolCounts: {},
      };
      const year = out.years[key];
      year.startedAt = Math.min(year.startedAt, ts);
      year.endedAt = Math.max(year.endedAt, ts);

      if (role === 'assistant') {
        year.assistantMessages += 1;
        for (const name of extractToolNames(content)) {
          year.toolCounts[name] = (year.toolCounts[name] ?? 0) + 1;
          if (asked) asked.toolCalls += 1;
        }
        return;
      }
      for (const typed of humanMessagesOf(extractTextContent(content), out.delegated)) {
        const text = sanitizeConversationText(typed.text);
        if (!text || text === '[code]') continue;
        const { groupSeq } = typed;
        asked = {
          ts,
          text,
          rawLength: typed.text.length,
          toolCalls: 0,
          ...(groupSeq ? { groupSeq } : {}),
        };
        out.utterances.push(asked);
      }
    },
  });
  return out;
}
