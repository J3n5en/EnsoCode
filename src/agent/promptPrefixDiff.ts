import { createHash } from 'node:crypto';

export type PromptSegmentSection = 'meta' | 'system' | 'tools' | 'messages' | 'other';

export interface PromptSegmentFingerprint {
  readonly index: number;
  readonly section: PromptSegmentSection;
  readonly label: string;
  readonly bytes: number;
  readonly hash: string;
}

export interface PromptRequestSnapshot {
  readonly totalBytes: number;
  readonly payloadHash: string;
  readonly segments: readonly PromptSegmentFingerprint[];
}

export type DivergenceReason = 'modified' | 'inserted' | 'removed' | 'reordered';

export interface PromptFirstDivergence {
  readonly index: number;
  readonly section: PromptSegmentSection;
  readonly reason: DivergenceReason;
  readonly prevLabel: string | null;
  readonly nextLabel: string | null;
  readonly prevBytes: number;
  readonly nextBytes: number;
  readonly prevHash: string | null;
  readonly nextHash: string | null;
}

export interface PromptSegmentChangeStats {
  readonly unchanged: number;
  readonly added: number;
  readonly removed: number;
  readonly modified: number;
  readonly reordered: number;
}

export type PromptCacheStatus = 'identical' | 'prefix_hit' | 'partial_miss' | 'full_miss';

export interface PromptPrefixDiffReport {
  readonly status: PromptCacheStatus;
  readonly prefixHit: boolean;
  readonly prevBytes: number;
  readonly nextBytes: number;
  readonly byteDelta: number;
  readonly sharedPrefixBytes: number;
  readonly sharedPrefixRatio: number;
  readonly prevSegmentCount: number;
  readonly nextSegmentCount: number;
  readonly sharedPrefixSegments: number;
  readonly firstDivergence: PromptFirstDivergence | null;
  readonly changes: PromptSegmentChangeStats;
  readonly prevPayloadHash: string;
  readonly nextPayloadHash: string;
}

export interface PromptPrefixDiffTrackerOptions {
  /**
   * 仅在易失内存中保留上一次请求的序列化字节以计算精确字节级共享前缀；
   * 绝不落盘、绝不暴露在诊断报告中。设为 false 时完全基于分段哈希估算共享前缀字节。
   */
  retainRawBytesInMemory?: boolean;
}

const HASH_PREFIX_LEN = 16;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hashBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, HASH_PREFIX_LEN);
}

function safeJsonStringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    const serialized = JSON.stringify(value);
    return serialized ?? 'undefined';
  } catch {
    return '[unserializable]';
  }
}

export function serializePromptPayloadBytes(payload: unknown): Uint8Array {
  return Buffer.from(safeJsonStringify(payload), 'utf8');
}

export function computeSharedPrefixBytes(prev: Uint8Array, next: Uint8Array): number {
  const limit = Math.min(prev.length, next.length);
  let i = 0;
  while (i < limit && prev[i] === next[i]) {
    i++;
  }
  return i;
}

function sanitizeLabelToken(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // 仅保留结构标识名，截断并清理空白，避免把任意大文本带入标签
  return trimmed.replace(/\s+/g, '_').slice(0, 64);
}

function toolLabel(tool: unknown, index: number): string {
  if (isRecord(tool)) {
    const directName = sanitizeLabelToken(tool.name);
    if (directName) return `tool:${directName}`;
    if (isRecord(tool.function)) {
      const fnName = sanitizeLabelToken(tool.function.name);
      if (fnName) return `tool:${fnName}`;
    }
    const typeName = sanitizeLabelToken(tool.type);
    if (typeName) return `tool[${index}]:${typeName}`;
  }
  return `tool[${index}]`;
}

function messageLabel(message: unknown, index: number): string {
  if (isRecord(message)) {
    const role = sanitizeLabelToken(message.role);
    if (role) return `messages[${index}]:${role}`;
    const type = sanitizeLabelToken(message.type);
    if (type) return `messages[${index}]:${type}`;
  }
  return `messages[${index}]`;
}

function makeSegment(
  index: number,
  section: PromptSegmentSection,
  label: string,
  value: unknown
): PromptSegmentFingerprint {
  const bytes = Buffer.from(safeJsonStringify(value), 'utf8');
  return {
    index,
    section,
    label,
    bytes: bytes.length,
    hash: hashBytes(bytes),
  };
}

