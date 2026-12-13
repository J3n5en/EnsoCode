import {
  consecutiveDeferCount,
  makeSweepBatchId,
  TODO_SWEEP_MAX_DISPATCH,
  TODO_SWEEP_MAX_ITEMS,
  type TodoSweepReason,
  todoIdleDays,
  todoSweepCheck,
} from '@shared/secretary/todoExits';
import {
  DEFAULT_TODO_SWEEP_MODE,
  type SweepAction,
  sweepActionFor,
  type TodoSweepMode,
} from '@shared/secretary/todoSweepMode';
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

const ACTION_LABEL: Record<SweepAction, string> = {
  dispatch: '可自动派发',
  notify: '仅提示，不自动派发',
};

const MODE_LABEL: Record<TodoSweepMode, string> = {
  auto: '自动派发',
  notify: '只提醒不派活',
  off: '已关闭',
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
  options: { catchup?: boolean; manual?: boolean; mode?: TodoSweepMode } = {}
): { batchId: string; prompt: string } {
  const batchId = makeSweepBatchId(now);
  const mode = options.mode ?? DEFAULT_TODO_SWEEP_MODE;
  const modeNote = options.manual ? '（用户手动触发）' : options.catchup ? '（今日开机补跑）' : '';
  const header = `每日待办巡检${modeNote} [batch:${batchId}]（档位：${MODE_LABEL[mode]}）：共 ${selection.items.length} 条待办需要你逐条处置${
    selection.overflow > 0 ? `（另有 ${selection.overflow} 条留待下次巡检）` : ''
  }。`;
  const lines: string[] = [header];
  let dispatchable = 0;
  for (const item of selection.items) {
    const { todo } = item;
    const action = sweepActionFor(item.reason, mode) ?? 'notify';
    if (action === 'dispatch') dispatchable += 1;
    const metaParts = [
      `todoId=${todo.id}`,
      `原因=${REASON_LABEL[item.reason]}`,
      `状态=${item.phase}`,
      `未动=${item.idleDays}天`,
      `动作=${ACTION_LABEL[action]}`,
      ...(item.deferCount > 0 ? [`连续推迟=${item.deferCount}次`] : []),
      ...(todo.projectId ? [`projectId=${todo.projectId}`] : []),
      ...(todo.problem ? [`失败原因=${todo.problem}`] : []),
      ...(todo.conversationId ? [`session=${todo.conversationId}`] : []),
    ];
    lines.push(`\n- [${metaParts.join(' · ')}]\n${formatTodoBlock(todo)}`);
  }
  lines.push(`\n${sweepInstruction(mode, batchId, selection.items.length, dispatchable)}`);
  return { batchId, prompt: lines.join('\n') };
}

/** 「只提示」这一档的收尾要求：列出清单等用户点，不派活也不替用户改状态 */
function listOnlyInstruction(count: number): string {
  return `本轮只提醒、不派活：不要调用 todo_item_dispatch，也不要替用户改待办状态。把这 ${count} 条待办按顺序列给用户，每条一句话写清原因和建议，然后等用户点要派哪条。`;
}

function sweepInstruction(
  mode: TodoSweepMode,
  batchId: string,
  count: number,
  dispatchable: number
): string {
  if (mode !== 'auto') return listOnlyInstruction(count);
  if (dispatchable === 0) {
    return `逐条处置要求：这一批全是长期未动，默认只提示、不自动派发——不要调用 todo_item_dispatch，在回复里把清单列给用户并说明每条为什么该处理，等用户点。`;
  }
  return `逐条处置要求：动作=可自动派发的条目必须调用 todo_item_dispatch（附 triageNote 与 sweepBatchId="${batchId}"，本次巡检最多自动派发 ${TODO_SWEEP_MAX_DISPATCH} 条）或 todo_triage（附 sweepBatchId="${batchId}"，outcome 为 defer / obsolete / ask_user）；动作=仅提示的长期未动条目不要自动派发，在回复里列出并说明为什么该处理，等用户点。不要只写文字总结；处置了至少一条，回复 1-2 句概括结果，不要调用 silence_turn。`;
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
