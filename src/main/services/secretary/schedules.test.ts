import { NO_OUTPUT_PROMPT_INSTRUCTION } from '@shared/noOutputSentinel';
import { parseProfile } from '@shared/secretary/parse';
import type {
  SecretaryAuditEntry,
  SecretaryProfile,
  SecretarySchedule,
  SecretaryTodo,
} from '@shared/types/secretary';
import { describe, expect, it } from 'vitest';
import {
  createSecretaryScheduleHandlers,
  DAILY_BRIEF_ID,
  fireDue,
  isTodoSweepDue,
  listSchedules,
  nextRunAt,
  removeSchedule,
  type SchedulePorts,
  scheduleContactLabel,
  skipMissedCron,
  syncSystemSchedules,
  todoReminderId,
} from './schedules';

/** 本地时间构造，cron 按本地时区解释 */
const at = (hour: number, minute = 0, day = 13): number =>
  new Date(2026, 10, day, hour, minute, 0, 0).getTime();
const iso = (ms: number): string => new Date(ms).toISOString();

function profile(extra: Partial<SecretaryProfile> = {}): SecretaryProfile {
  const base = parseProfile({});
  if (!base) throw new Error('default profile');
  return { ...base, ...extra };
}

function todo(extra: Partial<SecretaryTodo> = {}): SecretaryTodo {
  return { id: 't1', text: '交周报', createdAt: 0, updatedAt: 0, ...extra };
}

interface Harness {
  ports: SchedulePorts;
  state: {
    schedules: SecretarySchedule[];
    audit: SecretaryAuditEntry[];
    now: number;
    saves: number;
    published: number;
  };
}

function harness(schedules: SecretarySchedule[] = [], now = at(9)): Harness {
  const state: Harness['state'] = {
    schedules: structuredClone(schedules),
    audit: [],
    now,
    saves: 0,
    published: 0,
  };
  let seq = 0;
  const ports: SchedulePorts = {
    schedules: () => structuredClone(state.schedules),
    saveSchedules: (list) => {
      state.schedules = structuredClone(list);
      state.saves += 1;
    },
    audit: (entry) => state.audit.push(entry),
    newId: () => `id-${++seq}`,
    now: () => state.now,
    publish: () => {
      state.published += 1;
    },
  };
  return { ports, state };
}

function once(extra: Partial<SecretarySchedule> = {}): SecretarySchedule {
  return {
    id: 's1',
    name: '提醒',
    prompt: '看看进展',
    createdAt: at(8),
    at: iso(at(10)),
    ...extra,
  } as SecretarySchedule;
}

function cron(extra: Partial<SecretarySchedule> = {}): SecretarySchedule {
  return {
    id: 's2',
    name: '每日简报',
    prompt: '写简报',
    createdAt: at(8),
    cron: '0 10 * * *',
    ...extra,
  } as SecretarySchedule;
}

describe('到点触发', () => {
  it('一次性定时到点投递一次并从列表删除', () => {
    const fired = fireDue([once()], at(10));
    expect(fired.updates).toHaveLength(1);
    expect(fired.updates[0]).toMatchObject({ kind: 'schedule', scheduleId: 's1' });
    expect(fired.updates[0].text).toContain('看看进展');
    expect(fired.schedules).toEqual([]);
    expect(fired.changed).toBe(true);
  });

  it('没到点不触发', () => {
    const fired = fireDue([once()], at(9, 59));
    expect(fired.updates).toEqual([]);
    expect(fired.changed).toBe(false);
  });

  it('cron 到点投递一次并把 lastFiredAt 推到当前时间', () => {
    const fired = fireDue([cron()], at(10, 30));
    expect(fired.updates).toHaveLength(1);
    expect(fired.schedules[0]).toMatchObject({ id: 's2', lastFiredAt: at(10, 30) });
  });

  it('cron 同一分钟内不重复触发', () => {
    const first = fireDue([cron()], at(10));
    const second = fireDue(first.schedules, at(10));
    expect(second.updates).toEqual([]);
  });

  it('cron 错过多次只投一次，不按次数补发', () => {
    const fired = fireDue([cron()], at(10, 0, 16));
    expect(fired.updates).toHaveLength(1);
  });

  it('应用未运行期间错过的 cron 只算下一次，不投递', () => {
    const skipped = skipMissedCron([cron()], at(10, 30));
    expect(skipped.changed).toBe(true);
    expect(skipped.schedules[0]).toMatchObject({ lastFiredAt: at(10, 30) });
    expect(fireDue(skipped.schedules, at(10, 30)).updates).toEqual([]);
  });

  it('未到点的 cron 不被跳过', () => {
    const skipped = skipMissedCron([cron()], at(9));
    expect(skipped.changed).toBe(false);
  });

  it('下一次触发时间按 at 与 cron 分别计算', () => {
    expect(nextRunAt(once())).toBe(at(10));
    expect(nextRunAt(cron({ lastFiredAt: at(10) }))).toBe(at(10, 0, 14));
  });

  it('到点的更新带上创建它的会话', () => {
    const fired = fireDue([once({ secretaryConversationId: 'sec-b' })], at(10));
    expect(fired.updates[0]).toMatchObject({
      kind: 'schedule',
      scheduleId: 's1',
      secretaryConversationId: 'sec-b',
    });
  });

  it('旧定时没有会话 id 时，更新也不凭空带上', () => {
    const fired = fireDue([once()], at(10));
    expect(fired.updates[0].secretaryConversationId).toBeUndefined();
  });
});

