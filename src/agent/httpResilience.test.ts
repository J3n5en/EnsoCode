import {
  type Api,
  type AssistantMessage,
  createAssistantMessageEventStream,
  type Model,
  type Provider,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { type Dispatcher, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CredentialConcurrencyLimiter,
  createResilientFetch,
  defaultCredentialConcurrencyLimiter,
  defaultHttp1DowngradeTracker,
  deriveCredentialKey,
  estimateBodyBytes,
  HTTP1_ORIGIN_MEMORY_TTL_MS,
  Http1DowngradeTracker,
  isConcurrencyLimitError,
  isConcurrencyLimitStatus,
  isH2FlowControlOrUploadTimeoutError,
  LARGE_REQUEST_HTTP1_THRESHOLD_BYTES,
  normalizeOrigin,
  parseRetryAfterMs,
  resetHttpResilienceForTests,
  setNetworkResilienceEnabled,
  withHttpResilience,
} from './httpResilience';
import { withCodexPoolEvidence } from './oauthAccountPool';
import { installProviderProxyRouter } from './proxyEnv';
import { withRequestBodyBudget } from './requestBodyBudget';
import { resolveBaseModel } from './supervisor';

beforeEach(() => {
  setNetworkResilienceEnabled(true);
});

function mockModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: 'test-model',
    name: 'Test Model',
    api: 'anthropic-messages',
    provider: 'custom:test',
    baseUrl: 'https://api.example.com/v1',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
    ...overrides,
  } as Model<Api>;
}

function assistantMsg(
  model: Model<Api>,
  overrides: Partial<AssistantMessage> = {}
): AssistantMessage {
  return {
    role: 'assistant',
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [{ type: 'text', text: 'ok' }],
    timestamp: Date.now(),
    stopReason: 'stop',
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    ...overrides,
  };
}

