import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  type InlineExtension,
} from '@earendil-works/pi-coding-agent';
import {
  type ContinuousMemoryTrigger,
  DEFAULT_CONTINUOUS_MEMORY_TRIGGER,
} from '@shared/continuousMemoryTrigger';
import { redactSecrets } from '@shared/redactSecrets';
import type { SmartCompactMode } from '@shared/smartCompactMode';
import type { SpawnModelConfig } from '@shared/types/agent';
import { createEnsoCompactFallback } from '../ensoCompact/extension';
import type { EnsoCompactOptions } from '../ensoCompact/types';
import { formatSmartCompactSummaryModel, parseSmartCompactSummaryRef } from '../smartCompact';
import { recordContinuousMemoryTrigger, takeContinuousMemoryTrigger } from './triggerRecord';
import {
  resolveWorkerStreamSimple,
  type StreamableModelRegistry,
  type WorkerStreamSimple,
} from './vendor/agents/worker-stream.js';
import { resolveCompactAfterTokens } from './vendor/config.js';
import { registerCompactionTrigger } from './vendor/hooks/compaction-trigger.js';
import { registerConsolidationTrigger } from './vendor/hooks/consolidation-trigger.js';
import { Runtime } from './vendor/runtime.js';
import {
  buildCompactionProjection,
  type Entry,
  OM_REFLECTIONS_RECORDED,
  rawTokensSinceLastCompaction,
  renderSummary,
} from './vendor/session-ledger/index.js';
import { registerRecallTool } from './vendor/tools/recall-observation.js';

export interface ContinuousMemoryOptions {
  model?: SpawnModelConfig;
  mode?: SmartCompactMode;
  /** 与已打开会话共享；有它时压缩读最新摘要模型，不在装载时冻结 */
  compact?: EnsoCompactOptions;
  /** 设置页的触发点；每轮结束时现读，已打开的会话不用重开 */
  trigger?: () => ContinuousMemoryTrigger;
  /** 仅父会话：会中记下一批 reflections 时通知，供长期记忆提前整理 */
  onReflectionsRecorded?: () => void;
}

/** 每个会话在途整理的中止句柄，键是 sessionManager（与 supervisor 手里的是同一个对象） */
const inflightConsolidations = new WeakMap<object, AbortController>();

/** 中止该会话在途的整理：worker 的模型请求收到 abort，这一轮之后不再往会话写任何条目 */
export function cancelContinuousMemory(manager: object): void {
  inflightConsolidations.get(manager)?.abort();
}

const TRIGGER_KEYS = ['compactAfterTokens', 'compactAfterTokensMode', 'compactAfterTokensRatio'];

function setsTrigger(path: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    const nested = raw['observational-memory'];
    return (
      typeof nested === 'object' &&
      nested !== null &&
      TRIGGER_KEYS.some((key) => (nested as Record<string, unknown>)[key] !== undefined)
    );
  } catch {
    return false;
  }
}

/** 与 vendor loadConfig 读同两份文件：用户手写过任一阈值键，就整组以用户的为准 */
function userSetsTrigger(cwd: string): boolean {
  return (
    setsTrigger(join(getAgentDir(), 'settings.json')) ||
    setsTrigger(join(cwd, '.pi', 'settings.json'))
  );
}

function overlayEnsoConfig(
  runtime: Runtime,
  compact: EnsoCompactOptions,
  trigger: () => ContinuousMemoryTrigger
): { userTrigger: () => boolean } {
  let userTrigger = false;
  const ensure = runtime.ensureConfig.bind(runtime);
  runtime.ensureConfig = (cwd: string) => {
    const first = !runtime.configLoaded;
    ensure(cwd);
    if (first) userTrigger = userSetsTrigger(cwd);
    const ref = compact.summaryModel;
    runtime.config.model = ref
      ? { provider: ref.provider, id: ref.id, thinking: 'low' }
      : undefined;
    if (userTrigger) return;
    const current = trigger();
    runtime.config.compactAfterTokensMode = current.mode;
    runtime.config.compactAfterTokensRatio = current.ratio;
    runtime.config.compactAfterTokens = current.tokens;
  };
  return { userTrigger: () => userTrigger };
}

