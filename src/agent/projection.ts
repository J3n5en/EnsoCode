import { parseApprovalReviewRecord } from '@shared/approvalReviewRecord';
import { pluginArtifactsFromToolDetails } from '@shared/extensionPlugins/artifacts';
import { PLUGIN_MESSAGE_TYPE, parsePluginMessageSource } from '@shared/extensionPlugins/protocol';
import { parsePluginToolName } from '@shared/extensionPlugins/toolName';
import {
  imageGenerationPreviewPaths,
  parseGeneratedImagePaths,
} from '@shared/imageGenerationResults';
import { parseMaskReport } from '@shared/privacyMask/report';
import { parseRtkToolStats } from '@shared/rtk';
import {
  isBackgroundTaskId,
  isStringArray,
  type ProjectedCodemodeCall,
  type ProjectedMessage,
  type ProjectedPart,
  parseShellFailure,
  type TodoItem,
} from '@shared/types/agent';
import { isDcgWarning } from '@shared/types/dcg';
import {
  PROJECTED_APPLY_PATCH_PATH_COUNT_LIMIT,
  PROJECTED_APPLY_PATCH_PATH_TEXT_LIMIT,
  PROJECTED_FILE_CHANGE_LIMIT,
  PROJECTED_FILE_HUNKS_LIMIT,
  PROJECTED_FILE_TEXT_LIMIT,
  type ProjectedApplyPatchOutcome,
  type ProjectedFileChange,
} from '@shared/types/fileChanges';

/** 渲染层单段文本上限。worker 里模型上下文仍是全文，只截投影。 */
export const PROJECTED_TEXT_LIMIT = PROJECTED_FILE_TEXT_LIMIT;
export { PROJECTED_FILE_CHANGE_LIMIT } from '@shared/types/fileChanges';

const TODO_STATUSES = ['pending', 'in_progress', 'completed'];

/** Hashline edit toolResult.details 的前后全文（白名单校验，脏数据丢弃） */
function projectEditDiff(
  value: unknown
): { oldText: string; newText: string; truncated?: true } | null {
  if (!isRecord(value) || typeof value.oldText !== 'string' || typeof value.diff !== 'string') {
    return null;
  }
  // 与 apply_patch 的 fileChange 一致：超限必须留标记，否则下游把预览当完整全文，大文件改动会静默消失
  const truncated =
    value.oldText.length > PROJECTED_TEXT_LIMIT || value.diff.length > PROJECTED_TEXT_LIMIT;
  return {
    oldText: capText(value.oldText),
    newText: capText(value.diff),
    ...(truncated ? { truncated: true as const } : {}),
  };
}

/** apply_patch details 的实际落盘操作；截断文本明确标记，禁止下游当完整快照。 */
export function projectFileChanges(value: unknown): ProjectedFileChange[] | null {
  if (
    !isRecord(value) ||
    value.kind !== 'apply_patch' ||
    (value.status !== 'success' && value.status !== 'partial' && value.status !== 'failed') ||
    !Array.isArray(value.fileChanges)
  ) {
    return null;
  }
  return value.fileChanges.slice(0, PROJECTED_FILE_CHANGE_LIMIT).flatMap((item) => {
    if (
      !isRecord(item) ||
      typeof item.path !== 'string' ||
      item.path.length === 0 ||
      item.path.length > PROJECTED_APPLY_PATCH_PATH_TEXT_LIMIT ||
      typeof item.oldText !== 'string' ||
      typeof item.newText !== 'string' ||
      (item.type !== 'add' && item.type !== 'update' && item.type !== 'delete')
    ) {
      return [];
    }
    const truncated =
      item.oldText.length > PROJECTED_TEXT_LIMIT || item.newText.length > PROJECTED_TEXT_LIMIT;
    const hunks = item.type === 'update' ? projectHunks(item.hunks) : undefined;
    return [
      {
        path: item.path,
        oldText: capText(item.oldText),
        newText: capText(item.newText),
        type: item.type,
        ...(truncated ? { truncated: true as const } : {}),
        ...(hunks ? { hunks } : {}),
      },
    ];
  });
}

const NO_NEWLINE_LINE = '\\ No newline at end of file';

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isHunkLine(line: string): boolean {
  if (line === NO_NEWLINE_LINE) return true;
  const prefix = line[0];
  return prefix === ' ' || prefix === '-' || prefix === '+';
}

