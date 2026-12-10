import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  formatReminderDuration,
  formatReminderInterval,
  ownedByRoot,
  parseReminderDelay,
  parseReminderFile,
  pauseReminder,
  REMINDER_DEFAULT_EXPIRES_MS,
  REMINDER_LABEL_MAX,
  REMINDER_LATE_MS,
  REMINDER_MAX_CHAIN,
  REMINDER_MAX_EXPIRES_MS,
  REMINDER_MAX_PER_OWNER,
  REMINDER_MIN_DELAY_MS,
  REMINDER_MIN_EVERY_MS,
  REMINDER_PROMPT_MAX,
  type ReminderFile,
  resumeReminder,
  rootIdOfReminder,
  type SessionReminder,
} from '@shared/reminders';

/** 到点没被取走的提醒（等 Main 打开会话、等这一轮结束）隔这么久再回调一次 */
export const REMINDER_RETRY_MS = 60_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

/** 提醒存储：内存 + 原子落盘；单个定时器指向最早的到点时间 */
export class ReminderStore {
  private data: ReminderFile;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private retryAt: number | undefined;
  private disposed = false;
  /** 加载时就已过点的：重启或 worker 停着期间到点 */
  private readonly lateAtLoad: Set<string>;

  constructor(
    private readonly file: string,
    private readonly onTick: () => void,
    private readonly onChange?: (changedRootIds: readonly string[]) => void
  ) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch {}
    this.data = parseReminderFile(raw);
    const loadedAt = Date.now();
    this.lateAtLoad = new Set(
      this.data.reminders
        .filter((item) => !item.paused && loadedAt - item.dueAt > REMINDER_LATE_MS)
        .map((item) => item.id)
    );
    this.arm();
  }

  missedWhileDown(id: string): boolean {
    return this.lateAtLoad.has(id);
  }

  list(owner: string): SessionReminder[] {
    return this.data.reminders
      .filter((item) => item.sessionId === owner)
      .sort((a, b) => a.dueAt - b.dueAt);
  }

  /** 根会话自己及其子会话 */
  forRoot(rootId: string): SessionReminder[] {
    return this.data.reminders.filter((item) => ownedByRoot(item.sessionId, rootId));
  }

  /** 到点的提醒；暂停的一律不算到点 */
  due(now: number): SessionReminder[] {
    return this.data.reminders
      .filter((item) => !item.paused && item.dueAt <= now)
      .sort((a, b) => a.dueAt - b.dueAt);
  }

  /**
   * 按根会话归属查找：界面按根会话列出自己与子代理的提醒，管理动作也得按同一边界找到它们。
   * id 在整个文件里唯一（newId 不重复），不会和别的会话串。
   */
  find(rootId: string, id: string): SessionReminder | undefined {
    return this.data.reminders.find(
      (item) => item.id === id && ownedByRoot(item.sessionId, rootId)
    );
  }

  newId(): string {
    for (;;) {
      const id = `r${randomBytes(4).toString('hex')}`;
      if (!this.data.reminders.some((item) => item.id === id)) return id;
    }
  }

  add(reminder: SessionReminder): void {
    this.data.reminders.push(reminder);
    this.commit([rootIdOfReminder(reminder.sessionId)]);
  }

  /** 界面新建或编辑：同 id 原地替换，否则追加 */
  upsert(reminder: SessionReminder): void {
    const index = this.data.reminders.findIndex(
      (item) => item.id === reminder.id && item.sessionId === reminder.sessionId
    );
    if (index === -1) this.data.reminders.push(reminder);
    else {
      const next = [...this.data.reminders];
      next[index] = reminder;
      this.data.reminders = next;
    }
    this.commit([rootIdOfReminder(reminder.sessionId)]);
  }

  /** 界面暂停 / 恢复；恢复时按剩余时间重排下一次 */
  setPaused(owner: string, id: string, paused: boolean, now = Date.now()): boolean {
    const found = this.find(owner, id);
    if (!found) return false;
    const next = paused ? pauseReminder(found, now) : resumeReminder(found, now);
    if (next === found) return true;
    this.upsert(next);
    return true;
  }

  cancel(owner: string, id: string): boolean {
    const before = this.data.reminders.length;
    this.data.reminders = this.data.reminders.filter(
      (item) => !(item.sessionId === owner && item.id === id)
    );
    if (this.data.reminders.length === before) return false;
    this.commit([rootIdOfReminder(owner)]);
    return true;
  }

  cancelAll(owner: string): number {
    const before = this.data.reminders.length;
    this.data.reminders = this.data.reminders.filter((item) => item.sessionId !== owner);
    const removed = before - this.data.reminders.length;
    if (removed > 0) this.commit([rootIdOfReminder(owner)]);
    return removed;
  }

  /** 根会话及其所有子会话的提醒和链计数；传入 reminderId 时仅取消归属该根会话的单条 */
  clear(rootId: string, reminderId?: string): boolean {
    if (reminderId !== undefined) {
      const before = this.data.reminders.length;
      this.data.reminders = this.data.reminders.filter(
        (item) => !(ownedByRoot(item.sessionId, rootId) && item.id === reminderId)
      );
      if (this.data.reminders.length === before) return false;
      this.lateAtLoad.delete(reminderId);
      this.commit([rootId]);
      return true;
    }
    const before = this.data.reminders.length;
    this.data.reminders = this.data.reminders.filter(
      (item) => !ownedByRoot(item.sessionId, rootId)
    );
    const chains = Object.keys(this.data.chains).filter((key) => ownedByRoot(key, rootId));
    for (const key of chains) delete this.data.chains[key];
    if (this.data.reminders.length !== before || chains.length > 0) {
      this.commit(this.data.reminders.length !== before ? [rootId] : []);
      return true;
    }
    return false;
  }

  /** 先从存储删再交出：保证只投递一次 */
  take(id: string): SessionReminder | undefined {
    const found = this.data.reminders.find((item) => item.id === id);
    if (!found) return undefined;
    this.data.reminders = this.data.reminders.filter((item) => item !== found);
    this.lateAtLoad.delete(id);
    this.commit([rootIdOfReminder(found.sessionId)]);
    return found;
  }

  /**
   * 消费一条已到点的提醒：单次提醒删除；重复提醒按 now + everyMs 原地续期，
   * 超过 expiresAt 则删除并标 expired=true。先落盘再交出，避免重复投递。
   */
  fire(
    id: string,
    now = Date.now()
  ): { reminder: SessionReminder; nextDueAt?: number; expired: boolean } | undefined {
    const index = this.data.reminders.findIndex((item) => item.id === id);
    if (index === -1) return undefined;
    const found = this.data.reminders[index];
    const snapshot: SessionReminder = { ...found };
    const rootId = rootIdOfReminder(found.sessionId);
    this.lateAtLoad.delete(id);
    if (found.everyMs === undefined) {
      this.data.reminders = this.data.reminders.filter((_, i) => i !== index);
      this.commit([rootId]);
      return { reminder: snapshot, expired: false };
    }
    const nextDueAt = now + found.everyMs;
    if (found.expiresAt !== undefined && nextDueAt > found.expiresAt) {
      this.data.reminders = this.data.reminders.filter((_, i) => i !== index);
      this.commit([rootId]);
      return { reminder: snapshot, expired: true };
    }
    const next = [...this.data.reminders];
    next[index] = { ...found, dueAt: nextDueAt };
    this.data.reminders = next;
    this.commit([rootId]);
    return { reminder: snapshot, nextDueAt, expired: false };
  }

  chain(owner: string): number {
    return this.data.chains[owner] ?? 0;
  }

  setChain(owner: string, count: number): void {
    if (this.data.chains[owner] === count) return;
    this.data.chains[owner] = count;
    this.commit();
  }

  resetChain(owner: string): void {
    if (this.data.chains[owner] === undefined) return;
    delete this.data.chains[owner];
    this.commit();
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private commit(changedRootIds: readonly string[] = []): void {
    this.save();
    this.arm();
    if (changedRootIds.length > 0) this.onChange?.(changedRootIds);
  }

  private save(): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data));
      renameSync(tmp, this.file);
    } catch (error) {
      console.warn('[reminder] failed to persist reminders:', error);
    }
  }

  private arm(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed) return;
    if (this.data.reminders.length === 0) {
      this.retryAt = undefined;
      return;
    }
    const now = Date.now();
    let next = Number.POSITIVE_INFINITY;
    let armed = false;
    for (const item of this.data.reminders) {
      if (item.paused) continue;
      armed = true;
      next = Math.min(next, item.dueAt > now ? item.dueAt : (this.retryAt ?? now));
    }
    if (!armed) {
      this.retryAt = undefined;
      return;
    }
    this.timer = setTimeout(() => this.tick(), Math.min(Math.max(0, next - now), MAX_TIMER_MS));
    this.timer.unref?.();
  }

  private tick(): void {
    this.timer = undefined;
    this.retryAt = Date.now() + REMINDER_RETRY_MS;
    try {
      this.onTick();
    } finally {
      this.arm();
    }
  }
}

