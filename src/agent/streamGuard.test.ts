import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  isRetryableAssistantError,
  type Model,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { streamSimple as anthropicStreamSimple } from '@earendil-works/pi-ai/api/anthropic-messages';
import { streamSimple as completionsStreamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { streamSimple as responsesStreamSimple } from '@earendil-works/pi-ai/api/openai-responses';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type MockLlmServer, startMockLlmServer } from '../testing/mockLlm';
import { createPersistentReasoning } from './persistentReasoning';
import {
  findRepetitionCycle,
  guardStream,
  STREAM_IDLE_TIMEOUT_MS,
  STREAM_MAX_LIFETIME_MS,
  TOOL_ARG_REPETITION_MAX_PERIOD,
} from './streamGuard';

const model = (baseUrl = 'https://api.example.com/v1') =>
  ({ api: 'openai-completions', provider: 'test', id: 'm', baseUrl }) as unknown as Model<Api>;

const message = (text = ''): AssistantMessage => ({
  role: 'assistant',
  api: 'openai-completions',
  provider: 'test',
  model: 'm',
  content: text ? [{ type: 'text', text }] : [],
  timestamp: 0,
  stopReason: 'stop',
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});

function fakeInner() {
  const state: { stream?: AssistantMessageEventStream; signal?: AbortSignal } = {};
  const inner = (_model: Model<Api>, _context: unknown, options?: unknown) => {
    state.signal = (options as { signal?: AbortSignal } | undefined)?.signal;
    state.stream = createAssistantMessageEventStream();
    return state.stream;
  };
  return { inner, state };
}

