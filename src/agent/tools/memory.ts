import { randomUUID } from 'node:crypto';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { ChildSessionIdentity } from '@shared/builtinAgents';
import {
  MEMORY_CAPTURE_SPACES,
  MEMORY_SEARCH_MAX_LIMIT,
  MEMORY_SEARCH_SPACES,
} from '@shared/memory/toolParams';
import { MEMORY_V2_CATEGORIES, MEMORY_V2_STATUSES } from '@shared/memory/v2';
import type { MemoryOp, SessionIdentity } from '@shared/types/agent';

export interface MemoryInvokeRequest<Op extends string = MemoryOp> {
  identity: SessionIdentity | ChildSessionIdentity;
  requestId: string;
  op: Op;
  params: unknown;
}

export interface MemoryInvokeResult {
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

interface Pending {
  resolve(result: unknown): void;
  reject(error: Error): void;
  cancel(error: Error): void;
}

// Memory v2 零冷启动、纯本地文件与内存 BM25F 索引，10s 超时仅作 IPC 兜底；秘书慢操作按 op 传更长的上限
const MEMORY_TOOL_TIMEOUT_MS = 10_000;
const CANCELLED_MEMORY = 256;

/**
 * 等 Main 回包超时：只说明 worker 不再等，Main 那边可能还在做，不是被拒绝。
 * 文案以 `still-running:` 开头，界面按这个码和真正的拒绝分开显示。
 */
export class ActionTimeoutError extends Error {
  constructor(
    readonly label: string,
    readonly op: string,
    readonly waitMs: number
  ) {
    super(
      `still-running: ${label} ${op} got no answer within ${Math.round(waitMs / 1000)}s; ` +
        'the action may still be in progress. Check its result before retrying.'
    );
    this.name = 'ActionTimeoutError';
  }
}

/**
 * worker ↔ Main 的挂起调用表（同 BrowserInvoker 范式）。记忆、委派、秘书工具各用一个实例，
 * 请求经各自的 `*-invoke` 事件上抛，结果经 `*-result` 命令回落；abort / 超时 / shutdown 全部 fail-closed。
 * label 是报错里的动作名，按实例区分。
 */
export class MemoryInvoker<Op extends string = MemoryOp> {
  private readonly pending = new Map<string, Pending>();
  private readonly cancelled = new Set<string>();
  private readonly label: string;

  constructor(
    private readonly identity: SessionIdentity | ChildSessionIdentity,
    private readonly emit: (request: MemoryInvokeRequest<Op>) => void,
    private readonly options: { timeoutMs?: number; label?: string } = {}
  ) {
    this.label = options.label ?? 'Memory action';
  }

  /** timeoutMs 给秘书工具按 op 传：慢操作与自造工具的上限远长于默认值 */
  invoke(op: Op, params: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(new Error(`${this.label} aborted`));
    const requestId = randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const waitMs = timeoutMs ?? this.options.timeoutMs ?? MEMORY_TOOL_TIMEOUT_MS;
    const timer = setTimeout(
      () => settle(new ActionTimeoutError(this.label, op, waitMs), true),
      waitMs
    );
    const onAbort = () => settle(new Error(`${this.label} aborted`), true);
    const settle = (outcome: unknown, cancelled = false) => {
      if (!this.pending.delete(requestId)) return;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (cancelled) this.markCancelled(requestId);
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };
    this.pending.set(requestId, {
      resolve: settle,
      reject: settle,
      cancel: (error) => settle(error, true),
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      this.emit({ identity: this.identity, requestId, op, params });
    } catch (error) {
      settle(error instanceof Error ? error : new Error(String(error)));
    }
    return promise;
  }

  /** Main 回落；未知 requestId 返回 false（已超时 / 已取消）。 */
  resolve(result: MemoryInvokeResult): boolean {
    const entry = this.pending.get(result.requestId);
    if (!entry) return false;
    if (result.ok) entry.resolve(result.result);
    else entry.reject(new Error(result.error || `${this.label} failed`));
    return true;
  }

  /** 回落时找不到挂起项：是否因为本端已超时 / 中止 / 取消（迟到的回包，不是协议错误） */
  wasCancelled(requestId: string): boolean {
    return this.cancelled.delete(requestId);
  }

  private markCancelled(requestId: string): void {
    this.cancelled.add(requestId);
    if (this.cancelled.size > CANCELLED_MEMORY) {
      this.cancelled.delete(this.cancelled.values().next().value as string);
    }
  }

  cancelAll(reason = `${this.label} cancelled`): void {
    for (const entry of [...this.pending.values()]) entry.cancel(new Error(reason));
  }

  get pendingCount(): number {
    return this.pending.size;
  }
}

const schema = (
  properties: Record<string, unknown>,
  required: string[]
): ToolDefinition['parameters'] =>
  ({
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  }) as unknown as ToolDefinition['parameters'];

const textResult = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  details: undefined,
});

