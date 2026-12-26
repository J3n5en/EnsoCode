import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  calculateCost,
  createAssistantMessageEventStream,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
  type Usage,
} from '@earendil-works/pi-ai';
import {
  type CompactionResult,
  convertToLlm,
  getLatestCompactionEntry,
  type InlineExtension,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import type { BackgroundCompaction } from '@shared/backgroundCompaction';
import type { BackgroundSummarizer, SummaryJob } from './backgroundCompact';
import { currentPrivacyVault } from './privacyMask/runtime';

/**
 * Anthropic 原生按需压缩（beta compact-2026-09-04）：后台摘要改由 API 生成签名 compaction 块，
 * 块原样存进压缩条目；之后发给同一模型的请求把摘要消息换成该块。任何一步不成立都回落纯文本摘要。
 */
const TAG = '[claude-native-compact]';
export const COMPACT_BETA = 'compact-2026-09-04';
/** 回放被 API 拒绝的压缩条目：之后不再带块（落盘，重启后仍有效） */
export const REJECTED_ENTRY = 'enso-claude-native-compaction-rejected';
const NATIVE_TIMEOUT_MS = 90_000;
/** 压缩请求的 max_tokens 含思考，过小会给不出摘要 */
const MIN_MAX_TOKENS = 8_192;
const ANTHROPIC_HOST = 'api.anthropic.com';
const SUPPORTED_MODELS = [
  'claude-fable-5-2',
  'claude-mythos-5-2',
  'claude-fable-5-1',
  'claude-mythos-5-1',
  'claude-fable-5',
  'claude-mythos-5',
  'claude-mythos-preview',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'claude-haiku-5-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-sonnet-4-6',
];

type Json = Record<string, unknown>;
/** API 返回的块原样保存：可能带别的字段，回放时一个字段都不能增删 */
export type CompactionBlock = Json & { type: 'compaction'; content: string; signature: string };

export interface ClaudeNativeDetails {
  provider: string;
  api: string;
  baseUrl: string;
  model: string;
  block: CompactionBlock;
}

type ModelIdentity = Pick<Model<Api>, 'provider' | 'id' | 'api' | 'baseUrl'>;

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isAnthropicHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === ANTHROPIC_HOST;
  } catch {
    return false;
  }
}

/** 只认官方 Messages 端点上支持按需压缩的模型；id 可带日期后缀 */
export function isClaudeNativeModel(model: ModelIdentity | undefined): model is ModelIdentity {
  if (model?.api !== 'anthropic-messages' || !isAnthropicHost(model.baseUrl)) return false;
  return SUPPORTED_MODELS.some(
    (id) =>
      model.id === id || (model.id.startsWith(id) && /^-\d{8}$/.test(model.id.slice(id.length)))
  );
}

export function withCompactBeta(betas: unknown): string[] {
  const kept = Array.isArray(betas)
    ? betas.filter((beta): beta is string => typeof beta === 'string')
    : [];
  return [...new Set([...kept, COMPACT_BETA])];
}

/** 把一次会话请求体改成压缩请求：其余与原请求一致，去掉压缩请求不接受的字段 */
export function toCompactionRequest(payload: unknown): unknown {
  if (!isRecord(payload)) return payload;
  const { stop_sequences: _stop, context_management: _context, ...rest } = payload;
  const next: Json = {
    ...rest,
    compaction: { type: 'summarize' },
    betas: withCompactBeta(payload.betas),
  };
  if (
    isRecord(next.tool_choice) &&
    (next.tool_choice.type === 'any' || next.tool_choice.type === 'tool')
  ) {
    delete next.tool_choice;
  }
  if (isRecord(next.output_config)) {
    const { format: _format, ...config } = next.output_config;
    if (isRecord(config.task_budget)) {
      const { remaining: _remaining, ...budget } = config.task_budget;
      config.task_budget = budget;
    }
    if (Object.keys(config).length > 0) next.output_config = config;
    else delete next.output_config;
  }
  if (typeof next.max_tokens === 'number' && next.max_tokens < MIN_MAX_TOKENS) {
    next.max_tokens = MIN_MAX_TOKENS;
  }
  return next;
}

function parseEvents(raw: string): Json[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const body: unknown = JSON.parse(trimmed);
      return isRecord(body) ? [body] : [];
    } catch {
      return [];
    }
  }
  const events: Json[] = [];
  for (const chunk of raw.split(/\r?\n\r?\n/)) {
    const data = chunk
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!data) continue;
    try {
      const event: unknown = JSON.parse(data);
      if (isRecord(event)) events.push(event);
    } catch {
      // 半截或非 JSON 的行不算数
    }
  }
  return events;
}

export interface NativeCompaction {
  block: CompactionBlock;
  /** usage.iterations：压缩的计费在这里，顶层 usage 为 0 */
  iterations: Json[];
}

