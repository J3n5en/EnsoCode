import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Api, AssistantMessageEventStream, Context, Model } from '@earendil-works/pi-ai';
import { streamSimple as responsesStreamSimple } from '@earendil-works/pi-ai/api/openai-responses';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { providerKeyFor } from '@shared/providers/providerKey';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type MockLlmServer, startMockLlmServer } from '../testing/mockLlm';
import {
  registerCustomProviderModels,
  resetCustomProviderRegistryForTests,
} from './customProviderRegistry';
import type { ContextMessage } from './imageContext';
import {
  extractRejectedContextTokens,
  getEffectiveContextWindow,
  getLearnedContextWindow,
  installModelContextCompat,
  isImageRejectionError,
  isRememberedTextOnlyModel,
  recordModelContextRejection,
  recordModelContextSuccess,
  resetModelContextCompatForTests,
  setExplicitModelContextWindow,
} from './modelContextCompat';

// 真实故障：signed thinking + toolCall、没有 text 的 assistant 在 xAI 的 openai-responses
// 出口需要空 message 项，否则下一轮重放失败；同一段上下文给 Kimi 补空则 400
// （$.input[2].content[0].text 为空串）。兼容只属于 Grok 的 wire 出口。
const SIGNATURE = '{"id":"rs_fixture","type":"reasoning"}';
const thinking = { type: 'thinking', thinking: 'need the file', thinkingSignature: SIGNATURE };
const toolCall = { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'a.ts' } };
const STREAM = { fixture: 'stream' } as unknown as AssistantMessageEventStream;
const text = (value: string) => ({ type: 'text', text: value });
const user = (value: string): ContextMessage => ({ role: 'user', content: value, timestamp: 1 });

const XAI = { provider: 'xai', baseUrl: 'https://api.x.ai/v1' };
const RATES = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const LIMITS = { reasoning: true, contextWindow: 256_000, maxTokens: 32_000, cost: RATES };
const USAGE = { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: RATES };
const model = (api: Api, id: string) =>
  Object.assign({}, XAI, { id, name: id, api, input: ['text'] }, LIMITS) as unknown as Model<Api>;
const BASE = { role: 'assistant', api: 'openai-responses' };
const assistant = (
  content: unknown,
  from = { model: 'grok-4.7', provider: 'xai' }
): ContextMessage =>
  Object.assign({}, BASE, from, { usage: USAGE, stopReason: 'toolUse', content });

const contextOf = (messages: ContextMessage[], extra = {}): Context =>
  ({ messages: messages as unknown as Context['messages'], tools: [], ...extra }) as Context;

type StreamSpy = ReturnType<typeof vi.fn>;
type FakeRuntime = ModelRuntime & { stream: StreamSpy; streamSimple: StreamSpy };
const fakeRuntime = (methods: Record<string, unknown>) => methods as unknown as FakeRuntime;

/** 只伪造 runtime 出口；stream/streamSimple 返回同一个流，installer 不消费它。 */
function harness() {
  const stream = vi.fn(() => STREAM);
  const streamSimple = vi.fn(() => STREAM);
  const runtime = fakeRuntime({ stream, streamSimple });
  installModelContextCompat(runtime);
  return { runtime, stream, streamSimple };
}

const passedContext = (spy: StreamSpy, call = 0): Context => spy.mock.calls[call]?.[1] as Context;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function expectPadded(ctx: Context, index: number): void {
  expect(ctx.messages[index]?.content).toEqual([thinking, { type: 'text', text: '' }, toolCall]);
}