const asRecord = (raw: unknown): Record<string, unknown> => {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { ...(parsed as Record<string, unknown>) };
        }
      } catch {}
    }
    return {};
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
};

const trimStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

const asClampedInt = (v: unknown, min: number, max: number): number | undefined => {
  const n =
    typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v.trim()) : Number.NaN;
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : undefined;
};

const asStringArray = (v: unknown): string[] | undefined => {
  let list: unknown = v;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith('[')) {
      try {
        list = JSON.parse(trimmed);
      } catch {
        list = trimmed.split(/[,，]/);
      }
    } else {
      list = trimmed.split(/[,，]/);
    }
  }
  if (!Array.isArray(list)) return undefined;
  const cleaned = [...new Set(list.map((item) => String(item).trim()).filter(Boolean))];
  return cleaned.length > 0 ? cleaned : undefined;
};

const inEnum = (value: string | undefined, allowed: readonly string[]): string | undefined =>
  value && allowed.includes(value) ? value : undefined;

const normalizeReadParams = (raw: unknown, secretary: boolean): Record<string, unknown> => {
  const o = asRecord(raw);
  const path = trimStr(o.path) ?? trimStr(o.topic);
  const spaceId = inEnum(trimStr(o.spaceId) ?? trimStr(o.space), MEMORY_SEARCH_SPACES);
  const projectId = secretary ? trimStr(o.projectId) : undefined;
  const offset = asClampedInt(o.offset, 0, Number.MAX_SAFE_INTEGER);
  const heading = trimStr(o.heading);
  return {
    ...(path ? { path } : {}),
    ...(spaceId ? { spaceId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(heading ? { heading } : {}),
  };
};

const normalizeSearchParams = (raw: unknown, secretary: boolean): Record<string, unknown> => {
  const o = asRecord(raw);
  const query = trimStr(o.query) ?? trimStr(o.q);
  const spaceId = inEnum(trimStr(o.spaceId) ?? trimStr(o.space), MEMORY_SEARCH_SPACES);
  const projectId = secretary ? trimStr(o.projectId) : undefined;
  const limit = asClampedInt(o.limit, 1, MEMORY_SEARCH_MAX_LIMIT);
  const category = inEnum(trimStr(o.category)?.toLowerCase(), MEMORY_V2_CATEGORIES);
  const updatedAfter = trimStr(o.updatedAfter) ?? trimStr(o.after);
  const updatedBefore = trimStr(o.updatedBefore) ?? trimStr(o.before);
  return {
    ...(query ? { query } : {}),
    ...(spaceId ? { spaceId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(category ? { category } : {}),
    ...(updatedAfter ? { updatedAfter } : {}),
    ...(updatedBefore ? { updatedBefore } : {}),
  };
};

const MEMORY_WRITE_SOURCES = ['observed', 'user_stated'] as const;

const normalizeWriteParams = (raw: unknown, secretary: boolean): Record<string, unknown> => {
  const o = asRecord(raw);
  const action = o.action === 'delete' ? 'delete' : 'upsert';
  const path = trimStr(o.path) ?? trimStr(o.topic);
  const title = trimStr(o.title);
  const abstract = trimStr(o.abstract);
  const content = trimStr(o.content) ?? trimStr(o.body);
  const spaceId = inEnum(trimStr(o.spaceId) ?? trimStr(o.space), MEMORY_CAPTURE_SPACES);
  const projectId = secretary ? trimStr(o.projectId) : undefined;
  const keywords = asStringArray(o.keywords);
  const aliases = asStringArray(o.aliases);
  const source = inEnum(trimStr(o.source)?.toLowerCase(), MEMORY_WRITE_SOURCES);
  const quote = trimStr(o.quote) ?? trimStr(o.userQuote) ?? trimStr(o.user_quote);
  const status = inEnum(trimStr(o.status)?.toLowerCase(), MEMORY_V2_STATUSES);
  const supersededBy = trimStr(o.supersededBy) ?? trimStr(o.superseded_by);
  const verified =
    o.verified === true ||
    (typeof o.verified === 'string' && o.verified.trim().toLowerCase() === 'true')
      ? true
      : undefined;
  return {
    action,
    ...(path ? { path } : {}),
    ...(title ? { title } : {}),
    ...(abstract ? { abstract } : {}),
    ...(content ? { content } : {}),
    ...(spaceId ? { spaceId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(keywords ? { keywords } : {}),
    ...(aliases ? { aliases } : {}),
    ...(source ? { source } : {}),
    ...(quote ? { quote } : {}),
    ...(status ? { status } : {}),
    ...(supersededBy ? { supersededBy } : {}),
    ...(verified ? { verified } : {}),
  };
};

const normalizeSessionSearchParams = (raw: unknown): Record<string, unknown> => {
  const o = asRecord(raw);
  const query = trimStr(o.query) ?? trimStr(o.q);
  const limit = asClampedInt(o.limit, 1, 15);
  const after = trimStr(o.after);
  const before = trimStr(o.before);
  const sessionId = trimStr(o.sessionId) ?? trimStr(o.session_id);
  return {
    ...(query ? { query } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(after ? { after } : {}),
    ...(before ? { before } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
};

const normalizeSessionListParams = (raw: unknown): Record<string, unknown> => {
  const o = asRecord(raw);
  const limit = asClampedInt(o.limit, 1, 50);
  const after = trimStr(o.after);
  const before = trimStr(o.before);
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(after ? { after } : {}),
    ...(before ? { before } : {}),
  };
};

const asTrueFlag = (v: unknown): true | undefined =>
  v === true || (typeof v === 'string' && v.trim().toLowerCase() === 'true') ? true : undefined;

const normalizeSessionReadParams = (raw: unknown): Record<string, unknown> => {
  const o = asRecord(raw);
  const sessionId = trimStr(o.sessionId) ?? trimStr(o.session_id);
  const toolCallId = trimStr(o.toolCallId) ?? trimStr(o.tool_call_id) ?? trimStr(o.call_id);
  const includeTools = asTrueFlag(o.includeTools ?? o.include_tools);
  const offset = asClampedInt(o.offset, 0, Number.MAX_SAFE_INTEGER);
  const entryId = trimStr(o.entryId) ?? trimStr(o.entry_id);
  const fromSeq = asClampedInt(o.fromSeq ?? o.from_seq, 0, 1_000_000);
  const limit = asClampedInt(o.limit, 1, 20);
  const window = asClampedInt(o.window, 0, 10);
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(includeTools ? { includeTools } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(entryId ? { entryId } : {}),
    ...(fromSeq !== undefined ? { fromSeq } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(window !== undefined ? { window } : {}),
  };
};

const secretaryProjectId = (purpose: string) => ({
  projectId: {
    type: 'string',
    description: `Id of one of your visible projects (from project_list): ${purpose}`,
  },
});

/**
 * Memory v2 极简 4 工具（遵循 Anthropic「只讲 What，不过度脚本化 How」原则）：
 * 1. memory_read — 按热前缀 INDEX.md 中的路径直读专题 Markdown
 * 2. memory_search — 进程内 BM25F 检索（title/keywords/body 加权，无命中直接返空）
 * 3. memory_write — 同步原地写入/更新或 Tombstone 删除
 * 4. session_search — 按需回溯 L2 原始历史会话（.jsonl）证据
 */
export function createMemoryTools(
  invoker: MemoryInvoker,
  opts: { language?: string; secretary?: boolean } = {}
): ToolDefinition[] {
  const secretary = opts.secretary === true;

  const define = (
    name: string,
    label: string,
    description: string,
    parameters: ToolDefinition['parameters'],
    op: MemoryOp,
    normalize: (raw: unknown) => Record<string, unknown>,
    validate: (p: Record<string, unknown>) => void
  ): ToolDefinition => ({
    name,
    label,
    description,
    parameters,
    prepareArguments: normalize as unknown as ToolDefinition['prepareArguments'],
    async execute(_toolCallId, params, signal) {
      const normalized = normalize(params ?? {});
      validate(normalized);
      return textResult(await invoker.invoke(op, normalized, signal));
    },
  });

  return [
    define(
      'memory_read',
      'Memory read',
      'Read a full long-term memory Markdown file listed in the <long_term_memory> index ' +
        '(for example `profile.md`, `preferences/workflow.md`, `decisions/storage.md`, or `experiences/preload.md`). ' +
        'For long/truncated notes, pass `offset` (from `nextOffset`) or `heading` to read progressively.',
      schema(
        {
          path: {
            type: 'string',
            description: 'Relative Markdown path shown in the memory index',
          },
          spaceId: {
            type: 'string',
            enum: [...MEMORY_SEARCH_SPACES],
            description: "Optional space scope ('all' default, 'global', 'project', 'bot', 'chat')",
          },
          offset: {
            type: 'integer',
            minimum: 0,
            description:
              'Optional 0-based character offset to resume reading a truncated memory file',
          },
          heading: {
            type: 'string',
            description:
              'Optional Markdown heading substring (case-insensitive) to jump directly to a section',
          },
          ...(secretary ? secretaryProjectId('read from a specific visible project space.') : {}),
        },
        ['path']
      ),
      'read',
      (raw) => normalizeReadParams(raw, secretary),
      (p) => {
        if (!p.path) throw new Error('path is required');
      }
    ),

    define(
      'memory_search',
      'Memory search',
      'Fast local full-text search over long-term memory topics not shown in the top index. ' +
        'Returns only path, title, abstract, keywords, and space (no note body). ' +
        'To use any detail, call memory_read with that path and space or projectId. ' +
        'Returns empty when nothing matches (never pads with unrelated entries). Keep technical terms and proper nouns verbatim.',
      schema(
        {
          query: { type: 'string', description: 'Keywords or short phrase to search' },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: MEMORY_SEARCH_MAX_LIMIT,
            description: 'Max results (default 8)',
          },
          spaceId: {
            type: 'string',
            enum: [...MEMORY_SEARCH_SPACES],
            description: "'all' (default), 'global', 'project', 'bot', or 'chat'",
          },
          category: {
            type: 'string',
            enum: [...MEMORY_V2_CATEGORIES],
            description:
              "Optional category filter ('profile', 'preferences', 'decisions', 'experiences', or 'context')",
          },
          updatedAfter: {
            type: 'string',
            description: 'Optional inclusive lower bound ISO date or timestamp (e.g. 2026-01-01)',
          },
          updatedBefore: {
            type: 'string',
            description: 'Optional inclusive upper bound ISO date or timestamp (e.g. 2026-12-31)',
          },
          ...(secretary ? secretaryProjectId('search only that project space.') : {}),
        },
        ['query']
      ),
      'search',
      (raw) => normalizeSearchParams(raw, secretary),
      (p) => {
        if (!p.query) throw new Error('query is required');
      }
    ),

    define(
      'memory_write',
      'Memory write',
      'Save, update in place, or forget a durable long-term memory file. ' +
        'Use for lasting user preferences/corrections, committed decisions (including rejected alternatives), ' +
        'hard-won failure fixes, or explicit "remember / forget this" requests. ' +
        'Update an existing path in place when a decision or preference changes instead of creating duplicates; ' +
        'NEVER create date-stamped diary or PR-batch log paths (e.g. `YYYY-MM-DD-*.md` or `*-pr-batch-*.md`) — organize by stable topic paths and distill concisely instead of appending chronological logs. ' +
        'When source="user_stated", you MUST pass `quote` with an exact excerpt of the user\'s own message; writes without a matching user quote are rejected. ' +
        'NEVER store API keys, tokens, passwords, or other secrets in memory — such writes are rejected. ' +
        'use action="delete" when the user asks to forget something. Organize by clear topic folders and link related notes with `[[other/topic.md]]`. Preserve exact commands/paths verbatim and include 4-6 bilingual keywords.',
      schema(
        {
          path: {
            type: 'string',
            description:
              'Topic file path (1-3 levels, e.g. `profile.md`, `preferences/workflow.md`, `decisions/storage.md`, `release/notarization.md`, `architecture/memory/v2.md`)',
          },
          action: {
            type: 'string',
            enum: ['upsert', 'delete'],
            description:
              "'upsert' (default) creates or overwrites the file; 'delete' removes it permanently with a tombstone",
          },
          title: { type: 'string', description: 'Concise title (max 80 chars)' },
          abstract: {
            type: 'string',
            description: 'One-line L0 summary for the index (max 140 chars)',
          },
          content: {
            type: 'string',
            description:
              'Markdown body (required for upsert): concise, self-contained, preserving exact commands/constraints',
          },
          keywords: {
            type: 'array',
            items: { type: 'string' },
            description: '4-6 Chinese/English keywords for fast full-text search',
          },
          aliases: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional synonym, bilingual, or abbreviation aliases for search recall',
          },
          source: {
            type: 'string',
            enum: [...MEMORY_WRITE_SOURCES],
            description:
              "Optional authority source: pass 'user_stated' ONLY for explicit standing user preferences, rules, or decisions (`profile.md`, `preferences/*`, `decisions/*`) — NEVER for daily session recaps or agent-observed experiences; omit or pass 'observed' for inferred findings",
          },
          quote: {
            type: 'string',
            description:
              "Required when source='user_stated' (or when updating an existing user_stated note without another source): an exact verbatim excerpt (at least 4 characters) copied from the user's own message in this session or a visible session transcript. Used to verify the user actually stated it; rejected when it does not match a real user message.",
          },
          status: {
            type: 'string',
            enum: [...MEMORY_V2_STATUSES],
            description:
              "Optional lifecycle status: 'active' (default) or 'deprecated' when marking a superseded decision/note as historical instead of deleting it",
          },
          supersededBy: {
            type: 'string',
            description:
              "Optional relative path of the newer memory that supersedes this note (recommended when status='deprecated')",
          },
          verified: {
            type: 'boolean',
            description:
              'Set true when you have directly verified this note against current code, docs, or explicit user confirmation',
          },
          spaceId: {
            type: 'string',
            enum: [...MEMORY_CAPTURE_SPACES],
            description:
              "'project' (default in project sessions), 'global' (cross-project user preferences), 'bot', or 'chat'",
          },
          ...(secretary ? secretaryProjectId('write into a specific visible project space.') : {}),
        },
        ['path']
      ),
      'write',
      (raw) => normalizeWriteParams(raw, secretary),
      (p) => {
        if (!p.path) throw new Error('path is required');
        if (p.action !== 'delete' && !p.content) throw new Error('content is required for upsert');
        if (p.action !== 'delete' && p.source === 'user_stated' && !p.quote) {
          throw new Error(
            'quote is required when source is "user_stated": pass an exact excerpt from the user\'s own message'
          );
        }
      }
    ),

    define(
      'session_search',
      'Session search',
      'Search raw past conversation transcripts and session summaries (L2 evidence) when you need exact error outputs, ' +
        'original wording, or details not captured in distilled memory files. ' +
        'Scope: only transcripts belonging to this session’s own memory spaces (this project, or this bot/chat, ' +
        'plus global); other projects are never searched.' +
        (secretary
          ? ''
          : ' Use transcript_read with the returned sessionId/entryId to inspect surrounding turns.'),
      schema(
        {
          query: { type: 'string', description: 'Specific keywords, error snippet, or identifier' },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 15,
            description: 'Max matching snippets (default 6)',
          },
          after: {
            type: 'string',
            description: 'Optional inclusive lower bound ISO date or timestamp (e.g. 2026-01-01)',
          },
          before: {
            type: 'string',
            description: 'Optional inclusive upper bound ISO date or timestamp (e.g. 2026-12-31)',
          },
          sessionId: {
            type: 'string',
            description: 'Optional sessionId to restrict search to a single past session',
          },
        },
        ['query']
      ),
      'session_search',
      normalizeSessionSearchParams,
      (p) => {
        if (!p.query) throw new Error('query is required');
      }
    ),
    // 秘书白名单已有 session_list / session_read，不重复暴露 transcript_*
    ...(secretary
      ? []
      : [
          define(
            'transcript_list',
            'Transcript list',
            'List recent past sessions in the current visible memory space with their timestamps and rollout summaries (L2 directory).',
            schema(
              {
                limit: {
                  type: 'integer',
                  minimum: 1,
                  maximum: 50,
                  description: 'Max sessions to return (default 20)',
                },
                after: {
                  type: 'string',
                  description: 'Optional inclusive lower bound ISO date or timestamp',
                },
                before: {
                  type: 'string',
                  description: 'Optional inclusive upper bound ISO date or timestamp',
                },
              },
              []
            ),
            'transcript_list',
            normalizeSessionListParams,
            () => {}
          ),

          define(
            'transcript_read',
            'Transcript read',
            'Read a bounded window of verbatim user/assistant turns from a past session transcript (L2), ' +
              'or recover a cleared/pre-compaction tool call invocation and verbatim output by toolCallId. ' +
              'Pass toolCallId (with optional offset from nextOffset) to recover a specific tool call and its output, ' +
              'includeTools=true to include tool call summaries and tool results when paging turns, ' +
              'entryId (from session_search) to inspect turns around a match, or fromSeq + limit to page through a session.',
            schema(
              {
                sessionId: {
                  type: 'string',
                  description:
                    'Session ID from transcript_list, session_search, or memory_read derivedFrom (optional when toolCallId is provided)',
                },
                toolCallId: {
                  type: 'string',
                  description:
                    'Optional tool call ID (e.g. from a cleared tool output placeholder) to recover the original tool invocation and verbatim output',
                },
                includeTools: {
                  type: 'boolean',
                  description:
                    'Optional flag (default false): when true, include tool call summaries and tool results in returned transcript turns',
                },
                offset: {
                  type: 'integer',
                  minimum: 0,
                  description:
                    'Optional 0-based character offset (from nextOffset) to continue reading a truncated tool output when using toolCallId',
                },
                entryId: {
                  type: 'string',
                  description: 'Optional entryId to center the read window around',
                },
                fromSeq: {
                  type: 'integer',
                  minimum: 0,
                  description:
                    'Optional 0-based turn index to start reading from (omit for latest turns)',
                },
                limit: {
                  type: 'integer',
                  minimum: 1,
                  maximum: 20,
                  description: 'Max turns when reading by fromSeq or tail (default 8)',
                },
                window: {
                  type: 'integer',
                  minimum: 0,
                  maximum: 10,
                  description: 'Turns before and after entryId to include (default 3)',
                },
              },
              []
            ),
            'transcript_read',
            normalizeSessionReadParams,
            (p) => {
              if (!p.sessionId && !p.toolCallId) {
                throw new Error('sessionId or toolCallId is required');
              }
            }
          ),
        ]),
  ];
}
