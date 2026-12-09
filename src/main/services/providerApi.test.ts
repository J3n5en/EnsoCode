import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AGENT_PROVIDER_FAILURES_LOG } from '@shared/agentWorkerExit';
import { setAppLoggingEnabled } from '@shared/appLogFile';
import { withVersionSegment } from '@shared/providerCatalog';
import type { ModelApiKind } from '@shared/types';
import { net, session } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setUserDataDir } from './appPaths';
import {
  extractModelEntries,
  isOfficialAnthropicHost,
  isValidModelListPayload,
  listModels,
  resetProviderProxySessionsForTests,
  resolveBase,
  testProvider,
  toMessage,
} from './providerApi';

const proxyMocks = vi.hoisted(() => ({
  whenReady: vi.fn(async () => true),
}));

vi.mock('./proxyConfig', () => ({
  getProxyConfig: () => ({ whenReady: proxyMocks.whenReady }),
}));

const originalNetFetch = net.fetch;

describe('TypeSafe provider API', () => {
  afterEach(() => {
    net.fetch = originalNetFetch;
  });
  const config = {
    api: 'typesafe-system-one' as const,
    apiKey: 'fixture-key',
    baseUrl: 'https://api.typesafe.ai/v1/',
  };
  it.each(['typesafe-system-one', 'openai-completions'] as const)(
    'lists builtin classifier rows, never requests a chat model catalog (%s)',
    async (api) => {
      const fetch = vi.fn();
      net.fetch = fetch;
      expect(await listModels({ ...config, api })).toEqual({
        ok: true,
        models: [{ id: 'jev-latest' }],
      });
      expect(fetch).not.toHaveBeenCalled();
    }
  );
  it.each(['typesafe-system-one', 'openai-completions'] as const)(
    'tests the classifier protocol rather than chat, including without a selected model (%s)',
    async (api) => {
      const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
        mockResponse(200, {
          answers: {
            connected: {
              type: 'choice',
              choice: 'yes',
              confidence: 1,
              probabilities: { yes: 1, no: 0 },
            },
          },
        })
      );
      net.fetch = fetch;
      expect(await testProvider({ ...config, api })).toMatchObject({ ok: true });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(fetch.mock.calls[0]?.[0])).toBe('https://api.typesafe.ai/v1/systemone');
      expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', redirect: 'manual' });
      expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
        model: 'jev-latest',
        questions: { connected: { type: 'choice' } },
      });
    }
  );
  it('keeps the classifier timeout signal active through response-body parsing', async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    let enterBody: () => void = () => {};
    const bodyEntered = new Promise<void>((resolve) => {
      enterBody = resolve;
    });
    net.fetch = vi.fn(async (_url, init) => {
      const response = mockResponse(200);
      response.json = () =>
        new Promise((_resolve, reject) => {
          enterBody();
          init?.signal?.addEventListener('abort', () => reject(new Error('body aborted')), {
            once: true,
          });
        });
      return response;
    });
    try {
      const testing = testProvider(config, 'jev-latest');
      await bodyEntered;
      controller.abort();
      expect(await testing).toMatchObject({ ok: false });
    } finally {
      timeout.mockRestore();
    }
  }, 1000);
  it('rejects malformed classification answers and redacts credentials', async () => {
    net.fetch = vi.fn(async () => mockResponse(200, {}));
    expect(await testProvider(config, 'jev-latest')).toMatchObject({ ok: false });
    net.fetch = vi.fn(async () => {
      throw new Error(`transport ${config.apiKey}`);
    });
    const result = await testProvider(config, 'jev-latest');
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain(config.apiKey);
  });
});

function mockResponse(status: number, body?: unknown, statusText = 'OK'): Response {
  return new Response(body !== undefined ? JSON.stringify(body) : null, {
    status,
    statusText,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
  });
}

describe('isOfficialAnthropicHost', () => {
  it('识别官方 api.anthropic.com，不论是否有协议或路径', () => {
    expect(isOfficialAnthropicHost('https://api.anthropic.com')).toBe(true);
    expect(isOfficialAnthropicHost('https://api.anthropic.com/v1')).toBe(true);
    expect(isOfficialAnthropicHost('http://api.anthropic.com/v1/models')).toBe(true);
  });

  it('不误判相似域名或第三方域名', () => {
    expect(isOfficialAnthropicHost('https://not-anthropic.com')).toBe(false);
    expect(isOfficialAnthropicHost('https://api.anthropic.com.evil.com')).toBe(false);
    expect(isOfficialAnthropicHost('https://anthropic.com')).toBe(false);
    expect(isOfficialAnthropicHost('https://api.anyrouter.top')).toBe(false);
  });

  it('非法或空 URL 安全返回 false', () => {
    expect(isOfficialAnthropicHost('')).toBe(false);
    expect(isOfficialAnthropicHost('not-a-url')).toBe(false);
  });
});

describe('resolveBase', () => {
  const cfg = (baseUrl: string, api: ModelApiKind = 'openai-completions') => ({
    api,
    apiKey: 'k',
    baseUrl,
  });

  it('留空时回退到该协议的官方地址', () => {
    expect(resolveBase(cfg(''))).toBe('https://api.openai.com/v1');
    expect(resolveBase(cfg('  ', 'anthropic-messages'))).toBe('https://api.anthropic.com');
    expect(resolveBase(cfg('', 'google-generative-ai'))).toBe(
      'https://generativelanguage.googleapis.com/v1beta'
    );
    expect(resolveBase(cfg('', 'ollama'))).toBe('http://127.0.0.1:11434');
  });

  it('去掉末尾斜杠', () => {
    expect(resolveBase(cfg('https://example.com/v1/'))).toBe('https://example.com/v1');
    expect(resolveBase(cfg('https://example.com///'))).toBe('https://example.com');
  });

  it('去掉首尾空白', () => {
    expect(resolveBase(cfg('  https://example.com  '))).toBe('https://example.com');
  });
});

