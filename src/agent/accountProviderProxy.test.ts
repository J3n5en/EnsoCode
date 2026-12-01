import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Api, Model, Provider } from '@earendil-works/pi-ai';
import * as googleApi from '@earendil-works/pi-ai/api/google-generative-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { type ProviderProxyConfig, parseProviderProxy } from '@shared/providers/providerProxy';
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  applyAccountProxies,
  ensureAccountProviderWithProxy,
  resetAccountProviderProxyForTests,
  setAccountProxies,
} from './accountProviderProxy';
import { applyWorkerProxyEnv } from './proxyEnv';

const ACCOUNT_KEY = 'qoder-cn';
const SECOND_ACCOUNT_KEY = `${ACCOUNT_KEY}#2`;

const listen = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  );
const close = (server: Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

async function startProxy() {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    const target = new URL(req.url ?? '');
    hits.push(target.host);
    const upstream = request(target, { method: req.method, headers: req.headers }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  return { url: `http://127.0.0.1:${await listen(server)}`, hits, server };
}

/** 最小 ModelRuntime 替身：getProvider / registerNativeProvider 共用一张注册表 */
function runtimeWith(base: Provider) {
  const registered = new Map<string, Provider>([[base.id, base]]);
  const runtime = {
    getProvider: (id: string) => registered.get(id),
    registerNativeProvider: (provider: Provider) => registered.set(provider.id, provider),
  } as unknown as ModelRuntime;
  return { runtime, registered };
}

const context = {
  messages: [{ role: 'user' as const, content: 'hi', timestamp: Date.now() }],
};

describe('订阅条目的服务商代理（真实网络）', () => {
  let target: Server;
  let targetBase: string;
  let globalProxy: Awaited<ReturnType<typeof startProxy>>;
  let custom: Awaited<ReturnType<typeof startProxy>>;
  const previous = getGlobalDispatcher();
  const savedProxy = process.env.HTTP_PROXY;
  let base: Provider;

  const streamThrough = async (registered: Map<string, Provider>, accountKey = ACCOUNT_KEY) => {
    const provider = registered.get(accountKey);
    if (!provider) throw new Error('account provider missing');
    const model = {
      id: 'gemini-test',
      name: 'gemini-test',
      api: 'google-generative-ai',
      provider: accountKey,
      baseUrl: targetBase,
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1000,
      maxTokens: 100,
    } as Model<Api>;
    return provider.streamSimple
      .call(provider, model, context as never, { apiKey: 'test-key' } as never)
      .result();
  };

  beforeAll(async () => {
    target = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        `data: ${JSON.stringify({
          candidates: [
            { content: { role: 'model', parts: [{ text: 'pong' }] }, finishReason: 'STOP' },
          ],
        })}\n\n`
      );
    });
    targetBase = `http://127.0.0.1:${await listen(target)}`;
    [globalProxy, custom] = await Promise.all([startProxy(), startProxy()]);
    // 订阅 provider 由 pi 注册；这里用同一份 stream 实现的裸 provider 代表它
    base = {
      id: ACCOUNT_KEY,
      stream: googleApi.stream,
      streamSimple: googleApi.streamSimple,
      getModels: () => [],
    } as unknown as Provider;
  });

  afterAll(async () => {
    setGlobalDispatcher(previous);
    if (savedProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = savedProxy;
    await Promise.all([target, globalProxy.server, custom.server].map(close));
  });

  beforeEach(() => {
    resetAccountProviderProxyForTests();
    globalProxy.hits.length = 0;
    custom.hits.length = 0;
    applyWorkerProxyEnv({ HTTP_PROXY: globalProxy.url, http_proxy: null, NO_PROXY: '' });
  });

  it('没有代理条目（旧配置 / 跟随全局）：provider 原样保留，请求照旧走全局代理', async () => {
    const { runtime, registered } = runtimeWith(base);
    setAccountProxies({});
    applyAccountProxies(runtime);
    expect(registered.get(ACCOUNT_KEY)).toBe(base);
    const message = await streamThrough(registered);
    expect(message.stopReason).toBe('stop');
    expect(globalProxy.hits).toEqual([new URL(targetBase).host]);
    expect(custom.hits).toEqual([]);
  });

  it('直连：该 provider 绕过全局代理，其他请求不受影响', async () => {
    const { runtime, registered } = runtimeWith(base);
    setAccountProxies({ [ACCOUNT_KEY]: { mode: 'none' } });
    applyAccountProxies(runtime);
    expect(registered.get(ACCOUNT_KEY)).not.toBe(base);
    await streamThrough(registered);
    expect(globalProxy.hits).toEqual([]);
    expect(custom.hits).toEqual([]);
    // 同一进程里普通请求仍按全局代理发出
    await (await fetch(`${targetBase}/plain`)).text();
    expect(globalProxy.hits).toEqual([new URL(targetBase).host]);
  });

  it('自定义代理：请求走该地址；改回跟随全局后请求回到全局代理', async () => {
    const { runtime, registered } = runtimeWith(base);
    setAccountProxies({ [ACCOUNT_KEY]: { mode: 'custom', url: custom.url } });
    applyAccountProxies(runtime);
    await streamThrough(registered);
    expect(custom.hits).toEqual([new URL(targetBase).host]);
    expect(globalProxy.hits).toEqual([]);

    // 撤销：请求回到全局代理，行为与改动前一致
    setAccountProxies({});
    applyAccountProxies(runtime);
    await streamThrough(registered);
    expect(globalProxy.hits).toEqual([new URL(targetBase).host]);
    expect(custom.hits).toEqual([new URL(targetBase).host]);
  });

  it('spawn 配置兜底：推送未到时按 spawn 的代理注册；推送到达后以设置为准', async () => {
    const { runtime, registered } = runtimeWith(base);
    ensureAccountProviderWithProxy(runtime, ACCOUNT_KEY, { mode: 'none' });
    await streamThrough(registered);
    expect(globalProxy.hits).toEqual([]);

    setAccountProxies({ [ACCOUNT_KEY]: { mode: 'custom', url: custom.url } });
    applyAccountProxies(runtime);
    await streamThrough(registered);
    expect(custom.hits).toEqual([new URL(targetBase).host]);
  });

  it('第二个账号克隆自已套代理的裸账号时，仍按自己的设置出口', async () => {
    const { runtime, registered } = runtimeWith(base);
    const host = new URL(targetBase).host;
    setAccountProxies({ [ACCOUNT_KEY]: { mode: 'custom', url: custom.url } });
    applyAccountProxies(runtime);

    // 第二个账号跟随全局：克隆发生在裸账号套上代理之后
    ensureAccountProviderWithProxy(runtime, SECOND_ACCOUNT_KEY);
    await streamThrough(registered, SECOND_ACCOUNT_KEY);
    expect(custom.hits).toEqual([]);
    expect(globalProxy.hits).toEqual([host]);

    // 第二个账号改成直连：两个代理都不该再有命中
    setAccountProxies({
      [ACCOUNT_KEY]: { mode: 'custom', url: custom.url },
      [SECOND_ACCOUNT_KEY]: { mode: 'none' },
    });
    applyAccountProxies(runtime);
    await streamThrough(registered, SECOND_ACCOUNT_KEY);
    expect(custom.hits).toEqual([]);
    expect(globalProxy.hits).toEqual([host]);

    // 裸账号仍走自己的自定义代理
    await streamThrough(registered);
    expect(custom.hits).toEqual([host]);
  });

  it('切换或撤销代理不丢掉之后注册到该账号上的 provider 层', async () => {
    const { runtime, registered } = runtimeWith(base);
    const host = new URL(targetBase).host;
    setAccountProxies({ [ACCOUNT_KEY]: { mode: 'custom', url: custom.url } });
    applyAccountProxies(runtime);
    // 会话解析时 listCatalogClone 在当前 provider 上浅拷贝补进目录克隆模型再注册
    const current = registered.get(ACCOUNT_KEY);
    if (!current) throw new Error('account provider missing');
    runtime.registerNativeProvider({
      ...current,
      getModels: () => [...current.getModels(), { id: 'cloned-model' }],
    } as unknown as Provider);
    const modelIds = () =>
      registered
        .get(ACCOUNT_KEY)
        ?.getModels()
        .map((model) => model.id);

    setAccountProxies({ [ACCOUNT_KEY]: { mode: 'none' } });
    applyAccountProxies(runtime);
    expect(modelIds()).toEqual(['cloned-model']);
    await streamThrough(registered);
    expect(custom.hits).toEqual([]);
    expect(globalProxy.hits).toEqual([]);

    setAccountProxies({});
    applyAccountProxies(runtime);
    expect(modelIds()).toEqual(['cloned-model']);
    await streamThrough(registered);
    expect(globalProxy.hits).toEqual([host]);
    expect(custom.hits).toEqual([]);
  });

  it('坏值整条丢弃：退回跟随全局而不是把请求发到别处', async () => {
    const { runtime, registered } = runtimeWith(base);
    setAccountProxies({
      [ACCOUNT_KEY]: { mode: 'custom', url: 'socks5://127.0.0.1:1' },
      'other#2': { mode: 'custom', url: 'http://127.0.0.1:1' },
    });
    applyAccountProxies(runtime);
    expect(registered.get(ACCOUNT_KEY)).toBe(base);
    await streamThrough(registered);
    expect(globalProxy.hits).toEqual([new URL(targetBase).host]);
  });

  it('同一账号只注册一次：重复推送、切换与撤销代理都不再重注册', () => {
    let registrations = 0;
    const registered = new Map<string, Provider>([[ACCOUNT_KEY, base]]);
    const runtime = {
      getProvider: (id: string) => registered.get(id),
      registerNativeProvider: (provider: Provider) => {
        registrations += 1;
        registered.set(provider.id, provider);
      },
    } as unknown as ModelRuntime;
    const proxy: ProviderProxyConfig = { mode: 'none' };
    setAccountProxies({ [ACCOUNT_KEY]: proxy });
    applyAccountProxies(runtime);
    applyAccountProxies(runtime);
    setAccountProxies({ [ACCOUNT_KEY]: { mode: 'custom', url: 'http://127.0.0.1:1' } });
    applyAccountProxies(runtime);
    setAccountProxies({});
    applyAccountProxies(runtime);
    expect(registrations).toBe(1);
    expect(parseProviderProxy(proxy)).toEqual(proxy);
  });
});
