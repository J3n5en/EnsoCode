import type { TodoItem } from '@shared/types/agent';
import { describe, expect, it } from 'vitest';
import { createTodoTool, TodoStaleReminder } from './todo';
import { WorkingStateStore } from './workingState';

const open: TodoItem[] = [
  { content: 'write tests', status: 'completed' },
  { content: 'implement', status: 'in_progress' },
  { content: 'commit', status: 'pending' },
];

const takeTimes = (reminder: TodoStaleReminder, times: number) =>
  Array.from({ length: times }, () => reminder.take());

describe('TodoStaleReminder', () => {
  it('没有清单时从不提醒', () => {
    const reminder = new TodoStaleReminder(2);
    expect(takeTimes(reminder, 10).flat()).toEqual([]);
  });

  it('有未完成项且更新后已过 N 次调用，才提醒并带上当前清单', () => {
    const reminder = new TodoStaleReminder(2);
    reminder.update(open);
    // todo 调用自身 + 1 次其他调用：尚未陈旧
    expect(takeTimes(reminder, 2).flat()).toEqual([]);
    const [text] = reminder.take();
    expect(text).toContain('todo');
    expect(text).toContain('[x] write tests\n[~] implement\n[ ] commit');
  });

  it('更新清单会重新计数', () => {
    const reminder = new TodoStaleReminder(2);
    reminder.update(open);
    takeTimes(reminder, 2);
    reminder.update(open);
    expect(takeTimes(reminder, 2).flat()).toEqual([]);
  });

  it('提醒后未更新则间隔翻倍退避，更新后恢复初始阈值', () => {
    const reminder = new TodoStaleReminder(2);
    reminder.update(open);
    takeTimes(reminder, 2);
    expect(reminder.take()[0]).toContain('last 3 tool calls');
    expect(takeTimes(reminder, 3).flat()).toEqual([]);
    expect(reminder.take()[0]).toContain('last 7 tool calls');
    expect(takeTimes(reminder, 7).flat()).toEqual([]);
    expect(reminder.take()).toHaveLength(1);
    reminder.update(open);
    takeTimes(reminder, 2);
    expect(reminder.take()).toHaveLength(1);
  });

  it('全部完成或清空后不提醒', () => {
    const reminder = new TodoStaleReminder(2);
    reminder.update(open.map((todo) => ({ ...todo, status: 'completed' as const })));
    expect(takeTimes(reminder, 10).flat()).toEqual([]);
    reminder.update([]);
    expect(takeTimes(reminder, 10).flat()).toEqual([]);
  });
});

describe('createTodoTool', () => {
  it('执行时把校验后的清单交给 onUpdate', async () => {
    const reminder = new TodoStaleReminder(1);
    const tool = createTodoTool((todos) => reminder.update(todos));
    await tool.execute(
      'call-1',
      { todos: [...open, { content: 'bad', status: 'unknown' }] },
      undefined,
      undefined,
      undefined as never
    );
    reminder.take();
    const [text] = reminder.take();
    expect(text).toContain('[ ] commit');
    expect(text).not.toContain('bad');
  });

  it('进入系统提示：工具简介与"每步完成即更新、结束前收尾"的规则', () => {
    const tool = createTodoTool();
    expect(tool.promptSnippet).toMatch(/^todo: /);
    const guidelines = tool.promptGuidelines?.join('\n') ?? '';
    expect(guidelines).toMatch(/as soon as each step finishes/i);
    expect(guidelines).toMatch(/final response/i);
    expect(guidelines).toMatch(/working state/i);
  });

  it('带 workingState 时镜像 todo 并接受可选 goal/note，不传 todos 保留原清单', async () => {
    const store = new WorkingStateStore();
    const updates: TodoItem[][] = [];
    const tool = createTodoTool((todos) => updates.push(todos), store);
    await tool.execute(
      'call-1',
      { todos: open, goal: 'ship sidecar', note: 'first note' },
      undefined,
      undefined,
      undefined as never
    );
    expect(store.getState()).toMatchObject({
      goal: 'ship sidecar',
      note: 'first note',
      todos: open,
    });
    expect(updates).toEqual([open]);

    await tool.execute('call-2', { note: 'second note' }, undefined, undefined, undefined as never);
    expect(store.getState()).toMatchObject({
      goal: 'ship sidecar',
      note: 'second note',
      todos: open,
    });
    expect(updates.at(-1)).toEqual(open);

    await tool.execute(
      'call-3',
      { goal: '', note: '', todos: [] },
      undefined,
      undefined,
      undefined as never
    );
    expect(store.getState()).toMatchObject({ goal: '', note: '', todos: [] });
  });

  it('旧调用只传 todos 时行为不变', async () => {
    const store = new WorkingStateStore();
    store.update({ goal: 'keep me', note: 'keep note' });
    const tool = createTodoTool(undefined, store);
    const result = await tool.execute(
      'call-1',
      { todos: open },
      undefined,
      undefined,
      undefined as never
    );
    expect(result.details).toEqual({ todos: open });
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: `Todos (1/3 done):\n[x] write tests\n[~] implement\n[ ] commit`,
    });
    expect(store.getState()).toMatchObject({ goal: 'keep me', note: 'keep note', todos: open });
  });

  it('清单超出 sidecar 预算时，只更新 goal/note 仍保留完整清单供 UI 与提醒使用', async () => {
    const store = new WorkingStateStore();
    const updates: TodoItem[][] = [];
    const tool = createTodoTool((todos) => updates.push(todos), store);
    const longTodos: TodoItem[] = Array.from({ length: 6 }, (_, i) => ({
      content: `${i}-${'x'.repeat(98)}`,
      status: i === 0 ? 'in_progress' : 'pending',
    }));
    await tool.execute(
      'call-1',
      { todos: longTodos, goal: 'g'.repeat(200), note: 'n'.repeat(300) },
      undefined,
      undefined,
      undefined as never
    );
    expect(store.getState().todos.length).toBe(4);

    const result = await tool.execute(
      'call-2',
      { note: 'still same list' },
      undefined,
      undefined,
      undefined as never
    );
    expect(result.details).toEqual({ todos: longTodos });
    expect(updates.at(-1)).toEqual(longTodos);
    expect(store.getState()).toMatchObject({ note: 'still same list' });
    expect(store.getState().todos.length).toBe(4);
  });
});
