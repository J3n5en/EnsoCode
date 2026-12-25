import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { streamSimple as anthropicStreamSimple } from '@earendil-works/pi-ai/api/anthropic-messages';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { AgentWorkerEvent } from '@shared/types/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  completeSimple: vi.fn(),
  streamSimple: vi.fn(),
  missingModelIds: new Set<string>(),
}));

vi.mock('./cursor/loadProvider', () => ({
  CURSOR_PROVIDER_ID: 'cursor',
  loadCursorProvider: vi.fn(async () => undefined),
}));

vi.mock('./mcp', () => ({
  McpManager: class {
    toolsFor = vi.fn(async () => []);
    closeAll = vi.fn(async () => undefined);
  },
}));

vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const runtime = {
    models: new Map<string, Record<string, unknown>>(),
    registerProvider(
      providerId: string,
      config: { api?: string; baseUrl?: string; models?: Record<string, unknown>[] }
    ) {
      for (const model of config.models ?? []) {
        this.models.set(`${providerId}/${model.id}`, {
          api: config.api,
          baseUrl: config.baseUrl,
          ...model,
          provider: providerId,
        });
      }
    },
    getModel(providerId: string, modelId: string) {
      if (mocks.missingModelIds.has(modelId)) return undefined;
      return this.models.get(`${providerId}/${modelId}`);
    },
    getModels() {
      return [...this.models.values()];
    },
    resolveModel: vi
      .fn<ModelRuntime['resolveModel']>()
      .mockRejectedValue(new Error('Unexpected virtual model routing in ordinary-runtime fixture')),
    getAuth: vi.fn<ModelRuntime['getAuth']>().mockResolvedValue(undefined),
    getProvider(providerId: string) {
      if (![...this.models.keys()].some((key) => key.startsWith(`${providerId}/`)))
        return undefined;
      return { id: providerId, models: [], stream: vi.fn(), streamSimple: vi.fn() };
    },
    registerNativeProvider: vi.fn(),
    refresh: vi.fn(async () => ({ aborted: false, errors: new Map() })),
    completeSimple: mocks.completeSimple,
    streamSimple: mocks.streamSimple,
  };
  return {
    ...original,
    ModelRuntime: { create: vi.fn(async () => runtime) },
  };
});

import { SessionSupervisor } from './supervisor';

const candidate = (modelId: string) => ({
  api: 'openai-completions' as const,
  baseUrl: 'https://example.test/v1',
  apiKey: 'secret',
  modelId,
  settingsProviderId: `provider-${modelId}`,
});

const text = (value: string, stopReason = 'stop') => ({
  role: 'assistant',
  content: [{ type: 'text', text: value }],
  stopReason,
});

function hanging(): (
  model: unknown,
  context: unknown,
  options: { signal: AbortSignal }
) => Promise<unknown> {
  return (_model, _context, { signal }) =>
    new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(text('', 'aborted')), { once: true });
    });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
}

describe('SessionSupervisor.completeText：用户中止 vs 超时换候选', () => {
  let events: AgentWorkerEvent[];
  let supervisor: SessionSupervisor;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.missingModelIds.clear();
    events = [];
    supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: '/tmp/sessions',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const complete = (candidates: ReturnType<typeof candidate>[], requestId = 'btw-1') => ({
    type: 'complete-text' as const,
    requestId,
    systemPrompt: 'sys',
    userText: 'hi',
    candidates,
    timeoutMs: 1_000,
  });

  it('用户中止后立刻 text-failed aborted，不再试下一个候选', async () => {
    mocks.completeSimple
      .mockImplementationOnce(hanging())
      .mockResolvedValueOnce(text('不该被调用'));
    supervisor.handleCommand(complete([candidate('slow'), candidate('spare')]));
    await flush();
    expect(mocks.completeSimple).toHaveBeenCalledTimes(1);

    supervisor.handleCommand({ type: 'abort-complete-text', requestId: 'btw-1' });
    await flush();
    expect(events).toEqual([{ type: 'text-failed', requestId: 'btw-1', error: 'aborted' }]);
    expect(mocks.completeSimple).toHaveBeenCalledTimes(1);
  });

  it('中止发生在补全开始前也直接 aborted', async () => {
    mocks.completeSimple.mockResolvedValueOnce(text('不该被调用'));
    supervisor.handleCommand({ type: 'abort-complete-text', requestId: 'btw-2' });
    supervisor.handleCommand(complete([candidate('fast')], 'btw-2'));
    await flush();
    expect(mocks.completeSimple).not.toHaveBeenCalled();
    expect(events).toEqual([{ type: 'text-failed', requestId: 'btw-2', error: 'aborted' }]);
  });

  it('单候选超时仍会换下一个候选', async () => {
    mocks.completeSimple.mockImplementationOnce(hanging()).mockResolvedValueOnce(text('ok'));
    supervisor.handleCommand(complete([candidate('slow'), candidate('good')]));
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(mocks.completeSimple).toHaveBeenCalledTimes(2);
    expect(events).toEqual([{ type: 'text-completed', requestId: 'btw-1', text: 'ok' }]);
  });
});

