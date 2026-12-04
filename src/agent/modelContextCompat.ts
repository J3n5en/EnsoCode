import type {
  Api,
  AssistantMessageEventStream,
  Context,
  Message,
  Model,
} from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { isXaiChatModelId } from '@shared/oauthCatalog';

function prepareContext(model: Model<Api>, context: Context): Context {
  if (model.api !== 'openai-responses') return context;
  const id = model.id.trim().replace(/^(?:xai|x-ai)\//i, '');
  if (id.includes('/') || !isXaiChatModelId(id)) return context;

  let messages: Message[] | undefined;
  for (let i = 0; i < context.messages.length; i++) {
    const message = context.messages[i];
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    const content = message.content;
    const signedThinking = content.some(
      (block) => block.type === 'thinking' && typeof block.thinkingSignature === 'string'
    );
    const hasText = content.some(
      (block) => block.type === 'text' && typeof block.text === 'string'
    );
    const insertAt = content.findIndex((block) => block.type === 'toolCall');
    if (!signedThinking || hasText || insertAt < 0) continue;

    const next = [...content];
    next.splice(insertAt, 0, { type: 'text', text: '' });
    messages ??= [...context.messages];
    messages[i] = { ...message, content: next };
  }
  return messages ? { ...context, messages } : context;
}

type StreamMethod = (
  model: Model<Api>,
  context: Context,
  options?: unknown
) => AssistantMessageEventStream;

const RESPONSES_APIS = new Set<string>([
  'openai-responses',
  'azure-openai-responses',
  'openai-codex-responses',
]);

type ProviderStreamHook = (event: unknown, model: Model<Api>) => unknown;

/**
 * 部分 Responses 网关（magpie 上的 DeepSeek）把输出预算截断报成 incomplete_details.reason = "length"，
 * pi 只认官方的 "max_output_tokens"，别的原因一律判 error 并丢掉截断前的正文。
 * 在 pi 解析终态事件之前把 "length" 改写成 "max_output_tokens"，按正常截断（stopReason length）处理。
 */
function normalizeLengthStop(event: unknown): void {
  const response = (event as { response?: { incomplete_details?: { reason?: unknown } | null } })
    ?.response;
  const details = response?.incomplete_details;
  if (details?.reason === 'length') details.reason = 'max_output_tokens';
}

function prepareOptions(model: Model<Api>, options: unknown): unknown {
  if (!RESPONSES_APIS.has(model.api)) return options;
  const caller = (options as { onProviderStreamEvent?: ProviderStreamHook } | undefined)
    ?.onProviderStreamEvent;
  return {
    ...(options as object | undefined),
    onProviderStreamEvent: async (event: unknown, eventModel: Model<Api>) => {
      normalizeLengthStop(event);
      await caller?.(event, eventModel);
    },
  };
}

const installed = new WeakSet<ModelRuntime>();

/**
 * 保留已有 xAI Responses 的 signed reasoning + tool-call 文本槽兼容，但只作用于物理 Grok。
 * Responses 出口另把非标准的 "length" 截断归一成 max_output_tokens（见 normalizeLengthStop）。
 * context hook 的 ctx.model 可能仍是虚拟模型，不能在那里判断目标厂商。
 * Pi 1.4 的 complete(Simple) 和虚拟 streamSimple 路由动态调用 this.stream(Simple)；
 * 沿用 privacyMask/runtime 的实例出口包装，Pi 升级时须复检该派发契约。
 */
export function installModelContextCompat(runtime: ModelRuntime): void {
  if (installed.has(runtime)) return;
  installed.add(runtime);
  const target = runtime as unknown as {
    stream?: StreamMethod;
    streamSimple?: StreamMethod;
  };
  for (const name of ['stream', 'streamSimple'] as const) {
    const method = target[name];
    if (typeof method !== 'function') continue;
    const original = method.bind(runtime);
    target[name] = (model, context, options) =>
      original(model, prepareContext(model, context), prepareOptions(model, options));
  }
}
