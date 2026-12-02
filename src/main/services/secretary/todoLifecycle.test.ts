import type { SecretaryTodo } from '@shared/types/secretary';
import { describe, expect, it } from 'vitest';
import {
  advanceTodo,
  advanceTodos,
  answerTodoWaitingOn,
  applyTodoTriage,
  completeLinkedTodo,
  linkTodo,
  markTodoFired,
  markTodoProblem,
  reopenTodo,
  resumeLinkedTodo,
  type TodoSessionView,
  todoStatus,
  undoTodoTriage,
} from './todoLifecycle';

const NOW = 50;

function todo(extra: Partial<SecretaryTodo> = {}): SecretaryTodo {
  return { id: 't1', text: '看构建', createdAt: 1, updatedAt: 1, conversationId: 'c1', ...extra };
}

function session(extra: Partial<TodoSessionView> = {}): TodoSessionView {
  return { present: true, state: 'running', title: '看构建', ...extra };
}

describe('advanceTodo', () => {
  it('进行中的会话保持关联，不打勾', () => {
    const item = todo();
    expect(advanceTodo(item, session(), NOW)).toBe(item);
    expect(todoStatus(item, session())).toBe('active');
    expect(todoStatus(item, session({ state: 'waiting', result: 'needs-user' }))).toBe('active');
  });

  it('goal-complete 且会话已结束才打勾；还在跑时不动', () => {
    const item = todo();
    const running = session({ result: 'goal-complete', state: 'running' });
    expect(advanceTodo(item, running, NOW)).toBe(item);
    const idle = session({ result: 'goal-complete', state: 'idle' });
    const done = advanceTodo(todo(), idle, NOW);
    expect(done.doneAt).toBe(NOW);
    expect(done.problem).toBeUndefined();
    expect(todoStatus(todo(), idle)).toBe('done');
  });

  it('失败、中断、删除都离开进行中并记下原因', () => {
    expect(advanceTodo(todo(), session({ state: 'error', result: 'failed' }), NOW).problem).toBe(
      'failed'
    );
    expect(advanceTodo(todo(), session({ state: 'idle', aborted: true }), NOW).problem).toBe(
      'stopped'
    );
    expect(
      advanceTodo(todo(), session({ state: 'idle', result: 'interrupted' }), NOW).problem
    ).toBe('stopped');
    const deleted = advanceTodo(todo(), { present: false, state: 'not-started' }, NOW);
    expect(deleted.problem).toBe('deleted');
    expect(deleted.conversationId).toBe('c1');
    expect(todoStatus(deleted, { present: false, state: 'not-started' })).toBe('problem');
  });

  it('普通轮次结束仍算进行中；停止原因不会被随后的空闲清掉', () => {
    const idle = session({ state: 'idle', result: 'turn-ended' });
    const item = todo();
    expect(advanceTodo(item, idle, NOW)).toBe(item);
    expect(todoStatus(item, idle)).toBe('active');
    const stopped = todo({ problem: 'stopped' });
    expect(advanceTodo(stopped, session({ state: 'idle' }), NOW)).toBe(stopped);
  });

  it('失败后会话又跑起来则清掉原因', () => {
    const failed = todo({ problem: 'failed' });
    expect(advanceTodo(failed, session({ state: 'running' }), NOW).problem).toBeUndefined();
  });

  it('被标成 stopped 的待办：会话恢复运行（即使残留 interrupted）自动回到 active，完成后回到 done', () => {
    const stopped = todo({ problem: 'stopped' });
    const resumed = session({ state: 'running', result: 'interrupted' });
    expect(todoStatus(stopped, resumed)).toBe('active');
    const active = advanceTodo(stopped, resumed, NOW);
    expect(active.problem).toBeUndefined();
    expect(active.doneAt).toBeUndefined();

    const completed = session({ state: 'idle', result: 'goal-complete' });
    expect(todoStatus(stopped, completed)).toBe('done');
    const done = advanceTodo(stopped, completed, NOW);
    expect(done.doneAt).toBe(NOW);
    expect(done.problem).toBeUndefined();
  });
});

