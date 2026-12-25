import type {
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeCompactEvent,
} from '@earendil-works/pi-coding-agent';
import { AGY_API_ID, AGY_PROVIDER_ID } from '@shared/agy/constants';
import { CURSOR_SDK_API_ID } from '@shared/cursorSdk/constants';
import {
  appendArchivePointer,
  archivePreCompactionTranscript,
  getPreparedContinuity,
} from '../compactContinuity';
import { directModelFor } from '../virtualModels';
import {
  DEFAULT_CONTEXT_WINDOW,
  type EvictedItem,
  RESERVE_TOKENS,
  selectKeptBoundary,
} from './budget';
import { recordCompactCancel, resetCompactCancel } from './cancel';
import { BUDGETS, type CompactMode, chunkMessages, type MessageChunk } from './chunk';
import { extractCompactFacts } from './extract';
import {
  estimateTextTokens,
  normalizeMessages,
  pruneMessages,
  serializeMessages,
} from './serialize';
import {
  assembleFallback,
  assemblePrompt,
  chunkSummaryPrompt,
  compactSummaryPrompt,
  patchCompactSummary,
  textFromComplete,
} from './summarize';
import type {
  AgentMessage,
  CompactBranchEntry,
  CompactFacts,
  EnsoCompactOptions,
  FileOpsLike,
} from './types';
import { keepRecentTail } from './window';

const BASE_TIMEOUT_MS = 60_000;
const PER_CALL_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 180_000;
const CHUNK_CONCURRENCY = 3;
/** 摘要 prompt 模板 + facts + 输出预留；从摘要模型窗口里扣掉。 */
const SUMMARY_INPUT_RESERVE = 2_500;
const MAX_TOKENS = { fast: 2048, auto: 4096, balanced: 4096, thorough: 6144 } as const;

type Complete = (prompt: string, maxTokens: number) => Promise<string>;

