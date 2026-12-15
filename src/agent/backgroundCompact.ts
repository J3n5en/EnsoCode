import { getCurrentSystemMessage } from '@earendil-works/pi-ai';
import {
  buildSessionContext,
  type CompactionPreparation,
  type CompactionResult,
  compact,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  estimateTokens,
  getLatestCompactionEntry,
  type InlineExtension,
  prepareCompaction,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
  type SessionEntry,
  SettingsManager,
  type TurnEndEvent,
} from '@earendil-works/pi-coding-agent';
import type { BackgroundCompaction } from '@shared/backgroundCompaction';
import { isAgyModel } from './agy/provider';
import { isCursorSdkModel } from './cursorSdk/provider';
import { resetCompactCancel } from './ensoCompact/cancel';
import { type CompactHandlerContext, createEnsoCompactHandler } from './ensoCompact/extension';
import { textFromComplete } from './ensoCompact/summarize';
import type { EnsoCompactOptions } from './ensoCompact/types';
import { isCleared } from './microcompact';
import { directModelFor } from './virtualModels';

const TAG = '[bg-compact]';
/** 后台摘要的硬超时：到点中止，本 epoch 记为失败 */
const SUMMARY_TIMEOUT_MS = 180_000;
/** 换入后上下文不得超过 pi 自动压缩阈值的这一比例，否则交同步压缩重新切 */
const SWAP_BUDGET_RATIO = 0.8;
const PROBE_ID = '__background-compaction-probe__';

type Model = NonNullable<ExtensionContext['model']>;

/** 后台摘要拿到的上下文：启动时取好，异步回调里不再碰可能失效的 ctx */
export interface SummaryContext extends CompactHandlerContext {
  model: Model;
  thinkingLevel: ReturnType<ExtensionAPI['getThinkingLevel']>;
}

/** 触发这次准备的那条回复及其会话条目 */
export interface TurnReply {
  message: TurnEndEvent['message'];
  entryId: string;
}

export interface SummaryJob {
  preparation: CompactionPreparation;
  branchEntries: SessionEntry[];
  signal: AbortSignal;
  turn?: TurnReply;
}

export interface BackgroundSummarizer {
  /** 不得产生会话可见副作用；给不出摘要时返回 undefined */
  summarize(job: SummaryJob, ctx: SummaryContext): Promise<CompactionResult | undefined>;
  /** 预备摘要被换入时，补上内层成功路径本会产生的会话可见副作用 */
  adopted?(ctx: ExtensionContext): void;
}

interface Snapshot {
  /** 准备时的分支末条；换入时它之前的前缀必须原样还在 */
  leafId: string;
  modelKey: string;
  /** 最新压缩条目 + 模型：同一 epoch 失败过就不再重试 */
  epoch: string;
  preparation: CompactionPreparation;
}

type Slot =
  | { kind: 'idle'; failedEpoch?: string }
  | {
      kind: 'running';
      snapshot: Snapshot;
      controller: AbortController;
      done: Promise<CompactionResult | undefined>;
    }
  | { kind: 'ready'; snapshot: Snapshot; result: CompactionResult };

type CompactHandler = (
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext
) => Promise<SessionBeforeCompactResult | undefined> | SessionBeforeCompactResult | undefined;

type NamedExtension = Exclude<InlineExtension, ExtensionFactory>;

export interface BackgroundCompactionOptions {
  /** 每次现读：设置变更对已打开会话下一轮生效 */
  config: () => BackgroundCompaction;
  summarizer: BackgroundSummarizer;
  /** 后台摘要硬超时。默认 180 秒，只给测试注入。 */
  timeoutMs?: number;
}

function modelKeyOf(model: Model): string {
  return `${model.provider}/${model.id}`;
}

function isBridged(model: ExtensionContext['model']): boolean {
  return model !== undefined && (isAgyModel(model) || isCursorSdkModel(model));
}