/**
 * 将请求载荷拆解为按缓存前缀顺序排列的无明文分段指纹列表：
 * meta (model) -> system (system / instructions) -> tools -> messages (messages / input) -> other
 */
export function extractPromptSegments(payload: unknown): PromptSegmentFingerprint[] {
  const segments: PromptSegmentFingerprint[] = [];
  const push = (section: PromptSegmentSection, label: string, value: unknown) => {
    segments.push(makeSegment(segments.length, section, label, value));
  };

  if (!isRecord(payload)) {
    if (Array.isArray(payload)) {
      for (let i = 0; i < payload.length; i++) {
        push('other', `item[${i}]`, payload[i]);
      }
      return segments;
    }
    if (payload !== undefined) {
      push('other', 'raw', payload);
    }
    return segments;
  }

  const consumed = new Set<string>();

  if ('model' in payload && payload.model !== undefined) {
    consumed.add('model');
    push('meta', 'meta:model', payload.model);
  }

  for (const sysKey of ['system', 'instructions'] as const) {
    if (!(sysKey in payload) || payload[sysKey] === undefined) continue;
    consumed.add(sysKey);
    const sysVal = payload[sysKey];
    if (Array.isArray(sysVal)) {
      for (let i = 0; i < sysVal.length; i++) {
        push('system', `${sysKey}[${i}]`, sysVal[i]);
      }
    } else {
      push('system', `${sysKey}[0]`, sysVal);
    }
  }

  if ('tools' in payload && payload.tools !== undefined) {
    consumed.add('tools');
    const toolsVal = payload.tools;
    if (Array.isArray(toolsVal)) {
      for (let i = 0; i < toolsVal.length; i++) {
        push('tools', toolLabel(toolsVal[i], i), toolsVal[i]);
      }
    } else {
      push('tools', 'tools', toolsVal);
    }
  }

  for (const msgKey of ['messages', 'input'] as const) {
    if (!(msgKey in payload) || payload[msgKey] === undefined) continue;
    consumed.add(msgKey);
    const msgVal = payload[msgKey];
    if (Array.isArray(msgVal)) {
      for (let i = 0; i < msgVal.length; i++) {
        push('messages', messageLabel(msgVal[i], i), msgVal[i]);
      }
    } else {
      push('messages', `${msgKey}[0]`, msgVal);
    }
  }

  const remainingKeys = Object.keys(payload)
    .filter((key) => !consumed.has(key) && payload[key] !== undefined)
    .sort();
  for (const key of remainingKeys) {
    push('other', `other:${key}`, payload[key]);
  }

  return segments;
}

export function snapshotPromptRequest(payload: unknown): PromptRequestSnapshot {
  const bytes = serializePromptPayloadBytes(payload);
  return {
    totalBytes: bytes.length,
    payloadHash: hashBytes(bytes),
    segments: extractPromptSegments(payload),
  };
}

function longestIncreasingSubsequenceLength(values: readonly number[]): number {
  const tails: number[] = [];
  for (const v of values) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (tails[mid]! < v) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    tails[lo] = v;
  }
  return tails.length;
}

function segmentIdentityKey(seg: PromptSegmentFingerprint): string {
  return `${seg.section}:${seg.hash}`;
}

function segmentLabelKey(seg: PromptSegmentFingerprint): string {
  return `${seg.section}:${seg.label}`;
}

