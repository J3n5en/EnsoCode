import type { InlineExtension } from '@earendil-works/pi-coding-agent';

/**
 * 输出撞上模型输出上限或服务商中途截断工具调用后的恢复层。
 * - 纯文本在模型输出上限处被截断：保留半截并引导模型直接续写；
 * - 工具调用撞上模型输出上限：引导模型拆分成更小的调用；
 * - 工具调用在未达上限时被服务商中途截断（如流提前终止、不完整参数 JSON）：
 *   引导拆分重试最多 2 次，仍失败则明确汇报服务商截断并停止继续重试。
 */
export const OUTPUT_LIMIT_RECOVERY_ATTEMPTS = 3;
export const PROVIDER_TRUNCATION_SPLIT_ATTEMPTS = 2;

export const OUTPUT_LIMIT_RESUME =
  'Output token limit hit. Resume directly — no apology, no recap of what you were doing. ' +
  'Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.';
export const OUTPUT_LIMIT_SPLIT =
  'Your previous response hit the output token limit, so its tool calls were not executed. ' +
  'Do NOT re-issue the same large call: split the content — write a skeleton or the first part, ' +
  'then add the remaining sections with incremental edits.';
export const PROVIDER_TRUNCATION_SPLIT =
  'Your previous tool call was truncated mid-stream by the provider before completing, so it could not be executed. ' +
  'Do NOT re-issue the same large call: split the operation into smaller incremental tool calls.';
export const PROVIDER_TRUNCATION_REPORT =
  'The model provider repeatedly truncated tool-call output mid-stream even after splitting attempts. ' +
  'Stopping automatic retries so you can inspect the provider limit or break the task into smaller steps.';

const CUSTOM_TYPE = 'output-limit-recovery';

const PROVIDER_CUTOFF_ERROR_PATTERN =
  /ended without a final response|unexpected end of|premature(?:ly)?\s*(?:close|end|terminat)|stream\s*(?:closed|ended|cut\s*off|truncat|interrupted|aborted\s+unexpectedly)|truncat|incomplete\s*(?:response|stream|json|tool)/i;

export type OutputLimitRecoveryAction =
  | 'resume'
  | 'split'
  | 'provider-split'
  | 'provider-truncation-report';

export interface OutputLimitRecoveryInput {
  outcome: string;
  stopReason: string | undefined;
  outputTokens: number | undefined;
  modelMaxTokens: number | undefined;
  toolResultCount: number;
  attempts: number;
  /** 连续服务商中途截断拆分已尝试次数 */
  providerTruncationAttempts?: number;
  /** assistant 回复中是否包含工具调用块 */
  hasToolCall?: boolean;
  /** assistant 回复中是否存在参数残缺/解析失败的工具调用 */
  hasTruncatedToolCall?: boolean;
  /** 异常结束时的错误文案（用于识别中途断流） */
  errorMessage?: string;
}

export function isProviderCutoffError(errorMessage: string | undefined): boolean {
  if (!errorMessage) return false;
  return PROVIDER_CUTOFF_ERROR_PATTERN.test(errorMessage);
}

interface AssistantLike {
  stopReason?: string;
  errorMessage?: string;
  usage?: { output?: number };
  content?: unknown;
}

function inspectToolCalls(message: AssistantLike): {
  hasToolCall: boolean;
  hasTruncatedToolCall: boolean;
} {
  if (!Array.isArray(message.content)) {
    return { hasToolCall: false, hasTruncatedToolCall: false };
  }
  let hasToolCall = false;
  let hasTruncatedToolCall = false;
  for (const block of message.content) {
    if (!block || typeof block !== 'object') continue;
    const record = block as { type?: unknown; argumentsError?: unknown };
    if (record.type !== 'toolCall') continue;
    hasToolCall = true;
    if (typeof record.argumentsError === 'string' && record.argumentsError.length > 0) {
      hasTruncatedToolCall = true;
    }
  }
  return { hasToolCall, hasTruncatedToolCall };
}