describe('schedule_add', () => {
  const handlers = (h: Harness) => createSecretaryScheduleHandlers(h.ports);
  const ctx = { secretaryConversationId: 'sec1' };

  it('at 与 cron 二选一，两个都给或都不给都报错', async () => {
    const h = harness();
    const both = await handlers(h).schedule_add(
      { name: 'n', prompt: 'p', at: iso(at(10)), cron: '0 10 * * *' },
      ctx
    );
    expect(both.ok).toBe(false);
    const neither = await handlers(h).schedule_add({ name: 'n', prompt: 'p' }, ctx);
    expect(neither.ok).toBe(false);
    expect(h.state.schedules).toEqual([]);
  });

  it('at 必须是未来的 ISO 时间', async () => {
    const h = harness([], at(9));
    const past = await handlers(h).schedule_add({ name: 'n', prompt: 'p', at: iso(at(8)) }, ctx);
    expect(past.ok).toBe(false);
    const garbage = await handlers(h).schedule_add({ name: 'n', prompt: 'p', at: '明天' }, ctx);
    expect(garbage.ok).toBe(false);
  });

  it('cron 接受五段式与中文短语', async () => {
    const h = harness([], at(9));
    const plain = await handlers(h).schedule_add(
      { name: 'n', prompt: 'p', cron: '0  10 * * *' },
      ctx
    );
    expect(plain.ok).toBe(true);
    const phrase = await handlers(h).schedule_add(
      { name: 'n', prompt: 'p', cron: '每天 10:30' },
      ctx
    );
    expect(phrase.ok).toBe(true);
    expect(h.state.schedules.map((schedule) => schedule.cron)).toEqual([
      '0 10 * * *',
      '30 10 * * *',
    ]);
  });

  it('永不触发的 cron 被拒绝', async () => {
    const h = harness([], at(9));
    const result = await handlers(h).schedule_add(
      { name: 'n', prompt: 'p', cron: '0 0 30 2 *' },
      ctx
    );
    expect(result.ok).toBe(false);
  });

  it('写入后审计一行', async () => {
    const h = harness([], at(9));
    const added = await handlers(h).schedule_add(
      { name: '提醒', prompt: '看看', at: iso(at(10)) },
      ctx
    );
    expect(added.ok).toBe(true);
    expect(h.state.audit).toEqual([
      {
        at: at(9),
        secretaryConversationId: 'sec1',
        op: 'schedule_add',
        targetId: 'id-1',
        ok: true,
      },
    ]);
  });

  it('写入成功后推送一次面板刷新，失败不推送', async () => {
    const h = harness([], at(9));
    await handlers(h).schedule_add({ name: 'n', prompt: 'p', cron: '*/10 * * * *' }, ctx);
    expect(h.state.published).toBe(1);
    await handlers(h).schedule_add({ name: 'n', prompt: 'p', cron: '0 0 30 2 *' }, ctx);
    expect(h.state.published).toBe(1);
  });

  it('把当前会话 id 记在定时上，到点的更新带同一个 id', async () => {
    const h = harness([], at(9));
    const added = await handlers(h).schedule_add(
      { name: '喝水', prompt: '提醒我喝水', at: iso(at(10)) },
      { secretaryConversationId: 'sec-b' }
    );
    expect(added.ok).toBe(true);
    expect(h.state.schedules[0]).toMatchObject({ secretaryConversationId: 'sec-b' });
    const fired = fireDue(h.state.schedules, at(10));
    expect(fired.updates[0]).toMatchObject({ secretaryConversationId: 'sec-b' });
  });

  it('到点定时注入无输出哨兵指令，且手机关注文案保持纯净', () => {
    const schedule = cron({ name: '磁盘巡检', prompt: '检查剩余空间' });
    const fired = fireDue([schedule], at(10));
    expect(fired.updates).toHaveLength(1);
    expect(fired.updates[0].text).toContain('磁盘巡检：检查剩余空间');
    expect(fired.updates[0].text).toContain(NO_OUTPUT_PROMPT_INSTRUCTION);
    expect(fired.updates[0].text).not.toContain('\n');
    expect(scheduleContactLabel(schedule)).toBe('磁盘巡检：检查剩余空间');
    expect(scheduleContactLabel(schedule)).not.toContain(NO_OUTPUT_PROMPT_INSTRUCTION);
  });

  it('没有会话 id 时不写入 secretaryConversationId', async () => {
    const h = harness([], at(9));
    const added = await handlers(h).schedule_add(
      { name: '喝水', prompt: '提醒我喝水', at: iso(at(10)) },
      { secretaryConversationId: null }
    );
    expect(added.ok).toBe(true);
    expect(h.state.schedules[0].secretaryConversationId).toBeUndefined();
    expect(fireDue(h.state.schedules, at(10)).updates[0].secretaryConversationId).toBeUndefined();
  });
});

