import { isReadOnlyCommand } from '@shared/readOnlyCommand';

export type ToolRunCategory = 'read' | 'write' | 'subagent' | 'other';

export type ToolRunState = 'running' | 'reviewing' | 'ok' | 'error';

export interface ToolRunEntry {
  /** 稳定标识（如 TimelineItem.key 或 toolCallId） */
  id?: string;
  /** 工具名称 */
  name: string;
  /** 摘要文本（部分场景下 bash 命令也在 summary 中） */
  summary?: string;
  /** 执行状态 */
  state?: ToolRunState;
  /** 可选原始命令文本 */
  command?: string;
}

export interface ClassifyToolRunOptions {
  /**
   * 是否允许将经 isReadOnlyCommand 校验为纯只读的 bash/shell 命令归为只读类。
   * 默认 false：bash 始终按文件写入/副作用执行类独立成行。
   */
  treatReadOnlyBashAsRead?: boolean;
}

export interface GroupToolRunsOptions extends ClassifyToolRunOptions {
  /** 连续只读工具达到该数量才合并为可折叠组，默认 2 */
  minReadGroupSize?: number;
}

export type GroupedToolRun<T extends ToolRunEntry = ToolRunEntry> =
  | {
      kind: 'read-group';
      id: string;
      category: 'read';
      items: T[];
      state: ToolRunState;
      defaultCollapsed: boolean;
    }
  | {
      kind: 'single';
      id: string;
      category: ToolRunCategory;
      item: T;
    };

export interface ReadGroupSummary {
  count: number;
  toolCounts: Array<{ name: string; count: number }>;
}

const SUBAGENT_EXACT_NAMES = new Set([
  'subagent',
  'coworker',
  'workflow',
  'spawn_agent',
  'stop_agent',
  'dismiss_agent',
  'resume_agent',
  'wait_agent',
  'task_stop',
  'task_output',
  'task_settle',
  'message_coworker',
  'message_main_agent',
]);

const SUBAGENT_PATTERN = /^(subagent|coworker|agent)_|_(subagent|coworker)$/;

const BASH_LIKE_NAMES = new Set(['bash', 'shell', 'terminal', 'run_command', 'sh', 'zsh']);

const WRITE_EXACT_NAMES = new Set([
  'edit',
  'write',
  'apply_patch',
  'patch',
  'exec',
  'codemode',
  'delete',
  'remove',
  'rm',
  'mv',
  'mkdir',
  'memory_write',
  'memory_delete',
  'memory_capture',
  'memory_crystallize',
  ...BASH_LIKE_NAMES,
]);

const WRITE_SUFFIX_PATTERN = /_(write|edit|delete|remove|create|update|patch|save)$/;

const READ_EXACT_NAMES = new Set([
  'read',
  'read_file',
  'view_file',
  'cat',
  'grep',
  'grep_search',
  'ripgrep',
  'rg',
  'find',
  'find_by_name',
  'glob',
  'ls',
  'list_dir',
  'list_files',
  'search',
  'code_search',
  'file_search',
  'tool_search',
  'web_search',
  'web_fetch',
  'memory_read',
  'memory_search',
  'recall',
  'session_search',
  'transcript_list',
  'transcript_read',
  'reminder_list',
  'stat',
  'tree',
]);

const READ_AFFIX_PATTERN =
  /^(read|list|find|grep|search|get|fetch|view)_|_(read|search|list|find|grep|get|fetch|view)$/;

function normalizeToolName(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * 将工具调用分类为只读（read）、文件写入/执行（write）、子代理启停（subagent）或其它（other）。
 * 优先级：subagent > write > read > other，保证未知或有副作用的工具不被误折叠。
 */
export function classifyToolRun(
  entryOrName: string | ToolRunEntry,
  options: ClassifyToolRunOptions = {}
): ToolRunCategory {
  const entry = typeof entryOrName === 'string' ? { name: entryOrName } : entryOrName;
  const normalized = normalizeToolName(entry.name);
  if (!normalized) return 'other';

  if (SUBAGENT_EXACT_NAMES.has(normalized) || SUBAGENT_PATTERN.test(normalized)) {
    return 'subagent';
  }

  if (BASH_LIKE_NAMES.has(normalized)) {
    if (options.treatReadOnlyBashAsRead) {
      const cmd = (entry.command ?? entry.summary ?? '').trim();
      if (cmd && isReadOnlyCommand(cmd)) return 'read';
    }
    return 'write';
  }

  if (WRITE_EXACT_NAMES.has(normalized) || WRITE_SUFFIX_PATTERN.test(normalized)) {
    return 'write';
  }

  if (READ_EXACT_NAMES.has(normalized) || READ_AFFIX_PATTERN.test(normalized)) {
    return 'read';
  }

  return 'other';
}

function aggregateReadGroupState(items: readonly ToolRunEntry[]): ToolRunState {
  if (items.some((item) => item.state === 'running')) return 'running';
  if (items.some((item) => item.state === 'reviewing')) return 'reviewing';
  if (items.some((item) => item.state === 'error')) return 'error';
  return 'ok';
}

function resolveEntryId(entry: ToolRunEntry, index: number): string {
  const trimmed = entry.id?.trim();
  return trimmed ? trimmed : `tool-${index}`;
}

/**
 * 将连续只读工具调用合并为可折叠组；文件写入、子代理启停与其它工具始终独立成行，
 * 并在所有情况下严格保留原始顺序。
 */
export function groupToolRuns<T extends ToolRunEntry>(
  items: readonly T[],
  options: GroupToolRunsOptions = {}
): GroupedToolRun<T>[] {
  const minReadGroupSize = Math.max(1, Math.floor(options.minReadGroupSize ?? 2));
  const result: GroupedToolRun<T>[] = [];
  let readBuffer: Array<{ item: T; index: number }> = [];

  const flushReadBuffer = () => {
    if (readBuffer.length === 0) return;
    if (readBuffer.length >= minReadGroupSize) {
      const groupItems = readBuffer.map((entry) => entry.item);
      const state = aggregateReadGroupState(groupItems);
      const first = readBuffer[0];
      result.push({
        kind: 'read-group',
        id: `read-group:${resolveEntryId(first.item, first.index)}`,
        category: 'read',
        items: groupItems,
        state,
        defaultCollapsed: state === 'ok',
      });
    } else {
      for (const entry of readBuffer) {
        result.push({
          kind: 'single',
          id: resolveEntryId(entry.item, entry.index),
          category: 'read',
          item: entry.item,
        });
      }
    }
    readBuffer = [];
  };

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const category = classifyToolRun(item, options);
    if (category === 'read') {
      readBuffer.push({ item, index });
      continue;
    }
    flushReadBuffer();
    result.push({
      kind: 'single',
      id: resolveEntryId(item, index),
      category,
      item,
    });
  }

  flushReadBuffer();
  return result;
}

/** 统计只读折叠组内各类工具的调用次数，按首次出现顺序返回 */
export function summarizeReadGroup(items: readonly ToolRunEntry[]): ReadGroupSummary {
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = item.name.trim() || 'unknown';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return {
    count: items.length,
    toolCounts: Array.from(counts.entries(), ([name, count]) => ({ name, count })),
  };
}