/** 本地时区的 ISO 时间（带偏移） */
export function localIso(ms: number): string {
  const date = new Date(ms);
  const offset = -date.getTimezoneOffset();
  const pad = (value: number) => String(Math.floor(Math.abs(value))).padStart(2, '0');
  const local = new Date(ms + offset * 60_000).toISOString().slice(0, 19);
  return `${local}${offset >= 0 ? '+' : '-'}${pad(offset / 60)}:${pad(offset % 60)}`;
}

type Params = Record<string, unknown>;

function normalizeRemindArgs(raw: unknown): Params {
  const args: Params = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  for (const key of ['in', 'every', 'expiresIn'] as const)
    if (typeof args[key] === 'number') args[key] = String(args[key]);
  for (const key of ['in', 'at', 'every', 'expiresIn', 'expiresAt', 'label'] as const)
    if (typeof args[key] === 'string') args[key] = (args[key] as string).trim();
  if (args.ifIdle === 'true') args.ifIdle = true;
  else if (args.ifIdle === 'false') args.ifIdle = false;
  return args;
}

const text = (value: string) => ({
  content: [{ type: 'text' as const, text: value }],
  details: undefined,
});

export interface ReminderToolOptions {
  /** 子代理为 Run 持有上限 */
  maxDelayMs: number;
  now?: () => number;
  /** 返回拒绝理由时不能定提醒（如子代理不在 Run 里） */
  unavailable?: () => string | undefined;
}