describe('withVersionSegment', () => {
  it('缺少版本段时补上', () => {
    expect(withVersionSegment('https://api.anthropic.com', 'v1')).toBe(
      'https://api.anthropic.com/v1'
    );
  });

  it('已有版本段时不重复拼接', () => {
    // 用户填的 baseUrl 常常已经带了 /v1
    expect(withVersionSegment('https://example.com/v1', 'v1')).toBe('https://example.com/v1');
    expect(withVersionSegment('https://example.com/v1beta', 'v1beta')).toBe(
      'https://example.com/v1beta'
    );
  });

  it('只认结尾的完整段，不会被子串骗过', () => {
    // v1beta 结尾不应被当作已含 v1
    expect(withVersionSegment('https://example.com/v1beta', 'v1')).toBe(
      'https://example.com/v1beta/v1'
    );
  });
});

describe('isValidModelListPayload', () => {
  it('有后续页的响应不能用于全量同步，最后一页和无分页标记的清单仍有效', () => {
    const data = [{ id: 'kept' }];
    expect(isValidModelListPayload('anthropic-messages', { data, has_more: true })).toBe(false);
    expect(isValidModelListPayload('openai-completions', { data, has_more: true })).toBe(false);
    expect(isValidModelListPayload('anthropic-messages', { data, has_more: false })).toBe(true);
    const models = [{ name: 'models/gemini' }];
    expect(isValidModelListPayload('google-generative-ai', { models, nextPageToken: 'next' })).toBe(
      false
    );
    expect(isValidModelListPayload('google-generative-ai', { models, nextPageToken: '' })).toBe(
      true
    );
  });

  it.each<ModelApiKind>(['openai-completions', 'openai-responses', 'anthropic-messages'])(
    '%s 拒绝缺失或无效 ID，不能把损坏条目当成模型已下架',
    (api) => {
      for (const item of [null, {}, [], { id: 123 }, { id: '' }, { id: '  ' }]) {
        expect(isValidModelListPayload(api, { data: [item] })).toBe(false);
        expect(isValidModelListPayload(api, { data: [{ id: 'kept' }, item] })).toBe(false);
      }
    }
  );

  it('Google / Ollama 按实际解析的 ID 校验每个条目，合法空数组仍可同步', () => {
    expect(
      isValidModelListPayload('google-generative-ai', { models: [{ name: 'models/gemini' }] })
    ).toBe(true);
    expect(isValidModelListPayload('google-generative-ai', { models: [{ name: 'models/' }] })).toBe(
      false
    );
    expect(isValidModelListPayload('google-generative-ai', { models: [null] })).toBe(false);
    expect(
      isValidModelListPayload('ollama', { models: [{ model: 'llama' }, { name: 'qwen' }] })
    ).toBe(true);
    expect(isValidModelListPayload('ollama', { models: [{ model: 123, name: 'qwen' }] })).toBe(
      false
    );
    expect(isValidModelListPayload('ollama', { models: [{ name: ' ' }] })).toBe(false);
  });

  it('Anthropic / OpenAI 要求根对象包含 data 数组', () => {
    expect(isValidModelListPayload('anthropic-messages', { data: [] })).toBe(true);
    expect(isValidModelListPayload('openai-completions', { data: [{ id: 'm1' }] })).toBe(true);
    expect(isValidModelListPayload('openai-responses', { data: [] })).toBe(true);
    expect(isValidModelListPayload('anthropic-messages', { data: 'not-array' })).toBe(false);
    expect(isValidModelListPayload('anthropic-messages', {})).toBe(false);
    expect(isValidModelListPayload('anthropic-messages', null)).toBe(false);
    expect(isValidModelListPayload('anthropic-messages', [])).toBe(false);
  });

  it('Google / Ollama 要求根对象包含 models 数组', () => {
    expect(isValidModelListPayload('google-generative-ai', { models: [] })).toBe(true);
    expect(isValidModelListPayload('ollama', { models: [] })).toBe(true);
    expect(isValidModelListPayload('google-generative-ai', { data: [] })).toBe(false);
    expect(isValidModelListPayload('ollama', { models: null })).toBe(false);
    expect(isValidModelListPayload('google-generative-ai', 'string')).toBe(false);
  });
});

