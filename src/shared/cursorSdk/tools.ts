/**
 * 只作用于 Pi 内存上下文观察窗口的伪工具在外部会话引擎里没有意义，其余 Enso 工具（读写、编辑、终端、
 * 浏览器、记忆、子代理、工作流、插件、外部 MCP）一律经 customTools 原样暴露给模型。
 */
const PI_CONTEXT_ONLY_TOOLS = new Set([
  'codemode',
  'task_output',
  'task_stop',
  'task_settle',
  'explore_mark',
  'explore_fold',
  'recall',
  'turn_discard',
  'turn_recall',
]);

const READ_ONLY_TOOLS = new Set([
  'read',
  'ls',
  'grep',
  'find',
  'web_search',
  'web_search_exa',
  'web_fetch',
  'image_view',
  'memory_search',
  'memory_read',
]);

export interface ExposableCursorSdkTool {
  name: string;
  description?: string;
  parameters?: unknown;
}

export interface CursorSdkToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
  };
}

export function isExposedToCursorSdk(name: string): boolean {
  return Boolean(name) && !PI_CONTEXT_ONLY_TOOLS.has(name);
}

function cleanInputSchema(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'object', properties: {} };
  }
  const cloned = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
  delete cloned.$schema;
  return { type: 'object', ...cloned };
}

export function buildCursorSdkToolSpecs(
  tools: readonly ExposableCursorSdkTool[]
): CursorSdkToolSpec[] {
  const seen = new Set<string>();
  const out: CursorSdkToolSpec[] = [];
  for (const tool of tools) {
    if (!tool?.name || !isExposedToCursorSdk(tool.name) || seen.has(tool.name)) continue;
    seen.add(tool.name);
    out.push({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: cleanInputSchema(tool.parameters),
      ...(READ_ONLY_TOOLS.has(tool.name) ? { annotations: { readOnlyHint: true } } : {}),
    });
  }
  return out;
}
