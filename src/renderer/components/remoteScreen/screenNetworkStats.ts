import type { RemoteLinkStatus } from '@shared/remoteBridge';
import { type PeerReport, readPeerReport, type StatsEntry } from './screenPeerStats';

export type NetworkPath =
  | { kind: 'relay' }
  | {
      kind: 'lan' | 'public' | 'direct';
      protocol: string | null;
      desktopIp: string | null;
      phoneIp: string | null;
    };

/** 从连接开始累计的数，两次之差才是现在的情况 */
export interface PeerCounters {
  stream: string;
  /** 毫秒 */
  at: number;
  bytes: number | null;
  frames: number | null;
  processingSeconds: number | null;
  packetsReceived: number | null;
  packetsLost: number | null;
}

export interface PeerSnapshot {
  counters: PeerCounters | null;
  rttMs: number | null;
  frameSize: { width: number; height: number } | null;
  codec: string | null;
  path: NetworkPath | null;
}

export interface NetworkRates {
  fps: number | null;
  bitsPerSecond: number | null;
  /** 0 到 1 */
  loss: number | null;
  /** 收到一帧的第一个包到解码完，不含电脑那边和网络 */
  frameDelayMs: number | null;
}

export type NetworkReading = Omit<PeerSnapshot, 'counters'> & { rates: NetworkRates };

export const LATENCY_GOOD_MS = 50;
export const LATENCY_FAIR_MS = 120;
export type LatencyLevel = 'good' | 'fair' | 'poor';

const MIN_INTERVAL_MS = 500;
/** 切到后台回来，中间那段不是现在的情况 */
const MAX_INTERVAL_MS = 5_000;

const NO_RATES: NetworkRates = {
  fps: null,
  bitsPerSecond: null,
  loss: null,
  frameDelayMs: null,
};

const numberOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

// ---------- 地址 ----------

function ipOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const ip = value.replace(/^\[|\]$/g, '').toLowerCase();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip === '0.0.0.0' ? null : ip;
  return /^[0-9a-f:.]+$/.test(ip) && ip.includes(':') && ip !== '::' ? ip : null;
}

/** IPv6 的 8 段；带内嵌 IPv4 的写法只用得到前几段，末尾不必准确 */
function ipv6Groups(ip: string): number[] {
  const [head, tail] = ip.split('::');
  const parse = (part: string | undefined) =>
    part ? part.split(':').map((group) => Number.parseInt(group, 16)) : [];
  const start = parse(head);
  const end = parse(tail);
  return [...start, ...Array(Math.max(0, 8 - start.length - end.length)).fill(0), ...end];
}

const sameV4 = (a: string, b: string, parts: number) =>
  a.split('.', parts).join() === b.split('.', parts).join();
const samePrefix = (a: string, b: string, groups: number) => {
  const other = ipv6Groups(b);
  return ipv6Groups(a)
    .slice(0, groups)
    .every((group, i) => group === other[i]);
};
const isV6 = (ip: string) => ip.includes(':');
const isPublicV4 = (ip: string) =>
  !isV6(ip) && !/^(0|10|127|169\.254|172\.(1[6-9]|2\d|3[01])|192\.168)\./.test(ip);
/** 组网 VPN 和代理虚拟网卡常用的网段：100.64/10、198.18/15、Tailscale 的 IPv6 */
const isTunnelRange = (ip: string) =>
  /^(100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])|198\.1[89])\./.test(ip) ||
  ip.startsWith('fd7a:115c:a1e0:');
const isGlobalV6 = (ip: string) => /^[23]/.test(ip) && isV6(ip);

interface PathEnd {
  type: unknown;
  ip: string | null;
  tunnel: boolean;
}

/** candidate:<foundation> <component> <protocol> <priority> <address> <port> typ <type> … */
const CANDIDATE = /^a=candidate:(\S+) \d+ (\S+) \d+ (\S+) (\d+) typ (\S+)(.*)$/gim;

