/** 会话给自己定的提醒：worker 写、Main 只读（巡检、秘书、唤醒闸门） */
export interface SessionReminder {
  id: string;
  /** 拥有者：根会话 id 或子会话 id（含 '::'） */
  sessionId: string;
  dueAt: number;
  createdAt: number;
  prompt: string;
  label?: string;
  /** 会话正在跑时推迟到这一轮结束 */
  ifIdle: boolean;
  /** 连续由提醒触发的轮里再定提醒的次数，从 1 起 */
  chain: number;
  /** 重复间隔（毫秒）；缺省为单次提醒，仅主会话可用 */
  everyMs?: number;
  /** 重复提醒的到期时间戳（毫秒），超过后不再续期 */
  expiresAt?: number;
  /** 用户在界面上暂停：不叫醒、不参与「下一条」与侧栏提醒点，恢复时按剩余时间重排 */
  paused?: boolean;
  /** 暂停时刻，恢复时用 dueAt - pausedAt 保留剩余时间 */
  pausedAt?: number;
  /** user = 用户在界面上建/改的；缺省 = 会话自己用 remind_me 定的 */
  origin?: 'user';
}

/** 推送给界面与秘书看板的轻量提醒摘要（不含完整 prompt） */
export interface SessionReminderSummary {
  id: string;
  dueAt: number;
  label?: string;
  everyMs?: number;
  expiresAt?: number;
  paused?: boolean;
  origin?: 'user';
}

/** 下一条未到点（或宽限期内）提醒，供侧栏、GoalBar、秘书看板与工作台复用 */
export interface PendingReminderView extends SessionReminderSummary {
  /** 同一会话挂着多条未到点提醒时的总数 */
  count: number;
}

export interface ReminderFile {
  version: 1;
  reminders: SessionReminder[];
  chains: Record<string, number>;
}

export const REMINDERS_FILE = 'reminders.json';
export const REMINDER_MAX_PER_OWNER = 5;
export const REMINDER_MIN_DELAY_MS = 30_000;
export const REMINDER_MIN_EVERY_MS = 60_000;
export const REMINDER_MAX_DELAY_MS = 24 * 3_600_000;
export const REMINDER_DEFAULT_EXPIRES_MS = 7 * 24 * 3_600_000;
export const REMINDER_MAX_EXPIRES_MS = 30 * 24 * 3_600_000;
export const REMINDER_MAX_CHAIN = 24;
export const REMINDER_PROMPT_MAX = 4000;
export const REMINDER_LABEL_MAX = 80;
/** 到点后这么久还没被叫醒，巡检恢复正常判定 */
export const REMINDER_OVERDUE_GRACE_MS = 2 * 60_000;
/** worker 加载时已过点超过这么久：重启或 worker 停着期间到点，通知里标明延迟 */
export const REMINDER_LATE_MS = 60_000;
/** worker 意外退出后为提醒重新拉起的最短间隔，防崩溃循环 */
export const REMINDER_REVIVE_MIN_MS = 60_000;

/** worker 意外退出后多久为提醒拉起它：最早的到点时间，至少隔 REMINDER_REVIVE_MIN_MS；没有提醒不拉起 */
export function reminderReviveDelay(dueAts: readonly number[], now: number): number | undefined {
  if (dueAts.length === 0) return undefined;
  return Math.max(REMINDER_REVIVE_MIN_MS, Math.min(...dueAts) - now);
}

const ID_RE = /^r[0-9a-f]{8}$/;

export function isValidReminderId(value: unknown): value is string {
  return typeof value === 'string' && ID_RE.test(value);
}

const emptyFile = (): ReminderFile => ({ version: 1, reminders: [], chains: {} });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