describe('HTTP/1.1 大请求降级与 origin 记忆', () => {
  afterEach(() => {
    resetHttpResilienceForTests();
  });

  it('normalizeOrigin 规范化同源地址并拒绝非法 URL', () => {
    expect(normalizeOrigin('https://API.Example.com:443/v1/messages')).toBe(
      'https://api.example.com'
    );
    expect(normalizeOrigin(new URL('http://127.0.0.1:8080/chat'))).toBe('http://127.0.0.1:8080');
    expect(normalizeOrigin('not-a-url')).toBeUndefined();
    expect(normalizeOrigin(undefined)).toBeUndefined();
  });

  it('estimateBodyBytes 准确计算字符串 UTF-8、Buffer、TypedArray 与 content-length 回退', () => {
    expect(estimateBodyBytes(undefined)).toBe(0);
    expect(estimateBodyBytes('hello')).toBe(5);
    expect(estimateBodyBytes('你好')).toBe(6);
    expect(estimateBodyBytes(Buffer.alloc(1024))).toBe(1024);
    expect(estimateBodyBytes(new Uint8Array(512))).toBe(512);
    expect(estimateBodyBytes(new ArrayBuffer(256))).toBe(256);
    expect(estimateBodyBytes(new URLSearchParams({ a: '1', b: '2' }))).toBe(7);
    expect(estimateBodyBytes({}, new Headers({ 'Content-Length': String(300 * 1024) }))).toBe(
      300 * 1024
    );
    expect(
      estimateBodyBytes({}, ['content-type', 'application/json', 'Content-Length', '262144'])
    ).toBe(262144);
    expect(estimateBodyBytes({}, { 'content-length': '128' })).toBe(128);
    expect(estimateBodyBytes({})).toBeUndefined();
  });

  it('请求体 >= 256 KiB 自动触发 HTTP/1.1 降级，小于阈值保持默认传输', () => {
    const tracker = new Http1DowngradeTracker();
    expect(LARGE_REQUEST_HTTP1_THRESHOLD_BYTES).toBe(256 * 1024);
    expect(tracker.shouldUseHttp1('https://api.example.com/v1/chat', 256 * 1024 - 1)).toBe(false);
    expect(tracker.shouldUseHttp1('https://api.example.com/v1/chat', 256 * 1024)).toBe(true);
    expect(tracker.shouldUseHttp1('https://api.example.com/v1/chat', 512 * 1024)).toBe(true);
  });

  it('识别 H2 流控与上传超时错误，并忽略用户主动 AbortError', () => {
    const h2FlowErr = Object.assign(new Error('stream error'), { code: 'ERR_HTTP2_FLOW_CONTROL' });
    const bodyTimeoutErr = Object.assign(new Error('Body Timeout Error'), {
      code: 'UND_ERR_BODY_TIMEOUT',
    });
    const wrappedCauseErr = new Error('fetch failed', {
      cause: Object.assign(new Error('nghttp2'), { code: 'NGHTTP2_FLOW_CONTROL_ERROR' }),
    });
    const timeoutNameErr = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });

    expect(isH2FlowControlOrUploadTimeoutError(h2FlowErr)).toBe(true);
    expect(isH2FlowControlOrUploadTimeoutError(bodyTimeoutErr)).toBe(true);
    expect(isH2FlowControlOrUploadTimeoutError(wrappedCauseErr)).toBe(true);
    expect(isH2FlowControlOrUploadTimeoutError(timeoutNameErr)).toBe(true);
    expect(isH2FlowControlOrUploadTimeoutError(new Error('HTTP/2 stream reset by peer'))).toBe(
      true
    );
    expect(isH2FlowControlOrUploadTimeoutError(abortErr)).toBe(false);
    expect(isH2FlowControlOrUploadTimeoutError(new Error('invalid json response'))).toBe(false);
  });

  it('遇 H2 流控/上传超时后按 origin 记忆 30 分钟，过期自动恢复且隔离其它 origin', () => {
    let now = 1_000_000;
    const tracker = new Http1DowngradeTracker({ now: () => now });
    const err = Object.assign(new Error('Body Timeout Error'), { code: 'UND_ERR_BODY_TIMEOUT' });

    expect(tracker.recordTransportError('https://proxy.example.com/v1/messages', err)).toBe(true);
    expect(tracker.shouldUseHttp1('https://proxy.example.com/v1/models', 100)).toBe(true);
    expect(tracker.shouldUseHttp1('https://other.example.com/v1/models', 100)).toBe(false);

    // 29 分 59 秒仍在记忆窗口内
    now += HTTP1_ORIGIN_MEMORY_TTL_MS - 1_000;
    expect(tracker.isOriginDowngraded('https://proxy.example.com')).toBe(true);
    expect(tracker.shouldUseHttp1('https://proxy.example.com/v1/chat', 16)).toBe(true);

    // 满 30 分钟自动恢复
    now += 1_000;
    expect(tracker.isOriginDowngraded('https://proxy.example.com')).toBe(false);
    expect(tracker.shouldUseHttp1('https://proxy.example.com/v1/chat', 16)).toBe(false);
    expect(tracker.size()).toBe(0);
  });

  it('origin 记忆受 maxOrigins 上限约束并淘汰最久未用条目', () => {
    const tracker = new Http1DowngradeTracker({ maxOrigins: 2 });
    tracker.rememberOrigin('https://a.example.com');
    tracker.rememberOrigin('https://b.example.com');
    tracker.rememberOrigin('https://c.example.com');
    expect(tracker.isOriginDowngraded('https://a.example.com')).toBe(false);
    expect(tracker.isOriginDowngraded('https://b.example.com')).toBe(true);
    expect(tracker.isOriginDowngraded('https://c.example.com')).toBe(true);
  });
});