/** iOS 的 getStats 不给候选地址，用双方交换过的候选按端口和 foundation 对回去 */
function pathEnd(entry: StatsEntry | undefined, sdp: string | undefined): PathEnd {
  const matches = [...(sdp ?? '').matchAll(CANDIDATE)].filter(
    ([, foundation, protocol, , port, type]) =>
      foundation === entry?.foundation &&
      protocol.toLowerCase() === entry?.protocol &&
      Number(port) === entry?.port &&
      type === entry?.candidateType
  );
  const addresses = new Set(matches.map((match) => match[3]));
  const ip =
    ipOf(entry?.address) ??
    ipOf(entry?.ip) ??
    (addresses.size === 1 ? ipOf([...addresses][0]) : null);
  return {
    type: entry?.candidateType,
    ip,
    tunnel:
      entry?.networkType === 'vpn' ||
      // libwebrtc 给 VPN 和认不出的网卡标 50
      matches.some((match) => / network-cost 50\b/.test(match[6])) ||
      (ip !== null && isTunnelRange(ip)),
  };
}

/** 只有两端地址都拿得到才能分清；同一网段算局域网，两个公网地址又离得远才算公网 */
function classify(local: PathEnd, remote: PathEnd): 'lan' | 'public' | 'direct' {
  if (local.type === 'srflx' || remote.type === 'srflx') return 'public';
  if (local.tunnel || remote.tunnel) return 'direct';
  if (!local.ip || !remote.ip || isV6(local.ip) !== isV6(remote.ip)) return 'direct';
  const [near, far, isPublic] = isV6(local.ip)
    ? [samePrefix(local.ip, remote.ip, 4), !samePrefix(local.ip, remote.ip, 3), isGlobalV6]
    : [sameV4(local.ip, remote.ip, 3), !sameV4(local.ip, remote.ip, 2), isPublicV4];
  if (near) return 'lan';
  return far && isPublic(local.ip) && isPublic(remote.ip) ? 'public' : 'direct';
}

function pathOf(report: PeerReport, pc: RTCPeerConnection): NetworkPath | null {
  if (report.route === null) return null;
  if (report.route === 'relay') return { kind: 'relay' };
  const local = pathEnd(report.local, pc.localDescription?.sdp);
  const remote = pathEnd(report.remote, pc.remoteDescription?.sdp);
  const protocol = report.local?.protocol ?? report.remote?.protocol;
  return {
    kind: classify(local, remote),
    protocol: typeof protocol === 'string' ? protocol.toUpperCase() : null,
    desktopIp: remote.ip,
    phoneIp: local.ip,
  };
}

// ---------- 采样 ----------