function parseReminder(value: unknown): SessionReminder | null {
  if (!isRecord(value)) return null;
  const {
    id,
    sessionId,
    dueAt,
    createdAt,
    prompt,
    label,
    ifIdle,
    chain,
    everyMs,
    expiresAt,
    paused,
    pausedAt,
    origin,
  } = value;
  if (!isValidReminderId(id)) return null;
  if (typeof sessionId !== 'string' || !sessionId) return null;
  if (!isTime(dueAt) || !isTime(createdAt)) return null;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > REMINDER_PROMPT_MAX)
    return null;
  if (label !== undefined && (typeof label !== 'string' || label.length > REMINDER_LABEL_MAX))
    return null;
  if (typeof ifIdle !== 'boolean') return null;
  if (typeof chain !== 'number' || !Number.isInteger(chain) || chain < 1) return null;
  if (
    everyMs !== undefined &&
    (typeof everyMs !== 'number' ||
      !Number.isInteger(everyMs) ||
      everyMs < REMINDER_MIN_EVERY_MS ||
      everyMs > REMINDER_MAX_DELAY_MS)
  )
    return null;
  if (expiresAt !== undefined && !isTime(expiresAt)) return null;
  if (paused !== undefined && typeof paused !== 'boolean') return null;
  if (pausedAt !== undefined && (!isTime(pausedAt) || paused !== true)) return null;
  if (origin !== undefined && origin !== 'user') return null;
  return {
    id,
    sessionId,
    dueAt,
    createdAt,
    prompt,
    ...(label ? { label } : {}),
    ifIdle,
    chain,
    ...(everyMs !== undefined ? { everyMs } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(paused === true ? { paused: true } : {}),
    ...(pausedAt !== undefined && paused === true ? { pausedAt } : {}),
    ...(origin === 'user' ? { origin } : {}),
  };
}

/** 坏文件返回空表，脏条目逐条丢弃，不抛 */
export function parseReminderFile(value: unknown): ReminderFile {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.reminders))
    return emptyFile();
  const seen = new Set<string>();
  const reminders: SessionReminder[] = [];
  for (const item of value.reminders) {
    const parsed = parseReminder(item);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    reminders.push(parsed);
  }
  const chains: Record<string, number> = {};
  if (isRecord(value.chains))
    for (const [key, count] of Object.entries(value.chains))
      if (key && typeof count === 'number' && Number.isInteger(count) && count > 0)
        chains[key] = count;
  return { version: 1, reminders, chains };
}

export const ownedByRoot = (sessionId: string, rootId: string): boolean =>
  sessionId === rootId || sessionId.startsWith(`${rootId}::`);

/** 子会话 id（root::child）归到所属根会话 id */
export function rootIdOfReminder(sessionId: string): string {
  const sep = sessionId.indexOf('::');
  return sep === -1 ? sessionId : sessionId.slice(0, sep);
}

export function toReminderSummary(
  item: Pick<
    SessionReminder,
    'id' | 'dueAt' | 'label' | 'everyMs' | 'expiresAt' | 'paused' | 'origin'
  >
): SessionReminderSummary {
  return {
    id: item.id,
    dueAt: item.dueAt,
    ...(item.label ? { label: item.label } : {}),
    ...(item.everyMs !== undefined ? { everyMs: item.everyMs } : {}),
    ...(item.expiresAt !== undefined ? { expiresAt: item.expiresAt } : {}),
    ...(item.paused === true ? { paused: true } : {}),
    ...(item.origin === 'user' ? { origin: item.origin } : {}),
  };
}

/** 根会话自己及其子会话的提醒，按到点时间排序 */
export function remindersOf(file: ReminderFile, rootId: string): SessionReminder[] {
  return file.reminders
    .filter((item) => ownedByRoot(item.sessionId, rootId))
    .sort((a, b) => a.dueAt - b.dueAt);
}

/** 还在等提醒：没到点，或到点不久（叫醒在路上）；暂停的不算 */
export function hasPendingReminder(
  reminders: readonly (Pick<SessionReminder, 'dueAt'> & { paused?: boolean })[],
  now: number
): boolean {
  return reminders.some((item) => !item.paused && item.dueAt > now - REMINDER_OVERDUE_GRACE_MS);
}

/** 过滤出未超时宽限期的提醒（含已暂停的，供管理界面展示），按到点时间升序 */
export function pendingRemindersOf<
  T extends Pick<SessionReminder, 'id' | 'dueAt' | 'label'> & { paused?: boolean },
>(reminders: readonly T[], now: number): T[] {
  return reminders
    .filter((item) => item.dueAt > now - REMINDER_OVERDUE_GRACE_MS)
    .sort((a, b) => a.dueAt - b.dueAt);
}

/** 取最早一条仍在等的提醒（跳过暂停的）；全部超时或为空返回 undefined */
export function nextPendingReminder(
  reminders: readonly Pick<
    SessionReminder,
    'id' | 'dueAt' | 'label' | 'everyMs' | 'expiresAt' | 'paused' | 'origin'
  >[],
  now: number
): PendingReminderView | undefined {
  const pending = pendingRemindersOf(reminders, now).filter((item) => item.paused !== true);
  const first = pending[0];
  if (!first) return undefined;
  return {
    ...toReminderSummary(first),
    count: pending.length,
  };
}

/** 重复间隔的紧凑短语（如 90s / 5m / 2h / 1d），供 UI 徽章与提示复用 */
export function formatReminderInterval(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds % 86_400 === 0) return `${seconds / 86_400}d`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