export function outputLimitRecovery(
  input: OutputLimitRecoveryInput
): OutputLimitRecoveryAction | undefined {
  const providerAttempts = input.providerTruncationAttempts ?? 0;
  const hasToolContext = input.toolResultCount > 0 || input.hasToolCall === true;
  const hitModelMaxTokens =
    input.stopReason === 'length' &&
    (input.modelMaxTokens === undefined ||
      input.outputTokens === undefined ||
      input.outputTokens >= input.modelMaxTokens);

  // 1. 撞上模型最大输出上限（max_tokens）
  if (input.outcome === 'completed' && hitModelMaxTokens) {
    if (input.attempts >= OUTPUT_LIMIT_RECOVERY_ATTEMPTS) return undefined;
    return hasToolContext ? 'split' : 'resume';
  }

  // 2. 服务商在未达模型上限时中途截断工具调用
  const cutOffBelowMaxTokens =
    input.outcome === 'completed' &&
    input.stopReason === 'length' &&
    !hitModelMaxTokens &&
    hasToolContext;
  const truncatedArguments =
    input.outcome === 'completed' &&
    input.stopReason !== 'aborted' &&
    input.hasTruncatedToolCall === true;
  const cutOffMidStreamError =
    input.outcome === 'error' &&
    input.stopReason === 'error' &&
    hasToolContext &&
    isProviderCutoffError(input.errorMessage);

  if (cutOffBelowMaxTokens || truncatedArguments || cutOffMidStreamError) {
    if (providerAttempts < PROVIDER_TRUNCATION_SPLIT_ATTEMPTS) {
      return 'provider-split';
    }
    return 'provider-truncation-report';
  }

  return undefined;
}

export const outputLimitRecoveryExtension: InlineExtension = {
  name: 'output-limit-recovery',
  hidden: true,
  factory: (pi) => {
    let attempts = 0;
    let providerTruncationAttempts = 0;
    pi.on('agent_start', () => {
      attempts = 0;
      providerTruncationAttempts = 0;
    });
    pi.on('turn_end', (event, ctx) => {
      const message = event.message as AssistantLike;
      const { hasToolCall, hasTruncatedToolCall } = inspectToolCalls(message);
      const action = outputLimitRecovery({
        outcome: event.outcome,
        stopReason: message.stopReason,
        outputTokens: message.usage?.output,
        modelMaxTokens: ctx.model?.maxTokens,
        toolResultCount: event.toolResults.length,
        attempts,
        providerTruncationAttempts,
        hasToolCall,
        hasTruncatedToolCall,
        errorMessage: message.errorMessage,
      });
      if (!action) {
        if (event.outcome === 'completed' && !hasTruncatedToolCall) {
          providerTruncationAttempts = 0;
        }
        return;
      }

      if (action === 'provider-split') {
        providerTruncationAttempts++;
        const entries = [
          ...event.entries,
          {
            type: 'custom_message' as const,
            customType: CUSTOM_TYPE,
            content: PROVIDER_TRUNCATION_SPLIT,
            display: false,
          },
        ];
        return event.toolResults.length === 0 ? { entries, continue: true } : { entries };
      }

      if (action === 'provider-truncation-report') {
        const entries = [
          ...event.entries,
          {
            type: 'custom_message' as const,
            customType: CUSTOM_TYPE,
            content: PROVIDER_TRUNCATION_REPORT,
            display: true,
          },
        ];
        // 有 toolResults 时 agent-loop 会因 hasMoreToolCalls 继续下一轮，须主动中断避免死循环
        if (event.toolResults.length > 0) {
          ctx.abort();
        }
        return { entries, continue: false };
      }

      attempts++;
      const entries = [
        ...event.entries,
        {
          type: 'custom_message' as const,
          customType: CUSTOM_TYPE,
          content: action === 'resume' ? OUTPUT_LIMIT_RESUME : OUTPUT_LIMIT_SPLIT,
          display: false,
        },
      ];
      return action === 'resume' ? { entries, continue: true } : { entries };
    });
  },
};
