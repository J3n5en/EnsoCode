import type { convertToLlm } from '@earendil-works/pi-coding-agent';

/** pi-agent-core 不是直接依赖，从 convertToLlm 的入参反推消息类型。 */
export type AgentMessage = Parameters<typeof convertToLlm>[0][number];

export interface CompactBranchEntry {
  id?: string;
  type?: string;
  message?: {
    role?: string;
    content?: unknown;
    toolCallId?: string;
    tool_call_id?: string;
    usage?: {
      totalTokens?: number;
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      contextTokens?: number;
    };
    stopReason?: string;
  };
}

export interface CompactFacts {
  goal: string;
  constraints: string[];
  errors: string[];
  /** 所有提及的路径 */
  files: string[];
  readFiles: string[];
  modifiedFiles: string[];
  completedTodos: string[];
  activeTodos: string[];
  openLoops: string[];
}

export interface FileOpsLike {
  read: Iterable<string>;
  written: Iterable<string>;
  edited: Iterable<string>;
}

export interface CompactSummaryModelRef {
  provider: string;
  id: string;
}

export interface NativeCompactionCapabilityStore {
  isUnavailable(endpoint: string, modelId: string): boolean;
  markUnavailable(endpoint: string, modelId: string, status: number, reason?: string): void;
}

export interface NativeCompactionOptions {
  /** 是否启用原生 compaction 端点尝试（默认 false，不改变现有默认压缩链路） */
  enabled?: boolean;
  /** 可选自定义 fetch（便于测试或代理注入） */
  fetch?: typeof fetch;
  /** 可选端点/模型不可用记忆表（默认使用模块级共享缓存） */
  capabilityCache?: NativeCompactionCapabilityStore;
}

export interface EnsoCompactOptions {
  mode?: 'auto' | 'fast' | 'balanced' | 'thorough';
  summaryModel?: CompactSummaryModelRef | null;
  /** 可选：优先尝试 Anthropic compaction / OpenAI /responses/compact 并在 400/404/422 时记忆不可用并回退 */
  nativeCompaction?: boolean | NativeCompactionOptions;
}