describe('ProviderProxyRouter 与 HTTP/1.1 降级集成', () => {
  const previousDispatcher = getGlobalDispatcher();

  afterEach(() => {
    setGlobalDispatcher(previousDispatcher);
    resetHttpResilienceForTests();
  });

  it('大请求路由至独立 HTTP/1.1 dispatcher；主通道遇 H2 超时后同 origin 小请求自动降级', () => {
    const primaryDispatches: string[] = [];
    const http1Dispatches: string[] = [];
    let failNextPrimaryWithH2Timeout = false;

    const primary = {
      dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) {
        primaryDispatches.push(`${String(options.origin)}${options.path}`);
        if (failNextPrimaryWithH2Timeout) {
          failNextPrimaryWithH2Timeout = false;
          const err = Object.assign(new Error('Body Timeout Error'), {
            code: 'UND_ERR_BODY_TIMEOUT',
          });
          handler.onResponseError?.({} as Dispatcher.DispatchController, err);
        }
        return true;
      },
      close: async () => {},
    } as unknown as Dispatcher;

    const http1 = {
      dispatch(options: Dispatcher.DispatchOptions, _handler: Dispatcher.DispatchHandler) {
        http1Dispatches.push(`${String(options.origin)}${options.path}`);
        return true;
      },
      close: async () => {},
    } as unknown as Dispatcher;

    installProviderProxyRouter(primary, () => http1);
    const router = getGlobalDispatcher();

    // 1. 小请求走主 dispatcher
    router.dispatch(
      { origin: 'https://relay.example.com', path: '/v1/small', method: 'POST', body: 'hi' },
      { onResponseError: vi.fn() }
    );
    expect(primaryDispatches).toEqual(['https://relay.example.com/v1/small']);
    expect(http1Dispatches).toEqual([]);

    // 2. >= 256 KiB 大请求走独立 HTTP/1.1 dispatcher
    router.dispatch(
      {
        origin: 'https://relay.example.com',
        path: '/v1/large',
        method: 'POST',
        body: 'x'.repeat(256 * 1024),
      },
      { onResponseError: vi.fn() }
    );
    expect(http1Dispatches).toEqual(['https://relay.example.com/v1/large']);

    // 3. 主通道出现 H2/上传超时后，同 origin 后续小请求自动走 HTTP/1.1
    failNextPrimaryWithH2Timeout = true;
    const onErr = vi.fn();
    router.dispatch(
      { origin: 'https://relay.example.com', path: '/v1/fail', method: 'POST', body: 'small' },
      { onResponseError: onErr }
    );
    expect(onErr).toHaveBeenCalledTimes(1);
    expect(defaultHttp1DowngradeTracker.isOriginDowngraded('https://relay.example.com')).toBe(true);

    router.dispatch(
      { origin: 'https://relay.example.com', path: '/v1/after', method: 'POST', body: 'small' },
      { onResponseError: vi.fn() }
    );
    expect(http1Dispatches).toEqual([
      'https://relay.example.com/v1/large',
      'https://relay.example.com/v1/after',
    ]);
  });
});

