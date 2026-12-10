import { describe, expect, it, vi } from 'vitest';
import { createEnsoCompactHandler } from './extension';
import {
  ANTHROPIC_COMPACT_BETA,
  attemptNativeCompaction,
  NativeCompactionCapabilityCache,
  resolveNativeCompactionTarget,
} from './nativeCompaction';

function makeBranch() {
  return [
    {
      type: 'message',
      message: { role: 'user', content: 'Goal: ship checkout. MUST keep dark mode.' },
    },
    { type: 'message', message: { role: 'assistant', content: 'Working on src/app.ts' } },
    { type: 'message', message: { role: 'user', content: 'Fix tests in src/app.ts' } },
  ];
}

function makeEvent(signal = new AbortController().signal) {
  const branch = makeBranch();
  return {
    reason: 'manual' as const,
    branchEntries: branch,
    preparation: {
      tokensBefore: 1200,
      firstKeptEntryId: 'keep-1',
      messagesToSummarize: branch.map((b) => b.message),
    },
    signal,
  };
}

describe('resolveNativeCompactionTarget', () => {
  it('规范化 Anthropic 与 OpenAI Responses 端点路径并忽略不支持的 API', () => {
    expect(
      resolveNativeCompactionTarget({
        api: 'anthropic-messages',
        id: 'claude-sonnet-4',
        baseUrl: 'https://api.anthropic.com/',
      })
    ).toEqual({
      api: 'anthropic-messages',
      endpoint: 'https://api.anthropic.com/v1/messages',
      modelId: 'claude-sonnet-4',
    });

    expect(
      resolveNativeCompactionTarget({
        api: 'anthropic-messages',
        id: 'claude-sonnet-4',
        baseUrl: 'https://proxy.example.com/v1/',
      })
    ).toEqual({
      api: 'anthropic-messages',
      endpoint: 'https://proxy.example.com/v1/messages',
      modelId: 'claude-sonnet-4',
    });

    expect(
      resolveNativeCompactionTarget({
        api: 'openai-responses',
        id: 'gpt-5',
        baseUrl: 'https://api.openai.com/v1/',
      })
    ).toEqual({
      api: 'openai-responses',
      endpoint: 'https://api.openai.com/v1/responses/compact',
      modelId: 'gpt-5',
    });

    expect(
      resolveNativeCompactionTarget({
        api: 'openai-responses',
        id: 'gpt-5',
        baseUrl: 'https://gateway.example.com/v1/responses',
      })
    ).toEqual({
      api: 'openai-responses',
      endpoint: 'https://gateway.example.com/v1/responses/compact',
      modelId: 'gpt-5',
    });

    expect(
      resolveNativeCompactionTarget({
        api: 'openai-completions',
        id: 'gpt-4.1',
        baseUrl: 'https://api.openai.com/v1',
      })
    ).toBeNull();
  });
});

