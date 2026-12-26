import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { convertToLlm, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { describe, expect, it, vi } from 'vitest';
import type { BackgroundSummarizer, SummaryContext, SummaryJob } from './backgroundCompact';
import {
  applyCompactionBlock,
  COMPACT_BETA,
  type CompactionBlock,
  claudeNativeSummarizer,
  isClaudeNativeModel,
  type LastRequest,
  parseCompactionResponse,
  REJECTED_ENTRY,
  replayFor,
  rewriteCompactionStop,
  toCompactionRequest,
  withReplayFallback,
} from './claudeNativeCompaction';

const official = (id: string, baseUrl = 'https://api.anthropic.com') => ({
  provider: 'anthropic',
  id,
  api: 'anthropic-messages' as Api,
  baseUrl,
});

const BLOCK: CompactionBlock = {
  type: 'compaction',
  content: 'summary',
  signature: 'sig',
  extra: { nested: [1, 2] },
};

function summaryText(summary: string): string {
  const [message] = convertToLlm([
    { role: 'compactionSummary', summary, tokensBefore: 0, timestamp: 0 },
  ]);
  const block = Array.isArray(message.content) ? message.content[0] : undefined;
  return block?.type === 'text' ? block.text : '';
}

const sse = (events: object[]) =>
  events.map((event) => `event: x\ndata: ${JSON.stringify(event)}\n\n`).join('');

describe('isClaudeNativeModel', () => {
  it('accepts supported models on the official endpoint, with or without a date suffix', () => {
    for (const id of [
      'claude-opus-5-5',
      'claude-opus-4-6',
      'claude-sonnet-4-6-20260101',
      'claude-fable-5-2',
      'claude-mythos-preview',
    ]) {
      expect(isClaudeNativeModel(official(id))).toBe(true);
    }
    // pi 1.11 起新增的 Claude Opus/Sonnet 5.6，与 5.5 同一条命名规则
    for (const id of ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-6-20260101']) {
      expect(isClaudeNativeModel(official(id))).toBe(true);
    }
    expect(isClaudeNativeModel(official('claude-opus-5-5', 'https://api.anthropic.com/v1'))).toBe(
      true
    );
  });

  it('rejects other models, APIs and hosts', () => {
    for (const id of [
      'claude-haiku-4-5',
      'claude-opus-4-5',
      'claude-opus-5-1',
      'claude-opus-5-5x',
    ]) {
      expect(isClaudeNativeModel(official(id))).toBe(false);
    }
    for (const baseUrl of [
      'https://openrouter.ai/api',
      'https://api.anthropic.com.evil.example',
      'https://gateway.example/api.anthropic.com',
      'not a url',
    ]) {
      expect(isClaudeNativeModel(official('claude-opus-5-5', baseUrl))).toBe(false);
    }
    expect(
      isClaudeNativeModel({ ...official('claude-opus-5-5'), api: 'bedrock-converse-stream' as Api })
    ).toBe(false);
    expect(isClaudeNativeModel(undefined)).toBe(false);
  });
});

describe('toCompactionRequest', () => {
  it('adds the summarize request and the beta, drops what compaction rejects, keeps the rest', () => {
    const payload = {
      model: 'claude-opus-5-5',
      messages: [{ role: 'user', content: 'hi' }],
      system: [{ type: 'text', text: 'sys' }],
      tools: [{ name: 'read' }],
      thinking: { type: 'adaptive' },
      max_tokens: 128_000,
      stop_sequences: ['STOP'],
      context_management: { edits: [] },
      tool_choice: { type: 'any' },
      output_config: {
        effort: 'low',
        format: { type: 'json' },
        task_budget: { total: 9, remaining: 3 },
      },
      betas: ['a', COMPACT_BETA, 'b'],
    };
    expect(toCompactionRequest(payload)).toEqual({
      model: 'claude-opus-5-5',
      messages: payload.messages,
      system: payload.system,
      tools: payload.tools,
      thinking: payload.thinking,
      max_tokens: 128_000,
      output_config: { effort: 'low', task_budget: { total: 9 } },
      betas: ['a', COMPACT_BETA, 'b'],
      compaction: { type: 'summarize' },
    });
  });

  it('keeps an auto tool choice, removes an emptied output config and raises a tiny max_tokens', () => {
    const next = toCompactionRequest({
      tool_choice: { type: 'auto' },
      output_config: { format: { type: 'json' } },
      max_tokens: 1_000,
    }) as Record<string, unknown>;
    expect(next.tool_choice).toEqual({ type: 'auto' });
    expect(next).not.toHaveProperty('output_config');
    expect(next.max_tokens).toBe(8_192);
    expect(next.betas).toEqual([COMPACT_BETA]);
    expect(toCompactionRequest({ tool_choice: { type: 'tool', name: 'x' } })).not.toHaveProperty(
      'tool_choice'
    );
  });
});

describe('parseCompactionResponse', () => {
  const stream = (blocks: object[], stopReason = 'compaction') =>
    sse([
      { type: 'message_start', message: { usage: { input_tokens: 0 } } },
      { type: 'ping' },
      ...blocks.map((block, index) => ({
        type: 'content_block_start',
        index,
        content_block: block,
      })),
      {
        type: 'message_delta',
        delta: { stop_reason: stopReason },
        usage: { iterations: [{ type: 'compaction', input_tokens: 5, output_tokens: 2 }] },
      },
    ]);

  it('returns the block untouched and the billing iterations', () => {
    expect(parseCompactionResponse(200, stream([BLOCK]))).toEqual({
      block: BLOCK,
      iterations: [{ type: 'compaction', input_tokens: 5, output_tokens: 2 }],
    });
    // CRLF 分隔与非流式 JSON 也认
    expect(parseCompactionResponse(200, stream([BLOCK]).replace(/\n/g, '\r\n'))?.block).toEqual(
      BLOCK
    );
    const json = JSON.stringify({ type: 'message', content: [BLOCK], stop_reason: 'compaction' });
    expect(parseCompactionResponse(200, json)).toEqual({ block: BLOCK, iterations: [] });
  });

  it('gives nothing for errors, other stop reasons and missing or partial blocks', () => {
    expect(parseCompactionResponse(400, stream([BLOCK]))).toBeUndefined();
    expect(parseCompactionResponse(200, stream([BLOCK], 'max_tokens'))).toBeUndefined();
    expect(parseCompactionResponse(200, stream([]))).toBeUndefined();
    expect(parseCompactionResponse(200, stream([BLOCK, BLOCK]))).toBeUndefined();
    expect(
      parseCompactionResponse(200, stream([{ type: 'compaction', content: 'x' }]))
    ).toBeUndefined();
    expect(
      parseCompactionResponse(200, stream([{ type: 'compaction', content: '', signature: 's' }]))
    ).toBeUndefined();
    expect(
      parseCompactionResponse(200, `${stream([BLOCK])}${sse([{ type: 'error' }])}`)
    ).toBeUndefined();
    expect(parseCompactionResponse(200, '')).toBeUndefined();
  });

  it('rewriteCompactionStop turns the stop reason pi-ai does not know into end_turn', () => {
    expect(rewriteCompactionStop('{"stop_reason": "compaction"}{"stop_reason":"compaction"}')).toBe(
      '{"stop_reason":"end_turn"}{"stop_reason":"end_turn"}'
    );
    expect(rewriteCompactionStop('{"stop_reason":"tool_use"}')).toBe('{"stop_reason":"tool_use"}');
  });
});

describe('applyCompactionBlock', () => {
  const tail = [{ role: 'assistant', content: [{ type: 'text', text: 'kept' }] }];

  it('replaces a summary-only first message with the block as an assistant message', () => {
    const payload = {
      model: 'm',
      betas: ['x'],
      messages: [{ role: 'user', content: [{ type: 'text', text: summaryText('S') }] }, ...tail],
    };
    const next = applyCompactionBlock(payload, BLOCK) as typeof payload;
    expect(next.messages).toEqual([{ role: 'assistant', content: [BLOCK] }, ...tail]);
    expect(JSON.stringify(next.messages[0].content[0])).toBe(JSON.stringify(BLOCK));
    expect(next.betas).toEqual(['x', COMPACT_BETA]);
    // 存着的块不跟着请求被改
    expect(next.messages[0].content[0]).not.toBe(BLOCK);
  });

  it('puts the block first and keeps the other blocks of the first message', () => {
    const image = { type: 'image', source: { data: 'x' } };
    const next = applyCompactionBlock(
      { messages: [{ role: 'user', content: [{ type: 'text', text: summaryText('S') }, image] }] },
      BLOCK
    ) as { messages: unknown[] };
    expect(next.messages).toEqual([{ role: 'user', content: [BLOCK, image] }]);
    const asString = applyCompactionBlock(
      { messages: [{ role: 'user', content: summaryText('S') }] },
      BLOCK
    ) as { messages: unknown[] };
    expect(asString.messages).toEqual([{ role: 'assistant', content: [BLOCK] }]);
  });

  it('leaves a request whose first message is not the summary alone', () => {
    for (const payload of [
      { messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] },
      { messages: [{ role: 'assistant', content: [{ type: 'text', text: summaryText('S') }] }] },
      { messages: [] },
      'not a payload',
    ]) {
      expect(applyCompactionBlock(payload, BLOCK)).toBe(payload);
    }
  });
});

