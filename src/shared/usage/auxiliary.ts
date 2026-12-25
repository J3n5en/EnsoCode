import type { AuxiliaryUsagePurpose, UsageRecord } from './types';

/** 落盘在 usage-ledger 目录下的辅助模型用量追加日志（jsonl） */
export const AUXILIARY_USAGE_FILE = 'auxiliary-usage.jsonl';

const VALID_PURPOSES: ReadonlySet<AuxiliaryUsagePurpose> = new Set([
  'title-summary',
  'memory-distill',
  'btw',
  'commit-message',
  'intent-prediction',
  'year-in-review',
  'classifier',
  'probe',
  'text-completion',
  'other',
]);

export interface RawTokenUsage {
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
  reasoning?: unknown;
}

export interface AuxiliaryUsageInput {
  id: string;
  ts?: number;
  model: string;
  provider?: string;
  purpose: AuxiliaryUsagePurpose;
  sessionId?: string;
  project?: string;
  usage?: RawTokenUsage | null;
}

function nonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function normalizeAuxiliaryPurpose(value: unknown): AuxiliaryUsagePurpose {
  if (typeof value === 'string' && VALID_PURPOSES.has(value as AuxiliaryUsagePurpose)) {
    return value as AuxiliaryUsagePurpose;
  }
  return 'other';
}

/** 从请求上下文推断辅助模型调用的用途标签（无显式标签时兜底）。 */
export function inferAuxiliaryPurpose(input: {
  purpose?: AuxiliaryUsagePurpose;
  requestId?: string;
  systemPrompt?: string;
  probe?: boolean;
}): AuxiliaryUsagePurpose {
  if (input.purpose && VALID_PURPOSES.has(input.purpose)) return input.purpose;
  if (input.probe) return 'probe';
  const reqId = (input.requestId ?? '').toLowerCase();
  const sys = (input.systemPrompt ?? '').toLowerCase();
  if (reqId.startsWith('title') || sys.includes('session title') || sys.includes('对话标题')) {
    return 'title-summary';
  }
  if (
    reqId.startsWith('memory') ||
    reqId.startsWith('dream') ||
    reqId.startsWith('distill') ||
    sys.includes('memory') ||
    sys.includes('记忆')
  ) {
    return 'memory-distill';
  }
  if (reqId.startsWith('btw')) return 'btw';
  if (reqId.startsWith('commit') || sys.includes('commit message')) return 'commit-message';
  if (reqId.startsWith('intent') || sys.includes('next user prompt') || sys.includes('意图')) {
    return 'intent-prediction';
  }
  if (reqId.startsWith('year') || sys.includes('year in review') || sys.includes('年度总结')) {
    return 'year-in-review';
  }
  return 'text-completion';
}

/** 将辅助调用的 token usage 规范化为 UsageRecord；全零消耗返回 null。 */
export function extractAuxiliaryUsageRecord(input: AuxiliaryUsageInput): UsageRecord | null {
  if (!input.id || !input.model || !input.usage || typeof input.usage !== 'object') return null;
  const inputTokens = nonNegativeNumber(input.usage.input);
  const outputTokens = nonNegativeNumber(input.usage.output);
  const cacheRead = nonNegativeNumber(input.usage.cacheRead);
  const cacheWrite = nonNegativeNumber(input.usage.cacheWrite);
  const reasoning = nonNegativeNumber(input.usage.reasoning);
  if (inputTokens + outputTokens + cacheRead + cacheWrite === 0) return null;
  return {
    id: input.id,
    ts: typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts : Date.now(),
    model: input.model,
    provider: typeof input.provider === 'string' ? input.provider : '',
    project: typeof input.project === 'string' ? input.project : '',
    sessionId: typeof input.sessionId === 'string' ? input.sessionId : '',
    input: inputTokens,
    output: outputTokens,
    cacheRead,
    cacheWrite,
    reasoning,
    purpose: normalizeAuxiliaryPurpose(input.purpose),
  };
}

export function formatAuxiliaryUsageLine(record: UsageRecord): string {
  return `${JSON.stringify(record)}\n`;
}

export function parseAuxiliaryUsageLine(line: string): UsageRecord | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const row = parsed as Record<string, unknown>;
  if (typeof row.id !== 'string' || !row.id) return null;
  if (typeof row.model !== 'string' || !row.model) return null;
  if (typeof row.ts !== 'number' || !Number.isFinite(row.ts)) return null;
  return extractAuxiliaryUsageRecord({
    id: row.id,
    ts: row.ts,
    model: row.model,
    provider: typeof row.provider === 'string' ? row.provider : '',
    project: typeof row.project === 'string' ? row.project : '',
    sessionId: typeof row.sessionId === 'string' ? row.sessionId : '',
    purpose: normalizeAuxiliaryPurpose(row.purpose),
    usage: {
      input: row.input,
      output: row.output,
      cacheRead: row.cacheRead,
      cacheWrite: row.cacheWrite,
      reasoning: row.reasoning,
    },
  });
}
