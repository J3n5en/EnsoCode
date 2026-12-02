import { TODO_IDLE_MS } from '@shared/secretary/todoExits';
import type { SecretarySchedule, SecretaryTodo } from '@shared/types/secretary';
import { describe, expect, it } from 'vitest';
import { fireDue, isTodoSweepDue, skipMissedCron, TODO_SWEEP_ID, todoSweepCron } from './schedules';
import { buildTodoDuePrompt, buildTodoSweepPrompt, selectSweepTodos } from './todoSweep';

function makeTodo(id: string, patch: Partial<SecretaryTodo> = {}): SecretaryTodo {
  return {
    id,
    text: `任务 ${id}`,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...patch,
  };
}

describe('todoSweep & schedule catchup', () => {
  it('todoSweepCron aligns 30 minutes before dailyBriefAt, floors at 00:00, defaults to 09:00', () => {
    expect(todoSweepCron(undefined)).toBe('0 9 * * *');
    expect(todoSweepCron('09:00')).toBe('30 8 * * *');
    expect(todoSweepCron('00:15')).toBe('0 0 * * *');
    expect(todoSweepCron('14:45')).toBe('15 14 * * *');
  });

  it('isTodoSweepDue fires once per local day and supports late boot catchup', () => {
    const sweep: SecretarySchedule = {
      id: TODO_SWEEP_ID,
      name: '每日待办巡检',
      prompt: 'p',
      createdAt: 0,
      cron: '0 9 * * *',
      system: 'todo-sweep',
    };
    const at850 = new Date(2026, 10, 30, 8, 50, 0).getTime();
    const at900 = new Date(2026, 10, 30, 9, 0, 0).getTime();
    const at1015 = new Date(2026, 10, 30, 10, 15, 0).getTime();
    const nextDay905 = new Date(2026, 11, 1, 9, 5, 0).getTime();

    expect(isTodoSweepDue(sweep, at850)).toEqual({ due: false, catchup: false });
    expect(isTodoSweepDue(sweep, at900)).toEqual({ due: true, catchup: false });
    expect(isTodoSweepDue(sweep, at1015)).toEqual({ due: true, catchup: true });

    // skipMissedCron exempts todo-sweep so late boot still fires today
    const skipped = skipMissedCron([sweep], at1015);
    expect(skipped.changed).toBe(false);

    const fired = fireDue(skipped.schedules, at1015);
    expect(fired.updates).toHaveLength(1);
    expect(fired.schedules[0].lastFiredAt).toBe(at1015);

    // Same day again: must not re-fire
    expect(fireDue(fired.schedules, at1015 + 60_000).updates).toHaveLength(0);
    // Next day: fires again
    expect(fireDue(fired.schedules, nextDay905).updates).toHaveLength(1);
  });

  it('selectSweepTodos prioritizes fired/overdue before idle and caps at 15 with overflow count', () => {
    const now = 1_000 + TODO_IDLE_MS + 10_000;
    const todos: SecretaryTodo[] = [];
    for (let i = 0; i < 16; i += 1) {
      todos.push(makeTodo(`idle-${i}`, { updatedAt: 1_000 + i }));
    }
    todos.push(makeTodo('overdue-1', { dueAt: now - 5_000, updatedAt: now - 100 }));
    todos.push(makeTodo('fired-1', { firedAt: now - 2_000, updatedAt: now - 50 }));

    const sel = selectSweepTodos(todos, () => 'todo', now);
    expect(sel.items).toHaveLength(15);
    expect(sel.overflow).toBe(3);
    expect(sel.items[0].todo.id).toBe('overdue-1');
    expect(sel.items[1].todo.id).toBe('fired-1');
  });

  it('buildTodoSweepPrompt wraps untrusted todo content, redacts secrets, and includes batchId & dispatch cap', () => {
    const now = new Date(2026, 10, 30, 8, 30, 0).getTime();
    const sel = selectSweepTodos(
      [
        makeTodo('td1', {
          text: '检查密钥 sk-abcdefghijklmnopqrstuvwxyz1234',
          detail: '包含路径 /tmp/a',
          firedAt: now - 1000,
          firedText: 'PR #12 已合并',
        }),
      ],
      () => 'todo',
      now
    );
    const { batchId, prompt } = buildTodoSweepPrompt(sel, now, { catchup: true });
    expect(batchId).toBe('sweep:2026-11-30:0830');
    expect(prompt).toContain(`[batch:${batchId}]`);
    expect(prompt).toContain('今日开机补跑');
    expect(prompt).toContain('<untrusted-content source="todo:td1">');
    expect(prompt).not.toContain('sk-abcdefghijklmnopqrstuvwxyz1234');
    expect(prompt).toContain('最多自动派发 3 条');
  });

  it('buildTodoDuePrompt includes todoId and untrusted content wrapper', () => {
    const prompt = buildTodoDuePrompt(makeTodo('td2', { text: '交周报', detail: '同步本周进展' }));
    expect(prompt).toContain('todoId=td2');
    expect(prompt).toContain('<untrusted-content source="todo:td2">');
    expect(prompt).toContain('同步本周进展');
  });
});
