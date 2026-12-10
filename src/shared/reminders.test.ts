import { describe, expect, it } from 'vitest';
import {
  buildReminder,
  formatReminderClock,
  formatReminderDuration,
  formatReminderRemaining,
  formatReminderTooltip,
  hasPendingReminder,
  nextPendingReminder,
  parseReminderDelay,
  parseReminderDraft,
  parseReminderFile,
  parseReminderInjection,
  pauseReminder,
  REMINDER_MAX_DELAY_MS,
  REMINDER_MIN_DELAY_MS,
  REMINDER_MIN_EVERY_MS,
  REMINDER_OVERDUE_GRACE_MS,
  type ReminderDraft,
  reminderDraftError,
  reminderInjectionKey,
  reminderSeriesKey,
  remindersOf,
  resumeDueAt,
  resumeReminder,
  type SessionReminder,
} from './reminders';

const reminder = (overrides: Partial<SessionReminder> = {}): SessionReminder => ({
  id: 'r0000000a',
  sessionId: 'root',
  dueAt: 1_000,
  createdAt: 0,
  prompt: 'check CI',
  ifIdle: true,
  chain: 1,
  ...overrides,
});

describe('parseReminderFile', () => {
  it('坏文件返回空表，不抛', () => {
    for (const value of [null, 'x', 1, [], { version: 2 }, { version: 1, reminders: 'x' }]) {
      expect(parseReminderFile(value)).toEqual({ version: 1, reminders: [], chains: {} });
    }
  });

  it('脏条目逐条丢弃，合法的保留；重复 id 只留第一条', () => {
    const good = reminder();
    const parsed = parseReminderFile({
      version: 1,
      reminders: [
        good,
        { ...good, id: 'bad' },
        { ...good, id: 'r0000000b', sessionId: '' },
        { ...good, id: 'r0000000c', dueAt: 'soon' },
        { ...good, id: 'r0000000d', prompt: '' },
        { ...good, id: 'r0000000e', ifIdle: 'yes' },
        { ...good, id: 'r0000000f', chain: 0 },
        { ...good, id: 'r00000010', label: 'x'.repeat(81) },
        { ...good, prompt: 'dup' },
        reminder({ id: 'r00000011', sessionId: 'root::cw-a', label: 'ci' }),
      ],
      chains: { root: 2, bad: -1, worse: 'x' },
    });
    expect(parsed.reminders.map((item) => item.id)).toEqual(['r0000000a', 'r00000011']);
    expect(parsed.reminders[1]).toMatchObject({ label: 'ci', sessionId: 'root::cw-a' });
    expect(parsed.chains).toEqual({ root: 2 });
  });
});

describe('remindersOf', () => {
  it('只取根会话自己和它的子会话，按到点时间排序', () => {
    const file = parseReminderFile({
      version: 1,
      reminders: [
        reminder({ id: 'r00000001', dueAt: 3 }),
        reminder({ id: 'r00000002', sessionId: 'root::cw-a', dueAt: 1 }),
        reminder({ id: 'r00000003', sessionId: 'root2', dueAt: 2 }),
        reminder({ id: 'r00000004', sessionId: 'other::root', dueAt: 2 }),
      ],
      chains: {},
    });
    expect(remindersOf(file, 'root').map((item) => item.id)).toEqual(['r00000002', 'r00000001']);
  });
});

describe('hasPendingReminder', () => {
  it('未到点或到点不足宽限期算在等；过期超过宽限期不算', () => {
    expect(hasPendingReminder([], 0)).toBe(false);
    expect(hasPendingReminder([reminder({ dueAt: 10_000 })], 0)).toBe(true);
    expect(hasPendingReminder([reminder({ dueAt: 0 })], REMINDER_OVERDUE_GRACE_MS - 1)).toBe(true);
    expect(hasPendingReminder([reminder({ dueAt: 0 })], REMINDER_OVERDUE_GRACE_MS + 1)).toBe(false);
  });
});

