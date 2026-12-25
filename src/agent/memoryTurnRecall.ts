import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import { extractSnapshotDocKeys, normalizeMemoryRelPath } from '@shared/memory/v2';
import {
  type ReplayMessage,
  TURN_CONTEXT_MEMORY_RECALL_KEY,
  type TurnContextReplayChannel,
} from './turnContextReplay';

export const DEFAULT_MEMORY_TURN_RECALL_LIMIT = 5;
export const DEFAULT_MEMORY_TURN_RECALL_MIN_SCORE = 1.0;
export const DEFAULT_MEMORY_TURN_RECALL_TIMEOUT_MS = 1_500;
export const DEFAULT_MEMORY_TURN_RECALL_MIN_QUERY_CHARS = 3;
const MAX_QUERY_CHARS = 400;

const TRIVIAL_PROMPTS = new Set([
  'ok',
  'okay',
  'yes',
  'no',
  'yep',
  'nope',
  'thanks',
  'thank you',
  'thx',
  'continue',
  'go on',
  'lgtm',
  'hi',
  'hello',
  '好的',
  '好',
  '嗯',
  '谢谢',
  '继续',
  '可以',
  '没问题',
  '收到',
]);

export interface MemoryTurnRecallHit {
  id?: string;
  spaceId?: string;
  path: string;
  title: string;
  score?: number;
  /** 即使检索层返回正文或摘要，B4 绝不注入正文，只保留标题与相对路径 */
  body?: string;
  abstract?: string;
}

export interface MemoryTurnRecallPointer {
  spaceId?: string;
  path: string;
  title: string;
}

export type MemoryTurnRecallSearchFn = (
  query: string,
  options: { limit: number; signal?: AbortSignal }
) => Promise<readonly MemoryTurnRecallHit[]>;

/** 清洗人类输入查询；寒暄、确认词或过短文本直接跳过检索 */
export function normalizeRecallQuery(prompt: string): string | null {
  const cleaned = prompt.replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  if (TRIVIAL_PROMPTS.has(cleaned.toLowerCase())) return null;
  const meaningful = cleaned.replace(/[\p{P}\p{S}\s]+/gu, '');
  if (Array.from(meaningful).length < DEFAULT_MEMORY_TURN_RECALL_MIN_QUERY_CHARS) return null;
  return cleaned.length <= MAX_QUERY_CHARS ? cleaned : cleaned.slice(0, MAX_QUERY_CHARS);
}

function pointerKey(spaceId: string | undefined, relPath: string): string {
  return spaceId ? `${spaceId}/${relPath}` : relPath;
}

/**
 * 过滤低分命中并做三重去重：
 * 1. 已在初始 Frozen Snapshot 索引中的路径；
 * 2. 当前存活历史中已注入过的路径；
 * 3. 本轮命中重复项。
 * 输出严格只含 `spaceId`、`path`、`title`（绝不含 body / abstract）。
 */
export function selectRecallPointers(
  hits: readonly MemoryTurnRecallHit[],
  options: {
    alreadyInSnapshot?: ReadonlySet<string>;
    previouslyInjected?: ReadonlySet<string>;
    minScore?: number;
    limit?: number;
  } = {}
): MemoryTurnRecallPointer[] {
  const minScore = options.minScore ?? DEFAULT_MEMORY_TURN_RECALL_MIN_SCORE;
  const limit = Math.max(1, options.limit ?? DEFAULT_MEMORY_TURN_RECALL_LIMIT);
  const snapshotKeys = options.alreadyInSnapshot ?? new Set<string>();
  const prevKeys = options.previouslyInjected ?? new Set<string>();
  const seen = new Set<string>();
  const selected: MemoryTurnRecallPointer[] = [];

  for (const hit of hits) {
    if (selected.length >= limit) break;
    if (typeof hit.score === 'number' && (!Number.isFinite(hit.score) || hit.score < minScore)) {
      continue;
    }
    const rawPath = typeof hit.path === 'string' ? hit.path.trim() : '';
    if (!rawPath) continue;
    const relPath = normalizeMemoryRelPath(rawPath) ?? rawPath;
    const spaceId =
      typeof hit.spaceId === 'string' && hit.spaceId.trim() ? hit.spaceId.trim() : undefined;
    const key = pointerKey(spaceId, relPath);
    if (
      snapshotKeys.has(key) ||
      snapshotKeys.has(relPath) ||
      prevKeys.has(key) ||
      prevKeys.has(relPath) ||
      seen.has(key)
    ) {
      continue;
    }
    const title =
      (typeof hit.title === 'string' ? hit.title.replace(/\s+/g, ' ').trim() : '') || relPath;
    seen.add(key);
    selected.push({ ...(spaceId ? { spaceId } : {}), path: relPath, title });
  }
  return selected;
}

