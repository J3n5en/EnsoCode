import { queuedStartOf } from '@shared/secretary/queuedSession';
import {
  appendTriage,
  buildDeferLimitQuestion,
  consecutiveDeferCount,
  TODO_DEFER_LIMIT,
  TODO_DEFER_MAX_MS,
  TODO_NOTE_MAX,
  TODO_OPTION_MAX,
  TODO_OPTIONS_MAX,
  TODO_QUESTION_MAX,
  TODO_WAIT_TEXT_MAX,
} from '@shared/secretary/todoExits';
import { SECRETARY_TODO_DETAIL_MAX } from '@shared/secretary/tools';
import type {
  SecretaryResultKind,
  SecretaryTodo,
  TodoEvent,
  TodoProblemCode,
  TodoTriageEntry,
  TodoUserWait,
  TodoWait,
} from '@shared/types/secretary';

export type TodoStatus = 'todo' | 'active' | 'problem' | 'done';

export const TODO_STATUSES: readonly TodoStatus[] = ['todo', 'active', 'problem', 'done'];

export interface TodoSessionView {
  present: boolean;
  title?: string;
  state: 'running' | 'idle' | 'waiting' | 'error' | 'not-started' | 'queued';
  result?: SecretaryResultKind;
  /** 这一轮是用户中断的；不落在记录上，只在当次事件里为真 */
  aborted?: boolean;
}

/** 排队会话还没开始但一定会开始：待办算进行中 */
const LIVE = new Set<TodoSessionView['state']>(['running', 'waiting', 'queued']);

function live(session: TodoSessionView): boolean {
  return LIVE.has(session.state);
}

function patchTodo(
  todo: SecretaryTodo,
  patch: {
    conversationId?: string | null;
    problem?: TodoProblemCode | null;
    doneAt?: number | null;
  },
  now: number
): SecretaryTodo {
  const next: SecretaryTodo = { ...todo, updatedAt: now };
  if (patch.conversationId === null) delete next.conversationId;
  else if (patch.conversationId) next.conversationId = patch.conversationId;
  if (patch.problem === null) delete next.problem;
  else if (patch.problem) next.problem = patch.problem;
  if (patch.doneAt === null) delete next.doneAt;
  else if (typeof patch.doneAt === 'number') next.doneAt = patch.doneAt;
  return next;
}

/**
 * 关联会话走到终态时推进待办。没变化时返回原对象。
 * 完成必须是 goal-complete 且会话已经不在运行或等待；失败、中断、消失不能停在进行中。
 */
export function advanceTodo(
  todo: SecretaryTodo,
  session: TodoSessionView | null,
  now: number
): SecretaryTodo {
  if (todo.doneAt !== undefined || !todo.conversationId) return todo;
  if (!session?.present) {
    return todo.problem === 'deleted' ? todo : patchTodo(todo, { problem: 'deleted' }, now);
  }
  if (session.result === 'goal-complete' && !live(session)) {
    return patchTodo(todo, { doneAt: now, problem: null }, now);
  }
  if (session.aborted) {
    return todo.problem === 'stopped' ? todo : patchTodo(todo, { problem: 'stopped' }, now);
  }
  // 会话恢复运行 / 等待 / 排队：以最新实际状态为准，清掉之前标上的 problem（含被误标成 stopped 的待办）
  if (live(session)) {
    return todo.problem ? patchTodo(todo, { problem: null }, now) : todo;
  }
  if (session.result === 'interrupted') {
    return todo.problem === 'stopped' ? todo : patchTodo(todo, { problem: 'stopped' }, now);
  }
  if (todo.problem === 'stopped') return todo;
  if (session.result === 'failed' || session.state === 'error') {
    return todo.problem === 'failed' ? todo : patchTodo(todo, { problem: 'failed' }, now);
  }
  return todo;
}

