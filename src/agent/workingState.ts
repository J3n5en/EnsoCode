import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import type { TodoItem } from '@shared/types/agent';
import { injectResumeHintIntoContext } from './compactContinuity';
import type { AgentMessage } from './ensoCompact/types';

/** 会话 jsonl custom entry 类型：working state sidecar 的唯一权威持久化 */
export const WORKING_STATE_ENTRY = 'enso-working-state';
export const WORKING_STATE_VERSION = 1 as const;

/**
 * 每轮常驻的小型状态的预算：保留「几百 token」上限，避免它自己变成新的上下文负担。
 * goal/note 与所有 todo 内容合计不超过 800 字符，渲染标签另计。
 */
export const WORKING_STATE_LIMITS = {
  goal: 160,
  note: 240,
  content: 800,
  todos: 10,
  todoItem: 100,
} as const;

export type WorkingStateTodoStatus = TodoItem['status'];

export interface WorkingState {
  v: typeof WORKING_STATE_VERSION;
  goal: string;
  note: string;
  todos: TodoItem[];
}

export interface WorkingStateUpdate {
  goal?: string;
  note?: string;
  todos?: TodoItem[];
}

const TODO_STATUSES = new Set<string>(['pending', 'in_progress', 'completed']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function emptyWorkingState(): WorkingState {
  return { v: WORKING_STATE_VERSION, goal: '', note: '', todos: [] };
}

function cleanText(value: string): string {
  let filtered = '';
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) {
      filtered += ch;
    }
  }
  return filtered
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function prefixWithinUnits(value: string, limit: number): string {
  if (value.length <= limit) return value;
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > limit) break;
    out += ch;
  }
  return out;
}

function clipText(value: string, max: number): string {
  if (value.length <= max) return value;
  if (max <= 1) return prefixWithinUnits(value, Math.max(0, max));
  return `${prefixWithinUnits(value, max - 1).trimEnd()}…`;
}

function normalizeTodos(value: unknown): TodoItem[] {
  if (!Array.isArray(value)) return [];
  const todos: TodoItem[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    if (typeof item.content !== 'string' || typeof item.status !== 'string') continue;
    if (!TODO_STATUSES.has(item.status)) continue;
    const content = cleanText(item.content);
    if (!content) continue;
    todos.push({ content, status: item.status as WorkingStateTodoStatus });
    if (todos.length >= WORKING_STATE_LIMITS.todos) break;
  }
  return todos;
}

/**
 * 边界收窄 + 预算截断：所有写入与从 jsonl 恢复的数据都经过这里。
 * 总内容预算按 goal -> note -> todo 顺序分配，超出部分截断或丢弃。
 */
export function normalizeWorkingState(input: {
  goal?: unknown;
  note?: unknown;
  todos?: unknown;
}): WorkingState {
  const goal = clipText(
    cleanText(typeof input.goal === 'string' ? input.goal : ''),
    WORKING_STATE_LIMITS.goal
  );
  const note = clipText(
    cleanText(typeof input.note === 'string' ? input.note : ''),
    WORKING_STATE_LIMITS.note
  );
  let remaining = Math.max(0, WORKING_STATE_LIMITS.content - goal.length - note.length);
  const todos: TodoItem[] = [];
  for (const todo of normalizeTodos(input.todos)) {
    if (remaining <= 0) break;
    const content = clipText(todo.content, Math.min(WORKING_STATE_LIMITS.todoItem, remaining));
    if (!content) break;
    todos.push({ content, status: todo.status });
    remaining -= content.length;
  }
  return { v: WORKING_STATE_VERSION, goal, note, todos };
}

export function parseWorkingState(value: unknown): WorkingState | null {
  if (!isRecord(value)) return null;
  if (value.v !== WORKING_STATE_VERSION) return null;
  if (typeof value.goal !== 'string' || typeof value.note !== 'string') return null;
  if (!Array.isArray(value.todos)) return null;
  return normalizeWorkingState({ goal: value.goal, note: value.note, todos: value.todos });
}

export function sameWorkingState(a: WorkingState, b: WorkingState): boolean {
  if (a.goal !== b.goal || a.note !== b.note || a.todos.length !== b.todos.length) return false;
  for (let i = 0; i < a.todos.length; i++) {
    if (a.todos[i]?.content !== b.todos[i]?.content || a.todos[i]?.status !== b.todos[i]?.status)
      return false;
  }
  return true;
}

function escapeBlockText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const TODO_MARK: Record<WorkingStateTodoStatus, string> = {
  pending: '[ ]',
  in_progress: '[~]',
  completed: '[x]',
};

/** 渲染为每轮注入的小块；模型文本已转义，不能闭合 <working_state> 标签 */
export function renderWorkingState(state: WorkingState): string {
  const lines: string[] = [];
  if (state.goal) lines.push(`Goal: ${escapeBlockText(state.goal)}`);
  if (state.note) lines.push(`Note: ${escapeBlockText(state.note)}`);
  if (state.todos.length > 0) {
    lines.push('Todo:');
    for (const todo of state.todos) {
      lines.push(`${TODO_MARK[todo.status]} ${escapeBlockText(todo.content)}`);
    }
  }
  if (lines.length === 0) return '';
  return `<working_state>\n${lines.join('\n')}\n</working_state>`;
}

