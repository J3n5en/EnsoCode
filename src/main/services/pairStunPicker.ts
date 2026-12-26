import os from 'node:os';
import { type NetworkInterfaceSnapshot, networkFingerprint } from '@enso/pair';

/** 正常几百毫秒就有公网地址；到这时还没有，就当这台 STUN 不通 */
export const STUN_ANSWER_MS = 5_000;
/** 不通的 STUN 歇多久再试。不宜长：备用的几台都没有 IPv6 */
const REST_MS = 120_000;

/** 哪些 STUN 刚被证实给不出公网地址。各条配对共用：通不通取决于本机网络，与对端无关 */
const silentSince = new Map<string, number>();
let network = '';

/** 列表靠前的优先，跳过还在歇的；全都不通就用歇得最久的。换了网络从头来 */
export function pickStun(urls: string[]): string | undefined {
  const current = networkFingerprint(os.networkInterfaces() as NetworkInterfaceSnapshot);
  if (current !== network) silentSince.clear();
  network = current;
  const since = (url: string): number => silentSince.get(url) ?? Number.NEGATIVE_INFINITY;
  return (
    urls.find((url) => Date.now() - since(url) >= REST_MS) ??
    [...urls].sort((a, b) => since(a) - since(b))[0]
  );
}

/** 只看有没有公网地址，与直连成败、地址族无关：只有 IPv4 或只有 IPv6 的网络里，另一族本来就不会有 */
export function noteStun(url: string, answered: boolean): void {
  if (answered) silentSince.delete(url);
  else silentSince.set(url, Date.now());
}

/** 写日志用的服务器名。列表可能来自对端：不是普通域名（IP、超长、带控制字符）就不写出来 */
export function stunName(url: string): string {
  const host = url.replace(/^stuns?:/, '').replace(/:\d+$/, '');
  return host.length <= 64 && /^[a-z0-9.-]+\.[a-z]+$/i.test(host) ? host : 'other';
}