/** Proxy 转发到原对象：自有 getter、原型 getter 与方法的 this 都保持不变，只替换 overrides 里的键 */
function withOverrides<T extends object>(target: T, overrides: Record<PropertyKey, unknown>): T {
  return new Proxy(target, {
    get: (source, key) => {
      if (Object.hasOwn(overrides, key)) return overrides[key];
      const value: unknown = Reflect.get(source, key, source);
      return typeof value === 'function' ? value.bind(source) : value;
    },
  });
}

/** vendor 触发器调 ctx.compact 前记下估算值与阈值，压缩日志才分得清是它还是用户手动 */
function recordingTriggerApi(
  pi: ExtensionAPI,
  runtime: Runtime,
  userTrigger: () => boolean
): ExtensionAPI {
  const withRecord = (ctx: ExtensionContext): ExtensionContext => {
    const compact = (options: Parameters<ExtensionContext['compact']>[0]) => {
      const sessionManager = ctx.sessionManager;
      const entries = sessionManager?.getBranch?.() as Entry[] | undefined;
      const contextWindow =
        typeof ctx.model?.contextWindow === 'number' ? ctx.model.contextWindow : undefined;
      if (sessionManager && entries) {
        recordContinuousMemoryTrigger(sessionManager, {
          estimatedTokens: rawTokensSinceLastCompaction(entries),
          threshold: resolveCompactAfterTokens(runtime.config, contextWindow),
          mode: runtime.config.compactAfterTokensMode,
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          userConfig: userTrigger(),
        });
      }
      try {
        ctx.compact(options);
      } catch (error) {
        // 同步抛错（如过期 ctx）时撤掉记录，免得下一次手动压缩被记成持续记忆触发
        if (sessionManager) takeContinuousMemoryTrigger(sessionManager);
        throw error;
      }
    };
    return withOverrides(ctx, { compact });
  };
  type Handler = (payload: unknown, ctx: ExtensionContext) => unknown;
  const api = Object.create(pi) as ExtensionAPI;
  api.on = ((event: string, handler: Handler) => {
    if (event !== 'agent_settled') return pi.on(event as never, handler as never);
    const wrapped: Handler = (payload, ctx) => handler(payload, withRecord(ctx));
    return pi.on('agent_settled', wrapped as never);
  }) as ExtensionAPI['on'];
  return api;
}

/** vendor 直接 pi.appendEntry 落 reflections，不改 vendor 就在这里旁听 */
export function notifyingReflectionsApi(
  pi: ExtensionAPI,
  onReflectionsRecorded: (() => void) | undefined
): ExtensionAPI {
  if (!onReflectionsRecorded) return pi;
  const api = Object.create(pi) as ExtensionAPI;
  api.appendEntry = ((customType: string, data: unknown) => {
    pi.appendEntry(customType, data);
    if (customType === OM_REFLECTIONS_RECORDED) onReflectionsRecorded();
  }) as ExtensionAPI['appendEntry'];
  return api;
}

/** observations / reflections 的正文落盘前脱敏；会话 jsonl、压缩摘要与 recall 都只见脱敏后的文本 */
function scrubMemoryEntry(data: unknown): unknown {
  if (typeof data !== 'object' || data === null) return data;
  const scrubbed: Record<string, unknown> = { ...data };
  for (const key of ['observations', 'reflections']) {
    const items = scrubbed[key];
    if (!Array.isArray(items)) continue;
    scrubbed[key] = items.map((item: unknown) =>
      typeof item === 'object' &&
      item !== null &&
      'content' in item &&
      typeof item.content === 'string'
        ? { ...item, content: redactSecrets(item.content) }
        : item
    );
  }
  return scrubbed;
}

/** worker 经 modelRegistry 发起的每个模型请求都带上本轮整理的 signal */
function registryWithSignal(registry: object, signal: () => AbortSignal | undefined): object {
  const streamSimple: WorkerStreamSimple = (model, context, options) => {
    const own = signal();
    const merged =
      own && options?.signal ? AbortSignal.any([own, options.signal]) : (own ?? options?.signal);
    return resolveWorkerStreamSimple(model, registry as StreamableModelRegistry)(model, context, {
      ...options,
      signal: merged,
    });
  };
  return withOverrides(registry, { streamSimple });
}

/**
 * vendor 整理流水线的 api：每轮整理一个 AbortController，按 sessionManager 登记给 cancelContinuousMemory；
 * 中止后丢掉这一轮剩下的写入（不写到已释放/删除的会话里），写入的正文先脱敏。
 */
