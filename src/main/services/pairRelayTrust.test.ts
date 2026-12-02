/**
 * 自签证书中继的真实握手：起一个自签 127.0.0.1 的 wss 服务，用真的 TLS 栈验证
 * 「只有显式允许的那一个中继地址被接受，其他请求继续严格校验」。
 * 证书是 __fixtures__ 里的一次性测试凭据，只对 localhost / 127.0.0.1 有效。
 */
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { openPairRelayWebSocket } from './pairRelayOpen';
import { closeRelayFetchAgentForTests, relayFetch } from './pairRelayTrust';

const fixture = (name: string): string =>
  fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url));
const KEY = readFileSync(fixture('relay-self-signed.key.pem'));
const CERT = readFileSync(fixture('relay-self-signed.crt.pem'));

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  closeRelayFetchAgentForTests();
});

async function startRelay(): Promise<{ port: number; wss: WebSocketServer; server: Server }> {
  const server = createServer({ key: KEY, cert: CERT }, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => ws.send('hello'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: (server.address() as AddressInfo).port, wss, server };
}

/** WebSocket 只看握手结果：open 或 error（自签被拒时 undici 不带可读 message） */
function settle(ws: WebSocket, timeoutMs = 5_000): Promise<'open' | 'error'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('error'), timeoutMs);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve('open');
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      resolve('error');
    });
  });
}

function closeQuietly(ws: WebSocket): void {
  try {
    ws.close();
  } catch {}
}

describe('中继自签证书信任', () => {
  it('允许自签时，配置的那一个中继地址握手成功', async () => {
    const { port } = await startRelay();
    const ws = await openPairRelayWebSocket(`wss://127.0.0.1:${port}/v1/pair/p1?role=host`, {
      allowSelfSigned: true,
    });
    cleanups.push(() => closeQuietly(ws));
    expect(await settle(ws)).toBe('open');
  });

  it('默认（未允许自签）时同一地址被证书校验拒绝', async () => {
    const { port } = await startRelay();
    const ws = await openPairRelayWebSocket(`wss://127.0.0.1:${port}/v1/pair/p1?role=host`);
    cleanups.push(() => closeQuietly(ws));
    expect(await settle(ws)).toBe('error');
  });

  it('钉 IP 时自签开关仍然生效：SNI 用原域名，连接落到解析出的地址', async () => {
    const { port } = await startRelay();
    const ws = await openPairRelayWebSocket(`wss://localhost:${port}/v1/pair/p1?role=host`, {
      allowSelfSigned: true,
      resolveTarget: async () => ({
        hostname: 'localhost',
        resolved: { address: '127.0.0.1', family: 4 },
        pin: true,
      }),
    });
    cleanups.push(() => closeQuietly(ws));
    expect(await settle(ws)).toBe('open');
  });

  it('自签开关不削弱其他出站请求：全局 fetch 对同一地址仍然严格校验', async () => {
    const { port } = await startRelay();
    const ws = await openPairRelayWebSocket(`wss://127.0.0.1:${port}/v1/pair/p1?role=host`, {
      allowSelfSigned: true,
    });
    cleanups.push(() => closeQuietly(ws));
    expect(await settle(ws)).toBe('open');
    await expect(fetch(`https://127.0.0.1:${port}/`)).rejects.toMatchObject({
      cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' },
    });
  });
});

describe('中继 HTTP 调用的信任', () => {
  it('未允许自签时不提供替换 fetch，调用方沿用全局实现', () => {
    expect(relayFetch(false)).toBeUndefined();
  });

  it('允许自签时中继上的 HTTP 调用可用，且只走中继专用 dispatcher', async () => {
    const { port } = await startRelay();
    const fetchImpl = relayFetch(true);
    expect(fetchImpl).toBeTypeOf('function');
    const res = await fetchImpl?.(`https://127.0.0.1:${port}/v1/pair/request`, { method: 'POST' });
    expect(res?.status).toBe(200);
    // 同一个地址走全局 fetch 依然被拒，说明没有动全局 dispatcher
    await expect(fetch(`https://127.0.0.1:${port}/`)).rejects.toMatchObject({
      cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' },
    });
  });
});
