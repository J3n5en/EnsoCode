import type { Api, Provider } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { CURSOR_SDK_API_ID } from '@shared/cursorSdk/constants';
import { findCatalogModelById, resolveCustomModelCapabilities } from '@shared/modelCatalog';
import { type ModelDirectorySnapshot, parseModelDirectorySnapshot } from '@shared/modelDirectory';
import { findModelsDevModel, mergeCatalogEntry } from '@shared/modelsDevCatalog';
import { resolvePiProviderBaseUrl } from '@shared/providerCatalog';
import { escapePiConfigValue, parseProviderHeaders } from '@shared/providers/providerHeaders';
import {
  type ProviderProxyConfig,
  parseProviderProxy,
  sameProviderProxy,
} from '@shared/providers/providerProxy';
import type { WorkerCustomProvider } from '@shared/types/agent';
import {
  MODEL_API_KINDS,
  MODEL_REASONING_OVERRIDES,
  MODEL_THINKING_LEVEL_OVERRIDES,
  type ModelApiKind,
  type ModelEntry,
  type ModelReasoningOverride,
  type ModelThinkingLevelOverride,
} from '@shared/types/llm';
import { version } from '../../package.json';
import { streamCursorSdk } from './cursorSdk/provider';
import { resolveCustomModelCompat, selectCatalogEntryForCompat } from './customModelCompat';
import { withGeminiToolSchema } from './geminiToolSchema';
import { withHttpResilience } from './httpResilience';
import {
  clearExplicitModelContextWindow,
  getLearnedContextWindow,
  setExplicitModelContextWindow,
} from './modelContextCompat';
import { modelsDevModelsFromEnv } from './modelsDevCache';
import { withOpenAIResponsesRouting } from './openaiResponsesRouting';
import { runWithProviderProxy, withCallerHooks } from './proxyEnv';
import { withRequestBodyBudget } from './requestBodyBudget';
import { providerKeyFor } from './smartCompact';

/** 统一的客户端标识，格式对齐 pi-coding-agent 的 getPiUserAgent。 */
const ENSO_USER_AGENT = `enso-code/${version} (${process.platform}; node/${process.version}; ${process.arch})`;

type CustomModelDefinition = NonNullable<
  Parameters<ModelRuntime['registerProvider']>[1]['models']
>[number];
type CatalogModel = ReturnType<ModelRuntime['getModels']>[number];

/** 每个自定义 provider 键已注册过的模型定义（worker 进程内，只增不删）。 */
const registeredCustomModels = new Map<string, Map<string, CustomModelDefinition>>();

interface ExplicitUserModelOverrides {
  label?: string;
  reasoning?: ModelReasoningOverride;
  thinkingLevel?: ModelThinkingLevelOverride;
  contextWindow?: number;
  maxTokens?: number;
}

/** 用户显式配置过的模型能力覆盖：部分刷新缺省字段时不得冲掉用户设置。 */
const explicitUserModelOverrides = new Map<string, Map<string, ExplicitUserModelOverrides>>();

/** 测试隔离：生产路径没有「清空已注册模型」的语义。 */
export function resetCustomProviderRegistryForTests(): void {
  for (const [providerId, models] of explicitUserModelOverrides) {
    for (const modelId of models.keys()) {
      clearExplicitModelContextWindow(providerId, modelId);
    }
  }
  registeredCustomModels.clear();
  explicitUserModelOverrides.clear();
}

export interface CustomProviderEndpoint {
  api: ModelApiKind;
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
  proxy?: ProviderProxyConfig;
}

export interface ModelDirectoryPushState {
  snapshot: ModelDirectorySnapshot;
  providers: WorkerCustomProvider[];
  /** 订阅账号 key → 该条目当前生效的服务商代理；缺省即跟随全局代理 */
  accountProxies: Record<string, ProviderProxyConfig>;
}

export type ModelDirectoryPushPreview =
  | { status: 'ignored'; reason: string }
  | { status: 'unchanged' }
  | {
      status: 'apply';
      parsed: ModelDirectoryPushState;
    };