describe('待办写回', () => {
  it('关联会话时用新列表，不把期间改过的文字和完成状态盖回去', () => {
    const updated = todo({ text: '看发布', doneAt: NOW, conversationId: undefined });
    const linked = linkTodo([updated], 't1', 'new-1', NOW + 1);
    expect(linked.changed).toBe(true);
    expect(linked.todos[0]).toMatchObject({
      text: '看发布',
      doneAt: NOW,
      conversationId: 'new-1',
    });
  });

  it('停止只标关联着的未完成待办', () => {
    const items = [todo(), todo({ id: 't2', conversationId: 'c2' }), todo({ id: 't3', doneAt: 1 })];
    const marked = markTodoProblem(items, 'c1', 'stopped', NOW);
    expect(marked.todos.map((item) => item.problem ?? null)).toEqual(['stopped', null, null]);
  });

  it('放回待办列解开会话和原因，不改已完成', () => {
    const opened = reopenTodo([todo({ problem: 'failed', doneAt: 3 })], 't1', NOW);
    expect(opened.found).toBe(true);
    expect(opened.todos[0].conversationId).toBeUndefined();
    expect(opened.todos[0].problem).toBeUndefined();
    expect(opened.todos[0].doneAt).toBe(3);
    expect(reopenTodo([todo({ id: 'missing' })], 'nope', NOW).found).toBe(false);
  });

  it('按会话快照推进多条', () => {
    const items = [todo(), todo({ id: 't2', conversationId: undefined })];
    const advanced = advanceTodos(
      items,
      () => session({ state: 'idle', result: 'goal-complete' }),
      NOW
    );
    expect(advanced.changed).toBe(true);
    expect(advanced.todos[0].doneAt).toBe(NOW);
    expect(advanced.todos[1]).toBe(items[1]);
  });

  it('手动标完成立即收口关联待办，撤销恢复', () => {
    const items = [todo({ problem: 'failed' })];
    const done = completeLinkedTodo(items, 'c1', NOW);
    expect(done.changed).toBe(true);
    expect(done.todos[0].doneAt).toBe(NOW);
    expect(done.todos[0].problem).toBeUndefined();
    const resumed = resumeLinkedTodo(done.todos, 'c1', NOW + 1);
    expect(resumed.changed).toBe(true);
    expect(resumed.todos[0].doneAt).toBeUndefined();
  });

  it('applyTodoTriage: 连续第 3 次 defer 自动硬转为 ask_user(defer-limit)', () => {
    const base = [todo({ conversationId: undefined, firedAt: NOW - 10, firedText: '已到点' })];
    const d1 = applyTodoTriage(
      base,
      { todoId: 't1', outcome: 'defer', note: '等 A', waitText: '等 A', until: NOW + 86_400_000 },
      NOW
    );
    expect(d1.ok && d1.outcome).toBe('defer');
    if (!d1.ok) return;
    expect(d1.deferCount).toBe(1);
    expect(d1.todo.firedAt).toBeUndefined();

    const d2 = applyTodoTriage(
      d1.todos,
      { todoId: 't1', outcome: 'defer', note: '等 B', waitText: '等 B', until: NOW + 172_800_000 },
      NOW + 10
    );
    expect(d2.ok && d2.outcome).toBe('defer');
    if (!d2.ok) return;
    expect(d2.deferCount).toBe(2);

    const d3 = applyTodoTriage(
      d2.todos,
      { todoId: 't1', outcome: 'defer', note: '等 C', waitText: '等 C', until: NOW + 259_200_000 },
      NOW + 20
    );
    expect(d3.ok).toBe(true);
    if (!d3.ok) return;
    expect(d3.outcome).toBe('ask_user');
    expect(d3.forced).toBe('defer-limit');
    expect(d3.enteredWaitingOn).toBe(true);
    expect(d3.todo.waitingOn?.forced).toBe('defer-limit');
    expect(d3.todo.waitingOn?.options).toEqual(['继续等', '现在派发', '关掉']);
  });

  it('applyTodoTriage: defer 超过 30 天或在过去时拒绝', () => {
    const base = [todo({ conversationId: undefined })];
    expect(
      applyTodoTriage(
        base,
        {
          todoId: 't1',
          outcome: 'defer',
          note: '太晚',
          waitText: '等很久',
          until: NOW + 31 * 86_400_000,
        },
        NOW
      ).ok
    ).toBe(false);
    expect(
      applyTodoTriage(
        base,
        { todoId: 't1', outcome: 'defer', note: '过去', waitText: '等过去', until: NOW - 1 },
        NOW
      ).ok
    ).toBe(false);
  });

  it('obsolete 软关闭后可撤销，撤销恢复未完成并刷新 updatedAt 记入日志', () => {
    const base = [todo({ conversationId: undefined, updatedAt: 100 })];
    const closed = applyTodoTriage(
      base,
      {
        todoId: 't1',
        outcome: 'obsolete',
        note: '分支已合并删除',
        sweepBatchId: 'sweep:2026-11-30:0830',
      },
      NOW
    );
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    expect(closed.todo.doneAt).toBe(NOW);
    expect(closed.todo.closedAs).toBe('obsolete');

    const undone = undoTodoTriage(closed.todos, 't1', NOW + 500);
    expect(undone.ok).toBe(true);
    if (!undone.ok) return;
    expect(undone.todo.doneAt).toBeUndefined();
    expect(undone.todo.closedAs).toBeUndefined();
    expect(undone.todo.updatedAt).toBe(NOW + 500);
    expect(undone.todo.triage?.at(-1)).toMatchObject({ by: 'user', outcome: 'undo' });
  });

  it('answerTodoWaitingOn 清掉 waitingOn、追加 detail 并写 firedAt 防止秘书漏接', () => {
    const base = [
      todo({
        conversationId: undefined,
        detail: '背景',
        waitingOn: { question: '选 A 还是 B？', options: ['A', 'B'], askedAt: 10 },
      }),
    ];
    const answered = answerTodoWaitingOn(base, 't1', '选 A', NOW);
    expect(answered.ok).toBe(true);
    if (!answered.ok) return;
    expect(answered.todo.waitingOn).toBeUndefined();
    expect(answered.todo.detail).toContain('用户决定：选 A');
    expect(answered.todo.firedAt).toBe(NOW);
    expect(answered.todo.triage?.at(-1)).toMatchObject({ by: 'user', outcome: 'answered' });
  });

  it('markTodoFired 幂等：已有 firedAt 时不覆盖', () => {
    const first = markTodoFired([todo({ conversationId: undefined })], 't1', 'PR 已合并', NOW);
    expect(first.changed).toBe(true);
    expect(first.todos[0].firedAt).toBe(NOW);
    const second = markTodoFired(first.todos, 't1', '重复事件', NOW + 100);
    expect(second.changed).toBe(false);
    expect(second.todos[0].firedText).toBe('PR 已合并');
  });

  it('answerTodoWaitingOn：待办已不在等用户（已关闭/已撤回）时拒绝，旧手机按钮不写入决定', () => {
    const closed = [todo({ conversationId: undefined, doneAt: 40, closedAs: 'obsolete' })];
    expect(answerTodoWaitingOn(closed, 't1', '现在派发', NOW)).toEqual({
      ok: false,
      error: 'not-waiting',
    });
    const open = [todo({ conversationId: undefined })];
    expect(answerTodoWaitingOn(open, 't1', '现在派发', NOW)).toEqual({
      ok: false,
      error: 'not-waiting',
    });
  });

  it('派发即消费等待条件：清掉 waitFor 与推迟兜底的 dueAt，撤销派发时还原', () => {
    const waiting = [
      todo({
        conversationId: undefined,
        dueAt: NOW + 1000,
        waitFor: {
          text: '等会话结束',
          event: { kind: 'session_end', conversationId: 's0' },
          since: 5,
        },
        firedAt: NOW - 1,
        firedText: '会话已结束',
      }),
    ];
    const linked = linkTodo(waiting, 't1', 'c9', NOW, { by: 'secretary', note: '派发' });
    expect(linked.todos[0].waitFor).toBeUndefined();
    expect(linked.todos[0].dueAt).toBeUndefined();
    expect(linked.todos[0].firedAt).toBeUndefined();
    const undone = undoTodoTriage(linked.todos, 't1', NOW + 5);
    expect(undone.ok).toBe(true);
    if (!undone.ok) return;
    expect(undone.todo.waitFor?.text).toBe('等会话结束');
    expect(undone.todo.dueAt).toBe(NOW + 1000);
    // 只有 dueAt 的普通提醒不受影响
    const plain = linkTodo(
      [todo({ conversationId: undefined, dueAt: NOW + 1000 })],
      't1',
      'c9',
      NOW
    );
    expect(plain.todos[0].dueAt).toBe(NOW + 1000);
  });

  it('撤销只撤一层：撤过之后再点不会继续往回撤更早的处置', () => {
    const base = [todo({ conversationId: undefined })];
    const deferred = applyTodoTriage(
      base,
      { todoId: 't1', outcome: 'defer', note: '等 A', waitText: '等 A', until: NOW + 1000 },
      NOW
    );
    if (!deferred.ok) throw new Error('defer failed');
    const linked = linkTodo(deferred.todos, 't1', 'c9', NOW + 1, { by: 'secretary', note: '派发' });
    const first = undoTodoTriage(linked.todos, 't1', NOW + 2);
    expect(first.ok && first.undoneOutcome).toBe('dispatch');
    if (!first.ok) return;
    expect(undoTodoTriage(first.todos, 't1', NOW + 3)).toEqual({
      ok: false,
      error: 'nothing-to-undo',
    });
  });
});