/** 和 advanceTodo 同一套判定，给列表和看板投影用，不写盘 */
export function todoStatus(todo: SecretaryTodo, session: TodoSessionView | null): TodoStatus {
  if (todo.doneAt !== undefined) return 'done';
  if (!todo.conversationId) return todo.problem ? 'problem' : 'todo';
  if (!session?.present) return 'problem';
  if (session.result === 'goal-complete' && !live(session)) return 'done';
  if (session.aborted) return 'problem';
  if (live(session)) return 'active';
  if (session.result === 'interrupted' || todo.problem === 'stopped') return 'problem';
  if (
    session.result === 'failed' ||
    session.state === 'error' ||
    todo.problem === 'failed' ||
    todo.problem === 'deleted'
  ) {
    return 'problem';
  }
  return 'active';
}

export function todoSessionView(
  row: Record<string, unknown> | undefined,
  status: { state: 'running' | 'idle' | 'waiting' | 'error' } | undefined,
  result: SecretaryResultKind | undefined,
  aborted = false
): TodoSessionView {
  if (!row) return { present: false, state: 'not-started', ...(aborted ? { aborted: true } : {}) };
  const title = typeof row.title === 'string' && row.title.trim() ? row.title : undefined;
  const state = queuedStartOf(row)
    ? 'queued'
    : row.sessionFile
      ? (status?.state ?? 'idle')
      : 'not-started';
  return {
    present: true,
    ...(title ? { title } : {}),
    state,
    ...(result ? { result } : {}),
    ...(aborted ? { aborted: true } : {}),
  };
}

export function advanceTodos(
  todos: readonly SecretaryTodo[],
  sessionOf: (conversationId: string) => TodoSessionView,
  now: number
): { todos: SecretaryTodo[]; changed: boolean } {
  let changed = false;
  const next = todos.map((todo) => {
    if (!todo.conversationId || todo.doneAt !== undefined) return todo;
    const advanced = advanceTodo(todo, sessionOf(todo.conversationId), now);
    if (advanced !== todo) changed = true;
    return advanced;
  });
  return { todos: next, changed };
}

/** 派发成功后只改这一条，调用方必须用刚读到的列表，不能用派发开始前的快照 */
export function linkTodo(
  todos: readonly SecretaryTodo[],
  todoId: string,
  conversationId: string,
  now: number,
  triage?: { by: 'secretary' | 'user'; note: string; sweepBatchId?: string }
): { todos: SecretaryTodo[]; changed: boolean } {
  let changed = false;
  const next = todos.map((todo) => {
    if (todo.id !== todoId) return todo;
    if (
      !triage &&
      todo.conversationId === conversationId &&
      todo.problem === undefined &&
      todo.firedAt === undefined &&
      todo.waitingOn === undefined
    ) {
      return todo;
    }
    changed = true;
    const prev: NonNullable<TodoTriageEntry['prev']> = {
      dueAt: todo.dueAt,
      waitFor: todo.waitFor,
      waitingOn: todo.waitingOn,
      doneAt: todo.doneAt,
      closedAs: todo.closedAs,
      problem: todo.problem,
    };
    const linked: SecretaryTodo = { ...todo, conversationId, updatedAt: now };
    delete linked.problem;
    delete linked.waitingOn;
    delete linked.firedAt;
    delete linked.firedText;
    // 派发即消费等待条件：留着的话事件或兜底时间会对已在跑的待办反复触发、反复叫醒秘书
    if (todo.waitFor) {
      delete linked.waitFor;
      delete linked.dueAt;
    }
    if (todo.closedAs === 'obsolete') {
      delete linked.doneAt;
      delete linked.closedAs;
    }
    if (triage) {
      linked.triage = appendTriage(todo.triage, {
        at: now,
        by: triage.by,
        outcome: 'dispatch',
        note: triage.note.slice(0, TODO_NOTE_MAX),
        conversationId,
        ...(triage.sweepBatchId ? { sweepBatchId: triage.sweepBatchId } : {}),
        prev,
      });
    }
    return linked;
  });
  return { todos: next, changed };
}

