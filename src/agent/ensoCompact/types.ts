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

export interface ExtractedIdentifiers {
  paths: string[];
  branches: string[];
  commits: string[];
  urls: string[];
  errorCodes: string[];
  ports: string[];
  symbols: string[];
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
  /** 扩展提取的关键标识符（分支、提交哈希、URL、错误码、端口、路径、关键符号），有界（默认上限 200） */
  identifiers?: string[];
  /** 按类别分组的提取结果，便于缺口审计与诊断 */
  extractedIdentifiers?: ExtractedIdentifiers;
}

export interface GapAuditItem {
  kind: 'constraint' | 'identifier' | 'active_todo' | 'modified_file';
  value: string;
}

export interface GapAuditOptions {
  /** 原始待压缩文本；提供时校验候选遗漏确有原文依据 */
  sourceText?: string;
  /** 可选反证判断：返回 true 表示该项已在后续轮次被推翻或解决，无需补回 */
  isRefuted?: (item: GapAuditItem) => boolean;
  /** 补回标识符的上限，避免摘要膨胀 */
  maxOmittedIdentifiers?: number;
}

export interface GapAuditResult {
  omittedConstraints: string[];
  omittedIdentifiers: string[];
  omittedActiveTodos: string[];
  omittedModifiedFiles: string[];
  hasGaps: boolean;
}

/** 兼容 ToolOutputBudget.write 的最小接口，复用 enso-artifact:// 存储而不修改 toolOutputBudget.ts */
export interface ArtifactStore {
  write(id: string, text: string): string;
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

export interface EnsoCompactOptions {
  mode?: 'auto' | 'fast' | 'balanced' | 'thorough';
  summaryModel?: CompactSummaryModelRef | null;
  artifactStore?: ArtifactStore | (() => ArtifactStore | undefined);
}