describe('installModelContextCompat', () => {
  it.each(['grok-4.7', '  GROK-4.7 ', 'xai/grok-4.7', ' X-AI/Grok-4.7 '])(
    '目标模型 id %j 的 Responses 出口补一个空 text',
    (id) => {
      const { runtime, stream } = harness();
      runtime.stream(
        model('openai-responses', id),
        contextOf([user('go'), assistant([thinking, toolCall])])
      );
      expectPadded(passedContext(stream), 1);
    }
  );
  it.each<[string, Api, string]>([
    ['Kimi', 'openai-responses', 'kimi-k2-thinking'],
    ['DeepSeek', 'openai-responses', 'deepseek-v3'],
    ['未知 id', 'openai-responses', 'mystery-model'],
    ['图片模型', 'openai-responses', 'grok-2-image'],
    ['imagine 模型', 'openai-responses', 'grok-imagine-v0.9'],
    ['embed 模型', 'openai-responses', 'grok-embed'],
    ['未知 vendor', 'openai-responses', 'openrouter/grok-4.7'],
    ['多层 xai', 'openai-responses', 'xai/xai/grok-4.7'],
    ['空尾段', 'openai-responses', 'xai/'],
    ['api anthropic-messages', 'anthropic-messages', 'grok-4.7'],
    ['api openai-completions', 'openai-completions', 'grok-4.7'],
    ['api openai-codex-responses', 'openai-codex-responses', 'grok-4.7'],
    ['api pi-virtual', 'pi-virtual', 'grok-4.7'],
  ])('%s 不碰上下文', (_label, api, id) => {
    const { runtime, stream } = harness();
    const ctx = contextOf([assistant([thinking, toolCall])]);
    runtime.stream(model(api, id), ctx);
    expect(passedContext(stream)).toBe(ctx);
  });
  it.each<[string, unknown]>([
    ['thinking 没有 thinkingSignature', [{ type: 'thinking', thinking: 'no signature' }, toolCall]],
    ['没有 toolCall', [thinking, text('done')]],
    ['已有空 text', [thinking, text(''), toolCall]],
    ['已有空白 text', [thinking, text('  \n'), toolCall]],
    ['text 在 toolCall 之后', [thinking, toolCall, text('trailing')]],
  ])('%s 时不补空 text', (_name, content) => {
    const { runtime, stream } = harness();
    const ctx = contextOf([assistant(content)]);
    runtime.stream(model('openai-responses', 'grok-4.7'), ctx);
    expect(passedContext(stream)).toBe(ctx);
  });
  // Pi 的 transform-messages 把旧 history 的 assistant.content null/undefined 归一为 []，出口包装也必须先判数组。
  const malformed: Array<[string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ['非数组字符串', 'plain text'],
  ];
  it.each(malformed)(
    'assistant 的 content 为 %s 时 raw/simple 都原样透传、不抛错',
    (_name, content) => {
      const { runtime, stream, streamSimple } = harness();
      const ctx = contextOf([assistant(content)]);
      expect(() => runtime.stream(model('openai-responses', 'grok-4.7'), ctx)).not.toThrow();
      expect(() => runtime.streamSimple(model('openai-responses', 'grok-4.7'), ctx)).not.toThrow();
      expect(passedContext(stream)).toBe(ctx);
      expect(passedContext(streamSimple)).toBe(ctx);
    }
  );
  it('只克隆需补空的 message 与父容器：其它消息、metadata、签名和 toolCall 对象不动', () => {
    const { runtime, stream } = harness();
    const signedThinking = { ...thinking };
    const call = { ...toolCall };
    const untouched = assistant([thinking, text('done')]);
    const target = assistant([signedThinking, call], { model: 'kimi-k2', provider: 'moonshotai' });
    const ctx = deepFreeze(contextOf([user('go'), untouched, target], { systemPrompt: 'system' }));
    runtime.stream(model('openai-responses', 'grok-4.7'), ctx);
    const out = passedContext(stream);
    expect(out).not.toBe(ctx);
    expect(out.messages).not.toBe(ctx.messages);
    expect(out.systemPrompt).toBe('system');
    expect(out.messages[0]).toBe(ctx.messages[0]);
    expect(out.messages[1]).toBe(ctx.messages[1]);
    const padded = out.messages[2] as ContextMessage;
    expect(padded).not.toBe(ctx.messages[2]);
    expect(padded).toMatchObject({
      model: 'kimi-k2',
      provider: 'moonshotai',
      stopReason: 'toolUse',
    });
    const content = padded.content as Record<string, unknown>[];
    expect(content[0]).toBe(signedThinking);
    expect(content[1]).toEqual({ type: 'text', text: '' });
    expect(content[2]).toBe(call);
  });
  it('按目标模型判定，不看历史记录里的 model/provider', () => {
    const { runtime, streamSimple } = harness();
    const fromGrok = assistant([thinking, toolCall], { model: 'grok-4.7', provider: 'xai' });
    const fromKimi = assistant([thinking, toolCall], { model: 'kimi-k2', provider: 'moonshotai' });
    const [toKimi, toGrok] = [contextOf([fromGrok]), contextOf([fromKimi])];
    runtime.streamSimple(model('openai-responses', 'kimi-k2'), toKimi);
    runtime.streamSimple(model('openai-responses', 'grok-4.7'), toGrok);
    expect(passedContext(streamSimple, 0)).toBe(toKimi);
    expectPadded(passedContext(streamSimple, 1), 0);
  });
  it('stream / streamSimple 都包，model、调用方 options、this 与返回的流原样透传', () => {
    const { runtime, stream, streamSimple } = harness();
    const grok = model('openai-responses', 'grok-4.7');
    const options = { maxTokens: 64 };
    const ctx = contextOf([user('go'), assistant([thinking, toolCall])]);
    expect(runtime.stream(grok, ctx, options)).toBe(STREAM);
    expect(runtime.streamSimple(grok, ctx, options)).toBe(STREAM);
    for (const spy of [stream, streamSimple]) {
      expect(spy).toHaveBeenCalledTimes(1);
      const [modelArg, contextArg, optionsArg] = spy.mock.calls[0] as unknown[];
      expect(modelArg).toBe(grok);
      expect(optionsArg).toMatchObject(options);
      expect(spy.mock.contexts[0]).toBe(runtime);
      expectPadded(contextArg as Context, 1);
    }
  });
  it('重复安装不叠加，runtime 缺方法时不抛错', () => {
    const { runtime, stream } = harness();
    const firstStream = runtime.stream;
    installModelContextCompat(runtime);
    expect(runtime.stream).toBe(firstStream);
    const ctx = contextOf([assistant([thinking, toolCall])]);
    runtime.stream(model('openai-responses', 'grok-4.7'), ctx);
    expect(stream).toHaveBeenCalledTimes(1);
    expect(passedContext(stream).messages[0]?.content).toHaveLength(3);
    const onlyStreamSpy = vi.fn(() => STREAM);
    const onlyStream = fakeRuntime({ stream: onlyStreamSpy });
    expect(() => installModelContextCompat(onlyStream)).not.toThrow();
    onlyStream.stream(model('openai-responses', 'grok-4.7'), ctx);
    expect(passedContext(onlyStreamSpy).messages[0]?.content).toHaveLength(3);
    expect(() => installModelContextCompat(fakeRuntime({}))).not.toThrow();
  });
});