/** 关联会话被用户或秘书手动标记完成：立即同步收口对应待办 */
export function completeLinkedTodo(
  todos: readonly SecretaryTodo[],
  conversationId: string,
  now: number
): { todos: SecretaryTodo[]; changed: boolean } {
  let changed = false;
  const next = todos.map((todo) => {
    if (todo.conversationId !== conversationId || todo.doneAt !== undefined) return todo;
    changed = true;
    const completed: SecretaryTodo = { ...todo, doneAt: now, updatedAt: now };
    delete completed.problem;
    delete completed.waitingOn;
    delete completed.firedAt;
    delete completed.firedText;
    delete completed.closedAs;
    return completed;
  });
  return { todos: next, changed };
}

export function markTodoProblem(
  todos: readonly SecretaryTodo[],
  conversationId: string,
  problem: TodoProblemCode,
  now: number
): { todos: SecretaryTodo[]; changed: boolean } {
  let changed = false;
  const next = todos.map((todo) => {
    if (todo.conversationId !== conversationId || todo.doneAt !== undefined) return todo;
    if (todo.problem === problem) return todo;
    changed = true;
    return patchTodo(todo, { problem }, now);
  });
  return { todos: next, changed };
}

/** 用户把进行中或出问题的待办拖回待办列：解开会话，清掉原因，不改完成状态 */
export function reopenTodo(
  todos: readonly SecretaryTodo[],
  todoId: string,
  now: number
): { todos: SecretaryTodo[]; changed: boolean; found: boolean } {
  let found = false;
  let changed = false;
  const next = todos.map((todo) => {
    if (todo.id !== todoId) return todo;
    found = true;
    if (todo.conversationId === undefined && todo.problem === undefined) return todo;
    changed = true;
    const opened: SecretaryTodo = { ...todo, updatedAt: now };
    delete opened.conversationId;
    delete opened.problem;
    return opened;
  });
  return { todos: next, changed, found };
}

/** 已完成或出问题的会话被重新唤起：待办回到进行中，会话关联留着 */
export function resumeLinkedTodo(
  todos: readonly SecretaryTodo[],
  conversationId: string,
  now: number
): { todos: SecretaryTodo[]; changed: boolean } {
  let changed = false;
  const next = todos.map((todo) => {
    if (todo.conversationId !== conversationId) return todo;
    if (todo.doneAt === undefined && todo.problem === undefined) return todo;
    changed = true;
    const resumed: SecretaryTodo = { ...todo, updatedAt: now };
    delete resumed.doneAt;
    delete resumed.problem;
    delete resumed.closedAs;
    return resumed;
  });
  return { todos: next, changed };
}

export type TodoTriageInput =
  | {
      todoId: string;
      outcome: 'defer';
      note: string;
      waitText: string;
      until: number;
      event?: TodoEvent;
      sweepBatchId?: string;
    }
  | {
      todoId: string;
      outcome: 'obsolete';
      note: string;
      sweepBatchId?: string;
    }
  | {
      todoId: string;
      outcome: 'ask_user';
      note: string;
      question: string;
      options?: string[];
      sweepBatchId?: string;
    };

export type TodoTriageApplyResult =
  | { ok: false; error: string }
  | {
      ok: true;
      todos: SecretaryTodo[];
      todo: SecretaryTodo;
      outcome: 'defer' | 'obsolete' | 'ask_user';
      forced?: 'defer-limit';
      deferCount: number;
      enteredWaitingOn: boolean;
    };

function prevSnapshot(todo: SecretaryTodo): NonNullable<TodoTriageEntry['prev']> {
  return {
    dueAt: todo.dueAt,
    waitFor: todo.waitFor,
    waitingOn: todo.waitingOn,
    doneAt: todo.doneAt,
    closedAs: todo.closedAs,
    problem: todo.problem,
  };
}