/** 任一字段不合法或超过字符上限就整组丢弃，不留半份 hunks。 */
function projectHunks(value: unknown): ProjectedFileChange['hunks'] {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  let chars = 0;
  const hunks: NonNullable<ProjectedFileChange['hunks']> = [];
  for (const item of value) {
    if (
      !isRecord(item) ||
      !isNonNegativeInteger(item.oldStart) ||
      !isNonNegativeInteger(item.oldLines) ||
      !isNonNegativeInteger(item.newStart) ||
      !isNonNegativeInteger(item.newLines) ||
      !Array.isArray(item.lines)
    ) {
      return undefined;
    }
    const lines: string[] = [];
    for (const line of item.lines) {
      if (typeof line !== 'string' || !isHunkLine(line)) return undefined;
      chars += line.length;
      if (chars > PROJECTED_FILE_HUNKS_LIMIT) return undefined;
      lines.push(line);
    }
    hunks.push({
      oldStart: item.oldStart,
      oldLines: item.oldLines,
      newStart: item.newStart,
      newLines: item.newLines,
      lines,
    });
  }
  return hunks;
}

function projectApplyPatchOutcome(
  value: unknown,
  fileChanges: ProjectedFileChange[]
): ProjectedApplyPatchOutcome | null {
  if (
    !isRecord(value) ||
    value.kind !== 'apply_patch' ||
    (value.status !== 'success' && value.status !== 'partial' && value.status !== 'failed')
  ) {
    return null;
  }
  const lists = [value.applied, value.failed, value.unattempted, value.uncertain];
  if (
    lists.some(
      (list) =>
        !Array.isArray(list) ||
        list.some(
          (path) =>
            typeof path !== 'string' ||
            path.length === 0 ||
            path.length > PROJECTED_APPLY_PATCH_PATH_TEXT_LIMIT
        )
    )
  ) {
    return null;
  }
  const [applied, failed, unattempted, uncertain] = lists as string[][];
  const allPaths = [...applied, ...failed, ...unattempted, ...uncertain];
  if (
    allPaths.length > PROJECTED_APPLY_PATCH_PATH_COUNT_LIMIT ||
    new Set(allPaths).size !== allPaths.length ||
    applied.length !== fileChanges.length ||
    applied.some((path, index) => path !== fileChanges[index]?.path)
  ) {
    return null;
  }
  const error = typeof value.error === 'string' && value.error.length > 0 ? value.error : null;
  const input = typeof value.input === 'string' && value.input.length > 0 ? value.input : null;
  if (
    (value.status === 'success' &&
      (error !== null ||
        input !== null ||
        failed.length > 0 ||
        unattempted.length > 0 ||
        uncertain.length > 0)) ||
    (value.status === 'partial' && (applied.length === 0 || error === null)) ||
    (value.status === 'failed' && (applied.length > 0 || error === null))
  ) {
    return null;
  }
  const errorTruncated = error !== null && error.length > PROJECTED_TEXT_LIMIT;
  const inputTruncated = input !== null && input.length > PROJECTED_TEXT_LIMIT;
  return {
    status: value.status,
    applied: [...applied],
    failed: [...failed],
    unattempted: [...unattempted],
    uncertain: [...uncertain],
    ...(error !== null ? { error: capText(error) } : {}),
    ...(errorTruncated ? { errorTruncated: true as const } : {}),
    ...(input !== null ? { input: capText(input) } : {}),
    ...(inputTruncated ? { inputTruncated: true as const } : {}),
  };
}

/** todo 工具 toolResult.details 的清单快照（白名单校验，脏数据丢弃）；收口事件也用它 */
export function projectTodos(value: unknown): TodoItem[] | null {
  if (!isRecord(value) || !Array.isArray(value.todos)) return null;
  const todos = value.todos.filter(
    (item): item is TodoItem =>
      isRecord(item) &&
      typeof item.content === 'string' &&
      TODO_STATUSES.includes(item.status as string)
  );
  return todos.map((item) => ({ content: item.content, status: item.status }));
}

/**
 * 把 pi 的 AgentMessage 投影为渲染层可见的白名单结构。
 * 白名单克隆同时承担脱敏：未列出的字段（provider 原始数据等）不会出 worker。
 * 脏输入返回 null，不抛。
 */
