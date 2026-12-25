import type { RevocationProof } from './protocol';

/** 中继默认地址与连接工具。域名可在设置里改，此处仅作缺省值。 */

export const DEFAULT_RELAY_URL = 'https://enso-relay.j3.do';

/** http(s) → ws(s)，并去掉尾部斜杠 */
export function toWebSocketUrl(relayUrl: string): string {
  return relayUrl.trim().replace(/\/+$/, '').replace(/^http/, 'ws');
}

export function normalizeRelayUrl(relayUrl: string): string {
  return relayUrl.trim().replace(/\/+$/, '');
}

/** 指数退避 + 抖动：1s → 2s → 4s… 上限 30s，避免 DO 回收后重连风暴 */
export function backoffDelay(attempt: number): number {
  if (attempt <= 0) return 0;
  const base = Math.min(30_000, 1000 * 2 ** (attempt - 1));
  return Math.round(base * (0.7 + Math.random() * 0.6));
}

/** 配对成功后两端各自持久化的凭据 */
export interface PairedDevice {
  pairId: string;
  /** host 侧存 hostToken，phone 侧存 deviceToken */
  token: string;
  /** base64url 编码的 32 字节 contentKey */
  contentKey: string;
  deviceName: string;
  relayUrl: string;
  pairedAt: number;
}

/**
 * 解绑：清中继房间（含 DO storage token），两端重连即被拒。需持本端 token 鉴权。
 * `fetchImpl` 由调用方注入：桌面端在中继允许自签证书时传只作用于该中继的 fetch。
 */
export async function revokePairing(
  relayUrl: string,
  pairId: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
  proof?: RevocationProof
): Promise<void> {
  const url = `${normalizeRelayUrl(relayUrl)}/v1/pair/${encodeURIComponent(pairId)}?token=${encodeURIComponent(token)}`;
  const init: RequestInit = proof
    ? {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ proof }),
      }
    : { method: 'DELETE' };
  await fetchImpl(url, init);
}
