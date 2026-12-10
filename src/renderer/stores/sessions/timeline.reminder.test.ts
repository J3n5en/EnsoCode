import type { ProjectedMessage } from '@shared/types/agent';
import { describe, expect, it } from 'vitest';
import { buildTimeline, foldTimeline, type TimelineItem } from './timeline';

type ReminderGroup = Extract<TimelineItem, { kind: 'reminder-turns' }>;
type UserRow = Extract<TimelineItem, { kind: 'user' }>;

const msg = (role: string, text: string, timestamp: number): ProjectedMessage => ({
  role,
  content: [{ type: 'text', text }],
  timestamp,
});

/**
 * worker 拼的到点注入（与 src/agent/reminders.ts reminderNotice 一致）：
 * 会话自己定的 / 用户在设置里建的两种来源，引导句是 `The note:`。
 */
const injection = (
  id: string,
  label?: string,
  prompt = '巡检 GTD 半小时',
  fromSettings = false
): string =>
  `<agent-notification>\nReminder ${id}${label === undefined ? '' : ` "${label}"`} is due: ` +
  (fromSettings
    ? 'the user set it in Settings at 2026-01-01T06:00:00+08:00, due 2026-01-01T06:30:00+08:00.' +
      ' Do not cancel it unless it is done with its purpose.'
    : 'you set it yourself with remind_me at 2026-01-01T06:00:00+08:00, due 2026-01-01T06:30:00+08:00.') +
  ` The note:\n${prompt}\n</agent-notification>`;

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

const fold = (
  messages: ProjectedMessage[],
  options: { expanded?: string[]; running?: boolean; autoCollapse?: boolean } = {}
) =>
  foldTimeline(
    buildTimeline(messages, options.running === true),
    options.running === true,
    new Set(options.expanded ?? []),
    {
      ...(options.autoCollapse ? { autoCollapseCompletedTurns: true } : {}),
    }
  );

const groups = (items: TimelineItem[]): ReminderGroup[] =>
  items.filter((item): item is ReminderGroup => item.kind === 'reminder-turns');
const userRows = (items: TimelineItem[]): UserRow[] =>
  items.filter((item): item is UserRow => item.kind === 'user');
const kinds = (items: TimelineItem[]): string[] => items.map((item) => item.kind);

