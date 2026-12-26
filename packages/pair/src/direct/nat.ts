import { normalizeCandidate } from './peer';

/**
 * none = 一条 srflx 都没有（UDP 被封 / STUN 不可达 / 纯 v6）；
 * symmetric = 同一本地端口经不同 STUN 映射到不同公网端口（端点相关映射），两侧都这样时纯 STUN 打洞基本无望；
 * cone = 只见到一种映射。
 */
export type NatMapping = 'none' | 'cone' | 'symmetric';

interface Parsed {
  typ: string;
  address: string;
  port: string;
  base: string | null;
}

/** mdns：浏览器用 .local 名字隐藏了的本机地址 */
function familyOf(address: string): 'v4' | 'v6' | 'mdns' {
  if (address.endsWith('.local')) return 'mdns';
  return address.includes(':') ? 'v6' : 'v4';
}

function parse(candidate: string): Parsed | null {
  const parts = normalizeCandidate(candidate).split(/\s+/);
  const typIdx = parts.indexOf('typ');
  if (typIdx < 5 || !parts[typIdx + 1]) return null;
  const raddr = parts.indexOf('raddr');
  const rport = parts.indexOf('rport');
  return {
    typ: parts[typIdx + 1],
    address: parts[4],
    port: parts[5],
    // libdatachannel 的 raddr 恒为 0.0.0.0：不带地址族的话，一个 IPv4 加一个 IPv6 会被当成对称 NAT
    base:
      raddr > 0 && rport > 0
        ? `${familyOf(parts[4])} ${parts[raddr + 1]}:${parts[rport + 1]}`
        : null,
  };
}

export function classifyNatMapping(candidates: string[]): NatMapping {
  const mappings = new Map<string, Set<string>>();
  for (const c of candidates) {
    const p = parse(c);
    if (p?.typ !== 'srflx' || !p.base) continue;
    const set = mappings.get(p.base) ?? new Set<string>();
    set.add(`${p.address}:${p.port}`);
    mappings.set(p.base, set);
  }
  if (mappings.size === 0) return 'none';
  for (const set of mappings.values()) if (set.size > 1) return 'symmetric';
  return 'cone';
}

/** 一行摘要供日志，只有数量：`host v4×2 v6×3 srflx v4×1 v6×0 nat=cone`；无候选为 `none` */
export function describeCandidates(candidates: string[]): string {
  const parsed = candidates.flatMap((c) => parse(c) ?? []);
  if (parsed.length === 0) return 'none';
  const count = (typ: string, family: string): number =>
    parsed.filter((p) => p.typ === typ && familyOf(p.address) === family).length;
  const mdns = count('host', 'mdns');
  return [
    `host v4×${count('host', 'v4')} v6×${count('host', 'v6')}${mdns ? ` mdns×${mdns}` : ''}`,
    `srflx v4×${count('srflx', 'v4')} v6×${count('srflx', 'v6')}`,
    `nat=${classifyNatMapping(candidates)}`,
  ].join(' ');
}