function live(textValue: string, thinking = '') {
  const content = [
    ...(thinking ? [{ type: 'thinking', text: thinking }] : []),
    ...(textValue ? [{ type: 'text', text: textValue }] : []),
  ];
  return { content };
}

function streaming(chunks: string[], thinkingChunks: string[] = []) {
  const full = chunks.join('');
  return (_model: unknown, _context: unknown, _options: { signal: AbortSignal }) => ({
    async *[Symbol.asyncIterator]() {
      let acc = '';
      let thought = '';
      for (const delta of thinkingChunks) {
        thought += delta;
        yield {
          type: 'thinking_delta',
          delta,
          partial: live(acc, thought),
        };
      }
      for (const delta of chunks) {
        acc += delta;
        yield {
          type: 'text_delta',
          delta,
          partial: live(acc, thought),
        };
      }
    },
    result: async () => text(full),
  });
}

function hangingStream(prefix = 'hel') {
  return (_model: unknown, _context: unknown, { signal }: { signal: AbortSignal }) => {
    const done = new Promise((resolve) => {
      const finish = () => resolve(text('', 'aborted'));
      if (signal.aborted) {
        finish();
        return;
      }
      signal.addEventListener('abort', finish, { once: true });
    });
    return {
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'text_delta',
          delta: prefix,
          partial: live(prefix),
        };
        await done;
      },
      result: () => done,
    };
  };
}

function pacedStream(chunks: string[], intervalMs: number) {
  const full = chunks.join('');
  return (_model: unknown, _context: unknown, _options: { signal: AbortSignal }) => ({
    async *[Symbol.asyncIterator]() {
      let acc = '';
      for (const delta of chunks) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        acc += delta;
        yield { type: 'text_delta', delta, partial: live(acc) };
      }
    },
    result: async () => text(full),
  });
}

