import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { isSignedOutError } from '@shared/agy/catalog';
import {
  AGY_API_ID,
  AGY_DEFAULT_MODEL_ID,
  AGY_DEFAULT_MODEL_NAME,
  AGY_PLACEHOLDER_API_KEY,
  AGY_PROVIDER_ID,
  AGY_PROVIDER_NAME,
} from '@shared/agy/constants';
import type { AgyModelOption } from '@shared/agy/types';
import {
  createEventStream,
  emptyUsage,
  type PiAssistantMessage,
  type PiContext,
  type PiModel,
  type PiStreamOptions,
  type PiTextContent,
  type PiThinkingContent,
  type PiToolCall,
  type PiUsage,
  type ProviderConfigInput,
} from '@shared/providers/piProviderTypes';
import type { ThinkingLevel } from '@shared/types/agent';
import { AgyRpcError } from './connection';
import type { AgyTurnUsage } from './protocol';
import { getAgyBridge } from './sessionBridge';
import { getAgyWorkerConfig } from './workerConfig';

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const DEFAULT_CONTEXT_WINDOW = 1_000_000;
const CLAUDE_46_CONTEXT_WINDOW = 250_000;
const GPT_OSS_CONTEXT_WINDOW = 131_072;
const MAX_TOKENS = 64_000;

export function estimateAgyContextWindow(modelId: string): number {
  const lower = modelId.toLowerCase();
  if (lower.includes('gpt-oss')) return GPT_OSS_CONTEXT_WINDOW;
  if (lower.includes('claude') && (lower.includes('4-6') || lower.includes('4.6'))) {
    return CLAUDE_46_CONTEXT_WINDOW;
  }
  return DEFAULT_CONTEXT_WINDOW;
}

export function isAgyModel(model: { provider?: string; api?: string }): boolean {
  return model.provider === AGY_PROVIDER_ID || model.api === AGY_API_ID;
}

export function agyCatalog(models: readonly AgyModelOption[]): AgyModelOption[] {
  const list = models.filter((model) => model.id);
  if (list.some((model) => model.id === AGY_DEFAULT_MODEL_ID)) return list;
  return [{ id: AGY_DEFAULT_MODEL_ID, name: AGY_DEFAULT_MODEL_NAME }, ...list];
}

/** 为 agy 模型声明扩展思考档（xhigh / max），避免 pi clampThinkingLevel 把 xhigh 静默压成 high。 */
function agyThinkingLevelMap(
  levels: readonly ThinkingLevel[] | undefined,
  isDefault: boolean
): Record<string, string | null | undefined> | undefined {
  const map: Record<string, string | null | undefined> = {};
  // 老缓存尚未落盘 thinkingLevels 时不提前钳死 xhigh，由 agy 会话按实时 thought_level 做 nearestThinking 对齐
  if (isDefault || !levels || levels.includes('xhigh')) map.xhigh = 'xhigh';
  if (levels?.includes('max')) map.max = 'max';
  return Object.keys(map).length > 0 ? map : undefined;
}

export function agyProviderConfig(models: readonly AgyModelOption[] = []): ProviderConfigInput {
  return {
    name: AGY_PROVIDER_NAME,
    api: AGY_API_ID,
    baseUrl: 'http://agy-cli.invalid',
    apiKey: AGY_PLACEHOLDER_API_KEY,
    models: agyCatalog(models).map((model) => ({
      ...(() => {
        const thinkingLevelMap = agyThinkingLevelMap(
          model.thinkingLevels,
          model.id === AGY_DEFAULT_MODEL_ID
        );
        return {
          id: model.id,
          name: model.name,
          api: AGY_API_ID,
          reasoning: true,
          ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
          input: ['text', 'image'] as ('text' | 'image')[],
          cost: ZERO_COST,
          contextWindow: estimateAgyContextWindow(model.id),
          maxTokens: MAX_TOKENS,
        };
      })(),
    })),
    streamSimple: streamAgy,
  };
}

export function registerAgyProvider(
  runtime: ModelRuntime,
  models: readonly AgyModelOption[] = getAgyWorkerConfig().models,
  extraModelId?: string
): void {
  const catalog = agyCatalog(models);
  if (extraModelId && !catalog.some((model) => model.id === extraModelId)) {
    catalog.push({ id: extraModelId, name: extraModelId });
  }
  runtime.registerProvider(AGY_PROVIDER_ID, agyProviderConfig(catalog));
}