// 真实故障：magpie 网关上的 DeepSeek 把输出预算截断报成 incomplete_details.reason = "length"
// （OpenAI 官方是 "max_output_tokens"），pi 把它当错误，连带截断前的正文一起丢掉。
describe('Responses 出口的 incomplete length 截断', () => {
  const DEEPSEEK = Object.assign(model('openai-responses', 'group/deepseek-v4.1-flash-1017'), {
    provider: 'magpie',
    baseUrl: 'https://magpie.invalid/v1',
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** 只伪造传输层：pi 真实解析 Responses 事件 */
  function incompleteSse(terminal: string, reason: string, answer: string): Response {
    const part = { type: 'output_text', text: answer, annotations: [] };
    const item = {
      id: 'msg_fixture',
      type: 'message',
      role: 'assistant',
      status: 'incomplete',
      content: [part],
    };
    const response = {
      id: 'resp_fixture',
      object: 'response',
      created_at: 1,
      model: DEEPSEEK.id,
      status: 'incomplete',
      incomplete_details: { reason },
      max_output_tokens: 900,
      output: answer ? [item] : [],
      usage: {
        input_tokens: 60,
        output_tokens: 900,
        total_tokens: 960,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: answer ? 880 : 900 },
      },
    };
    const position = { item_id: item.id, output_index: 0, content_index: 0 };
    const textEvents = answer
      ? [
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: { ...item, status: 'in_progress', content: [] },
          },
          { type: 'response.content_part.added', ...position, part: { ...part, text: '' } },
          { type: 'response.output_text.delta', ...position, delta: answer },
          { type: 'response.output_text.done', ...position, text: answer },
          { type: 'response.content_part.done', ...position, part },
          { type: 'response.output_item.done', output_index: 0, item },
        ]
      : [];
    const events = [
      {
        type: 'response.created',
        response: { ...response, status: 'in_progress', output: [], usage: null },
      },
      ...textEvents,
      { type: terminal, response },
    ];
    return new Response(
      events
        .map(
          (event, sequence_number) =>
            `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`
        )
        .join(''),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );
  }

  async function complete(response: Response) {
    vi.stubGlobal('fetch', async () => response);
    const runtime = fakeRuntime({ streamSimple: responsesStreamSimple });
    installModelContextCompat(runtime);
    return runtime
      .streamSimple(DEEPSEEK, contextOf([user('hi')]), {
        apiKey: 'sk-fixture-not-a-real-secret',
        maxTokens: 900,
        reasoning: 'high',
      })
      .result();
  }

  it.each(['response.incomplete', 'response.completed'])(
    '%s 带 reason length：按正常截断返回，已有正文照常保留',
    async (terminal) => {
      const message = await complete(incompleteSse(terminal, 'length', '{"noop": true}'));
      expect(message.errorMessage).toBeUndefined();
      expect(message).toMatchObject({
        stopReason: 'length',
        content: [{ type: 'text', text: '{"noop": true}' }],
      });
    }
  );

  it('900 token 全花在思考上：是 length 截断而不是错误', async () => {
    const message = await complete(incompleteSse('response.incomplete', 'length', ''));
    expect(message.errorMessage).toBeUndefined();
    expect(message.stopReason).toBe('length');
  });

  it('其它 incomplete 原因（content_filter）仍是错误', async () => {
    const message = await complete(incompleteSse('response.incomplete', 'content_filter', 'x'));
    expect(message.stopReason).toBe('error');
    expect(message.errorMessage).toContain('content_filter');
  });
});