describe('extractModelEntries', () => {
  it('OpenAI 兼容：取 data[].id', () => {
    const data = { data: [{ id: 'gpt-5' }, { id: 'gpt-4o' }] };
    expect(extractModelEntries('openai-completions', data)).toEqual([
      { id: 'gpt-5' },
      { id: 'gpt-4o' },
    ]);
    expect(extractModelEntries('anthropic-messages', data)).toEqual([
      { id: 'gpt-5' },
      { id: 'gpt-4o' },
    ]);
  });

  it('Gemini：取 models[].name 并剥掉 models/ 前缀', () => {
    const data = { models: [{ name: 'models/gemini-2.0-flash' }, { name: 'models/gemini-pro' }] };
    expect(extractModelEntries('google-generative-ai', data)).toEqual([
      { id: 'gemini-2.0-flash' },
      { id: 'gemini-pro' },
    ]);
  });

  it('Ollama：优先 model 字段，回退 name', () => {
    const data = { models: [{ model: 'llama3:8b', name: 'llama3' }, { name: 'qwen' }] };
    expect(extractModelEntries('ollama', data)).toEqual([{ id: 'llama3:8b' }, { id: 'qwen' }]);
  });

  it('响应结构不符时返回空数组而不是抛错', () => {
    expect(extractModelEntries('openai-completions', {})).toEqual([]);
    expect(extractModelEntries('openai-completions', { data: 'not-an-array' })).toEqual([]);
    expect(extractModelEntries('ollama', { models: null })).toEqual([]);
    expect(extractModelEntries('google-generative-ai', {})).toEqual([]);
  });

  it('过滤掉 id 缺失或类型不对的条目', () => {
    const data = { data: [{ id: 'ok' }, { id: 123 }, {}, null] };
    expect(extractModelEntries('openai-completions', data)).toEqual([{ id: 'ok' }]);
  });

  it('OpenAI 兼容：识别 context_length 与 max_tokens 类扩展字段', () => {
    const data = {
      data: [
        { id: 'grok-4.6', context_length: 256000 },
        { id: 'a', contextLength: 100, max_output_tokens: 50 },
        { id: 'b', input_token_limit: 200, output_token_limit: 60 },
        { id: 'c', max_input_tokens: 300, max_tokens: 70 },
        { id: 'd', context_window: 400, max_completion_tokens: 80 },
        { id: 'e', context_size: 500 },
      ],
    };
    expect(extractModelEntries('openai-completions', data)).toEqual([
      { id: 'grok-4.6', contextWindow: 256000 },
      { id: 'a', contextWindow: 100, maxTokens: 50 },
      { id: 'b', contextWindow: 200, maxTokens: 60 },
      { id: 'c', contextWindow: 300, maxTokens: 70 },
      { id: 'd', contextWindow: 400, maxTokens: 80 },
      { id: 'e', contextWindow: 500 },
    ]);
  });

  it('OpenRouter 形状：top_provider.max_completion_tokens', () => {
    const data = {
      data: [
        { id: 'or-model', context_length: 131072, top_provider: { max_completion_tokens: 4096 } },
      ],
    };
    expect(extractModelEntries('openai-completions', data)).toEqual([
      { id: 'or-model', contextWindow: 131072, maxTokens: 4096 },
    ]);
  });

  it('字段优先级：更具体的字段名先命中', () => {
    const data = {
      data: [
        {
          id: 'multi',
          context_length: 1000,
          context_window: 2000,
          max_completion_tokens: 100,
          max_tokens: 999,
        },
      ],
    };
    expect(extractModelEntries('openai-completions', data)).toEqual([
      { id: 'multi', contextWindow: 1000, maxTokens: 100 },
    ]);
  });

  it('Gemini：识别官方 inputTokenLimit / outputTokenLimit', () => {
    const data = {
      models: [
        { name: 'models/gemini-2.0-flash', inputTokenLimit: 1048576, outputTokenLimit: 8192 },
      ],
    };
    expect(extractModelEntries('google-generative-ai', data)).toEqual([
      { id: 'gemini-2.0-flash', contextWindow: 1048576, maxTokens: 8192 },
    ]);
  });

  it('非正 / 非有限 / 非数字的元数据一律丢弃，只留 id', () => {
    const data = {
      data: [
        { id: 'zero', context_length: 0 },
        { id: 'neg', context_length: -5, max_tokens: -1 },
        { id: 'nan', context_length: Number.NaN, max_tokens: Number.POSITIVE_INFINITY },
        { id: 'str', context_length: '128000', max_tokens: '4096' },
      ],
    };
    expect(extractModelEntries('openai-completions', data)).toEqual([
      { id: 'zero' },
      { id: 'neg' },
      { id: 'nan' },
      { id: 'str' },
    ]);
  });
});

describe('toMessage', () => {
  it('超时被翻译成可读文案', () => {
    const err = new Error('aborted');
    err.name = 'AbortError';
    expect(toMessage(err)).toBe('Request timed out');
  });

  it('普通 Error 取 message', () => {
    expect(toMessage(new Error('connect ECONNREFUSED'))).toBe('connect ECONNREFUSED');
  });

  it('非 Error 值转成字符串', () => {
    expect(toMessage('boom')).toBe('boom');
    expect(toMessage(42)).toBe('42');
  });
});

describe('远端错误边界', () => {
  it.each([
    { api: 'openai-completions', payload: { data: [null, {}, { id: 123 }] } },
    { api: 'anthropic-messages', payload: { data: [{ id: 'kept' }, {}] } },
    { api: 'google-generative-ai', payload: { models: [{ name: 'models/' }] } },
    { api: 'ollama', payload: { models: [{ name: ' ' }] } },
    { api: 'anthropic-messages', payload: { data: [{ id: 'kept' }], has_more: true } },
    { api: 'openai-completions', payload: { data: [{ id: 'kept' }], has_more: true } },
    {
      api: 'google-generative-ai',
      payload: { models: [{ name: 'models/gemini' }], nextPageToken: 'next' },
    },
  ] satisfies { api: ModelApiKind; payload: unknown }[])(
    '$api 的损坏或不完整清单返回失败，不生成可用于删除本地模型的成功快照',
    async ({ api, payload }) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify(payload)))
      );
      try {
        const result = await listModels({
          api,
          apiKey: 'fixture-key',
          baseUrl: 'https://example.test/v1',
        });
        expect(result.ok).toBe(false);
        expect(result.models).toEqual([]);
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );

  it('list/test 都只返回状态，不读取或回显恶意响应 body', async () => {
    const secret = 'sk-provider-real-secret';
    const text = vi.fn(async () => `malicious body ${secret}`);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        text,
      }))
    );
    const config = {
      api: 'openai-completions' as const,
      apiKey: secret,
      baseUrl: 'https://example.test/v1',
    };

    await expect(listModels(config)).resolves.toEqual({
      ok: false,
      models: [],
      error: 'HTTP 401 Unauthorized',
    });
    await expect(testProvider(config, 'model-1')).resolves.toMatchObject({
      ok: false,
      message: 'HTTP 401 Unauthorized',
    });
    expect(text).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('fetch抛错即使回显真实key也按值脱敏', async () => {
    const secret = 'sk-provider-throw-secret';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error(`request failed https://example.test/models?key=${secret}`);
      })
    );
    const config = {
      api: 'openai-completions' as const,
      apiKey: secret,
      baseUrl: 'https://example.test/v1',
    };

    const listed = await listModels(config);
    const tested = await testProvider(config, 'model-1');
    expect(JSON.stringify([listed, tested])).not.toContain(secret);
    expect(JSON.stringify([listed, tested])).toContain('[redacted]');
    vi.unstubAllGlobals();
  });

  it('listModels 响应必须是对象且符合各协议要求的根数组，坏 JSON / HTML / 错误结构返回失败', async () => {
    // 坏 JSON (如 HTML 页面或截断文本)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => {
          throw new Error('Unexpected token < in JSON at position 0');
        },
      }))
    );
    const cfg = {
      api: 'anthropic-messages' as const,
      apiKey: 'k',
      baseUrl: 'https://anyrouter.top',
    };
    const htmlRes = await listModels(cfg);
    expect(htmlRes.ok).toBe(false);
    expect(htmlRes.models).toEqual([]);
    expect(htmlRes.error).toBe('Unexpected token < in JSON at position 0');

    // 200 但顶层不是要求的数组 (如错误结构 { error: 'something' })
    vi.unstubAllGlobals();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ error: 'something went wrong' }),
      }))
    );
    const structRes = await listModels(cfg);
    expect(structRes.ok).toBe(false);
    expect(structRes.models).toEqual([]);
    expect(structRes.error).toBe('Invalid model list response format');

    // 合法空数组返回 ok: true
    vi.unstubAllGlobals();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ data: [] }),
      }))
    );
    const emptyRes = await listModels(cfg);
    expect(emptyRes.ok).toBe(true);
    expect(emptyRes.models).toEqual([]);

    vi.unstubAllGlobals();
  });
});

