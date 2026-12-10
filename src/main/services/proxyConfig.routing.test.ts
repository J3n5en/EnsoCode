import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resetHttpResilienceForTests,
  setNetworkResilienceEnabled,
} from '../../agent/httpResilience';
import { runWithProviderProxy } from '../../agent/proxyEnv';

vi.mock('electron', () => ({
  session: { defaultSession: undefined },
}));
vi.mock('./agentHost', () => ({ sendAgentCommand: () => ({ ok: true }) }));

import { ProxyConfig } from './proxyConfig';

const ENV_KEYS = [
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'GRPC_PROXY',
  'grpc_proxy',
  'NO_PROXY',
  'no_proxy',
];
/** 不在 NO_PROXY 里的主机名：只会被代理收到，代理自己应答，不会真的出网 */
const TARGET = 'http://provider.invalid/v1/models';

const listen = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  );
const close = (server: Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

/** 记录请求目标并自行应答的假代理 */
async function startProxy(name: string) {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(new URL(req.url ?? '').host);
    req.resume();
    res.end(name);
  });
  return { url: `http://127.0.0.1:${await listen(server)}`, hits, server };
}

describe('Main 的全局 dispatcher 按服务商代理分流', () => {
  let globalProxy: Awaited<ReturnType<typeof startProxy>>;
  let custom: Awaited<ReturnType<typeof startProxy>>;
  const previous = getGlobalDispatcher();
  const savedEnv: Record<string, string | undefined> = {};

  const get = async () => (await fetch(TARGET, { signal: AbortSignal.timeout(3000) })).text();

  beforeAll(async () => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    [globalProxy, custom] = await Promise.all([startProxy('global'), startProxy('custom')]);
    const config = new ProxyConfig();
    config.initFromConfig('custom', globalProxy.url);
    await config.whenReady();
  });

  afterAll(async () => {
    setGlobalDispatcher(previous);
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await Promise.all([globalProxy.server, custom.server].map(close));
  });

  beforeEach(() => {
    globalProxy.hits.length = 0;
    custom.hits.length = 0;
  });

  it('没有服务商上下文时走全局代理', async () => {
    expect(await get()).toBe('global');
    expect(globalProxy.hits).toEqual(['provider.invalid']);
  }, 10_000);

  it('服务商自定义代理：请求走该代理而不是全局代理', async () => {
    expect(await runWithProviderProxy({ mode: 'custom', url: custom.url }, get)).toBe('custom');
    expect(custom.hits).toEqual(['provider.invalid']);
    expect(globalProxy.hits).toEqual([]);
  }, 10_000);
});

describe('Main 的 HTTP/1.1 降级仍走已配置的全局代理', () => {
  let globalProxy: Awaited<ReturnType<typeof startProxy>>;
  const previous = getGlobalDispatcher();
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    globalProxy = await startProxy('global');
  });

  afterAll(async () => {
    setGlobalDispatcher(previous);
    await close(globalProxy.server);
  });

  beforeEach(async () => {
    globalProxy.hits.length = 0;
    setNetworkResilienceEnabled(true);
    const config = new ProxyConfig();
    config.initFromConfig('custom', globalProxy.url);
    await config.whenReady();
  });

  afterEach(() => {
    setGlobalDispatcher(previous);
    resetHttpResilienceForTests();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('请求体达到 256 KiB 时仍把绝对 URI 交给全局代理', async () => {
    const response = await fetch(TARGET, {
      method: 'POST',
      body: 'x'.repeat(256 * 1024),
      signal: AbortSignal.timeout(3000),
    }).catch(() => undefined);
    expect(globalProxy.hits).toEqual(['provider.invalid']);
    expect(response?.ok).toBe(true);
    expect(await response?.text()).toBe('global');
  }, 10_000);
});
