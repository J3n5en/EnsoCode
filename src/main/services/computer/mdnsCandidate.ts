import { lookup as systemLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

/**
 * iPhone 用随机的 `.local` 名字代替局域网地址。Chromium 自己收 mDNS 应答，Windows 防火墙可能挡住；
 * 系统的 getaddrinfo（配对隧道的 libdatachannel 也用它）不受影响，所以先问系统。
 */
export type MdnsOutcome = 'resolved' | 'failed' | 'timeout' | 'not-lan' | 'busy';

export interface MdnsResolution {
  /** 解析成功时地址已换好，否则是原候选 */
  candidate: string;
  outcome: MdnsOutcome;
  ms: number;
}

/** 不是合法的 mDNS host 候选时返回 null，不发起查询 */
export type MdnsCandidateResolver = (candidate: string) => Promise<MdnsResolution> | null;

type Answer = { outcome: 'resolved'; address: string } | { outcome: 'failed' | 'not-lan' };

const LOOKUP_TIMEOUT_MS = 2_500;
/** 与 libuv 给 getaddrinfo 的线程数一致；超时后它仍占着线程，多发也只是在那边排队 */
const MAX_RUNNING = 2;
const MAX_PENDING = 16;
const MAX_CACHED = 32;
const CACHE_MS = 60_000;

/** 浏览器生成的名字固定是「UUID.local」，别的主机名一律不查 */
const MDNS_CANDIDATE =
  /^((?:a=)?candidate:\S+ \d+ \S+ (\d+) )([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.local)( \d+ typ host(?: .*)?)$/i;

const LAN_V4 = new BlockList();
LAN_V4.addSubnet('10.0.0.0', 8);
LAN_V4.addSubnet('172.16.0.0', 12);
LAN_V4.addSubnet('192.168.0.0', 16);
LAN_V4.addSubnet('169.254.0.0', 16);

function localNetworkCidrs(): string[] {
  return Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    .flatMap(({ internal, cidr }) => (internal || !cidr ? [] : [cidr]));
}

/** 局域网里的 IPv6 常是公网段地址，只认和本机网卡同一网段的 */
function lanV6(cidrs: string[]): BlockList {
  const list = new BlockList();
  list.addSubnet('fc00::', 7, 'ipv6');
  for (const cidr of cidrs) {
    const [address, bits] = cidr.split('/');
    // fe80 离开网卡编号不能用，Chromium 也不会拿它建连接
    if (isIP(address) !== 6 || /^fe[89ab]/i.test(address) || Number(bits) < 64) continue;
    list.addSubnet(address, Number(bits), 'ipv6');
  }
  return list;
}

function pickLanAddress(addresses: string[], cidrs: string[]): string | undefined {
  const v6 = lanV6(cidrs);
  return addresses.find((address) => {
    const family = isIP(address);
    if (family === 4) return LAN_V4.check(address);
    return family === 6 && v6.check(address, 'ipv6');
  });
}

/**
 * 两族一起查时，系统会等到没有的那一族也超时才返回。iPhone 和 Chrome 都用 libwebrtc，
 * 优先级的第二个字节是地址类别：IPv4 为 30，IPv6 为 40 以上。别的实现认不出就都查。
 */
function familyOf(priority: number): 0 | 4 | 6 {
  const kind = (priority >>> 8) & 0xff;
  if (kind === 30) return 4;
  return kind === 40 || kind === 50 || kind === 60 ? 6 : 0;
}

export function createMdnsCandidateResolver({
  platform = process.platform,
  lookup = async (name, family) =>
    (await systemLookup(name, { all: true, family })).map((entry) => entry.address),
  localCidrs = localNetworkCidrs,
}: {
  platform?: NodeJS.Platform;
  lookup?: (name: string, family: 0 | 4 | 6) => Promise<string[]>;
  localCidrs?: () => string[];
} = {}): MdnsCandidateResolver | undefined {
  if (platform !== 'win32') return undefined;

  const cached = new Map<string, { answer: Answer; until: number }>();
  const pending = new Map<string, Promise<Answer>>();
  const queue: Array<() => void> = [];
  let running = 0;

  const ask = async (name: string, family: 0 | 4 | 6): Promise<Answer> => {
    const askedAt = Date.now();
    if (running < MAX_RUNNING) running += 1;
    else await new Promise<void>((resolve) => queue.push(resolve));
    try {
      // 排到时已经没人等了，别再占线程
      if (Date.now() - askedAt >= LOOKUP_TIMEOUT_MS) return { outcome: 'failed' };
      const address = pickLanAddress(await lookup(name, family), localCidrs());
      if (!address) return { outcome: 'not-lan' };
      const answer: Answer = { outcome: 'resolved', address };
      cached.delete(name);
      cached.set(name, { answer, until: Date.now() + CACHE_MS });
      const oldest = cached.keys().next();
      if (cached.size > MAX_CACHED && !oldest.done) cached.delete(oldest.value);
      return answer;
    } catch {
      return { outcome: 'failed' };
    } finally {
      pending.delete(name);
      const next = queue.shift();
      if (next) next();
      else running -= 1;
    }
  };

  const answerFor = async (
    name: string,
    family: 0 | 4 | 6
  ): Promise<Answer | { outcome: 'timeout' | 'busy' }> => {
    const hit = cached.get(name);
    if (hit && hit.until > Date.now()) return hit.answer;
    let asked = pending.get(name);
    if (!asked) {
      if (pending.size >= MAX_PENDING) return { outcome: 'busy' };
      asked = ask(name, family);
      pending.set(name, asked);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ outcome: 'timeout' }>((resolve) => {
      timer = setTimeout(() => resolve({ outcome: 'timeout' }), LOOKUP_TIMEOUT_MS);
    });
    return Promise.race([asked, timeout]).finally(() => clearTimeout(timer));
  };

  return (candidate) => {
    const match = MDNS_CANDIDATE.exec(candidate);
    if (!match) return null;
    const [, before, priority, name, after] = match;
    const startedAt = Date.now();
    return answerFor(name.toLowerCase(), familyOf(Number(priority))).then((answer) => ({
      candidate: 'address' in answer ? `${before}${answer.address}${after}` : candidate,
      outcome: answer.outcome,
      ms: Date.now() - startedAt,
    }));
  };
}
