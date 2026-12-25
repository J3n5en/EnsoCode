import { randomUUID } from 'node:crypto';
import { nextRun, parseCron } from '@shared/bots/cron';
import { parseScheduleText } from '@shared/bots/routineSchedule';
import { localDateKey } from '@shared/secretary/todoExits';
import { todoSweepEnabled, todoSweepModeOf } from '@shared/secretary/todoSweepMode';
import type {
  SecretaryAuditEntry,
  SecretaryProfile,
  SecretarySchedule,
  SecretaryScheduleView,
  SecretaryTodo,
  SecretaryUpdate,
} from '@shared/types/secretary';
import { appendAudit } from './audit';
import { notifySecretaryChanged } from './dispatch';
import { followDepsFor, recordPhoneFollow } from './following';
import { appendNoOutputInstruction } from './patrol';
import type { SecretaryContext } from './secretaries';
import { SecretaryStore } from './store';
import { buildTodoDuePrompt } from './todoSweep';
import type { SecretaryOpContext, SecretaryOpHandler, SecretaryOpResult } from './tools';

const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)$/u;

export const DAILY_BRIEF_ID = 'system:daily-brief';
export const TODO_SWEEP_ID = 'system:todo-sweep';
const DAILY_BRIEF_PROMPT =
  '每日简报：汇总各项目会话的进展、需要我处理的事项和今天的待办，用要点告诉我。';
const TODO_SWEEP_PLACEHOLDER_PROMPT =
  '每日待办巡检：逐条处置已触发、已到点、失败或长期未动的待办。';

/** 有 dailyBriefAt 时提前 30 分钟巡检（早于 00:30 取 00:00）；未设则默认 09:00 */
export function todoSweepCron(dailyBriefAt?: string): string {
  const clock = dailyBriefAt ? CLOCK_RE.exec(dailyBriefAt) : null;
  if (!clock) return '0 9 * * *';
  const totalMinutes = Number(clock[1]) * 60 + Number(clock[2]);
  const sweepMinutes = Math.max(0, totalMinutes - 30);
  const hour = Math.floor(sweepMinutes / 60);
  const minute = sweepMinutes % 60;
  return `${minute} ${hour} * * *`;
}

/** 解析 todo-sweep cron 在指定日期的触发时间戳（本地时间） */
export function todaySweepTime(cronExpr: string, now: number): number | undefined {
  const parts = cronExpr.trim().split(/\s+/u);
  if (parts.length !== 5) return undefined;
  const minute = Number(parts[0]);
  const hour = Number(parts[1]);
  if (!Number.isInteger(minute) || !Number.isInteger(hour)) return undefined;
  const date = new Date(now);
  date.setHours(hour, minute, 0, 0);
  return date.getTime();
}

/** todo-sweep 按本地日期去重：今天没跑过且已到/过了今日巡检时刻即触发（晚开机补跑） */
export function isTodoSweepDue(
  schedule: SecretarySchedule,
  now: number
): { due: boolean; catchup: boolean } {
  if (
    schedule.enabled === false ||
    schedule.system !== 'todo-sweep' ||
    !('cron' in schedule) ||
    !schedule.cron
  ) {
    return { due: false, catchup: false };
  }
  if (
    schedule.lastFiredAt !== undefined &&
    localDateKey(schedule.lastFiredAt) === localDateKey(now)
  ) {
    return { due: false, catchup: false };
  }
  const scheduledToday = sweepTodayAt(schedule.cron, schedule, now);
  if (scheduledToday === undefined || now < scheduledToday) {
    return { due: false, catchup: false };
  }
  // 晚于预定时间 10 分钟以上视作开机补跑
  return { due: true, catchup: now - scheduledToday >= 10 * 60 * 1000 };
}

/**
 * 今天这条巡检该在几点跑。当天巡检时刻之后才注册的定时（关掉再打开、第一次建档）
 * 在那一刻还不存在，不算漏跑：否则同一个早上会补跑第二轮。
 */