export function createReminderTools(
  store: ReminderStore,
  ownerId: string,
  options: ReminderToolOptions
): ToolDefinition[] {
  const now = options.now ?? (() => Date.now());
  const isChild = ownerId.includes('::');
  const maxText = formatReminderDuration(options.maxDelayMs);
  const limits =
    `Limits: at most ${REMINDER_MAX_PER_OWNER} pending reminders; ` +
    `one-shot between ${REMINDER_MIN_DELAY_MS / 1000} seconds and ${maxText} away ` +
    `(at most ${REMINDER_MAX_CHAIN} chained self-rearms in a row); ` +
    (isChild
      ? ''
      : `repeating (\`every\`) between ${REMINDER_MIN_EVERY_MS / 1000} seconds and ${maxText}, expires after 7 days by default (max 30 days); `) +
    `prompt up to ${REMINDER_PROMPT_MAX} characters.`;
  const remind: ToolDefinition = {
    name: 'remind_me',
    label: 'Remind me',
    description:
      'Set a reminder for yourself: at the due time this session is woken with a new turn that carries your prompt. ' +
      'When waiting for CI, a deploy, a review or any external result, prefer remind_me and then end your turn — ' +
      'do not keep a background task alive just to wait (sleep N; ..., gh pr checks --watch, polling loops). ' +
      (isChild
        ? 'Pass either `in` (e.g. "90s", "5m", "2h"; a bare number means seconds) or `at` (ISO time), not both. '
        : 'Pass exactly one of `in` (one-shot delay, e.g. "90s", "5m", "2h"), `at` (one-shot ISO time), or `every` (repeating interval, e.g. "5m", "30m", "2h"; host re-arms automatically until `expiresIn`/`expiresAt`, default 7 days). ') +
      limits,
    promptSnippet:
      'remind_me: wake this session later (once or repeating with `every`) with your own prompt instead of sleep/--watch waits',
    parameters: {
      type: 'object',
      properties: {
        in: {
          type: 'string',
          description: 'One-shot delay from now, e.g. "90s", "5m", "2h"; bare number = seconds',
        },
        at: { type: 'string', description: 'One-shot due time as an ISO 8601 timestamp' },
        ...(isChild
          ? {}
          : {
              every: {
                type: 'string',
                description:
                  'Repeating interval, e.g. "5m", "30m", "2h" (min 60s). Host automatically schedules the next firing until expiry or reminder_cancel',
              },
              expiresIn: {
                type: 'string',
                description:
                  'Repeating only: how long until this loop auto-expires, e.g. "2h", "3d", "7d" (default 7d, max 30d)',
              },
              expiresAt: {
                type: 'string',
                description: 'Repeating only: ISO 8601 expiry timestamp (max 30d from now)',
              },
            }),
        prompt: {
          type: 'string',
          description: 'What to do when woken; write it so your future self can act on it directly',
        },
        label: { type: 'string', description: `Short label (max ${REMINDER_LABEL_MAX} chars)` },
        ifIdle: {
          type: 'boolean',
          description:
            'Default true: if a turn is running at the due time, wait until it ends. false: deliver into the running turn',
        },
      },
      required: ['prompt'],
    } as unknown as ToolDefinition['parameters'],
    prepareArguments: normalizeRemindArgs as unknown as ToolDefinition['prepareArguments'],
    async execute(_id, params) {
      const args = normalizeRemindArgs(params);
      const blocked = options.unavailable?.();
      if (blocked) throw new Error(blocked);
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      if (!prompt)
        throw new Error('prompt is required: write what to do when the reminder is due.');
      if (prompt.length > REMINDER_PROMPT_MAX)
        throw new Error(`prompt is too long (max ${REMINDER_PROMPT_MAX} characters).`);
      const label = args.label;
      if (label !== undefined && typeof label !== 'string')
        throw new Error('label must be a string.');
      if (typeof label === 'string' && label.length > REMINDER_LABEL_MAX)
        throw new Error(`label is too long (max ${REMINDER_LABEL_MAX} characters).`);
      if (args.ifIdle !== undefined && typeof args.ifIdle !== 'boolean')
        throw new Error('ifIdle must be a boolean.');
      const hasIn = args.in !== undefined && args.in !== '';
      const hasAt = args.at !== undefined && args.at !== '';
      const hasEvery = args.every !== undefined && args.every !== '';
      const hasExpiresIn = args.expiresIn !== undefined && args.expiresIn !== '';
      const hasExpiresAt = args.expiresAt !== undefined && args.expiresAt !== '';
      if (hasEvery && isChild)
        throw new Error('Repeating reminders (`every`) are only supported in the main session.');
      const timingCount = Number(hasIn) + Number(hasAt) + Number(hasEvery);
      if (timingCount !== 1)
        throw new Error(
          isChild
            ? 'Pass exactly one of `in` or `at`.'
            : 'Pass exactly one of `in`, `at`, or `every`.'
        );
      if (!hasEvery && (hasExpiresIn || hasExpiresAt))
        throw new Error('`expiresIn` and `expiresAt` can only be used with `every`.');
      if (hasExpiresIn && hasExpiresAt)
        throw new Error('Pass at most one of `expiresIn` or `expiresAt`.');
      const current = now();
      let delay: number | undefined;
      let everyMs: number | undefined;
      let expiresAt: number | undefined;
      if (hasEvery) {
        everyMs = typeof args.every === 'string' ? parseReminderDelay(args.every) : undefined;
        if (everyMs === undefined)
          throw new Error(
            '`every` must look like "60s", "5m", "2h" or "1d" (a bare number means seconds).'
          );
        if (everyMs < REMINDER_MIN_EVERY_MS)
          throw new Error(
            `A repeating reminder interval must be at least ${REMINDER_MIN_EVERY_MS / 1000} seconds.`
          );
        if (everyMs > options.maxDelayMs)
          throw new Error(`A repeating reminder interval can be at most ${maxText}.`);
        delay = everyMs;
        if (hasExpiresIn) {
          const ttl =
            typeof args.expiresIn === 'string' ? parseReminderDelay(args.expiresIn) : undefined;
          if (ttl === undefined) throw new Error('`expiresIn` must look like "2h", "3d" or "7d".');
          expiresAt = current + ttl;
        } else if (hasExpiresAt) {
          const parsed =
            typeof args.expiresAt === 'string' ? Date.parse(args.expiresAt) : Number.NaN;
          if (!Number.isFinite(parsed))
            throw new Error('`expiresAt` must be an ISO 8601 timestamp.');
          expiresAt = parsed;
        } else {
          expiresAt = current + REMINDER_DEFAULT_EXPIRES_MS;
        }
        if (expiresAt < current + everyMs)
          throw new Error('Expiry must be at least one full interval away.');
        if (expiresAt - current > REMINDER_MAX_EXPIRES_MS)
          throw new Error(
            `A repeating reminder can last at most ${formatReminderDuration(REMINDER_MAX_EXPIRES_MS)}.`
          );
      } else if (hasIn) {
        delay = typeof args.in === 'string' ? parseReminderDelay(args.in) : undefined;
        if (delay === undefined)
          throw new Error('`in` must look like "90s", "5m" or "2h" (a bare number means seconds).');
      } else {
        const at = typeof args.at === 'string' ? Date.parse(args.at) : Number.NaN;
        if (!Number.isFinite(at)) throw new Error('`at` must be an ISO 8601 timestamp.');
        delay = at - current;
      }
      if (!hasEvery) {
        if (delay < REMINDER_MIN_DELAY_MS)
          throw new Error(
            `A reminder must be at least ${REMINDER_MIN_DELAY_MS / 1000} seconds away.`
          );
        if (delay > options.maxDelayMs)
          throw new Error(
            `A reminder can be at most ${maxText} away here.` +
              (isChild ? ' A subagent Run waits at most that long.' : '')
          );
      }
      const pending = store.list(ownerId).length;
      if (pending >= REMINDER_MAX_PER_OWNER)
        throw new Error(
          `You already have ${pending} pending reminders (at most ${REMINDER_MAX_PER_OWNER}). Cancel one with reminder_cancel first.`
        );
      // 重复提醒到点不计链，但链已到上限时也不能靠 every 继续自我续命
      const chain = store.chain(ownerId) + 1;
      if (chain > REMINDER_MAX_CHAIN)
        throw new Error(
          `Reminders have already re-armed themselves ${REMINDER_MAX_CHAIN} times in a row without any other input. ` +
            'Stop waiting: report the current state instead.'
        );
      const reminder: SessionReminder = {
        id: store.newId(),
        sessionId: ownerId,
        dueAt: current + delay,
        createdAt: current,
        prompt,
        ...(label ? { label } : {}),
        ifIdle: args.ifIdle !== false,
        chain,
        ...(everyMs !== undefined ? { everyMs } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      };
      store.add(reminder);
      if (everyMs !== undefined) {
        return text(
          `Repeating reminder ${reminder.id} set: every ${formatReminderInterval(everyMs)}, first due ${localIso(reminder.dueAt)}, ` +
            `expires ${localIso(expiresAt!)} (${pending + 1} pending). ` +
            'The host re-arms it automatically after each firing; call reminder_cancel when the stop condition is met, or end this turn now.'
        );
      }
      return text(
        `Reminder ${reminder.id} set for ${localIso(reminder.dueAt)} (in ${formatReminderDuration(delay)}). ` +
          `${pending + 1} pending. You will be woken with a new turn carrying your prompt; end this turn now instead of waiting.`
      );
    },
  };
  const list: ToolDefinition = {
    name: 'reminder_list',
    label: 'Reminder list',
    description: 'List your pending reminders (set with remind_me).',
    promptSnippet: 'reminder_list: list your pending reminders',
    parameters: { type: 'object', properties: {} } as unknown as ToolDefinition['parameters'],
    async execute() {
      const items = store.list(ownerId);
      if (items.length === 0) return text('No pending reminders.');
      const current = now();
      return text(
        items
          .map(
            (item) =>
              `- ${item.id}${item.label ? ` [${item.label}]` : ''} due ${localIso(item.dueAt)} ` +
              `(${item.dueAt > current ? `in ${formatReminderDuration(item.dueAt - current)}` : 'due now'})` +
              `${item.everyMs !== undefined ? `, every ${formatReminderInterval(item.everyMs)}` : ''}` +
              `${item.expiresAt !== undefined ? `, expires ${localIso(item.expiresAt)}` : ''}` +
              `${item.ifIdle ? '' : ', ifIdle=false'}`
          )
          .join('\n')
      );
    },
  };
  const cancel: ToolDefinition = {
    name: 'reminder_cancel',
    label: 'Reminder cancel',
    description: 'Cancel one of your pending reminders by id, or all of them with id "all".',
    promptSnippet: 'reminder_cancel: cancel a pending reminder by id (or "all")',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Reminder id, or "all"' } },
      required: ['id'],
    } as unknown as ToolDefinition['parameters'],
    async execute(_id, params) {
      const id = String((params as Params).id ?? '').trim();
      if (!id) throw new Error('id is required.');
      if (id === 'all') return text(`Cancelled ${store.cancelAll(ownerId)} reminder(s).`);
      if (store.cancel(ownerId, id)) return text(`Cancelled ${id}.`);
      return text(
        `Reminder ${id} not found. Pending: [${store
          .list(ownerId)
          .map((item) => item.id)
          .join(', ')}]`
      );
    },
  };
  return [remind, list, cancel];
}