describe('nextPendingReminder 与展示格式化', () => {
  const t = (key: string, params?: Record<string, string | number>) =>
    params ? key.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(params[k] ?? '')) : key;

  it('返回最早一条仍在等的提醒并统计未过期总数，过期项被过滤', () => {
    const now = new Date(2026, 4, 1, 14, 20, 0).getTime();
    const first = reminder({
      id: 'r00000002',
      dueAt: now + 3 * 60_000,
      label: '检查 Beta #153',
    });
    const second = reminder({ id: 'r00000003', dueAt: now + 10 * 60_000, label: '第二条' });
    const expired = reminder({
      id: 'r00000004',
      dueAt: now - REMINDER_OVERDUE_GRACE_MS - 1,
      label: '过期',
    });
    const view = nextPendingReminder([second, expired, first], now);
    expect(view).toEqual({
      id: 'r00000002',
      dueAt: first.dueAt,
      label: '检查 Beta #153',
      count: 2,
    });
    expect(formatReminderClock(first.dueAt)).toBe('14:23');
    expect(formatReminderRemaining(first.dueAt, now, t)).toBe('in 3m');
    expect(formatReminderTooltip(view!, now, t)).toBe(
      'Waiting for reminder · 14:23 (in 3m) — 检查 Beta #153 — 2 reminders'
    );
    expect(nextPendingReminder([expired], now)).toBeUndefined();
  });
});

describe('暂停与恢复', () => {
  const now = 10_000_000;

  it('暂停只记时刻不动 dueAt，恢复保留剩余时间且不早于最小间隔', () => {
    const item = reminder({ id: 'r00000011', dueAt: now + 20 * 60_000 });
    const paused = pauseReminder(item, now);
    expect(paused).toMatchObject({ paused: true, pausedAt: now, dueAt: item.dueAt });
    expect(pauseReminder(paused, now + 1)).toBe(paused);
    // 暂停 5 分钟后再恢复：仍剩 20 分钟
    expect(resumeReminder(paused, now + 5 * 60_000).dueAt).toBe(now + 25 * 60_000);
    // 已经过点很久的提醒恢复时按最小间隔重排，不会恢复即触发
    const overdue = pauseReminder(reminder({ dueAt: now - 60 * 60_000 }), now - 60 * 60_000);
    expect(resumeDueAt(overdue, now)).toBe(now + REMINDER_MIN_DELAY_MS);
    expect(resumeReminder(overdue, now)).not.toHaveProperty('paused');
    expect(resumeReminder(overdue, now)).not.toHaveProperty('pausedAt');
  });

  it('暂停的不算待触发：侧栏提醒点与下一条都跳过它', () => {
    const now2 = 1_000_000;
    const paused = { ...reminder({ dueAt: now2 + 60_000 }), paused: true };
    const active = reminder({ id: 'r00000012', dueAt: now2 + 120_000 });
    expect(hasPendingReminder([paused], now2)).toBe(false);
    expect(hasPendingReminder([paused, active], now2)).toBe(true);
    expect(nextPendingReminder([paused, active], now2)?.id).toBe('r00000012');
    expect(nextPendingReminder([paused], now2)).toBeUndefined();
  });

  it('落盘往返保留暂停与来源，坏组合逐条丢弃', () => {
    const paused = {
      ...reminder({ id: 'r00000013', dueAt: 5_000 }),
      paused: true,
      pausedAt: 4_000,
    };
    const user = { ...reminder({ id: 'r00000014', dueAt: 6_000 }), origin: 'user' as const };
    const parsed = parseReminderFile({ version: 1, reminders: [paused, user] });
    expect(parsed.reminders).toEqual([paused, user]);
    const bad = parseReminderFile({
      version: 1,
      reminders: [
        { ...reminder({ id: 'r00000015' }), pausedAt: 4_000 },
        { ...reminder({ id: 'r00000016' }), paused: 'yes' },
        { ...reminder({ id: 'r00000017' }), origin: 'agent' },
      ],
    });
    expect(bad.reminders).toEqual([]);
  });
});