function legacyTodoResult(entry: Record<string, unknown>): unknown[] | undefined {
  if (entry.type !== 'message' || !isRecord(entry.message)) return undefined;
  const message = entry.message;
  if (message.role !== 'toolResult' || message.toolName !== 'todo') return undefined;
  if (!isRecord(message.details) || !Array.isArray(message.details.todos)) return undefined;
  return message.details.todos;
}

function validTodos(value: unknown): TodoItem[] {
  if (!Array.isArray(value)) return [];
  const todos: TodoItem[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    if (typeof item.content !== 'string' || typeof item.status !== 'string') continue;
    if (!TODO_STATUSES.has(item.status)) continue;
    todos.push({ content: item.content, status: item.status as WorkingStateTodoStatus });
  }
  return todos;
}

/** 分支里最后一份完整清单（toolResult 原样优先，其次是 sidecar 镜像），不受预算裁剪 */
function hydrateCurrentTodos(entries: readonly unknown[]): TodoItem[] | undefined {
  let current: TodoItem[] | undefined;
  for (const raw of entries) {
    if (!isRecord(raw)) continue;
    if (raw.type === 'custom' && raw.customType === WORKING_STATE_ENTRY) {
      const parsed = parseWorkingState(raw.data);
      if (parsed) current = parsed.todos;
      continue;
    }
    const legacy = legacyTodoResult(raw);
    if (legacy) current = validTodos(legacy);
  }
  return current;
}

/**
 * 从分支条目恢复 working state：
 * 1. 以最后一条合法 working state custom entry 为准；
 * 2. 旧会话没有 sidecar 时，回退到最后一条 todo toolResult 的 details.todos，旧行为不丢。
 */
export function hydrateWorkingState(entries: readonly unknown[]): WorkingState {
  let current: WorkingState | null = null;
  let legacyTodos: unknown[] | undefined;
  for (const raw of entries) {
    if (!isRecord(raw)) continue;
    if (raw.type === 'custom' && raw.customType === WORKING_STATE_ENTRY) {
      const parsed = parseWorkingState(raw.data);
      if (parsed) current = parsed;
      continue;
    }
    const todos = legacyTodoResult(raw);
    if (todos) legacyTodos = todos;
  }
  if (current) return current;
  if (legacyTodos) return normalizeWorkingState({ todos: legacyTodos });
  return emptyWorkingState();
}

export class WorkingStateStore {
  private state: WorkingState = emptyWorkingState();
  private todos: TodoItem[] = [];
  private persist?: (state: WorkingState) => void;

  getState(): WorkingState {
    return this.state;
  }

  /** 完整当前清单（不受 sidecar 预算裁剪）：省略 todos 时供 todo 工具保留原清单 */
  currentTodos(): TodoItem[] {
    return this.todos;
  }

  setPersistHandler(handler: ((state: WorkingState) => void) | undefined): void {
    this.persist = handler;
  }

  /** 打开会话、恢复分支或树导航时从会话条目重建；不写回 */
  hydrate(entries: readonly unknown[]): void {
    this.state = hydrateWorkingState(entries);
    this.todos = hydrateCurrentTodos(entries) ?? this.state.todos;
  }

  update(partial: WorkingStateUpdate): WorkingState {
    const sourceTodos = partial.todos !== undefined ? partial.todos : this.todos;
    const next = normalizeWorkingState({
      goal: partial.goal !== undefined ? partial.goal : this.state.goal,
      note: partial.note !== undefined ? partial.note : this.state.note,
      todos: sourceTodos,
    });
    this.todos = sourceTodos;
    if (sameWorkingState(next, this.state)) return this.state;
    this.state = next;
    try {
      this.persist?.(next);
    } catch {
      // 侧车持久化失败不阻断工具调用；内存状态仍服务本轮注入
    }
    return this.state;
  }

  render(): string {
    return renderWorkingState(this.state);
  }
}

export interface WorkingStateExtensionOptions {
  now?: () => number;
}

/**
 * 每轮请求前把当前 working state 作为临时 system-reminder 挂在消息尾部：
 * 不改 system prompt、不写入历史，历史前缀保持逐字节稳定；压缩丢弃旧轮后仍由 sidecar 继续注入。
 */
export function createWorkingStateExtension(
  store: WorkingStateStore,
  options: WorkingStateExtensionOptions = {}
): InlineExtension {
  const now = options.now ?? Date.now;
  return {
    name: 'working-state',
    hidden: true,
    factory: (pi) => {
      pi.on('context', (event) => {
        const block = store.render();
        if (!block) return;
        const messages = injectResumeHintIntoContext(
          event.messages as unknown as AgentMessage[],
          block,
          now
        );
        return { messages: messages as unknown as typeof event.messages };
      });
      pi.on('session_tree', (_event, ctx) => {
        try {
          store.hydrate(ctx.sessionManager?.getBranch?.() ?? []);
        } catch {
          // 读取分支失败时保留当前内存状态
        }
      });
    },
  };
}
