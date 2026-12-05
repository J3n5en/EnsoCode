import { SILENCE_TURN_TOOL } from '@shared/secretary/silence';
import { isSecretaryOp, type SecretaryOp } from '@shared/secretary/tools';

/**
 * 秘书 op 里只读的部分：Main 读处理器表（readers.ts SecretaryReadHandlers）加上
 * 其余只查不改的 list/view 类 op。新增 op 默认不在这里，按副作用处理（回放只记录不执行）。
 */
export const READ_ONLY_SECRETARY_OPS: ReadonlySet<SecretaryOp> = new Set<SecretaryOp>([
  'project_list',
  'project_info',
  'model_list',
  'preset_list',
  'board_snapshot',
  'repo_status',
  'repo_diff',
  'session_list',
  'claims_list',
  'threads_list',
  'session_read',
  'history_search',
  'session_tasks',
  'session_activity',
  'session_stats',
  'session_queue_list',
  'image_view',
  'cleanup_list',
  'todo_list',
  'schedule_list',
  'trigger_list',
  'tool_list',
  'tool_read',
  'secretary_list',
  'github_pr_list',
  'github_pr_view',
]);

/** worker 本地的只读内置工具（turnDiscard.ts READ_ONLY_TOOLS 中秘书可见的部分 + 记忆读取） */
export const READ_ONLY_BUILTIN_TOOLS: ReadonlySet<string> = new Set([
  'web_search',
  'web_fetch',
  'memory_read',
  'memory_search',
  'session_search',
  'transcript_list',
  'transcript_read',
  'skill_read',
]);

export type ToolKind = 'decision' | 'read' | 'effect';

/**
 * silence_turn 是决策；只读工具回放录制结果；其余（含 ask_user、memory_write）一律按副作用打桩。
 * 插件工具看清单里的 readOnly 声明（extraReadOnly），没声明的按副作用。
 */
export function classifyTool(name: string, extraReadOnly?: ReadonlySet<string>): ToolKind {
  if (name === SILENCE_TURN_TOOL) return 'decision';
  if (isSecretaryOp(name)) return READ_ONLY_SECRETARY_OPS.has(name) ? 'read' : 'effect';
  if (READ_ONLY_BUILTIN_TOOLS.has(name) || extraReadOnly?.has(name)) return 'read';
  return 'effect';
}