async function collect(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe('findRepetitionCycle', () => {
  it('识别短周期的逐字复读', () => {
    const hit = findRepetitionCycle(`Intro text. ${'I will check the file. '.repeat(400)}`);
    expect(hit?.period).toBe('I will check the file. '.length);
    expect(hit?.span).toBeGreaterThanOrEqual(4000);
  });

  it('识别段落级循环', () => {
    const paragraph = `${'The build failed because the config is missing. '.repeat(3)}Let me retry.\n`;
    const hit = findRepetitionCycle(paragraph.repeat(30));
    expect(hit?.period).toBe(paragraph.length);
  });

  it('正常长文本、少量重复与短的重复片段都不算', () => {
    const prose = Array.from(
      { length: 400 },
      (_, i) => `Line ${i}: value ${(i * 7919) % 1000} processed.`
    ).join('\n');
    expect(findRepetitionCycle(prose)).toBeUndefined();
    expect(findRepetitionCycle('ok. '.repeat(200))).toBeUndefined();
    const block = 'x'.repeat(1500);
    expect(findRepetitionCycle(`${block}\n${block}\n${block}`)).toBeUndefined();
  });

  it('支持 maxPeriod 限制（工具参数只拦 <= 256 字符的重复单元）', () => {
    const shortUnit = '{"line":"repeat"},';
    expect(
      findRepetitionCycle(shortUnit.repeat(300), { maxPeriod: TOOL_ARG_REPETITION_MAX_PERIOD })
    ).toMatchObject({ period: shortUnit.length });

    const longUnit = `${'a'.repeat(270)}X`;
    expect(
      findRepetitionCycle(longUnit.repeat(20), { maxPeriod: TOOL_ARG_REPETITION_MAX_PERIOD })
    ).toBeUndefined();
  });
});

describe('guardStream', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('正常流原样转发并给出最终结果', async () => {
    const { inner, state } = fakeInner();
    const out = guardStream(inner)(model(), { messages: [] }, {});
    const done = collect(out);
    const partial = message('hi');
    state.stream!.push({ type: 'start', partial: message() });
    state.stream!.push({ type: 'text_delta', contentIndex: 0, delta: 'hi', partial });
    state.stream!.push({ type: 'done', reason: 'stop', message: partial });
    state.stream!.end();
    const events = await done;
    expect(events.map((e) => e.type)).toEqual(['start', 'text_delta', 'done']);
    expect((await out.result()).content).toEqual([{ type: 'text', text: 'hi' }]);
  });

  it('长时间没有任何事件：中断上游并以可重试错误结束，期间先报一次卡顿', async () => {
    const { inner, state } = fakeInner();
    const stalls: number[] = [];
    const out = guardStream(inner, { onStall: (ms) => stalls.push(ms) })(
      model(),
      { messages: [] },
      {}
    );
    const done = collect(out);
    state.stream!.push({ type: 'start', partial: message() });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(stalls).toEqual([90_000]);
    expect(state.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS);
    expect(state.signal?.aborted).toBe(true);
    const events = await done;
    const last = events.at(-1);
    expect(last?.type).toBe('error');
    const error = (await out.result()) as AssistantMessage;
    expect(error.stopReason).toBe('error');
    expect(error.errorMessage).toMatch(/timed out/);
    expect(isRetryableAssistantError(error)).toBe(true);
    // 上游被中断后迟到的事件不再外泄
    state.stream!.push({ type: 'error', reason: 'aborted', error: message() });
    expect(stalls).toHaveLength(1);
  });

  it('事件持续到达时不会超时', async () => {
    const { inner, state } = fakeInner();
    const out = guardStream(inner)(model(), { messages: [] }, {});
    const done = collect(out);
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS - 1000);
      state.stream!.push({ type: 'text_delta', contentIndex: 0, delta: 'x', partial: message() });
    }
    expect(state.signal?.aborted).toBe(false);
    state.stream!.push({ type: 'done', reason: 'stop', message: message('x') });
    expect((await done).at(-1)?.type).toBe('done');
  });

  it('本机模型放宽空闲上限（长 prefill）', async () => {
    const { inner, state } = fakeInner();
    guardStream(inner)(model('http://127.0.0.1:8080/v1'), { messages: [] }, {});
    await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS + 1000);
    expect(state.signal?.aborted).toBe(false);
  });

  it('事件持续涓流但总时长超过寿命上限：中断上游并以可重试错误结束', async () => {
    const { inner, state } = fakeInner();
    const out = guardStream(inner)(model(), { messages: [] }, {});
    const done = collect(out);
    const steps = Math.ceil(STREAM_MAX_LIFETIME_MS / 60_000) + 1;
    for (let i = 0; i < steps && !state.signal?.aborted; i++) {
      state.stream!.push({ type: 'text_delta', contentIndex: 0, delta: 'x', partial: message() });
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(state.signal?.aborted).toBe(true);
    expect((await done).at(-1)?.type).toBe('error');
    const error = (await out.result()) as AssistantMessage;
    expect(error.errorMessage).toMatch(/timed out/);
    expect(isRetryableAssistantError(error)).toBe(true);
  });

  it('本机模型不设寿命上限', async () => {
    const { inner, state } = fakeInner();
    guardStream(inner)(model('http://localhost:11434/v1'), { messages: [] }, {});
    for (let i = 0; i < Math.ceil(STREAM_MAX_LIFETIME_MS / 60_000) + 5; i++) {
      state.stream!.push({ type: 'text_delta', contentIndex: 0, delta: 'x', partial: message() });
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(state.signal?.aborted).toBe(false);
  });

  it('持久请求有进展时可超过普通流的一小时上限，取消仍会传到上游', async () => {
    const { inner, state } = fakeInner();
    const astra = { ...model(), id: 'gpt-6.3-astra', api: 'openai-responses', reasoning: true };
    const controller = new AbortController();
    const opts = createPersistentReasoning()('turn', astra, { signal: controller.signal });
    guardStream(inner)(astra, { messages: [] }, opts);
    for (let minute = 0; minute <= 60; minute++) {
      state.stream?.push({
        type: 'thinking_delta',
        contentIndex: 0,
        delta: 'x',
        partial: message(),
      });
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(state.signal?.aborted).toBe(false);
    controller.abort();
    expect(state.signal?.aborted).toBe(true);
  });

  it('持久推理只有托管时钟事件时不算断流，停止收到事件仍有空闲保护', async () => {
    const { inner, state } = fakeInner();
    const astra = { ...model(), id: 'gpt-6.3-astra', api: 'openai-responses', reasoning: true };
    const observed = vi.fn();
    const opts = createPersistentReasoning()('turn', astra, { onProviderStreamEvent: observed });
    let streamOptions: SimpleStreamOptions | undefined;
    const stream = guardStream(
      (m, ctx, options) => {
        streamOptions = options as SimpleStreamOptions;
        return inner(m, ctx, options);
      },
      { onStall: vi.fn() }
    )(astra, { messages: [] }, opts);
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS / 2);
      await streamOptions?.onProviderStreamEvent?.(
        { type: 'response.output_item.done', item: { type: 'clock_call' } },
        astra
      );
    }
    expect(observed).toHaveBeenCalledTimes(3);
    expect(state.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS);
    expect((await stream.result()).stopReason).toBe('error');
    expect(state.signal?.aborted).toBe(true);
  });

  it('输出陷入逐字复读：中断上游，以不可重试错误结束并截掉重复部分', async () => {
    const { inner, state } = fakeInner();
    const out = guardStream(inner)(model(), { messages: [] }, {});
    const done = collect(out);
    const unit = 'Let me look at the file again. ';
    let text = 'Start. ';
    for (let i = 0; i < 300; i++) {
      text += unit;
      state.stream!.push({
        type: 'text_delta',
        contentIndex: 0,
        delta: unit,
        partial: message(text),
      });
    }
    const events = await done;
    expect(state.signal?.aborted).toBe(true);
    expect(events.at(-1)?.type).toBe('error');
    const error = (await out.result()) as AssistantMessage;
    expect(error.errorMessage).toMatch(/repetition/);
    expect(isRetryableAssistantError(error)).toBe(false);
    const kept = error.content[0];
    expect(kept?.type === 'text' && kept.text.length).toBeLessThan(text.length);
    expect(kept?.type === 'text' && kept.text.startsWith('Start. ')).toBe(true);
  });

  it('上游未推终态事件就结束时，以上游 result() 收尾', async () => {
    const { inner, state } = fakeInner();
    const out = guardStream(inner)(model(), { messages: [] }, {});
    state.stream!.push({ type: 'text_delta', contentIndex: 0, delta: 'x', partial: message('x') });
    state.stream!.end(message('x'));
    expect((await out.result()).content).toEqual([{ type: 'text', text: 'x' }]);
  });

  it('调用方中断会传给上游', () => {
    const { inner, state } = fakeInner();
    const controller = new AbortController();
    guardStream(inner)(model(), { messages: [] }, { signal: controller.signal });
    expect(state.signal?.aborted).toBe(false);
    controller.abort();
    expect(state.signal?.aborted).toBe(true);
  });

  it('toolcall_delta 参数陷入复读：本机与远端模型都立即中断，不无限续命空闲计时器', async () => {
    const { inner, state } = fakeInner();
    // 使用本机地址（无 1h 总寿命上限），验证仍受工具参数复读保护
    const out = guardStream(inner)(model('http://127.0.0.1:11434/v1'), { messages: [] }, {});
    const done = collect(out);
    const partialWithTool: AssistantMessage = {
      ...message(),
      content: [{ type: 'toolCall', id: 'call_1', name: 'write', arguments: {} }],
    };
    state.stream!.push({ type: 'start', partial: message() });
    state.stream!.push({ type: 'toolcall_start', contentIndex: 0, partial: partialWithTool });
    const unit = '\\n  "item": "loop_value",';
    for (let i = 0; i < 800; i++) {
      state.stream!.push({
        type: 'toolcall_delta',
        contentIndex: 0,
        delta: unit,
        partial: partialWithTool,
      });
    }
    const events = await done;
    expect(state.signal?.aborted).toBe(true);
    expect(events.at(-1)?.type).toBe('error');
    const error = (await out.result()) as AssistantMessage;
    expect(error.errorMessage).toMatch(
      /Tool call "write" arguments entered an exact repetition loop/
    );
    expect(isRetryableAssistantError(error)).toBe(false);
    const block = error.content[0];
    expect(block?.type === 'toolCall' && block.argumentsError).toMatch(/repetition loop/);
  });

  it('写出规整的重复数据（64×64 空地图、大段静音音频 Base64）不算复读，调用照常完成', async () => {
    const row = `[${Array(64).fill('0').join(', ')}],\\n`;
    for (const args of [
      `{"path":"map.json","content":"[${row.repeat(64)}]"}`,
      `{"path":"beep.txt","content":"UklGRiQAAABXQVZF${'A'.repeat(12_000)}"}`,
    ]) {
      const { inner, state } = fakeInner();
      const out = guardStream(inner)(model(), { messages: [] }, {});
      const done = collect(out);
      const partial: AssistantMessage = {
        ...message(),
        content: [{ type: 'toolCall', id: 'call_map', name: 'write', arguments: {} }],
      };
      state.stream!.push({ type: 'start', partial });
      state.stream!.push({ type: 'toolcall_start', contentIndex: 0, partial });
      for (let i = 0; i < args.length; i += 20) {
        state.stream!.push({
          type: 'toolcall_delta',
          contentIndex: 0,
          delta: args.slice(i, i + 20),
          partial,
        });
      }
      state.stream!.push({ type: 'done', reason: 'toolUse', message: partial });
      expect((await done).at(-1)?.type).toBe('done');
      expect(state.signal?.aborted).toBe(false);
    }
  });

  it('超大但非复读的 toolcall_delta（超过 32KB）正常完成，尾部进入复读后仍能检出', async () => {
    const { inner, state } = fakeInner();
    const out = guardStream(inner)(model('http://127.0.0.1:11434/v1'), { messages: [] }, {});
    const done = collect(out);
    const partialWithTool: AssistantMessage = {
      ...message(),
      content: [{ type: 'toolCall', id: 'call_2', name: 'write', arguments: {} }],
    };
    state.stream!.push({ type: 'start', partial: message() });
    state.stream!.push({ type: 'toolcall_start', contentIndex: 0, partial: partialWithTool });
    // 先推送 40KB 非重复代码参数
    for (let i = 0; i < 800; i++) {
      state.stream!.push({
        type: 'toolcall_delta',
        contentIndex: 0,
        delta: `const line_${i} = ${(i * 7919) % 100000};\n`,
        partial: partialWithTool,
      });
    }
    expect(state.signal?.aborted).toBe(false);
    // 然后在尾部进入复读
    const loopUnit = 'retry_segment_loop_12345 ';
    for (let i = 0; i < 800; i++) {
      state.stream!.push({
        type: 'toolcall_delta',
        contentIndex: 0,
        delta: loopUnit,
        partial: partialWithTool,
      });
    }
    await done;
    expect(state.signal?.aborted).toBe(true);
    expect((await out.result()).errorMessage).toMatch(/repetition loop/);
  });
});