describe('image-rejection detection & learned context window helpers', () => {
  beforeEach(() => {
    resetModelContextCompatForTests();
  });

  it('distinguishes capability image-rejection errors from image-size errors', () => {
    expect(isImageRejectionError('Invalid content type: image_url is not supported')).toBe(true);
    expect(isImageRejectionError('This model does not support image blocks.')).toBe(true);
    expect(isImageRejectionError('该模型不支持图片输入')).toBe(true);
    expect(isImageRejectionError('Image is too large: exceeds maximum file size 5MB')).toBe(false);
    expect(isImageRejectionError('Rate limit exceeded')).toBe(false);
  });

  it('does not mistake a complaint about one image for a text-only model', () => {
    for (const message of [
      'Cannot process image: corrupted data',
      'cannot read image file',
      "Unsupported media type: 'image/svg+xml'. Supported: image/png, image/jpeg",
      'This model does not support images larger than 8000 pixels',
      'The model does not support image type heic',
      'This model does not support image generation',
    ]) {
      expect(isImageRejectionError(message), message).toBe(false);
    }
    for (const message of [
      'This model cannot process images',
      'The model does not support image input',
      'Unsupported content type: image_url',
      'No endpoints found that support image input. vision is not supported',
    ]) {
      expect(isImageRejectionError(message), message).toBe(true);
    }
  });

  it('learns rejectedSize * 0.85 floored by last known successful size and honors explicit settings', () => {
    expect(
      extractRejectedContextTokens(
        "This model's maximum context length is 32768 tokens. However, your messages resulted in 40,000 tokens."
      )
    ).toBe(40_000);
    expect(extractRejectedContextTokens('prompt is too long: 213462 tokens > 200000 maximum')).toBe(
      213_462
    );

    recordModelContextSuccess('p', 'auto', 20_000);
    expect(recordModelContextRejection('p', 'auto', 40_000)).toBe(34_000);
    expect(getLearnedContextWindow('p', 'auto')).toBe(34_000);

    // Floored by last known successful size when rejectedSize * 0.85 drops below it
    recordModelContextSuccess('p', 'floored', 36_000);
    expect(recordModelContextRejection('p', 'floored', 40_000)).toBe(36_000);

    // Explicit user-configured context window is never overridden
    setExplicitModelContextWindow('p', 'explicit', 65_536);
    expect(recordModelContextRejection('p', 'explicit', 40_000)).toBe(65_536);
    expect(
      getEffectiveContextWindow({ provider: 'p', id: 'explicit', contextWindow: 128_000 })
    ).toBe(65_536);
  });
});