function abortableConsolidationApi(pi: ExtensionAPI, runtime: Runtime): ExtensionAPI {
  let current: AbortController | undefined;
  const launch = runtime.launchConsolidationTask.bind(runtime);
  runtime.launchConsolidationTask = (ctx, work) => {
    const controller = new AbortController();
    current = controller;
    const manager = (ctx as { sessionManager?: unknown }).sessionManager;
    const key = typeof manager === 'object' && manager !== null ? manager : undefined;
    if (key) inflightConsolidations.set(key, controller);
    return launch(ctx, work).finally(() => {
      if (key && inflightConsolidations.get(key) === controller) inflightConsolidations.delete(key);
    });
  };
  const signal = () => current?.signal;
  type Handler = (payload: unknown, ctx: ExtensionContext) => unknown;
  const api = Object.create(pi) as ExtensionAPI;
  api.on = ((event: string, handler: Handler) =>
    pi.on(
      event as never,
      ((payload: unknown, ctx: ExtensionContext) => {
        const registry: unknown = ctx.modelRegistry;
        if (typeof registry !== 'object' || registry === null) return handler(payload, ctx);
        return handler(
          payload,
          withOverrides(ctx, { modelRegistry: registryWithSignal(registry, signal) })
        );
      }) as never
    )) as ExtensionAPI['on'];
  api.appendEntry = ((customType: string, data: unknown) => {
    if (current?.signal.aborted) return;
    pi.appendEntry(customType, scrubMemoryEntry(data));
  }) as ExtensionAPI['appendEntry'];
  return api;
}

function registerEnsoCompactionHook(
  pi: ExtensionAPI,
  runtime: Runtime,
  fallback: ReturnType<typeof createEnsoCompactFallback>
): void {
  pi.on('session_before_compact', async (event, ctx) => {
    if (event.signal.aborted) return;
    if (runtime.compactHookInFlight) {
      return await fallback(event, ctx);
    }
    runtime.compactHookInFlight = true;
    try {
      runtime.ensureConfig(ctx.cwd);
      const { firstKeptEntryId, tokensBefore } = event.preparation;
      const projection = buildCompactionProjection(
        event.branchEntries as Entry[],
        firstKeptEntryId,
        {
          observationsPoolMaxTokens: runtime.config.observationsPoolMaxTokens,
          reflectionsPoolMaxTokens: runtime.config.reflectionsPoolMaxTokens,
        }
      );
      const summary = renderSummary(projection.reflections, projection.observations);
      if (!summary) return await fallback(event, ctx);
      return {
        compaction: {
          summary,
          firstKeptEntryId,
          tokensBefore,
          details: projection.details,
        },
      };
    } catch (error) {
      console.warn('[continuous-memory] upstream compact failed, using Enso fallback:', error);
      if (event.signal.aborted) return;
      try {
        return await fallback(event, ctx);
      } catch (fallbackError) {
        console.warn('[continuous-memory] Enso fallback failed:', fallbackError);
        return { cancel: true } as const;
      }
    } finally {
      runtime.compactHookInFlight = false;
    }
  });
}

export function createContinuousMemoryFactory(options: ContinuousMemoryOptions = {}) {
  return (pi: ExtensionAPI) => {
    const compact = options.compact ?? {
      mode: options.mode,
      summaryModel: options.model
        ? parseSmartCompactSummaryRef(formatSmartCompactSummaryModel(options.model))
        : undefined,
    };
    const fallback = createEnsoCompactFallback(compact);
    const runtime = new Runtime();
    const { userTrigger } = overlayEnsoConfig(
      runtime,
      compact,
      options.trigger ?? (() => DEFAULT_CONTINUOUS_MEMORY_TRIGGER)
    );
    registerConsolidationTrigger(
      abortableConsolidationApi(
        notifyingReflectionsApi(pi, options.onReflectionsRecorded),
        runtime
      ),
      runtime
    );
    registerCompactionTrigger(recordingTriggerApi(pi, runtime, userTrigger), runtime);
    registerEnsoCompactionHook(pi, runtime, fallback);
    registerRecallTool(pi);
  };
}

export function continuousMemoryInlineExtension(
  options?: ContinuousMemoryOptions
): InlineExtension {
  return {
    name: 'enso-continuous-memory',
    hidden: true,
    factory: createContinuousMemoryFactory(options),
  };
}
