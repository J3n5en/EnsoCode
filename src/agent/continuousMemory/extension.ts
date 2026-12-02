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
import type { SmartCompactMode } from '@shared/smartCompactMode';
import type { SpawnModelConfig } from '@shared/types/agent';
import { createEnsoCompactFallback } from '../ensoCompact/extension';
import type { EnsoCompactOptions } from '../ensoCompact/types';
import { formatSmartCompactSummaryModel, parseSmartCompactSummaryRef } from '../smartCompact';
import { recordContinuousMemoryTrigger, takeContinuousMemoryTrigger } from './triggerRecord';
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

/** 上游 consolidation 无跨会话 abort 句柄；关机路径仍调用以保持 supervisor 签名。 */
export function cancelContinuousMemory(_manager: object): void {}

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
    // Proxy 转发到原 ctx：自有 getter、原型 getter 与方法的 this 都保持不变，只替换 compact
    return new Proxy(ctx, {
      get: (target, key) => {
        if (key === 'compact') return compact;
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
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
      notifyingReflectionsApi(pi, options.onReflectionsRecorded),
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
