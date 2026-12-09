import type { ProjectedMessage } from '@shared/types/agent';
import { describe, expect, it } from 'vitest';
import { buildTimeline, foldTimeline, type TimelineItem } from './timeline';

type ReminderTurn = Extract<TimelineItem, { kind: 'reminder-turns' }>;

const msg = (role: string, text: string, timestamp: number): ProjectedMessage => ({
  role,
  content: [{ type: 'text', text }],
  timestamp,
});

/** worker 拼的到点注入（与 src/agent/reminders.ts reminderNotice 一致） */
const injection = (id: string, label?: string, prompt = '巡检 GTD 半小时'): string =>
  `<agent-notification>\nReminder ${id}${label === undefined ? '' : ` "${label}"`} is due: you set it yourself with remind_me ` +
  'at 2026-01-01T06:00:00+08:00, due 2026-01-01T06:30:00+08:00. Your note:\n' +
  `${prompt}\n</agent-notification>`;

/** 一次提醒轮次：注入 + 一条回复（整轮用时按时间戳差算） */
const reminderTurn = (
  id: string,
  label: string | undefined,
  at: number,
  reply = '巡检完成，无变化'
): ProjectedMessage[] => [
  msg('user', injection(id, label), at),
  msg('assistant', reply, at + 4_000),
];

const fold = (messages: ProjectedMessage[], expanded: string[] = [], running = false) =>
  foldTimeline(buildTimeline(messages, running), running, new Set(expanded));

const groups = (items: TimelineItem[]): ReminderTurn[] =>
  items.filter((item): item is ReminderTurn => item.kind === 'reminder-turns');

describe('同一个提醒连续触发的轮次聚合成一行', () => {
  it('3 次触发合成 1 条，展开才平铺每次的注入原文与用时', () => {
    const messages = [
      ...reminderTurn('r0000000a', 'gtd 半小时巡检', 1_000),
      ...reminderTurn('r0000000b', 'gtd 半小时巡检', 2_000),
      ...reminderTurn('r0000000c', 'gtd 半小时巡检', 3_000),
    ];
    const folded = fold(messages);
    const [group] = groups(folded);
    expect(folded).toHaveLength(1);
    expect(group?.label).toBe('gtd 半小时巡检');
    expect(group?.turns).toHaveLength(3);
    expect(group?.turns.map((turn) => turn.at)).toEqual([1_000, 2_000, 3_000]);
    expect(group?.turns.every((turn) => turn.durationMs === 4_000)).toBe(true);
    expect(group?.turns[0]?.text).toContain('Reminder r0000000a "gtd 半小时巡检" is due');
    expect(group?.expanded).toBe(false);
    // 收起时不展示正文：回复行不在列表里
    expect(folded.some((item) => item.kind === 'text')).toBe(false);

    const opened = fold(messages, [group!.key]);
    expect(groups(opened)[0]?.expanded).toBe(true);
    expect(opened.filter((item) => item.kind === 'text')).toHaveLength(3);
  });

  it('不同提醒不混：各自一条，顺序不变', () => {
    const folded = fold([
      ...reminderTurn('r00000001', '巡检 A', 1_000),
      ...reminderTurn('r00000002', '巡检 A', 2_000),
      ...reminderTurn('r00000003', '巡检 B', 3_000),
      ...reminderTurn('r00000004', '巡检 B', 4_000),
    ]);
    expect(groups(folded).map((group) => group.label)).toEqual(['巡检 A', '巡检 B']);
    expect(groups(folded).map((group) => group.turns.length)).toEqual([2, 2]);
  });

  it('中间的普通用户消息断开聚合：之后的提醒不会并进前面那一条', () => {
    const folded = fold([
      ...reminderTurn('r00000005', '巡检', 1_000),
      ...reminderTurn('r00000006', '巡检', 2_000),
      msg('user', '顺便问一句', 3_000),
      msg('assistant', '好', 4_000),
      ...reminderTurn('r00000007', '巡检', 5_000),
    ]);
    const [group] = groups(folded);
    expect(groups(folded)).toHaveLength(1);
    expect(group?.turns.map((turn) => turn.at)).toEqual([1_000, 2_000]);
    // 断开之后的那次提醒仍是原来的用户行
    const rows = folded.filter((item) => item.kind === 'user') as Extract<
      TimelineItem,
      { kind: 'user' }
    >[];
    expect(rows.map((row) => row.text.includes('Reminder r00000007'))).toEqual([false, true]);
  });

  it('单次触发、旧历史的单条提醒照旧渲染成用户行，不消失也不报错', () => {
    const messages = [
      ...reminderTurn('r00000008', '巡检', 1_000),
      msg('user', '继续', 6_000),
      msg('assistant', '好', 7_000),
    ];
    const folded = fold(messages);
    const rows = folded.filter((item) => item.kind === 'user') as Extract<
      TimelineItem,
      { kind: 'user' }
    >[];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.text).toContain('Reminder r00000008');
    // 提醒轮次不走单轮折叠：由聚合行统一收
    expect(rows[0]?.canCollapse).toBe(false);
    expect(rows[1]?.canCollapse).toBe(true);
  });

  it('提醒和别的通知合批、或正文里另有内容时不聚合', () => {
    const mixed = `<agent-notification>\n${injection('r00000009', '巡检')
      .replace(/^<agent-notification>\n/, '')
      .replace(
        /\n<\/agent-notification>$/,
        ''
      )}\n\n---\n\n<background-task-update>\n- task-1-a: pnpm dev\n</background-task-update>\n</agent-notification>`;
    const folded = fold([
      msg('user', mixed, 1_000),
      msg('assistant', 'a', 2_000),
      msg('user', mixed, 3_000),
      msg('assistant', 'b', 4_000),
    ]);
    expect(groups(folded)).toHaveLength(0);
    expect(folded.filter((item) => item.kind === 'user')).toHaveLength(2);
  });

  it('进行中的那一轮仍原样显示，只有已完成的同系列触发被收起来', () => {
    const messages = [
      ...reminderTurn('r00000010', '巡检', 1_000),
      ...reminderTurn('r00000011', '巡检', 2_000),
      msg('user', injection('r00000012', '巡检'), 3_000),
    ];
    const folded = fold(messages, [], true);
    const [group] = groups(folded);
    expect(group?.turns.map((turn) => turn.at)).toEqual([1_000, 2_000]);
    const rows = folded.filter((item) => item.kind === 'user') as Extract<
      TimelineItem,
      { kind: 'user' }
    >[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text).toContain('Reminder r00000012');
  });

  it('会话状态行（分隔线 / 分代）不跨过合并，也不被收进聚合行里藏起来', () => {
    const messages = [
      ...reminderTurn('r00000020', '巡检', 1_000),
      ...reminderTurn('r00000021', '巡检', 100_000),
    ];
    const items = buildTimeline(messages, false, [], undefined, {
      runDividers: [{ key: 'divider-1', at: 90_000, text: '第 2 次执行' }],
    });
    expect(items.some((item) => item.kind === 'divider')).toBe(true);
    const folded = foldTimeline(items, false, new Set());
    expect(groups(folded)).toHaveLength(0);
    expect(folded.some((item) => item.kind === 'divider')).toBe(true);
    expect(folded.filter((item) => item.kind === 'user')).toHaveLength(2);
  });
});