describe('schedule_list 与 schedule_remove', () => {
  it('列出下一次触发时间', () => {
    const h = harness([once(), cron()], at(9));
    const list = listSchedules(h.ports);
    expect(list.map((entry) => [entry.id, entry.nextRunAt])).toEqual([
      ['s1', at(10)],
      ['s2', at(10)],
    ]);
  });

  it('删除用户条目并审计', () => {
    const h = harness([once()], at(9));
    const result = removeSchedule(h.ports, 's1', { secretaryConversationId: 'sec1' });
    expect(result).toEqual({ ok: true, result: { scheduleId: 's1', name: '提醒' } });
    expect(h.state.schedules).toEqual([]);
    expect(h.state.audit[0]).toMatchObject({ op: 'schedule_remove', ok: true, targetId: 's1' });
    expect(h.state.published).toBe(1);
  });

  it('拒绝删除系统条目', () => {
    const h = harness([{ ...cron({ id: DAILY_BRIEF_ID }), system: 'daily-brief' }], at(9));
    const result = removeSchedule(h.ports, DAILY_BRIEF_ID, { secretaryConversationId: 'sec1' });
    expect(result.ok).toBe(false);
    expect(h.state.schedules).toHaveLength(1);
    expect(h.state.audit[0]).toMatchObject({ op: 'schedule_remove', ok: false });
    expect(h.state.published).toBe(0);
  });

  it('删除不存在的条目报错并审计失败', () => {
    const h = harness([], at(9));
    const result = removeSchedule(h.ports, 'nope', { secretaryConversationId: 'sec1' });
    expect(result.ok).toBe(false);
    expect(h.state.audit[0]).toMatchObject({ op: 'schedule_remove', ok: false });
  });

  it('schedule_update 支持修改内容、暂停与恢复，暂停的定时不会被 fireDue 触发', async () => {
    const h = harness([cron({ id: 's2', cron: '0 10 * * *' })], at(9));
    const handlers = createSecretaryScheduleHandlers(h.ports);
    const paused = await handlers.schedule_update(
      { scheduleId: 's2', name: '改名', enabled: false },
      { secretaryConversationId: 'sec1' }
    );
    expect(paused.ok).toBe(true);
    expect(h.state.schedules[0]).toMatchObject({ name: '改名', enabled: false });
    expect(fireDue(h.state.schedules, at(10)).updates).toEqual([]);

    h.state.now = at(11);
    const resumed = await handlers.schedule_update(
      { scheduleId: 's2', enabled: true },
      { secretaryConversationId: 'sec1' }
    );
    expect(resumed.ok).toBe(true);
    expect(h.state.schedules[0].enabled).toBeUndefined();
    // 恢复时 lastFiredAt 推到当前时间，不会补发暂停期间错过的 10 点
    expect(fireDue(h.state.schedules, at(11)).updates).toEqual([]);
  });

  it('schedule_run_now 立即将定时入队投递且不删除原定时', async () => {
    const queued: unknown[] = [];
    const h = harness([cron({ id: 's2' })], at(9));
    const handlers = createSecretaryScheduleHandlers({
      ...h.ports,
      runNow: (update) => queued.push(update),
    });
    const res = await handlers.schedule_run_now(
      { scheduleId: 's2' },
      { secretaryConversationId: 'sec1' }
    );
    expect(res.ok).toBe(true);
    expect(queued).toHaveLength(1);
    expect(h.state.schedules).toHaveLength(1);
  });
});