describe('guardStream end-to-end against MockLlmServer (incl. local model)', () => {
  const servers: MockLlmServer[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await server.close();
    }
  });

  it.each([
    ['openai-completions', completionsStreamSimple] as const,
    ['openai-responses', responsesStreamSimple] as const,
    ['anthropic-messages', anthropicStreamSimple] as const,
  ])('%s: 本机 loopback 端点工具参数无限复读会立即中断并向上游发 abort', async (api, streamFn) => {
    const server = await startMockLlmServer();
    servers.push(server);
    server.enqueue({
      kind: 'tool-arg-repetition',
      toolName: 'write',
      unit: 'stuck_arg_chunk_repeat_',
      repeatCount: Number.POSITIVE_INFINITY,
    });

    const localModel = {
      id: 'local-qwen',
      name: 'local-qwen',
      api,
      provider: api === 'anthropic-messages' ? 'anthropic' : 'local',
      baseUrl: api === 'anthropic-messages' ? server.anthropicBaseUrl : server.openaiBaseUrl,
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      contextWindow: 32_768,
      maxTokens: 4_096,
    } as Model<Api>;

    const guarded = guardStream(streamFn as unknown as Parameters<typeof guardStream>[0]);
    const stream = guarded(
      localModel,
      { messages: [{ role: 'user', content: 'write a file', timestamp: 1 }] },
      { apiKey: 'test-key' }
    );
    const final = await stream.result();

    expect(final.stopReason).toBe('error');
    expect(final.errorMessage).toMatch(
      /Tool call "write" arguments entered an exact repetition loop/
    );
    expect(isRetryableAssistantError(final)).toBe(false);
    // 等待服务端 socket close 事件落地
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.abortedByClient).toBe(true);
  });
});