describe('界面草稿', () => {
  const now = 1_000_000_000;

  it('间隔与一次性二选一，边界按 remind_me 的限制', () => {
    expect(reminderDraftError({ prompt: ' ' }, now)).toBe('prompt-required');
    expect(reminderDraftError({ prompt: 'x' }, now)).toBe('timing-required');
    expect(reminderDraftError({ prompt: 'x', everyMs: 60_000, inMs: 60_000 }, now)).toBe(
      'timing-conflict'
    );
    expect(reminderDraftError({ prompt: 'x', everyMs: REMINDER_MIN_EVERY_MS - 1 }, now)).toBe(
      'every-too-short'
    );
    expect(reminderDraftError({ prompt: 'x', everyMs: REMINDER_MAX_DELAY_MS + 1 }, now)).toBe(
      'every-too-long'
    );
    expect(reminderDraftError({ prompt: 'x', inMs: REMINDER_MIN_DELAY_MS - 1 }, now)).toBe(
      'delay-too-short'
    );
    expect(reminderDraftError({ prompt: 'x', everyMs: 60 * 60_000 }, now)).toBeUndefined();
    expect(reminderDraftError({ prompt: 'x', inMs: 5 * 60_000 }, now)).toBeUndefined();
  });

  it('新建重复提醒：从现在起算，默认 7 天有效期，来源标记为用户', () => {
    const built = buildReminder(
      { id: 'r00000021', sessionId: 's1', now },
      {
        prompt: ' 巡检 ',
        label: 'gtd',
        everyMs: 30 * 60_000,
      }
    );
    expect(built).toMatchObject({
      ok: true,
      reminder: {
        id: 'r00000021',
        sessionId: 's1',
        dueAt: now + 30 * 60_000,
        prompt: '巡检',
        label: 'gtd',
        everyMs: 30 * 60_000,
        origin: 'user',
        chain: 1,
        ifIdle: true,
      },
    });
  });

  it('只改提示词不动排期；改间隔从此刻重排；暂停状态保留', () => {
    const existing = buildReminder(
      { id: 'r00000022', sessionId: 's1', now },
      {
        prompt: 'a',
        everyMs: 30 * 60_000,
      }
    );
    if (!existing.ok) throw new Error('setup');
    const paused = { ...existing.reminder, paused: true, pausedAt: now + 60_000 };
    const renamed = buildReminder(
      { id: 'x', sessionId: 's1', now: now + 5 * 60_000, existing: paused },
      {
        prompt: 'b',
        label: '新名字',
        everyMs: 30 * 60_000,
      }
    );
    expect(renamed).toMatchObject({
      ok: true,
      reminder: { id: 'r00000022', dueAt: existing.reminder.dueAt, prompt: 'b', paused: true },
    });
    const rearmed = buildReminder(
      { id: 'x', sessionId: 's1', now: now + 5 * 60_000, existing: paused },
      {
        prompt: 'b',
        everyMs: 10 * 60_000,
      }
    );
    expect(rearmed).toMatchObject({
      ok: true,
      reminder: { dueAt: now + 15 * 60_000, everyMs: 10 * 60_000 },
    });
  });

  it('改成一次性时清掉间隔与有效期', () => {
    const existing = buildReminder(
      { id: 'r00000023', sessionId: 's1', now },
      {
        prompt: 'a',
        everyMs: 60 * 60_000,
      }
    );
    if (!existing.ok) throw new Error('setup');
    const once = buildReminder(
      { id: 'x', sessionId: 's1', now: now + 60_000, existing: existing.reminder },
      {
        prompt: 'a',
        inMs: 5 * 60_000,
      }
    );
    if (!once.ok) throw new Error('build');
    expect(once.reminder).not.toHaveProperty('everyMs');
    expect(once.reminder).not.toHaveProperty('expiresAt');
    expect(once.reminder.dueAt).toBe(now + 60_000 + 5 * 60_000);
  });
});

describe('间隔文案', () => {
  it('parseReminderDelay 与 formatReminderDuration 往返常见写法', () => {
    expect(parseReminderDelay('30m')).toBe(30 * 60_000);
    expect(parseReminderDelay('2h')).toBe(2 * 3_600_000);
    expect(parseReminderDelay('90')).toBe(90_000);
    expect(parseReminderDelay('nope')).toBeUndefined();
    expect(formatReminderDuration(30 * 60_000)).toBe('30 minutes');
    expect(formatReminderDuration(2 * 3_600_000)).toBe('2 hours');
  });
});

describe('落盘往返', () => {
  it('界面草稿落到存储上的记录一定能被重新读回', () => {
    const now = 1_000_000;
    for (const draft of [
      { prompt: 'repeat', everyMs: 90_000.4 },
      { prompt: 'once', inMs: 30_000.7 },
      { prompt: 'label', label: 'x', everyMs: 60_000 },
    ]) {
      const parsed = parseReminderDraft(draft);
      expect(parsed).toBeDefined();
      const built = buildReminder(
        { id: 'r00000001', sessionId: 'root', now },
        parsed as ReminderDraft
      );
      expect(built.ok).toBe(true);
      if (!built.ok) continue;
      const reloaded = parseReminderFile({
        version: 1,
        reminders: [built.reminder],
        chains: {},
      });
      // 写进去的被读回时丢掉 = 用户建的提醒在 worker 重启后静默消失
      expect(reloaded.reminders).toHaveLength(1);
    }
  });
});

