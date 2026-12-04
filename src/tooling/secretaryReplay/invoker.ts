import { createHash } from 'node:crypto';
import { isSilentMarker } from '@shared/secretary/silence';
import type { InboundTurn } from '../secretaryAudit/types';
import { cacheKey, payloadHash, type ResponseCache } from './cache';
import type { ReplayContext } from './context';
import { stubResult, ToolReplayer } from './recorded';
import { classifyTool } from './toolKinds';
import type {
  CompleteFn,
  CompleteRequest,
  ReplayAssistantPart,
  ReplayDecision,
  ReplayMessage,
  ReplayToolCallPart,
  SampleResult,
  Split,
  ToolUse,
} from './types';

export interface InvokeOptions {
  complete: CompleteFn;
  cache: ResponseCache;
  /** 缓存键里的模型标识（modelClient 解析出的默认模型） */
  model: string;
  runId: string;
  /** 一个样本最多几次模型调用（只读工具回放、副作用桩之后都要再问一次模型） */
  maxModelCalls?: number;
  /**
   * true：调用了有副作用的工具就停（决策记为 act）。
   * 默认 false：副作用工具打桩后继续，直到模型写出最终文字或 silence_turn——
   * 「开口」与 P0 同口径（reaction speak），不因提前停下把「先建待办再告诉用户」算成没告诉。
   */
  stopOnEffect?: boolean;
  maxTokens?: number;
  softCapUsd: number;
  /** 缓存键用的载荷哈希；默认对载荷本身求 sha256，命令行传入「先脱敏再哈希」 */
  hashPayload?: (request: CompleteRequest) => string;
}

export const DEFAULT_MAX_MODEL_CALLS = 6;
export const SILENCED_RESULT = 'Silenced. Stop this turn now and do not write any other text.';

export function promptHashOf(context: Pick<ReplayContext, 'system' | 'tools'>): string {
  return createHash('sha256')
    .update(context.system)
    .update('\n')
    .update(JSON.stringify(context.tools))
    .digest('hex')
    .slice(0, 12);
}

function textOf(parts: readonly ReplayAssistantPart[]): string {
  return parts
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('')
    .trim();
}

export interface SampleInput {
  turn: InboundTurn;
  /** 工具回放用的此前回合（同成员，旧→新） */
  history: readonly InboundTurn[];
  context: ReplayContext;
  split: Split;
  kind: string;
  /** 插件清单声明 readOnly 的工具名：按只读回放录制 */
  readOnlyTools?: ReadonlySet<string>;
}

/** 宿主过滤在源头拦下的样本：不调模型，判为静默，成本 0 */
export function filteredResult(
  input: Omit<SampleInput, 'context' | 'history' | 'readOnlyTools'>
): SampleResult {
  return {
    key: input.turn.key,
    member: input.turn.member,
    kind: input.kind,
    split: input.split,
    filtered: true,
    decision: 'silent',
    finalText: '',
    tools: [],
    deviations: 0,
    stubCalls: 0,
    modelCalls: 0,
    cacheHits: 0,
    latencyMs: 0,
    costUsd: 0,
    usageCostUsd: 0,
    model: null,
    promptHash: '',
    stepCapHit: false,
    error: null,
  };
}

/**
 * 回放一个样本，跑到做出决策就停：
 * silence_turn → silent；不带工具调用的最终文字 → speak（只有静默标记时 silent）；
 * 没有文字：调过副作用工具 → act，否则 none。只读工具按录制结果回放后继续；
 * 副作用工具一律打桩（只记录、回 ok 形状，不执行），stopOnEffect 时立即以 act 结束。
 */
export async function runSample(input: SampleInput, options: InvokeOptions): Promise<SampleResult> {
  const maxCalls = options.maxModelCalls ?? DEFAULT_MAX_MODEL_CALLS;
  const hash = options.hashPayload ?? payloadHash;
  const replayer = new ToolReplayer(input.turn, input.history);
  const messages: ReplayMessage[] = [...input.context.messages];
  const tools: ToolUse[] = [];
  const result: SampleResult = {
    ...filteredResult(input),
    filtered: false,
    decision: 'none',
    model: options.model,
    promptHash: promptHashOf(input.context),
  };
  let acted = false;
  let decided: ReplayDecision | null = null;
  try {
    for (let step = 0; step < maxCalls && decided === null; step += 1) {
      const request: CompleteRequest = {
        system: input.context.system,
        messages: [...messages],
        tools: input.context.tools,
        purpose: 'replay',
        maxTokens: options.maxTokens ?? 2048,
        softCapUsd: options.softCapUsd,
        runId: options.runId,
      };
      const key = cacheKey({
        sampleKey: input.turn.key,
        step,
        promptHash: hash(request),
        model: options.model,
      });
      const cached = options.cache.get(key);
      let response = cached?.response;
      if (response) result.cacheHits += 1;
      else {
        response = await options.complete(request);
        options.cache.put({
          key,
          sampleKey: input.turn.key,
          step,
          promptHash: response.redactedPayloadHash ?? hash(request),
          model: options.model,
          savedAt: new Date().toISOString(),
          response,
        });
        result.costUsd += response.usage.cost;
      }
      result.modelCalls += 1;
      result.latencyMs += response.latencyMs;
      result.usageCostUsd += response.usage.cost;
      if (response.model) result.model = response.model;

      const parts = response.message.content.filter((part) => part.type !== 'thinking');
      const text = textOf(parts);
      const calls = parts.filter((part): part is ReplayToolCallPart => part.type === 'toolCall');
      if (calls.length === 0) {
        result.finalText = text;
        if (isSilentMarker(text)) decided = 'silent';
        else if (text) decided = 'speak';
        else decided = acted ? 'act' : 'none';
        break;
      }
      messages.push({ role: 'assistant', content: parts, timestamp: input.turn.tsMs });
      let silenced = false;
      let effectThisStep = false;
      for (const call of calls) {
        const kind = classifyTool(call.name, input.readOnlyTools);
        let resultText: string;
        let isError = false;
        if (kind === 'decision') {
          silenced = true;
          tools.push({ name: call.name, args: call.arguments, source: 'decision' });
          resultText = SILENCED_RESULT;
        } else if (kind === 'read') {
          const replayed = replayer.lookup(call.name, call.arguments);
          tools.push({ name: call.name, args: call.arguments, source: replayed.source });
          resultText = replayed.text;
          isError = replayed.isError;
        } else {
          result.stubCalls += 1;
          effectThisStep = true;
          tools.push({ name: call.name, args: call.arguments, source: 'stub' });
          resultText = stubResult(call.name);
        }
        messages.push({
          role: 'toolResult',
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: 'text', text: resultText }],
          isError,
          timestamp: input.turn.tsMs,
        });
      }
      if (effectThisStep) acted = true;
      if (silenced) {
        decided = 'silent';
      } else if (effectThisStep && options.stopOnEffect) {
        decided = 'act';
      }
      result.finalText = text;
    }
    if (decided === null) {
      result.stepCapHit = true;
      decided = acted ? 'act' : 'none';
    }
  } catch (error) {
    if (isFatal(error)) throw error;
    result.error = error instanceof Error ? error.message : String(error);
    decided = 'none';
  }
  result.decision = decided;
  result.tools = tools;
  result.deviations = replayer.deviations;
  return result;
}

/** 预算耗尽、本地模式拒发、模型配置缺失：整次运行都该停，不当成单个样本出错 */
export function isFatal(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'BudgetExceeded' ||
      error.name === 'LocalOnlyRefused' ||
      error.name === 'ModelConfigError')
  );
}
