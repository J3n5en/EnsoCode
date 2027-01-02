import { randomUUID } from 'node:crypto';
import type { Api, Provider, ProviderRequestOptions } from '@earendil-works/pi-ai';
import { linkProviderLayer, providerChainMarked } from './httpResilience';
import { withSseEofFlush } from './sseEofFlush';

type OnPayload = NonNullable<ProviderRequestOptions['onPayload']>;
type JsonRecord = Record<string, unknown>;

/** Responses 协议家族；只在这些出口补工具 strict，不碰其他协议。 */
const RESPONSES_APIS: ReadonlySet<string> = new Set([
  'openai-responses',
  'openai-codex-responses',
  'azure-openai-responses',
]);
const TOOL_LIST_ITEM_TYPES: ReadonlySet<string> = new Set([
  'additional_tools',
  'tool_search_output',
]);
const strictStreams = new WeakSet<object>();

const isRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * OpenAI Responses 在工具未声明 strict 时会尝试严格校验，把可选参数当成必填；
 * 自定义 openai-responses 服务商的 compat 默认 supportsStrictMode=false，pi 会省略 strict。
 * 这里统一补 strict:false，已有布尔声明（含 constrainedSampling 产生的 true）原样保留。
 */
function withExplicitToolStrict(tool: unknown): unknown {
  if (!isRecord(tool) || tool.type !== 'function') return tool;
  if (typeof tool.strict === 'boolean') return tool;
  return { ...tool, strict: false };
}

function withExplicitToolsStrict(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools;
  let changed = false;
  const next = tools.map((tool) => {
    const normalized = withExplicitToolStrict(tool);
    if (normalized !== tool) changed = true;
    return normalized;
  });
  return changed ? next : tools;
}

/** 顶层 tools 与 input 里的增量工具（additional_tools / tool_search_output）统一补 strict:false。 */
export function ensureResponsesToolStrict(payload: unknown): unknown {
  if (!isRecord(payload)) return payload;
  const tools = withExplicitToolsStrict(payload.tools);
  let input = payload.input;
  let inputChanged = false;
  if (Array.isArray(input)) {
    input = input.map((item) => {
      if (!isRecord(item) || typeof item.type !== 'string' || !TOOL_LIST_ITEM_TYPES.has(item.type))
        return item;
      const normalized = withExplicitToolsStrict(item.tools);
      if (normalized === item.tools) return item;
      inputChanged = true;
      return { ...item, tools: normalized };
    });
  }
  if (tools === payload.tools && !inputChanged) return payload;
  return {
    ...payload,
    ...(tools === payload.tools ? {} : { tools }),
    ...(inputChanged ? { input } : {}),
  };
}

/** 每次请求各有一个兜底 key；底层网络重试可以复用，但独立摘要之间不复用。 */
function routingPayload(onPayload: OnPayload | undefined): OnPayload {
  let routingKey: string | undefined;
  return async (payload, model) => {
    const replacement = await onPayload?.(payload, model);
    const body = ensureResponsesToolStrict(replacement === undefined ? payload : replacement);
    if (!isRecord(body)) return body;
    if ('prompt_cache_key' in body && body.prompt_cache_key !== undefined) return body;
    routingKey ??= randomUUID();
    return { ...body, prompt_cache_key: routingKey };
  };
}

/**
 * 部分 Responses 网关把 prompt_cache_key 同时用于 Codex 请求校验/路由。
 * Pi 的原生压缩传 cacheRetention:none 后会删掉它，导致短摘要也报
 * invalid_responses_request。只补一次性 key，不改预算、存储或缓存保留策略。
 * onPayload 同时给未显式声明 strict 的 function 工具补 strict:false。
 * 同时给 fetch 补 SSE EOF 空行：openai-node 会丢掉没有 trailing blank line 的
 * 末帧 `response.completed`，表现为重试同一会话一直报 stream ended。
 * 必须包 provider 的 raw/simple 两个出口：Agent.onPayload 覆盖不到原生压缩，
 * 而仅注册自定义 streamSimple 又会改变 ModelRegistry.complete 的 raw 参数语义。
 */
function responsesOptions<T extends ProviderRequestOptions | undefined>(
  options: T
): T & {
  onPayload: OnPayload;
  fetch: typeof fetch;
} {
  return {
    ...options,
    onPayload: routingPayload(options?.onPayload),
    fetch: withSseEofFlush(options?.fetch ?? globalThis.fetch.bind(globalThis)),
  };
}

function strictPayload(onPayload: OnPayload | undefined): OnPayload {
  return async (payload, model) => {
    const replacement = await onPayload?.(payload, model);
    return ensureResponsesToolStrict(replacement === undefined ? payload : replacement);
  };
}

/**
 * OAuth / 内置 Responses provider 的统一工具 strict 出口。
 * 与 withOpenAIResponsesRouting 分开：只补 strict，不补网关 routing key，也不改 SSE 处理。
 */
export function withResponsesToolStrict(provider: Provider): Provider {
  if (providerChainMarked(provider, strictStreams)) return provider;
  const wrapped: Provider = {
    ...provider,
    stream(model, context, options) {
      return provider.stream<Api>(
        model,
        context,
        RESPONSES_APIS.has(model.api)
          ? { ...options, onPayload: strictPayload(options?.onPayload) }
          : options
      );
    },
    streamSimple(model, context, options) {
      return provider.streamSimple(
        model,
        context,
        RESPONSES_APIS.has(model.api)
          ? { ...options, onPayload: strictPayload(options?.onPayload) }
          : options
      );
    },
  };
  linkProviderLayer(wrapped, provider);
  strictStreams.add(wrapped.stream);
  strictStreams.add(wrapped.streamSimple);
  return wrapped;
}

export function withOpenAIResponsesRouting(provider: Provider): Provider {
  return {
    ...provider,
    stream(model, context, options) {
      return provider.stream<Api>(
        model,
        context,
        model.api === 'openai-responses' ? responsesOptions(options) : options
      );
    },
    streamSimple(model, context, options) {
      return provider.streamSimple(
        model,
        context,
        model.api === 'openai-responses' ? responsesOptions(options) : options
      );
    },
  };
}
