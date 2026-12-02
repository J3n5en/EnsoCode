import { Agent, fetch as undiciFetch } from 'undici';

/**
 * 中继 TLS 信任：只作用于用户显式填写的那一个中继地址。
 *
 * 自签证书的中继要用户在中继设置里明确打开「允许自签证书」；其它出站请求（服务商、
 * 更新、插件）继续走全局 dispatcher 严格校验证书，也不引入任何全局跳过校验的环境变量。
 */

const TIMEOUTS = { headersTimeout: 0, bodyTimeout: 0 } as const;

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
 * 未允许自签时返回 undefined，@enso/pair 退回全局 fetch（严格校验）。
 */
export function relayFetch(allowSelfSigned: boolean): typeof fetch | undefined {
  if (!allowSelfSigned) return undefined;
  selfSignedHttpAgent ??= new Agent({ connect: { rejectUnauthorized: false }, ...TIMEOUTS });
  const agent = selfSignedHttpAgent;
  return ((input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) =>
    undiciFetch(input, { ...init, dispatcher: agent })) as unknown as typeof fetch;
}

/** 只给测试用：断开自签中继的连接池 */
export function closeRelayFetchAgentForTests(): void {
  void selfSignedHttpAgent?.close();
  selfSignedHttpAgent = undefined;
}
