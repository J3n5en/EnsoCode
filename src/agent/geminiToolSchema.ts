import type { Api, Provider, ProviderRequestOptions } from '@earendil-works/pi-ai';
import { cleanGeminiToolSchema, stripEmptyEnumStrings } from '@shared/providers/antigravity';

type OnPayload = NonNullable<ProviderRequestOptions['onPayload']>;

/** pi-ai 的原生 Google 传输：EnsoCode 不拼请求体，只能在 onPayload 里补 schema 清洗 */
const GEMINI_APIS: ReadonlySet<string> = new Set(['google-generative-ai', 'google-vertex']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * 单个 function declaration 的参数 schema。原生 google-generative-ai / google-vertex
 * 发的是 `parametersJsonSchema`（全量 JSON Schema），只收口空串 enum；`parameters`
 * 是阉割版 OpenAPI schema，和 antigravity 一样走整套 cleanGeminiToolSchema。
 */
function cleanDeclaration(declaration: Record<string, unknown>): Record<string, unknown> {
  const out = { ...declaration };
  if (Object.hasOwn(declaration, 'parameters'))
    out.parameters = cleanGeminiToolSchema(declaration.parameters);
  if (Object.hasOwn(declaration, 'parametersJsonSchema'))
    out.parametersJsonSchema = stripEmptyEnumStrings(declaration.parametersJsonSchema);
  return out;
}

function cleanToolList(tools: readonly unknown[]): unknown[] {
  return tools.map((tool) =>
    isRecord(tool) && Array.isArray(tool.functionDeclarations)
      ? {
          ...tool,
          functionDeclarations: tool.functionDeclarations.map((declaration) =>
            isRecord(declaration) ? cleanDeclaration(declaration) : declaration
          ),
        }
      : tool
  );
}

/** pi 的 onPayload 拿到的是 SDK 参数对象：tools 在 `config.tools` 里，不在顶层 */
function cleanGoogleTools(payload: unknown): unknown {
  if (!isRecord(payload)) return payload;
  const out: Record<string, unknown> = { ...payload };
  if (Array.isArray(payload.tools)) out.tools = cleanToolList(payload.tools);
  const config = payload.config;
  if (isRecord(config) && Array.isArray(config.tools))
    out.config = { ...config, tools: cleanToolList(config.tools) };
  return out;
}

function geminiPayload(onPayload: OnPayload | undefined): OnPayload {
  return async (payload, model) => {
    const replacement = await onPayload?.(payload, model);
    return cleanGoogleTools(replacement === undefined ? payload : replacement);
  };
}

/**
 * 所有 Gemini 出口共用一份 schema 清洗。EnsoCode 自己的 antigravity / devin 在拼请求体时
 * 调 toolSchemaForModel()，而走 pi-ai 原生 google-generative-ai / google-vertex 的自定义
 * provider（含 AxonHub 这类网关）没有这一层：MCP 工具 schema 原样透传，rancher 用 `""`
 * 当「不过滤」占位放在 enum 首项就让整单 400。
 *
 * 包 raw / simple 两个出口：原生压缩与重试都走同一条 stream。
 */
export function withGeminiToolSchema(provider: Provider): Provider {
  return {
    ...provider,
    stream(model, context, options) {
      return provider.stream<Api>(
        model,
        context,
        GEMINI_APIS.has(model.api)
          ? { ...options, onPayload: geminiPayload(options?.onPayload) }
          : options
      );
    },
    streamSimple(model, context, options) {
      return provider.streamSimple(
        model,
        context,
        GEMINI_APIS.has(model.api)
          ? { ...options, onPayload: geminiPayload(options?.onPayload) }
          : options
      );
    },
  };
}