export async function readPeerSnapshot(pc: RTCPeerConnection): Promise<PeerSnapshot> {
  const report = await readPeerReport(pc);
  const { inbound, transport, pair } = report;
  const rtt = pair?.responsesReceived === 0 ? null : numberOf(pair?.currentRoundTripTime);
  const width = numberOf(inbound?.frameWidth);
  const height = numberOf(inbound?.frameHeight);
  const mimeType = report.byId.get(String(inbound?.codecId))?.mimeType;
  const at = numberOf(inbound?.timestamp);
  return {
    counters:
      inbound && at !== null
        ? {
            stream: String(inbound.id),
            at,
            bytes: numberOf(transport?.bytesReceived) ?? numberOf(inbound.bytesReceived),
            frames: numberOf(inbound.framesDecoded),
            processingSeconds: numberOf(inbound.totalProcessingDelay),
            packetsReceived: numberOf(inbound.packetsReceived),
            packetsLost: numberOf(inbound.packetsLost),
          }
        : null,
    rttMs: rtt === null ? null : rtt * 1_000,
    frameSize: width && height ? { width, height } : null,
    codec: typeof mimeType === 'string' ? mimeType.replace(/^video\//i, '') : null,
    path: pathOf(report, pc),
  };
}

/** JPEG 画面走手机隧道，没有 getStats；拿得到的只有画面本身和隧道状态 */
export function jpegSnapshot({
  frames,
  frameSize,
  link,
}: {
  frames: number;
  frameSize: PeerSnapshot['frameSize'];
  link: RemoteLinkStatus | null;
}): PeerSnapshot {
  const transport = link?.state === 'online' ? link.transport : null;
  return {
    counters: {
      stream: 'jpeg',
      at: Date.now(),
      bytes: null,
      frames,
      processingSeconds: null,
      packetsReceived: null,
      packetsLost: null,
    },
    // 走中继时心跳由中继应答，量到的只是手机到中继这一段
    rttMs: transport === 'direct' && link ? link.rttMs : null,
    frameSize,
    codec: 'JPEG',
    path:
      transport === 'direct'
        ? { kind: 'direct', protocol: null, desktopIp: null, phoneIp: null }
        : transport && { kind: 'relay' },
  };
}

function ratesBetween(prev: PeerCounters, next: PeerCounters, elapsedMs: number): NetworkRates {
  const grown = (key: 'bytes' | 'frames' | 'processingSeconds' | 'packetsReceived') => {
    const from = prev[key];
    const to = next[key];
    return from === null || to === null || to < from ? null : to - from;
  };
  const seconds = elapsedMs / 1_000;
  const bytes = grown('bytes');
  const frames = grown('frames');
  const processing = grown('processingSeconds');
  const received = grown('packetsReceived');
  // 迟到的包会把丢包数往回减
  const lost =
    prev.packetsLost === null || next.packetsLost === null
      ? null
      : Math.max(0, next.packetsLost - prev.packetsLost);
  return {
    fps: frames === null ? null : frames / seconds,
    bitsPerSecond: bytes === null ? null : (bytes * 8) / seconds,
    loss:
      received === null || lost === null || !(received + lost) ? null : lost / (received + lost),
    frameDelayMs: frames && processing ? (processing * 1_000) / frames : null,
  };
}

/** line 是这条连接本身；换了连接、换了视频流或停了太久，都从头比起 */
export function createNetworkSampler() {
  let line: unknown;
  let prev: PeerCounters | null = null;
  let rates = NO_RATES;

  return (nextLine: unknown, snapshot: PeerSnapshot): NetworkReading => {
    const { counters: next, ...rest } = snapshot;
    const comparable = nextLine === line && prev?.stream === next?.stream;
    const elapsed = prev && next ? next.at - prev.at : 0;
    if (comparable && prev && next && elapsed >= 0 && elapsed < MIN_INTERVAL_MS) {
      return { ...rest, rates };
    }
    rates =
      comparable && prev && next && elapsed > 0 && elapsed <= MAX_INTERVAL_MS
        ? ratesBetween(prev, next, elapsed)
        : NO_RATES;
    line = nextLine;
    prev = next;
    return { ...rest, rates };
  };
}

// ---------- 显示 ----------

export function latencyLevel(rttMs: number | null): LatencyLevel | null {
  if (rttMs === null) return null;
  if (rttMs < LATENCY_GOOD_MS) return 'good';
  return rttMs < LATENCY_FAIR_MS ? 'fair' : 'poor';
}

export function formatBitrate(bitsPerSecond: number): string {
  if (bitsPerSecond >= 999_950) return `${(bitsPerSecond / 1e6).toFixed(1)} Mbps`;
  return `${bitsPerSecond === 0 ? 0 : (bitsPerSecond / 1e3).toFixed(1)} Kbps`;
}

export function formatLoss(loss: number): string {
  return loss > 0 && loss < 0.0005 ? '<0.1%' : `${(loss * 100).toFixed(1)}%`;
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  return [Math.floor(seconds / 3_600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');
}

/** 只报 UA 里可信的版本：iOS 26 起停在 18.x，Android Chrome 停在 10 */
export function phoneSystem(userAgent: string, maxTouchPoints: number): string | null {
  const ios = /(iPhone|iPad|iPod).*? OS (\d+)_(\d+)(?:_(\d+))?/.exec(userAgent);
  if (ios) {
    const name = ios[1] === 'iPad' ? 'iPadOS' : 'iOS';
    const safari = /Version\/(\d+(?:\.\d+)*)/.exec(userAgent)?.[1];
    const frozen = Number(ios[2]) === 18 && Number(ios[3]) >= 6;
    const version = frozen ? safari : ios.slice(2).filter(Boolean).join('.');
    return version ? `${name} ${version}` : name;
  }
  const android = /Android (\d+(?:\.\d+)*)(; K\))?/.exec(userAgent);
  if (android) return android[2] ? 'Android' : `Android ${android[1]}`;
  if (/Macintosh/.test(userAgent)) return maxTouchPoints > 1 ? 'iPadOS' : 'macOS';
  if (/Windows/.test(userAgent)) return 'Windows';
  return /Linux/.test(userAgent) ? 'Linux' : null;
}