describe('replayFor', () => {
  const model = official('claude-opus-5-5');
  const on = { enabled: true, ratio: 0.65, claudeNative: true };
  const compaction = (id: string, native?: object) =>
    ({
      type: 'compaction',
      id,
      parentId: null,
      timestamp: '',
      summary: 'S',
      firstKeptEntryId: 'k',
      tokensBefore: 1,
      ...(native ? { details: { claudeNative: native } } : {}),
    }) as SessionEntry;
  const native = {
    provider: 'anthropic',
    api: model.api,
    baseUrl: model.baseUrl,
    model: model.id,
    block: BLOCK,
  };
  const view = (entries: SessionEntry[]) => ({
    getBranch: () => entries,
    getEntries: () => entries,
  });

  it('replays the latest compaction block for the same model', () => {
    expect(replayFor(on, model, view([compaction('c1', native)]))).toEqual({
      compactionId: 'c1',
      block: BLOCK,
    });
  });

  it('does not replay when off, on another model, without a block, or after a rejection', () => {
    const entries = [compaction('c1', native)];
    expect(replayFor({ ...on, claudeNative: false }, model, view(entries))).toBeUndefined();
    expect(replayFor({ ...on, enabled: false }, model, view(entries))).toBeUndefined();
    expect(replayFor(on, official('claude-sonnet-5-5'), view(entries))).toBeUndefined();
    expect(replayFor(on, { ...model, provider: 'other' }, view(entries))).toBeUndefined();
    expect(
      replayFor(on, model, view([compaction('c1', native), compaction('c2')]))
    ).toBeUndefined();
    const rejected = {
      type: 'custom',
      id: 'r',
      parentId: 'c1',
      timestamp: '',
      customType: REJECTED_ENTRY,
      data: { compactionId: 'c1' },
    } as SessionEntry;
    expect(replayFor(on, model, view([...entries, rejected]))).toBeUndefined();
    expect(
      replayFor(
        on,
        model,
        view([...entries, { ...rejected, data: { compactionId: 'old' } } as SessionEntry])
      )
    ).toBeDefined();
  });
});