/**
 * 秘书对待办做结构化处置：defer / obsolete / ask_user。
 * - defer 连续到第 3 次（已有 ≥2 次连续 defer）时由系统改写为 ask_user（forced: 'defer-limit'）；
 * - 每次处置刷新 updatedAt、清掉 firedAt/firedText，并记入处理日志（含 prev 供一键撤销）。
 */
export function applyTodoTriage(
  todos: readonly SecretaryTodo[],
  input: TodoTriageInput,
  now: number
): TodoTriageApplyResult {
  const index = todos.findIndex((item) => item.id === input.todoId);
  if (index < 0) return { ok: false, error: 'not-found' };
  const target = todos[index];
  const note = input.note.trim().slice(0, TODO_NOTE_MAX);
  if (!note) return { ok: false, error: 'invalid arguments: note required' };

  const prev = prevSnapshot(target);

  if (input.outcome === 'defer') {
    const waitText = input.waitText.trim().slice(0, TODO_WAIT_TEXT_MAX);
    if (!waitText || !Number.isFinite(input.until)) {
      return { ok: false, error: 'invalid arguments: defer needs waitText and until' };
    }
    if (input.until <= now) {
      return {
        ok: false,
        error: `invalid arguments: until must be a future epoch-ms timestamp (now=${now})`,
      };
    }
    if (input.until - now > TODO_DEFER_MAX_MS) {
      return {
        ok: false,
        error: `invalid arguments: until must be within 30 days (max=${now + TODO_DEFER_MAX_MS})`,
      };
    }
    const existingDefers = consecutiveDeferCount(target.triage);
    if (existingDefers + 1 >= TODO_DEFER_LIMIT) {
      const built = buildDeferLimitQuestion(target, waitText);
      const waitingOn: TodoUserWait = {
        question: built.question,
        options: built.options,
        askedAt: now,
        forced: 'defer-limit',
      };
      const forcedNote =
        `已连续推迟 ${existingDefers} 次，这次想等「${waitText}」，系统已转交用户决定`.slice(
          0,
          TODO_NOTE_MAX
        );
      const entry: TodoTriageEntry = {
        at: now,
        by: 'system',
        outcome: 'ask_user',
        note: forcedNote,
        ...(input.sweepBatchId ? { sweepBatchId: input.sweepBatchId } : {}),
        prev,
      };
      const updated: SecretaryTodo = {
        ...target,
        waitingOn,
        updatedAt: now,
        triage: appendTriage(target.triage, entry),
      };
      delete updated.firedAt;
      delete updated.firedText;
      const nextTodos = todos.map((item, idx) => (idx === index ? updated : item));
      return {
        ok: true,
        todos: nextTodos,
        todo: updated,
        outcome: 'ask_user',
        forced: 'defer-limit',
        deferCount: existingDefers,
        enteredWaitingOn: true,
      };
    }

    const waitFor: TodoWait = {
      text: waitText,
      ...(input.event ? { event: input.event } : {}),
      since: now,
    };
    const entry: TodoTriageEntry = {
      at: now,
      by: 'secretary',
      outcome: 'defer',
      note,
      ...(input.sweepBatchId ? { sweepBatchId: input.sweepBatchId } : {}),
      prev,
    };
    const updated: SecretaryTodo = {
      ...target,
      dueAt: Math.floor(input.until),
      waitFor,
      updatedAt: now,
      triage: appendTriage(target.triage, entry),
    };
    delete updated.waitingOn;
    delete updated.firedAt;
    delete updated.firedText;
    delete updated.doneAt;
    delete updated.closedAs;
    const nextTodos = todos.map((item, idx) => (idx === index ? updated : item));
    return {
      ok: true,
      todos: nextTodos,
      todo: updated,
      outcome: 'defer',
      deferCount: existingDefers + 1,
      enteredWaitingOn: false,
    };
  }

  if (input.outcome === 'obsolete') {
    const entry: TodoTriageEntry = {
      at: now,
      by: 'secretary',
      outcome: 'obsolete',
      note,
      ...(input.sweepBatchId ? { sweepBatchId: input.sweepBatchId } : {}),
      prev,
    };
    const updated: SecretaryTodo = {
      ...target,
      doneAt: now,
      closedAs: 'obsolete',
      updatedAt: now,
      triage: appendTriage(target.triage, entry),
    };
    delete updated.waitingOn;
    delete updated.firedAt;
    delete updated.firedText;
    const nextTodos = todos.map((item, idx) => (idx === index ? updated : item));
    return {
      ok: true,
      todos: nextTodos,
      todo: updated,
      outcome: 'obsolete',
      deferCount: 0,
      enteredWaitingOn: false,
    };
  }

  const question = input.question.trim().slice(0, TODO_QUESTION_MAX);
  if (!question) {
    return { ok: false, error: 'invalid arguments: ask_user needs question' };
  }
  const options = input.options
    ?.map((opt) => opt.trim().slice(0, TODO_OPTION_MAX))
    .filter(Boolean)
    .slice(0, TODO_OPTIONS_MAX);
  const waitingOn: TodoUserWait = {
    question,
    ...(options && options.length > 0 ? { options } : {}),
    askedAt: now,
  };
  const entry: TodoTriageEntry = {
    at: now,
    by: 'secretary',
    outcome: 'ask_user',
    note,
    ...(input.sweepBatchId ? { sweepBatchId: input.sweepBatchId } : {}),
    prev,
  };
  const updated: SecretaryTodo = {
    ...target,
    waitingOn,
    updatedAt: now,
    triage: appendTriage(target.triage, entry),
  };
  delete updated.firedAt;
  delete updated.firedText;
  const nextTodos = todos.map((item, idx) => (idx === index ? updated : item));
  return {
    ok: true,
    todos: nextTodos,
    todo: updated,
    outcome: 'ask_user',
    deferCount: 0,
    enteredWaitingOn: true,
  };
}