function positiveWindow(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** 用摘要模型窗口收紧 mode 预算，避免会话模型很大、摘要模型很小仍走单趟。 */
function clampToModelWindow(modeBudget: number, contextWindow: number | undefined): number {
  if (!contextWindow) return modeBudget;
  const usable = Math.max(512, contextWindow - SUMMARY_INPUT_RESERVE);
  return Math.min(modeBudget, usable);
}

function asEntries(value: unknown): CompactBranchEntry[] {
  return Array.isArray(value) ? (value as CompactBranchEntry[]) : [];
}

/** 优先用 pi 算好的待压缩消息（空则无事可做）；旧版无此字段时才用 branch 去掉受保护尾巴。 */
function messagesToSummarize(
  prepared: unknown,
  branch: CompactBranchEntry[],
  mode: CompactMode
): AgentMessage[] {
  if (Array.isArray(prepared)) return normalizeMessages(prepared);
  const tail = keepRecentTail(branch, mode);
  const head = branch.slice(0, Math.max(0, branch.length - tail.length));
  return normalizeMessages(head.length ? head : branch);
}

async function mapConcurrent<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function chunkNote(chunk: MessageChunk, total: number): string {
  const facts = extractCompactFacts(chunk.messages);
  return `### CHUNK ${chunk.index + 1}/${total}: (model summary unavailable)
**Modified**: ${facts.modifiedFiles.join(', ') || 'None'}
**Read**: ${facts.readFiles.join(', ') || 'None'}
**Errors**: ${facts.errors.join(' | ') || 'None'}`;
}

async function summarizeHierarchical(
  chunks: MessageChunk[],
  facts: CompactFacts,
  previousSummary: string | undefined,
  complete: Complete,
  maxTokens: number
): Promise<string> {
  const parts = await mapConcurrent(chunks, CHUNK_CONCURRENCY, async (chunk) => {
    try {
      const text = await complete(
        chunkSummaryPrompt(facts, serializeMessages(chunk.messages), chunk.index, chunks.length),
        Math.min(maxTokens, 1024)
      );
      return text || chunkNote(chunk, chunks.length);
    } catch {
      return chunkNote(chunk, chunks.length);
    }
  });
  try {
    const merged = await complete(assemblePrompt(facts, parts, previousSummary), maxTokens);
    return merged || assembleFallback(facts, parts, previousSummary);
  } catch {
    return assembleFallback(facts, parts, previousSummary);
  }
}

/** 处理器只用到这几项；后台压缩用启动时取好的同名对象调用 */
export type CompactHandlerContext = Pick<
  ExtensionContext,
  'model' | 'modelRegistry' | 'sessionManager'
>;

/** 会话可见的副作用：取消原因与卡顿检查点。后台预备摘要时换成空操作 */
export interface CompactCancelEffects {
  record: typeof recordCompactCancel;
  reset: typeof resetCompactCancel;
}

const SESSION_EFFECTS: CompactCancelEffects = {
  record: recordCompactCancel,
  reset: resetCompactCancel,
};

export function createEnsoCompactHandler(
  options: EnsoCompactOptions = {},
  effects: CompactCancelEffects = SESSION_EFFECTS
) {
  return async (event: SessionBeforeCompactEvent, ctx: CompactHandlerContext) => {
    const branch = asEntries(event.branchEntries ?? ctx.sessionManager.getBranch());
    if (branch.length < 3) return;

    const ref = options.summaryModel;
    // 虚拟模型不能直接 complete：未配置摘要模型时用其快模型
    const model = ref
      ? ctx.modelRegistry.find(ref.provider, ref.id)
      : ctx.model && directModelFor(ctx.model);
    if (!model) return;

    const preparation = event.preparation as typeof event.preparation & {
      previousSummary?: string;
      fileOps?: FileOpsLike;
    };
    const tokensBefore = preparation.tokensBefore;
    const firstKeptEntryId = preparation.firstKeptEntryId;
    if (!firstKeptEntryId || !(tokensBefore > 0)) return;

    const mode: CompactMode = options.mode ?? 'auto';
    const budget = BUDGETS[mode];
    const summaryWindow = positiveWindow((model as { contextWindow?: unknown }).contextWindow);
    const singlePassMaxTokens = clampToModelWindow(budget.singlePassMaxTokens, summaryWindow);
    const maxChunkTokens = clampToModelWindow(budget.maxChunkTokens, summaryWindow);
    const previousSummary = preparation.previousSummary;
    let keptId = firstKeptEntryId;
    let evicted: EvictedItem[] = [];
    const origin = branch.findIndex((entry) => entry.id === firstKeptEntryId);
    // 切点对不上 branch id 时不改（旧测试/无 id 会话），避免误 cancel
    if (origin >= 0) {
      const contextWindow = positiveWindow(ctx.model?.contextWindow);
      const cut = selectKeptBoundary({
        branch,
        preparation: { firstKeptEntryId, previousSummary, tokensBefore },
        contextWindow,
        // 手动压缩是用户明确要求，不做节省判定
        savingBaseline: event.reason === 'manual' ? undefined : tokensBefore,
      });
      if ('fail' in cut) {
        effects.record(
          ctx.sessionManager,
          {
            reason: cut.fail,
            budget: cut.budget,
            estimatedAfter: cut.estimatedAfter,
            tokensBefore,
            ...(contextWindow ? { contextWindow } : {}),
          },
          {
            trigger: event.reason,
            branch,
            threshold:
              (contextWindow ?? DEFAULT_CONTEXT_WINDOW) -
              (preparation.settings?.reserveTokens ?? RESERVE_TOKENS),
          }
        );
        return { cancel: true };
      }
      keptId = cut.firstKeptEntryId;
      evicted = cut.evicted;
    }
    effects.reset(ctx.sessionManager);
    const keptIndex = branch.findIndex((entry) => entry.id === keptId);
    const extra = origin >= 0 && keptIndex > origin ? branch.slice(origin, keptIndex) : [];
    let prepared: { facts: CompactFacts; transcript: string; chunks: MessageChunk[] };
    try {
      const pruned = pruneMessages([
        ...messagesToSummarize(preparation.messagesToSummarize, branch, mode),
        ...normalizeMessages(extra),
      ]);
      if (pruned.length === 0) return;
      const transcript = serializeMessages(pruned);
      prepared = {
        facts: extractCompactFacts(pruned, preparation.fileOps),
        transcript,
        // 始终切块，单趟失败时可直接降级分层，不必再算一次
        chunks: chunkMessages(pruned, maxChunkTokens),
      };
    } catch {
      // 准备阶段是本地确定性操作；失败时无 facts，无法构造兜底，只能让位原生
      return;
    }
    const { facts, transcript, chunks } = prepared;
    // 若外层 compactContinuityExtension 已提前归档则直接复用 URI；独立调用时按 options.artifactStore 归档
    const prePrepared = getPreparedContinuity(event.preparation as object);
    const resolvedStore =
      typeof options.artifactStore === 'function' ? options.artifactStore() : options.artifactStore;
    const rawPreCompact = prePrepared
      ? undefined
      : [
          ...messagesToSummarize(preparation.messagesToSummarize, branch, mode),
          ...normalizeMessages(extra),
        ];
    const archiveUri =
      prePrepared?.archiveUri ??
      (rawPreCompact && resolvedStore
        ? archivePreCompactionTranscript(rawPreCompact, resolvedStore).uri
        : undefined);
    const sourceText = prePrepared?.sourceText ?? transcript;
    const finish = (drafted: string) => ({
      compaction: {
        summary: appendArchivePointer(
          patchCompactSummary(drafted, facts, evicted, { sourceText }),
          archiveUri
        ),
        firstKeptEntryId: keptId,
        tokensBefore,
      },
    });
    // agy 不接摘要请求；cursor-sdk 会话自己管上下文，未显式指定外部摘要模型时直接本地确定性兜底
    if (
      model.provider === AGY_PROVIDER_ID ||
      model.api === AGY_API_ID ||
      (!ref && model.api === CURSOR_SDK_API_ID)
    ) {
      return finish(assembleFallback(facts, [], previousSummary));
    }
    const preferSingle = estimateTextTokens(transcript) < singlePassMaxTokens;
    const calls = preferSingle ? 1 : chunks.length + 1;

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      event.reason === 'manual'
        ? MAX_TIMEOUT_MS
        : Math.min(MAX_TIMEOUT_MS, BASE_TIMEOUT_MS + PER_CALL_TIMEOUT_MS * (calls - 1))
    );
    const signal = AbortSignal.any([event.signal, controller.signal]);
    const complete: Complete = async (prompt, maxTokens) =>
      textFromComplete(
        await ctx.modelRegistry.complete(
          model,
          {
            messages: [
              { role: 'user', content: [{ type: 'text', text: prompt }], timestamp: Date.now() },
            ],
          },
          { signal, maxTokens }
        )
      );
    const maxTokens = MAX_TOKENS[mode];
    try {
      let drafted: string;
      if (preferSingle) {
        try {
          drafted =
            (await complete(compactSummaryPrompt(facts, transcript, previousSummary), maxTokens)) ||
            assembleFallback(facts, [], previousSummary);
        } catch {
          // token limit / 模型错误：分层比 Pi 原生单次摘要更可能成功
          if (event.signal.aborted) return;
          drafted = await summarizeHierarchical(
            chunks,
            facts,
            previousSummary,
            complete,
            maxTokens
          );
        }
      } else {
        drafted = await summarizeHierarchical(chunks, facts, previousSummary, complete, maxTokens);
      }
      // 只有用户取消才让位；内部超时仍交确定性兜底，避免原生再撞窗
      if (event.signal.aborted) return;
      return finish(drafted || assembleFallback(facts, [], previousSummary));
    } catch {
      if (event.signal.aborted) return;
      return finish(assembleFallback(facts, [], previousSummary));
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createEnsoCompactFactory(options: EnsoCompactOptions = {}) {
  return (pi: ExtensionAPI) => {
    pi.on('session_before_compact', createEnsoCompactHandler(options));
  };
}

export const createEnsoCompactFallback = createEnsoCompactHandler;

export const ensoCompactInlineExtension = {
  name: 'enso-compact',
  hidden: true,
  factory: createEnsoCompactFactory(),
};
