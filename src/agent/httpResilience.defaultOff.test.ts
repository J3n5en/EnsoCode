// 默认关闭时，传输韧性不改变请求路径：不因 429 排队，大请求和已记忆的 H2 故障 origin 仍走主通道。
import {
  type Api,
  createAssistantMessageEventStream,
  type Model,
  type Provider,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { type Dispatcher, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CredentialConcurrencyLimiter,
  defaultHttp1DowngradeTracker,
  resetHttpResilienceForTests,
  setNetworkResilienceEnabled,
  withHttpResilience,
} from './httpResilience';
import { installProviderProxyRouter } from './proxyEnv';

function model(): Model<Api> {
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
  } as Model<Api>;
}

describe('传输韧性默认关闭', () => {
  const previousDispatcher = getGlobalDispatcher();

  beforeEach(() => {
    setNetworkResilienceEnabled(false);
  });

  afterEach(() => {
    setGlobalDispatcher(previousDispatcher);
    resetHttpResilienceForTests();
  });

  it('重复 429 后下一次 provider 请求仍立即发出，且 fetch 原样传给 provider', async () => {
    const limiter = new CredentialConcurrencyLimiter({
      maxConcurrency: 1,
      successesToIncrease: 2,
      decreaseCooldownMs: 0,
    });
    const userFetch = vi.fn(async () => new Response('slow down', { status: 429 }));
    const seenFetches: unknown[] = [];
    let started = 0;
    const streamSimple = (
      _model: Model<Api>,
      _ctx: TranscriptContext,
      opts?: { fetch?: unknown }
    ) => {
      started += 1;
      seenFetches.push(opts?.fetch);
      return createAssistantMessageEventStream();
    };
    const provider = {
      id: 'custom:test',
      name: 'Test',
      auth: { mode: 'api-key' },
      getModels: () => [model()],
      stream: streamSimple,
      streamSimple,
    } as unknown as Provider;
    const wrapped = withHttpResilience(provider, { concurrencyLimiter: limiter });
    const context = { messages: [] } as unknown as TranscriptContext;

    wrapped.streamSimple(model(), context, { fetch: userFetch });
    wrapped.streamSimple(model(), context, { fetch: userFetch });
    await Promise.resolve();

    expect(started).toBe(2);
    expect(seenFetches).toEqual([userFetch, userFetch]);
  });

  it('>=256KiB 请求和已记忆 H2 故障的 origin 仍走主 dispatcher', () => {
    const primaryDispatches: string[] = [];
    const http1Dispatches: string[] = [];
    const primary = {
      dispatch(options: Dispatcher.DispatchOptions) {
        primaryDispatches.push(`${String(options.origin)}${options.path}`);
        return true;
      },
      close: async () => {},
    } as unknown as Dispatcher;
    const http1 = {
      dispatch(options: Dispatcher.DispatchOptions) {
        http1Dispatches.push(`${String(options.origin)}${options.path}`);
        return true;
      },
      close: async () => {},
    } as unknown as Dispatcher;

    installProviderProxyRouter(primary, () => http1);
    const router = getGlobalDispatcher();
    defaultHttp1DowngradeTracker.rememberOrigin('https://relay.example.com');

    router.dispatch(
      {
        origin: 'https://relay.example.com',
        path: '/v1/large',
        method: 'POST',
        body: 'x'.repeat(256 * 1024),
      },
      {}
    );
    router.dispatch(
      { origin: 'https://relay.example.com', path: '/v1/small', method: 'POST', body: 'hi' },
      {}
    );

    expect(http1Dispatches).toEqual([]);
    expect(primaryDispatches).toEqual([
      'https://relay.example.com/v1/large',
      'https://relay.example.com/v1/small',
    ]);
  });

  it('打开后 >=256KiB 请求改走 HTTP/1.1 dispatcher，小请求仍走主通道', () => {
    setNetworkResilienceEnabled(true);
    const primaryDispatches: string[] = [];
    const http1Dispatches: string[] = [];
    const primary = {
      dispatch(options: Dispatcher.DispatchOptions) {
        primaryDispatches.push(`${String(options.origin)}${options.path}`);
        return true;
      },
      close: async () => {},
    } as unknown as Dispatcher;
    const http1 = {
      dispatch(options: Dispatcher.DispatchOptions) {
        http1Dispatches.push(`${String(options.origin)}${options.path}`);
        return true;
      },
      close: async () => {},
    } as unknown as Dispatcher;

    installProviderProxyRouter(primary, () => http1);
    const router = getGlobalDispatcher();
    router.dispatch(
      {
        origin: 'https://relay.example.com',
        path: '/v1/large',
        method: 'POST',
        body: 'x'.repeat(256 * 1024),
      },
      {}
    );
    router.dispatch(
      { origin: 'https://relay.example.com', path: '/v1/small', method: 'POST', body: 'hi' },
      {}
    );

    expect(http1Dispatches).toEqual(['https://relay.example.com/v1/large']);
    expect(primaryDispatches).toEqual(['https://relay.example.com/v1/small']);
  });
});