function isModelApiKind(value: string): value is ModelApiKind {
  return (MODEL_API_KINDS as readonly string[]).includes(value);
}

function isReasoningOverride(value: unknown): value is ModelReasoningOverride {
  return (
    typeof value === 'string' && (MODEL_REASONING_OVERRIDES as readonly string[]).includes(value)
  );
}

function isThinkingLevelOverride(value: unknown): value is ModelThinkingLevelOverride {
  return (
    typeof value === 'string' &&
    (MODEL_THINKING_LEVEL_OVERRIDES as readonly string[]).includes(value)
  );
}

/** 模型行只要求 id；能力覆盖非法就丢掉该字段，不让一行脏数据废掉整个 provider。 */
export function parseWorkerModelEntry(value: unknown): ModelEntry | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || raw.id.length === 0) return undefined;
  const entry: ModelEntry = { id: raw.id };
  if (typeof raw.label === 'string') entry.label = raw.label;
  if (typeof raw.enabled === 'boolean') entry.enabled = raw.enabled;
  if (isReasoningOverride(raw.reasoning)) entry.reasoning = raw.reasoning;
  if (isThinkingLevelOverride(raw.thinkingLevel)) entry.thinkingLevel = raw.thinkingLevel;
  if (typeof raw.contextWindow === 'number' && Number.isFinite(raw.contextWindow)) {
    entry.contextWindow = raw.contextWindow;
  }
  if (typeof raw.maxTokens === 'number' && Number.isFinite(raw.maxTokens)) {
    entry.maxTokens = raw.maxTokens;
  }
  return entry;
}

function parseWorkerCustomProvider(value: unknown): WorkerCustomProvider | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.settingsId !== 'string' || raw.settingsId.length === 0) return undefined;
  if (typeof raw.name !== 'string') return undefined;
  if (typeof raw.api !== 'string' || !isModelApiKind(raw.api)) return undefined;
  if (typeof raw.baseUrl !== 'string' || typeof raw.apiKey !== 'string') return undefined;
  if (!Array.isArray(raw.models)) return undefined;
  const models: ModelEntry[] = [];
  for (const item of raw.models) {
    const model = parseWorkerModelEntry(item);
    if (model) models.push(model);
  }
  const headers = parseProviderHeaders(raw.headers);
  // 坏代理整条丢弃：降级成跟随全局会把本该直连 / 专用代理的请求发到别处
  const proxy = parseProviderProxy(raw.proxy);
  if (proxy === null) return undefined;
  return {
    settingsId: raw.settingsId,
    name: raw.name,
    api: raw.api,
    baseUrl: raw.baseUrl,
    apiKey: raw.apiKey,
    models,
    ...(headers ? { headers } : {}),
    ...(proxy ? { proxy } : {}),
  };
}

/** 非数组整包拒绝；数组里坏条目丢掉，好的保留。 */
export function parseWorkerCustomProviders(value: unknown): WorkerCustomProvider[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const providers: WorkerCustomProvider[] = [];
  for (const item of value) {
    const provider = parseWorkerCustomProvider(item);
    if (provider) providers.push(provider);
  }
  return providers;
}

/**
 * 订阅账号的代理表：缺省 / 空对象都是「全部跟随全局」。
 * 单条坏值只丢该账号——它退回跟随全局，与改动前一致；整表结构非法才整包拒绝。
 */
export function parseAccountProxies(
  value: unknown
): Record<string, ProviderProxyConfig> | undefined {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, ProviderProxyConfig> = {};
  for (const [accountKey, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!accountKey) return undefined;
    const proxy = parseProviderProxy(raw);
    if (proxy === null) continue;
    if (proxy) out[accountKey] = proxy;
  }
  return out;
}