function epochOf(branch: SessionEntry[], modelKey: string): string {
  return `${getLatestCompactionEntry(branch)?.id ?? 'root'}|${modelKey}`;
}

/** 切点之前的前缀在准备之后被改过：换入会丢掉或摘错这段 */
function staleReason(
  snapshot: Snapshot,
  firstKeptEntryId: string,
  branch: SessionEntry[],
  modelKey: string
): string | undefined {
  if (modelKey !== snapshot.modelKey) return 'model changed';
  const leafIndex = branch.findIndex((entry) => entry.id === snapshot.leafId);
  if (leafIndex < 0) return 'prepared leaf left the branch';
  const keptIndex = branch.findIndex((entry) => entry.id === firstKeptEntryId);
  if (keptIndex < 0 || keptIndex > leafIndex) return 'cut point not on the prepared prefix';
  const prefixIds = new Set(branch.slice(0, keptIndex).map((entry) => entry.id));
  for (const entry of branch.slice(leafIndex + 1)) {
    if (
      entry.type === 'compaction' ||
      entry.type === 'branch_summary' ||
      entry.type === 'model_change'
    ) {
      return `${entry.type} after the prepared leaf`;
    }
    if (entry.type === 'context_edit' && prefixIds.has(entry.targetId)) {
      // microcompact 只把旧工具结果换成占位：摘要读的是清空前的全文，信息只多不少
      if (isCleared(entry.replacement?.content)) continue;
      return 'summarized prefix was edited';
    }
  }
  return undefined;
}

/**
 * 在分支末尾拼一条探针压缩条目，按 pi 的投影估算换入后的上下文。
 * 和 pi 落压缩条目时一样带上当前系统消息：压缩后的请求照样带着提示词与工具声明。
 */
function swappedTokens(branch: SessionEntry[], result: CompactionResult): number {
  const leafId = branch.at(-1)?.id ?? null;
  const systemMessage = getCurrentSystemMessage(buildSessionContext(branch, leafId).messages);
  const probe = {
    type: 'compaction',
    id: PROBE_ID,
    parentId: leafId,
    timestamp: new Date().toISOString(),
    summary: result.summary,
    firstKeptEntryId: result.firstKeptEntryId,
    tokensBefore: 0,
    ...(systemMessage ? { systemMessage } : {}),
  } satisfies SessionEntry;
  return buildSessionContext([...branch, probe], PROBE_ID).messages.reduce(
    (sum, message) => sum + estimateTokens(message),
    0
  );
}

function untilAborted<T>(promise: Promise<T | undefined>, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    void promise
      .then(resolve, () => resolve(undefined))
      .finally(() => {
        signal.removeEventListener('abort', onAbort);
      });
  });
}

/**
 * 后台压缩：上下文用到 pi 压缩阈值的 ratio 时，在后台按当前策略的摘要逻辑预备摘要并记下切点，
 * 当前轮不等它。pi 真正压缩时，校验通过就直接交出预备摘要：pi 只替换切点之前的前缀，
 * 切点之后的条目（含准备之后新增的）原样保留。任何不安全的情况都丢弃预备结果，交内层同步压缩。
 *
 * 状态在包裹后的 factory 闭包里：每个扩展实例（会话、reload）各一份。
 */