export function streamAgy(model: PiModel, context: PiContext, options?: PiStreamOptions) {
  const stream = createEventStream();
  const output: PiAssistantMessage = {
    role: 'assistant',
    content: [],
    api: AGY_API_ID,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: 'pending',
    timestamp: Date.now(),
  };
  void (async () => {
    try {
      const bridge = getAgyBridge();
      // 只有会话的 agent 循环请求绑了桥；压缩、摘要和会话外的 complete 都到不了 agy
      if (!bridge) {
        throw new Error(
          'agy only serves chat turns of an attached session; compaction and summary requests are not sent to agy'
        );
      }
      stream.push({ type: 'start', partial: output });
      const result = await bridge.runTurn({
        messages: context.messages,
        modelId: model.id,
        modelLabel: model.name || model.id,
        signal: options?.signal,
        onText: (delta) => appendText(stream, output, delta),
        onThinking: (delta) => appendThinking(stream, output, delta),
        onTool: (tool) => appendToolCall(stream, output, tool),
      });
      endBlocks(stream, output);
      if (
        typeof result.contextWindow === 'number' &&
        Number.isFinite(result.contextWindow) &&
        result.contextWindow > 0
      ) {
        model.contextWindow = result.contextWindow;
      }
      output.usage = agyUsage(result.usage);
      if (result.stopReason === 'aborted' || result.stopReason === 'error') {
        output.stopReason = result.stopReason;
        output.errorMessage = result.stopReason === 'aborted' ? 'aborted' : 'agy turn failed';
        stream.push({ type: 'error', reason: result.stopReason, error: output });
      } else {
        output.stopReason = result.stopReason === 'length' ? 'length' : 'stop';
        stream.push({
          type: 'done',
          reason: output.stopReason,
          message: output,
        });
      }
      stream.end();
    } catch (error) {
      output.stopReason = options?.signal?.aborted ? 'aborted' : 'error';
      output.errorMessage = agyErrorMessage(error);
      stream.push({
        type: 'error',
        reason: output.stopReason as 'aborted' | 'error',
        error: output,
      });
      stream.end();
    }
  })();
  return stream;
}

function agyUsage(usage: AgyTurnUsage): PiUsage {
  return {
    ...emptyUsage(),
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.totalTokens,
    ...(usage.contextTokens !== undefined ? { contextTokens: usage.contextTokens } : {}),
  };
}

const CONTENT_SAFETY_RE = /\bA response attempt was blocked by content safety filters\b/i;
const NO_CAPACITY_RE = /\bNo capacity available for model\s+([^\s)]+)/i;

function agyErrorMessage(error: unknown): string {
  if (error instanceof AgyRpcError && isSignedOutError(error.code, error.message)) {
    return 'agy is not signed in. Run agy in a terminal to sign in, then detect again.';
  }
  const raw = error instanceof Error ? error.message : String(error);
  const capMatch = NO_CAPACITY_RE.exec(raw);
  if (capMatch?.[1]) {
    return `Antigravity model capacity temporarily unavailable for ${capMatch[1]} (503). Retry in a moment or switch models.\n${raw}`;
  }
  if (CONTENT_SAFETY_RE.test(raw)) {
    return `Antigravity blocked the response due to Google content safety filters.\n${raw}`;
  }
  return raw;
}

function appendText(
  stream: ReturnType<typeof createEventStream>,
  output: PiAssistantMessage,
  delta: string
) {
  let block = output.content.at(-1);
  if (block?.type !== 'text') {
    block = { type: 'text', text: '' };
    output.content.push(block);
    stream.push({ type: 'text_start', contentIndex: output.content.length - 1, partial: output });
  }
  (block as PiTextContent).text += delta;
  stream.push({
    type: 'text_delta',
    contentIndex: output.content.indexOf(block),
    delta,
    partial: output,
  });
}

function appendThinking(
  stream: ReturnType<typeof createEventStream>,
  output: PiAssistantMessage,
  delta: string
) {
  let block = output.content.at(-1);
  if (block?.type !== 'thinking') {
    block = { type: 'thinking', thinking: '' };
    output.content.push(block);
    stream.push({
      type: 'thinking_start',
      contentIndex: output.content.length - 1,
      partial: output,
    });
  }
  (block as PiThinkingContent).thinking += delta;
  stream.push({
    type: 'thinking_delta',
    contentIndex: output.content.indexOf(block),
    delta,
    partial: output,
  });
}

/** agy 已执行的工具：toolCall 进正在流的消息让卡片实时出现；message_end 时由 bridge 拆出去。 */
function appendToolCall(
  stream: ReturnType<typeof createEventStream>,
  output: PiAssistantMessage,
  tool: { id: string; name: string; args: Record<string, unknown> }
) {
  const toolCall: PiToolCall = {
    type: 'toolCall',
    id: tool.id,
    name: tool.name,
    arguments: tool.args as PiToolCall['arguments'],
  };
  output.content.push(toolCall);
  const contentIndex = output.content.length - 1;
  stream.push({ type: 'toolcall_start', contentIndex, partial: output });
  stream.push({ type: 'toolcall_end', contentIndex, toolCall, partial: output });
}

function endBlocks(stream: ReturnType<typeof createEventStream>, output: PiAssistantMessage) {
  for (const block of output.content) {
    const contentIndex = output.content.indexOf(block);
    if (block.type === 'text') {
      stream.push({ type: 'text_end', contentIndex, content: block.text, partial: output });
    } else if (block.type === 'thinking') {
      stream.push({
        type: 'thinking_end',
        contentIndex,
        content: block.thinking,
        partial: output,
      });
    }
  }
}