export function projectMessage(value: unknown): ProjectedMessage | null {
  if (!isRecord(value) || typeof value.role !== 'string') return null;

  const projected: ProjectedMessage = {
    role: value.role,
    content: projectContent(value.content),
  };
  if (value.role === 'user' && typeof value.entryId === 'string' && value.entryId.trim()) {
    projected.entryId = value.entryId;
  }
  if (typeof value.messageId === 'string' && value.messageId.trim()) {
    projected.messageId = value.messageId;
  }
  if (typeof value.toolName === 'string') projected.toolName = value.toolName;
  if (typeof value.toolCallId === 'string') projected.toolCallId = value.toolCallId;
  if (typeof value.isError === 'boolean') projected.isError = value.isError;
  if (value.role === 'toolResult') {
    const images =
      value.toolName === 'ImageGen'
        ? imageGenerationPreviewPaths(
            projected.content
              .flatMap((part) => (part.type === 'text' ? [part.text] : []))
              .join('\n')
          )
        : value.toolName === 'codemode' && isRecord(value.details)
          ? parseGeneratedImagePaths(value.details.generatedImages)
          : null;
    if (images?.length) projected.generatedImages = images;
  }
  if (typeof value.stopReason === 'string') projected.stopReason = value.stopReason;
  if (typeof value.errorMessage === 'string') projected.errorMessage = value.errorMessage;
  if (typeof value.timestamp === 'number') projected.timestamp = value.timestamp;
  if (value.role === 'assistant' && typeof value.model === 'string') projected.model = value.model;
  if (value.role === 'assistant' && value.restartResumed === true) projected.restartResumed = true;
  if (value.role === 'assistant' && value.privacyMask !== undefined) {
    const privacyMask = parseMaskReport(value.privacyMask);
    if (privacyMask) projected.privacyMask = privacyMask;
  }
  if (value.role === 'custom' && value.customType === PLUGIN_MESSAGE_TYPE) {
    const source = parsePluginMessageSource(value.details);
    if (source) projected.pluginSource = source;
  }
  if (value.role === 'compactionSummary') {
    // pi 的 compaction 消息用 summary 字段而不是 content
    if (typeof value.summary === 'string') {
      projected.content = [{ type: 'text', text: capText(value.summary) }];
    }
    if (typeof value.tokensBefore === 'number') projected.tokensBefore = value.tokensBefore;
    if (value.fromHook === true) projected.verified = true;
    if (value.compactionSource === 'memory') projected.memory = true;
  }
  const usage = projectUsage(value.usage);
  if (usage) projected.usage = usage;
  if (typeof value.ttft === 'number') projected.ttft = value.ttft;
  if (typeof value.duration === 'number') projected.duration = value.duration;
  if (
    value.role === 'toolResult' &&
    ['bash', 'powershell', 'task_output'].includes(String(value.toolName)) &&
    isRecord(value.details)
  ) {
    const rtk = parseRtkToolStats(value.details.rtk);
    if (rtk) projected.rtk = rtk;
  }
  if (
    value.role === 'toolResult' &&
    (value.toolName === 'bash' || value.toolName === 'powershell') &&
    isRecord(value.details) &&
    isBackgroundTaskId(value.details.backgroundTaskId)
  ) {
    projected.backgroundTaskId = value.details.backgroundTaskId;
  }
  if (
    value.role === 'toolResult' &&
    (value.toolName === 'bash' || value.toolName === 'powershell') &&
    isRecord(value.details)
  ) {
    const shellFailure = parseShellFailure(value.details.shellFailure);
    if (shellFailure) projected.shellFailure = shellFailure;
    if (isDcgWarning(value.details.dcgWarning)) projected.dcgWarning = value.details.dcgWarning;
  }
  if (
    value.role === 'toolResult' &&
    typeof value.toolName === 'string' &&
    parsePluginToolName(value.toolName)
  ) {
    const artifacts = pluginArtifactsFromToolDetails(value.details);
    if (artifacts.length > 0) projected.pluginArtifacts = artifacts;
  }
  if (value.role === 'toolResult' && isRecord(value.details)) {
    const approvalReview = parseApprovalReviewRecord(value.details.approvalReview);
    if (approvalReview) projected.approvalReview = approvalReview;
  }
  if (value.role === 'toolResult' && value.toolName === 'todo') {
    const todos = projectTodos(value.details);
    if (todos) projected.todos = todos;
  }
  if (value.role === 'toolResult' && value.toolName === 'edit') {
    const editDiff = projectEditDiff(value.details);
    if (editDiff) projected.editDiff = editDiff;
  }
  if (value.role === 'toolResult' && value.toolName === 'apply_patch') {
    const fileChanges = projectFileChanges(value.details);
    if (fileChanges) {
      projected.fileChanges = fileChanges;
      const applyPatchOutcome = projectApplyPatchOutcome(value.details, fileChanges);
      if (applyPatchOutcome) projected.applyPatchOutcome = applyPatchOutcome;
    }
  }
  if (value.role === 'toolResult' && value.toolName === 'codemode' && isRecord(value.details)) {
    const calls = projectCodemodeCalls(value.details.calls);
    if (calls) projected.codemodeCalls = calls;
    if (isStringArray(value.details.memoryDiffIds))
      projected.memoryDiffIds = value.details.memoryDiffIds;
  }
  if (value.role === 'toolResult' && value.toolName === 'subagent' && isRecord(value.details)) {
    const details = value.details as { modelId?: unknown; outputTokens?: unknown; steps?: unknown };
    projected.subagentMeta = {
      ...(typeof details.modelId === 'string' ? { modelId: details.modelId } : {}),
      ...(typeof details.outputTokens === 'number' ? { outputTokens: details.outputTokens } : {}),
      ...(typeof details.steps === 'number' ? { steps: details.steps } : {}),
    };
  }
  return projected;
}

