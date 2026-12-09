import type { ApprovalKind, ApprovalOutcome, ProtectedActionCategory } from './types/agent';

/** 追加写的审批判定日志（相对 ENSO_AGENT_DATA_DIR）：这一次是谁批的、批的哪个工具 */
export const APPROVAL_DECISIONS_LOG = 'approval-decisions.log';

/** 这一次是谁批的：代审模型 / 真人 / 无人值守下的自动拒绝 / 宿主收尾（切档重判放行、取消、中止） */
export const APPROVAL_DECIDERS = ['reviewer', 'human', 'auto-reject', 'system'] as const;
export type ApprovalDecider = (typeof APPROVAL_DECIDERS)[number];

/** 判定类别：受保护动作类别；mandatory = 逐次强制确认的插件工具；none = 普通操作 */
export type ApprovalDecisionCategory = ProtectedActionCategory | 'mandatory' | 'none';

export interface ApprovalDecisionLogEntry {
  requestId?: string;
  tool: string;
  kind: ApprovalKind;
  category: ApprovalDecisionCategory;
  decider: ApprovalDecider;
  verdict: ApprovalOutcome;
}

const TOOL_MAX = 120;

/**
 * 一行判定：只写谁批的、批的哪个工具、判定类别与结果。命令原文、文件路径与参数一概不写，
 * 写入点还会再统一脱敏一次。
 */
export function formatApprovalDecision(entry: ApprovalDecisionLogEntry): string {
  // 工具名可能来自插件：压掉空白，避免把一行日志拆成两行
  const tool = entry.tool.replace(/\s+/g, '_').slice(0, TOOL_MAX);
  return [
    'approval',
    ...(entry.requestId ? [`request=${entry.requestId}`] : []),
    `tool=${tool}`,
    `kind=${entry.kind}`,
    `category=${entry.category}`,
    `decider=${entry.decider}`,
    `verdict=${entry.verdict}`,
  ].join(' ');
}