export function parseModelDirectoryPush(
  snapshot: unknown,
  customProviders: unknown,
  accountProxies?: unknown
): { ok: true; parsed: ModelDirectoryPushState } | { ok: false; reason: string } {
  const parsedSnapshot = parseModelDirectorySnapshot(snapshot);
  if (!parsedSnapshot) return { ok: false, reason: 'snapshot' };
  const providers = parseWorkerCustomProviders(customProviders);
  if (!providers) return { ok: false, reason: 'customProviders' };
  const parsedProxies = parseAccountProxies(accountProxies);
  if (!parsedProxies) return { ok: false, reason: 'accountProxies' };
  return {
    ok: true,
    parsed: { snapshot: parsedSnapshot, providers, accountProxies: parsedProxies },
  };
}

function providerFingerprint(provider: WorkerCustomProvider) {
  return {
    settingsId: provider.settingsId,
    name: provider.name,
    api: provider.api,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    ...(provider.headers ? { headers: provider.headers } : {}),
    ...(provider.proxy ? { proxy: provider.proxy } : {}),
    models: provider.models.map((model) => ({
      id: model.id,
      ...(model.label !== undefined ? { label: model.label } : {}),
      ...(model.enabled !== undefined ? { enabled: model.enabled } : {}),
      ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
      ...(model.thinkingLevel !== undefined ? { thinkingLevel: model.thinkingLevel } : {}),
      ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
      ...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
    })),
  };
}

export function sameCustomProviders(
  left: readonly WorkerCustomProvider[],
  right: readonly WorkerCustomProvider[]
): boolean {
  return (
    JSON.stringify(left.map(providerFingerprint)) === JSON.stringify(right.map(providerFingerprint))
  );
}

/**
 * 已有 id 原样保留，incoming 只追加没有的。推送不能顶掉 spawn 已注册的定义。
 */
