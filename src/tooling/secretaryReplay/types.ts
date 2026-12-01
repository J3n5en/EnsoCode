/**
 * 决策回放（P2）内部类型。数据来自 secretaryAudit 的 InboundTurn；
 * 模型调用一律经 secretaryAudit/modelClient（脱敏 + 预算），这里只声明回放需要的最小形状。
 */
import type { InboundTurn } from '../secretaryAudit/types';

export type Split = 'dev' | 'test';

/** 回放里一个模型可见的工具：名字、描述、JSON schema */
export interface ReplayTool {
  name: string;
  description: string;
  parameters: unknown;
}

export interface ReplayTextPart {
  type: 'text';
  text: string;
}
export interface ReplayToolCallPart {
  type: 'toolCall';
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}
export interface ReplayThinkingPart {
  type: 'thinking';
  thinking: string;
}
export type ReplayAssistantPart = ReplayTextPart | ReplayToolCallPart | ReplayThinkingPart;

/** 与 pi-ai Message 同形（assistant 的 api/provider/model 由 modelClient 侧补齐或忽略） */
export type ReplayMessage =
  | { role: 'user'; content: string; timestamp: number }
  | {
      role: 'assistant';
      content: ReplayAssistantPart[];
      timestamp: number;
      api?: string;
      provider?: string;
      model?: string;
      usage?: unknown;
      stopReason?: string;
    }
  | {
      role: 'toolResult';
      toolCallId: string;
      toolName: string;
      content: ReplayTextPart[];
      isError: boolean;
      timestamp: number;
    };

export interface ReplayUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

export interface CompleteRequest {
  system: string;
  messages: ReplayMessage[];
  tools?: ReplayTool[];
  purpose: 'replay';
  maxTokens: number;
  softCapUsd: number;
  runId: string;
}

export interface CompleteResponse {
  message: { content: ReplayAssistantPart[]; stopReason?: string };
  usage: ReplayUsage;
  model: string;
  latencyMs: number;
  redactedPayloadHash?: string;
}

export type CompleteFn = (request: CompleteRequest) => Promise<CompleteResponse>;

/** 回放做出的决策：静默 / 开口（最终文字）/ 处理（调了有副作用的工具）/ 什么都没做 */
export type ReplayDecision = 'silent' | 'speak' | 'act' | 'none';

export type Binary = 'speak' | 'silent';

export interface ToolUse {
  name: string;
  args: unknown;
  /** read：命中录制；fallback：退回同名最近结果；missing：无录制；stub：副作用桩；decision：silence_turn */
  source: 'exact' | 'fallback' | 'missing' | 'stub' | 'decision';
}

export interface SampleResult {
  key: string;
  member: string;
  kind: string;
  split: Split;
  /** 宿主过滤开关在源头拦下：不调模型、判为静默、成本 0 */
  filtered: boolean;
  decision: ReplayDecision;
  finalText: string;
  tools: ToolUse[];
  deviations: number;
  stubCalls: number;
  modelCalls: number;
  cacheHits: number;
  /** 本样本模型耗时合计（缓存命中按录制时的耗时计，便于跨次对比） */
  latencyMs: number;
  /** 本样本实际花费（缓存命中为 0） */
  costUsd: number;
  /** 本样本按 usage 折算的成本（缓存命中也计，用于速度/成本分位数） */
  usageCostUsd: number;
  model: string | null;
  promptHash: string;
  stepCapHit: boolean;
  error: string | null;
}

/** 宿主过滤：返回 null 表示事件在源头被过滤（不会投给秘书） */
export type HostFilter = (turn: InboundTurn, history: InboundTurn[]) => InboundTurn | null;