function sweepTodayAt(
  cronExpr: string,
  schedule: Pick<SecretarySchedule, 'createdAt'>,
  now: number
): number | undefined {
  const todayAt = todaySweepTime(cronExpr, now);
  if (todayAt === undefined || schedule.createdAt > todayAt) return undefined;
  return todayAt;
}

export function todoReminderId(todoId: string): string {
  return `system:todo:${todoId}`;
}

/** 定时读写与审计；测试注入假实现，生产走文件末尾的 secretarySchedulePorts */
export interface SchedulePorts {
  schedules(): SecretarySchedule[];
  saveSchedules(schedules: SecretarySchedule[]): void;
  audit(entry: SecretaryAuditEntry): void;
  newId(): string;
  now(): number;
  /** 定时写盘后通知面板重读 */
  publish(): void;
  /** 手机发起的回合里加的定时记进「手机关注」；缺省表示不记 */
  follow?(input: {
    targetId: string;
    summary: string;
    secretaryConversationId: string | null;
  }): void;
  /** 立即触发一条定时（放入 outbox 并安排投递）；测试可省略 */
  runNow?(update: SecretaryUpdate): void;
}

/** 系统定时重算只需要读写与时钟，回传宿主不必带审计与 id 生成 */
export type SyncSchedulePorts = Pick<
  SchedulePorts,
  'schedules' | 'saveSchedules' | 'now' | 'publish'
>;

function cronOf(schedule: SecretarySchedule): ReturnType<typeof parseCron> {
  return 'cron' in schedule && schedule.cron ? parseCron(schedule.cron) : undefined;
}

function ownedConversation(id: string | null | undefined): string | undefined {
  const trimmed = id?.trim();
  return trimmed ? trimmed : undefined;
}

/** 一次性按 at，cron 按 lastFiredAt（没有则创建时间）之后的下一次；暂停时返回 undefined */
export function nextRunAt(schedule: SecretarySchedule, now = Date.now()): number | undefined {
  if (schedule.enabled === false) return undefined;
  if ('at' in schedule && schedule.at) {
    const time = Date.parse(schedule.at);
    return Number.isNaN(time) ? undefined : time;
  }
  const cron = cronOf(schedule);
  if (!cron) return undefined;
  if (schedule.system === 'todo-sweep' && 'cron' in schedule && schedule.cron) {
    const todayAt = sweepTodayAt(schedule.cron, schedule, now);
    const ranToday =
      schedule.lastFiredAt !== undefined &&
      localDateKey(schedule.lastFiredAt) === localDateKey(now);
    if (todayAt !== undefined && !ranToday) {
      return todayAt;
    }
    return nextRun(cron, Math.max(schedule.lastFiredAt ?? 0, now));
  }
  return nextRun(cron, schedule.lastFiredAt ?? schedule.createdAt);
}

/** 用户可读的定时摘要（供手机关注推送展示，不含模型提示指令） */
export function scheduleContactLabel(schedule: Pick<SecretarySchedule, 'name' | 'prompt'>): string {
  return `${schedule.name}：${schedule.prompt}`;
}

function scheduleUpdate(schedule: SecretarySchedule, now: number): SecretaryUpdate {
  const secretaryConversationId = ownedConversation(schedule.secretaryConversationId);
  return {
    key: `schedule:${schedule.id}:${now}`,
    at: now,
    kind: 'schedule',
    scheduleId: schedule.id,
    text: appendNoOutputInstruction(scheduleContactLabel(schedule)),
    ...(secretaryConversationId ? { secretaryConversationId } : {}),
  };
}

export interface ScheduleFire {
  schedules: SecretarySchedule[];
  updates: SecretaryUpdate[];
  changed: boolean;
}

