import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  createAssistantMessageEventStream,
  type Message,
  type Model,
} from '@earendil-works/pi-ai';
import { isContextOverflow } from '@earendil-works/pi-ai/compat';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { isXaiChatModelId } from '@shared/oauthCatalog';

const IMAGE_OMITTED_TEXT = '[image omitted: model does not support image input]';

const IMAGE_SIZE_ONLY_PATTERN =
  /image\s+(?:is\s+)?too\s+large|exceeds?\s+(?:the\s+)?(?:max(?:imum)?\s+)?(?:image\s+)?(?:file\s+)?size|max(?:imum)?\s+image\s+bytes|image\s+dimensions?\s+(?:too\s+large|exceed)/i;

/** 报错针对的是这一张图（格式、损坏、尺寸）或生图，不说明模型不收图片 */
const IMAGE_SPECIFIC_PATTERN =
  /corrupt|malformed|invalid\s+(?:image|base64)|decod(?:e|ing)|animated|image\/(?!png|jpe?g)[a-z]|images?\s+(?:larger|bigger|wider|taller|over|above|exceeding|types?|formats?|files?|data|generation|editing|outputs?)\b/i;

const IMAGE_REJECTION_PATTERNS: readonly RegExp[] = [
  /image_url\s+(?:is\s+)?(?:not\s+supported|only\s+supported)/i,
  /input_image\s+(?:is\s+)?not\s+supported/i,
  /does\s+not\s+support\s+(?:image|images|vision|multimodal)/i,
  /(?:image|images|vision|multimodal)(?:\s+(?:input|inputs|blocks?|content))?\s+(?:is|are)\s+not\s+supported/i,
  /unsupported\s+(?:content|block|input|media)\s+type\s*[:=]?\s*['"]?(?:image|image_url|input_image)/i,
  /invalid\s+content\s+type[^\n]*image/i,
  /(?:model|endpoint)\s+(?:is\s+)?(?:not\s+multimodal|text[- ]only|only\s+supports?\s+text)/i,
  /cannot\s+(?:process|read|accept|handle)\s+(?:images|image\s+(?:inputs?|content|blocks?))\b/i,
  /no\s+vision\s+(?:support|capability)/i,
  /不支持(?:图片|图像|视觉|多模态)|仅支持文本/,
];

const REJECTED_TOKENS_PATTERNS: readonly RegExp[] = [
  // Anthropic: "prompt is too long: 213462 tokens > 200000 maximum"
  /prompt\s+(?:is\s+)?too\s+long\s*:\s*([\d,]+)\s*tokens?\s*>\s*[\d,]+/i,
  // OpenAI / OpenRouter: "However, your messages resulted in 45000 tokens" / "you requested about 45000 tokens"
  /(?:messages\s+resulted\s+in|you\s+requested(?:\s+about)?)\s*([\d,]+)\s*tokens?/i,
  // OpenAI-compatible: "Input length (265330) exceeds model's maximum context length (262144)"
  /input\s+length\s*\(?\s*([\d,]+)\s*\)?\s*(?:tokens?\s*)?exceeds/i,
  // Google: "The input token count (1196265) exceeds the maximum"
  /input\s+token\s+count\s*\(\s*([\d,]+)\s*\)\s*exceeds/i,
  // xAI: "maximum prompt length is 131072 but the request contains 537812 tokens"
  /request\s+contains\s*([\d,]+)\s*tokens?/i,
  // Together: "The input (50000 tokens) is longer than the model's context length"
  /input\s*\(\s*([\d,]+)\s*tokens?\s*\)\s*is\s+longer/i,
  // Copilot: "prompt token count of 50000 exceeds the limit"
  /prompt\s+token\s+count\s+of\s*([\d,]+)\s*exceeds/i,
  // Kimi: "exceeded model token limit: 131072 (requested: 150000)"
  /requested\s*:\s*([\d,]+)/i,
  // DS4 / Mistral: "Prompt has 50000 tokens, but..." / "Prompt contains 50000 tokens"
  /prompt\s+(?:has|contains)\s*([\d,]+)\s*tokens?/i,
];

const CONTEXT_LEARN_SCALE = 0.85;

interface LearnedContextState {
  lastSuccessTokens?: number;
  /** 首次学习前目录里的窗口：学习只会调低，不会超过它 */
  declaredContextWindow?: number;
  learnedContextWindow?: number;
}

const textOnlyModels = new Set<string>();
const explicitContextWindows = new Map<string, number>();
const learnedContextStates = new Map<string, LearnedContextState>();

function modelKey(provider: string, modelId: string): string {
  return `${provider}\0${modelId}`;
}

export function resetModelContextCompatForTests(): void {
  textOnlyModels.clear();
  explicitContextWindows.clear();
  learnedContextStates.clear();
}

export function isImageRejectionError(errorMessage: string | undefined): boolean {
  if (!errorMessage) return false;
  if (IMAGE_SIZE_ONLY_PATTERN.test(errorMessage) || IMAGE_SPECIFIC_PATTERN.test(errorMessage)) {
    return false;
  }
  return IMAGE_REJECTION_PATTERNS.some((pattern) => pattern.test(errorMessage));
}

export function rememberTextOnlyModel(provider: string, modelId: string): void {
  textOnlyModels.add(modelKey(provider, modelId));
}

export function isRememberedTextOnlyModel(provider: string, modelId: string): boolean {
  return textOnlyModels.has(modelKey(provider, modelId));
}

export function setExplicitModelContextWindow(
  provider: string,
  modelId: string,
  contextWindow: number
): void {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return;
  explicitContextWindows.set(modelKey(provider, modelId), Math.floor(contextWindow));
}

export function clearExplicitModelContextWindow(provider: string, modelId: string): void {
  explicitContextWindows.delete(modelKey(provider, modelId));
}

export function getExplicitModelContextWindow(
  provider: string,
  modelId: string
): number | undefined {
  return explicitContextWindows.get(modelKey(provider, modelId));
}

export function getLearnedContextWindow(provider: string, modelId: string): number | undefined {
  return learnedContextStates.get(modelKey(provider, modelId))?.learnedContextWindow;
}

export function getLastSuccessfulContextTokens(
  provider: string,
  modelId: string
): number | undefined {
  return learnedContextStates.get(modelKey(provider, modelId))?.lastSuccessTokens;
}

export function recordModelContextSuccess(
  provider: string,
  modelId: string,
  inputTokens: number
): void {
  if (!Number.isFinite(inputTokens) || inputTokens <= 0) return;
  const tokens = Math.floor(inputTokens);
  const key = modelKey(provider, modelId);
  const state = learnedContextStates.get(key) ?? {};
  state.lastSuccessTokens = Math.max(state.lastSuccessTokens ?? 0, tokens);
  if (state.learnedContextWindow !== undefined && tokens > state.learnedContextWindow) {
    state.learnedContextWindow = tokens;
  }
  learnedContextStates.set(key, state);
}

/**
 * Learn effective context window from a context-length rejection (`rejectedSize * 0.85`,
 * floored by last known successful size, never above the declared window). Explicit user-configured context windows are
 * always honored and never overridden by auto-learning.
 */
export function recordModelContextRejection(
  provider: string,
  modelId: string,
  rejectedSize: number,
  declaredContextWindow?: number
): number | undefined {
  const key = modelKey(provider, modelId);
  const explicit = explicitContextWindows.get(key);
  if (explicit !== undefined) return explicit;
  if (!Number.isFinite(rejectedSize) || rejectedSize <= 0) {
    return learnedContextStates.get(key)?.learnedContextWindow;
  }
  const state = learnedContextStates.get(key) ?? {};
  if (declaredContextWindow) state.declaredContextWindow ??= declaredContextWindow;
  const floor = state.lastSuccessTokens ?? 0;
  const scaled = Math.floor(rejectedSize * CONTEXT_LEARN_SCALE);
  const candidate = Math.max(1, scaled, floor);
  const next =
    state.learnedContextWindow !== undefined
      ? Math.max(1, Math.min(state.learnedContextWindow, candidate), floor)
      : candidate;
  state.learnedContextWindow = Math.min(next, state.declaredContextWindow ?? next);
  learnedContextStates.set(key, state);
  return state.learnedContextWindow;
}

export function getEffectiveContextWindow(
  model: Pick<Model<Api>, 'provider' | 'id' | 'contextWindow'>
): number {
  const key = modelKey(model.provider, model.id);
  const explicit = explicitContextWindows.get(key);
  if (explicit !== undefined) return explicit;
  const learned = learnedContextStates.get(key)?.learnedContextWindow;
  if (learned !== undefined) return learned;
  return model.contextWindow;
}

export function extractRejectedContextTokens(errorMessage: string | undefined): number | undefined {
  if (!errorMessage) return undefined;
  for (const pattern of REJECTED_TOKENS_PATTERNS) {
    const match = pattern.exec(errorMessage);
    if (!match?.[1]) continue;
    const parsed = Number.parseInt(match[1].replace(/,/g, ''), 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

/** Lightweight UTF-8-ish token estimate (~4 chars/token) used as fallback when error text omits counts. */
export function estimateContextTokens(context: Context): number {
  let chars = context.systemPrompt?.length ?? 0;
  if (context.tools) {
    for (const tool of context.tools) {
      chars += (tool.name?.length ?? 0) + (tool.description?.length ?? 0);
      try {
        chars += JSON.stringify(tool.parameters ?? {}).length;
      } catch {
        // ignore unserializable schema
      }
    }
  }
  for (const msg of context.messages) {
    if (typeof msg.content === 'string') {
      chars += msg.content.length;
      continue;
    }
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        chars += block.text.length;
      } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
        chars += block.thinking.length;
      } else if (block.type === 'toolCall') {
        chars += block.name.length;
        try {
          chars += JSON.stringify(block.arguments ?? {}).length;
        } catch {
          // ignore
        }
      } else if (block.type === 'image') {
        chars += 4_800; // ~1200 tokens conservative baseline
      }
    }
  }
  return Math.max(1, Math.ceil(chars / 4));
}

function isImageBlock(
  block: unknown
): block is { type: 'image'; data?: string; mimeType?: string } {
  return Boolean(
    block && typeof block === 'object' && (block as { type?: unknown }).type === 'image'
  );
}

export function contextHasImages(context: Context): boolean {
  for (const message of context.messages) {
    if (
      (message.role === 'user' || message.role === 'toolResult') &&
      Array.isArray(message.content)
    ) {
      if (message.content.some(isImageBlock)) return true;
    }
  }
  return false;
}

export function stripImagesFromContext(context: Context): Context {
  let messages: Message[] | undefined;
  for (let i = 0; i < context.messages.length; i++) {
    const message = context.messages[i];
    if (
      !message ||
      (message.role !== 'user' && message.role !== 'toolResult') ||
      !Array.isArray(message.content)
    ) {
      continue;
    }
    if (!message.content.some(isImageBlock)) continue;
    const nextContent = message.content.map((block) =>
      isImageBlock(block) ? { type: 'text' as const, text: IMAGE_OMITTED_TEXT } : block
    );
    messages ??= [...context.messages];
    messages[i] = { ...message, content: nextContent } as Message;
  }
  return messages ? { ...context, messages } : context;
}

function modelWithoutImageInput(model: Model<Api>): Model<Api> {
  if (!Array.isArray(model.input) || !model.input.includes('image')) return model;
  const filtered = model.input.filter((modality) => modality !== 'image');
  return {
    ...model,
    input: filtered.length > 0 ? filtered : ['text'],
  };
}

function applyEffectiveContextWindow(
  runtime: ModelRuntime,
  model: Model<Api>,
  learnedWindow: number
): void {
  if (getExplicitModelContextWindow(model.provider, model.id) !== undefined) return;
  try {
    (model as { contextWindow: number }).contextWindow = learnedWindow;
  } catch {
    // Frozen model objects stay immutable
  }
  try {
    const getModel = (runtime as { getModel?: (p: string, id: string) => Model<Api> | undefined })
      .getModel;
    const registered =
      typeof getModel === 'function' ? getModel.call(runtime, model.provider, model.id) : undefined;
    if (registered && registered !== model) {
      (registered as { contextWindow: number }).contextWindow = learnedWindow;
    }
  } catch {
    // Ignore frozen catalog entries
  }
}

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
 * 部分 Responses 网关把输出预算截断报成 incomplete_details.reason = "length"，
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

function isAsyncIterableStream(
  value: unknown
): value is AssistantMessageEventStream & AsyncIterable<AssistantMessageEvent> {
  return Boolean(
    value &&
      typeof value === 'object' &&
      Symbol.asyncIterator in value &&
      typeof (value as AsyncIterable<AssistantMessageEvent>)[Symbol.asyncIterator] === 'function'
  );
}

function observeTerminalMessage(
  runtime: ModelRuntime,
  model: Model<Api>,
  context: Context,
  message: AssistantMessage
): void {
  if (message.stopReason === 'error') {
    if (isContextOverflow(message)) {
      // 没报 token 数的超限（413 字节上限、只说「太长」）学不到窗口：按字符估算对截图、中文会低估数倍，
      // 学成的过小窗口在进程内不会恢复，会话从此反复压缩
      const rejectedSize = extractRejectedContextTokens(message.errorMessage);
      if (rejectedSize === undefined) return;
      const learned = recordModelContextRejection(
        model.provider,
        model.id,
        rejectedSize,
        model.contextWindow
      );
      if (learned !== undefined) {
        applyEffectiveContextWindow(runtime, model, learned);
      }
    }
    return;
  }
  if (message.stopReason !== 'aborted') {
    const measured = (message.usage?.input ?? 0) + (message.usage?.cacheRead ?? 0);
    const successTokens = measured > 0 ? measured : estimateContextTokens(context);
    recordModelContextSuccess(model.provider, model.id, successTokens);
  }
}

function wrapCompatStream(
  runtime: ModelRuntime,
  original: StreamMethod,
  model: Model<Api>,
  context: Context,
  options: unknown,
  canRetryWithoutImages: boolean,
  firstStream: AssistantMessageEventStream
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();

  void (async () => {
    let emittedAny = false;
    let heldStart: AssistantMessageEvent | undefined;
    let finished = false;
    let retriedWithoutImages = false;

    const observe = (
      activeModel: Model<Api>,
      activeContext: Context,
      message: AssistantMessage
    ) => {
      observeTerminalMessage(runtime, activeModel, activeContext, message);
      // 去掉图片后真的走通了才记住，免得一次误判让后续所有会话都丢图
      if (
        retriedWithoutImages &&
        message.stopReason !== 'error' &&
        message.stopReason !== 'aborted'
      ) {
        rememberTextOnlyModel(activeModel.provider, activeModel.id);
      }
    };

    const flushHeldStart = () => {
      if (heldStart) {
        out.push(heldStart);
        heldStart = undefined;
      }
    };

    const pipe = async (
      stream: AssistantMessageEventStream,
      activeModel: Model<Api>,
      activeContext: Context,
      allowImageRetry: boolean
    ): Promise<void> => {
      for await (const event of stream) {
        if (allowImageRetry && !emittedAny && event.type === 'start') {
          heldStart = event;
          continue;
        }
        if (
          allowImageRetry &&
          !emittedAny &&
          event.type === 'error' &&
          isImageRejectionError(event.error.errorMessage)
        ) {
          heldStart = undefined;
          retriedWithoutImages = true;
          const textOnlyModel = modelWithoutImageInput(activeModel);
          const strippedContext = stripImagesFromContext(activeContext);
          const retryStream = original(textOnlyModel, strippedContext, options);
          await pipe(retryStream, textOnlyModel, strippedContext, false);
          return;
        }

        flushHeldStart();
        emittedAny = true;
        out.push(event);
        if (event.type === 'done') {
          observe(activeModel, activeContext, event.message);
          finished = true;
          out.end(event.message);
          return;
        }
        if (event.type === 'error') {
          observe(activeModel, activeContext, event.error);
          finished = true;
          out.end(event.error);
          return;
        }
      }

      if (!finished) {
        const final = await stream.result().catch(() => undefined);
        if (final) {
          if (
            allowImageRetry &&
            !emittedAny &&
            final.stopReason === 'error' &&
            isImageRejectionError(final.errorMessage)
          ) {
            heldStart = undefined;
            retriedWithoutImages = true;
            const textOnlyModel = modelWithoutImageInput(activeModel);
            const strippedContext = stripImagesFromContext(activeContext);
            const retryStream = original(textOnlyModel, strippedContext, options);
            await pipe(retryStream, textOnlyModel, strippedContext, false);
            return;
          }
          flushHeldStart();
          observe(activeModel, activeContext, final);
          finished = true;
          out.end(final);
        } else {
          flushHeldStart();
          finished = true;
          const fallback: AssistantMessage = {
            role: 'assistant',
            api: activeModel.api,
            provider: activeModel.provider,
            model: activeModel.id,
            content: [],
            timestamp: Date.now(),
            stopReason: 'error',
            errorMessage: 'LLM stream ended without a final response.',
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          };
          out.push({ type: 'error', reason: 'error', error: fallback });
          out.end(fallback);
        }
      }
    };

    try {
      await pipe(firstStream, model, context, canRetryWithoutImages);
    } catch (error) {
      flushHeldStart();
      if (!finished) {
        const message: AssistantMessage = {
          role: 'assistant',
          api: model.api,
          provider: model.provider,
          model: model.id,
          content: [],
          timestamp: Date.now(),
          stopReason: 'error',
          errorMessage: error instanceof Error ? error.message : String(error),
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        };
        observe(model, context, message);
        out.push({ type: 'error', reason: 'error', error: message });
        out.end(message);
      }
    }
  })();

  return out;
}

const installed = new WeakSet<ModelRuntime>();

/**
 * 保留已有 xAI Responses 的 signed reasoning + tool-call 文本槽兼容，但只作用于物理 Grok；
 * Responses 出口把非标准的 "length" 截断归一成 max_output_tokens（见 normalizeLengthStop）；
 * 同时提供图片拒绝自愈（记住 (provider, model) 为纯文本并自动剥图重试）与上下文窗口自学习。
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
    target[name] = (model, context, options) => {
      if (model.api === 'pi-virtual') {
        return original(model, context, options);
      }
      const hasImages = contextHasImages(context);
      const rememberedTextOnly = hasImages && isRememberedTextOnlyModel(model.provider, model.id);
      const effectiveModel = rememberedTextOnly ? modelWithoutImageInput(model) : model;
      const baseContext = rememberedTextOnly ? stripImagesFromContext(context) : context;
      const preparedContext = prepareContext(effectiveModel, baseContext);
      const preparedOptions = prepareOptions(effectiveModel, options);
      const stream = original(effectiveModel, preparedContext, preparedOptions);
      if (!isAsyncIterableStream(stream)) {
        return stream;
      }
      const canRetryWithoutImages = hasImages && !rememberedTextOnly;
      return wrapCompatStream(
        runtime,
        original,
        effectiveModel,
        preparedContext,
        preparedOptions,
        canRetryWithoutImages,
        stream
      );
    };
  }
}