describe('native compaction fallback chain', () => {
  it('Anthropic 原生 compaction 成功时直接返回摘要并跳过自研 complete', async () => {
    const cache = new NativeCompactionCapabilityCache();
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(
        JSON.stringify({
          id: 'msg_1',
          content: [{ type: 'compaction', content: '## Goal\nShip checkout via native compact' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };
    const completeSpy = vi.fn(async () => ({
      content: [{ type: 'text', text: 'fallback summary' }],
    }));

    const handler = createEnsoCompactHandler({
      mode: 'fast',
      nativeCompaction: { enabled: true, fetch: mockFetch, capabilityCache: cache },
    });

    const result = await handler(
      makeEvent() as never,
      {
        sessionManager: { getBranch: makeBranch },
        model: {
          api: 'anthropic-messages',
          provider: 'anthropic',
          id: 'claude-sonnet-4',
          baseUrl: 'https://api.anthropic.com',
          headers: { 'anthropic-beta': 'prompt-caching-2024-07-31' },
        },
        modelRegistry: {
          find: () => undefined,
          getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'sk-ant-test' }),
          complete: completeSpy,
        },
      } as never
    );

    expect(capturedUrl).toBe('https://api.anthropic.com/v1/messages');
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers['anthropic-beta']).toContain(ANTHROPIC_COMPACT_BETA);
    expect(headers['anthropic-beta']).toContain('prompt-caching-2024-07-31');
    expect(headers['x-api-key']).toBe('sk-ant-test');

    const body = JSON.parse(String(capturedInit?.body));
    expect(body.context_management.edits[0].type).toBe('compact_20260112');
    expect(completeSpy).not.toHaveBeenCalled();

    expect(result && 'compaction' in result && result.compaction?.summary).toContain(
      'Ship checkout via native compact'
    );
    expect(
      result && 'compaction' in result && (result.compaction as { details?: unknown })?.details
    ).toEqual({
      nativeCompaction: {
        api: 'anthropic-messages',
        endpoint: 'https://api.anthropic.com/v1/messages',
        modelId: 'claude-sonnet-4',
      },
    });
  });

  it('OpenAI /responses/compact 成功时提取文本与 encrypted_content', async () => {
    const cache = new NativeCompactionCapabilityCache();
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(
        JSON.stringify({
          id: 'cmp_1',
          object: 'response.compaction',
          output: [
            { type: 'compaction', encrypted_content: 'enc_blob_abc' },
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: '## Goal\nOpenAI native summary' }],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };
    const completeSpy = vi.fn();

    const handler = createEnsoCompactHandler({
      mode: 'fast',
      nativeCompaction: { enabled: true, fetch: mockFetch, capabilityCache: cache },
    });

    const result = await handler(
      makeEvent() as never,
      {
        sessionManager: { getBranch: makeBranch },
        model: {
          api: 'openai-responses',
          provider: 'openai',
          id: 'gpt-5',
          baseUrl: 'https://api.openai.com/v1',
        },
        modelRegistry: {
          find: () => undefined,
          getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'sk-openai-test' }),
          complete: completeSpy,
        },
      } as never
    );

    expect(capturedUrl).toBe('https://api.openai.com/v1/responses/compact');
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer sk-openai-test');
    expect(completeSpy).not.toHaveBeenCalled();

    expect(result && 'compaction' in result && result.compaction?.summary).toContain(
      'OpenAI native summary'
    );
    expect(
      result && 'compaction' in result && (result.compaction as { details?: unknown })?.details
    ).toEqual({
      nativeCompaction: {
        api: 'openai-responses',
        endpoint: 'https://api.openai.com/v1/responses/compact',
        modelId: 'gpt-5',
        encryptedContent: 'enc_blob_abc',
      },
    });
  });

  it.each([400, 404, 422])(
    '遇到 HTTP %i 时按 endpoint/model 记忆不可用并无缝回退到自研摘要，后续不再请求原生端点',
    async (status) => {
      const cache = new NativeCompactionCapabilityCache();
      let fetchCalls = 0;
      const mockFetch: typeof fetch = async () => {
        fetchCalls++;
        return new Response(JSON.stringify({ error: 'unsupported' }), { status });
      };
      const completeSpy = vi.fn(async () => ({
        content: [{ type: 'text', text: `## Goal\nEnso fallback after ${status}` }],
      }));

      const handler = createEnsoCompactHandler({
        mode: 'fast',
        nativeCompaction: { enabled: true, fetch: mockFetch, capabilityCache: cache },
      });

      const ctx = {
        sessionManager: { getBranch: makeBranch },
        model: {
          api: 'openai-responses',
          provider: 'custom-proxy',
          id: 'gpt-5-mini',
          baseUrl: 'https://relay.example.com/v1',
        },
        modelRegistry: {
          find: () => undefined,
          getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'sk-relay' }),
          complete: completeSpy,
        },
      };

      const first = await handler(makeEvent() as never, ctx as never);
      expect(fetchCalls).toBe(1);
      expect(completeSpy).toHaveBeenCalledTimes(1);
      expect(first && 'compaction' in first && first.compaction?.summary).toContain(
        `Enso fallback after ${status}`
      );
      expect(
        cache.isUnavailable('https://relay.example.com/v1/responses/compact', 'gpt-5-mini')
      ).toBe(true);
      expect(
        cache.getUnavailable('https://relay.example.com/v1/responses/compact', 'gpt-5-mini')?.status
      ).toBe(status);

      // 第二次压缩同一 endpoint/model：直接跳过 fetch，走自研摘要
      const second = await handler(makeEvent() as never, ctx as never);
      expect(fetchCalls).toBe(1);
      expect(completeSpy).toHaveBeenCalledTimes(2);
      expect(second && 'compaction' in second && second.compaction?.summary).toContain(
        `Enso fallback after ${status}`
      );
    }
  );

  it('能力记忆按 (endpoint, modelId) 隔离：不同模型或不同端点互不影响', async () => {
    const cache = new NativeCompactionCapabilityCache();
    const seen: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      seen.push(`${String(input)}::${body.model}`);
      if (body.model === 'legacy-model') {
        return new Response('not found', { status: 404 });
      }
      return new Response(
        JSON.stringify({
          content: [{ type: 'compaction', content: `summary for ${body.model}` }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const signal = new AbortController().signal;
    const first = await attemptNativeCompaction({
      model: {
        api: 'anthropic-messages',
        id: 'legacy-model',
        baseUrl: 'https://api.anthropic.com',
      },
      prompt: 'hi',
      instructions: 'compact',
      maxTokens: 1024,
      signal,
      fetch: mockFetch,
      capabilityCache: cache,
    });
    expect(first).toMatchObject({ ok: false, reason: 'http_unsupported', status: 404 });

    // 同端点不同模型仍会尝试并成功
    const otherModel = await attemptNativeCompaction({
      model: {
        api: 'anthropic-messages',
        id: 'claude-sonnet-4',
        baseUrl: 'https://api.anthropic.com',
      },
      prompt: 'hi',
      instructions: 'compact',
      maxTokens: 1024,
      signal,
      fetch: mockFetch,
      capabilityCache: cache,
    });
    expect(otherModel).toMatchObject({ ok: true, summary: 'summary for claude-sonnet-4' });

    // 不同端点同模型也会独立尝试
    const otherEndpoint = await attemptNativeCompaction({
      model: {
        api: 'anthropic-messages',
        id: 'legacy-model',
        baseUrl: 'https://other-proxy.example.com',
      },
      prompt: 'hi',
      instructions: 'compact',
      maxTokens: 1024,
      signal,
      fetch: mockFetch,
      capabilityCache: cache,
    });
    expect(otherEndpoint).toMatchObject({ ok: false, reason: 'http_unsupported', status: 404 });
    expect(seen).toEqual([
      'https://api.anthropic.com/v1/messages::legacy-model',
      'https://api.anthropic.com/v1/messages::claude-sonnet-4',
      'https://other-proxy.example.com/v1/messages::legacy-model',
    ]);
  });

  it('5xx 临时错误回退到自研摘要但不拉黑 endpoint/model，下次可恢复成功', async () => {
    const cache = new NativeCompactionCapabilityCache();
    let attempt = 0;
    const mockFetch: typeof fetch = async () => {
      attempt++;
      if (attempt === 1) return new Response('upstream error', { status: 503 });
      return new Response(
        JSON.stringify({
          content: [{ type: 'compaction', content: 'recovered native summary' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const signal = new AbortController().signal;
    const model = {
      api: 'anthropic-messages',
      id: 'claude-sonnet-4',
      baseUrl: 'https://api.anthropic.com',
    };

    const first = await attemptNativeCompaction({
      model,
      prompt: 'hi',
      instructions: 'compact',
      maxTokens: 1024,
      signal,
      fetch: mockFetch,
      capabilityCache: cache,
    });
    expect(first).toMatchObject({
      ok: false,
      fallback: true,
      reason: 'http_error',
      status: 503,
      rememberedUnavailable: false,
    });
    expect(cache.size()).toBe(0);

    const second = await attemptNativeCompaction({
      model,
      prompt: 'hi',
      instructions: 'compact',
      maxTokens: 1024,
      signal,
      fetch: mockFetch,
      capabilityCache: cache,
    });
    expect(second).toMatchObject({ ok: true, summary: 'recovered native summary' });
  });

  it('未开启 nativeCompaction 时保持默认行为，不发起任何原生请求', async () => {
    const completeSpy = vi.fn(async () => ({
      content: [{ type: 'text', text: '## Goal\nDefault enso summary' }],
    }));
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const handler = createEnsoCompactHandler({ mode: 'fast' });
      const result = await handler(
        makeEvent() as never,
        {
          sessionManager: { getBranch: makeBranch },
          model: {
            api: 'anthropic-messages',
            provider: 'anthropic',
            id: 'claude-sonnet-4',
            baseUrl: 'https://api.anthropic.com',
          },
          modelRegistry: {
            find: () => undefined,
            complete: completeSpy,
          },
        } as never
      );

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(completeSpy).toHaveBeenCalledTimes(1);
      expect(result && 'compaction' in result && result.compaction?.summary).toContain(
        'Default enso summary'
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