/**
 * 用户在工作台或手机上回答 waitingOn：
 * 清掉 waitingOn，把决定追加进 detail，写上 firedAt 防止秘书未及时落地而漏掉，记入 answered 日志。
 */
export function answerTodoWaitingOn(
  todos: readonly SecretaryTodo[],
  todoId: string,
  answer: string,
  now: number
): { ok: false; error: string } | { ok: true; todos: SecretaryTodo[]; todo: SecretaryTodo } {
  const index = todos.findIndex((item) => item.id === todoId);
  if (index < 0) return { ok: false, error: 'not-found' };
  const target = todos[index];
  if (!target.waitingOn || target.doneAt !== undefined) return { ok: false, error: 'not-waiting' };
  const trimmed = answer.trim().slice(0, TODO_NOTE_MAX);
  if (!trimmed) return { ok: false, error: 'invalid arguments' };

  const line = `用户决定：${trimmed}`;
  const combinedDetail = target.detail ? `${target.detail}\n${line}` : line;
  const nextDetail =
    combinedDetail.length > SECRETARY_TODO_DETAIL_MAX
      ? combinedDetail.slice(-SECRETARY_TODO_DETAIL_MAX)
      : combinedDetail;
  const entry: TodoTriageEntry = {
    at: now,
    by: 'user',
    outcome: 'answered',
    note: trimmed,
  };
  const updated: SecretaryTodo = {
    ...target,
    detail: nextDetail,
    firedAt: now,
    firedText: line.slice(0, 300),
    updatedAt: now,
    triage: appendTriage(target.triage, entry),
  };
  delete updated.waitingOn;
  const nextTodos = todos.map((item, idx) => (idx === index ? updated : item));
  return { ok: true, todos: nextTodos, todo: updated };
}

const UNDOABLE_OUTCOMES = new Set<TodoTriageEntry['outcome']>([
  'dispatch',
  'defer',
  'obsolete',
  'ask_user',
]);