describe('同一个提醒连续触发的历史轮次聚合成一行', () => {
  it('3 次触发：前 2 次合成 1 条，最新一轮保持展开（与自动折叠轮次的约定一致）', () => {
    const messages = [
      ...reminderTurn('r0000000a', 'gtd 半小时巡检', 1_000),
      ...reminderTurn('r0000000b', 'gtd 半小时巡检', 2_000),
      ...reminderTurn('r0000000c', 'gtd 半小时巡检', 3_000),
    ];
    const folded = fold(messages);
    const [group] = groups(folded);
    expect(kinds(folded)).toEqual(['reminder-turns', 'user', 'text']);
    expect(group?.label).toBe('gtd 半小时巡检');
    expect(group?.turns.map((turn) => turn.at)).toEqual([1_000, 2_000]);
    expect(group?.turns.every((turn) => turn.durationMs === 4_000)).toBe(true);
    expect(group?.turns[0]?.text).toContain('Reminder r0000000a "gtd 半小时巡检" is due');
    expect(group?.expanded).toBe(false);
    // 最新一轮原样，还是完整的用户行
    expect(userRows(folded)[0]?.text).toContain('Reminder r0000000c');
  });

  it('下一次触发后，上一轮并进聚合行、计数 +1', () => {
    const three = [
      ...reminderTurn('r00000011', '巡检', 1_000),
      ...reminderTurn('r00000012', '巡检', 2_000),
      ...reminderTurn('r00000013', '巡检', 3_000),
    ];
    expect(groups(fold(three))[0]?.turns).toHaveLength(2);
    const four = [...three, ...reminderTurn('r00000014', '巡检', 4_000)];
    const folded = fold(four);
    expect(groups(folded)[0]?.turns.map((turn) => turn.at)).toEqual([1_000, 2_000, 3_000]);
    expect(userRows(folded).map((row) => row.text.includes('r00000014'))).toEqual([true]);
  });

  it('展开后才逐次平铺：每一次的原文紧跟着那一轮的回复', () => {
    const messages = [
      ...reminderTurn('r00000020', '巡检', 1_000, '第一次：无变化'),
      ...reminderTurn('r00000021', '巡检', 2_000, '第二次：CI 红了'),
      ...reminderTurn('r00000022', '巡检', 3_000, '看的这一轮'),
    ];
    const folded = fold(messages);
    expect(kinds(folded)).toEqual(['reminder-turns', 'user', 'text']);
    const opened = fold(messages, { expanded: [groups(folded)[0]!.key] });
    expect(kinds(opened)).toEqual([
      'reminder-turns',
      'reminder-turn',
      'text',
      'reminder-turn',
      'text',
      'user',
      'text',
    ]);
    const [first, second] = opened.filter(
      (item): item is Extract<TimelineItem, { kind: 'reminder-turn' }> =>
        item.kind === 'reminder-turn'
    );
    expect(first?.at).toBe(1_000);
    expect(first?.text).toContain('r00000020');
    expect(second?.at).toBe(2_000);
    expect(second?.text).toContain('r00000021');
    expect(opened[2]).toMatchObject({ kind: 'text', text: '第一次：无变化' });
    expect(opened[4]).toMatchObject({ kind: 'text', text: '第二次：CI 红了' });
  });

  it('不同提醒不混：各自一条，顺序不变', () => {
    const folded = fold([
      ...reminderTurn('r00000030', '巡检 A', 1_000),
      ...reminderTurn('r00000031', '巡检 A', 2_000),
      ...reminderTurn('r00000032', '巡检 B', 3_000),
      ...reminderTurn('r00000033', '巡检 B', 4_000),
      ...reminderTurn('r00000034', '巡检 B', 5_000),
    ]);
    expect(groups(folded).map((group) => group.label)).toEqual(['巡检 A', '巡检 B']);
    expect(groups(folded).map((group) => group.turns.length)).toEqual([2, 2]);
  });

  it('中间的普通用户消息断开聚合：之后的提醒不会并进前面那一条', () => {
    const folded = fold([
      ...reminderTurn('r00000040', '巡检', 1_000),
      ...reminderTurn('r00000041', '巡检', 2_000),
      msg('user', '顺便问一句', 3_000),
      msg('assistant', '好', 4_000),
      ...reminderTurn('r00000042', '巡检', 5_000),
      ...reminderTurn('r00000043', '巡检', 6_000),
    ]);
    const [group] = groups(folded);
    expect(groups(folded)).toHaveLength(1);
    expect(group?.turns.map((turn) => turn.at)).toEqual([1_000, 2_000]);
    // 断开之后的那串重新起一组：4_000 那次聚合，6_000 是最新不折
    expect(groups(fold([...reminderTurn('r00000044', '巡检', 7_000)]))).toHaveLength(0);
  });

  it('单次触发、旧历史的单条提醒照旧渲染成用户行，不消失也不报错', () => {
    const messages = [
      ...reminderTurn('r00000050', '巡检', 1_000),
      msg('user', '继续', 6_000),
      msg('assistant', '好', 7_000),
    ];
    const folded = fold(messages);
    expect(groups(folded)).toHaveLength(0);
    const rows = userRows(folded);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.text).toContain('Reminder r00000050');
    // 单次提醒轮次仍可手动折叠，行为与改动前一致
    expect(rows[0]?.canCollapse).toBe(true);
    expect(rows[0]?.collapsed).toBeUndefined();
  });

  it('自动折叠开着时：单次提醒轮次照旧收起，聚合行照旧是一行', () => {
    const single = fold(
      [
        ...reminderTurn('r00000060', '巡检', 1_000),
        msg('user', '继续', 6_000),
        msg('assistant', '好', 7_000),
      ],
      { autoCollapse: true }
    );
    expect(groups(single)).toHaveLength(0);
    expect(userRows(single)[0]?.collapsed).toBe(true);

    const grouped = fold(
      [
        ...reminderTurn('r00000061', '巡检', 1_000),
        ...reminderTurn('r00000062', '巡检', 2_000),
        ...reminderTurn('r00000063', '巡检', 3_000),
        msg('user', '继续', 8_000),
        msg('assistant', '好', 9_000),
      ],
      { autoCollapse: true }
    );
    expect(kinds(grouped)[0]).toBe('reminder-turns');
    expect(groups(grouped)[0]?.turns).toHaveLength(3);
  });

  it('提醒和别的通知合批、或正文里另有内容时不聚合', () => {
    const notice = injection('r00000070', '巡检')
      .replace(/^<agent-notification>\n/, '')
      .replace(/\n<\/agent-notification>$/, '');
    const mixed = `<agent-notification>\n${notice}\n\n---\n\n<background-task-update>\n- task-1-a: pnpm dev\n</background-task-update>\n</agent-notification>`;
    const folded = fold([
      msg('user', mixed, 1_000),
      msg('assistant', 'a', 2_000),
      msg('user', mixed, 3_000),
      msg('assistant', 'b', 4_000),
      msg('user', mixed, 5_000),
      msg('assistant', 'c', 6_000),
    ]);
    expect(groups(folded)).toHaveLength(0);
    expect(userRows(folded)).toHaveLength(3);
  });

  it('会话状态行（分隔线 / 分代）不跨过合并，也不被收进聚合行里藏起来', () => {
    const messages = [
      ...reminderTurn('r00000080', '巡检', 1_000),
      ...reminderTurn('r00000081', '巡检', 80_000),
      ...reminderTurn('r00000082', '巡检', 100_000),
    ];
    // 分隔线正好落在前两次触发之间：不能跨过它合并
    const items = buildTimeline(messages, false, [], undefined, {
      runDividers: [{ key: 'divider-1', at: 50_000, text: '第 2 次执行' }],
    });
    expect(items.some((item) => item.kind === 'divider')).toBe(true);
    const folded = foldTimeline(items, false, new Set());
    expect(groups(folded)).toHaveLength(0);
    expect(folded.some((item) => item.kind === 'divider')).toBe(true);
    expect(userRows(folded)).toHaveLength(3);
  });

  it('同一个会话折叠多次时聚合行的 key 不变（展开态不会自己弹回去）', () => {
    const messages = [
      ...reminderTurn('r00000090', '巡检', 1_000),
      ...reminderTurn('r00000091', '巡检', 2_000),
      ...reminderTurn('r00000092', '巡检', 3_000),
    ];
    const first = fold(messages);
    const again = fold(messages);
    expect(groups(again)[0]?.key).toBe(groups(first)[0]?.key);
    const opened = fold(messages, { expanded: [groups(first)[0]!.key] });
    expect(groups(opened)[0]?.expanded).toBe(true);
  });
});