/** 到点触发：一次性投完删除，cron 只投一次并把 lastFiredAt 推到 now，错过的多次不补发；todo-sweep 按本地日期去重支持开机补跑 */
export function fireDue(schedules: readonly SecretarySchedule[], now: number): ScheduleFire {
  const kept: SecretarySchedule[] = [];
  const updates: SecretaryUpdate[] = [];
  let changed = false;
  for (const schedule of schedules) {
    if (schedule.system === 'todo-sweep') {
      const check = isTodoSweepDue(schedule, now);
      if (!check.due) {
        kept.push(schedule);
        continue;
      }
      updates.push(scheduleUpdate(schedule, now));
      kept.push({ ...schedule, lastFiredAt: now });
      changed = true;
      continue;
    }
    const due = nextRunAt(schedule, now);
    if (due === undefined || due > now) {
      kept.push(schedule);
      continue;
    }
    updates.push(scheduleUpdate(schedule, now));
    if (cronOf(schedule)) kept.push({ ...schedule, lastFiredAt: now });
    changed = true;
  }
  return { schedules: kept, updates, changed };
}

/** 应用未运行期间错过的 cron 只算下一次：把 lastFiredAt 推到 now，不投递；todo-sweep 豁免以支持开机补跑 */
export function skipMissedCron(
  schedules: readonly SecretarySchedule[],
  now: number
): { schedules: SecretarySchedule[]; changed: boolean } {
  let changed = false;
  const next = schedules.map((schedule) => {
    if (schedule.system === 'todo-sweep') return schedule;
    const due = nextRunAt(schedule, now);
    if (!cronOf(schedule) || due === undefined || due > now) return schedule;
    changed = true;
    return { ...schedule, lastFiredAt: now };
  });
  return { schedules: next, changed };
}

export function scheduleView(schedule: SecretarySchedule): SecretaryScheduleView {
  const view: SecretaryScheduleView = {
    id: schedule.id,
    name: schedule.name,
    prompt: schedule.prompt,
    enabled: schedule.enabled !== false,
  };
  if ('at' in schedule && schedule.at) view.at = schedule.at;
  if ('cron' in schedule && schedule.cron) view.cron = schedule.cron;
  const next = nextRunAt(schedule);
  if (next !== undefined) view.nextRunAt = next;
  if (schedule.lastFiredAt !== undefined) view.lastFiredAt = schedule.lastFiredAt;
  const secretaryConversationId = ownedConversation(schedule.secretaryConversationId);
  if (secretaryConversationId) view.secretaryConversationId = secretaryConversationId;
  if (schedule.system) view.system = schedule.system;
  return view;
}

export function listSchedules(ports: SchedulePorts): SecretaryScheduleView[] {
  return ports.schedules().map(scheduleView);
}

function systemKey(system: SecretarySchedule['system']): string {
  if (!system) return '';
  return typeof system === 'string' ? system : system.todoId;
}

function sameSchedule(left: SecretarySchedule, right: SecretarySchedule): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.prompt === right.prompt &&
    left.createdAt === right.createdAt &&
    left.lastFiredAt === right.lastFiredAt &&
    ('at' in left ? left.at : undefined) === ('at' in right ? right.at : undefined) &&
    ('cron' in left ? left.cron : undefined) === ('cron' in right ? right.cron : undefined) &&
    systemKey(left.system) === systemKey(right.system)
  );
}

/**
 * 系统定时是档案与待办的派生状态：每日简报跟 dailyBriefAt，待办提醒跟未完成待办的到期时间。
 * 用户自己建的定时原样保留；重算结果没变就不写盘。
 */
