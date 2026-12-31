import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { TodoItem } from '@shared/types/agent';
import type { WorkingStateStore, WorkingStateUpdate } from './workingState';

const STATUSES = ['pending', 'in_progress', 'completed'] as const;

/** 整表替换语义（Claude Code TodoWrite）：渲染层只需读最后一条 todo toolResult */
const PARAMETERS = {
  type: 'object',
  properties: {
    todos: {
      type: 'array',
      description:
        'The full updated todo list (replaces the previous list entirely). Omit to keep the current list when only updating goal or note.',
      items: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Task description' },
          status: { type: 'string', enum: [...STATUSES] },
        },
        required: ['content', 'status'],
      },
    },
    goal: {
      type: 'string',
      description: 'Working state objective (replaces previous; empty clears).',
    },
    note: {
      type: 'string',
      description: 'Short durable fact, blocker, or verification status (empty clears).',
    },
  },
} as unknown as ToolDefinition['parameters'];

const isTodo = (value: unknown): value is TodoItem =>
  Boolean(value) &&
  typeof value === 'object' &&
  typeof (value as TodoItem).content === 'string' &&
  STATUSES.includes((value as TodoItem).status);

const formatTodos = (todos: TodoItem[]) =>
  todos
    .map(
      (todo) =>
        `[${todo.status === 'completed' ? 'x' : todo.status === 'in_progress' ? '~' : ' '}] ${todo.content}`
    )
    .join('\n');

export const TODO_STALE_TOOL_CALLS = 12;

/**
 * 清单有未完成项、且自上次 todo 起已过 threshold 次工具调用（含 todo 自身）时产出提醒；
 * take() 由 SystemReminderRegistry 在每次工具调用后调用；提醒后仍未更新则间隔翻倍退避。
 */
export class TodoStaleReminder {
  private todos: TodoItem[] = [];
  private calls = 0;
  private nextAt: number;

  constructor(private readonly threshold = TODO_STALE_TOOL_CALLS) {
    this.nextAt = threshold;
  }

  update(todos: TodoItem[]): void {
    this.todos = todos;
    this.calls = 0;
    this.nextAt = this.threshold;
  }

  take(): string[] {
    if (!this.todos.some((todo) => todo.status !== 'completed')) return [];
    this.calls += 1;
    if (this.calls <= this.nextAt) return [];
    this.nextAt = this.calls * 2;
    return [
      `The todo list has not been updated in the last ${this.calls} tool calls. ` +
        'If a step has finished, call todo now: mark it completed and the next step in_progress. ' +
        'If the plan changed, revise the list; if it no longer applies, clear it. ' +
        'Do not mention this reminder to the user.\n\n' +
        `Current list:\n${formatTodos(this.todos)}`,
    ];
  }
}

/**
 * 会话内任务清单工具。状态随 toolResult.details 写进会话 jsonl——
 * resume/branch 时读最后一条 todo toolResult 即为当前状态，无需外部存储。
 * 传入 workingState 时同时镜像 todos 并接受可选的 goal/note，写入常驻的 working state sidecar。
 */
export function createTodoTool(
  onUpdate?: (todos: TodoItem[]) => void,
  workingState?: WorkingStateStore
): ToolDefinition {
  return {
    name: 'todo',
    label: 'Todo',
    description:
      'Update the task list for the current session. Pass the FULL list every time (it replaces the previous one). ' +
      'Use for multi-step tasks: mark the current step in_progress (only one at a time), completed steps completed. ' +
      'Call it again as soon as each step finishes (mark it completed and the next one in_progress); ' +
      'never batch several steps into one update or leave the list stale while working. ' +
      'Revise the list right away when the plan changes. ' +
      'Skip it for trivial single-step requests. ' +
      'Pass goal/note to keep the pinned working state sidecar current across compaction; todos sync automatically.',
    promptSnippet:
      'todo: track multi-step work and pinned working state (goal/note); update as steps finish',
    promptGuidelines: [
      'Call todo as soon as each step finishes (mark it completed and the next one in_progress); do not wait until the end or batch several steps into one update.',
      'Before the final response, make sure the todo list reflects reality: finished steps completed, abandoned steps removed.',
      'Keep the working state current through todo: set goal for the objective and note for durable facts, blockers, or verification status.',
    ],
    parameters: PARAMETERS,
    async execute(_toolCallId, params) {
      const record = (params && typeof params === 'object' ? params : {}) as Record<
        string,
        unknown
      >;
      const raw = record.todos;
      const providedTodos = Array.isArray(raw) ? raw.filter(isTodo) : undefined;
      const todos =
        providedTodos ?? (raw !== undefined ? [] : (workingState?.getState().todos ?? []));
      const goal = typeof record.goal === 'string' ? record.goal : undefined;
      const note = typeof record.note === 'string' ? record.note : undefined;
      onUpdate?.(todos);
      if (workingState) {
        const update: WorkingStateUpdate = { todos };
        if (goal !== undefined) update.goal = goal;
        if (note !== undefined) update.note = note;
        workingState.update(update);
      }
      const done = todos.filter((todo) => todo.status === 'completed').length;
      const stateNote = goal !== undefined || note !== undefined ? '\nWorking state updated.' : '';
      return {
        content: [
          {
            type: 'text',
            text:
              (todos.length > 0
                ? `Todos (${done}/${todos.length} done):\n${formatTodos(todos)}`
                : 'Todo list cleared') + stateNote,
          },
        ],
        details: { todos },
      };
    },
  };
}
