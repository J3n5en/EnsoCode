import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { ensureAccountProvider } from '@shared/piAccounts';
import type { ProviderConfigInput } from '@shared/providers/piProviderTypes';
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  accountProxyFor,
  applyAccountProxies,
  resetAccountProviderProxyForTests,
  setAccountProxies,
} from './accountProviderProxy';
import { applyWorkerProxyEnv, installAccountProxyRouting } from './proxyEnv';

const BASE = 'qoder-cn';
const CLONE = `${BASE}#2`;
const ENV_KEYS = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy'];
const TIMEOUT = 10_000;
const tokenHit = (accountKey: string) => `/token?account=${encodeURIComponent(accountKey)}`;
const modelsHit = (accountKey: string) => `/models?account=${encodeURIComponent(accountKey)}`;

const listen = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  );
const close = (server: Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

/** 记录转发路径的最小 HTTP 正向代理 */
async function startProxy() {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    const target = new URL(req.url ?? '');
    hits.push(`${target.pathname}${target.search}`);
    const upstream = request(target, { method: req.method, headers: req.headers }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  return { url: `http://127.0.0.1:${await listen(server)}`, hits, server };
}

const chunk = {
  id: 'c1',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'm1',
  choices: [{ index: 0, delta: { content: 'pong' }, finish_reason: 'stop' }],
};

describe('订阅条目的 token 刷新与模型发现按账号代理出口（真实网络）', () => {
  let upstream: Server;
  let upstreamUrl: string;
  const upstreamHits: string[] = [];
  let globalProxy: Awaited<ReturnType<typeof startProxy>>;
  let custom: Awaited<ReturnType<typeof startProxy>>;
  const previous = getGlobalDispatcher();
  const savedEnv: Record<string, string | undefined> = {};

  /** 一个 OAuth 订阅 provider：刷新 token 与联网发现都请求假上游，路径带上账号的 refresh token */
  const providerConfig = (): ProviderConfigInput => {
    const models = [
      {
        id: 'm1',
        name: 'm1',
        reasoning: false,
        input: ['text' as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1000,
        maxTokens: 100,
      },
    ];
    return {
      name: 'Test OAuth',
      api: 'openai-completions',
      baseUrl: `${upstreamUrl}/v1`,
      models,
      refreshModels: async (ctx) => {
        if (!ctx.allowNetwork) return models;
        const account = ctx.credential?.type === 'oauth' ? ctx.credential.refresh : '';
        await (await fetch(`${upstreamUrl}/models?account=${encodeURIComponent(account)}`)).text();
        return models;
      },
      oauth: {
        name: 'Test OAuth',
        login: async () => {
          throw new Error('login not supported in tests');
        },
        refreshToken: async (credentials) => {
          await (
            await fetch(`${upstreamUrl}/token?account=${encodeURIComponent(credentials.refresh)}`)
          ).text();
          return { ...credentials, access: 'fresh', expires: Date.now() + 3_600_000 };
        },
        getApiKey: (credentials) => credentials.access,
      },
    };
  };

  /** 真实 ModelRuntime：两个账号都存着过期凭证，下一次鉴权 / 联网发现必然先刷新 token */
  const createRuntime = async () => {
    const credentials = new InMemoryCredentialStore();
    for (const key of [BASE, CLONE]) {
      await credentials.modify(key, async () => ({
        type: 'oauth',
        access: 'stale',
        refresh: key,
        expires: 0,
      }));
    }
    const runtime = await ModelRuntime.create({
      credentials,
      modelsPath: null,
      refreshOnCreate: false,
    });
    installAccountProxyRouting(runtime, accountProxyFor);
    runtime.registerProvider(BASE, providerConfig());
    ensureAccountProvider(runtime, CLONE);
    return runtime;
  };

  const modelOf = (runtime: ModelRuntime, accountKey: string) => {
    const model = runtime.getModel(accountKey, 'm1');
    if (!model) throw new Error(`model missing for ${accountKey}`);
    return model;
  };

  beforeAll(async () => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    upstream = createServer((req, res) => {
      upstreamHits.push(req.url ?? '');
      req.resume();
      if (req.url?.startsWith('/v1/chat/completions')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
        return;
      }
      res.end('{}');
    });
    upstreamUrl = `http://127.0.0.1:${await listen(upstream)}`;
    [globalProxy, custom] = await Promise.all([startProxy(), startProxy()]);
  });

  afterAll(async () => {
    setGlobalDispatcher(previous);
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    resetAccountProviderProxyForTests();
    await Promise.all([upstream, globalProxy.server, custom.server].map(close));
  });

  beforeEach(() => {
    resetAccountProviderProxyForTests();
    upstreamHits.length = 0;
    globalProxy.hits.length = 0;
    custom.hits.length = 0;
    applyWorkerProxyEnv({
      HTTP_PROXY: globalProxy.url,
      http_proxy: null,
      HTTPS_PROXY: null,
      https_proxy: null,
      NO_PROXY: '',
      no_proxy: null,
    });
  });

  it(
    '跟随全局（没有条目）：token 刷新与模型发现照旧走全局代理',
    async () => {
      setAccountProxies({});
      const runtime = await createRuntime();
      expect(await runtime.getAuth(modelOf(runtime, BASE))).toBeTruthy();
      expect(globalProxy.hits).toEqual([tokenHit(BASE)]);

      const result = await runtime.refresh({ providers: [CLONE], allowNetwork: true });
      expect(result.errors.size).toBe(0);
      expect(globalProxy.hits).toEqual([tokenHit(BASE), tokenHit(CLONE), modelsHit(CLONE)]);
      expect(custom.hits).toEqual([]);
    },
    TIMEOUT
  );

  it(
    '直连：token 刷新不经过任何代理',
    async () => {
      setAccountProxies({ [BASE]: { mode: 'none' } });
      const runtime = await createRuntime();
      expect(await runtime.getAuth(modelOf(runtime, BASE))).toBeTruthy();
      expect(globalProxy.hits).toEqual([]);
      expect(custom.hits).toEqual([]);
      expect(upstreamHits).toEqual([tokenHit(BASE)]);
    },
    TIMEOUT
  );

  it(
    '直连：推理前的 token 刷新与推理请求都不经过全局代理',
    async () => {
      setAccountProxies({ [BASE]: { mode: 'none' } });
      const runtime = await createRuntime();
      applyAccountProxies(runtime);
      const message = await runtime
        .streamSimple(
          modelOf(runtime, BASE),
          { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] } as never,
          {}
        )
        .result();
      expect(message.stopReason).toBe('stop');
      expect(globalProxy.hits).toEqual([]);
      expect(upstreamHits).toEqual([tokenHit(BASE), '/v1/chat/completions']);
    },
    TIMEOUT
  );

  it(
    '自定义代理：token 刷新与模型发现都走该代理',
    async () => {
      setAccountProxies({ [BASE]: { mode: 'custom', url: custom.url } });
      const runtime = await createRuntime();
      expect(await runtime.getAuth(BASE)).toBeTruthy();
      expect(custom.hits).toEqual([tokenHit(BASE)]);

      // 凭证已刷新：再次发现只剩联网拉清单
      const result = await runtime.refresh({ providers: [BASE], allowNetwork: true });
      expect(result.errors.size).toBe(0);
      expect(custom.hits).toEqual([tokenHit(BASE), modelsHit(BASE)]);
      expect(globalProxy.hits).toEqual([]);
    },
    TIMEOUT
  );

  it(
    '直连：启动时的模型发现（含 token 刷新）不经过任何代理',
    async () => {
      setAccountProxies({ [BASE]: { mode: 'none' } });
      const runtime = await createRuntime();
      const result = await runtime.refresh({ providers: [BASE], allowNetwork: true });
      expect(result.errors.size).toBe(0);
      expect(globalProxy.hits).toEqual([]);
      expect(upstreamHits).toEqual([tokenHit(BASE), modelsHit(BASE)]);
    },
    TIMEOUT
  );

  it(
    '克隆账号与裸账号各按自己的设置出口（克隆浅拷贝了裸账号的 auth）',
    async () => {
      setAccountProxies({
        [BASE]: { mode: 'custom', url: custom.url },
        [CLONE]: { mode: 'none' },
      });
      const runtime = await createRuntime();
      expect(await runtime.getAuth(modelOf(runtime, CLONE))).toBeTruthy();
      expect(await runtime.getAuth(modelOf(runtime, BASE))).toBeTruthy();
      expect(custom.hits).toEqual([tokenHit(BASE)]);
      expect(globalProxy.hits).toEqual([]);
      expect(upstreamHits).toEqual([tokenHit(CLONE), tokenHit(BASE)]);

      // 一次刷新多个账号：每个账号仍走自己的出口
      const result = await runtime.refresh({ providers: [CLONE, BASE], allowNetwork: true });
      expect(result.errors.size).toBe(0);
      expect(custom.hits).toEqual([tokenHit(BASE), modelsHit(BASE)]);
      expect(globalProxy.hits).toEqual([]);
      expect(upstreamHits).toContain(modelsHit(CLONE));
    },
    TIMEOUT
  );
});