describe('image-rejection self-healing & learned context window end-to-end against MockLlmServer', () => {
  const servers: MockLlmServer[] = [];
  const tempDirs: string[] = [];

  beforeEach(() => {
    resetModelContextCompatForTests();
    resetCustomProviderRegistryForTests();
  });

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function createRuntime(): Promise<ModelRuntime> {
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-compat-e2e-'));
    tempDirs.push(dir);
    mkdirSync(dir, { recursive: true });
    const runtime = await ModelRuntime.create({
      authPath: path.join(dir, 'auth.json'),
      modelsPath: null,
      refreshOnCreate: false,
    });
    installModelContextCompat(runtime);
    return runtime;
  }

  it.each(['openai-completions', 'anthropic-messages'] as const)(
    '%s: custom model defaults to image-capable, self-heals on image rejection, and remembers text-only',
    async (api) => {
      const server = await startMockLlmServer();
      servers.push(server);
      server.setResponder((req) => {
        if (req.hasImage) return { kind: 'image-rejection' };
        return {
          kind: 'stream',
          textChunks: ['recovered without image'],
          usage: { input: 20, output: 5 },
        };
      });

      const runtime = await createRuntime();
      const endpoint = {
        api,
        baseUrl: api === 'anthropic-messages' ? server.anthropicBaseUrl : server.openaiBaseUrl,
        apiKey: 'sk-test-compat',
      };
      registerCustomProviderModels(runtime, endpoint, [{ id: 'custom-text-model' }]);
      const providerId = providerKeyFor(endpoint);
      const registered = runtime.getModel(providerId, 'custom-text-model')!;

      // Custom model starts image-capable (NOT stripped upfront)
      expect(registered.input).toContain('image');
      expect(isRememberedTextOnlyModel(providerId, 'custom-text-model')).toBe(false);

      const imageContext: Context = {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What is in this screenshot?' },
              {
                type: 'image',
                data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
                mimeType: 'image/png',
              },
            ],
            timestamp: 1,
          },
        ],
      };

      // Turn 1: sends image -> rejected -> remembers text-only -> retries without image -> succeeds
      const first = await runtime
        .streamSimple(registered, imageContext, { apiKey: 'sk-test-compat', maxRetries: 0 })
        .result();
      expect(first.stopReason).toBe('stop');
      expect(first.content).toEqual([{ type: 'text', text: 'recovered without image' }]);
      expect(server.requests).toHaveLength(2);
      expect(server.requests[0]?.hasImage).toBe(true);
      expect(server.requests[1]?.hasImage).toBe(false);
      expect(isRememberedTextOnlyModel(providerId, 'custom-text-model')).toBe(true);

      // Turn 2: already remembered as text-only -> strips image upfront in a single request
      const second = await runtime
        .streamSimple(registered, imageContext, { apiKey: 'sk-test-compat', maxRetries: 0 })
        .result();
      expect(second.stopReason).toBe('stop');
      expect(server.requests).toHaveLength(3);
      expect(server.requests[2]?.hasImage).toBe(false);
    }
  );

  it('learns effective context window from context-length rejection (0.85x floored by last success) while honoring explicit user window', async () => {
    const server = await startMockLlmServer();
    servers.push(server);
    server.enqueue(
      { kind: 'stream', textChunks: ['ok1'], usage: { input: 20_000, output: 10 } },
      { kind: 'context-window-exceeded', maxTokens: 32_768, requestedTokens: 40_000 },
      { kind: 'stream', textChunks: ['ok2'], usage: { input: 36_000, output: 10 } },
      { kind: 'context-window-exceeded', maxTokens: 32_768, requestedTokens: 40_000 },
      { kind: 'context-window-exceeded', maxTokens: 32_768, requestedTokens: 40_000 }
    );

    const runtime = await createRuntime();
    const endpoint = {
      api: 'openai-completions' as const,
      baseUrl: server.openaiBaseUrl,
      apiKey: 'sk-test-ctx',
    };
    registerCustomProviderModels(runtime, endpoint, [
      { id: 'auto-window-model' },
      { id: 'explicit-window-model', contextWindow: 65_536 },
    ]);
    const providerId = providerKeyFor(endpoint);
    const autoModel = runtime.getModel(providerId, 'auto-window-model')!;
    const explicitModel = runtime.getModel(providerId, 'explicit-window-model')!;

    const ctx: Context = { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] };

    // 1. Successful request at 20,000 input tokens
    const ok1 = await runtime
      .streamSimple(autoModel, ctx, { apiKey: 'sk-test-ctx', maxRetries: 0 })
      .result();
    expect(ok1.stopReason).toBe('stop');

    // 2. Context-length rejection at 40,000 -> learns 40_000 * 0.85 = 34_000
    const err1 = await runtime
      .streamSimple(autoModel, ctx, { apiKey: 'sk-test-ctx', maxRetries: 0 })
      .result();
    expect(err1.stopReason).toBe('error');
    expect(getEffectiveContextWindow(autoModel)).toBe(34_000);
    expect(autoModel.contextWindow).toBe(34_000);

    // 3. Larger success at 36,000 then rejection at 40,000 -> floored at 36,000 (not 34,000)
    await runtime.streamSimple(autoModel, ctx, { apiKey: 'sk-test-ctx', maxRetries: 0 }).result();
    await runtime.streamSimple(autoModel, ctx, { apiKey: 'sk-test-ctx', maxRetries: 0 }).result();
    expect(getEffectiveContextWindow(autoModel)).toBe(36_000);
    expect(autoModel.contextWindow).toBe(36_000);

    // 4. Explicit user-configured contextWindow (65,536) is NOT overridden by rejection
    const explicitErr = await runtime
      .streamSimple(explicitModel, ctx, { apiKey: 'sk-test-ctx', maxRetries: 0 })
      .result();
    expect(explicitErr.stopReason).toBe('error');
    expect(getEffectiveContextWindow(explicitModel)).toBe(65_536);
    expect(explicitModel.contextWindow).toBe(65_536);
  });

  it('never raises the window above the declared one, and ignores rejections without a token count', async () => {
    const server = await startMockLlmServer();
    servers.push(server);
    const runtime = await createRuntime();
    const endpoint = {
      api: 'openai-completions' as const,
      baseUrl: server.openaiBaseUrl,
      apiKey: 'sk-test-cap',
    };
    registerCustomProviderModels(runtime, endpoint, [{ id: 'big-jump' }, { id: 'too-large' }]);
    const providerId = providerKeyFor(endpoint);
    const ctx: Context = { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] };
    const send = (model: Model<Api>) =>
      runtime.streamSimple(model, ctx, { apiKey: 'sk-test-cap', maxRetries: 0 }).result();
    // The session keeps this object and compacts by its contextWindow.
    const bigJump = runtime.getModel(providerId, 'big-jump')!;
    const tooLarge = runtime.getModel(providerId, 'too-large')!;

    // Switching from a 1M-context model: the request is far above the 128k window. Learning
    // 0.85 * 500k would push the compaction threshold past what the model accepts.
    server.enqueue({
      kind: 'context-window-exceeded',
      maxTokens: 128_000,
      requestedTokens: 500_000,
    });
    expect((await send(bigJump)).stopReason).toBe('error');
    expect(bigJump.contextWindow).toBe(128_000);

    // A byte-size limit (large screenshots) says nothing about the token window.
    server.enqueue({
      kind: 'http-error',
      status: 413,
      message: 'request_too_large: Request exceeds the maximum size',
    });
    expect((await send(tooLarge)).stopReason).toBe('error');
    expect(tooLarge.contextWindow).toBe(128_000);
  });

  it('only remembers a model as text-only once the request without images went through', async () => {
    const server = await startMockLlmServer();
    servers.push(server);
    server.enqueue(
      { kind: 'stream', textChunks: ['a cat'] },
      { kind: 'image-rejection' },
      { kind: 'http-error', status: 400, message: 'unrelated failure' }
    );
    const runtime = await createRuntime();
    const endpoint = {
      api: 'openai-completions' as const,
      baseUrl: server.openaiBaseUrl,
      apiKey: 'sk-test-memo',
    };
    registerCustomProviderModels(runtime, endpoint, [{ id: 'vlm' }]);
    const providerId = providerKeyFor(endpoint);
    const send = () =>
      runtime
        .streamSimple(
          runtime.getModel(providerId, 'vlm')!,
          {
            messages: [
              {
                role: 'user',
                content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }],
                timestamp: 1,
              },
            ],
          },
          { apiKey: 'sk-test-memo', maxRetries: 0 }
        )
        .result();
    expect((await send()).stopReason).toBe('stop');
    expect(isRememberedTextOnlyModel(providerId, 'vlm')).toBe(false);

    expect((await send()).stopReason).toBe('error');
    expect(server.requests).toHaveLength(3);
    expect(isRememberedTextOnlyModel(providerId, 'vlm')).toBe(false);
  });
});
