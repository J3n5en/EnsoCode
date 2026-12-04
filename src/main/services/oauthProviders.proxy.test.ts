import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ANTIGRAVITY_PROVIDER_ID } from '@shared/providers/antigravity';
import { DEVIN_PROVIDER_ID } from '@shared/providers/devin';
import type { ProviderProxyConfig } from '@shared/providers/providerProxy';
import { QODER_CN_PROVIDER_ID, QODER_PROVIDER_ID } from '@shared/providers/qoder';
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyWorkerProxyEnv } from '../../agent/proxyEnv';

const mocks = vi.hoisted(() => ({
  target: '',
  settings: {} as Record<string, ProviderProxyConfig>,
}));

/** Main runtime 替身：鉴权（含 token 刷新）与模型发现都真实发一次请求，路径带上账号 */
const runtime = vi.hoisted(() => ({
  getAuth: async (accountKey: string) => {
    await (await fetch(`${mocks.target}/auth/${encodeURIComponent(accountKey)}`)).text();
    return { auth: { apiKey: 'fresh' }, source: 'OAuth' };
  },
  refresh: async (options: { providers?: readonly string[] }) => {
    for (const id of options.providers ?? []) {
      await (await fetch(`${mocks.target}/models/${encodeURIComponent(id)}`)).text();
    }
    return { aborted: false, errors: new Map() };
  },
  registerProvider: () => {},
  listCredentials: async () => [],
  getProviders: () => [],
  getProvider: () => undefined,
  unregisterProvider: () => {},
  registerNativeProvider: () => {},
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/enso-oauth-proxy',
    getName: () => 'enso-code',
    isPackaged: false,
    on: () => {},
  },
  shell: { openExternal: vi.fn(async () => {}) },
}));
vi.mock('./proxyConfig', () => ({
  getProxyConfig: () => ({ whenReady: async () => true }),
}));
vi.mock('./agentHost', () => ({
  accountProxyFromSettings: (accountKey: string) => mocks.settings[accountKey],
}));
vi.mock('@earendil-works/pi-coding-agent', () => ({
  ModelRuntime: { create: async () => runtime },
}));
vi.mock('../../agent/cursor/loadProvider', () => ({
  CURSOR_PROVIDER_ID: 'cursor',
  loadCursorProvider: async () => {},
}));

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
    hits.push(target.pathname);
    const upstream = request(target, { method: req.method, headers: req.headers }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  return { url: `http://127.0.0.1:${await listen(server)}`, hits, server };
}

describe('Main 订阅 runtime 的 token 刷新与模型发现按账号代理出口', () => {
  let upstream: Server;
  const upstreamHits: string[] = [];
  let globalProxy: Awaited<ReturnType<typeof startProxy>>;
  let custom: Awaited<ReturnType<typeof startProxy>>;
  const previous = getGlobalDispatcher();
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      upstreamHits.push(req.url ?? '');
      req.resume();
      res.end('{}');
    });
    mocks.target = `http://127.0.0.1:${await listen(upstream)}`;
    [globalProxy, custom] = await Promise.all([startProxy(), startProxy()]);
    applyWorkerProxyEnv({ HTTP_PROXY: globalProxy.url, http_proxy: null, NO_PROXY: '' });
  });

  afterAll(async () => {
    setGlobalDispatcher(previous);
    for (const key of ['HTTP_PROXY', 'http_proxy', 'NO_PROXY']) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await Promise.all([upstream, globalProxy.server, custom.server].map(close));
  });

  it('启动发现按设置出口；鉴权按请求账号现查设置', async () => {
    mocks.settings = {
      [QODER_CN_PROVIDER_ID]: { mode: 'custom', url: custom.url },
      [`${QODER_CN_PROVIDER_ID}#2`]: { mode: 'none' },
    };
    const { ensureProviderModelsRefreshed, getRuntime } = await import('./oauthProviders');
    const main = await getRuntime();
    // 等 getRuntime 发起的全部启动预热结束，后面的命中只来自本测试的调用
    await Promise.all(
      [
        ANTIGRAVITY_PROVIDER_ID,
        DEVIN_PROVIDER_ID,
        QODER_PROVIDER_ID,
        QODER_CN_PROVIDER_ID,
        'cursor',
      ].map((id) => ensureProviderModelsRefreshed(main, id))
    );
    expect(custom.hits).toEqual([`/models/${QODER_CN_PROVIDER_ID}`]);
    // 没有设置的服务商照旧走全局代理
    expect(globalProxy.hits).toContain(`/models/${QODER_PROVIDER_ID}`);
    expect(globalProxy.hits).not.toContain(`/models/${QODER_CN_PROVIDER_ID}`);

    globalProxy.hits.length = 0;
    upstreamHits.length = 0;
    await main.getAuth(`${QODER_CN_PROVIDER_ID}#2`);
    expect(globalProxy.hits).toEqual([]);
    expect(upstreamHits).toEqual([`/auth/${encodeURIComponent(`${QODER_CN_PROVIDER_ID}#2`)}`]);

    // 设置改回跟随全局：下一次鉴权回到全局代理
    mocks.settings = {};
    await main.getAuth(`${QODER_CN_PROVIDER_ID}#2`);
    expect(globalProxy.hits).toEqual([`/auth/${encodeURIComponent(`${QODER_CN_PROVIDER_ID}#2`)}`]);
  }, 10_000);
});