/** 仅输出标题与相对路径指针块（绝不注入正文），空数组返回空串 */
export function formatMemoryTurnRecallBlock(pointers: readonly MemoryTurnRecallPointer[]): string {
  if (pointers.length === 0) return '';
  const lines = [
    '<memory_turn_recall>',
    'Relevant long-term memory topics not in the initial snapshot (titles & paths only — call `memory_read(path, space)` to inspect):',
    ...pointers.map((p) =>
      p.spaceId ? `- \`${p.path}\` (${p.spaceId}): ${p.title}` : `- \`${p.path}\`: ${p.title}`
    ),
    '</memory_turn_recall>',
  ];
  return lines.join('\n');
}

function abortRejection(signal: AbortSignal): { promise: Promise<never>; cleanup: () => void } {
  let onAbort: (() => void) | undefined;
  const promise = new Promise<never>((_, reject) => {
    const rejectAbort = () => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error(String(reason ?? 'Aborted')));
    };
    if (signal.aborted) {
      rejectAbort();
      return;
    }
    onAbort = rejectAbort;
    signal.addEventListener('abort', rejectAbort, { once: true });
  });
  return {
    promise,
    cleanup: () => {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    },
  };
}

export interface MemoryTurnRecallOptions {
  /** 显式开启开关；缺省返回 false（默认关闭） */
  isEnabled?: () => boolean;
  /** 零 LLM 本地 BM25F 检索回调 */
  search: MemoryTurnRecallSearchFn;
  /** 用户侧缓存安全重放通道 */
  replay: TurnContextReplayChannel;
  /** 当前冻结快照文本，用于排除已出现在索引中的路径 */
  getSnapshotText?: () => string;
  /** 当前存活上下文消息列表，用于按压缩后存活轮次计算已注入路径 */
  getMessages?: () => readonly ReplayMessage[];
  limit?: number;
  minScore?: number;
  timeoutMs?: number;
}

/**
 * 按轮轻量记忆指针召回扩展（Memory B4）：
 * - 默认关闭（opt-in，必须显式启用）；
 * - 与 autoThinking 同口径：仅在真实人类用户消息（before_agent_start, messageType === 'user', inputSource !== 'extension'）触发；
 * - 复用现有零 LLM BM25F 检索回调，低分/无命中静默跳过；
 * - 仅向 turnContextReplay 通道注入匹配文档的标题与相对路径（绝不注入正文），并自动对快照已含与前序存活轮已注入路径去重。
 */
export function createMemoryTurnRecallExtension(options: MemoryTurnRecallOptions): InlineExtension {
  const isEnabled = options.isEnabled ?? (() => false);
  const limit = Math.max(1, options.limit ?? DEFAULT_MEMORY_TURN_RECALL_LIMIT);
  const minScore = options.minScore ?? DEFAULT_MEMORY_TURN_RECALL_MIN_SCORE;
  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_MEMORY_TURN_RECALL_TIMEOUT_MS);

  return {
    name: 'memory-turn-recall',
    hidden: true,
    factory: (pi) => {
      let lastInputSource: string | undefined;
      pi.on('input', (event) => {
        lastInputSource = event.source;
      });
      pi.on('before_agent_start', async (event, ctx) => {
        const inputSource = lastInputSource;
        lastInputSource = undefined;
        if (event.messageType !== 'user') return;
        if (inputSource === 'extension') return;
        if (!isEnabled()) return;

        const query = normalizeRecallQuery(event.prompt);
        if (!query) return;

        const timeout = AbortSignal.timeout(timeoutMs);
        const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
        const abort = abortRejection(signal);
        let hits: readonly MemoryTurnRecallHit[];
        try {
          hits = await Promise.race([
            options.search(query, { limit: Math.max(limit * 2, limit), signal }),
            abort.promise,
          ]);
        } catch {
          return;
        } finally {
          abort.cleanup();
        }
        if (ctx.signal?.aborted || !Array.isArray(hits) || hits.length === 0) return;

        const snapshotText = options.getSnapshotText?.() ?? '';
        const alreadyInSnapshot = extractSnapshotDocKeys(snapshotText);
        const previouslyInjected = options.replay.getActiveRecalledPaths(options.getMessages?.());
        const pointers = selectRecallPointers(hits, {
          alreadyInSnapshot,
          previouslyInjected,
          minScore,
          limit,
        });
        if (pointers.length === 0) return;

        const text = formatMemoryTurnRecallBlock(pointers);
        if (!text) return;

        const recalledPaths = pointers.flatMap((p) =>
          p.spaceId ? [pointerKey(p.spaceId, p.path), p.path] : [p.path]
        );
        options.replay.stageTurnBlock({
          key: TURN_CONTEXT_MEMORY_RECALL_KEY,
          text,
          once: true,
          recalledPaths,
        });
      });
    },
  };
}