/** 只保留四个 token 计数与费用合计；价格未知时 pi 记 0，视为没有费用 */
function projectUsage(value: unknown): ProjectedMessage['usage'] | null {
  if (!isRecord(value)) return null;
  const num = (key: string): number =>
    typeof value[key] === 'number' ? (value[key] as number) : 0;
  const cost = isRecord(value.cost) ? value.cost.total : undefined;
  return {
    input: num('input'),
    output: num('output'),
    cacheRead: num('cacheRead'),
    cacheWrite: num('cacheWrite'),
    ...(typeof cost === 'number' && Number.isFinite(cost) && cost > 0 ? { cost } : {}),
  };
}

function projectContent(content: unknown): ProjectedPart[] {
  // user 消息的 content 可以是纯字符串
  if (typeof content === 'string') return [{ type: 'text', text: capText(content) }];
  if (!Array.isArray(content)) return [];
  return content.map(projectPart);
}

function projectPart(part: unknown): ProjectedPart {
  if (!isRecord(part)) return { type: 'unknown' };
  switch (part.type) {
    case 'text':
      return { type: 'text', text: capText(typeof part.text === 'string' ? part.text : '') };
    case 'thinking':
      return {
        type: 'thinking',
        text: capText(typeof part.thinking === 'string' ? part.thinking : ''),
      };
    case 'toolCall': {
      const projected: ProjectedPart = {
        type: 'toolCall',
        id: typeof part.id === 'string' ? part.id : '',
        name: typeof part.name === 'string' ? part.name : '',
      };
      if ('arguments' in part) {
        const cloned = structuredCloneSafe(part.arguments);
        if (projected.name === 'submit_plan' && isRecord(cloned)) {
          if (typeof cloned.title === 'string') cloned.title = cloned.title.trim();
          if (typeof cloned.plan === 'string') cloned.plan = cloned.plan.trim();
        }
        projected.arguments = capJson(cloned);
      }
      return projected;
    }
    case 'image':
      if (typeof part.data === 'string' && typeof part.mimeType === 'string') {
        return { type: 'image', data: part.data, mimeType: part.mimeType };
      }
      return { type: 'unknown' };
    default:
      return { type: 'unknown' };
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function capText(text: string): string {
  return text.length <= PROJECTED_TEXT_LIMIT ? text : `${text.slice(0, PROJECTED_TEXT_LIMIT)}\n…`;
}

function capJson(value: unknown): unknown {
  if (typeof value === 'string') return capText(value);
  if (Array.isArray(value)) return value.map(capJson);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) out[key] = capJson(nested);
    return out;
  }
  return value;
}

/** 断开与源对象的引用；不可序列化的参数收敛为 undefined */
function structuredCloneSafe(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

/** pi codemode details.calls → 时间线摘要；args 是预览，取常见路径类字段做 summary */
function projectCodemodeCalls(raw: unknown): ProjectedCodemodeCall[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const calls = raw.flatMap((entry): ProjectedCodemodeCall[] => {
    if (!isRecord(entry) || typeof entry.name !== 'string' || !entry.name) return [];
    const args = isRecord(entry.args) ? entry.args : undefined;
    const hint = args?.path ?? args?.command ?? args?.pattern ?? args?.query;
    return [
      {
        name: entry.name,
        ok: entry.status === 'ok',
        ...(entry.status !== 'ok' && typeof entry.error === 'string' ? { error: entry.error } : {}),
        ...(entry.status === 'cancelled' && typeof entry.error !== 'string'
          ? { error: 'cancelled' }
          : {}),
        ...(typeof hint === 'string' && hint ? { summary: hint.slice(0, 80) } : {}),
      },
    ];
  });
  return calls.length > 0 ? calls : undefined;
}
