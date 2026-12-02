import {
  consecutiveDeferCount,
  makeSweepBatchId,
  TODO_SWEEP_MAX_DISPATCH,
  TODO_SWEEP_MAX_ITEMS,
  type TodoSweepReason,
  todoIdleDays,
  todoSweepCheck,
} from '@shared/secretary/todoExits';
import { wrapUntrusted } from '@shared/secretary/transcript';
import type { SecretaryTodo } from '@shared/types/secretary';
import { redactSecrets } from '../memory/distill';
import type { TodoStatus } from './todoLifecycle';

export interface SweepCandidate {
  todo: SecretaryTodo;
  phase: TodoStatus;
  priority: 1 | 2;
  reason: TodoSweepReason;
  idleDays: number;
  deferCount: number;
}

export interface SweepSelection {
  items: SweepCandidate[];
  overflow: number;
}

export function selectSweepTodos(
  todos: readonly SecretaryTodo[],
  phaseOf: (todo: SecretaryTodo) => TodoStatus,
  now: number
): SweepSelection {
  const candidates: SweepCandidate[] = [];
  for (const todo of todos) {
    const phase = phaseOf(todo);
    const check = todoSweepCheck(todo, phase, now);
    if (!check.needed) continue;
    candidates.push({
      todo,
      phase,
      priority: check.priority,
      reason: check.reason,
      idleDays: todoIdleDays(todo, now),
      deferCount: consecutiveDeferCount(todo.triage),
    });
  }
  candidates.sort(
    (left, right) => left.priority - right.priority || left.todo.updatedAt - right.todo.updatedAt
  );
  const items = candidates.slice(0, TODO_SWEEP_MAX_ITEMS);
  return { items, overflow: Math.max(0, candidates.length - items.length) };
}

const REASON_LABEL: Record<TodoSweepReason, string> = {
  fired: '已触发未处理',
  overdue: '已到点未处理',
  idle: '长期未动',
};

function formatRecentTriage(todo: SecretaryTodo): string | undefined {
  const entries = (todo.triage ?? []).slice(-3);
  if (entries.length === 0) return undefined;
  return entries
    .map((entry) => {
      const date = new Date(entry.at);
      const md = `${date.getMonth() + 1}/${date.getDate()}`;
      return `${entry.by === 'user' ? '用户' : entry.by === 'system' ? '系统' : '秘书'} ${md} [${entry.outcome}] ${redactSecrets(entry.note)}`;
    })
    .join(' | ');
}

function formatTodoBlock(todo: SecretaryTodo): string {
  const lines = [redactSecrets(todo.text)];
  if (todo.detail) lines.push(`详情：${redactSecrets(todo.detail.slice(0, 300))}`);
  if (todo.firedText) lines.push(`触发事实：${redactSecrets(todo.firedText)}`);
  const recent = formatRecentTriage(todo);
  if (recent) lines.push(`处理记录：${recent}`);
  return wrapUntrusted(`todo:${todo.id}`, lines.join('\n'));
}

export function buildTodoSweepPrompt(
  selection: SweepSelection,
  now: number,
  options: { catchup?: boolean; manual?: boolean } = {}
): { batchId: string; prompt: string } {
  const batchId = makeSweepBatchId(now);
  const modeNote = options.manual ? '（用户手动触发）' : options.catchup ? '（今日开机补跑）' : '';
  const header = `每日待办巡检${modeNote} [batch:${batchId}]：共 ${selection.items.length} 条待办需要你逐条处置${
    selection.overflow > 0 ? `（另有 ${selection.overflow} 条留待下次巡检）` : ''
  }。`;
  const lines: string[] = [header];
  for (const item of selection.items) {
    const { todo } = item;
    const metaParts = [
      `todoId=${todo.id}`,
      `原因=${REASON_LABEL[item.reason]}`,
      `状态=${item.phase}`,
      `未动=${item.idleDays}天`,
      ...(item.deferCount > 0 ? [`连续推迟=${item.deferCount}次`] : []),
      ...(todo.projectId ? [`projectId=${todo.projectId}`] : []),
      ...(todo.problem ? [`失败原因=${todo.problem}`] : []),
      ...(todo.conversationId ? [`session=${todo.conversationId}`] : []),
    ];
    lines.push(`\n- [${metaParts.join(' · ')}]\n${formatTodoBlock(todo)}`);
  }
  lines.push(
    `\n逐条处置要求：每条必须调用 todo_item_dispatch（附 triageNote 与 sweepBatchId="${batchId}"，本次巡检最多自动派发 ${TODO_SWEEP_MAX_DISPATCH} 条）或 todo_triage（附 sweepBatchId="${batchId}"，outcome 为 defer / obsolete / ask_user）。不要只写文字总结；只要处置了至少一条，回复 1-2 句概括结果，不要调用 silence_turn。`
  );
  return { batchId, prompt: lines.join('\n') };
}

/** 构造 dueAt 到点时的富上下文提醒正文（带 todoId、不可信包裹的详情与处理记录） */
export function buildTodoDuePrompt(todo: SecretaryTodo): string {
  const meta = [
    `todoId=${todo.id}`,
    ...(todo.projectId ? [`projectId=${todo.projectId}`] : []),
    ...(consecutiveDeferCount(todo.triage) > 0
      ? [`连续推迟=${consecutiveDeferCount(todo.triage)}次`]
      : []),
  ];
  return [
    `待办到期提醒 [${meta.join(' · ')}]：`,
    formatTodoBlock(todo),
    '请用 todo_item_dispatch 或 todo_triage（defer / obsolete / ask_user）给出明确处置。',
  ].join('\n');
}
