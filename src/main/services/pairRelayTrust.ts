import { Agent, fetch as undiciFetch } from 'undici';
import { normalizeRelayUrl } from '@enso/pair';

/**
 * 中继 TLS 信任：只作用于用户显式填写的那一个中继地址。
 *
 * 自签证书的中继要用户在中继设置里明确打开「允许自签证书」；其它出站请求（服务商、
 * 更新、插件）继续走全局 dispatcher 严格校验证书，也不引入任何全局跳过校验的环境变量。
 * 信任以 origin 表示：设备、访客节点、默认中继等其他地址即使开关打开也照常严格校验。
 */

const TIMEOUTS = { headersTimeout: 0, bodyTimeout: 0 } as const;

/** ws(s) 与 http(s) 归一到同一个 origin；坏地址返回 null */
function relayOrigin(url: string): string | null {
  try {
    const parsed = new URL(normalizeRelayUrl(url));
    const scheme =
      parsed.protocol === 'wss:' ? 'https:' : parsed.protocol === 'ws:' ? 'http:' : parsed.protocol;
    if (scheme !== 'https:' && scheme !== 'http:') return null;
    return `${scheme}//${parsed.host}`;
  } catch {
    return null;
  }
}

/** 被允许自签的中继 origin：只有用户填了自定义中继地址并打开开关时才有，默认中继永远没有 */
export function selfSignedRelayOrigin(settings: {
  relayUrl: string | null;
  allowSelfSigned: boolean;
}): string | null {
  if (!settings.allowSelfSigned || !settings.relayUrl) return null;
  return relayOrigin(settings.relayUrl);
}

/** 要拨的地址是否正是被允许自签的那个中继 */
export function trustsSelfSigned(selfSignedOrigin: string | null, url: string): boolean {
  return selfSignedOrigin !== null && relayOrigin(url) === selfSignedOrigin;
}

/**
 * 中继连接专用的 dispatcher：
 * - `servername`：钉 IP 时必须自带 SNI，否则证书对不上；
 * - `allowSelfSigned`：只有用户显式允许时才跳过证书校验。
 * 两者都没有时返回 undefined，调用方沿用全局 dispatcher（严格校验）。
 */
export function relayDispatcher(options: {
  allowSelfSigned: boolean;
  servername?: string;
}): Agent | undefined {
  if (!options.servername && !options.allowSelfSigned) return undefined;
  const connect: { servername?: string; rejectUnauthorized?: boolean } = {};
  if (options.servername) connect.servername = options.servername;
  if (options.allowSelfSigned) connect.rejectUnauthorized = false;
  return new Agent({ connect, ...TIMEOUTS });
}

let selfSignedHttpAgent: Agent | undefined;

/**
 * 中继上的 HTTP 调用（配对登记、轮询认领、撤销）也走同一个信任决定。
 * 没有被信任的 origin 时返回 undefined，@enso/pair 退回全局 fetch（严格校验）。
 * 只有发往该 origin 的请求跳过校验，且不跟随重定向，其他地址仍走全局 fetch。
 */
export function relayFetch(selfSignedOrigin: string | null): typeof fetch | undefined {
  if (!selfSignedOrigin) return undefined;
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : null;
    if (url === null || !trustsSelfSigned(selfSignedOrigin, url)) return fetch(input, init);
    selfSignedHttpAgent ??= new Agent({ connect: { rejectUnauthorized: false }, ...TIMEOUTS });
    return undiciFetch(url, {
      ...(init as Parameters<typeof undiciFetch>[1]),
      redirect: 'error',
      dispatcher: selfSignedHttpAgent,
    });
  }) as unknown as typeof fetch;
}

/** 只给测试用：断开自签中继的连接池 */
export function closeRelayFetchAgentForTests(): void {
  void selfSignedHttpAgent?.close();
  selfSignedHttpAgent = undefined;
}