function computeSegmentChanges(
  prev: readonly PromptSegmentFingerprint[],
  next: readonly PromptSegmentFingerprint[]
): PromptSegmentChangeStats {
  const nextQueues = new Map<string, number[]>();
  for (let i = 0; i < next.length; i++) {
    const key = segmentIdentityKey(next[i]!);
    const queue = nextQueues.get(key);
    if (queue) {
      queue.push(i);
    } else {
      nextQueues.set(key, [i]);
    }
  }

  const matchedPrev = new Uint8Array(prev.length);
  const matchedNext = new Uint8Array(next.length);
  const matchedNextIndices: number[] = [];

  for (let i = 0; i < prev.length; i++) {
    const queue = nextQueues.get(segmentIdentityKey(prev[i]!));
    if (queue && queue.length > 0) {
      const nextIdx = queue.shift()!;
      matchedPrev[i] = 1;
      matchedNext[nextIdx] = 1;
      matchedNextIndices.push(nextIdx);
    }
  }

  const lisLen = longestIncreasingSubsequenceLength(matchedNextIndices);
  const reordered = matchedNextIndices.length - lisLen;
  const unchanged = lisLen;

  // 将未精确匹配的旧/新段按 (section, label) 配对为 modified，剩余分别为 removed / added
  const unmatchedNextByLabel = new Map<string, number>();
  let totalUnmatchedNext = 0;
  for (let i = 0; i < next.length; i++) {
    if (matchedNext[i]) continue;
    totalUnmatchedNext++;
    const key = segmentLabelKey(next[i]!);
    unmatchedNextByLabel.set(key, (unmatchedNextByLabel.get(key) ?? 0) + 1);
  }

  let modified = 0;
  let removed = 0;
  for (let i = 0; i < prev.length; i++) {
    if (matchedPrev[i]) continue;
    const key = segmentLabelKey(prev[i]!);
    const available = unmatchedNextByLabel.get(key) ?? 0;
    if (available > 0) {
      unmatchedNextByLabel.set(key, available - 1);
      modified++;
    } else {
      removed++;
    }
  }

  const added = totalUnmatchedNext - modified;
  return { unchanged, added, removed, modified, reordered };
}

function classifyFirstDivergence(
  prev: readonly PromptSegmentFingerprint[],
  next: readonly PromptSegmentFingerprint[],
  index: number
): PromptFirstDivergence {
  const p = prev[index]!;
  const n = next[index];
  if (!n) {
    return {
      index,
      section: p.section,
      reason: 'removed',
      prevLabel: p.label,
      nextLabel: null,
      prevBytes: p.bytes,
      nextBytes: 0,
      prevHash: p.hash,
      nextHash: null,
    };
  }

  const pKey = segmentIdentityKey(p);
  const nKey = segmentIdentityKey(n);

  let prevAppearsLaterInNext = false;
  for (let j = index + 1; j < next.length; j++) {
    if (segmentIdentityKey(next[j]!) === pKey) {
      prevAppearsLaterInNext = true;
      break;
    }
  }

  let nextAppearsLaterInPrev = false;
  for (let k = index + 1; k < prev.length; k++) {
    if (segmentIdentityKey(prev[k]!) === nKey) {
      nextAppearsLaterInPrev = true;
      break;
    }
  }

  let reason: DivergenceReason;
  if (prevAppearsLaterInNext && nextAppearsLaterInPrev) {
    reason = 'reordered';
  } else if (prevAppearsLaterInNext) {
    reason = 'inserted';
  } else if (nextAppearsLaterInPrev) {
    reason = 'removed';
  } else {
    reason = 'modified';
  }

  return {
    index,
    section: p.section,
    reason,
    prevLabel: p.label,
    nextLabel: n.label,
    prevBytes: p.bytes,
    nextBytes: n.bytes,
    prevHash: p.hash,
    nextHash: n.hash,
  };
}

export function diffPromptSnapshots(
  prev: PromptRequestSnapshot,
  next: PromptRequestSnapshot,
  exactSharedPrefixBytes?: number
): PromptPrefixDiffReport {
  const prevSegs = prev.segments;
  const nextSegs = next.segments;

  let sharedPrefixSegments = 0;
  let sharedSegmentBytes = 0;
  const minSegs = Math.min(prevSegs.length, nextSegs.length);
  while (
    sharedPrefixSegments < minSegs &&
    prevSegs[sharedPrefixSegments]!.section === nextSegs[sharedPrefixSegments]!.section &&
    prevSegs[sharedPrefixSegments]!.hash === nextSegs[sharedPrefixSegments]!.hash
  ) {
    sharedSegmentBytes += prevSegs[sharedPrefixSegments]!.bytes;
    sharedPrefixSegments++;
  }

  const identical =
    prev.payloadHash === next.payloadHash &&
    prev.totalBytes === next.totalBytes &&
    sharedPrefixSegments === prevSegs.length &&
    sharedPrefixSegments === nextSegs.length;

  const prefixHit = identical || sharedPrefixSegments === prevSegs.length;
  const status: PromptCacheStatus = identical
    ? 'identical'
    : prefixHit
      ? 'prefix_hit'
      : sharedPrefixSegments === 0
        ? 'full_miss'
        : 'partial_miss';

  const sharedPrefixBytes =
    exactSharedPrefixBytes !== undefined
      ? exactSharedPrefixBytes
      : identical
        ? prev.totalBytes
        : Math.min(prev.totalBytes, next.totalBytes, sharedSegmentBytes);

  const sharedPrefixRatio =
    prev.totalBytes === 0
      ? next.totalBytes === 0
        ? 1
        : 0
      : Math.min(1, sharedPrefixBytes / prev.totalBytes);

  const firstDivergence = prefixHit
    ? null
    : classifyFirstDivergence(prevSegs, nextSegs, sharedPrefixSegments);

  const changes = computeSegmentChanges(prevSegs, nextSegs);

  return {
    status,
    prefixHit,
    prevBytes: prev.totalBytes,
    nextBytes: next.totalBytes,
    byteDelta: next.totalBytes - prev.totalBytes,
    sharedPrefixBytes,
    sharedPrefixRatio,
    prevSegmentCount: prevSegs.length,
    nextSegmentCount: nextSegs.length,
    sharedPrefixSegments,
    firstDivergence,
    changes,
    prevPayloadHash: prev.payloadHash,
    nextPayloadHash: next.payloadHash,
  };
}