/** 成功判据：200、stop_reason 为 compaction、恰好一个内容与签名都是字符串的 compaction 块 */
export function parseCompactionResponse(status: number, raw: string): NativeCompaction | undefined {
  if (status !== 200) return;
  const blocks: unknown[] = [];
  let stopReason: unknown;
  let usage: Json = {};
  for (const event of parseEvents(raw)) {
    if (event.type === 'error') return;
    if (event.type === 'message') {
      if (Array.isArray(event.content)) blocks.push(...event.content);
      stopReason = event.stop_reason;
      if (isRecord(event.usage)) usage = event.usage;
    } else if (event.type === 'message_start' && isRecord(event.message)) {
      if (isRecord(event.message.usage)) usage = { ...usage, ...event.message.usage };
    } else if (event.type === 'content_block_start') {
      blocks.push(event.content_block);
    } else if (event.type === 'message_delta') {
      if (isRecord(event.delta) && 'stop_reason' in event.delta) {
        stopReason = event.delta.stop_reason;
      }
      if (isRecord(event.usage)) usage = { ...usage, ...event.usage };
    }
  }
  if (stopReason !== 'compaction') return;
  const found = blocks.filter((block) => isRecord(block) && block.type === 'compaction');
  const [block] = found;
  if (
    found.length !== 1 ||
    !isRecord(block) ||
    typeof block.content !== 'string' ||
    !block.content.trim() ||
    typeof block.signature !== 'string' ||
    !block.signature
  ) {
    return;
  }
  return {
    block: block as CompactionBlock,
    iterations: Array.isArray(usage.iterations) ? usage.iterations.filter(isRecord) : [],
  };
}

/** pi-ai 不认 stop_reason "compaction" 会报错；交给它的副本改成 end_turn，让它正常收尾 */
export function rewriteCompactionStop(raw: string): string {
  return raw.replace(/"stop_reason"\s*:\s*"compaction"/g, '"stop_reason":"end_turn"');
}

