import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  parseReminderInjection,
  REMINDER_MAX_CHAIN,
  REMINDER_MAX_DELAY_MS,
  REMINDER_MAX_PER_OWNER,
  REMINDER_MIN_DELAY_MS,
  REMINDERS_FILE,
  reminderSeriesKey,
  type SessionReminder,
  toReminderSummary,
} from '@shared/reminders';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReminderTools, ReminderStore, reminderNotice } from './reminders';

type Tool = {
  name: string;
  prepareArguments?: (args: unknown) => unknown;
  execute(id: string, params: unknown): Promise<{ content: Array<{ text: string }> }>;
};

const NOW = Date.parse('2026-01-01T00:00:00Z');

function setup(owner = 'root', maxDelayMs = REMINDER_MAX_DELAY_MS) {
  const dir = mkdtempSync(path.join(tmpdir(), 'enso-reminders-'));
  const file = path.join(dir, REMINDERS_FILE);
  const onTick = vi.fn();
  const store = new ReminderStore(file, onTick);
  let now = NOW;
  const tools = createReminderTools(store, owner, {
    maxDelayMs,
    now: () => now,
  }) as unknown as Tool[];
  const tool = (name: string) => tools.find((item) => item.name === name) as Tool;
  const call = async (name: string, args: unknown) => {
    const prepared = tool(name).prepareArguments?.(args) ?? args;
    const result = await tool(name).execute('call', prepared);
    return result.content.map((part) => part.text).join('\n');
  };
  const disk = () =>
    JSON.parse(readFileSync(file, 'utf8')) as {
      reminders: Array<{ id: string; label?: string; dueAt: number; chain: number }>;
      chains: Record<string, number>;
    };
  return {
    dir,
    file,
    store,
    onTick,
    tools,
    call,
    disk,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

const reminder = (overrides: Partial<SessionReminder> = {}): SessionReminder => ({
  id: 'r0000000a',
  sessionId: 'root',
  dueAt: NOW + 10 * 60_000,
  createdAt: NOW,
  prompt: 'check the nightly build',
  ifIdle: true,
  chain: 1,
  ...overrides,
});

describe('remind_me', () => {
  it('三个工具齐全；in 定时落盘并返回 id、到点时间与挂着的数量', async () => {
    const ctx = setup();
    expect(ctx.tools.map((tool) => tool.name)).toEqual([
      'remind_me',
      'reminder_list',
      'reminder_cancel',
    ]);
    const text = await ctx.call('remind_me', { in: '90s', prompt: 'check CI', label: 'ci' });
    const [saved] = ctx.disk().reminders;
    expect(saved).toMatchObject({ label: 'ci', dueAt: NOW + 90_000, chain: 1 });
    expect(saved.id).toMatch(/^r[0-9a-f]{8}$/);
    expect(text).toContain(saved.id);
    expect(text).toContain('1 pending');
    ctx.store.dispose();
  });

  it('in 支持 s/m/h 与裸数字（按秒，数字参数先转字符串）；at 接 ISO 时间', async () => {
    const ctx = setup();
    await ctx.call('remind_me', { in: '5m', prompt: 'a' });
    await ctx.call('remind_me', { in: 120, prompt: 'b' });
    await ctx.call('remind_me', { in: '2h', prompt: 'c' });
    await ctx.call('remind_me', { at: new Date(NOW + 45 * 60_000).toISOString(), prompt: 'd' });
    expect(ctx.disk().reminders.map((item) => item.dueAt - NOW)).toEqual([
      5 * 60_000,
      120_000,
      2 * 3_600_000,
      45 * 60_000,
    ]);
    ctx.store.dispose();
  });

  it.each([
    ['in 与 at 同时给', { in: '5m', at: '2026-01-01T01:00:00Z', prompt: 'x' }],
    ['in 与 at 都没给', { prompt: 'x' }],
    ['没有 prompt', { in: '5m' }],
    ['空 prompt', { in: '5m', prompt: '   ' }],
    ['短于 30 秒', { in: '10s', prompt: 'x' }],
    ['长于 24 小时', { in: '25h', prompt: 'x' }],
    ['看不懂的时长', { in: 'soon', prompt: 'x' }],
    ['看不懂的时间', { at: 'tomorrow', prompt: 'x' }],
    ['过去的时间', { at: '2025-01-01T00:00:00Z', prompt: 'x' }],
    ['prompt 太长', { in: '5m', prompt: 'x'.repeat(4001) }],
    ['label 太长', { in: '5m', prompt: 'x', label: 'x'.repeat(81) }],
    ['ifIdle 不是布尔', { in: '5m', prompt: 'x', ifIdle: 'maybe' }],
  ])('拒绝：%s', async (_label, args) => {
    const ctx = setup();
    await expect(ctx.call('remind_me', args)).rejects.toThrow();
    expect(ctx.store.list('root')).toEqual([]);
    ctx.store.dispose();
  });

  it('子代理最长 10 分钟', async () => {
    const ctx = setup('root::cw-a', 10 * 60_000);
    await expect(ctx.call('remind_me', { in: '11m', prompt: 'x' })).rejects.toThrow(/10 minutes/);
    await ctx.call('remind_me', { in: '10m', prompt: 'x' });
    expect(ctx.store.list('root::cw-a')).toHaveLength(1);
    ctx.store.dispose();
  });

  it(`每个拥有者同时最多 ${REMINDER_MAX_PER_OWNER} 个，别的拥有者不受影响`, async () => {
    const ctx = setup();
    for (let i = 0; i < REMINDER_MAX_PER_OWNER; i++)
      await ctx.call('remind_me', { in: `${i + 1}m`, prompt: `p${i}` });
    await expect(ctx.call('remind_me', { in: '9m', prompt: 'more' })).rejects.toThrow(/at most 5/);
    const other = createReminderTools(ctx.store, 'root::cw-a', {
      maxDelayMs: 600_000,
      now: () => NOW,
    }) as unknown as Tool[];
    await other[0].execute('c', { in: '1m', prompt: 'mine' });
    expect(ctx.store.list('root::cw-a')).toHaveLength(1);
    ctx.store.dispose();
  });

  it(`连续链最多 ${REMINDER_MAX_CHAIN} 次：提醒唤醒的轮里再定提醒计数加一`, async () => {
    const ctx = setup();
    ctx.store.setChain('root', REMINDER_MAX_CHAIN - 1);
    await ctx.call('remind_me', { in: '1m', prompt: 'last' });
    expect(ctx.disk().reminders[0].chain).toBe(REMINDER_MAX_CHAIN);
    ctx.store.setChain('root', REMINDER_MAX_CHAIN);
    await expect(ctx.call('remind_me', { in: '1m', prompt: 'again' })).rejects.toThrow(/24/);
    ctx.store.resetChain('root');
    await ctx.call('remind_me', { in: '1m', prompt: 'fresh' });
    expect(ctx.disk().reminders.at(-1)?.chain).toBe(1);
    ctx.store.dispose();
  });

  it('链已到上限时也不能改用 every 开一个重复提醒绕过', async () => {
    const ctx = setup();
    ctx.store.setChain('root', REMINDER_MAX_CHAIN);
    await expect(ctx.call('remind_me', { every: '1m', prompt: 'loop' })).rejects.toThrow(/24/);
    expect(ctx.store.list('root')).toEqual([]);
    ctx.store.resetChain('root');
    await ctx.call('remind_me', { every: '1m', prompt: 'loop' });
    expect(ctx.store.list('root')).toHaveLength(1);
    ctx.store.dispose();
  });

  it('ifIdle 默认 true，可传 false（字符串 "false" 归一化）', async () => {
    const ctx = setup();
    await ctx.call('remind_me', { in: '1m', prompt: 'a' });
    await ctx.call('remind_me', { in: '1m', prompt: 'b', ifIdle: 'false' });
    expect(ctx.store.list('root').map((item) => item.ifIdle)).toEqual([true, false]);
    ctx.store.dispose();
  });
});

describe('reminder_list / reminder_cancel', () => {
  it('只列、只取消自己的；all 取消全部', async () => {
    const ctx = setup();
    await ctx.call('remind_me', { in: '5m', prompt: 'a', label: 'deploy' });
    await ctx.call('remind_me', { in: '10m', prompt: 'b' });
    const child = createReminderTools(ctx.store, 'root::cw-a', {
      maxDelayMs: 600_000,
      now: () => NOW,
    }) as unknown as Tool[];
    await child[0].execute('c', { in: '1m', prompt: 'child' });
    const [first, second] = ctx.store.list('root');
    const listed = await ctx.call('reminder_list', {});
    expect(listed).toContain(first.id);
    expect(listed).toContain('deploy');
    expect(listed).toContain(second.id);
    expect(listed).not.toContain('child');

    const childId = ctx.store.list('root::cw-a')[0].id;
    expect(await ctx.call('reminder_cancel', { id: childId })).toMatch(/not found/i);
    expect(ctx.store.list('root::cw-a')).toHaveLength(1);

    await ctx.call('reminder_cancel', { id: first.id });
    expect(ctx.store.list('root').map((item) => item.id)).toEqual([second.id]);
    await ctx.call('remind_me', { in: '3m', prompt: 'c' });
    await ctx.call('reminder_cancel', { id: 'all' });
    expect(ctx.store.list('root')).toEqual([]);
    expect(ctx.store.list('root::cw-a')).toHaveLength(1);
    expect(await ctx.call('reminder_list', {})).toMatch(/no pending/i);
    ctx.store.dispose();
  });
});

describe('ReminderStore', () => {
  it('take 先删再交出，落盘后新实例读到同样的内容；clear 连子会话和链计数一起清', async () => {
    const ctx = setup();
    await ctx.call('remind_me', { in: '1m', prompt: 'a' });
    const child = createReminderTools(ctx.store, 'root::cw-a', {
      maxDelayMs: 600_000,
      now: () => NOW,
    }) as unknown as Tool[];
    await child[0].execute('c', { in: '1m', prompt: 'child' });
    ctx.store.setChain('root', 3);
    const id = ctx.store.list('root')[0].id;
    expect(ctx.store.take(id)?.prompt).toBe('a');
    expect(ctx.store.take(id)).toBeUndefined();
    ctx.store.dispose();

    const reloaded = new ReminderStore(ctx.file, vi.fn());
    expect(reloaded.list('root')).toEqual([]);
    expect(reloaded.list('root::cw-a')).toHaveLength(1);
    expect(reloaded.chain('root')).toBe(3);
    reloaded.clear('root');
    expect(reloaded.list('root::cw-a')).toEqual([]);
    expect(reloaded.chain('root')).toBe(0);
    expect(ctx.disk()).toMatchObject({ reminders: [], chains: {} });
    reloaded.dispose();
  });

  it('定时器指向最早的到点时间：到点回调一次；没被取走的 60 秒后再回调', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-reminders-'));
    const onTick = vi.fn();
    const store = new ReminderStore(path.join(dir, REMINDERS_FILE), onTick);
    const tools = createReminderTools(store, 'root', { maxDelayMs: REMINDER_MAX_DELAY_MS });
    await (tools[0] as unknown as Tool).execute('c', { in: '2m', prompt: 'later' });
    await (tools[0] as unknown as Tool).execute('c', { in: '1m', prompt: 'sooner' });
    vi.advanceTimersByTime(60_000 - 1);
    expect(onTick).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onTick).toHaveBeenCalledTimes(1);
    expect(store.due(Date.now()).map((item) => item.prompt)).toEqual(['sooner']);
    vi.advanceTimersByTime(60_000);
    expect(onTick).toHaveBeenCalledTimes(2);
    for (const item of store.due(Date.now())) store.take(item.id);
    vi.advanceTimersByTime(10 * 60_000);
    expect(onTick).toHaveBeenCalledTimes(2);
    store.dispose();
  });

  it('重复提醒（every）：默认 7 天过期、子会话禁止、fire 自动续期且过 expiresAt 后停止，clear 支持按单条取消', async () => {
    const ctx = setup();
    const res = await ctx.call('remind_me', {
      every: '5m',
      label: '盯 CI',
      prompt: '检查 PR #482',
    });
    expect(res).toContain('every 5m');
    const [created] = ctx.store.list('root');
    expect(created.everyMs).toBe(5 * 60_000);
    expect(created.expiresAt).toBe(NOW + 7 * 24 * 3_600_000);

    // 子会话禁止 every
    const child = createReminderTools(ctx.store, 'root::sub-1', {
      maxDelayMs: REMINDER_MAX_DELAY_MS,
      now: () => NOW,
    }) as unknown as Tool[];
    await expect(child[0].execute('c', { every: '5m', prompt: 'loop in child' })).rejects.toThrow(
      /main session/i
    );

    // 间隔低于 60s 拒绝
    await expect(ctx.call('remind_me', { every: '30s', prompt: 'too fast' })).rejects.toThrow(
      /at least 60 seconds/i
    );

    // fire 自动续期
    const t1 = NOW + 5 * 60_000;
    const firstFire = ctx.store.fire(created.id, t1);
    expect(firstFire?.expired).toBe(false);
    expect(firstFire?.nextDueAt).toBe(t1 + 5 * 60_000);
    expect(ctx.store.list('root')[0].dueAt).toBe(t1 + 5 * 60_000);
    const notice = reminderNotice(firstFire!.reminder, undefined, {
      nextDueAt: firstFire!.nextDueAt,
      expired: firstFire!.expired,
    });
    expect(notice).toContain('do NOT call remind_me again');

    // 接近到期最后一次触发后自动移除
    const tLast = created.expiresAt! - 60_000;
    const finalFire = ctx.store.fire(created.id, tLast);
    expect(finalFire?.expired).toBe(true);
    expect(ctx.store.list('root')).toEqual([]);

    // clear(root, reminderId) 精准删单条
    await ctx.call('remind_me', { in: '2m', prompt: 'one' });
    await ctx.call('remind_me', { every: '10m', expiresIn: '2h', prompt: 'two' });
    const [r1, r2] = ctx.store.list('root');
    expect(ctx.store.clear('root', r1.id)).toBe(true);
    expect(ctx.store.list('root').map((x) => x.id)).toEqual([r2.id]);
    ctx.store.dispose();
  });

  it('upsert：新 id 追加，同 id 原地替换；落盘后新实例读到替换后的内容', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'enso-reminders-')), REMINDERS_FILE);
    const onChange = vi.fn();
    const store = new ReminderStore(file, vi.fn(), onChange);
    store.upsert(reminder({ origin: 'user' }));
    store.upsert(reminder({ id: 'r0000000b', dueAt: NOW + 60_000 }));
    expect(store.list('root').map((item) => item.id)).toEqual(['r0000000b', 'r0000000a']);
    store.upsert(reminder({ prompt: 'check the release build', everyMs: 5 * 60_000 }));
    expect(store.list('root')).toHaveLength(2);
    expect(store.find('root', 'r0000000a')).toMatchObject({
      prompt: 'check the release build',
      everyMs: 5 * 60_000,
    });
    // 同 id 但归属不同的会话不算同一条
    expect(store.find('other', 'r0000000a')).toBeUndefined();
    expect(onChange).toHaveBeenLastCalledWith(['root']);
    store.dispose();

    const reloaded = new ReminderStore(file, vi.fn());
    expect(reloaded.find('root', 'r0000000a')?.prompt).toBe('check the release build');
    expect(reloaded.list('root')).toHaveLength(2);
    reloaded.dispose();
  });

  it('setPaused：暂停不动 dueAt，到点不回调；恢复按暂停时剩下的时间重排，到点再回调', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-reminders-'));
    const onTick = vi.fn();
    const store = new ReminderStore(path.join(dir, REMINDERS_FILE), onTick);
    store.upsert(reminder({ dueAt: NOW + 10 * 60_000 }));
    expect(store.setPaused('root', 'r0000000x', true)).toBe(false);

    vi.advanceTimersByTime(2 * 60_000);
    expect(store.setPaused('root', 'r0000000a', true)).toBe(true);
    expect(store.find('root', 'r0000000a')).toMatchObject({
      paused: true,
      pausedAt: NOW + 2 * 60_000,
      dueAt: NOW + 10 * 60_000,
    });
    // 再暂停一次不改暂停时刻
    vi.advanceTimersByTime(60_000);
    store.setPaused('root', 'r0000000a', true);
    expect(store.find('root', 'r0000000a')?.pausedAt).toBe(NOW + 2 * 60_000);

    vi.advanceTimersByTime(60 * 60_000);
    expect(onTick).not.toHaveBeenCalled();
    expect(store.due(Date.now())).toEqual([]);

    const resumedAt = Date.now();
    expect(store.setPaused('root', 'r0000000a', false)).toBe(true);
    const resumed = store.find('root', 'r0000000a');
    expect(resumed?.paused).toBeUndefined();
    expect(resumed?.pausedAt).toBeUndefined();
    expect(resumed?.dueAt).toBe(resumedAt + 8 * 60_000);
    vi.advanceTimersByTime(8 * 60_000 - 1);
    expect(onTick).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onTick).toHaveBeenCalledTimes(1);
    expect(store.due(Date.now()).map((item) => item.id)).toEqual(['r0000000a']);
    store.dispose();
  });

  it('暂停时已过点：恢复后至少再等 REMINDER_MIN_DELAY_MS，不恢复即触发', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-reminders-'));
    const onTick = vi.fn();
    const store = new ReminderStore(path.join(dir, REMINDERS_FILE), onTick);
    store.upsert(reminder({ dueAt: NOW - 5 * 60_000, paused: true, pausedAt: NOW - 60_000 }));
    vi.advanceTimersByTime(60 * 60_000);
    expect(onTick).not.toHaveBeenCalled();
    store.setPaused('root', 'r0000000a', false);
    expect(store.find('root', 'r0000000a')?.dueAt).toBe(Date.now() + REMINDER_MIN_DELAY_MS);
    vi.advanceTimersByTime(REMINDER_MIN_DELAY_MS - 1);
    expect(onTick).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onTick).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it('只有暂停的提醒时不挂定时器；有未暂停的照常按它的到点时间回调', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-reminders-'));
    const onTick = vi.fn();
    const store = new ReminderStore(path.join(dir, REMINDERS_FILE), onTick);
    store.upsert(reminder({ dueAt: NOW + 60_000, paused: true, pausedAt: NOW }));
    expect(vi.getTimerCount()).toBe(0);
    store.upsert(reminder({ id: 'r0000000b', dueAt: NOW + 5 * 60_000 }));
    vi.advanceTimersByTime(5 * 60_000 - 1);
    expect(onTick).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onTick).toHaveBeenCalledTimes(1);
    expect(store.due(Date.now()).map((item) => item.id)).toEqual(['r0000000b']);
    store.take('r0000000b');
    expect(vi.getTimerCount()).toBe(0);
    store.dispose();
  });

  it('重新加载时已过点：未暂停的标为停机期间错过，暂停的不标', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-reminders-'));
    const file = path.join(dir, REMINDERS_FILE);
    const past = Date.now() - 10 * 60_000;
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        reminders: [
          reminder({ id: 'r0000000a', dueAt: past }),
          reminder({ id: 'r0000000b', dueAt: past, paused: true, pausedAt: past - 60_000 }),
        ],
        chains: {},
      })
    );
    const store = new ReminderStore(file, vi.fn());
    expect(store.missedWhileDown('r0000000a')).toBe(true);
    expect(store.missedWhileDown('r0000000b')).toBe(false);
    expect(store.due(Date.now()).map((item) => item.id)).toEqual(['r0000000a']);
    store.dispose();
  });
});