describe('SessionSupervisor.completeText：stream 增量', () => {
  let events: AgentWorkerEvent[];
  let supervisor: SessionSupervisor;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.missingModelIds.clear();
    events = [];
    supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: '/tmp/sessions',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const complete = (
    candidates: ReturnType<typeof candidate>[],
    extra: {
      requestId?: string;
      reasoning?: 'high' | 'off';
      idleTimeoutMs?: number;
      timeoutMs?: number;
    } = {}
  ) => ({
    type: 'complete-text' as const,
    requestId: extra.requestId ?? 'btw-1',
    systemPrompt: 'sys',
    userText: 'hi',
    candidates,
    timeoutMs: extra.timeoutMs ?? 1_000,
    ...(extra.idleTimeoutMs ? { idleTimeoutMs: extra.idleTimeoutMs } : {}),
    stream: true as const,
    ...(extra.reasoning ? { reasoning: extra.reasoning } : {}),
  });

  it('stream 时推 text-delta 再 text-completed，并把 reasoning 传给 streamSimple', async () => {
    mocks.streamSimple.mockImplementationOnce(streaming(['hel', 'lo'], ['hmm']));
    supervisor.handleCommand(complete([candidate('fast')], { reasoning: 'high' }));
    await flush();
    expect(mocks.completeSimple).not.toHaveBeenCalled();
    expect(mocks.streamSimple.mock.calls[0]?.[2]).toMatchObject({ reasoning: 'high' });
    expect(events).toEqual([
      { type: 'text-delta', requestId: 'btw-1', text: '', thinking: 'hmm' },
      { type: 'text-delta', requestId: 'btw-1', text: 'hel', thinking: 'hmm' },
      { type: 'text-delta', requestId: 'btw-1', text: 'hello', thinking: 'hmm' },
      { type: 'text-completed', requestId: 'btw-1', text: 'hello' },
    ]);
  });

  it('用户中止流式补全后立刻 aborted，不再试下一个候选', async () => {
    mocks.streamSimple
      .mockImplementationOnce(hangingStream('hel'))
      .mockImplementationOnce(streaming(['nope']));
    supervisor.handleCommand(complete([candidate('slow'), candidate('spare')]));
    await flush();
    expect(events).toEqual([{ type: 'text-delta', requestId: 'btw-1', text: 'hel' }]);
    supervisor.handleCommand({ type: 'abort-complete-text', requestId: 'btw-1' });
    await flush();
    expect(events).toEqual([
      { type: 'text-delta', requestId: 'btw-1', text: 'hel' },
      { type: 'text-failed', requestId: 'btw-1', error: 'aborted' },
    ]);
    expect(mocks.streamSimple).toHaveBeenCalledTimes(1);
  });

  it('流式超时换候选时先清空再推新增量', async () => {
    mocks.streamSimple
      .mockImplementationOnce(hangingStream('hel'))
      .mockImplementationOnce(streaming(['ok']));
    supervisor.handleCommand(complete([candidate('slow'), candidate('good')]));
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(mocks.streamSimple).toHaveBeenCalledTimes(2);
    expect(events).toEqual([
      { type: 'text-delta', requestId: 'btw-1', text: 'hel' },
      { type: 'text-delta', requestId: 'btw-1', text: '' },
      { type: 'text-delta', requestId: 'btw-1', text: 'ok' },
      { type: 'text-completed', requestId: 'btw-1', text: 'ok' },
    ]);
  });

  it('持续收到流式事件会重置空闲计时，总耗时超过空闲阈值也能完成', async () => {
    mocks.streamSimple.mockImplementationOnce(pacedStream(['a', 'b', 'c'], 600));
    supervisor.handleCommand(
      complete([candidate('slow')], { timeoutMs: 5_000, idleTimeoutMs: 1_000 })
    );
    await flush();
    await vi.advanceTimersByTimeAsync(1_800);
    await flush();
    expect(events).toEqual([
      { type: 'text-delta', requestId: 'btw-1', text: 'a' },
      { type: 'text-delta', requestId: 'btw-1', text: 'ab' },
      { type: 'text-delta', requestId: 'btw-1', text: 'abc' },
      { type: 'text-completed', requestId: 'btw-1', text: 'abc' },
    ]);
  });

  it('只有 provider 原始事件、还没有正文时也算有响应，不触发空闲超时', async () => {
    mocks.streamSimple.mockImplementationOnce(
      (
        _model: unknown,
        _context: unknown,
        options: { signal: AbortSignal; onProviderStreamEvent?: () => void }
      ) => ({
        async *[Symbol.asyncIterator]() {
          for (let i = 0; i < 3; i++) {
            await new Promise((resolve) => setTimeout(resolve, 600));
            options.onProviderStreamEvent?.();
          }
          yield { type: 'text_delta', delta: 'ok', partial: live('ok') };
        },
        result: async () => (options.signal.aborted ? text('', 'aborted') : text('ok')),
      })
    );
    supervisor.handleCommand(
      complete([candidate('slow')], { timeoutMs: 5_000, idleTimeoutMs: 1_000 })
    );
    await flush();
    await vi.advanceTimersByTimeAsync(1_800);
    await flush();
    expect(events.at(-1)).toEqual({ type: 'text-completed', requestId: 'btw-1', text: 'ok' });
  });

  it('流式空闲超时会中止候选并报告响应超时', async () => {
    mocks.streamSimple.mockImplementationOnce(hangingStream('hel'));
    supervisor.handleCommand(
      complete([candidate('slow')], { timeoutMs: 5_000, idleTimeoutMs: 1_000 })
    );
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    const failed = events.at(-1) as { type: string; error: string };
    expect(failed.type).toBe('text-failed');
    expect(failed.error).toContain(
      'provider-slow/slow: timed out after 1s without a provider response'
    );
  });
});