describe('系统定时', () => {
  it('按每日简报时间生成一条 cron 定时与对齐的待办巡检', () => {
    const h = harness([], at(9));
    syncSystemSchedules(h.ports, profile({ dailyBriefAt: '08:30' }), []);
    expect(h.state.schedules).toEqual([
      expect.objectContaining({ id: DAILY_BRIEF_ID, cron: '30 8 * * *', system: 'daily-brief' }),
      expect.objectContaining({ id: 'system:todo-sweep', cron: '0 8 * * *', system: 'todo-sweep' }),
    ]);
  });

  it('关闭每日简报时删除该条目，待办巡检回到默认 09:00', () => {
    const h = harness([], at(9));
    syncSystemSchedules(h.ports, profile({ dailyBriefAt: '08:30' }), []);
    syncSystemSchedules(h.ports, profile(), []);
    expect(h.state.schedules).toEqual([
      expect.objectContaining({ id: 'system:todo-sweep', cron: '0 9 * * *', system: 'todo-sweep' }),
    ]);
  });

  it('关掉每日待办巡查后不再注册这条系统定时', () => {
    const h = harness([], at(9));
    syncSystemSchedules(h.ports, profile({ dailyBriefAt: '08:30' }), []);
    expect(h.state.schedules.map((s) => s.id)).toContain('system:todo-sweep');

    syncSystemSchedules(h.ports, profile({ todoSweepMode: 'off' }), []);
    expect(h.state.schedules.map((s) => s.id)).not.toContain('system:todo-sweep');

    // 重新打开：定时回来，早上的行为不变
    syncSystemSchedules(h.ports, profile({ todoSweepMode: 'auto' }), []);
    expect(h.state.schedules.map((s) => s.id)).toContain('system:todo-sweep');
  });

  it('只提醒档仍然注册这条系统定时：要按时把待办列给用户', () => {
    const h = harness([], at(9));
    syncSystemSchedules(h.ports, profile({ todoSweepMode: 'notify' }), []);
    expect(h.state.schedules).toEqual([
      expect.objectContaining({ id: 'system:todo-sweep', system: 'todo-sweep' }),
    ]);
  });

  it('巡检时刻之后才注册（关掉再打开）当天不再补跑一轮，下次排到明天', () => {
    const h = harness([], at(8));
    syncSystemSchedules(h.ports, profile(), []);
    // 早上 09:00 正常跑过一轮
    const ran = fireDue(h.state.schedules, at(9));
    expect(ran.updates.map((update) => ('scheduleId' in update ? update.scheduleId : ''))).toEqual([
      'system:todo-sweep',
    ]);
    h.state.schedules = ran.schedules;

    // 10:05 关掉再打开：这条定时是 10:05 才注册的，当天不该再来一轮
    h.state.now = at(10, 5);
    syncSystemSchedules(h.ports, profile({ todoSweepMode: 'off' }), []);
    expect(h.state.schedules.map((s) => s.id)).not.toContain('system:todo-sweep');
    syncSystemSchedules(h.ports, profile({ todoSweepMode: 'auto' }), []);
    const sweep = h.state.schedules.find((s) => s.id === 'system:todo-sweep');
    expect(sweep && isTodoSweepDue(sweep, at(10, 5))).toEqual({ due: false, catchup: false });
    expect(fireDue(h.state.schedules, at(10, 5)).updates).toEqual([]);
    expect(sweep && nextRunAt(sweep, at(10, 5))).toBe(at(9, 0, 14));
  });

  it('改时间时更新 cron 并保留创建时间', () => {
    const h = harness([], at(9));
    syncSystemSchedules(h.ports, profile({ dailyBriefAt: '08:30' }), []);
    const created = h.state.schedules[0].createdAt;
    h.state.now = at(9, 5);
    syncSystemSchedules(h.ports, profile({ dailyBriefAt: '09:30' }), []);
    expect(h.state.schedules[0]).toMatchObject({ cron: '30 9 * * *', createdAt: created });
  });

  it('为到期待办生成提醒，完成或删除后移除', () => {
    const h = harness([], at(9));
    const todoOnly = () => h.state.schedules.filter((s) => s.id !== 'system:todo-sweep');
    syncSystemSchedules(h.ports, profile(), [todo({ dueAt: at(18) })]);
    expect(todoOnly()).toEqual([
      expect.objectContaining({
        id: todoReminderId('t1'),
        at: iso(at(18)),
        system: { todoId: 't1' },
      }),
    ]);
    syncSystemSchedules(h.ports, profile(), [todo({ dueAt: at(18), doneAt: at(10) })]);
    expect(todoOnly()).toEqual([]);
    syncSystemSchedules(h.ports, profile(), [todo({ dueAt: at(18) })]);
    syncSystemSchedules(h.ports, profile(), []);
    expect(todoOnly()).toEqual([]);
  });

  it('改期时更新提醒时间', () => {
    const h = harness([], at(9));
    syncSystemSchedules(h.ports, profile(), [todo({ dueAt: at(18) })]);
    syncSystemSchedules(h.ports, profile(), [todo({ dueAt: at(20) })]);
    const reminders = h.state.schedules.filter((s) => s.id !== 'system:todo-sweep');
    expect(reminders).toHaveLength(1);
    expect(reminders[0].at).toBe(iso(at(20)));
  });

  it('已经到期的待办不再生成提醒，但此前已排好且离线错过的提醒保留待补投', () => {
    const h = harness([], at(19));
    syncSystemSchedules(h.ports, profile(), [todo({ dueAt: at(18) })]);
    expect(h.state.schedules.filter((s) => s.id !== 'system:todo-sweep')).toEqual([]);

    // 之前 9 点时已排好 18 点提醒，离线到 19 点再同步时应保留，直到 fireDue 补投一次
    const offline = harness([], at(9));
    const offlineReminders = () =>
      offline.state.schedules.filter((s) => s.id !== 'system:todo-sweep');
    syncSystemSchedules(offline.ports, profile(), [todo({ dueAt: at(18) })]);
    expect(offlineReminders()).toHaveLength(1);
    offline.state.now = at(19);
    syncSystemSchedules(offline.ports, profile(), [todo({ dueAt: at(18) })]);
    expect(offlineReminders()).toHaveLength(1);
    const fired = fireDue(offlineReminders(), at(19));
    expect(fired.updates).toHaveLength(1);
    expect(fired.schedules).toEqual([]);
    offline.state.schedules = fired.schedules;
    // 补投消费后再次同步不再重复生成
    syncSystemSchedules(offline.ports, profile(), [todo({ dueAt: at(18) })]);
    expect(offlineReminders()).toEqual([]);
  });

  it('保留用户自己建的定时，没有变化时不写盘', () => {
    const h = harness([once()], at(9));
    syncSystemSchedules(h.ports, profile({ dailyBriefAt: '08:30' }), []);
    const saves = h.state.saves;
    const published = h.state.published;
    syncSystemSchedules(h.ports, profile({ dailyBriefAt: '08:30' }), []);
    expect(h.state.saves).toBe(saves);
    expect(h.state.published).toBe(published);
    expect(h.state.schedules.map((schedule) => schedule.id)).toEqual([
      's1',
      DAILY_BRIEF_ID,
      'system:todo-sweep',
    ]);
  });

  it('系统定时有变化时推送面板刷新', () => {
    const h = harness([], at(9));
    syncSystemSchedules(h.ports, profile({ dailyBriefAt: '08:30' }), []);
    expect(h.state.published).toBe(1);
  });

  it('系统定时不带会话，重复同步不会因为该字段被判成变化', () => {
    const h = harness([once({ secretaryConversationId: 'sec-b' })], at(9));
    syncSystemSchedules(h.ports, profile({ dailyBriefAt: '08:30' }), [todo({ dueAt: at(18) })]);
    const system = h.state.schedules.filter((schedule) => schedule.system);
    expect(system.length).toBeGreaterThan(0);
    expect(system.every((schedule) => schedule.secretaryConversationId === undefined)).toBe(true);
    expect(
      h.state.schedules.find((schedule) => schedule.id === 's1')?.secretaryConversationId
    ).toBe('sec-b');
    const saves = h.state.saves;
    const published = h.state.published;
    syncSystemSchedules(h.ports, profile({ dailyBriefAt: '08:30' }), [todo({ dueAt: at(18) })]);
    expect(h.state.saves).toBe(saves);
    expect(h.state.published).toBe(published);
  });
});