/**
 * 用户撤销最近一次秘书/系统处置：
 * - dispatch 撤销只解绑 conversationId 放回待办，不停止会话；
 * - defer / obsolete / ask_user 按 prev 快照恢复；
 * - 刷新 updatedAt = now 并追加一条 by:'user', outcome:'undo' 记录，防止次日巡检重复误判。
 */
export function undoTodoTriage(
  todos: readonly SecretaryTodo[],
  todoId: string,
  now: number
):
  | { ok: false; error: string }
  | {
      ok: true;
      todos: SecretaryTodo[];
      todo: SecretaryTodo;
      undoneOutcome: TodoTriageEntry['outcome'];
    } {
  const index = todos.findIndex((item) => item.id === todoId);
  if (index < 0) return { ok: false, error: 'not-found' };
  const target = todos[index];
  const history = target.triage ?? [];
  let lastIdx = -1;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    // 撤销只撤一层：已撤过就停，不继续往回撤更早的处置
    if (history[i].outcome === 'undo') break;
    if (UNDOABLE_OUTCOMES.has(history[i].outcome) && history[i].by !== 'user') {
      lastIdx = i;
      break;
    }
  }
  if (lastIdx < 0) return { ok: false, error: 'nothing-to-undo' };
  const undone = history[lastIdx];
  const updated: SecretaryTodo = { ...target, updatedAt: now };
  if (undone.outcome === 'dispatch') {
    delete updated.conversationId;
    delete updated.problem;
  }
  if (undone.prev) {
    if (undone.prev.dueAt !== undefined) updated.dueAt = undone.prev.dueAt;
    else delete updated.dueAt;
    if (undone.prev.waitFor !== undefined) updated.waitFor = undone.prev.waitFor;
    else delete updated.waitFor;
    if (undone.prev.waitingOn !== undefined) updated.waitingOn = undone.prev.waitingOn;
    else delete updated.waitingOn;
    if (undone.prev.doneAt !== undefined) updated.doneAt = undone.prev.doneAt;
    else delete updated.doneAt;
    if (undone.prev.closedAs !== undefined) updated.closedAs = undone.prev.closedAs;
    else delete updated.closedAs;
    if (undone.prev.problem !== undefined) updated.problem = undone.prev.problem;
    else delete updated.problem;
  } else if (undone.outcome === 'obsolete') {
    delete updated.doneAt;
    delete updated.closedAs;
  } else if (undone.outcome === 'defer') {
    delete updated.waitFor;
    delete updated.dueAt;
  } else if (undone.outcome === 'ask_user') {
    delete updated.waitingOn;
  }
  delete updated.firedAt;
  delete updated.firedText;

  const outcomeLabels: Record<string, string> = {
    dispatch: '派发',
    defer: '改为等待',
    obsolete: '已过时',
    ask_user: '交给你',
  };
  const label = outcomeLabels[undone.outcome] ?? undone.outcome;
  updated.triage = appendTriage(target.triage, {
    at: now,
    by: 'user',
    outcome: 'undo',
    note: `撤销了「${label}」：${undone.note}`.slice(0, TODO_NOTE_MAX),
  });
  const nextTodos = todos.map((item, idx) => (idx === index ? updated : item));
  return { ok: true, todos: nextTodos, todo: updated, undoneOutcome: undone.outcome };
}

/** 标记待办已触发（dueAt 到点或 waitFor 事件命中）；幂等：已有 firedAt 时不覆盖 */
export function markTodoFired(
  todos: readonly SecretaryTodo[],
  todoId: string,
  firedText: string,
  now: number
): { todos: SecretaryTodo[]; changed: boolean } {
  let changed = false;
  const next = todos.map((todo) => {
    if (todo.id !== todoId || todo.doneAt !== undefined || todo.firedAt !== undefined) return todo;
    changed = true;
    return {
      ...todo,
      firedAt: now,
      firedText: firedText.trim().slice(0, 300),
    };
  });
  return { todos: next, changed };
}