describe('SessionSupervisor.completeText：连通性探测允许没有正文', () => {
  let events: AgentWorkerEvent[];
  let supervisor: SessionSupervisor;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.missingModelIds.clear();
    events = [];
    supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: '/tmp/sessions',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const probe = (candidates: ReturnType<typeof candidate>[]) => ({
    type: 'complete-text' as const,
    requestId: 'probe-1',
    systemPrompt: 'You are a connectivity check. Reply with OK.',
    userText: 'ping',
    candidates,
    timeoutMs: 1_000,
    maxTokens: 256,
    probe: true as const,
  });

  /** thinking 模型的典型形态：输出预算全用于思维链，正文为空 */
  const thinkingOnly = (stopReason: string) => ({
    role: 'assistant',
    content: [{ type: 'thinking', text: '想想' }],
    stopReason,
  });

  it('被预算截断（length）且没有正文仍算完成', async () => {
    mocks.completeSimple.mockResolvedValueOnce(thinkingOnly('length'));
    supervisor.handleCommand(probe([candidate('thinker')]));
    await flush();
    expect(events).toEqual([{ type: 'text-completed', requestId: 'probe-1', text: '' }]);
  });

  it('只回了思考内容也算完成', async () => {
    mocks.completeSimple.mockResolvedValueOnce(thinkingOnly('stop'));
    supervisor.handleCommand(probe([candidate('thinker')]));
    await flush();
    expect(events).toEqual([{ type: 'text-completed', requestId: 'probe-1', text: '' }]);
  });

  it('没有 probe 标记的补全仍然把空正文当失败，继续下一个候选', async () => {
    mocks.completeSimple
      .mockResolvedValueOnce(thinkingOnly('length'))
      .mockResolvedValueOnce(text('ok'));
    supervisor.handleCommand({
      type: 'complete-text',
      requestId: 'btw-1',
      systemPrompt: 'sys',
      userText: 'hi',
      candidates: [candidate('thinker'), candidate('good')],
      timeoutMs: 1_000,
    });
    await flush();
    expect(mocks.completeSimple).toHaveBeenCalledTimes(2);
    expect(events).toEqual([{ type: 'text-completed', requestId: 'btw-1', text: 'ok' }]);
  });

  it('探测遇到 error 仍失败，鉴权类问题照旧拦截', async () => {
    mocks.completeSimple.mockResolvedValueOnce({
      role: 'assistant',
      content: [],
      stopReason: 'error',
      errorMessage: '401 Unauthorized',
    });
    supervisor.handleCommand(probe([candidate('thinker')]));
    await flush();
    expect(events).toEqual([
      {
        type: 'text-failed',
        requestId: 'probe-1',
        error: 'provider-thinker/thinker: 401 Unauthorized',
      },
    ]);
  });

  it('候选模型配了推理开启时，辅助补全也带推理档位，不以 off 发送', async () => {
    mocks.completeSimple.mockResolvedValueOnce(text('ok'));
    supervisor.handleCommand({
      type: 'complete-text',
      requestId: 'label-1',
      systemPrompt: 'sys',
      userText: 'hi',
      candidates: [{ ...candidate('reasoner'), reasoning: 'on' as const }],
      timeoutMs: 1_000,
      reasoning: 'off',
    });
    await flush();
    expect(mocks.completeSimple.mock.calls[0]?.[2]).toMatchObject({ reasoning: 'medium' });
  });

  it('reasoningMode=explicit 时调用方显式 off 不被模型推理配置覆盖，也不放大 maxTokens', async () => {
    mocks.completeSimple.mockResolvedValueOnce(text('ok'));
    supervisor.handleCommand({
      type: 'complete-text',
      requestId: 'label-off',
      systemPrompt: 'sys',
      userText: 'hi',
      candidates: [
        {
          ...candidate('reasoner'),
          reasoning: 'on' as const,
          thinkingLevel: 'high' as const,
        },
      ],
      timeoutMs: 1_000,
      maxTokens: 128,
      reasoning: 'off',
      reasoningMode: 'explicit',
    });
    await flush();
    expect(mocks.completeSimple.mock.calls[0]?.[2]).not.toHaveProperty('reasoning');
    expect(mocks.completeSimple.mock.calls[0]?.[2]).toMatchObject({ maxTokens: 128 });
  });

  describe('目录标明不能关闭思考的模型', () => {
    beforeEach(async () => {
      const runtime = await ModelRuntime.create();
      runtime.registerProvider('catalog', {
        api: 'openai-responses',
        models: [{ id: 'always-thinks', reasoning: true, thinkingLevelMap: { off: null } }],
      } as never);
      mocks.completeSimple.mockResolvedValueOnce(text('ok'));
    });

    const run = async (
      extra: { reasoningMode?: 'explicit' },
      overrides: { reasoning?: 'on'; thinkingLevel?: 'high' } = {}
    ) => {
      supervisor.handleCommand({
        type: 'complete-text',
        requestId: 'forced',
        systemPrompt: 'sys',
        userText: 'hi',
        candidates: [{ ...candidate('always-thinks'), ...overrides }],
        timeoutMs: 1_000,
        maxTokens: 128,
        reasoning: 'off',
        ...extra,
      });
      await flush();
      return mocks.completeSimple.mock.calls[0]?.[2];
    };

    it('默认 auto 不额外要求思考，也不放大输出预算', async () => {
      const options = await run({});
      expect(options).not.toHaveProperty('reasoning');
      expect(options).toMatchObject({ maxTokens: 128 });
    });

    it('explicit off 仍带默认档位', async () => {
      expect(await run({ reasoningMode: 'explicit' })).toMatchObject({ reasoning: 'medium' });
    });

    it('用户设了最高思考档时，explicit off 带用户的档位', async () => {
      expect(
        await run({ reasoningMode: 'explicit' }, { reasoning: 'on', thinkingLevel: 'high' })
      ).toMatchObject({ reasoning: 'high' });
    });
  });

  it('候选模型没配推理时不注入推理档位', async () => {
    mocks.completeSimple.mockResolvedValueOnce(text('ok'));
    supervisor.handleCommand({
      type: 'complete-text',
      requestId: 'label-2',
      systemPrompt: 'sys',
      userText: 'hi',
      candidates: [candidate('plain')],
      timeoutMs: 1_000,
    });
    await flush();
    expect(mocks.completeSimple.mock.calls[0]?.[2]).not.toHaveProperty('reasoning');
  });
});

