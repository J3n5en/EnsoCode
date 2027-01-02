import { zstdDecompressSync } from 'node:zlib';
import {
  type Context,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type Model,
  normalizeContext,
  type Provider,
} from '@earendil-works/pi-ai';
import { streamSimple as completionsStreamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import {
  stream as responsesStream,
  streamSimple as responsesStreamSimple,
} from '@earendil-works/pi-ai/api/openai-responses';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withOpenAIResponsesRouting } from './openaiResponsesRouting';
import { resolveBaseModel } from './supervisor';
import { createSecretaryTools } from './tools/secretary';

const BASE_URL = 'https://responses-strict-fixture.invalid/v1';
const API_KEY = 'sk-fixture-responses-strict-not-a-real-secret';
const MODEL_ID = 'gpt-6.3-astra';

const MODEL_CONFIG = {
  api: 'openai-responses' as const,
  baseUrl: BASE_URL,
  apiKey: API_KEY,
  modelId: MODEL_ID,
  settingsProviderId: 'responses-strict-fixture-provider',
  contextWindow: 128_000,
  maxTokens: 32_000,
};

const userMessage = { role: 'user' as const, content: 'Read the latest session.', timestamp: 1 };

function textSse(text = 'ok'): Response {
  const part = { type: 'output_text', text, annotations: [] };
  const item = {
    id: 'msg_fixture',
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [part],
  };
  const response = {
    id: 'resp_fixture',
    object: 'response',
    created_at: 1,
    model: MODEL_ID,
    status: 'completed',
    output: [item],
    usage: {
      input_tokens: 10,
      output_tokens: 2,
      total_tokens: 12,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  };
  const position = { item_id: item.id, output_index: 0, content_index: 0 };
  const events = [
    {
      type: 'response.created',
      response: { ...response, status: 'in_progress', output: [], usage: null },
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, status: 'in_progress', content: [] },
    },
    { type: 'response.content_part.added', ...position, part: { ...part, text: '' } },
    { type: 'response.output_text.delta', ...position, delta: text },
    { type: 'response.output_text.done', ...position, text },
    { type: 'response.content_part.done', ...position, part },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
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

function codexToolCallSse(): Response {
  const call = {
    type: 'function_call',
    id: 'fc_fixture',
    status: 'completed',
    call_id: 'call_fixture',
    name: 'probe',
    arguments: '{}',
  };
  const events = [
    { type: 'response.output_item.done', output_index: 0, item: call },
    {
      type: 'response.completed',
      response: { id: 'resp_fixture', status: 'completed', output: [call] },
    },
  ];
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  );
}

function codexJwt(accountId = 'fixture-account'): string {
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: accountId } };
  return `x.${Buffer.from(JSON.stringify(claims)).toString('base64')}.y`;
}

async function readRequestBody(request: Request): Promise<Record<string, unknown>> {
  const bytes = Buffer.from(await request.arrayBuffer());
  const raw =
    request.headers.get('content-encoding') === 'zstd' ? zstdDecompressSync(bytes) : bytes;
  return JSON.parse(raw.toString()) as Record<string, unknown>;
}

function fixtureTools() {
  const invoker = { invoke: vi.fn(async () => ({ ok: true })) } as never;
  const secretary = createSecretaryTools(invoker, [
    'session_read',
    'session_create',
    'session_send',
    'session_stop',
    'todo_item_dispatch',
  ]);
  const mcp = {
    name: 'mcp__docs__search',
    description: 'Search the team docs.',
    parameters: Type.Object({
      query: Type.String(),
      limit: Type.Optional(Type.Number()),
      cursor: Type.Optional(Type.String()),
    }),
  };
  const plugin = {
    name: 'plugin_echo',
    description: 'Echo through a plugin.',
    parameters: Type.Object({
      text: Type.String(),
      tags: Type.Optional(Type.Array(Type.String())),
    }),
  };
  const subagent = {
    name: 'subagent_run',
    description: 'Run a subagent.',
    parameters: Type.Object({
      prompt: Type.String(),
      model: Type.Optional(Type.String()),
    }),
  };
  return [...secretary, mcp, plugin, subagent] as unknown as Context['tools'];
}

function toolsOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  return Array.isArray(body.tools) ? (body.tools as Array<Record<string, unknown>>) : [];
}

function nestedToolsOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const input = Array.isArray(body.input) ? (body.input as unknown[]) : [];
  return input.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    if (record.type !== 'additional_tools' && record.type !== 'tool_search_output') return [];
    return Array.isArray(record.tools) ? (record.tools as Array<Record<string, unknown>>) : [];
  });
}

describe('Responses 工具定义显式 strict:false', () => {
  let runtime: ModelRuntime;
  let requests: Record<string, unknown>[];

  beforeEach(async () => {
    requests = [];
    vi.stubEnv('PI_OFFLINE', '1');
    runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('自定义 openai-responses 服务商为秘书、普通 Agent、MCP 与插件工具补 strict:false，且不改可选参数 schema', async () => {
    const fakeFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url !== `${BASE_URL}/responses` || request.method !== 'POST') {
        throw new Error(`Unexpected fixture request: ${request.method} ${request.url}`);
      }
      requests.push(await readRequestBody(request));
      return textSse();
    };
    vi.stubGlobal('fetch', fakeFetch);
    const model = resolveBaseModel(runtime, MODEL_CONFIG);
    const tools = fixtureTools();
    const context: Context = { messages: [userMessage], tools };
    const response = await runtime.completeSimple(model, context, {
      maxTokens: 128,
      cacheRetention: 'none',
    });
    expect(response.stopReason, response.errorMessage).toBe('stop');
    expect(requests).toHaveLength(1);
    const sent = toolsOf(requests[0]);
    expect(sent.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        'session_read',
        'session_create',
        'session_send',
        'session_stop',
        'todo_item_dispatch',
        'mcp__docs__search',
        'plugin_echo',
        'subagent_run',
      ])
    );
    for (const tool of sent) {
      expect(tool.strict, `tool ${String(tool.name)}`).toBe(false);
    }
    const original = new Map(
      (tools ?? []).map((tool) => [tool.name, JSON.stringify(tool.parameters)])
    );
    for (const tool of sent) {
      expect(JSON.stringify(tool.parameters), `schema ${String(tool.name)}`).toBe(
        original.get(String(tool.name))
      );
    }
    const read = sent.find((tool) => tool.name === 'session_read');
    if (!read) throw new Error('session_read tool missing');
    expect(read.parameters).toMatchObject({ required: ['conversationId'] });
    expect((read.parameters as { properties?: Record<string, unknown> }).properties).toHaveProperty(
      'entryId'
    );
    const create = sent.find((tool) => tool.name === 'session_create');
    if (!create) throw new Error('session_create tool missing');
    expect(create.parameters).toMatchObject({ required: ['projectId', 'prompt'] });
    expect(
      (create.parameters as { properties?: Record<string, unknown> }).properties
    ).toHaveProperty('presetId');
    expect(requests[0].prompt_cache_key).toEqual(expect.any(String));
  });

  it('保留工具定义里已有的显式 strict:true / strict:false', async () => {
    const model: Model<'openai-responses'> = {
      id: MODEL_ID,
      name: MODEL_ID,
      api: 'openai-responses',
      provider: 'fixture',
      baseUrl: BASE_URL,
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4096,
      compat: { supportsStrictMode: true },
    };
    const context = normalizeContext({
      messages: [userMessage],
      tools: [
        {
          name: 'plain_tool',
          description: 'Plain tool.',
          parameters: Type.Object({ a: Type.String(), b: Type.Optional(Type.String()) }),
        },
        {
          name: 'strict_tool',
          description: 'Strict tool.',
          parameters: Type.Object({ a: Type.String() }),
          constrainedSampling: { type: 'json_schema', strict: 'prefer' },
        },
      ],
    });
    const provider = {
      id: 'fixture',
      stream: responsesStream as Provider['stream'],
      streamSimple: responsesStreamSimple as Provider['streamSimple'],
    } as unknown as Provider;
    const fakeFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push(await readRequestBody(request));
      return textSse();
    };
    const message = await withOpenAIResponsesRouting(provider)
      .stream(model, context, { apiKey: API_KEY, fetch: fakeFetch, maxRetries: 0 })
      .result();
    expect(message.stopReason, message.errorMessage).toBe('stop');
    const sent = toolsOf(requests[0]);
    expect(sent.find((tool) => tool.name === 'plain_tool')?.strict).toBe(false);
    expect(sent.find((tool) => tool.name === 'strict_tool')?.strict).toBe(true);
    expect(sent.find((tool) => tool.name === 'strict_tool')?.parameters).toMatchObject({
      required: ['a'],
      additionalProperties: false,
    });
  });

  it('OAuth Codex Responses 的增量 additional_tools 也把 null/缺省 strict 改为 false', async () => {
    const fakeFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (!request.url.endsWith('/codex/responses')) {
        throw new Error(`Unexpected fixture request: ${request.method} ${request.url}`);
      }
      requests.push(await readRequestBody(request));
      return codexToolCallSse();
    };
    vi.stubGlobal('fetch', fakeFetch);
    runtime.registerProvider('openai-codex', {
      api: 'openai-codex-responses',
      baseUrl: 'https://codex-strict-fixture.invalid',
      apiKey: codexJwt(),
      models: [
        {
          id: MODEL_ID,
          name: MODEL_ID,
          reasoning: true,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 32_000,
          compat: {
            supportsMidConvoSystemMessages: true,
            supportsAdditionalTools: true,
          },
        },
      ],
    });
    const model = resolveBaseModel(runtime, {
      ...MODEL_CONFIG,
      baseUrl: '',
      apiKey: '',
      oauthAccountKey: 'openai-codex',
    });
    const context: Context = { messages: [userMessage], tools: fixtureTools() };
    const response = await runtime.completeSimple(model, context, {
      maxTokens: 128,
      cacheRetention: 'none',
      transport: 'sse',
      maxRetries: 0,
    } as never);
    expect(response.stopReason, response.errorMessage).toBe('toolUse');
    expect(requests).toHaveLength(1);
    const sent = nestedToolsOf(requests[0]);
    expect(sent.map((tool) => tool.name)).toContain('session_read');
    for (const tool of sent) {
      expect(tool.strict, `tool ${String(tool.name)}`).toBe(false);
    }
    for (const tool of toolsOf(requests[0])) {
      expect(tool.strict, `tool ${String(tool.name)}`).toBe(false);
    }
  });

  it('不改变 openai-completions 等非 Responses 协议的请求形状', async () => {
    const model: Model<'openai-completions'> = {
      id: 'deepseek-fixture',
      name: 'deepseek-fixture',
      api: 'openai-completions',
      provider: 'fixture',
      baseUrl: BASE_URL,
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4096,
      compat: { supportsStrictMode: false },
    };
    const context = normalizeContext({
      messages: [userMessage],
      tools: [
        {
          name: 'plain_tool',
          description: 'Plain tool.',
          parameters: Type.Object({ a: Type.String(), b: Type.Optional(Type.String()) }),
        },
      ],
    });
    const provider = {
      id: 'fixture',
      stream: completionsStreamSimple as unknown as Provider['stream'],
      streamSimple: completionsStreamSimple as Provider['streamSimple'],
    } as unknown as Provider;
    const fakeFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push(await readRequestBody(request));
      return new Response(
        `data: ${JSON.stringify({
          id: 'chatcmpl_fixture',
          object: 'chat.completion.chunk',
          created: 1,
          model: model.id,
          choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }],
        })}\n\n` +
          `data: ${JSON.stringify({
            id: 'chatcmpl_fixture',
            object: 'chat.completion.chunk',
            created: 1,
            model: model.id,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      );
    };
    const message = await withOpenAIResponsesRouting(provider)
      .stream(model, context, { apiKey: API_KEY, fetch: fakeFetch, maxRetries: 0 })
      .result();
    expect(message.stopReason, message.errorMessage).toBe('stop');
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toHaveProperty('input');
    expect(requests[0]).not.toHaveProperty('prompt_cache_key');
    const sent = toolsOf(requests[0]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty('strict');
  });
});