describe('按凭据维度的自适应并发限流器', () => {
  it('deriveCredentialKey 对 apiKey 做摘要隔离且不暴露明文', () => {
    const keyA = deriveCredentialKey({ provider: 'custom:p1', apiKey: 'sk-secret-aaa' });
    const keyA2 = deriveCredentialKey({ provider: 'custom:p1', apiKey: 'sk-secret-aaa' });
    const keyB = deriveCredentialKey({ provider: 'custom:p1', apiKey: 'sk-secret-bbb' });
    const oauthKey = deriveCredentialKey({ provider: 'openai-codex#2' });

    expect(keyA).toBe(keyA2);
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toContain('sk-secret-aaa');
    expect(oauthKey).toBe('openai-codex#2');
  });

  it('准确识别 429 / concurrency limit 状态与错误并解析 Retry-After', () => {
    expect(isConcurrencyLimitStatus(429)).toBe(true);
    expect(isConcurrencyLimitStatus(529, '{"error":{"type":"overloaded_error"}}')).toBe(true);
    expect(isConcurrencyLimitStatus(503, 'Too many concurrent requests')).toBe(true);
    expect(isConcurrencyLimitStatus(500, 'internal error')).toBe(false);

    expect(isConcurrencyLimitError('HTTP 429 Too Many Requests')).toBe(true);
    expect(isConcurrencyLimitError(Object.assign(new Error('limit'), { status: 429 }))).toBe(true);
    expect(isConcurrencyLimitError(new Error('rate limit exceeded'))).toBe(true);
    expect(isConcurrencyLimitError(new Error('invalid api key'))).toBe(false);

    expect(parseRetryAfterMs(new Headers({ 'retry-after': '2' }))).toBe(2000);
    expect(parseRetryAfterMs(new Headers({ 'retry-after-ms': '750' }))).toBe(750);
    expect(parseRetryAfterMs(new Headers({ 'retry-after': '999' }))).toBe(60_000);
    const now = Date.UTC(2026, 0, 1, 0, 0, 0);
    expect(
      parseRetryAfterMs(new Headers({ 'retry-after': new Date(now + 5000).toUTCString() }), now)
    ).toBe(5000);
  });

  it('429 缩减并发槽位并 FIFO 排队，持续成功后逐步探测恢复上限', async () => {
    let now = 10_000;
    const limiter = new CredentialConcurrencyLimiter({
      maxConcurrency: 4,
      minConcurrency: 1,
      successesToIncrease: 2,
      decreaseCooldownMs: 500,
      now: () => now,
    });

    // 同时发出 4 个请求占满槽位
    const l1 = await limiter.acquire('cred-1');
    const l2 = await limiter.acquire('cred-1');
    const l3 = await limiter.acquire('cred-1');
    const l4 = await limiter.acquire('cred-1');
    expect(limiter.getState('cred-1')).toMatchObject({ limit: 4, inFlight: 4, queued: 0 });

    // 第 5、6 个请求进入 FIFO 队列
    const order: string[] = [];
    const p5 = limiter.acquire('cred-1').then((lease) => {
      order.push('req-5');
      return lease;
    });
    const p6 = limiter.acquire('cred-1').then((lease) => {
      order.push('req-6');
      return lease;
    });
    expect(limiter.getState('cred-1').queued).toBe(2);

    // l1 报 429：limit 4 -> 2；此时 inFlight=3 >= 2，队列继续等待
    l1.reportConcurrencyLimit();
    expect(limiter.getState('cred-1')).toMatchObject({ limit: 2, inFlight: 3, queued: 2 });

    // 同波次内（< 500ms）l2 也报 429：防抖不连续腰斩，limit 仍为 2，inFlight=2
    l2.reportConcurrencyLimit();
    expect(limiter.getState('cred-1')).toMatchObject({ limit: 2, inFlight: 2, queued: 2 });
    expect(order).toEqual([]);

    // l3 释放后 inFlight 降至 1 < 2，唤醒 req-5
    l3.release();
    const l5 = await p5;
    expect(order).toEqual(['req-5']);
    expect(limiter.getState('cred-1')).toMatchObject({ limit: 2, inFlight: 2, queued: 1 });

    // l4 释放后唤醒 req-6
    l4.release();
    const l6 = await p6;
    expect(order).toEqual(['req-5', 'req-6']);

    // 连续成功 2 次：limit 2 -> 3
    l5.reportSuccess();
    expect(limiter.getState('cred-1')).toMatchObject({ limit: 2, consecutiveSuccesses: 1 });
    l6.reportSuccess();
    expect(limiter.getState('cred-1')).toMatchObject({ limit: 3, consecutiveSuccesses: 0 });

    // 再连续成功 2 次：limit 3 -> 4（恢复至上限）
    (await limiter.acquire('cred-1')).reportSuccess();
    (await limiter.acquire('cred-1')).reportSuccess();
    expect(limiter.getState('cred-1')).toMatchObject({ limit: 4, consecutiveSuccesses: 0 });

    // 超过防抖窗口后在 2 并发下再遇 429：按实际在途缩减到 1
    now += 1_000;
    const a = await limiter.acquire('cred-1');
    const b = await limiter.acquire('cred-1');
    a.reportConcurrencyLimit();
    expect(limiter.getState('cred-1').limit).toBe(1);
    b.release();
  });

  it('排队等待期间支持 AbortSignal 立即取消，不泄漏槽位，且不同凭据相互隔离', async () => {
    const limiter = new CredentialConcurrencyLimiter({ maxConcurrency: 1 });
    const active = await limiter.acquire('cred-A');

    // 不同凭据 cred-B 不受 cred-A 阻塞
    const other = await limiter.acquire('cred-B');
    expect(limiter.getState('cred-B').inFlight).toBe(1);
    other.release();

    const controller = new AbortController();
    const abortedWait = limiter.acquire('cred-A', controller.signal);
    const secondWait = limiter.acquire('cred-A');
    expect(limiter.getState('cred-A').queued).toBe(2);

    controller.abort(new Error('user cancelled'));
    await expect(abortedWait).rejects.toThrow('user cancelled');
    expect(limiter.getState('cred-A').queued).toBe(1);

    // 幂等释放不破坏 inFlight，且能正确唤醒后续排队者
    active.release();
    active.release();
    const next = await secondWait;
    expect(limiter.getState('cred-A')).toMatchObject({ inFlight: 1, queued: 0 });
    next.release();
    expect(limiter.getState('cred-A')).toMatchObject({ inFlight: 0, queued: 0 });
  });

  it('Retry-After 冷却期间暂停唤醒排队请求，冷却结束后自动放行', async () => {
    vi.useFakeTimers();
    try {
      const limiter = new CredentialConcurrencyLimiter({
        maxConcurrency: 2,
        now: () => Date.now(),
      });
      const l1 = await limiter.acquire('cred-cool');
      const l2 = await limiter.acquire('cred-cool');
      let acquired = false;
      const queued = limiter.acquire('cred-cool').then((lease) => {
        acquired = true;
        return lease;
      });

      l1.reportConcurrencyLimit({ retryAfterMs: 200 });
      l2.release();
      await Promise.resolve();
      expect(acquired).toBe(false);

      await vi.advanceTimersByTimeAsync(199);
      expect(acquired).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      const l3 = await queued;
      expect(acquired).toBe(true);
      l3.release();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createResilientFetch 与 withHttpResilience 集成', () => {
  afterEach(() => {
    resetHttpResilienceForTests();
  });

  it('createResilientFetch 对大请求走 http1Fetch，并在 H2 超时后记忆 origin', async () => {
    let now = 5_000;
    const tracker = new Http1DowngradeTracker({ now: () => now });
    const limiter = new CredentialConcurrencyLimiter({ maxConcurrency: 2, now: () => now });
    const baseCalls: string[] = [];
    const http1Calls: string[] = [];
    let failBaseOnce = false;

    const baseFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      baseCalls.push(url);
      if (failBaseOnce) {
        failBaseOnce = false;
        throw Object.assign(new Error('HTTP/2 flow control stall'), {
          code: 'ERR_HTTP2_FLOW_CONTROL',
        });
      }
      return new Response('ok', { status: 200 });
    };
    const http1Fetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      http1Calls.push(url);
      return new Response('ok-h1', { status: 200 });
    };

    const resilient = createResilientFetch({
      baseFetch,
      http1Fetch,
      credentialKey: 'cred-fetch',
      http1Tracker: tracker,
      concurrencyLimiter: limiter,
    });

    await resilient('https://gw.example.com/v1/small', { method: 'POST', body: 'tiny' });
    expect(baseCalls).toEqual(['https://gw.example.com/v1/small']);
    expect(http1Calls).toEqual([]);

    await resilient('https://gw.example.com/v1/large', {
      method: 'POST',
      body: 'a'.repeat(256 * 1024),
    });
    expect(http1Calls).toEqual(['https://gw.example.com/v1/large']);

    failBaseOnce = true;
    await expect(
      resilient('https://gw.example.com/v1/h2-fail', { method: 'POST', body: 'tiny' })
    ).rejects.toThrow('HTTP/2 flow control stall');

    await resilient('https://gw.example.com/v1/after-h2-fail', { method: 'POST', body: 'tiny' });
    expect(http1Calls).toEqual([
      'https://gw.example.com/v1/large',
      'https://gw.example.com/v1/after-h2-fail',
    ]);

    now += HTTP1_ORIGIN_MEMORY_TTL_MS;
    await resilient('https://gw.example.com/v1/recovered', { method: 'POST', body: 'tiny' });
    expect(baseCalls).toContain('https://gw.example.com/v1/recovered');
  });

  it('withHttpResilience 幂等包裹、不覆盖 Google native transport 的 options.fetch，且支持 429 缩容排队', async () => {
    const limiter = new CredentialConcurrencyLimiter({
      maxConcurrency: 2,
      successesToIncrease: 2,
      decreaseCooldownMs: 0,
    });

    const emptyContext = { messages: [] } as unknown as TranscriptContext;

    // 1. Google native transport: 不覆盖 options.fetch，但仍参与并发限流
    const seenFetches: unknown[] = [];
    const googleModel = mockModel({ api: 'google-generative-ai', provider: 'custom:google' });
    const googleProvider = {
      id: 'custom:google',
      name: 'Google',
      auth: { mode: 'api-key' },
      getModels: () => [googleModel],
      stream: () => createAssistantMessageEventStream(),
      streamSimple: (
        model: Model<Api>,
        _ctx: TranscriptContext,
        opts?: Parameters<Provider['streamSimple']>[2]
      ) => {
        seenFetches.push(opts?.fetch);
        const s = createAssistantMessageEventStream();
        const msg = assistantMsg(model);
        s.push({ type: 'done', reason: 'stop', message: msg });
        s.end(msg);
        return s;
      },
    } as unknown as Provider;
    const wrappedGoogle = withHttpResilience(googleProvider, { concurrencyLimiter: limiter });
    expect(withHttpResilience(wrappedGoogle, { concurrencyLimiter: limiter })).toBe(wrappedGoogle);
    const gStream = wrappedGoogle.streamSimple(googleModel, emptyContext, {});
    expect((await gStream.result()).stopReason).toBe('stop');
    expect(seenFetches).toEqual([undefined]);

    // 2. 普通 Provider：并发 2 个请求，第 1 个返回 429 触发缩容到 1，第 3 个排队并在第 2 个完成后执行
    const model = mockModel({ api: 'anthropic-messages', provider: 'custom:anthropic' });
    const resolvers: Array<() => void> = [];
    const started: number[] = [];
    let callIndex = 0;

    const provider = {
      id: 'custom:anthropic',
      name: 'Anthropic',
      auth: { mode: 'api-key' },
      getModels: () => [model],
      stream: () => createAssistantMessageEventStream(),
      streamSimple: (
        m: Model<Api>,
        _ctx: TranscriptContext,
        opts?: Parameters<Provider['streamSimple']>[2]
      ) => {
        const idx = ++callIndex;
        started.push(idx);
        const stream = createAssistantMessageEventStream();
        void (async () => {
          if (idx === 1) {
            await opts?.fetch?.('https://api.example.com/v1/messages');
            const errMsg = assistantMsg(m, {
              stopReason: 'error',
              errorMessage: 'HTTP 429 Too Many Requests',
            });
            stream.push({ type: 'error', reason: 'error', error: errMsg });
            stream.end(errMsg);
            return;
          }
          await new Promise<void>((resolve) => resolvers.push(resolve));
          const okMsg = assistantMsg(m);
          stream.push({ type: 'done', reason: 'stop', message: okMsg });
          stream.end(okMsg);
        })();
        return stream;
      },
    } as unknown as Provider;

    const wrapped = withHttpResilience(provider, { concurrencyLimiter: limiter });
    const mockFetch429: typeof fetch = async () => new Response('rate limited', { status: 429 });
    const mockFetch200: typeof fetch = async () => new Response('ok', { status: 200 });

    const s1 = wrapped.streamSimple(model, emptyContext, {
      apiKey: 'sk-shared',
      fetch: mockFetch429,
    });
    const s2 = wrapped.streamSimple(model, emptyContext, {
      apiKey: 'sk-shared',
      fetch: mockFetch200,
    });
    const s3 = wrapped.streamSimple(model, emptyContext, {
      apiKey: 'sk-shared',
      fetch: mockFetch200,
    });

    // s1 收到 429 并释放后，limit 缩减为 1，s2 仍在途，s3 必须排队等待
    expect((await s1.result()).stopReason).toBe('error');
    const credKey = deriveCredentialKey({
      provider: model.provider,
      baseUrl: model.baseUrl,
      apiKey: 'sk-shared',
    });
    expect(limiter.getState(credKey)).toMatchObject({ limit: 1, inFlight: 1, queued: 1 });
    expect(started).toEqual([1, 2]);

    // s2 完成后，s3 立刻出队执行
    resolvers.shift()?.();
    expect((await s2.result()).stopReason).toBe('stop');
    await vi.waitFor(() => expect(started).toEqual([1, 2, 3]));

    resolvers.shift()?.();
    expect((await s3.result()).stopReason).toBe('stop');
    // 连续 2 次成功（s2 + s3），上限探测恢复 1 -> 2
    expect(limiter.getState(credKey)).toMatchObject({ limit: 2, inFlight: 0, queued: 0 });
  });

  it('usage_limit_reached 的 429 不压缩并发，随后两个请求仍能同时开始', async () => {
    const limiter = new CredentialConcurrencyLimiter({
      initialConcurrency: 2,
      maxConcurrency: 2,
      decreaseCooldownMs: 0,
    });
    const model = mockModel({ api: 'openai-responses', provider: 'openai-codex' });
    const emptyContext = { messages: [] } as unknown as TranscriptContext;
    const releases: Array<() => void> = [];
    let started = 0;
    const provider = {
      id: 'openai-codex',
      name: 'Codex',
      auth: { mode: 'oauth' },
      getModels: () => [model],
      stream: () => createAssistantMessageEventStream(),
      streamSimple: (
        requestModel: Model<Api>,
        _ctx: TranscriptContext,
        opts?: Parameters<Provider['streamSimple']>[2]
      ) => {
        const index = ++started;
        const stream = createAssistantMessageEventStream();
        void (async () => {
          if (index === 1) {
            await opts?.fetch?.('https://fixture.invalid/error');
            const failed = assistantMsg(requestModel, {
              stopReason: 'error',
              errorMessage: 'You have hit your ChatGPT usage limit.',
            });
            stream.push({ type: 'error', reason: 'error', error: failed });
            stream.end(failed);
            return;
          }
          await new Promise<void>((resolve) => releases.push(resolve));
          const ok = assistantMsg(requestModel);
          stream.push({ type: 'done', reason: 'stop', message: ok });
          stream.end(ok);
        })();
        return stream;
      },
    } as unknown as Provider;
    const wrapped = withHttpResilience(provider, { concurrencyLimiter: limiter });
    const quotaFetch: typeof fetch = async () =>
      Response.json(
        { error: { code: 'usage_limit_reached', resets_at: 1_700_000_000 } },
        { status: 429 }
      );
    const okFetch: typeof fetch = async () => new Response('ok', { status: 200 });
    const probe = wrapped.streamSimple(model, emptyContext, {
      apiKey: 'sk-quota',
      fetch: quotaFetch,
    });
    try {
      expect((await probe.result()).stopReason).toBe('error');
      const left = wrapped.streamSimple(model, emptyContext, {
        apiKey: 'sk-quota',
        fetch: okFetch,
      });
      const right = wrapped.streamSimple(model, emptyContext, {
        apiKey: 'sk-quota',
        fetch: okFetch,
      });
      expect(started).toBe(3);
      for (const release of releases.splice(0)) release();
      expect((await left.result()).stopReason).toBe('stop');
      expect((await right.result()).stopReason).toBe('stop');
    } finally {
      for (const release of releases.splice(0)) release();
    }
  });

  it('rate_limit_exceeded 的 429 仍把并发收到 1，第二个请求要等第一个结束', async () => {
    const limiter = new CredentialConcurrencyLimiter({
      initialConcurrency: 2,
      maxConcurrency: 2,
      decreaseCooldownMs: 0,
    });
    const model = mockModel({ api: 'openai-responses', provider: 'openai-codex' });
    const emptyContext = { messages: [] } as unknown as TranscriptContext;
    const releases: Array<() => void> = [];
    let started = 0;
    const provider = {
      id: 'openai-codex',
      name: 'Codex',
      auth: { mode: 'oauth' },
      getModels: () => [model],
      stream: () => createAssistantMessageEventStream(),
      streamSimple: (
        requestModel: Model<Api>,
        _ctx: TranscriptContext,
        opts?: Parameters<Provider['streamSimple']>[2]
      ) => {
        const index = ++started;
        const stream = createAssistantMessageEventStream();
        void (async () => {
          if (index === 1) {
            await opts?.fetch?.('https://fixture.invalid/error');
            const failed = assistantMsg(requestModel, {
              stopReason: 'error',
              errorMessage: 'HTTP 429 Too Many Requests',
            });
            stream.push({ type: 'error', reason: 'error', error: failed });
            stream.end(failed);
            return;
          }
          await new Promise<void>((resolve) => releases.push(resolve));
          const ok = assistantMsg(requestModel);
          stream.push({ type: 'done', reason: 'stop', message: ok });
          stream.end(ok);
        })();
        return stream;
      },
    } as unknown as Provider;
    const wrapped = withHttpResilience(provider, { concurrencyLimiter: limiter });
    const rateFetch: typeof fetch = async () =>
      Response.json({ error: { code: 'rate_limit_exceeded' } }, { status: 429 });
    const okFetch: typeof fetch = async () => new Response('ok', { status: 200 });
    const probe = wrapped.streamSimple(model, emptyContext, {
      apiKey: 'sk-rate',
      fetch: rateFetch,
    });
    try {
      expect((await probe.result()).stopReason).toBe('error');
      const left = wrapped.streamSimple(model, emptyContext, { apiKey: 'sk-rate', fetch: okFetch });
      const right = wrapped.streamSimple(model, emptyContext, {
        apiKey: 'sk-rate',
        fetch: okFetch,
      });
      expect(started).toBe(2);
      releases.shift()?.();
      await vi.waitFor(() => expect(started).toBe(3));
      releases.shift()?.();
      expect((await left.result()).stopReason).toBe('stop');
      expect((await right.result()).stopReason).toBe('stop');
    } finally {
      for (const release of releases.splice(0)) release();
    }
  });
});

describe('交错包装后的传输韧性', () => {
  afterEach(() => {
    resetHttpResilienceForTests();
  });

  function completingProvider(onStart: () => void): Provider {
    return {
      id: 'custom:nested',
      name: 'Nested',
      auth: { mode: 'api-key' },
      getModels: () => [],
      stream: () => createAssistantMessageEventStream(),
      streamSimple: (model: Model<Api>) => {
        onStart();
        const stream = createAssistantMessageEventStream();
        const message = assistantMsg(model);
        stream.push({ type: 'done', reason: 'stop', message });
        stream.end(message);
        return stream;
      },
    } as unknown as Provider;
  }

  it('预算层夹在两层传输韧性之间时，limit 为 1 的请求仍能结束，且再包一次不新增层', async () => {
    const limiter = new CredentialConcurrencyLimiter({
      initialConcurrency: 1,
      maxConcurrency: 1,
    });
    const model = mockModel({ api: 'anthropic-messages', provider: 'custom:nested' });
    const emptyContext = { messages: [] } as unknown as TranscriptContext;
    let started = 0;
    const provider = completingProvider(() => {
      started += 1;
    });
    const once = withHttpResilience(withRequestBodyBudget(provider), {
      concurrencyLimiter: limiter,
    });
    const wrapped = withHttpResilience(withRequestBodyBudget(once), {
      concurrencyLimiter: limiter,
    });
    const signal = new AbortController();
    try {
      const stream = wrapped.streamSimple(model, emptyContext, {
        apiKey: 'sk-nested',
        signal: signal.signal,
      });
      const outcome = await Promise.race([
        stream.result().then((message) => message.stopReason),
        new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 300)),
      ]);
      expect(outcome).toBe('stop');
      expect(started).toBe(1);
      expect(wrapped).toBe(once);
    } finally {
      signal.abort();
    }
  });

  it('池证据层夹在外面时，再套预算和传输韧性不新增层，limit 为 1 仍能结束', async () => {
    const limiter = new CredentialConcurrencyLimiter({
      initialConcurrency: 1,
      maxConcurrency: 1,
    });
    const model = mockModel({ api: 'openai-responses', provider: 'openai-codex' });
    const emptyContext = { messages: [] } as unknown as TranscriptContext;
    let started = 0;
    const provider = completingProvider(() => {
      started += 1;
    });
    const pooled = withCodexPoolEvidence(
      withHttpResilience(withRequestBodyBudget(provider), { concurrencyLimiter: limiter })
    );
    const rewrapped = withHttpResilience(withRequestBodyBudget(pooled), {
      concurrencyLimiter: limiter,
    });
    const signal = new AbortController();
    try {
      const stream = rewrapped.streamSimple(model, emptyContext, {
        apiKey: 'sk-pool',
        signal: signal.signal,
      });
      const outcome = await Promise.race([
        stream.result().then((message) => message.stopReason),
        new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 300)),
      ]);
      expect(outcome).toBe('stop');
      expect(started).toBe(1);
      expect(rewrapped).toBe(pooled);
    } finally {
      signal.abort();
    }
  });

  it('resolveBaseModel 连续两次不再叠加传输层，一次请求只占一个并发槽', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = {
      id: 'anthropic',
      name: 'Anthropic',
      auth: { mode: 'oauth' },
      getModels: () => [],
      stream: () => createAssistantMessageEventStream(),
      streamSimple: (model: Model<Api>) => {
        const stream = createAssistantMessageEventStream();
        void held.then(() => {
          const message = assistantMsg(model);
          stream.push({ type: 'done', reason: 'stop', message });
          stream.end(message);
        });
        return stream;
      },
    } as unknown as Provider;
    let registered = base;
    const oauthModel = {
      id: 'claude-sonnet-4-5',
      provider: 'anthropic',
      api: 'anthropic-messages',
    };
    const runtime = {
      getProvider: (id: string) => (id === 'anthropic' ? registered : undefined),
      registerNativeProvider: (provider: Provider) => {
        registered = provider;
      },
      getModel: (providerId: string, modelId: string) =>
        providerId === 'anthropic' && modelId === oauthModel.id ? oauthModel : undefined,
      getModels: () => [],
    } as unknown as ModelRuntime;
    const spawn = {
      api: 'anthropic-messages' as const,
      baseUrl: '',
      apiKey: '',
      modelId: oauthModel.id,
      settingsProviderId: 'settings-provider',
      oauthAccountKey: 'anthropic',
    };
    resolveBaseModel(runtime, spawn);
    const first = registered;
    resolveBaseModel(runtime, spawn);
    const model = mockModel({
      api: 'anthropic-messages',
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
    });
    const stream = registered.streamSimple(
      model,
      { messages: [] } as unknown as TranscriptContext,
      {
        apiKey: 'sk-oauth',
      }
    );
    const key = deriveCredentialKey({
      provider: model.provider,
      baseUrl: model.baseUrl,
      apiKey: 'sk-oauth',
    });
    try {
      expect(defaultCredentialConcurrencyLimiter.getState(key).inFlight).toBe(1);
      expect(registered).toBe(first);
    } finally {
      release();
      await stream.result();
    }
  });
});