describe('withReplayFallback', () => {
  const model = { api: 'anthropic-messages', provider: 'anthropic', id: 'm' } as Model<Api>;
  const message = (errorMessage?: string): AssistantMessage => ({
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: errorMessage ? 'error' : 'stop',
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  });
  const failing = (errorMessage: string) => () => {
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'error', reason: 'error', error: message(errorMessage) });
    stream.end();
    return stream;
  };
  const succeeding = () => {
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'start', partial: message() });
    queueMicrotask(() => {
      stream.push({ type: 'done', reason: 'stop', message: message() });
      stream.end();
    });
    return stream;
  };

  it('resends once when the block is rejected', async () => {
    const send = vi
      .fn()
      .mockImplementationOnce(failing('400 {"error":{"message":"compaction_signature_invalid"}}'))
      .mockImplementationOnce(succeeding);
    const onRejected = vi.fn();
    const stream = await withReplayFallback(send, onRejected);
    expect((await stream.result()).stopReason).toBe('stop');
    expect(send).toHaveBeenCalledTimes(2);
    expect(onRejected).toHaveBeenCalledTimes(1);
  });

  it('passes other results through untouched', async () => {
    for (const errorMessage of ['400 messages: field required', '500 compaction overloaded']) {
      const send = vi.fn(failing(errorMessage));
      const onRejected = vi.fn();
      const stream = await withReplayFallback(send, onRejected);
      const events = [];
      for await (const event of stream) events.push(event.type);
      expect(events).toEqual(['error']);
      expect((await stream.result()).errorMessage).toBe(errorMessage);
      expect(send).toHaveBeenCalledTimes(1);
      expect(onRejected).not.toHaveBeenCalled();
    }
    const ok = await withReplayFallback(succeeding, vi.fn());
    const events = [];
    for await (const event of ok) events.push(event.type);
    expect(events).toEqual(['start', 'done']);
  });
});