/** 本地 24h 钟点（HH:MM），与上游恢复重试时间同一格式 */
export function formatReminderClock(at: number): string {
  const date = new Date(at);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export type ReminderTranslate = (key: string, params?: Record<string, string | number>) => string;

/** 剩余时间短语（用于悬停提示） */
export function formatReminderRemaining(dueAt: number, now: number, t: ReminderTranslate): string {
  const diffMs = dueAt - now;
  if (diffMs <= 0) return t('due now');
  if (diffMs < 60_000) return t('<1m');
  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (totalMinutes < 60) return t('in {{minutes}}m', { minutes: totalMinutes });
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0
    ? t('in {{hours}}h {{minutes}}m', { hours, minutes })
    : t('in {{hours}}h', { hours });
}

/** 悬停提示：钟点 + 剩余时间 + 完整 label（重复附周期，多条附总数） */
export function formatReminderTooltip(
  reminder: PendingReminderView,
  now: number,
  t: ReminderTranslate
): string {
  const base =
    reminder.everyMs !== undefined
      ? t('Repeating every {{interval}} · {{time}}', {
          interval: formatReminderInterval(reminder.everyMs),
          time: formatReminderClock(reminder.dueAt),
        })
      : t('Waiting for reminder · {{time}}', {
          time: formatReminderClock(reminder.dueAt),
        });
  const head = `${base} (${formatReminderRemaining(reminder.dueAt, now, t)})`;
  const parts = [head];
  if (reminder.label) parts.push(reminder.label);
  if (reminder.count > 1) parts.push(t('{{count}} reminders', { count: reminder.count }));
  return parts.join(' — ');
}

const DURATION_RE =
  /^(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)?$/i;

/** "90s" / "5m" / "2h" / "7d"，裸数字按秒；无法识别返回 undefined */
export function parseReminderDelay(value: string): number | undefined {
  const match = DURATION_RE.exec(value.trim());
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = (match[2] ?? 's').toLowerCase()[0];
  const factor =
    unit === 'd' ? 86_400_000 : unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : 1_000;
  const ms = amount * factor;
  return Number.isFinite(ms) ? Math.round(ms) : undefined;
}

export function formatReminderDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 120) return `${seconds} seconds`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 120) return `${minutes} minutes`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 48) return rest ? `${hours} hours ${rest} minutes` : `${hours} hours`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days} days ${remHours} hours` : `${days} days`;
}

/** 界面与 remind_me 共用的一套限制：逐条给出错误码，文案由调用方决定 */
export const REMINDER_DRAFT_ERRORS = [
  'prompt-required',
  'prompt-too-long',
  'label-too-long',
  'timing-required',
  'timing-conflict',
  'every-too-short',
  'every-too-long',
  'delay-too-short',
  'delay-too-long',
  'expiry-too-soon',
  'expiry-too-far',
] as const;
export type ReminderDraftError = (typeof REMINDER_DRAFT_ERRORS)[number];

/** 界面上一次新建/编辑提交的内容；everyMs 与 inMs 二选一 */
export interface ReminderDraft {
  prompt: string;
  label?: string;
  /** 重复间隔 */
  everyMs?: number;
  /** 一次性：从现在起多久 */
  inMs?: number;
  expiresAt?: number;
  ifIdle?: boolean;
}

const DRAFT_KEYS = ['prompt', 'label', 'everyMs', 'inMs', 'expiresAt', 'ifIdle'] as const;

/**
 * 界面 / 命令入参的形状校验：不认识的键一律拒绝，范围限制交给 reminderDraftError。
 * 毫秒在这里取整：`parseReminderFile` 只收整数 `everyMs`，不取整就会写下去、下次加载被当坏条目丢掉。
 */
export function parseReminderDraft(value: unknown): ReminderDraft | undefined {
  if (!isRecord(value)) return undefined;
  if (Object.keys(value).some((key) => !(DRAFT_KEYS as readonly string[]).includes(key)))
    return undefined;
  const { prompt, label, everyMs, inMs, expiresAt, ifIdle } = value;
  if (typeof prompt !== 'string') return undefined;
  if (label !== undefined && typeof label !== 'string') return undefined;
  const isAmount = (item: unknown): item is number | undefined =>
    item === undefined || (typeof item === 'number' && Number.isFinite(item) && item >= 0);
  if (!isAmount(everyMs) || !isAmount(inMs) || !isAmount(expiresAt)) return undefined;
  if (ifIdle !== undefined && typeof ifIdle !== 'boolean') return undefined;
  return {
    prompt,
    ...(label !== undefined ? { label } : {}),
    ...(everyMs !== undefined ? { everyMs: Math.round(everyMs) } : {}),
    ...(inMs !== undefined ? { inMs: Math.round(inMs) } : {}),
    ...(expiresAt !== undefined ? { expiresAt: Math.round(expiresAt) } : {}),
    ...(ifIdle !== undefined ? { ifIdle } : {}),
  };
}

export function reminderDraftError(
  draft: ReminderDraft,
  now: number,
  maxDelayMs = REMINDER_MAX_DELAY_MS
): ReminderDraftError | undefined {
  if (!draft.prompt.trim()) return 'prompt-required';
  if (draft.prompt.length > REMINDER_PROMPT_MAX) return 'prompt-too-long';
  if (draft.label !== undefined && draft.label.length > REMINDER_LABEL_MAX) return 'label-too-long';
  const hasEvery = draft.everyMs !== undefined;
  const hasIn = draft.inMs !== undefined;
  if (hasEvery === hasIn) return hasEvery ? 'timing-conflict' : 'timing-required';
  if (hasEvery) {
    const everyMs = draft.everyMs as number;
    if (!Number.isFinite(everyMs) || everyMs < REMINDER_MIN_EVERY_MS) return 'every-too-short';
    if (everyMs > maxDelayMs) return 'every-too-long';
    const expiresAt = draft.expiresAt ?? now + REMINDER_DEFAULT_EXPIRES_MS;
    if (expiresAt < now + everyMs) return 'expiry-too-soon';
    if (expiresAt - now > REMINDER_MAX_EXPIRES_MS) return 'expiry-too-far';
    return undefined;
  }
  const inMs = draft.inMs as number;
  if (!Number.isFinite(inMs) || inMs < REMINDER_MIN_DELAY_MS) return 'delay-too-short';
  if (inMs > maxDelayMs) return 'delay-too-long';
  return undefined;
}

/**
 * 用户暂停/恢复的唯一规则：暂停只记时刻，不动 dueAt；恢复保留暂停那一刻剩下的时间，
 * 至少 REMINDER_MIN_DELAY_MS，避免恢复即触发。重复提醒的剩余时间也按这一规则重排。
 */
export function resumeDueAt(
  reminder: Pick<SessionReminder, 'dueAt' | 'pausedAt'>,
  now: number
): number {
  const remaining =
    reminder.pausedAt === undefined ? 0 : Math.max(0, reminder.dueAt - reminder.pausedAt);
  return now + Math.max(remaining, REMINDER_MIN_DELAY_MS);
}

export function pauseReminder(reminder: SessionReminder, now: number): SessionReminder {
  if (reminder.paused === true) return reminder;
  return { ...reminder, paused: true, pausedAt: now };
}

export function resumeReminder(reminder: SessionReminder, now: number): SessionReminder {
  if (reminder.paused !== true) return reminder;
  const { paused: _paused, pausedAt: _pausedAt, ...rest } = reminder;
  return { ...rest, dueAt: resumeDueAt(reminder, now) };
}

/**
 * 界面新建/编辑后落到存储上的提醒。改提示词/名字不动排期；改间隔从此刻重新计时；
 * 改成一次性时清掉 everyMs 与有效期，暂停状态原样保留。
 */
export function buildReminder(
  input: {
    id: string;
    sessionId: string;
    now: number;
    chain?: number;
    existing?: SessionReminder;
    maxDelayMs?: number;
  },
  draft: ReminderDraft
): { ok: true; reminder: SessionReminder } | { ok: false; error: ReminderDraftError } {
  const error = reminderDraftError(draft, input.now, input.maxDelayMs);
  if (error) return { ok: false, error };
  const existing = input.existing;
  const repeating = draft.everyMs !== undefined;
  // 只改提示词 / 名字时不动排期；改了间隔才从此刻重新计时
  const keepSchedule =
    repeating &&
    existing !== undefined &&
    existing.everyMs === draft.everyMs &&
    existing.dueAt > input.now;
  const dueAt =
    keepSchedule && existing !== undefined
      ? existing.dueAt
      : input.now + (repeating ? (draft.everyMs as number) : (draft.inMs as number));
  const base: SessionReminder = {
    id: existing?.id ?? input.id,
    sessionId: existing?.sessionId ?? input.sessionId,
    dueAt,
    createdAt: existing?.createdAt ?? input.now,
    prompt: draft.prompt.trim(),
    ...(draft.label?.trim() ? { label: draft.label.trim() } : {}),
    ifIdle: draft.ifIdle ?? existing?.ifIdle ?? true,
    chain: existing?.chain ?? input.chain ?? 1,
    origin: 'user',
  };
  if (repeating) {
    const everyMs = draft.everyMs as number;
    const previousExpiry = existing?.expiresAt;
    const keptExpiry =
      previousExpiry !== undefined && previousExpiry > input.now + everyMs
        ? previousExpiry
        : undefined;
    base.everyMs = everyMs;
    base.expiresAt = draft.expiresAt ?? keptExpiry ?? input.now + REMINDER_DEFAULT_EXPIRES_MS;
  }
  if (existing?.paused === true) {
    base.paused = true;
    if (existing.pausedAt !== undefined) base.pausedAt = existing.pausedAt;
  }
  return { ok: true, reminder: base };
}

/** 到点注入里的一条提醒：分组与标题用它，正文不在这里 */
export interface InjectedReminder {
  id: string;
  label?: string;
  /** 会话自己写的那条 note（注入头之后的原文） */
  prompt: string;
}

/** 一次提醒注入（`<agent-notification>` 包裹的一整条 user 消息） */
export interface ReminderInjection {
  /** 合批注入时有多条；聚合按第一条的 reminderSeriesKey 认身份 */
  reminders: InjectedReminder[];
  /** 包裹层内部的原文，展开时按原样展示 */
  body: string;
}

/** worker 拼的到点文本：reminderNotice 的头部（localIso 带时区偏移） */
const NOTICE_CLOCK = String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d`;
const NOTICE_HEAD = new RegExp(
  '^Reminder (r[0-9a-f]{8})(?: "([\\s\\S]*?)")? is due: ' +
    // 会话自己定的、用户在设置里建的，来源不同但都是到点注入
    '(?:you set it yourself with remind_me |the user set it in Settings )' +
    `at ${NOTICE_CLOCK}, due ${NOTICE_CLOCK}\\.` +
    // 延迟投递、重复提醒、来源说明都拼在同一行里（agent/reminders.ts 的 reminderNotice），
    // 都不跨行；引导句随版本从「Your note:」改成「The note:」，两种都认，旧历史才聚得起来
    '(?:[^\\n]*)? (?:Your|The) note:\\n'
);
/** 合批（多条提醒、提醒与后台任务通知同轮投递）用同一个分隔符 */
const BUNDLE_SEPARATOR = '\n\n---\n\n';
const INJECTION_WRAP = /^<agent-notification>\n([\s\S]*)\n<\/agent-notification>$/;
/** 快速排除：不是注入包裹就不必跑正则 */
const INJECTION_HEAD = '<agent-notification>';