/** 到点注入的文本：标明是自己用 remind_me 定的，原样附上 prompt */
export function reminderNotice(
  reminder: SessionReminder,
  deliveredLateAt?: number,
  repeat?: { nextDueAt?: number; expired?: boolean }
): string {
  const late =
    deliveredLateAt === undefined
      ? ''
      : ` It came due while EnsoCode was restarting or not running, so it is delivered late (now ${localIso(deliveredLateAt)}).`;
  const repeatNote =
    reminder.everyMs === undefined
      ? ''
      : repeat?.expired
        ? ` This repeating reminder (every ${formatReminderInterval(reminder.everyMs)}) has reached its expiry and will not fire again.`
        : ` This is a repeating reminder (every ${formatReminderInterval(reminder.everyMs)}, automatically re-armed${repeat?.nextDueAt ? ` for ${localIso(repeat.nextDueAt)}` : ''}): do NOT call remind_me again to re-arm it; call turn_discard if nothing changed, or reminder_cancel(id="${reminder.id}") once done.`;
  const origin =
    reminder.origin === 'user'
      ? `Reminder ${reminder.id}${reminder.label ? ` "${reminder.label}"` : ''} is due: the user set it in Settings ` +
        `at ${localIso(reminder.createdAt)}, due ${localIso(reminder.dueAt)}. Do not cancel it unless it is done with its purpose.`
      : `Reminder ${reminder.id}${reminder.label ? ` "${reminder.label}"` : ''} is due: you set it yourself with remind_me ` +
        `at ${localIso(reminder.createdAt)}, due ${localIso(reminder.dueAt)}.`;
  return [`${origin}${late}${repeatNote} The note:`, reminder.prompt].join('\n');
}