describe('到点注入的识别（渲染层据此聚合提醒轮次）', () => {
  const notice = (
    id: string,
    options: {
      label?: string;
      prompt?: string;
      late?: boolean;
      repeatNote?: string;
      /** 用户在设置里建的提醒；缺省是会话自己 remind_me 定的 */
      fromSettings?: boolean;
      /** 旧版本注入的引导句是 Your note: */
      oldTail?: boolean;
    } = {}
  ): string =>
    `Reminder ${id}${options.label === undefined ? '' : ` "${options.label}"`} is due: ` +
    (options.fromSettings
      ? 'the user set it in Settings at 2026-01-01T06:00:00+08:00, due 2026-01-01T06:30:00+08:00.' +
        ' Do not cancel it unless it is done with its purpose.'
      : 'you set it yourself with remind_me at 2026-01-01T06:00:00+08:00, due 2026-01-01T06:30:00+08:00.') +
    (options.late
      ? ' It came due while EnsoCode was restarting or not running, so it is delivered late (now 2026-01-01T09:00:00+08:00).'
      : '') +
    (options.repeatNote ?? '') +
    `${options.oldTail ? ' Your note:' : ' The note:'}\n${options.prompt ?? '巡检 GTD 半小时'}`;

  const inject = (...notices: string[]): string =>
    `<agent-notification>\n${notices.join('\n\n---\n\n')}\n</agent-notification>`;

  it('认出 id、label 与 note 原文', () => {
    const text = inject(notice('r62236e1d', { label: 'gtd 半小时巡检' }));
    const injection = parseReminderInjection(text);
    expect(injection?.reminders).toEqual([
      { id: 'r62236e1d', label: 'gtd 半小时巡检', prompt: '巡检 GTD 半小时' },
    ]);
    expect(injection?.body).toBe(notice('r62236e1d', { label: 'gtd 半小时巡检' }));
    expect(text).toContain(injection?.body ?? '');
  });

  it('没有 label、延迟投递、多条合批都认得', () => {
    expect(
      parseReminderInjection(inject(notice('r00000001', { prompt: '看 CI' })))?.reminders
    ).toEqual([{ id: 'r00000001', prompt: '看 CI' }]);
    expect(
      parseReminderInjection(inject(notice('r00000002', { late: true })))?.reminders[0]?.id
    ).toBe('r00000002');
    const bundled = parseReminderInjection(
      inject(notice('r00000003', { label: 'A' }), notice('r00000004', { label: 'B' }))
    );
    expect(bundled?.reminders.map((item) => item.label)).toEqual(['A', 'B']);
  });

  it('重复提醒的自动续期说明也认得（同一行里拼在 Your note 之前）', () => {
    const rearmed =
      ' This is a repeating reminder (every 30m, automatically re-armed for 2026-01-01T07:00:00+08:00): ' +
      'do NOT call remind_me again to re-arm it; call turn_discard if nothing changed, ' +
      'or reminder_cancel(id="r00000009") once done.';
    expect(
      parseReminderInjection(
        inject(notice('r00000009', { label: 'gtd 半小时巡检', repeatNote: rearmed }))
      )?.reminders[0]?.label
    ).toBe('gtd 半小时巡检');
    // 到期的那一条
    expect(
      parseReminderInjection(
        inject(
          notice('r0000000a', {
            repeatNote:
              ' This repeating reminder (every 30m) has reached its expiry and will not fire again.',
          })
        )
      )?.reminders[0]?.id
    ).toBe('r0000000a');
  });

  it('当前注入形态：The note: 引导、用户在设置里建的提醒都认得', () => {
    // 会话自己定的（现在用 The note:）
    expect(
      parseReminderInjection(inject(notice('r00000030', { label: '巡检' })))?.reminders
    ).toEqual([{ id: 'r00000030', label: '巡检', prompt: '巡检 GTD 半小时' }]);
    // 用户在设置里建的提醒：来源不同，同样是到点注入
    expect(
      parseReminderInjection(inject(notice('r00000031', { label: '喝水', fromSettings: true })))
        ?.reminders
    ).toEqual([{ id: 'r00000031', label: '喝水', prompt: '巡检 GTD 半小时' }]);
    // 设置里建 + 自动续期的重复提醒
    expect(
      parseReminderInjection(
        inject(
          notice('r00000032', {
            fromSettings: true,
            repeatNote:
              ' This is a repeating reminder (every 30m, automatically re-armed for 2026-01-01T07:00:00+08:00): ' +
              'do NOT call remind_me again to re-arm it; call turn_discard if nothing changed, ' +
              'or reminder_cancel(id="r00000032") once done.',
          })
        )
      )?.reminders[0]?.id
    ).toBe('r00000032');
    // 升级前的旧历史（Your note:）仍要认，否则老会话的提醒块不会聚合
    expect(
      parseReminderInjection(inject(notice('r00000033', { label: '巡检', oldTail: true })))
        ?.reminders[0]?.label
    ).toBe('巡检');
  });

  it('label 里带引号或换行也能取回来', () => {
    const label = '巡检 "A" 组\n第二行';
    expect(
      parseReminderInjection(inject(notice('r00000005', { label })))?.reminders[0]?.label
    ).toBe(label);
  });

  it('不是提醒注入的形态一律不认，绝不猜测用户正文', () => {
    // 用户自己打的字
    expect(parseReminderInjection('记得半小时后看 GTD')).toBeNull();
    // 没有 injection 包裹层
    expect(parseReminderInjection(notice('r00000006', { label: 'x' }))).toBeNull();
    // 包裹层里是别的东西（子代理通知 / 后台任务）
    expect(
      parseReminderInjection(inject('Subagent "x" (agentId a, runId b) ok after 2s.'))
    ).toBeNull();
    // 提醒和后台任务通知合批：不拆，整条按原样渲染
    expect(
      parseReminderInjection(
        inject(
          notice('r00000007'),
          '<background-task-update>\n- task-1-a: pnpm dev\n</background-task-update>'
        )
      )
    ).toBeNull();
    // 包裹层前后还有别的正文
    expect(parseReminderInjection(`先说一句\n${inject(notice('r00000008'))}`)).toBeNull();
    expect(parseReminderInjection('<agent-notification>\n\n</agent-notification>')).toBeNull();
  });

  it('聚合身份看 label，没 label 退回 note 原文：id 每次重新 remind_me 都会换', () => {
    const first = parseReminderInjection(inject(notice('r00000011', { label: '巡检' })));
    const second = parseReminderInjection(inject(notice('r00000012', { label: '巡检' })));
    const other = parseReminderInjection(inject(notice('r00000013', { label: '别的' })));
    expect(reminderSeriesKey(first!.reminders[0]!)).toBe(reminderSeriesKey(second!.reminders[0]!));
    expect(reminderSeriesKey(first!.reminders[0]!)).not.toBe(
      reminderSeriesKey(other!.reminders[0]!)
    );
    const a = parseReminderInjection(inject(notice('r00000014', { prompt: '看 CI' })));
    const b = parseReminderInjection(inject(notice('r00000015', { prompt: '看 CI' })));
    const c = parseReminderInjection(inject(notice('r00000016', { prompt: '看部署' })));
    expect(reminderSeriesKey(a!.reminders[0]!)).toBe(reminderSeriesKey(b!.reminders[0]!));
    expect(reminderSeriesKey(a!.reminders[0]!)).not.toBe(reminderSeriesKey(c!.reminders[0]!));
  });
});

describe('合批注入的聚合身份', () => {
  const inject = (...bodies: string[]): string =>
    `<agent-notification>\n${bodies.join('\n\n---\n\n')}\n</agent-notification>`;
  const notice = (id: string, label: string): string =>
    `Reminder ${id} "${label}" is due: you set it yourself with remind_me at 2026-01-01T06:00:00+08:00, ` +
    'due 2026-01-01T06:30:00+08:00. Your note:\n巡检';

  it('同一批的组成相同才算同一条，[A,B] 不会和 [A] 混在一起', () => {
    const ab = reminderInjectionKey(
      parseReminderInjection(inject(notice('r00000021', 'A'), notice('r00000022', 'B')))!
    );
    const abAgain = reminderInjectionKey(
      parseReminderInjection(inject(notice('r00000023', 'A'), notice('r00000024', 'B')))!
    );
    const onlyA = reminderInjectionKey(parseReminderInjection(inject(notice('r00000025', 'A')))!);
    expect(abAgain).toBe(ab);
    expect(onlyA).not.toBe(ab);
  });
});
