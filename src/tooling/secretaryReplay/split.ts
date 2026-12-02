import { createHash } from 'node:crypto';
import type { InboundTurn } from '../secretaryAudit/types';
import type { Split } from './types';

export const DEV_FRACTION = 0.7;

/** 系统来源回合：宿主系统事件 + 非 owner 的插件投递；分叉复制的重复回合剔除 */
export function isSystemSourced(turn: InboundTurn): boolean {
  if (turn.forkDuplicate) return false;
  if (turn.origin === 'system') return true;
  if (turn.origin === 'plugin-system') return true;
  return turn.origin === 'plugin-owner' && turn.role !== 'owner';
}

/** 按回合 key 的 sha256 固定切分，与样本集合、顺序和运行次数无关 */
export function splitOf(key: string): Split {
  const head = createHash('sha256').update(key).digest().readUInt32BE(0);
  return head / 0x1_0000_0000 < DEV_FRACTION ? 'dev' : 'test';
}

/** 一个回合的分层 kind：首个事件的 kind，没有事件时退回 origin */
export function turnKind(turn: InboundTurn): string {
  return turn.events[0]?.kind ?? turn.origin;
}

export interface SplitFile {
  version: 1;
  devFraction: number;
  method: 'sha256(key) first 4 bytes';
  counts: { dev: number; test: number };
  keys: Record<string, Split>;
}

export function buildSplit(turns: readonly InboundTurn[]): SplitFile {
  const keys: Record<string, Split> = {};
  const counts = { dev: 0, test: 0 };
  for (const turn of turns) {
    if (!isSystemSourced(turn)) continue;
    const split = splitOf(turn.key);
    keys[turn.key] = split;
    counts[split] += 1;
  }
  return {
    version: 1,
    devFraction: DEV_FRACTION,
    method: 'sha256(key) first 4 bytes',
    counts,
    keys,
  };
}

function rank(key: string, seed: string): string {
  return createHash('sha256').update(`${seed}\n${key}`).digest('hex');
}

/**
 * 分层子集：每个 kind 至少 minPerKind 条（不足取全部），余量按 kind 规模比例分配；
 * 每层内部按成员轮转取样，保证 3 个成员都覆盖；同层内顺序由 sha256(seed+key) 决定，可复现。
 */
export function stratifiedSample(
  turns: readonly InboundTurn[],
  target: number,
  options: { seed?: string; minPerKind?: number } = {}
): InboundTurn[] {
  const seed = options.seed ?? 'secretary-replay-v1';
  const minPerKind = options.minPerKind ?? 2;
  if (target <= 0 || turns.length === 0) return [];
  if (target >= turns.length) return [...turns].sort((a, b) => a.key.localeCompare(b.key));
  const byKind = new Map<string, InboundTurn[]>();
  for (const turn of turns) {
    const kind = turnKind(turn);
    const list = byKind.get(kind) ?? [];
    list.push(turn);
    byKind.set(kind, list);
  }
  const kinds = [...byKind.keys()].sort();
  const quota = new Map<string, number>();
  let used = 0;
  for (const kind of kinds) {
    const n = Math.min(minPerKind, (byKind.get(kind) as InboundTurn[]).length);
    quota.set(kind, n);
    used += n;
  }
  // 保底已超目标：按 kind 规模从大到小保留保底，直到目标
  if (used > target) {
    const order = [...kinds].sort(
      (a, b) => (byKind.get(b) as InboundTurn[]).length - (byKind.get(a) as InboundTurn[]).length
    );
    let remaining = target;
    for (const kind of order) {
      const n = Math.min(quota.get(kind) ?? 0, remaining);
      quota.set(kind, n);
      remaining -= n;
    }
  } else {
    // 余量按剩余规模比例（最大余数法）
    const left = target - used;
    const spare = kinds.map((kind) => ({
      kind,
      spare: (byKind.get(kind) as InboundTurn[]).length - (quota.get(kind) ?? 0),
    }));
    const totalSpare = spare.reduce((s, x) => s + x.spare, 0);
    const shares = spare.map((x) => {
      const exact = totalSpare > 0 ? (left * x.spare) / totalSpare : 0;
      return { ...x, floor: Math.min(x.spare, Math.floor(exact)), frac: exact - Math.floor(exact) };
    });
    let assigned = shares.reduce((s, x) => s + x.floor, 0);
    for (const share of [...shares].sort(
      (a, b) => b.frac - a.frac || a.kind.localeCompare(b.kind)
    )) {
      if (assigned >= left) break;
      if (share.floor < share.spare) {
        share.floor += 1;
        assigned += 1;
      }
    }
    for (const share of shares) quota.set(share.kind, (quota.get(share.kind) ?? 0) + share.floor);
  }
  const picked: InboundTurn[] = [];
  for (const kind of kinds) {
    const n = quota.get(kind) ?? 0;
    if (n <= 0) continue;
    const byMember = new Map<string, InboundTurn[]>();
    for (const turn of byKind.get(kind) as InboundTurn[]) {
      const list = byMember.get(turn.member) ?? [];
      list.push(turn);
      byMember.set(turn.member, list);
    }
    const queues = [...byMember.keys()]
      .sort()
      .map((member) =>
        (byMember.get(member) as InboundTurn[])
          .slice()
          .sort((a, b) => rank(a.key, seed).localeCompare(rank(b.key, seed)))
      );
    let taken = 0;
    for (let round = 0; taken < n; round += 1) {
      let progressed = false;
      for (const queue of queues) {
        if (taken >= n) break;
        const turn = queue[round];
        if (!turn) continue;
        picked.push(turn);
        taken += 1;
        progressed = true;
      }
      if (!progressed) break;
    }
  }
  return picked.sort((a, b) => a.key.localeCompare(b.key));
}