function usageOf(iterations: Json[], model: Model<Api>): Usage | undefined {
  const compactions = iterations.filter((iteration) => iteration.type === 'compaction');
  if (compactions.length === 0) return;
  const sum = (key: string) =>
    compactions.reduce((total, item) => total + (typeof item[key] === 'number' ? item[key] : 0), 0);
  const usage: Usage = {
    input: sum('input_tokens'),
    output: sum('output_tokens'),
    cacheRead: sum('cache_read_input_tokens'),
    cacheWrite: sum('cache_creation_input_tokens'),
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  calculateCost(model, usage);
  return usage;
}

let summaryAffixes: [string, string] | undefined;
/** pi 把压缩摘要转成 user 消息时包的前后缀（未导出，用一条假摘要推出来） */
function affixes(): [string, string] {
  if (summaryAffixes) return summaryAffixes;
  const marker = '\u0000enso-summary\u0000';
  const [message] = convertToLlm([
    { role: 'compactionSummary', summary: marker, tokensBefore: 0, timestamp: 0 },
  ]);
  const block = Array.isArray(message?.content) ? message.content[0] : undefined;
  const text = block?.type === 'text' ? block.text : '';
  const [prefix = '', suffix = ''] = text.split(marker);
  summaryAffixes = [prefix, suffix];
  return summaryAffixes;
}

function isSummaryText(text: unknown): boolean {
  const [prefix, suffix] = affixes();
  return (
    typeof text === 'string' &&
    prefix.length > 0 &&
    text.length >= prefix.length + suffix.length &&
    text.startsWith(prefix) &&
    text.endsWith(suffix)
  );
}

/** 首条消息是压缩摘要时换成块（独立 assistant 消息，或首个内容块）；否则原样返回 */
export function applyCompactionBlock(payload: unknown, block: CompactionBlock): unknown {
  if (!isRecord(payload) || !Array.isArray(payload.messages)) return payload;
  const [first, ...rest] = payload.messages as unknown[];
  if (!isRecord(first) || first.role !== 'user') return payload;
  const content = first.content;
  const others = Array.isArray(content) ? content.slice(1) : [];
  const summary = Array.isArray(content)
    ? isRecord(content[0]) && content[0].type === 'text' && isSummaryText(content[0].text)
    : isSummaryText(content);
  if (!summary) return payload;
  const head =
    others.length === 0
      ? { role: 'assistant', content: [structuredClone(block)] }
      : { ...first, content: [structuredClone(block), ...others] };
  return { ...payload, messages: [head, ...rest], betas: withCompactBeta(payload.betas) };
}

function nativeOf(details: unknown): ClaudeNativeDetails | undefined {
  if (!isRecord(details) || !isRecord(details.claudeNative)) return;
  const native = details.claudeNative;
  const block = native.block;
  if (
    typeof native.provider !== 'string' ||
    typeof native.model !== 'string' ||
    !isRecord(block) ||
    block.type !== 'compaction' ||
    typeof block.content !== 'string' ||
    typeof block.signature !== 'string'
  ) {
    return;
  }
  return native as unknown as ClaudeNativeDetails;
}

interface SessionView {
  getBranch(): SessionEntry[];
  getEntries(): SessionEntry[];
}

export interface Replay {
  compactionId: string;
  block: CompactionBlock;
}

/** 这次请求该不该带块：回放扩展与流包装共用这一判定，都现读会话条目 */
export function replayFor(
  config: BackgroundCompaction,
  model: ModelIdentity | undefined,
  session: SessionView
): Replay | undefined {
  if (!config.enabled || !config.claudeNative || !isClaudeNativeModel(model)) return;
  const latest = getLatestCompactionEntry(session.getBranch());
  const native = latest ? nativeOf(latest.details) : undefined;
  if (!latest || !native || native.provider !== model.provider || native.model !== model.id) {
    return;
  }
  const rejected = session
    .getEntries()
    .some(
      (entry) =>
        entry.type === 'custom' &&
        entry.customType === REJECTED_ENTRY &&
        isRecord(entry.data) &&
        entry.data.compactionId === latest.id
    );
  return rejected ? undefined : { compactionId: latest.id, block: native.block };
}

/** 会话请求发出前把摘要消息换成签名块；换模型、块缺失或被拒时不改，自然回落纯文本摘要 */
export function claudeNativeCompactionExtension(
  config: () => BackgroundCompaction
): InlineExtension {
  return {
    name: 'claude-native-compaction',
    hidden: true,
    factory: (pi) => {
      pi.on('before_provider_request', (event, ctx) => {
        const replay = replayFor(config(), ctx.model, ctx.sessionManager);
        if (!replay || !isRecord(event.payload) || event.payload.model !== ctx.model?.id) return;
        const next = applyCompactionBlock(event.payload, replay.block);
        return next === event.payload ? undefined : next;
      });
    },
  };
}

export function isBlockRejection(message: string | undefined): boolean {
  return !!message && /\b400\b/.test(message) && /compaction/i.test(message);
}

/**
 * 带块的会话请求被 API 以 400 拒绝（签名失效、位置不对等）：记下拒绝，原样重发一次（此时走纯文本），
 * 把第二次的事件流交给 agent。只看首个事件：已开始输出的流不重发。
 */
export async function withReplayFallback(
  send: () => StreamResult,
  onRejected: () => void
): Promise<AssistantMessageEventStream> {
  const first = await send();
  const events = first[Symbol.asyncIterator]();
  const head = await events.next();
  if (
    !head.done &&
    head.value.type === 'error' &&
    isBlockRejection(head.value.error.errorMessage)
  ) {
    console.warn(`${TAG} replay rejected, resending with the text summary`);
    onRejected();
    return send();
  }
  const out = createAssistantMessageEventStream();
  if (head.done) {
    out.end();
    return out;
  }
  out.push(head.value);
  void (async () => {
    try {
      for (let next = await events.next(); !next.done; next = await events.next()) {
        out.push(next.value);
      }
    } finally {
      out.end();
    }
  })();
  return out;
}

type StreamResult = AssistantMessageEventStream | Promise<AssistantMessageEventStream>;

interface SessionWriter extends SessionView {
  appendCustomEntry(customType: string, data?: unknown): string;
}

/**
 * 会话请求的流包装：本请求会带块时关掉 message threads（带 thread 的请求不收压缩块），
 * 块被拒时记下并透明重发。
 */
export function claudeNativeSessionRequest<O extends SimpleStreamOptions | undefined>(
  config: BackgroundCompaction,
  model: ModelIdentity,
  session: SessionWriter,
  options: O
): { options: O; send: (stream: () => StreamResult) => StreamResult } {
  const replay = replayFor(config, model, session);
  if (!replay) return { options, send: (stream) => stream() };
  return {
    options: { ...options, disableContinuation: true } as O,
    send: (stream) =>
      withReplayFallback(stream, () => {
        session.appendCustomEntry(REJECTED_ENTRY, { compactionId: replay.compactionId });
      }),
  };
}

/** supervisor 记录的「上一次真实发出的会话请求」 */
export interface LastRequest {
  model: Model<Api>;
  messages: Message[];
  options?: SimpleStreamOptions;
  stream: StreamFn;
  selection: { provider: string; id: string };
  reply?: AssistantMessage;
}

export interface ClaudeNativeDeps {
  config: () => BackgroundCompaction;
  lastRequest: () => LastRequest | undefined;
  /** 用会话的 vault 与记账口径跑 work */
  runInPrivacyScope: <T>(work: () => T) => T;
  /** 原生请求的超时，超时回退通用摘要。默认 90 秒，只给测试注入。 */
  timeoutMs?: number;
}

function sameReply(reply: AssistantMessage | undefined, message: unknown): boolean {
  if (!reply || !isRecord(message) || message.role !== 'assistant') return false;
  return (
    (reply as unknown) === message ||
    (reply.timestamp === message.timestamp && reply.responseId === message.responseId)
  );
}

/** 能用原生压缩时给出要重发的请求与切点；否则 undefined */
function nativePlan(job: SummaryJob, model: Model<Api>, deps: ClaudeNativeDeps) {
  const config = deps.config();
  if (!config.enabled || !config.claudeNative || !isClaudeNativeModel(model)) return;
  const base = deps.lastRequest();
  const turn = job.turn;
  if (!base || !turn || !sameReply(base.reply, turn.message)) return;
  if (base.reply?.stopReason === 'error' || base.reply?.stopReason === 'aborted') return;
  const same = (key: { provider: string; id: string }) =>
    key.provider === model.provider && key.id === model.id;
  if (!same(base.model) || !same(base.selection)) return;
  if (!job.branchEntries.some((entry) => entry.id === turn.entryId)) return;
  return { base, firstKeptEntryId: turn.entryId };
}

async function requestCompaction(
  base: LastRequest,
  signal: AbortSignal,
  deps: ClaudeNativeDeps
): Promise<(NativeCompaction & { summary: string }) | undefined> {
  let captured: { status: number; text: string } | undefined;
  const baseFetch = base.options?.fetch ?? globalThis.fetch.bind(globalThis);
  // 先读完整个响应再交给 pi-ai：边读边转时源流出错会清空缓冲
  const fetchCompaction: typeof fetch = async (input, init) => {
    captured = undefined;
    const response = await baseFetch(input, init);
    const text = await response.text();
    captured = { status: response.status, text };
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    return new Response(response.ok ? rewriteCompactionStop(text) : text, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
  const options: SimpleStreamOptions = {
    ...base.options,
    signal,
    // 不带会话 id：不起 cache warmer、不走 message threads；vault 由 privacy scope 选会话的
    sessionId: undefined,
    disableContinuation: true,
    onPayload: async (payload, model) => {
      // 先跑原请求的改写（含各扩展的 before_provider_request，也就包括块回放），再转成压缩请求
      const next = await base.options?.onPayload?.(payload, model);
      return toCompactionRequest(next === undefined ? payload : next);
    },
    fetch: fetchCompaction,
  };
  return deps.runInPrivacyScope(async () => {
    const context = { messages: base.messages } as unknown as TranscriptContext;
    const stream = await base.stream(base.model, context, options);
    await stream.result();
    if (signal.aborted || !captured) return;
    const parsed = parseCompactionResponse(captured.status, captured.text);
    if (!parsed) {
      console.info(`${TAG} no compaction block (HTTP ${captured.status})`);
      return;
    }
    return { ...parsed, summary: currentPrivacyVault().restore(parsed.block.content) };
  });
}

/** 原生压缩不成立时一律交给 fallback（#959 的通用后台摘要） */
export function claudeNativeSummarizer(
  fallback: BackgroundSummarizer,
  deps: ClaudeNativeDeps
): BackgroundSummarizer {
  return {
    adopted: fallback.adopted,
    async summarize(job, ctx) {
      const plan = nativePlan(job, ctx.model, deps);
      if (!plan) return fallback.summarize(job, ctx);
      const signal = AbortSignal.any([
        job.signal,
        AbortSignal.timeout(deps.timeoutMs ?? NATIVE_TIMEOUT_MS),
      ]);
      const native = await requestCompaction(plan.base, signal, deps).catch((error: unknown) => {
        if (!signal.aborted) console.warn(`${TAG} request failed:`, error);
        return undefined;
      });
      if (!native) {
        if (job.signal.aborted) return undefined;
        console.info(`${TAG} falling back to the generic summary`);
        return fallback.summarize(job, ctx);
      }
      const { read, edited, written } = job.preparation.fileOps;
      const modified = new Set([...edited, ...written]);
      const model = plan.base.model;
      const result: CompactionResult = {
        summary: native.summary,
        firstKeptEntryId: plan.firstKeptEntryId,
        tokensBefore: job.preparation.tokensBefore,
        usage: usageOf(native.iterations, model),
        details: {
          readFiles: [...read].filter((file) => !modified.has(file)).sort(),
          modifiedFiles: [...modified].sort(),
          claudeNative: {
            provider: model.provider,
            api: model.api,
            baseUrl: model.baseUrl,
            model: model.id,
            block: native.block,
          } satisfies ClaudeNativeDetails,
        },
        fromHook: false,
      };
      return result;
    },
  };
}