describe('聚合行与展开行的 key', () => {
  it('展开后每一行的 key 互不相同（最后一条触发的行不能和聚合行撞）', () => {
    const messages = [
      ...reminderTurn('r00000100', '巡检', 1_000),
      ...reminderTurn('r00000101', '巡检', 2_000),
      ...reminderTurn('r00000102', '巡检', 3_000),
    ];
    const folded = fold(messages);
    const opened = fold(messages, { expanded: [groups(folded)[0]!.key] });
    const keys = opened.map((item) => item.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('当前注入形态（用户在设置里建的重复提醒）同样聚合成一行', () => {
    const settingsTurn = (id: string, at: number): ProjectedMessage[] => [
      msg('user', injection(id, '喝水', '每半小时喝水', true), at),
      msg('assistant', '好', at + 2_000),
    ];
    const folded = fold([
      ...settingsTurn('r00000110', 1_000),
      ...settingsTurn('r00000111', 2_000),
      ...settingsTurn('r00000112', 3_000),
    ]);
    const [group] = groups(folded);
    expect(group?.label).toBe('喝水');
    expect(group?.turns.map((turn) => turn.at)).toEqual([1_000, 2_000]);
    // 最新一轮仍展开，与 ReminderBar 的显示开关无关（聚合只读时间线）
    expect(userRows(folded)).toHaveLength(1);
  });
});