describe('listModels 集成行为与鉴权兼容', () => {
  afterEach(() => {
    net.fetch = originalNetFetch;
    vi.unstubAllGlobals();
  });

  it('keeps cancellation active during the Anthropic retry body read', async () => {
    const controller = new AbortController();
    const readingBody = Promise.withResolvers<void>();
    const fetchMock = vi
      .fn<typeof net.fetch>()
      .mockResolvedValueOnce(mockResponse(401))
      .mockImplementationOnce(async (_url, init) => {
        const response = mockResponse(200);
        response.json = async () => {
          readingBody.resolve();
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        };
        return response;
      });
    net.fetch = fetchMock;
    const pending = listModels(
      { api: 'anthropic-messages', apiKey: 'test-key', baseUrl: 'https://chat.example' },
      controller.signal
    );
    await readingBody.promise;
    controller.abort();
    await expect(pending).resolves.toMatchObject({ ok: false, models: [] });
    expect(fetchMock.mock.calls.every(([, init]) => init?.signal?.aborted)).toBe(true);
  });

  it('cancels a scheduled list while proxy initialization is still pending', async () => {
    const proxyReady = Promise.withResolvers<boolean>();
    const waitingForProxy = Promise.withResolvers<void>();
    proxyMocks.whenReady.mockImplementationOnce(() => {
      waitingForProxy.resolve();
      return proxyReady.promise;
    });
    const fetchMock = vi.fn();
    net.fetch = fetchMock;
    const controller = new AbortController();
    const pending = listModels(
      { api: 'openai-completions', apiKey: 'test-key', baseUrl: 'https://chat.example' },
      controller.signal
    );
    await waitingForProxy.promise;
    controller.abort();
    await expect(pending).resolves.toMatchObject({ ok: false, models: [] });
    proxyReady.resolve(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('第三方 Anthropic 首次 401 时以 Bearer 重试一次同一 URL，成功解析模型', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(mockResponse(401, undefined, 'Unauthorized'))
      .mockResolvedValueOnce(mockResponse(200, { data: [{ id: 'claude-3-7-sonnet' }] }));
    net.fetch = fetchMock;

    const config = {
      api: 'anthropic-messages' as const,
      apiKey: 'sk-ant-thirdparty',
      baseUrl: 'https://api.anyrouter.top',
    };

    const res = await listModels(config);
    expect(res.ok).toBe(true);
    expect(res.models).toEqual([{ id: 'claude-3-7-sonnet' }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [firstCallUrl, firstCallInit] = fetchMock.mock.calls[0];
    const [secondCallUrl, secondCallInit] = fetchMock.mock.calls[1];

    expect(firstCallUrl).toBe('https://api.anyrouter.top/v1/models?limit=1000');
    expect(secondCallUrl).toBe('https://api.anyrouter.top/v1/models?limit=1000');

    expect(firstCallInit.headers).toEqual({
      'x-api-key': 'sk-ant-thirdparty',
      'anthropic-version': '2023-06-01',
    });
    expect(secondCallInit.headers).toEqual({
      Authorization: 'Bearer sk-ant-thirdparty',
      'anthropic-version': '2023-06-01',
    });
    expect(secondCallInit.headers['x-api-key']).toBeUndefined();
  });

  it('相似官方域名（如 api.anthropic.com.evil.com）不误判为官方，401 时仍以 Bearer 重试', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(mockResponse(401, undefined, 'Unauthorized'))
      .mockResolvedValueOnce(mockResponse(200, { data: [{ id: 'custom-claude' }] }));
    net.fetch = fetchMock;

    const res = await listModels({
      api: 'anthropic-messages',
      apiKey: 'k',
      baseUrl: 'https://api.anthropic.com.evil.com',
    });
    expect(res.ok).toBe(true);
    expect(res.models).toEqual([{ id: 'custom-claude' }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('官方 Anthropic（包括默认空 baseUrl 与带 /v1 地址）401 一次结束，绝不重试 Bearer', async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockResponse(401, undefined, 'Unauthorized'));
    net.fetch = fetchMock;

    // 1. 默认空 baseUrl
    const resDefault = await listModels({
      api: 'anthropic-messages',
      apiKey: 'k',
      baseUrl: '',
    });
    expect(resDefault.ok).toBe(false);
    expect(resDefault.error).toBe('HTTP 401 Unauthorized');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 2. 显式官方 baseUrl
    fetchMock.mockClear();
    const resExplicit = await listModels({
      api: 'anthropic-messages',
      apiKey: 'k',
      baseUrl: 'https://api.anthropic.com',
    });
    expect(resExplicit.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. 官方带 /v1
    fetchMock.mockClear();
    const resWithV1 = await listModels({
      api: 'anthropic-messages',
      apiKey: 'k',
      baseUrl: 'https://api.anthropic.com/v1',
    });
    expect(resWithV1.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('第三方 Anthropic 首次 401 第二次仍 401，恰好两次结束，不发第三次', async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockResponse(401, undefined, 'Unauthorized'));
    net.fetch = fetchMock;

    const res = await listModels({
      api: 'anthropic-messages',
      apiKey: 'k',
      baseUrl: 'https://api.anyrouter.top',
    });
    expect(res.ok).toBe(false);
    expect(res.error).toBe('HTTP 401 Unauthorized');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      name: '403 Forbidden',
      mock: () => Promise.resolve(mockResponse(403, undefined, 'Forbidden')),
    },
    {
      name: '429 Too Many Requests',
      mock: () => Promise.resolve(mockResponse(429, undefined, 'Too Many Requests')),
    },
    {
      name: '500 Internal Server Error',
      mock: () => Promise.resolve(mockResponse(500, undefined, 'Internal Server Error')),
    },
    {
      name: 'AbortError (timeout)',
      mock: () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        return Promise.reject(err);
      },
    },
    { name: 'Network Error', mock: () => Promise.reject(new Error('connect ECONNREFUSED')) },
  ])('第三方 Anthropic 遇到 $name 不进行重试，只请求一次', async ({ mock }) => {
    const fetchMock = vi.fn(mock);
    net.fetch = fetchMock;

    const res = await listModels({
      api: 'anthropic-messages',
      apiKey: 'k',
      baseUrl: 'https://api.anyrouter.top',
    });
    expect(res.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('第三方 Anthropic 401 回退 Bearer 后若返回坏 JSON 或错误结构，返回失败', async () => {
    // 401 -> 200 坏 JSON (如 HTML)
    const badJsonMock = vi
      .fn()
      .mockResolvedValueOnce(mockResponse(401, undefined, 'Unauthorized'))
      .mockResolvedValueOnce(
        new Response('<html>Bad Gateway</html>', {
          status: 200,
          statusText: 'OK',
          headers: { 'Content-Type': 'text/html' },
        })
      );
    net.fetch = badJsonMock;

    const resBadJson = await listModels({
      api: 'anthropic-messages',
      apiKey: 'k',
      baseUrl: 'https://api.anyrouter.top',
    });
    expect(resBadJson.ok).toBe(false);
    expect(resBadJson.error).toContain('Unexpected token');
    expect(badJsonMock).toHaveBeenCalledTimes(2);

    // 401 -> 200 错误结构 (缺少 data 数组)
    const badStructMock = vi
      .fn()
      .mockResolvedValueOnce(mockResponse(401, undefined, 'Unauthorized'))
      .mockResolvedValueOnce(mockResponse(200, { error: { message: 'Invalid payload' } }));
    net.fetch = badStructMock;

    const resBadStruct = await listModels({
      api: 'anthropic-messages',
      apiKey: 'k',
      baseUrl: 'https://api.anyrouter.top',
    });
    expect(resBadStruct.ok).toBe(false);
    expect(resBadStruct.error).toBe('Invalid model list response format');
    expect(badStructMock).toHaveBeenCalledTimes(2);
  });

  it('Google 与 Ollama 协议：合法空 models 数组与正常 models 均能正确解析', async () => {
    // Google: 空 models 与正常 models
    const googleMock = vi
      .fn()
      .mockResolvedValueOnce(mockResponse(200, { models: [] }))
      .mockResolvedValueOnce(
        mockResponse(200, {
          models: [{ name: 'models/gemini-2.0-flash', inputTokenLimit: 1048576 }],
        })
      );
    net.fetch = googleMock;

    const googleEmpty = await listModels({
      api: 'google-generative-ai',
      apiKey: 'k',
      baseUrl: 'https://generativelanguage.googleapis.com',
    });
    expect(googleEmpty.ok).toBe(true);
    expect(googleEmpty.models).toEqual([]);

    const googleModels = await listModels({
      api: 'google-generative-ai',
      apiKey: 'k',
      baseUrl: 'https://generativelanguage.googleapis.com',
    });
    expect(googleModels.ok).toBe(true);
    expect(googleModels.models).toEqual([{ id: 'gemini-2.0-flash', contextWindow: 1048576 }]);

    // Ollama: 空 models 与正常 models
    const ollamaMock = vi
      .fn()
      .mockResolvedValueOnce(mockResponse(200, { models: [] }))
      .mockResolvedValueOnce(mockResponse(200, { models: [{ name: 'llama3:8b' }] }));
    net.fetch = ollamaMock;

    const ollamaEmpty = await listModels({
      api: 'ollama',
      apiKey: '',
      baseUrl: 'http://127.0.0.1:11434',
    });
    expect(ollamaEmpty.ok).toBe(true);
    expect(ollamaEmpty.models).toEqual([]);

    const ollamaModels = await listModels({
      api: 'ollama',
      apiKey: '',
      baseUrl: 'http://127.0.0.1:11434',
    });
    expect(ollamaModels.ok).toBe(true);
    expect(ollamaModels.models).toEqual([{ id: 'llama3:8b' }]);
  });

  it('其他协议（如 OpenAI）遇 401 不新增鉴权回退', async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockResponse(401, undefined, 'Unauthorized'));
    net.fetch = fetchMock;

    const res = await listModels({
      api: 'openai-completions',
      apiKey: 'k',
      baseUrl: 'https://api.openai.com/v1',
    });
    expect(res.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('listModels 所有协议的标准请求及第三方回退均指定 redirect: manual，遇 3xx 返回失败而不泄漏凭据', async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockResponse(302, undefined, 'Found'));
    net.fetch = fetchMock;

    // 1. Anthropic listModels 标准请求
    const resAnthropic = await listModels({
      api: 'anthropic-messages',
      apiKey: 'k',
      baseUrl: 'https://api.anyrouter.top',
    });
    expect(resAnthropic.ok).toBe(false);
    expect(resAnthropic.error).toBe('HTTP 302 Found');
    expect(fetchMock.mock.calls[0][1].redirect).toBe('manual');

    // 2. OpenAI listModels 标准请求
    fetchMock.mockClear();
    await listModels({
      api: 'openai-completions',
      apiKey: 'k',
      baseUrl: 'https://api.openai.com/v1',
    });
    expect(fetchMock.mock.calls[0][1].redirect).toBe('manual');

    // 3. Anthropic 401 后 Bearer 回退请求也必须是 redirect: manual
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(mockResponse(401, undefined, 'Unauthorized'))
      .mockResolvedValueOnce(mockResponse(307, undefined, 'Temporary Redirect'));

    const resFallbackRedirect = await listModels({
      api: 'anthropic-messages',
      apiKey: 'k',
      baseUrl: 'https://api.anyrouter.top',
    });
    expect(resFallbackRedirect.ok).toBe(false);
    expect(resFallbackRedirect.error).toBe('HTTP 307 Temporary Redirect');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1].redirect).toBe('manual');
  });
});

describe('listModels 无模型列表服务商', () => {
  afterEach(() => {
    net.fetch = originalNetFetch;
  });

  const voyage = {
    api: 'openai-completions' as const,
    apiKey: 'k',
    baseUrl: 'https://api.voyageai.com/v1',
  };

  it('默认 GET /models 返回 404 时提示可能不支持或 Base URL 不对，再手动添加', async () => {
    net.fetch = vi.fn(async () => mockResponse(404, undefined, 'Not Found'));
    const result = await listModels(voyage);
    expect(result.ok).toBe(false);
    expect(result.models).toEqual([]);
    expect(result.error).toContain('may not support /models');
    expect(result.error).toContain('Base URL may be wrong (e.g. missing /v1)');
    expect(result.error).toContain('add models manually');
  });

  it('500 仍走原来的 httpError 文案', async () => {
    net.fetch = vi.fn(async () => mockResponse(500, undefined, 'Internal Server Error'));
    const result = await listModels(voyage);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('HTTP 500 Internal Server Error');
  });
});

function requestBody(fetchMock: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
  return JSON.parse(String(init?.body));
}

describe('testProvider 探测请求', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubOkFetch() {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, statusText: 'OK' }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('带 modelId 的 testProvider messages 遇 401 不进行重试或回退 Bearer', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await testProvider(
      {
        api: 'anthropic-messages',
        apiKey: 'k',
        baseUrl: 'https://api.anyrouter.top',
      },
      'claude-sonnet-4'
    );
    expect(res.ok).toBe(false);
    expect(res.message).toBe('HTTP 401 Unauthorized');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const callInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect((callInit?.headers as Record<string, string>)?.['x-api-key']).toBe('k');
    expect((callInit?.headers as Record<string, string>)?.Authorization).toBeUndefined();
  });

  it('testProvider 探测请求不添加 redirect: manual，保持共享 request 的原有行为', async () => {
    const fetchMock = stubOkFetch();
    await testProvider(
      {
        api: 'anthropic-messages',
        apiKey: 'k',
        baseUrl: 'https://api.anyrouter.top',
      },
      'claude-sonnet-4'
    );
    const callInit = (fetchMock.mock.calls as unknown[][])[0]?.[1] as RequestInit | undefined;
    expect(callInit?.redirect).toBeUndefined();
  });

  it('Google 不传 maxOutputTokens: 1，避免 thinking 模型探测 502', async () => {
    const fetchMock = stubOkFetch();
    await testProvider(
      {
        api: 'google-generative-ai',
        apiKey: 'k',
        baseUrl: 'http://127.0.0.1:9831',
      },
      'gemini-3.8-flash'
    );
    const body = requestBody(fetchMock);
    const maxOutputTokens = (body.generationConfig as { maxOutputTokens?: number } | undefined)
      ?.maxOutputTokens;
    expect(maxOutputTokens).not.toBe(1);
    expect(maxOutputTokens === undefined || maxOutputTokens >= 2048).toBe(true);
  });

  it('Anthropic / OpenAI 探测上限同样避开 1 token', async () => {
    const anthropic = stubOkFetch();
    await testProvider(
      { api: 'anthropic-messages', apiKey: 'k', baseUrl: 'https://api.anthropic.com' },
      'claude-sonnet-4'
    );
    expect(requestBody(anthropic).max_tokens).not.toBe(1);

    vi.unstubAllGlobals();
    const openai = stubOkFetch();
    await testProvider(
      { api: 'openai-completions', apiKey: 'k', baseUrl: 'https://api.openai.com/v1' },
      'gpt-4o'
    );
    expect(requestBody(openai).max_tokens).not.toBe(1);
  });
});

describe('拉模型走 Chromium 网络栈', () => {
  afterEach(() => {
    net.fetch = originalNetFetch;
    proxyMocks.whenReady.mockReset();
    proxyMocks.whenReady.mockImplementation(async () => true);
    vi.unstubAllGlobals();
  });

  const config = {
    api: 'openai-responses' as const,
    apiKey: 'sk-test',
    baseUrl: 'https://done.example.test/v1',
  };

  const jsonResponse = (body: unknown, init?: ResponseInit): Response =>
    new Response(JSON.stringify(body), {
      headers: { 'Content-Type': 'application/json' },
      ...init,
    });

  it('Node fetch 被 Cloudflare 403 时仍能从 net.fetch 拿到模型列表', async () => {
    // 真机：done.5111online.uk 对 Node/undici TLS 指纹回 Cloudflare 挑战页 403，
    // 聊天能通是因为 worker 走了系统代理；设置页拉模型走主进程 Node fetch 就会挂。
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 403,
        statusText: 'Forbidden',
      }))
    );
    net.fetch = vi.fn(async () => jsonResponse({ data: [{ id: 'gpt-5.6-luna' }] }));

    await expect(listModels(config)).resolves.toEqual({
      ok: true,
      models: [{ id: 'gpt-5.6-luna' }],
    });
    expect(net.fetch).toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('代理解析完成前不发拉模型请求', async () => {
    let resolveReady!: () => void;
    proxyMocks.whenReady.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveReady = () => resolve(true);
      })
    );
    const fetchMock = vi.fn(async () => jsonResponse({ data: [] }));
    net.fetch = fetchMock;

    const pending = listModels(config);
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();

    resolveReady();
    await expect(pending).resolves.toEqual({ ok: true, models: [] });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe('provider headers', () => {
  afterEach(() => {
    net.fetch = originalNetFetch;
  });

  const headers = { originator: 'enso', 'User-Agent': 'custom' };

  it('listModels 在鉴权头之后合并用户请求头，Anthropic 401 重试也保留', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => mockResponse(200, {}));
    fetchMock
      .mockResolvedValueOnce(mockResponse(401, undefined, 'Unauthorized'))
      .mockResolvedValueOnce(mockResponse(200, { data: [{ id: 'claude' }] }));
    net.fetch = fetchMock;
    await expect(
      listModels({
        api: 'anthropic-messages',
        apiKey: 'k',
        baseUrl: 'https://relay.example',
        headers,
      })
    ).resolves.toMatchObject({ ok: true });
    const sent = (call: readonly unknown[]) =>
      (call[1] as { headers: Record<string, string> }).headers;
    for (const call of fetchMock.mock.calls) {
      expect(sent(call)).toMatchObject(headers);
      expect(sent(call)['anthropic-version']).toBe('2023-06-01');
    }
    expect(sent(fetchMock.mock.calls[0] ?? [])['x-api-key']).toBe('k');
    expect(sent(fetchMock.mock.calls[1] ?? []).Authorization).toBe('Bearer k');
  });

  it('testProvider 在鉴权头之后发送用户请求头', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      void init;
      return mockResponse(200, {});
    });
    net.fetch = fetchMock;
    await testProvider(
      {
        api: 'openai-completions',
        apiKey: 'k',
        baseUrl: 'https://api.example/v1',
        headers,
      },
      'm'
    );
    const init = fetchMock.mock.calls[0]?.[1] as { headers?: Record<string, string> } | undefined;
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer k',
      'Content-Type': 'application/json',
      ...headers,
    });
  });
});

