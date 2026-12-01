import type { SecretaryTodo } from '@shared/types/secretary';
import { describe, expect, it } from 'vitest';
import {
  appendTriage,
  buildDeferLimitQuestion,
  consecutiveDeferCount,
  localDateKey,
  parsePrReference,
  TODO_IDLE_MS,
  TODO_TRIAGE_HISTORY_LIMIT,
  todoHasPendingExit,
  todoIsOverdue,
  todoSweepCheck,
} from './todoExits';

function makeTodo(patch: Partial<SecretaryTodo> = {}): SecretaryTodo {
  return {
    id: 't1',
    text: '修托盘图标',
    createdAt: 1_000,
    updatedAt: 1_000,
    ...patch,
  };
}

describe('todoExits', () => {
  it('consecutiveDeferCount counts trailing defers and resets on non-defer entries', () => {
    expect(consecutiveDeferCount(undefined)).toBe(0);
    expect(
      consecutiveDeferCount([
        { at: 1, by: 'secretary', outcome: 'defer', note: '等 A' },
        { at: 2, by: 'secretary', outcome: 'defer', note: '等 B' },
      ])
    ).toBe(2);
    expect(
      consecutiveDeferCount([
        { at: 1, by: 'secretary', outcome: 'defer', note: '等 A' },
        { at: 2, by: 'user', outcome: 'undo', note: '撤销' },
        { at: 3, by: 'secretary', outcome: 'defer', note: '等 C' },
      ])
    ).toBe(1);
    // 秘书自己 obsolete 再重开不能把连续推迟清零
    expect(
      consecutiveDeferCount([
        { at: 1, by: 'secretary', outcome: 'defer', note: '等 A' },
        { at: 2, by: 'secretary', outcome: 'defer', note: '等 B' },
        { at: 3, by: 'secretary', outcome: 'obsolete', note: '先关掉' },
      ])
    ).toBe(2);
  });

  it('appendTriage caps history at 20 entries keeping newest', () => {
    let entries = undefined as SecretaryTodo['triage'];
    for (let i = 0; i < 25; i += 1) {
      entries = appendTriage(entries, {
        at: i,
        by: 'secretary',
        outcome: 'defer',
        note: `n${i}`,
      });
    }
    expect(entries).toHaveLength(TODO_TRIAGE_HISTORY_LIMIT);
    expect(entries?.[0].note).toBe('n5');
    expect(entries?.[19].note).toBe('n24');
  });

  it('todoHasPendingExit & todoIsOverdue distinguish active waits from overdue/idle todos', () => {
    const now = 100_000;
    expect(todoHasPendingExit(makeTodo({ dueAt: now + 1000 }), now)).toBe(true);
    expect(todoHasPendingExit(makeTodo({ dueAt: now - 1000 }), now)).toBe(false);
    expect(todoIsOverdue(makeTodo({ dueAt: now - 1000 }), now)).toBe(true);
    expect(
      todoIsOverdue(
        makeTodo({ dueAt: now - 1000, waitingOn: { question: '做吗？', askedAt: now } }),
        now
      )
    ).toBe(false);
    expect(todoHasPendingExit(makeTodo({ waitFor: { text: '等发版', since: 1000 } }), now)).toBe(
      true
    );
    expect(
      todoHasPendingExit(
        makeTodo({ waitFor: { text: '等发版', since: 1000 }, firedAt: now - 10 }),
        now
      )
    ).toBe(false);
  });

  it('todoSweepCheck prioritizes fired & overdue over 7-day idle and ignores active/waitingOn', () => {
    const now = 1_000 + TODO_IDLE_MS + 100;
    expect(todoSweepCheck(makeTodo({ firedAt: now - 10 }), 'todo', now)).toEqual({
      needed: true,
      priority: 1,
      reason: 'fired',
    });
    expect(todoSweepCheck(makeTodo({ dueAt: now - 50 }), 'todo', now)).toEqual({
      needed: true,
      priority: 1,
      reason: 'overdue',
    });
    expect(todoSweepCheck(makeTodo(), 'todo', now)).toEqual({
      needed: true,
      priority: 2,
      reason: 'idle',
    });
    expect(todoSweepCheck(makeTodo(), 'problem', now)).toEqual({
      needed: true,
      priority: 2,
      reason: 'idle',
    });
    expect(todoSweepCheck(makeTodo(), 'active', now)).toEqual({ needed: false });
    expect(
      todoSweepCheck(makeTodo({ waitingOn: { question: '选哪个？', askedAt: now } }), 'todo', now)
    ).toEqual({ needed: false });
  });

  it('parsePrReference extracts repo and pr from URL, slug, and bare number', () => {
    expect(parsePrReference('https://github.com/J3n5en/EnsoCode/pull/1287')).toEqual({
      repo: 'J3n5en/EnsoCode',
      pr: 1287,
    });
    expect(parsePrReference('J3n5en/EnsoCode#42')).toEqual({ repo: 'J3n5en/EnsoCode', pr: 42 });
    expect(parsePrReference('#99')).toEqual({ pr: 99 });
    expect(parsePrReference('not-a-pr')).toBeNull();
  });

  it('buildDeferLimitQuestion includes prior defer reasons and 3 standard options', () => {
    const todo = makeTodo({
      triage: [
        { at: 1, by: 'secretary', outcome: 'defer', note: '等 nginx 迁移' },
        { at: 2, by: 'secretary', outcome: 'defer', note: '等证书续期方案' },
      ],
    });
    const built = buildDeferLimitQuestion(todo, '等 relay 迁移');
    expect(built.question).toContain('推迟 2 次');
    expect(built.question).toContain('等 nginx 迁移');
    expect(built.question).toContain('等 relay 迁移');
    expect(built.options).toEqual(['继续等', '现在派发', '关掉']);
  });

  it('localDateKey formats YYYY-MM-DD', () => {
    const ts = new Date(2026, 10, 5, 9, 30, 0).getTime();
    expect(localDateKey(ts)).toBe('2026-11-05');
  });
});