export function diffPromptRequests(
  prevPayload: unknown,
  nextPayload: unknown
): PromptPrefixDiffReport {
  const prevBytes = serializePromptPayloadBytes(prevPayload);
  const nextBytes = serializePromptPayloadBytes(nextPayload);
  const prevSnap: PromptRequestSnapshot = {
    totalBytes: prevBytes.length,
    payloadHash: hashBytes(prevBytes),
    segments: extractPromptSegments(prevPayload),
  };
  const nextSnap: PromptRequestSnapshot = {
    totalBytes: nextBytes.length,
    payloadHash: hashBytes(nextBytes),
    segments: extractPromptSegments(nextPayload),
  };
  return diffPromptSnapshots(prevSnap, nextSnap, computeSharedPrefixBytes(prevBytes, nextBytes));
}

export function formatPromptPrefixDiffSummary(report: PromptPrefixDiffReport): string {
  const pct = (report.sharedPrefixRatio * 100).toFixed(1);
  const { added, removed, modified, reordered } = report.changes;
  const div = report.firstDivergence
    ? ` div=${report.firstDivergence.section}#${report.firstDivergence.index}(${report.firstDivergence.reason}:${report.firstDivergence.prevLabel ?? '-'}->${report.firstDivergence.nextLabel ?? '-'})`
    : '';
  return `[prompt-prefix-diff] status=${report.status} bytes=${report.prevBytes}->${report.nextBytes} shared=${report.sharedPrefixBytes}B(${pct}%) segs=${report.sharedPrefixSegments}/${report.prevSegmentCount}->${report.nextSegmentCount} +${added}/-${removed}/~${modified}/⇄${reordered}${div}`;
}

export class PromptPrefixDiffTracker {
  private readonly retainRawBytesInMemory: boolean;
  private lastSnapshot: PromptRequestSnapshot | null = null;
  private lastBytes: Uint8Array | null = null;

  constructor(options: PromptPrefixDiffTrackerOptions = {}) {
    this.retainRawBytesInMemory = options.retainRawBytesInMemory ?? true;
  }

  observe(payload: unknown): PromptPrefixDiffReport | null {
    const bytes = serializePromptPayloadBytes(payload);
    const snapshot: PromptRequestSnapshot = {
      totalBytes: bytes.length,
      payloadHash: hashBytes(bytes),
      segments: extractPromptSegments(payload),
    };

    const prevSnap = this.lastSnapshot;
    const prevBytes = this.lastBytes;

    this.lastSnapshot = snapshot;
    this.lastBytes = this.retainRawBytesInMemory ? bytes : null;

    if (!prevSnap) return null;

    const exactShared = prevBytes ? computeSharedPrefixBytes(prevBytes, bytes) : undefined;
    return diffPromptSnapshots(prevSnap, snapshot, exactShared);
  }

  getLastSnapshot(): PromptRequestSnapshot | null {
    return this.lastSnapshot;
  }

  reset(): void {
    this.lastSnapshot = null;
    this.lastBytes = null;
  }
}