describe('SessionSupervisor.completeText：推理模型的输出预算与失败原因', () => {
  let events: AgentWorkerEvent[];
  let supervisor: SessionSupervisor;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.missingModelIds.clear();
    events = [];
    supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: '/tmp/sessions',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const responses = (modelId: string) => ({
    ...candidate(modelId),
    api: 'openai-responses' as const,
  });

  /**
   * 模拟 magpie 上的 DeepSeek：思考与正文共用 max_output_tokens。
   * 上限不够时思考先把预算吃满，正文为空，按 length 截断（真机：900 token 全是 reasoning）。
   */
  const THINKING_TOKENS: Record<string, number> = { low: 400, medium: 1_500, high: 4_000 };
  const ANSWER_TOKENS = 300;
  function deepseek(answer: string) {
    return async (
      _model: unknown,
      _context: unknown,
      options: { maxTokens?: number; reasoning?: string }
    ) => {
      const thinking = options.reasoning ? (THINKING_TOKENS[options.reasoning] ?? 0) : 0;
      if ((options.maxTokens ?? Infinity) < thinking + ANSWER_TOKENS) {
        return {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: '…' }],
          stopReason: 'length',
        };
      }
      return text(answer);
    };
  }

  it('整理第一阶段：high 推理 + 正文上限 900，思考不会把正文挤空', async () => {
    mocks.completeSimple.mockImplementation(deepseek('{"noop":false}'));
    supervisor.handleCommand({
      type: 'complete-text',
      requestId: 'dream-1',
      systemPrompt: 'sys',
      userText: 'transcript',
      candidates: [responses('deepseek')],
      timeoutMs: 1_000,
      maxTokens: 900,
      reasoning: 'high',
    });
    await flush();
    expect(events).toEqual([
      { type: 'text-completed', requestId: 'dream-1', text: '{"noop":false}' },
    ]);
  });

  it('没开推理的补全按调用方上限原样发出', async () => {
    mocks.completeSimple.mockResolvedValueOnce(text('label'));
    supervisor.handleCommand({
      type: 'complete-text',
      requestId: 'label-1',
      systemPrompt: 'sys',
      userText: 'hi',
      candidates: [responses('plain')],
      timeoutMs: 1_000,
      maxTokens: 128,
      reasoning: 'off',
    });
    await flush();
    expect(mocks.completeSimple.mock.calls[0]?.[2]).toMatchObject({ maxTokens: 128 });
  });

  it('所有候选都失败时，错误里列出每个候选各自的原因', async () => {
    mocks.completeSimple
      .mockResolvedValueOnce({
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: 'Response incomplete: length',
      })
      .mockResolvedValueOnce({
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: '400 thinking.type.enabled is not supported for this model',
      });
    supervisor.handleCommand({
      type: 'complete-text',
      requestId: 'dream-2',
      systemPrompt: 'sys',
      userText: 'transcript',
      candidates: [responses('deepseek'), candidate('opus')],
      timeoutMs: 1_000,
    });
    await flush();
    expect(events).toHaveLength(1);
    const failed = events[0] as { type: string; error: string };
    expect(failed.type).toBe('text-failed');
    expect(failed.error).toContain('provider-deepseek/deepseek: Response incomplete: length');
    expect(failed.error).toContain(
      'provider-opus/opus: 400 thinking.type.enabled is not supported for this model'
    );
  });

  it('回退到只收 adaptive thinking 的 Claude 时，推理档位按 adaptive 发出', async () => {
    // 真实 pi 出口会懒加载 SDK，假时钟推不动：这条用真时钟等补全结束
    vi.useRealTimers();
    vi.stubGlobal('fetch', async () => {
      throw new Error('fixture must not reach the network');
    });
    const payloads: Record<string, unknown>[] = [];
    mocks.completeSimple.mockImplementationOnce(
      async (model: never, context: never, options: Record<string, unknown>) => {
        await anthropicStreamSimple(model, context, {
          ...options,
          apiKey: 'sk-fixture-not-a-real-secret',
          onPayload: (payload: unknown) => {
            payloads.push(payload as Record<string, unknown>);
            throw new Error('payload captured');
          },
        }).result();
        return text('ok');
      }
    );
    supervisor.handleCommand({
      type: 'complete-text',
      requestId: 'dream-3',
      systemPrompt: 'sys',
      userText: 'transcript',
      candidates: [
        {
          ...candidate('claude-opus-5-5'),
          api: 'anthropic-messages' as const,
          baseUrl: 'https://anthropic.invalid',
        },
      ],
      timeoutMs: 1_000,
      maxTokens: 900,
      reasoning: 'high',
    });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.thinking).toMatchObject({ type: 'adaptive' });
  });

  it('complete-text 与 summarize-title 将真实 token 用量按用途标签记入辅助用量账本', async () => {
    const recorded: unknown[] = [];
    const auxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-sup-aux-usage-'));
    const sessionDir = path.join(auxDir, 'sessions');
    fs.mkdirSync(sessionDir, { recursive: true });
    const auxEvents: unknown[] = [];
    const auxSupervisor = new SessionSupervisor({
      emit: (event) => auxEvents.push(event),
      agentDir: path.join(auxDir, 'agent'),
      sessionDir,
      onAuxiliaryUsage: (record) => recorded.push(record),
    });

    try {
      mocks.completeSimple.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"notes":[]}' }],
        stopReason: 'stop',
        timestamp: 1_750_000_000_000,
        usage: { input: 400, output: 100, cacheRead: 50, cacheWrite: 0, totalTokens: 550 },
      });
      auxSupervisor.handleCommand({
        type: 'complete-text',
        requestId: 'dream-usage-1',
        systemPrompt: 'Distill memory entries',
        userText: 'transcript',
        candidates: [candidate('mini')],
        timeoutMs: 1_000,
      });
      await flush();

      expect(auxEvents).toEqual([
        { type: 'text-completed', requestId: 'dream-usage-1', text: '{"notes":[]}' },
      ]);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        id: 'aux:dream-usage-1',
        model: 'mini',
        purpose: 'memory-distill',
        input: 400,
        output: 100,
        cacheRead: 50,
      });

      const ledgerFile = path.join(auxDir, 'usage-ledger', 'auxiliary-usage.jsonl');
      expect(fs.existsSync(ledgerFile)).toBe(true);
      const savedLine = JSON.parse(fs.readFileSync(ledgerFile, 'utf8').trim());
      expect(savedLine).toMatchObject({
        id: 'aux:dream-usage-1',
        purpose: 'memory-distill',
        input: 400,
        output: 100,
      });
    } finally {
      await auxSupervisor.shutdown();
      fs.rmSync(auxDir, { recursive: true, force: true });
    }
  });
});