export function syncSystemSchedules(
  ports: SyncSchedulePorts,
  profile: SecretaryProfile | null,
  todos: readonly SecretaryTodo[]
): SecretarySchedule[] {
  const current = ports.schedules();
  const now = ports.now();
  const previous = new Map(
    current.filter((schedule) => schedule.system).map((schedule) => [schedule.id, schedule])
  );
  const desired = current.filter((schedule) => !schedule.system);

  const clock = profile?.dailyBriefAt ? CLOCK_RE.exec(profile.dailyBriefAt) : null;
  if (clock) {
    const before = previous.get(DAILY_BRIEF_ID);
    desired.push({
      id: DAILY_BRIEF_ID,
      name: '每日简报',
      prompt: DAILY_BRIEF_PROMPT,
      createdAt: before?.createdAt ?? now,
      cron: `${Number(clock[2])} ${Number(clock[1])} * * *`,
      ...(before?.lastFiredAt !== undefined ? { lastFiredAt: before.lastFiredAt } : {}),
      system: 'daily-brief',
    });
  }

  // 关掉「每日待办巡检」时整个系统定时都不注册：不只是跳过投递，面板里也看不到这条定时
  if (profile && todoSweepEnabled(todoSweepModeOf(profile))) {
    const beforeSweep = previous.get(TODO_SWEEP_ID);
    desired.push({
      id: TODO_SWEEP_ID,
      name: '每日待办巡检',
      prompt: TODO_SWEEP_PLACEHOLDER_PROMPT,
      createdAt: beforeSweep?.createdAt ?? now,
      cron: todoSweepCron(profile.dailyBriefAt),
      ...(beforeSweep?.lastFiredAt !== undefined ? { lastFiredAt: beforeSweep.lastFiredAt } : {}),
      system: 'todo-sweep',
    });
  }

  for (const todo of todos) {
    if (todo.doneAt !== undefined || todo.dueAt === undefined || todo.waitingOn) continue;
    const before = previous.get(todoReminderId(todo.id));
    // 刚新建就已过期的待办不生成提醒；但此前已排好、应用离线期间错过的提醒必须保留，交给 fireDue 补投一次
    if (todo.dueAt <= now && !before) continue;
    desired.push({
      id: todoReminderId(todo.id),
      name: `待办提醒：${todo.text}`,
      prompt: buildTodoDuePrompt(todo),
      createdAt: before?.createdAt ?? now,
      at: new Date(todo.dueAt).toISOString(),
      ...(before?.lastFiredAt !== undefined ? { lastFiredAt: before.lastFiredAt } : {}),
      system: { todoId: todo.id },
    });
  }

  const unchanged =
    desired.length === current.length &&
    desired.every((schedule, index) => sameSchedule(schedule, current[index]));
  if (unchanged) return current;
  ports.saveSchedules(desired);
  ports.publish();
  return desired;
}