export function withBackgroundCompaction(
  extension: NamedExtension,
  { config, summarizer, timeoutMs = SUMMARY_TIMEOUT_MS }: BackgroundCompactionOptions
): NamedExtension {
  const wrapped: ExtensionFactory = (pi: ExtensionAPI) => {
    let slot: Slot = { kind: 'idle' };

    /** 取走预备结果；空闲时原样保留 failedEpoch */
    const take = (): Slot => {
      const taken = slot;
      if (taken.kind !== 'idle') slot = { kind: 'idle' };
      return taken;
    };
    /** 前缀或模型变了：中止在途、清掉失败记录 */
    const discard = (why: string) => {
      const taken = take();
      slot = { kind: 'idle' };
      if (taken.kind === 'running') taken.controller.abort();
      if (taken.kind !== 'idle') console.info(`${TAG} discarded: ${why}`);
    };

    const start = (ctx: ExtensionContext, event: Partial<TurnEndEvent>) => {
      const { enabled, ratio } = config();
      if (!enabled) {
        // 关掉后不留在途请求和备好的摘要
        if (slot.kind !== 'idle') discard('disabled');
        return;
      }
      if (slot.kind !== 'idle') return;
      const model = ctx.model;
      if (!model || isBridged(model)) return;
      const usage = ctx.getContextUsage();
      if (!usage || usage.tokens === null || !(usage.contextWindow > 0)) return;
      const settings = SettingsManager.inMemory(pi.getSettings()).getCompactionSettings(model);
      if (!settings.enabled) return;
      const threshold = usage.contextWindow - settings.reserveTokens;
      if (threshold <= 0 || usage.tokens < ratio * threshold || usage.tokens >= threshold) {
        return;
      }
      const branch = ctx.sessionManager.getBranch();
      const leafId = branch.at(-1)?.id;
      const modelKey = modelKeyOf(model);
      const epoch = epochOf(branch, modelKey);
      if (!leafId || epoch === slot.failedEpoch) return;
      const preparation = prepareCompaction(branch, settings);
      if (!preparation) return;
      const snapshot: Snapshot = { leafId, modelKey, epoch, preparation };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const summaryContext: SummaryContext = {
        model,
        modelRegistry: ctx.modelRegistry,
        sessionManager: ctx.sessionManager,
        thinkingLevel: pi.getThinkingLevel(),
      };
      const turn =
        event.message && event.messageEntryId
          ? { message: event.message, entryId: event.messageEntryId }
          : undefined;
      const job: SummaryJob = {
        preparation,
        branchEntries: branch,
        signal: controller.signal,
        turn,
      };
      const summary = Promise.resolve()
        .then(() => summarizer.summarize(job, summaryContext))
        .then(
          (result) => (controller.signal.aborted ? undefined : result),
          (error: unknown) => {
            if (!controller.signal.aborted) console.warn(`${TAG} summary failed:`, error);
            return undefined;
          }
        );
      // 摘要器可以不理会 signal。超时或关闭时 done 仍要落地，否则槽位停在 running。
      const done = untilAborted(summary, controller.signal).finally(() => clearTimeout(timer));
      const running: Slot = { kind: 'running', snapshot, controller, done };
      slot = running;
      console.info(`${TAG} preparing at ${usage.tokens}/${threshold} tokens`);
      void done.then((result) => {
        if (slot !== running) return;
        slot = result ? { kind: 'ready', snapshot, result } : { kind: 'idle', failedEpoch: epoch };
        if (!result) console.info(`${TAG} no summary for this epoch; will compact synchronously`);
      });
    };

    const swapIn = (inner: CompactHandler): CompactHandler => {
      return async (event, ctx) => {
        const taken = take();
        if (taken.kind === 'idle') return inner(event, ctx);
        const fallback = (why: string) => {
          if (taken.kind === 'running') taken.controller.abort();
          console.info(`${TAG} fallback to synchronous compaction: ${why}`);
          return inner(event, ctx);
        };
        const model = ctx.model;
        if (!config().enabled) return fallback('disabled');
        if (event.customInstructions) return fallback('custom instructions');
        if (!model || isBridged(model)) return fallback('bridged or no model');
        const branch = event.branchEntries;
        const modelKey = modelKeyOf(model);
        // 在途的先按准备时的切点查一遍，已失效就不必等它
        const preStale = staleReason(
          taken.snapshot,
          taken.snapshot.preparation.firstKeptEntryId,
          branch,
          modelKey
        );
        if (preStale) return fallback(preStale);
        const result =
          taken.kind === 'ready' ? taken.result : await untilAborted(taken.done, event.signal);
        if (!result) return fallback(event.signal.aborted ? 'aborted' : 'no summary');
        const stale = staleReason(taken.snapshot, result.firstKeptEntryId, branch, modelKey);
        if (stale) return fallback(stale);
        const contextWindow = ctx.getContextUsage()?.contextWindow ?? model.contextWindow ?? 0;
        const budget =
          SWAP_BUDGET_RATIO * (contextWindow - event.preparation.settings.reserveTokens);
        if (!(budget > 0)) return fallback('unknown context window');
        const after = swappedTokens(branch, result);
        if (after > budget) return fallback(`swapped context ${after} > budget ${budget}`);
        summarizer.adopted?.(ctx);
        console.info(`${TAG} reused prepared summary (${after} tokens after swap)`);
        return { compaction: { ...result, tokensBefore: event.preparation.tokensBefore } };
      };
    };

    pi.on('turn_end', (event, ctx) => {
      try {
        start(ctx, event);
      } catch (error) {
        console.warn(`${TAG} prepare failed:`, error);
      }
    });
    pi.on('model_select', () => discard('model changed'));
    pi.on('session_tree', () => discard('tree navigation'));
    pi.on('session_shutdown', () => discard('session shutdown'));
    pi.on('session_compact', () => discard('compacted'));

    const on = ((name: string, handler: unknown) =>
      pi.on(
        name as never,
        (name === 'session_before_compact' ? swapIn(handler as CompactHandler) : handler) as never
      )) as ExtensionAPI['on'];
    const proxy = new Proxy(pi, {
      get(target, property) {
        if (property === 'on') return on;
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return extension.factory(proxy);
  };
  return { ...extension, factory: wrapped };
}

/** standard：pi 原生摘要；虚拟模型按 ensoCompact 的口径换直连快模型 */
export const piCompactSummarizer: BackgroundSummarizer = {
  summarize: async ({ preparation, signal }, ctx) => {
    const result = await compact(
      preparation,
      directModelFor(ctx.model),
      undefined,
      undefined,
      undefined,
      signal,
      ctx.thinkingLevel,
      (model, context, options) => ctx.modelRegistry.streamSimple(model, context, options)
    );
    // pi 自己的 compact() 产物。记成 fromHook 会显示成已验证，并让下一次压缩丢掉文件清单。
    return { ...result, fromHook: false };
  },
};

const QUIET_EFFECTS = { record: () => undefined, reset: () => undefined };

/** Enso 处理器经 modelRegistry.complete 调摘要模型；报错、中止或没给出文字时记一次 miss */
function watchCompletions(registry: SummaryContext['modelRegistry'], onMiss: () => void) {
  return new Proxy(registry, {
    get(target, property) {
      if (property === 'complete') {
        return async (...args: Parameters<typeof target.complete>) => {
          const response = await target.complete(...args).catch((error: unknown) => {
            onMiss();
            throw error;
          });
          if (
            response.stopReason === 'error' ||
            response.stopReason === 'aborted' ||
            !textFromComplete(response)
          ) {
            onMiss();
          }
          return response;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * smart：复用 Enso 压缩处理器，后台调用不留任何会话可见副作用。
 * 摘要模型有一次没答上，处理器交的就是确定性兜底或缺块的分层摘要：后台不收，留给到点的同步压缩。
 */
export function ensoCompactSummarizer(options: EnsoCompactOptions): BackgroundSummarizer {
  const handler = createEnsoCompactHandler(options, QUIET_EFFECTS);
  return {
    async summarize({ preparation, branchEntries, signal }, ctx) {
      let missed = false;
      const result = await handler(
        {
          type: 'session_before_compact',
          preparation,
          branchEntries,
          reason: 'threshold',
          willRetry: false,
          signal,
        },
        {
          ...ctx,
          modelRegistry: watchCompletions(ctx.modelRegistry, () => {
            missed = true;
          }),
        }
      );
      return !missed && result && 'compaction' in result ? result.compaction : undefined;
    },
    adopted: (ctx) => resetCompactCancel(ctx.sessionManager),
  };
}