describe('proxySessions eviction cleanup', () => {
  afterEach(() => {
    resetProviderProxySessionsForTests();
    vi.restoreAllMocks();
  });

  it('clears cache and closes connections when evicting the oldest proxy partition', async () => {
    resetProviderProxySessionsForTests();
    const created: Array<{
      partition: string;
      clearCache: ReturnType<typeof vi.fn>;
      closeAllConnections: ReturnType<typeof vi.fn>;
    }> = [];
    vi.spyOn(session, 'fromPartition').mockImplementation((partition: string) => {
      const clearCache = vi.fn(async () => {});
      const closeAllConnections = vi.fn(async () => {});
      created.push({ partition, clearCache, closeAllConnections });
      return {
        setProxy: vi.fn(async () => {}),
        resolveProxy: vi.fn(async () => 'DIRECT'),
        clearCache,
        clearCodeCaches: vi.fn(async () => {}),
        clearStorageData: vi.fn(async () => {}),
        closeAllConnections,
        fetch: vi.fn(async () => mockResponse(200, { data: [] })),
      } as unknown as ReturnType<typeof session.fromPartition>;
    });

    // Trigger 17 distinct proxy partitions (MAX_PROXY_SESSIONS = 16) -> evicts the 1st
    for (let i = 0; i < 17; i++) {
      await listModels({
        api: 'openai-completions',
        apiKey: 'k',
        baseUrl: 'https://api.example/v1',
        proxy: { mode: 'custom', url: `http://127.0.0.1:${18000 + i}` },
      });
    }
    // Allow fire-and-forget eviction promise chain to flush
    await Promise.resolve();
    await Promise.resolve();

    expect(created).toHaveLength(17);
    expect(created[0]?.clearCache).toHaveBeenCalledOnce();
    expect(created[0]?.closeAllConnections).toHaveBeenCalledOnce();
    expect(created[1]?.clearCache).not.toHaveBeenCalled();
  });
});