export function accumulateModelIds(
  existing: readonly string[],
  incoming: readonly string[]
): string[] {
  const seen = new Set(existing);
  const out = [...existing];
  for (const id of incoming) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function previewModelDirectoryPush(
  previous: ModelDirectoryPushState | undefined,
  snapshot: unknown,
  customProviders: unknown,
  accountProxies?: unknown
): ModelDirectoryPushPreview {
  const parsed = parseModelDirectoryPush(snapshot, customProviders, accountProxies);
  if (!parsed.ok) return { status: 'ignored', reason: parsed.reason };
  const next = parsed.parsed;
  // 防御晚到的旧推送：postMessage 理论上有序，但 Main 侧多次连发时读到的快照
  // 可能交错；revision 倒退的推送直接丢弃
  if (previous && next.snapshot.revision < previous.snapshot.revision) {
    return { status: 'ignored', reason: 'stale-revision' };
  }
  if (
    previous &&
    previous.snapshot.revision === next.snapshot.revision &&
    sameCustomProviders(previous.providers, next.providers) &&
    sameAccountProxies(previous.accountProxies, next.accountProxies)
  ) {
    return { status: 'unchanged' };
  }
  return { status: 'apply', parsed: next };
}

/** 代理表变化也算目录推送变化：只改代理不换目录时也必须 apply。 */
export function sameAccountProxies(
  left: Readonly<Record<string, ProviderProxyConfig>>,
  right: Readonly<Record<string, ProviderProxyConfig>>
): boolean {
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  return leftKeys.every((key) => key in right && sameProviderProxy(left[key], right[key]));
}

function definitionFor(
  catalogModels: readonly CatalogModel[],
  providerId: string,
  api: ModelApiKind,
  piBaseUrl: string,
  entry: ModelEntry,
  hasExplicitContextWindow: boolean
): CustomModelDefinition {
  const pi = findCatalogModelById(catalogModels, entry.id);
  const dev = findModelsDevModel(modelsDevModelsFromEnv(), entry.id);
  const catalog = mergeCatalogEntry(pi, dev);
  const resolved = resolveCustomModelCapabilities(catalog, entry);
  const learnedContextWindow = hasExplicitContextWindow
    ? undefined
    : getLearnedContextWindow(providerId, entry.id);
  const contextWindow = learnedContextWindow ?? resolved.contextWindow ?? 128_000;
  const maxTokens = resolved.maxTokens ?? 32_000;
  const compat = resolveCustomModelCompat(
    api,
    piBaseUrl,
    selectCatalogEntryForCompat(catalogModels, api, piBaseUrl, entry.id)
  );
  return {
    id: entry.id,
    name: entry.id,
    reasoning: resolved.reasoning,
    ...(resolved.thinkingLevelMap ? { thinkingLevelMap: resolved.thinkingLevelMap } : {}),
    input: ['text', 'image'],
    ...(pi?.api === api && pi.inputLimits ? { inputLimits: pi.inputLimits } : {}),
    cost: dev?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
    ...(compat ? { compat } : {}),
  };
}

function mergeExplicitUserOverrides(
  providerId: string,
  entry: ModelEntry
): { merged: ModelEntry; hasExplicitContextWindow: boolean } {
  const byModel =
    explicitUserModelOverrides.get(providerId) ?? new Map<string, ExplicitUserModelOverrides>();
  explicitUserModelOverrides.set(providerId, byModel);
  const prev = byModel.get(entry.id);
  const next: ExplicitUserModelOverrides = { ...prev };

  if (entry.label !== undefined) next.label = entry.label;
  if (entry.reasoning !== undefined) next.reasoning = entry.reasoning;
  if (entry.thinkingLevel !== undefined) next.thinkingLevel = entry.thinkingLevel;
  if (entry.contextWindow !== undefined && entry.contextWindow > 0) {
    next.contextWindow = Math.floor(entry.contextWindow);
  }
  if (entry.maxTokens !== undefined && entry.maxTokens > 0) {
    next.maxTokens = Math.floor(entry.maxTokens);
  }

  const hasAny =
    next.label !== undefined ||
    next.reasoning !== undefined ||
    next.thinkingLevel !== undefined ||
    next.contextWindow !== undefined ||
    next.maxTokens !== undefined;
  if (hasAny) {
    byModel.set(entry.id, next);
  }

  if (next.contextWindow !== undefined) {
    setExplicitModelContextWindow(providerId, entry.id, next.contextWindow);
  }

  const merged: ModelEntry = {
    ...entry,
    ...(next.label !== undefined ? { label: next.label } : {}),
    ...(next.reasoning !== undefined ? { reasoning: next.reasoning } : {}),
    ...(next.thinkingLevel !== undefined ? { thinkingLevel: next.thinkingLevel } : {}),
    ...(next.contextWindow !== undefined ? { contextWindow: next.contextWindow } : {}),
    ...(next.maxTokens !== undefined ? { maxTokens: next.maxTokens } : {}),
  };
  return { merged, hasExplicitContextWindow: next.contextWindow !== undefined };
}

/**
 * 把自定义模型写入进程内累积表并 registerProvider 全量重注册。
 * 默认覆盖同 id（spawn 路径，与原先 known.set 一致），但保留用户显式配置的能力覆盖，
 * 避免部分模型列表刷新把用户的 contextWindow / maxTokens 等配置冲回默认值；
 * accumulateOnly 只追加尚未注册的 id，已有定义保持原对象。
 */
export function registerCustomProviderModels(
  runtime: ModelRuntime,
  provider: CustomProviderEndpoint,
  models: readonly ModelEntry[],
  options?: { accumulateOnly?: boolean }
): void {
  const providerId = providerKeyFor(provider);
  const catalogModels = runtime.getModels();
  const known = registeredCustomModels.get(providerId) ?? new Map<string, CustomModelDefinition>();
  const piBaseUrl = resolvePiProviderBaseUrl(provider.api, provider.baseUrl);
  const accumulateOnly = options?.accumulateOnly === true;
  let wrote = false;
  for (const entry of models) {
    if (!entry.id) continue;
    if (accumulateOnly && known.has(entry.id)) continue;
    const { merged, hasExplicitContextWindow } = mergeExplicitUserOverrides(providerId, entry);
    known.set(
      entry.id,
      definitionFor(
        catalogModels,
        providerId,
        provider.api,
        piBaseUrl,
        merged,
        hasExplicitContextWindow
      )
    );
    wrote = true;
  }
  if (accumulateOnly && !wrote) return;
  registeredCustomModels.set(providerId, known);
  runtime.registerProvider(providerId, {
    baseUrl: piBaseUrl,
    api: provider.api,
    apiKey: provider.apiKey,
    headers: providerRequestHeaders(provider.headers),
    models: [...known.values()],
    ...(provider.api === CURSOR_SDK_API_ID
      ? {
          streamSimple: (model, context, opts) =>
            streamCursorSdk(model, context, {
              ...opts,
              apiKey: opts?.apiKey || provider.apiKey,
            }),
        }
      : {}),
  });
  const registered = runtime.getProvider(providerId);
  if (!registered) throw new Error(`provider not found after register: ${providerId}`);
  const proxied = withProviderProxy(registered, provider.proxy);
  const resilient = withHttpResilience(withRequestBodyBudget(proxied));
  runtime.registerNativeProvider(
    withGeminiToolSchema(
      provider.api === 'openai-responses' ? withOpenAIResponsesRouting(resilient) : resilient
    )
  );
}

/**
 * 在 provider 出口建立代理上下文：complete / completeSimple 经 Models 走同一 stream / streamSimple，
 * 流对象返回后 SDK 内部的异步 fetch 与重试经 AsyncLocalStorage 继承同一代理。
 * 不改 options.fetch：Google 适配器会拒绝非 globalThis.fetch。
 * proxy 传函数时按每次请求的 model 现取，取到 undefined 即跟随全局代理。
 */
export function withProviderProxy(
  provider: Provider,
  proxy:
    | ProviderProxyConfig
    | undefined
    | ((model: { provider: string }) => ProviderProxyConfig | undefined)
): Provider {
  if (!proxy) return provider;
  const proxyFor = typeof proxy === 'function' ? proxy : () => proxy;
  const routed = <O, T>(model: { provider: string }, options: O, call: (options: O) => T): T => {
    const target = proxyFor(model);
    if (!target) return call(options);
    const hooked = withCallerHooks(options);
    return runWithProviderProxy(target, () => call(hooked));
  };
  const { fetchDeferred, cancelDeferred } = provider;
  return {
    ...provider,
    stream(model, context, options) {
      return routed(model, options, (hooked) => provider.stream<Api>(model, context, hooked));
    },
    streamSimple(model, context, options) {
      return routed(model, options, (hooked) => provider.streamSimple(model, context, hooked));
    },
    ...(fetchDeferred
      ? {
          fetchDeferred: (model, handle, options) =>
            routed(model, options, (hooked) => fetchDeferred.call(provider, model, handle, hooked)),
        }
      : {}),
    ...(cancelDeferred
      ? {
          cancelDeferred: (model, handle, options) =>
            routed(model, options, (hooked) =>
              cancelDeferred.call(provider, model, handle, hooked)
            ),
        }
      : {}),
  };
}

export function installPushedCustomProviders(
  runtime: ModelRuntime,
  providers: readonly WorkerCustomProvider[]
): void {
  for (const provider of providers) {
    if (!isModelApiKind(provider.api)) continue;
    const headers = parseProviderHeaders(provider.headers);
    const proxy = parseProviderProxy(provider.proxy);
    if (proxy === null) continue;
    registerCustomProviderModels(
      runtime,
      {
        api: provider.api,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        ...(headers ? { headers } : {}),
        ...(proxy ? { proxy } : {}),
      },
      provider.models,
      { accumulateOnly: true }
    );
  }
}

/** 内置 User-Agent 垫底；用户任意大小写的 user-agent 替换它。值按 pi 配置模板转义成字面量。 */
function providerRequestHeaders(
  headers: Record<string, string> | undefined
): Record<string, string> {
  const user = headers ?? {};
  const overridesUserAgent = Object.keys(user).some((name) => name.toLowerCase() === 'user-agent');
  const merged: Record<string, string> = {};
  if (!overridesUserAgent) merged['User-Agent'] = ENSO_USER_AGENT;
  for (const [name, value] of Object.entries(user)) merged[name] = escapePiConfigValue(value);
  return merged;
}