describe('claudeNativeSummarizer', () => {
  const model = official('claude-opus-5-5') as Model<Api>;
  const reply = { role: 'assistant', stopReason: 'stop', timestamp: 1 } as AssistantMessage;
  const job = (message: unknown = reply) =>
    ({
      preparation: {},
      branchEntries: [{ id: 'r' }],
      signal: new AbortController().signal,
      turn: { message, entryId: 'r' },
    }) as unknown as SummaryJob;
  const fallbackResult = { summary: 'GENERIC', firstKeptEntryId: 'k', tokensBefore: 1 };
  const run = async (
    overrides: {
      config?: object;
      last?: Partial<LastRequest>;
      job?: SummaryJob;
      model?: Model<Api>;
    } = {}
  ) => {
    const fallback: BackgroundSummarizer = { summarize: vi.fn(async () => fallbackResult) };
    const stream = vi.fn(() => {
      throw new Error('no native request expected');
    });
    const summarizer = claudeNativeSummarizer(fallback, {
      config: () => ({ enabled: true, ratio: 0.65, claudeNative: true, ...overrides.config }),
      lastRequest: () =>
        ({
          model,
          messages: [],
          stream,
          selection: { provider: model.provider, id: model.id },
          reply,
          ...overrides.last,
        }) as LastRequest,
      runInPrivacyScope: (work) => work(),
    });
    const ctx = { model: overrides.model ?? model } as SummaryContext;
    const result = await summarizer.summarize(overrides.job ?? job(), ctx);
    return { result, stream, fallback };
  };

  it('uses the generic summary without a native request when the request cannot be replayed', async () => {
    for (const overrides of [
      { config: { claudeNative: false } },
      { config: { enabled: false } },
      { model: official('claude-opus-5-5', 'https://openrouter.ai/api') as Model<Api> },
      { last: { reply: { ...reply, timestamp: 2 } } },
      { last: { reply: undefined } },
      { last: { reply: { ...reply, stopReason: 'error' } as AssistantMessage } },
      { last: { selection: { provider: 'anthropic', id: 'auto' } } },
      { last: { model: official('claude-sonnet-5-5') as Model<Api> } },
      { job: { ...job(), turn: undefined } },
      { job: { ...job(), branchEntries: [] } as unknown as SummaryJob },
    ]) {
      const { result, stream, fallback } = await run(overrides);
      expect(result).toBe(fallbackResult);
      expect(stream).not.toHaveBeenCalled();
      expect(fallback.summarize).toHaveBeenCalledTimes(1);
    }
  });

  it('a failing native request also ends in the generic summary', async () => {
    const { result, stream } = await run();
    expect(stream).toHaveBeenCalledTimes(1);
    expect(result).toBe(fallbackResult);
  });
});