describe('服务商请求失败落日志', () => {
  const secret = 'sk-provider-failure-1234567890';
  const config = {
    api: 'openai-completions' as const,
    apiKey: secret,
    baseUrl: 'https://example.test/v1',
  };
  let userData: string;

  const logText = () =>
    readFileSync(path.join(userData, 'agent', AGENT_PROVIDER_FAILURES_LOG), 'utf8');
  const logLine = () => logText().trim().split('\n').at(-1) ?? '';

  beforeEach(() => {
    userData = mkdtempSync(path.join(tmpdir(), 'enso-provider-failure-'));
    mkdirSync(path.join(userData, 'agent'), { recursive: true });
    setUserDataDir(userData);
    setAppLoggingEnabled(true);
  });

  afterEach(() => {
    setAppLoggingEnabled(false);
    setUserDataDir(null);
    vi.unstubAllGlobals();
    net.fetch = originalNetFetch;
    rmSync(userData, { recursive: true, force: true });
  });

  it('4xx 记录数字 statusCode 与脱敏后的响应体摘要，返回给 UI 的文案不变', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        text: async () =>
          JSON.stringify({
            error: { message: `Incorrect API key provided: ${secret}`, code: 'invalid_api_key' },
            echo: `Authorization: Bearer ${secret}`,
          }),
      }))
    );

    await expect(listModels(config)).resolves.toEqual({
      ok: false,
      models: [],
      error: 'HTTP 401 Unauthorized',
    });

    const line = logLine();
    expect(line).toContain('status=401');
    expect(line).toContain('invalid_api_key');
    // Google 协议把 key 放在 query 上，日志只留 origin + path
    expect(line).toContain('url=https://example.test/v1/models');
    expect(line).not.toContain(secret);
    expect(line).not.toContain(`Bearer ${secret}`);
  });

  it('5xx 同样记录；超长响应体摘要截断，不因一条失败把日志撑爆', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        text: async () => JSON.stringify({ error: { message: 'x'.repeat(10_000) } }),
      }))
    );

    await expect(testProvider(config, 'model-1')).resolves.toMatchObject({
      ok: false,
      message: 'HTTP 503 Service Unavailable',
    });

    const line = logLine();
    expect(line).toContain('status=503');
    expect(line).toContain('[truncated');
    expect(line.length).toBeLessThan(3000);
  });

  it('传输层失败也记录，status=none，密钥不外泄', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error(`connect ECONNREFUSED https://example.test/v1?key=${secret}`);
      })
    );

    const result = await testProvider(config, 'model-1');
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain(secret);

    const line = logLine();
    expect(line).toContain('status=none');
    expect(line).not.toContain(secret);
  });

  // 既有安全边界：失败响应体不读取、不回显。开关关着时连日志都不写，就没有读它的理由
  it('应用日志关着时不读响应体，也不写日志文件', async () => {
    setAppLoggingEnabled(false);
    const text = vi.fn(async () => `leak ${secret}`);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 500, statusText: 'Internal Server Error', text }))
    );

    await expect(listModels(config)).resolves.toEqual({
      ok: false,
      models: [],
      error: 'HTTP 500 Internal Server Error',
    });
    expect(text).not.toHaveBeenCalled();
    expect(existsSync(path.join(userData, 'agent', AGENT_PROVIDER_FAILURES_LOG))).toBe(false);
  });

  it('日志写不进去时请求失败照常返回，主流程不受影响', async () => {
    // 把 userData 指到一个普通文件上：日志路径必然不可写
    const blocker = path.join(userData, 'blocker');
    writeFileSync(blocker, 'x');
    setUserDataDir(blocker);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 402,
        statusText: 'Payment Required',
        text: async () => JSON.stringify({ error: { message: 'quota' } }),
      }))
    );

    await expect(listModels(config)).resolves.toEqual({
      ok: false,
      models: [],
      error: 'HTTP 402 Payment Required',
    });
  });

  // request() 拿到响应头就清掉 15s 超时：之后读响应体没有任何时限。
  // 只为写日志去读它，不能让「拉取模型 / 测试连通性」永远等不到结果，也不能把无尽的 body 读进 Main 内存
  it.each([
    [
      '响应体迟迟不结束',
      () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"error":"upstream stalled"'));
          },
        }),
    ],
    [
      '响应体无穷无尽',
      () =>
        new ReadableStream<Uint8Array>({
          // 按网络节奏一块块来（让出事件循环），而不是同步灌满
          async pull(controller) {
            await new Promise((resolve) => setTimeout(resolve, 1));
            controller.enqueue(new TextEncoder().encode(`{"error":"flood"}${' '.repeat(65_536)}`));
          },
        }),
    ],
  ])(
    '%s时请求结果照常返回',
    async (_label, makeBody) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(makeBody(), { status: 502, statusText: 'Bad Gateway' }))
      );

      const outcome = await Promise.race([
        listModels(config),
        new Promise((resolve) => setTimeout(() => resolve('hung'), 5_000)),
      ]);
      expect(outcome).toEqual({ ok: false, models: [], error: 'HTTP 502 Bad Gateway' });
      expect(logLine()).toContain('status=502');
      expect(logLine()).toContain('error');
    },
    15_000
  );

  // 已知值替换兜不住「不是本次配置的那把 key」（网关回显上游 key 等），只能靠模式；
  // 模式必须在截断之前跑，否则截断点落在 key 中间时剩下的半截不再匹配任何模式
  it.each([
    ['AIza 前缀', 'AIzaSyD4f9Kq2LmN8pR3sT6vW1xY5zA7bC0dE2g', '"google":"'],
    ['JSON token 字段', 'plainUpstreamTokenValue0123456789abcdef', '"token":"'],
  ])('截断点落在未知密钥中间（%s）也不留半截', async (_label, leaked, field) => {
    const head = '{"pad":"';
    const tail = `",${field}`;
    // 让 2048 字符的截断点落在密钥第 30 个字符处
    const pad = 'x'.repeat(2048 - 30 - head.length - tail.length);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        text: async () => `${head}${pad}${tail}${leaked}"}`,
      }))
    );

    await listModels(config);

    const line = logLine();
    expect(line).toContain('status=401');
    expect(line).not.toContain(leaked.slice(0, 12));
  });
});