function stringParam(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function auditFailure(
  ports: SchedulePorts,
  ctx: SecretaryOpContext,
  op: string,
  error: string,
  targetId?: string
): SecretaryOpResult {
  ports.audit({
    at: ports.now(),
    secretaryConversationId: ctx.secretaryConversationId,
    op,
    ...(targetId ? { targetId } : {}),
    ok: false,
    detail: error,
  });
  return { ok: false, error };
}

const invalidArguments: SecretaryOpResult = { ok: false, error: 'invalid arguments' };

/** 系统定时由档案与待办派生，秘书删掉也会被重新生成，所以只允许删自己建的 */
export function removeSchedule(
  ports: SchedulePorts,
  scheduleId: string,
  ctx: SecretaryOpContext
): SecretaryOpResult {
  const schedules = ports.schedules();
  const target = schedules.find((schedule) => schedule.id === scheduleId);
  if (!target) return auditFailure(ports, ctx, 'schedule_remove', 'not-found', scheduleId);
  if (target.system)
    return auditFailure(ports, ctx, 'schedule_remove', 'system-schedule', scheduleId);
  ports.saveSchedules(schedules.filter((schedule) => schedule.id !== scheduleId));
  ports.publish();
  ports.audit({
    at: ports.now(),
    secretaryConversationId: ctx.secretaryConversationId,
    op: 'schedule_remove',
    targetId: scheduleId,
    ok: true,
  });
  return { ok: true, result: { scheduleId, name: target.name } };
}

export type SecretaryScheduleHandlers = Record<
  'schedule_add' | 'schedule_update' | 'schedule_list' | 'schedule_remove' | 'schedule_run_now',
  SecretaryOpHandler
>;

export function createSecretaryScheduleHandlers(ports: SchedulePorts): SecretaryScheduleHandlers {
  return {
    schedule_add(params, ctx) {
      const name = stringParam(params, 'name');
      const prompt = stringParam(params, 'prompt');
      if (!name || !prompt) return invalidArguments;
      const atRaw = stringParam(params, 'at');
      const cronRaw = stringParam(params, 'cron');
      if (Boolean(atRaw) === Boolean(cronRaw))
        return auditFailure(ports, ctx, 'schedule_add', 'exactly-one-of-at-or-cron');
      const enabled = typeof params.enabled === 'boolean' ? params.enabled : true;
      const now = ports.now();
      const id = ports.newId();
      const secretaryConversationId = ownedConversation(ctx.secretaryConversationId);
      let schedule: SecretarySchedule;
      if (atRaw) {
        const time = Date.parse(atRaw);
        if (Number.isNaN(time)) return auditFailure(ports, ctx, 'schedule_add', 'invalid-at');
        if (time <= now) return auditFailure(ports, ctx, 'schedule_add', 'at-in-past');
        schedule = {
          id,
          name,
          prompt,
          createdAt: now,
          at: new Date(time).toISOString(),
          ...(!enabled ? { enabled: false } : {}),
          ...(secretaryConversationId ? { secretaryConversationId } : {}),
        };
      } else {
        const cron = parseCron(cronRaw as string)?.source ?? parseScheduleText(cronRaw as string);
        const parsed = cron ? parseCron(cron) : undefined;
        if (!parsed || nextRun(parsed, now) === undefined)
          return auditFailure(ports, ctx, 'schedule_add', 'invalid-cron');
        schedule = {
          id,
          name,
          prompt,
          createdAt: now,
          cron: parsed.source,
          ...(!enabled ? { enabled: false } : {}),
          ...(secretaryConversationId ? { secretaryConversationId } : {}),
        };
      }
      ports.saveSchedules([...ports.schedules(), schedule]);
      ports.publish();
      // 手机发起的回合里加的定时：到点推一次手机，推完结束关注
      ports.follow?.({
        targetId: id,
        summary: name,
        secretaryConversationId: ctx.secretaryConversationId,
      });
      ports.audit({
        at: now,
        secretaryConversationId: ctx.secretaryConversationId,
        op: 'schedule_add',
        targetId: id,
        ok: true,
      });
      const next = nextRunAt(schedule);
      return {
        ok: true,
        result: {
          scheduleId: id,
          enabled,
          ...(next !== undefined ? { nextRunAt: next } : {}),
        },
      };
    },

    schedule_update(params, ctx) {
      const scheduleId = stringParam(params, 'scheduleId');
      if (!scheduleId) return invalidArguments;
      const schedules = ports.schedules();
      const existing = schedules.find((candidate) => candidate.id === scheduleId);
      if (!existing) return auditFailure(ports, ctx, 'schedule_update', 'not-found', scheduleId);
      if (existing.system)
        return auditFailure(ports, ctx, 'schedule_update', 'system-schedule', scheduleId);
      const name = stringParam(params, 'name') ?? existing.name;
      const prompt = stringParam(params, 'prompt') ?? existing.prompt;
      const atRaw = stringParam(params, 'at');
      const cronRaw = stringParam(params, 'cron');
      if (atRaw && cronRaw)
        return auditFailure(ports, ctx, 'schedule_update', 'exactly-one-of-at-or-cron', scheduleId);
      const enabled =
        typeof params.enabled === 'boolean' ? params.enabled : existing.enabled !== false;
      const now = ports.now();
      let timing: { at: string } | { cron: string };
      if (atRaw) {
        const time = Date.parse(atRaw);
        if (Number.isNaN(time))
          return auditFailure(ports, ctx, 'schedule_update', 'invalid-at', scheduleId);
        if (time <= now)
          return auditFailure(ports, ctx, 'schedule_update', 'at-in-past', scheduleId);
        timing = { at: new Date(time).toISOString() };
      } else if (cronRaw) {
        const cron = parseCron(cronRaw)?.source ?? parseScheduleText(cronRaw);
        const parsed = cron ? parseCron(cron) : undefined;
        if (!parsed || nextRun(parsed, now) === undefined)
          return auditFailure(ports, ctx, 'schedule_update', 'invalid-cron', scheduleId);
        timing = { cron: parsed.source };
      } else if ('at' in existing && existing.at) {
        timing = { at: existing.at };
      } else {
        timing = { cron: existing.cron as string };
      }
      const nextSchedule: SecretarySchedule = {
        id: existing.id,
        name,
        prompt,
        createdAt: existing.createdAt,
        // 从暂停恢复 cron 时将 lastFiredAt 推到 now，避免立刻补发过去错过的周期
        ...(existing.enabled === false && enabled && 'cron' in timing
          ? { lastFiredAt: now }
          : existing.lastFiredAt !== undefined
            ? { lastFiredAt: existing.lastFiredAt }
            : {}),
        ...(!enabled ? { enabled: false } : {}),
        ...(existing.secretaryConversationId
          ? { secretaryConversationId: existing.secretaryConversationId }
          : {}),
        ...timing,
      };
      ports.saveSchedules(
        schedules.map((candidate) => (candidate.id === scheduleId ? nextSchedule : candidate))
      );
      ports.publish();
      ports.audit({
        at: now,
        secretaryConversationId: ctx.secretaryConversationId,
        op: 'schedule_update',
        targetId: scheduleId,
        ok: true,
      });
      return { ok: true, result: { schedule: scheduleView(nextSchedule) } };
    },

    schedule_list() {
      return { ok: true, result: { schedules: listSchedules(ports) } };
    },

    schedule_remove(params, ctx) {
      const scheduleId = stringParam(params, 'scheduleId');
      if (!scheduleId) return invalidArguments;
      return removeSchedule(ports, scheduleId, ctx);
    },

    schedule_run_now(params, ctx) {
      const scheduleId = stringParam(params, 'scheduleId');
      if (!scheduleId) return invalidArguments;
      const target = ports.schedules().find((candidate) => candidate.id === scheduleId);
      if (!target) return auditFailure(ports, ctx, 'schedule_run_now', 'not-found', scheduleId);
      const now = ports.now();
      const update: SecretaryUpdate = {
        ...scheduleUpdate(target, now),
        key: `schedule-now:${target.id}:${now}:${ports.newId()}`,
        ...(ownedConversation(ctx.secretaryConversationId)
          ? { secretaryConversationId: ownedConversation(ctx.secretaryConversationId) }
          : {}),
      };
      if (!ports.runNow)
        return auditFailure(ports, ctx, 'schedule_run_now', 'run-now-unavailable', scheduleId);
      ports.runNow(update);
      ports.audit({
        at: now,
        secretaryConversationId: ctx.secretaryConversationId,
        op: 'schedule_run_now',
        targetId: scheduleId,
        ok: true,
      });
      return {
        ok: true,
        result: { scheduleId: target.id, name: target.name, queued: true, key: update.key },
      };
    },
  };
}

export function schedulePortsFor(ctx: SecretaryContext): SchedulePorts {
  const store = () => new SecretaryStore(ctx.dir);
  return {
    schedules: () => store().schedules(),
    saveSchedules: (schedules) => {
      store().saveSchedules(schedules);
    },
    audit: (entry) => appendAudit(ctx.dir, entry),
    newId: () => randomUUID(),
    now: () => Date.now(),
    publish: () => notifySecretaryChanged(),
    follow: (input) => {
      recordPhoneFollow(
        {
          kind: 'schedule',
          targetId: input.targetId,
          summary: input.summary,
          secretaryConversationId: input.secretaryConversationId,
        },
        followDepsFor(ctx.dir)
      );
    },
    runNow: (update) => {
      const s = store();
      const file = s.dispatch();
      file.outbox.push(update);
      s.saveDispatch(file);
      notifySecretaryChanged();
    },
  };
}

export function scheduleHandlersFor(ctx: SecretaryContext): SecretaryScheduleHandlers {
  return createSecretaryScheduleHandlers(schedulePortsFor(ctx));
}