function parseNotice(chunk: string): InjectedReminder | null {
  const head = NOTICE_HEAD.exec(chunk);
  if (!head) return null;
  const label = head[2];
  return {
    id: head[1] as string,
    ...(label ? { label } : {}),
    prompt: chunk.slice(head[0].length),
  };
}

/**
 * 认出一条「提醒到点注入」的 user 消息；不是这种形态返回 null。
 * 只认 worker 自己拼的完整形态（包裹层 + 固定头部 + 时区时间），不做用户正文的猜测式匹配：
 * 正文里出现 Reminder 字样、或提醒和别人合批的轮次都不算。
 */
export function parseReminderInjection(text: string): ReminderInjection | null {
  if (!text.startsWith(INJECTION_HEAD)) return null;
  const wrap = INJECTION_WRAP.exec(text);
  if (!wrap) return null;
  const body = wrap[1] as string;
  const reminders: InjectedReminder[] = [];
  for (const chunk of body.split(BUNDLE_SEPARATOR)) {
    const notice = parseNotice(chunk);
    if (!notice) return null;
    reminders.push(notice);
  }
  return reminders.length > 0 ? { reminders, body } : null;
}

/**
 * 聚合身份：同一个提醒连续触发的轮次合成一行。合批注入按整批的组成算，
 * 免得 [A,B] 与 [A] 被当成同一件事。
 * id 不能当身份——自动续期的重复提醒 id 不变，但会话手动用 remind_me 重新挂下一条时
 * 每次都是新的随机 id（agent/reminders.ts 的 newId）。稳定标识是 label，没 label 的退回 note 原文。
 */
export function reminderSeriesKey(reminder: InjectedReminder): string {
  return reminder.label === undefined ? `note:${reminder.prompt}` : `label:${reminder.label}`;
}

/** 一次注入的聚合身份：合批里每条都算上 */
export function reminderInjectionKey(injection: ReminderInjection): string {
  return injection.reminders.map(reminderSeriesKey).join('\u0000');
}
