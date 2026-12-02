import { WebSocket as UndiciWebSocket } from 'undici';
import { type RelayConnectTarget, resolveRelayConnectTarget } from './pairRelayLookup';
import { buildPinnedRelaySocketUrl } from './pairRelaySocket';
import { relayDispatcher, trustsSelfSigned } from './pairRelayTrust';

/** 该中继能否使用自签证书：由中继设置决定，只影响这一个地址 */
export interface RelayTlsTrust {
  allowSelfSigned: boolean;
}

export async function openPairRelayWebSocket(
  url: string,
  deps?: {
    resolveTarget?: (hostname: string) => Promise<RelayConnectTarget>;
    /** 用户允许自签证书的那个中继 origin（selfSignedRelayOrigin）；只有 url 落在它上面才跳过校验 */
    selfSignedOrigin?: string | null;
    openNamed?: (url: string, trust: RelayTlsTrust) => WebSocket;
    openPinned?: (url: string, servername: string, port: string, trust: RelayTlsTrust) => WebSocket;
  }
): Promise<WebSocket> {
  const trust: RelayTlsTrust = {
    allowSelfSigned: trustsSelfSigned(deps?.selfSignedOrigin ?? null, url),
  };
  const parsed = new URL(url);
  const target = await (deps?.resolveTarget ?? resolveRelayConnectTarget)(parsed.hostname);
  if (target.pin && target.resolved) {
    const pinned = buildPinnedRelaySocketUrl(parsed, target.resolved);
    return (deps?.openPinned ?? defaultOpenPinned)(
      pinned.href,
      target.hostname,
      parsed.port,
      trust
    );
  }
  return (deps?.openNamed ?? defaultOpenNamed)(url, trust);
}

function defaultOpenNamed(url: string, trust: RelayTlsTrust): WebSocket {
  const dispatcher = relayDispatcher({ allowSelfSigned: trust.allowSelfSigned });
  // 未允许自签：沿用全局 dispatcher，与改动前完全一致
  if (!dispatcher) return new WebSocket(url);
  const ws = new UndiciWebSocket(url, { dispatcher });
  closeDispatcherOnSettle(ws, dispatcher);
  return ws as unknown as WebSocket;
}

/** 钉 IP 时必须自带 SNI / Host，否则证书对不上。走 undici，避开 Chromium 按 IP 校验。 */
function defaultOpenPinned(
  url: string,
  servername: string,
  _port: string,
  trust: RelayTlsTrust
): WebSocket {
  const dispatcher = relayDispatcher({ allowSelfSigned: trust.allowSelfSigned, servername });
  const ws = new UndiciWebSocket(url, {
    ...(dispatcher ? { dispatcher } : {}),
    headers: { host: servername },
  });
  if (dispatcher) closeDispatcherOnSettle(ws, dispatcher);
  return ws as unknown as WebSocket;
}

function closeDispatcherOnSettle(
  ws: UndiciWebSocket,
  dispatcher: { close: () => Promise<void> }
): void {
  const closeAgent = (): void => {
    void dispatcher.close();
  };
  ws.addEventListener('close', closeAgent);
  ws.addEventListener('error', closeAgent);
}