describe('到点注入文本与渲染层的聚合约定', () => {
  const reminder = (overrides: Partial<SessionReminder> = {}): SessionReminder => ({
    id: 'r62236e1d',
    sessionId: 'root',
    dueAt: Date.parse('2026-01-01T06:30:00+08:00'),
    createdAt: Date.parse('2026-01-01T06:00:00+08:00'),
    prompt: '巡检 GTD 半小时，把新进的事项按项目归类。',
    label: 'gtd 半小时巡检',
    ifIdle: true,
    chain: 7,
    ...overrides,
  });
  const wrap = (notice: string): string => `<agent-notification>\n${notice}\n</agent-notification>`;

  it('reminderNotice 的原文能被渲染层认回来（id / label / note 与模型看到的一致）', () => {
    const item = reminder();
    const injection = parseReminderInjection(wrap(reminderNotice(item)));
    expect(injection?.reminders).toEqual([{ id: item.id, label: item.label, prompt: item.prompt }]);
  });

  it('延迟投递与没有 label 的形态同样认得', () => {
    const late = reminder({ label: undefined, prompt: '看 CI' });
    const injection = parseReminderInjection(
      wrap(reminderNotice(late, Date.parse('2026-01-01T09:00:00+08:00')))
    );
    expect(injection?.reminders).toEqual([{ id: late.id, prompt: '看 CI' }]);
  });

  it('自动续期的重复提醒（id 不变、注入里带续期说明）同样认得', () => {
    const repeating = reminder({ everyMs: 30 * 60_000 });
    const rearmed = parseReminderInjection(
      wrap(
        reminderNotice(repeating, undefined, {
          nextDueAt: Date.parse('2026-01-01T07:00:00+08:00'),
        })
      )
    );
    expect(rearmed?.reminders).toEqual([
      { id: repeating.id, label: repeating.label, prompt: repeating.prompt },
    ]);
    const expired = parseReminderInjection(
      wrap(reminderNotice(repeating, undefined, { expired: true }))
    );
    expect(expired?.reminders[0]?.id).toBe(repeating.id);
  });

  it('同一条重复提醒：ReminderBar 的摘要与时间线的解析各取所需，互不改写', () => {
    const item = reminder({ origin: 'user', everyMs: 30 * 60_000, label: '喝水' });
    // 输入框上方提醒条（以及侧栏、GoalBar）读的是摘要：id / label / 间隔都在
    expect(toReminderSummary(item)).toEqual({
      id: item.id,
      dueAt: item.dueAt,
      label: '喝水',
      everyMs: 30 * 60_000,
      origin: 'user',
    });
    // 时间线解析的是同一条记录的注入原文：两者不互相裁剪
    const notice = reminderNotice(item);
    expect(parseReminderInjection(wrap(notice))?.reminders).toEqual([
      { id: item.id, label: '喝水', prompt: item.prompt },
    ]);
    expect(notice).toContain(' The note:');
  });

  it('用户在设置里建的提醒（origin=user）注入同样认得', () => {
    const fromSettings = reminder({ origin: 'user', everyMs: 30 * 60_000, label: '喝水' });
    expect(parseReminderInjection(wrap(reminderNotice(fromSettings)))?.reminders).toEqual([
      { id: fromSettings.id, label: '喝水', prompt: fromSettings.prompt },
    ]);
  });

  it('聚合身份与提醒 id 无关：重新 remind_me 换了 id 仍是同一条', () => {
    const first = parseReminderInjection(wrap(reminderNotice(reminder())));
    const next = parseReminderInjection(wrap(reminderNotice(reminder({ id: 'r000000ff' }))));
    expect(first?.reminders[0]?.id).not.toBe(next?.reminders[0]?.id);
    expect(reminderSeriesKey(first!.reminders[0]!)).toBe(reminderSeriesKey(next!.reminders[0]!));
  });
});
