import type { ModelRef, ThinkingLevel } from '../types/agent';
import { THINKING_LEVELS } from '../types/agentConstants';
import {
  CLEANUP_ITEM_KINDS,
  type CleanupDraft,
  type CleanupItem,
  type CleanupItemKind,
  type ClosedGoal,
  type DeliveredResult,
  type DispatchDraft,
  type DispatchModelRef,
  type DispatchRecord,
  PATROL_REASONS as PATROL_REASON_KINDS,
  type PatrolReason,
  type PendingDispatch,
  type PendingProblem,
  type ProposalStatus,
  QUEUED_UPDATE_STATUSES,
  type QueuedUpdateStatus,
  RELAY_ASK_STATUSES,
  REPLACEABLE_GOAL_STATUSES,
  type RelayAskStatus,
  SECRETARY_ARCHIVE_VIAS,
  type SecretaryActivity,
  type SecretaryArchiveVia,
  type SecretaryDispatchFile,
  type SecretaryProfile,
  type SecretaryProfileDraft,
  type SecretaryProjectDraft,
  type SecretaryProposal,
  type SecretaryRelayAsk,
  type SecretaryResultKind,
  type SecretarySchedule,
  type SecretaryTakeoverScope,
  type SecretaryTodo,
  type SecretaryUpdate,
  type TakeoverDraft,
  type TodoEvent,
  type TodoProblemCode,
  type TodoTriageEntry,
  type TodoUserWait,
  type TodoWait,
} from '../types/secretary';
import { parseSecretaryToolDraft } from './customTools';
import { ACTIVITY_LIMIT } from './feed';
import { parseGoalResultView } from './goalResult';
import { parseSecretarySkillDraft } from './skills';
import {
  REPO_SLUG_RE,
  TODO_NOTE_MAX,
  TODO_OPTION_MAX,
  TODO_OPTIONS_MAX,
  TODO_QUESTION_MAX,
  TODO_TRIAGE_HISTORY_LIMIT,
  TODO_WAIT_TEXT_MAX,
} from './todoExits';
import {
  DEFAULT_TODO_SWEEP_MODE,
  isTodoSweepMode,
  TODO_SWEEP_MODES,
  type TodoSweepMode,
} from './todoSweepMode';

const DEFAULT_AVATAR_COLOR = '#7c5cff';
export const MIN_RUNNING_DISPATCHES = 1;
export const MAX_RUNNING_DISPATCHES = 10;
const COLOR_RE = /^#[0-9a-f]{6}$/iu;
/** 头像字节的短指纹（sha1 前 8 位十六进制） */
const IMAGE_HASH_RE = /^[0-9a-f]{8}$/u;
const CLOCK_RE = /^([01]\d|2[0-3]):[0-5]\d$/u;

const REPLY_LANGUAGES = ['ui', 'zh', 'en'] as const;
const STYLES = ['concise', 'detailed'] as const;
const NOTIFY_MODES = ['needs-user', 'with-done', 'off'] as const;
const PATROL_REASONS: readonly PatrolReason[] = PATROL_REASON_KINDS;
const PENDING_PROBLEMS: readonly PendingProblem[] = [
  'dependency-failed',
  'dependency-stopped',
  'dependency-deleted',
  'dispatch-failed',
  'cancelled',
];
const PROPOSAL_STATUSES: readonly ProposalStatus[] = [
  'pending',
  'executing',
  'succeeded',
  'failed',
  'rejected',
  'expired',
];
export const RESULT_KINDS: readonly SecretaryResultKind[] = [
  'goal-complete',
  'goal-blocked',
  'turn-ended',
  'needs-user',
  'failed',
  'stalled',
  'interrupted',
];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function time(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function count(value: unknown): number | undefined {
  const n = time(value);
  return n === undefined ? undefined : Math.floor(n);
}

function clampInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function texts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const item_ = text(item);
    if (item_ && !out.includes(item_)) out.push(item_);
  }
  return out;
}

/** 动态上的字符串列表：丢掉非字符串和空白，超长只留前面的，不因坏项丢整条 */
function activityTexts(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const itemText = text(item);
    if (!itemText) continue;
    out.push(itemText);
    if (out.length === limit) break;
  }
  return out;
}

function activityExtras(
  value: Record<string, unknown>
): Pick<SecretaryActivity, 'needsUser' | 'summary'> {
  const needsUser = activityTexts(value.needsUser, 20);
  const summary = text(value.summary);
  return {
    ...(needsUser.length > 0 ? { needsUser } : {}),
    ...(summary ? { summary } : {}),
  };
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

/** 缺省为开的布尔项：只有明确的 false 才关掉，脏值一律回默认 */
function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function parseModel(value: unknown): ModelRef | undefined {
  if (!isObject(value)) return undefined;
  const providerId = text(value.providerId);
  const modelId = text(value.modelId);
  return providerId && modelId ? { providerId, modelId } : undefined;
}

function parseDispatchModelRef(value: unknown): DispatchModelRef | undefined {
  const model = parseModel(value);
  if (!model || !isObject(value)) return undefined;
  return THINKING_LEVELS.includes(value.thinkingLevel as ThinkingLevel)
    ? { ...model, thinkingLevel: value.thinkingLevel as ThinkingLevel }
    : model;
}

/** 缺省与脏值都回「勾选的项目」且一个都不勾：等价于逐个授权，不会悄悄放大权限 */
export const DEFAULT_TAKEOVER_SCOPE: SecretaryTakeoverScope = { mode: 'projects', projectIds: [] };

function parseTakeoverScope(value: unknown): SecretaryTakeoverScope {
  if (!isObject(value)) return DEFAULT_TAKEOVER_SCOPE;
  if (value.mode === 'all') return { mode: 'all' };
  if (value.mode === 'explicit') return { mode: 'explicit' };
  if (value.mode === 'projects') return { mode: 'projects', projectIds: texts(value.projectIds) };
  return DEFAULT_TAKEOVER_SCOPE;
}

/**
 * 缺省字段按设计稿默认值补齐，未知键丢弃；非对象视为未完成初次设置。
 * 旧档案里已删除的设置项（秘书模型、自主度、派发模型与 worktree、巡检间隔、派出默认开关）
 * 也按未知键丢掉：派发固定直接执行、跟随项目模型、静音且无人值守。
 */
export function parseProfile(value: unknown): SecretaryProfile | null {
  if (!isObject(value)) return null;
  const avatar = isObject(value.avatar) ? value.avatar : {};
  const imageVersion = count(avatar.imageVersion);
  const imageHash =
    typeof avatar.imageHash === 'string' && IMAGE_HASH_RE.test(avatar.imageHash)
      ? avatar.imageHash
      : undefined;
  const profile: SecretaryProfile = {
    version: 1,
    name: text(value.name) ?? '秘书',
    avatar: {
      color:
        typeof avatar.color === 'string' && COLOR_RE.test(avatar.color)
          ? avatar.color
          : DEFAULT_AVATAR_COLOR,
      ...(imageVersion && imageVersion > 0
        ? { imageVersion, ...(imageHash ? { imageHash } : {}) }
        : {}),
    },
    takeoverScope: parseTakeoverScope(value.takeoverScope),
    pluginIds: texts(value.pluginIds),
    skillIds: texts(value.skillIds),
    visibleProjectIds: Array.isArray(value.visibleProjectIds)
      ? texts(value.visibleProjectIds)
      : 'all',
    maxRunningDispatches:
      clampInt(value.maxRunningDispatches, MIN_RUNNING_DISPATCHES, MAX_RUNNING_DISPATCHES) ?? 3,
    patrolEnabled: flag(value.patrolEnabled, true),
    // 缺省关且不落盘：直接删除是用户显式打开的行为，旧档案不能因为缺字段就跳过确认
    ...(value.cleanupSkipConfirm === true ? { cleanupSkipConfirm: true } : {}),
    replyLanguage: oneOf(value.replyLanguage, REPLY_LANGUAGES, 'ui'),
    style: oneOf(value.style, STYLES, 'concise'),
    notify: oneOf(value.notify, NOTIFY_MODES, 'needs-user'),
    updatedAt: time(value.updatedAt) ?? 0,
  };
  const updateWindowMs = clampInt(value.updateWindowMs, 1_000, 60_000);
  if (updateWindowMs !== undefined) profile.updateWindowMs = updateWindowMs;
  // 停用名单缺省不落盘：大多数档案一个停用都没有
  const disabledSkillNames = texts(value.disabledSkillNames);
  if (disabledSkillNames.length > 0) profile.disabledSkillNames = disabledSkillNames;
  // 信任名单缺省不落盘：没有这个字段的旧档案一个都不信任
  const trustedPluginIds = texts(value.trustedPluginIds);
  if (trustedPluginIds.length > 0) profile.trustedPluginIds = trustedPluginIds;
  const trustedToolNames = texts(value.trustedToolNames);
  if (trustedToolNames.length > 0) profile.trustedToolNames = trustedToolNames;
  const addressAs = text(value.addressAs);
  if (addressAs) profile.addressAs = addressAs;
  const defaultProjectDir = text(value.defaultProjectDir);
  if (defaultProjectDir && isDefaultProjectDir(defaultProjectDir)) {
    profile.defaultProjectDir = defaultProjectDir;
  }
  if (typeof value.dailyBriefAt === 'string' && CLOCK_RE.test(value.dailyBriefAt))
    profile.dailyBriefAt = value.dailyBriefAt;
  // 默认档不落盘：老档案读盘后逐字节还是原样
  if (isTodoSweepMode(value.todoSweepMode) && value.todoSweepMode !== DEFAULT_TODO_SWEEP_MODE) {
    profile.todoSweepMode = value.todoSweepMode;
  }
  return profile;
}

/** 默认项目位置只接受绝对路径或 ~ 开头，相对路径在读盘时丢掉 */
function isDefaultProjectDir(value: string): boolean {
  if (value.includes('\0')) return false;
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) return true;
  if (value.startsWith('/')) return true;
  return /^[A-Za-z]:[\\/]/.test(value);
}

export type ProfileDraftResult =
  | { ok: true; draft: SecretaryProfileDraft }
  | { ok: false; error: string };

const DRAFT_ENUMS: Record<string, readonly string[]> = {
  replyLanguage: REPLY_LANGUAGES,
  style: STYLES,
  notify: NOTIFY_MODES,
  todoSweepMode: TODO_SWEEP_MODES,
};

const PERSONA_MAX_CHARS = 4000;

function validIdList(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => text(item) !== undefined);
}

function parseTakeoverScopeDraft(value: unknown): SecretaryTakeoverScope | null {
  if (!isObject(value)) return null;
  if (value.mode === 'all') return { mode: 'all' };
  if (value.mode === 'explicit') return { mode: 'explicit' };
  if (value.mode === 'projects' && validIdList(value.projectIds)) {
    return { mode: 'projects', projectIds: texts(value.projectIds) };
  }
  return null;
}

/**
 * 表单与配置提案的写入收窄：越界的枚举当场拒绝，而不是像读盘那样静默回默认值，
 * 否则用户选了"详细"却悄悄退回"简洁"。
 */
export function parseProfileDraft(value: unknown): ProfileDraftResult {
  if (!isObject(value)) return { ok: false, error: 'invalid profile' };
  for (const [key, allowed] of Object.entries(DRAFT_ENUMS)) {
    const raw = value[key];
    if (raw === undefined) continue;
    if (typeof raw !== 'string' || !allowed.includes(raw)) {
      return { ok: false, error: `invalid ${key}` };
    }
  }
  const draft: SecretaryProfileDraft = {};
  const name = value.name === undefined ? undefined : text(value.name);
  if (value.name !== undefined && !name) return { ok: false, error: 'invalid name' };
  if (name) draft.name = name;
  if (value.avatar !== undefined) {
    if (!isObject(value.avatar)) return { ok: false, error: 'invalid avatar' };
    const color = value.avatar.color;
    if (color !== undefined && !(typeof color === 'string' && COLOR_RE.test(color))) {
      return { ok: false, error: 'invalid avatar' };
    }
    // 图片只由设置页上传写入 imageVersion / imageHash。草案里的路径、版本号、指纹一律丢掉。
    if (typeof color === 'string') draft.avatar = { color };
  }
  if (value.takeoverScope !== undefined) {
    const scope = parseTakeoverScopeDraft(value.takeoverScope);
    if (!scope) return { ok: false, error: 'invalid takeoverScope' };
    draft.takeoverScope = scope;
  }
  if (value.pluginIds !== undefined) {
    if (!validIdList(value.pluginIds)) return { ok: false, error: 'invalid pluginIds' };
    draft.pluginIds = texts(value.pluginIds);
  }
  if (value.trustedPluginIds !== undefined) {
    if (!validIdList(value.trustedPluginIds)) {
      return { ok: false, error: 'invalid trustedPluginIds' };
    }
    draft.trustedPluginIds = texts(value.trustedPluginIds);
  }
  if (value.trustedToolNames !== undefined) {
    if (!validIdList(value.trustedToolNames)) {
      return { ok: false, error: 'invalid trustedToolNames' };
    }
    draft.trustedToolNames = texts(value.trustedToolNames);
  }
  if (value.skillIds !== undefined) {
    if (!validIdList(value.skillIds)) return { ok: false, error: 'invalid skillIds' };
    draft.skillIds = texts(value.skillIds);
  }
  if (value.disabledSkillNames !== undefined) {
    if (!validIdList(value.disabledSkillNames)) {
      return { ok: false, error: 'invalid disabledSkillNames' };
    }
    draft.disabledSkillNames = texts(value.disabledSkillNames);
  }
  if (value.visibleProjectIds !== undefined) {
    if (value.visibleProjectIds !== 'all' && !validIdList(value.visibleProjectIds)) {
      return { ok: false, error: 'invalid visibleProjectIds' };
    }
    draft.visibleProjectIds =
      value.visibleProjectIds === 'all' ? 'all' : texts(value.visibleProjectIds);
  }
  if (value.maxRunningDispatches !== undefined) {
    const max = value.maxRunningDispatches;
    if (
      typeof max !== 'number' ||
      !Number.isInteger(max) ||
      max < MIN_RUNNING_DISPATCHES ||
      max > MAX_RUNNING_DISPATCHES
    ) {
      return { ok: false, error: 'invalid maxRunningDispatches' };
    }
    draft.maxRunningDispatches = max;
  }
  if (value.patrolEnabled !== undefined) {
    if (typeof value.patrolEnabled !== 'boolean')
      return { ok: false, error: 'invalid patrolEnabled' };
    draft.patrolEnabled = value.patrolEnabled;
  }
  if (value.cleanupSkipConfirm !== undefined) {
    if (typeof value.cleanupSkipConfirm !== 'boolean')
      return { ok: false, error: 'invalid cleanupSkipConfirm' };
    draft.cleanupSkipConfirm = value.cleanupSkipConfirm;
  }
  if (value.addressAs !== undefined) {
    if (value.addressAs === null) draft.addressAs = null;
    else if (text(value.addressAs)) draft.addressAs = text(value.addressAs) as string;
    else return { ok: false, error: 'invalid addressAs' };
  }
  if (value.dailyBriefAt !== undefined) {
    if (value.dailyBriefAt === null) draft.dailyBriefAt = null;
    else if (typeof value.dailyBriefAt === 'string' && CLOCK_RE.test(value.dailyBriefAt)) {
      draft.dailyBriefAt = value.dailyBriefAt;
    } else return { ok: false, error: 'invalid dailyBriefAt' };
  }
  if (value.defaultProjectDir !== undefined) {
    if (value.defaultProjectDir === null) draft.defaultProjectDir = null;
    else {
      const dir = text(value.defaultProjectDir);
      if (!dir || !isDefaultProjectDir(dir))
        return { ok: false, error: 'invalid defaultProjectDir' };
      draft.defaultProjectDir = dir;
    }
  }
  if (value.replyLanguage !== undefined) {
    draft.replyLanguage = value.replyLanguage as SecretaryProfile['replyLanguage'];
  }
  if (value.style !== undefined) draft.style = value.style as SecretaryProfile['style'];
  if (value.notify !== undefined) draft.notify = value.notify as SecretaryProfile['notify'];
  if (value.todoSweepMode !== undefined) {
    draft.todoSweepMode = value.todoSweepMode as TodoSweepMode;
  }
  if (value.persona !== undefined) {
    if (typeof value.persona !== 'string' || value.persona.length > PERSONA_MAX_CHARS) {
      return { ok: false, error: 'invalid persona' };
    }
    draft.persona = value.persona.trim();
  }
  return { ok: true, draft };
}

function parseDraft(value: unknown): DispatchDraft | undefined {
  if (!isObject(value)) return undefined;
  const projectId = text(value.projectId);
  const prompt = text(value.prompt);
  if (!projectId || !prompt) return undefined;
  const draft: DispatchDraft = { projectId, prompt, worktree: value.worktree === true };
  const title = text(value.title);
  if (title) draft.title = title;
  const goal = text(value.goal);
  if (goal) draft.goal = goal;
  const model = parseDispatchModelRef(value.model);
  if (model) draft.model = model;
  const presetId = text(value.presetId);
  if (presetId) draft.presetId = presetId;
  const todoId = text(value.todoId);
  if (todoId) draft.todoId = todoId;
  const checkout = text(value.checkout);
  if (checkout) draft.checkout = checkout;
  const baseRef = text(value.baseRef);
  if (baseRef) draft.baseRef = baseRef;
  const branch = text(value.branch);
  if (branch) draft.branch = branch;
  const after = texts(value.after);
  if (after.length > 0) draft.after = after;
  const attachments = texts(value.attachments);
  if (attachments.length > 0) draft.attachments = attachments;
  return draft;
}

function parsePendingProblem(value: unknown): PendingProblem | undefined {
  return PENDING_PROBLEMS.includes(value as PendingProblem) ? (value as PendingProblem) : undefined;
}

function parsePending(value: unknown): PendingDispatch | undefined {
  if (!isObject(value)) return undefined;
  const id = text(value.id);
  const projectId = text(value.projectId);
  const secretaryConversationId = text(value.secretaryConversationId);
  const createdAt = time(value.createdAt);
  const updatedAt = time(value.updatedAt);
  const after = texts(value.after);
  const draft = parseDraft(value.draft);
  if (!id || !projectId || !secretaryConversationId || !draft) return undefined;
  if (createdAt === undefined || updatedAt === undefined) return undefined;
  // 没有依赖的「等待」永远不会自己开始，整条不认，免得挂死在看板上
  if (after.length === 0) return undefined;
  if (value.status !== 'waiting' && value.status !== 'failed') return undefined;
  const problem = parsePendingProblem(value.problem);
  const failedDependency = text(value.failedDependency);
  const retryCount = clampInt(value.retryCount, 1, 20);
  const nextRetryAt = time(value.nextRetryAt);
  const lastError = text(value.lastError);
  return {
    id,
    projectId,
    secretaryConversationId,
    createdAt,
    updatedAt,
    status: value.status,
    after,
    draft,
    ...(problem ? { problem } : {}),
    ...(failedDependency ? { failedDependency } : {}),
    ...(retryCount !== undefined ? { retryCount } : {}),
    ...(nextRetryAt !== undefined ? { nextRetryAt } : {}),
    ...(lastError ? { lastError } : {}),
  };
}

function parseProposal(value: unknown): SecretaryProposal | undefined {
  if (!isObject(value)) return undefined;
  const id = text(value.id);
  const secretaryConversationId = text(value.secretaryConversationId);
  const createdAt = time(value.createdAt);
  const updatedAt = time(value.updatedAt);
  if (!id || !secretaryConversationId || createdAt === undefined || updatedAt === undefined)
    return undefined;
  if (!PROPOSAL_STATUSES.includes(value.status as ProposalStatus)) return undefined;
  const base = {
    id,
    secretaryConversationId,
    createdAt,
    updatedAt,
    status: value.status as ProposalStatus,
  };
  const error = text(value.error);
  const report = text(value.report);
  const extra = {
    ...(error ? { error } : {}),
    ...(report ? { report } : {}),
  };
  if (value.kind === 'dispatch') {
    const draft = parseDraft(value.draft);
    if (!draft) return undefined;
    const conversationId = text(value.conversationId);
    return {
      ...base,
      kind: 'dispatch',
      draft,
      ...(conversationId ? { conversationId } : {}),
      ...extra,
    };
  }
  if (value.kind === 'profile') {
    // 草案字段在确认写入时再经 parseProfile 归一，这里只保证是对象
    if (!isObject(value.draft)) return undefined;
    return { ...base, kind: 'profile', draft: { ...value.draft }, ...extra };
  }
  if (value.kind === 'skill') {
    const parsed = parseSecretarySkillDraft(value.draft);
    if (!parsed.ok) return undefined;
    const previous =
      isObject(value.previous) &&
      typeof value.previous.description === 'string' &&
      typeof value.previous.body === 'string'
        ? { description: value.previous.description, body: value.previous.body }
        : undefined;
    return {
      ...base,
      kind: 'skill',
      draft: parsed.draft,
      ...(previous ? { previous } : {}),
      ...extra,
    };
  }
  if (value.kind === 'tool') {
    const parsed = parseSecretaryToolDraft(value.draft);
    if (!parsed.ok) return undefined;
    const previous = isObject(value.previous) ? parseSecretaryToolDraft(value.previous) : null;
    return {
      ...base,
      kind: 'tool',
      draft: parsed.draft,
      ...(previous?.ok ? { previous: previous.draft } : {}),
      ...extra,
    };
  }
  if (value.kind === 'takeover') {
    const draft = parseTakeoverDraft(value.draft);
    if (!draft) return undefined;
    return { ...base, kind: 'takeover', draft, ...extra };
  }
  if (value.kind === 'cleanup') {
    const draft = parseCleanupDraft(value.draft);
    if (!draft) return undefined;
    return { ...base, kind: 'cleanup', draft, ...extra };
  }
  if (value.kind === 'project') {
    const draft = parseProjectDraft(value.draft);
    if (!draft) return undefined;
    const projectId = text(value.projectId);
    return {
      ...base,
      kind: 'project',
      draft,
      ...(projectId ? { projectId } : {}),
      ...extra,
    };
  }
  return undefined;
}

function parseProjectDraft(value: unknown): SecretaryProjectDraft | undefined {
  if (!isObject(value)) return undefined;
  const target = text(value.path);
  if (!target) return undefined;
  if (value.action === 'open') return { action: 'open', path: target };
  if (value.action === 'create' && typeof value.gitInit === 'boolean') {
    return { action: 'create', path: target, gitInit: value.gitInit };
  }
  if (value.action === 'clone') {
    const url = text(value.url);
    if (!url) return undefined;
    return { action: 'clone', path: target, url };
  }
  return undefined;
}

/** 清理项：id 与名字是唯一必需字段，判定结果与大小都只是快照 */
function parseCleanupItem(value: unknown): CleanupItem | undefined {
  if (!isObject(value)) return undefined;
  const id = text(value.id);
  const name = text(value.name);
  if (!id || !name) return undefined;
  if (!CLEANUP_ITEM_KINDS.includes(value.kind as CleanupItemKind)) return undefined;
  const projectId = text(value.projectId);
  const repoPath = text(value.repoPath);
  const itemPath = text(value.path);
  const mergedInto = texts(value.mergedInto);
  const lastActivityAt = time(value.lastActivityAt);
  const sizeBytes = time(value.sizeBytes);
  const blocked = text(value.blocked);
  return {
    id,
    kind: value.kind as CleanupItemKind,
    name,
    ...(projectId ? { projectId } : {}),
    ...(repoPath ? { repoPath } : {}),
    ...(itemPath ? { path: itemPath } : {}),
    ...(mergedInto.length > 0 ? { mergedInto } : {}),
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    ...(blocked ? { blocked } : {}),
  };
}

export function parseCleanupDraft(value: unknown): CleanupDraft | undefined {
  if (!isObject(value) || !Array.isArray(value.items)) return undefined;
  const items: CleanupItem[] = [];
  for (const entry of value.items) {
    const item = parseCleanupItem(entry);
    if (item) items.push(item);
  }
  return items.length === value.items.length ? { items } : undefined;
}

export function parseTakeoverDraft(value: unknown): TakeoverDraft | undefined {
  if (!isObject(value)) return undefined;
  const conversationId = text(value.conversationId);
  const projectId = text(value.projectId);
  if (!conversationId || !projectId) return undefined;
  const title = text(value.title);
  const reason = text(value.reason);
  return {
    conversationId,
    projectId,
    ...(title ? { title } : {}),
    ...(reason ? { reason } : {}),
  };
}

function parseRecord(value: unknown): DispatchRecord | undefined {
  if (!isObject(value)) return undefined;
  const conversationId = text(value.conversationId);
  const projectId = text(value.projectId);
  const secretaryConversationId = text(value.secretaryConversationId);
  const createdAt = time(value.createdAt);
  const lastEventAt = time(value.lastEventAt);
  if (!conversationId || !projectId || !secretaryConversationId) return undefined;
  if (createdAt === undefined || lastEventAt === undefined) return undefined;
  if (!['running', 'idle', 'waiting', 'error'].includes(value.lastState as string))
    return undefined;
  const record: DispatchRecord = {
    conversationId,
    projectId,
    secretaryConversationId,
    createdAt,
    turn: count(value.turn) ?? 0,
    lastState: value.lastState as DispatchRecord['lastState'],
    lastEventAt,
  };
  const run = count(value.run);
  if (run) record.run = run;
  const todoId = text(value.todoId);
  if (todoId) record.todoId = todoId;
  const goal = text(value.goal);
  if (goal) record.goal = goal;
  const lastText = text(value.lastText);
  if (lastText) record.lastText = lastText;
  const goalResult = parseGoalResultView(value.goalResult);
  if (goalResult) record.goalResult = goalResult;
  const checkout = text(value.checkout);
  if (checkout) record.checkout = checkout;
  const baseRef = text(value.baseRef);
  if (baseRef) record.baseRef = baseRef;
  const branch = text(value.branch);
  if (branch) record.branch = branch;
  const model = parseDispatchModelRef(value.model);
  if (model) record.model = model;
  const stoppedAt = time(value.stoppedAt);
  if (stoppedAt !== undefined) record.stoppedAt = stoppedAt;
  if (value.dismissedFromBoard === true) record.dismissedFromBoard = true;
  const autoArchivedAt = time(value.autoArchivedAt);
  if (autoArchivedAt !== undefined) record.autoArchivedAt = autoArchivedAt;
  const autoArchiveResultAt = time(value.autoArchiveResultAt);
  if (autoArchiveResultAt !== undefined) record.autoArchiveResultAt = autoArchiveResultAt;
  if (isObject(value.secretaryArchived)) {
    const at = time(value.secretaryArchived.at);
    const via = value.secretaryArchived.via;
    if (at !== undefined && (SECRETARY_ARCHIVE_VIAS as readonly string[]).includes(via as string)) {
      record.secretaryArchived = { at, via: via as SecretaryArchiveVia };
    }
  }
  const sentAt = time(value.sentAt);
  if (sentAt !== undefined) record.sentAt = sentAt;
  const reopenedAt = time(value.reopenedAt);
  if (reopenedAt !== undefined) record.reopenedAt = reopenedAt;
  if (isObject(value.failurePending) && time(value.failurePending.at) !== undefined) {
    const detail = text(value.failurePending.detail);
    record.failurePending = {
      at: time(value.failurePending.at) as number,
      ...(detail ? { detail } : {}),
    };
  }
  const manualUndoneAt = time(value.manualUndoneAt);
  if (manualUndoneAt !== undefined) record.manualUndoneAt = manualUndoneAt;
  if (
    isObject(value.closedGoal) &&
    text(value.closedGoal.text) &&
    (REPLACEABLE_GOAL_STATUSES as readonly unknown[]).includes(value.closedGoal.status)
  ) {
    const note = text(value.closedGoal.note);
    record.closedGoal = {
      text: text(value.closedGoal.text) as string,
      status: value.closedGoal.status as ClosedGoal['status'],
      ...(note ? { note } : {}),
    };
  }
  if (
    isObject(value.patrol) &&
    PATROL_REASONS.includes(value.patrol.reason as PatrolReason) &&
    count(value.patrol.turn) !== undefined &&
    time(value.patrol.at) !== undefined
  ) {
    record.patrol = {
      reason: value.patrol.reason as PatrolReason,
      turn: count(value.patrol.turn) as number,
      at: time(value.patrol.at) as number,
    };
  }
  const stalledTurn = count(value.stalledTurn);
  if (stalledTurn) record.stalledTurn = stalledTurn;
  const stateSince = time(value.stateSince);
  if (stateSince !== undefined) record.stateSince = stateSince;
  if (value.backgroundRunning === true) record.backgroundRunning = true;
  if (value.backgroundPersistent === true) record.backgroundPersistent = true;
  if (isObject(value.leftoverTasks) && count(value.leftoverTasks.count) !== undefined) {
    record.leftoverTasks = {
      count: count(value.leftoverTasks.count) as number,
      commands: texts(value.leftoverTasks.commands),
      taskIds: texts(value.leftoverTasks.taskIds),
      at: time(value.leftoverTasks.at) ?? 0,
    };
  }
  if (isObject(value.leftoverPatrol) && text(value.leftoverPatrol.taskIds) !== undefined) {
    record.leftoverPatrol = {
      taskIds: text(value.leftoverPatrol.taskIds) as string,
      at: time(value.leftoverPatrol.at) ?? 0,
    };
  }
  if (
    isObject(value.lastResult) &&
    RESULT_KINDS.includes(value.lastResult.kind as SecretaryResultKind)
  ) {
    const turn = count(value.lastResult.turn);
    const at = time(value.lastResult.at);
    if (turn !== undefined && at !== undefined)
      record.lastResult = {
        kind: value.lastResult.kind as SecretaryResultKind,
        turn,
        at,
        ...(value.lastResult.dismissed === true ? { dismissed: true as const } : {}),
        ...(value.lastResult.manual === true ? { manual: true as const } : {}),
        ...(count(value.lastResult.run) ? { run: count(value.lastResult.run) as number } : {}),
      };
  }
  if (value.takeover !== undefined) {
    // 接管标记坏了就整条不认：不能退化成一条撤不掉的派出记录
    if (!isObject(value.takeover)) return undefined;
    const grantedAt = time(value.takeover.grantedAt);
    const via = value.takeover.via;
    if (grantedAt === undefined || (via !== 'proposal' && via !== 'user' && via !== 'scope'))
      return undefined;
    record.takeover = { grantedAt, via };
  }
  return record;
}

function parseUpdate(value: unknown): SecretaryUpdate | undefined {
  if (!isObject(value)) return undefined;
  const key = text(value.key);
  const at = time(value.at);
  if (!key || at === undefined || typeof value.text !== 'string') return undefined;
  const deliverAt = time(value.deliverAt);
  const goalResult = parseGoalResultView(value.goalResult);
  const run = count(value.run);
  const base = {
    key,
    at,
    text: value.text,
    ...(deliverAt !== undefined ? { deliverAt } : {}),
    ...(goalResult ? { goalResult } : {}),
    ...(run ? { run } : {}),
  };
  const lastText = text(value.lastText);
  const secretaryConversationId = text(value.secretaryConversationId);
  const scope = {
    ...(lastText ? { lastText } : {}),
    ...(secretaryConversationId ? { secretaryConversationId } : {}),
  };
  if (value.kind === 'ask-relay') {
    const conversationId = text(value.conversationId);
    const askId = text(value.askId);
    if (!conversationId || !askId) return undefined;
    if (!RELAY_ASK_STATUSES.includes(value.status as RelayAskStatus)) return undefined;
    return {
      ...base,
      ...scope,
      kind: 'ask-relay',
      conversationId,
      askId,
      status: value.status as RelayAskStatus,
    };
  }
  if (RESULT_KINDS.includes(value.kind as SecretaryResultKind)) {
    const conversationId = text(value.conversationId);
    if (!conversationId) return undefined;
    return { ...base, ...scope, kind: value.kind as SecretaryResultKind, conversationId };
  }
  if (value.kind === 'leftover') {
    const conversationId = text(value.conversationId);
    if (!conversationId) return undefined;
    return { ...base, ...scope, kind: 'leftover', conversationId };
  }
  if (value.kind === 'queued') {
    const conversationId = text(value.conversationId);
    if (!conversationId) return undefined;
    if (!QUEUED_UPDATE_STATUSES.includes(value.status as QueuedUpdateStatus)) return undefined;
    return {
      ...base,
      ...scope,
      kind: 'queued',
      conversationId,
      status: value.status as QueuedUpdateStatus,
    };
  }
  if (value.kind === 'proposal') {
    const proposalId = text(value.proposalId);
    if (!proposalId || !PROPOSAL_STATUSES.includes(value.status as ProposalStatus))
      return undefined;
    return {
      ...base,
      ...scope,
      kind: 'proposal',
      proposalId,
      status: value.status as ProposalStatus,
    };
  }
  if (value.kind === 'schedule') {
    const scheduleId = text(value.scheduleId);
    if (!scheduleId) return undefined;
    return { ...base, ...scope, kind: 'schedule', scheduleId };
  }
  if (value.kind === 'peer-message') {
    const fromSecretaryId = text(value.fromSecretaryId);
    const chain = text(value.chain);
    const hop = value.hop;
    if (!fromSecretaryId || !chain || typeof hop !== 'number' || !Number.isInteger(hop) || hop < 0)
      return undefined;
    const origins = Array.isArray(value.origins)
      ? value.origins.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
    return {
      ...base,
      ...scope,
      kind: 'peer-message',
      fromSecretaryId,
      fromName: typeof value.fromName === 'string' ? value.fromName : fromSecretaryId,
      chain,
      hop,
      origins: origins.length > 0 ? origins : [fromSecretaryId],
    };
  }
  if (value.kind === 'pending') {
    const pendingId = text(value.pendingId);
    if (!pendingId) return undefined;
    if (value.status !== 'waiting' && value.status !== 'failed') return undefined;
    const problem = parsePendingProblem(value.problem);
    return {
      ...base,
      ...scope,
      kind: 'pending',
      pendingId,
      status: value.status,
      ...(problem ? { problem } : {}),
    };
  }
  if (value.kind === 'trigger') {
    const triggerId = text(value.triggerId);
    const triggerName = text(value.triggerName);
    const payload = typeof value.payload === 'string' ? value.payload : '';
    if (!triggerId || !triggerName || !payload) return undefined;
    const instruction = text(value.instruction);
    const source = text(value.source);
    return {
      ...base,
      ...scope,
      kind: 'trigger',
      triggerId,
      triggerName,
      payload,
      ...(instruction ? { instruction } : {}),
      ...(source ? { source } : {}),
    };
  }
  if (value.kind === 'todo') {
    const todoId = text(value.todoId);
    if (!todoId) return undefined;
    return { ...base, ...scope, kind: 'todo', todoId };
  }
  return undefined;
}

function parseInflight(value: unknown): SecretaryDispatchFile['inflight'] {
  if (!isObject(value)) return undefined;
  const deliveryId = text(value.deliveryId);
  const secretaryConversationId = text(value.secretaryConversationId);
  if (!deliveryId || !secretaryConversationId) return undefined;
  return {
    deliveryId,
    secretaryConversationId,
    keys: texts(value.keys),
    attempt: clampInt(value.attempt, 1, 6) ?? 1,
    nextAttemptAt: time(value.nextAttemptAt) ?? 0,
    ...(value.started === true ? { started: true } : {}),
    ...(value.failed === true ? { failed: true as const } : {}),
    ...(time(value.idleGraceUntil) !== undefined
      ? { idleGraceUntil: time(value.idleGraceUntil) }
      : {}),
  };
}

const DELIVERED_HASH_RE = /^[0-9a-f]{64}$/u;

function parseDeliveredResults(value: unknown): DeliveredResult[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: DeliveredResult[] = [];
  for (const item of value) {
    if (!isObject(item)) continue;
    const key = text(item.key);
    const hash = text(item.hash);
    const at = time(item.at);
    if (!key || !hash || !DELIVERED_HASH_RE.test(hash) || at === undefined) continue;
    out.push({ key, hash, at });
  }
  return out.length > 0 ? out : undefined;
}

/** 转交提问的问题与答案上限：单条不能把 dispatch.json 撑爆 */
export const RELAY_ASK_MAX_CHARS = 4000;

function parseRelayAsk(value: unknown): SecretaryRelayAsk | undefined {
  if (!isObject(value)) return undefined;
  const conversationId = text(value.conversationId);
  const askId = text(value.askId);
  const question = text(value.question);
  const at = time(value.at);
  if (!conversationId || !askId || !question || at === undefined) return undefined;
  if (!RELAY_ASK_STATUSES.includes(value.status as RelayAskStatus)) return undefined;
  const relay: SecretaryRelayAsk = {
    conversationId,
    askId,
    question: question.slice(0, RELAY_ASK_MAX_CHARS),
    at,
    status: value.status as RelayAskStatus,
  };
  const options = texts(value.options);
  if (options.length > 0) relay.options = options.slice(0, 4);
  const defaultOption = text(value.defaultOption);
  if (defaultOption) relay.defaultOption = defaultOption.slice(0, RELAY_ASK_MAX_CHARS);
  const expiresAt = time(value.expiresAt);
  if (expiresAt !== undefined) relay.expiresAt = expiresAt;
  const answer = text(value.answer);
  if (answer) relay.answer = answer.slice(0, RELAY_ASK_MAX_CHARS);
  const answeredAt = time(value.answeredAt);
  if (answeredAt !== undefined) relay.answeredAt = answeredAt;
  return relay;
}

function parseActivity(value: unknown): SecretaryActivity | undefined {
  if (!isObject(value)) return undefined;
  const at = time(value.at);
  const conversationId = text(value.conversationId);
  const entryText = typeof value.text === 'string' ? value.text : '';
  if (at === undefined || !conversationId) return undefined;
  const extra = activityExtras(value);
  if (value.kind === 'seen') {
    return { at, conversationId, kind: 'seen', text: entryText, ...extra };
  }
  if (!RESULT_KINDS.includes(value.kind as SecretaryResultKind)) return undefined;
  return {
    at,
    conversationId,
    kind: value.kind as SecretaryResultKind,
    text: entryText,
    ...extra,
  };
}

export function parseDispatchFile(value: unknown): SecretaryDispatchFile {
  const file: SecretaryDispatchFile = {
    version: 1,
    dispatched: {},
    named: [],
    proposals: {},
    outbox: [],
  };
  if (!isObject(value)) return file;
  if (isObject(value.dispatched)) {
    for (const item of Object.values(value.dispatched)) {
      const record = parseRecord(item);
      if (record) file.dispatched[record.conversationId] = record;
    }
  }
  file.named = texts(value.named);
  const untracked = texts(value.untracked);
  if (untracked.length > 0) file.untracked = untracked;
  if (isObject(value.proposals)) {
    for (const item of Object.values(value.proposals)) {
      const proposal = parseProposal(item);
      if (proposal) file.proposals[proposal.id] = proposal;
    }
  }
  if (isObject(value.pending)) {
    const pending: Record<string, PendingDispatch> = {};
    for (const item of Object.values(value.pending)) {
      const entry = parsePending(item);
      if (entry) pending[entry.id] = entry;
    }
    if (Object.keys(pending).length > 0) file.pending = pending;
  }
  if (isObject(value.relays)) {
    const relays: Record<string, SecretaryRelayAsk> = {};
    for (const item of Object.values(value.relays)) {
      const entry = parseRelayAsk(item);
      if (entry) relays[`${entry.conversationId}|${entry.askId}`] = entry;
    }
    if (Object.keys(relays).length > 0) file.relays = relays;
  }
  if (Array.isArray(value.outbox)) {
    for (const item of value.outbox) {
      const update = parseUpdate(item);
      if (update) file.outbox.push(update);
    }
  }
  const inflight = parseInflight(value.inflight);
  if (inflight) file.inflight = inflight;
  const deliveredResults = parseDeliveredResults(value.deliveredResults);
  if (deliveredResults) file.deliveredResults = deliveredResults;
  if (Array.isArray(value.activity)) {
    const activity: SecretaryActivity[] = [];
    for (const item of value.activity) {
      const entry = parseActivity(item);
      if (entry) activity.push(entry);
    }
    if (activity.length > 0) file.activity = activity.slice(-ACTIVITY_LIMIT);
  }
  return file;
}

const TODO_TRIAGE_ALL_OUTCOMES = new Set<TodoTriageEntry['outcome']>([
  'dispatch',
  'defer',
  'obsolete',
  'ask_user',
  'answered',
  'undo',
  'edit',
]);

export function parseTodoEvent(value: unknown): TodoEvent | undefined {
  if (!isObject(value)) return undefined;
  const kind = value.kind;
  if (kind === 'pr_merged' || kind === 'ci_passed') {
    const repo = text(value.repo);
    const pr = count(value.pr);
    if (!repo || !REPO_SLUG_RE.test(repo) || !pr || pr <= 0) return undefined;
    return { kind, repo, pr };
  }
  if (kind === 'release') {
    const repo = text(value.repo);
    if (!repo || !REPO_SLUG_RE.test(repo)) return undefined;
    const tag = text(value.tag);
    return { kind: 'release', repo, ...(tag ? { tag: tag.slice(0, 120) } : {}) };
  }
  if (kind === 'session_end') {
    const conversationId = text(value.conversationId);
    if (!conversationId) return undefined;
    return { kind: 'session_end', conversationId };
  }
  return undefined;
}

export function parseTodoWait(value: unknown, fallbackSince = 0): TodoWait | undefined {
  if (!isObject(value)) return undefined;
  const waitText = text(value.text);
  const event = value.event !== undefined ? parseTodoEvent(value.event) : undefined;
  if (!waitText && !event) return undefined;
  const since = time(value.since) ?? fallbackSince;
  return {
    text: (waitText ?? '').slice(0, TODO_WAIT_TEXT_MAX),
    ...(event ? { event } : {}),
    since,
  };
}

export function parseTodoUserWait(value: unknown, fallbackAskedAt = 0): TodoUserWait | undefined {
  if (!isObject(value)) return undefined;
  const question = text(value.question);
  if (!question) return undefined;
  const options = Array.isArray(value.options)
    ? value.options
        .map((opt) => text(opt)?.slice(0, TODO_OPTION_MAX))
        .filter((opt): opt is string => Boolean(opt))
        .slice(0, TODO_OPTIONS_MAX)
    : undefined;
  const askedAt = time(value.askedAt) ?? fallbackAskedAt;
  return {
    question: question.slice(0, TODO_QUESTION_MAX),
    ...(options && options.length > 0 ? { options } : {}),
    askedAt,
    ...(value.forced === 'defer-limit' ? { forced: 'defer-limit' as const } : {}),
  };
}

function parseTodoProblem(value: unknown): TodoProblemCode | undefined {
  return value === 'failed' || value === 'stopped' || value === 'deleted' ? value : undefined;
}

function parseTodoTriageEntry(value: unknown): TodoTriageEntry | undefined {
  if (!isObject(value)) return undefined;
  const at = time(value.at);
  const by =
    value.by === 'secretary' || value.by === 'user' || value.by === 'system' ? value.by : undefined;
  const outcome =
    typeof value.outcome === 'string' &&
    TODO_TRIAGE_ALL_OUTCOMES.has(value.outcome as TodoTriageEntry['outcome'])
      ? (value.outcome as TodoTriageEntry['outcome'])
      : undefined;
  const note = text(value.note);
  if (at === undefined || !by || !outcome || !note) return undefined;
  const sweepBatchId = text(value.sweepBatchId);
  const conversationId = text(value.conversationId);
  let prev: TodoTriageEntry['prev'];
  if (isObject(value.prev)) {
    const p: NonNullable<TodoTriageEntry['prev']> = {};
    let hasKey = false;
    if ('dueAt' in value.prev) {
      const dueAt = time(value.prev.dueAt);
      p.dueAt = dueAt;
      hasKey = true;
    }
    if ('waitFor' in value.prev) {
      p.waitFor = parseTodoWait(value.prev.waitFor, at);
      hasKey = true;
    }
    if ('waitingOn' in value.prev) {
      p.waitingOn = parseTodoUserWait(value.prev.waitingOn, at);
      hasKey = true;
    }
    if ('doneAt' in value.prev) {
      p.doneAt = time(value.prev.doneAt);
      hasKey = true;
    }
    if ('closedAs' in value.prev) {
      p.closedAs = value.prev.closedAs === 'obsolete' ? 'obsolete' : undefined;
      hasKey = true;
    }
    if ('problem' in value.prev) {
      p.problem = parseTodoProblem(value.prev.problem);
      hasKey = true;
    }
    if (hasKey) prev = p;
  }
  return {
    at,
    by,
    outcome,
    note: note.slice(0, TODO_NOTE_MAX),
    ...(sweepBatchId ? { sweepBatchId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(prev ? { prev } : {}),
  };
}

export function parseTodos(value: unknown): SecretaryTodo[] {
  if (!Array.isArray(value)) return [];
  const todos: SecretaryTodo[] = [];
  for (const item of value) {
    if (!isObject(item)) continue;
    const id = text(item.id);
    const todoText = text(item.text);
    const createdAt = time(item.createdAt);
    const updatedAt = time(item.updatedAt);
    if (!id || !todoText || createdAt === undefined || updatedAt === undefined) continue;
    const todo: SecretaryTodo = { id, text: todoText, createdAt, updatedAt };
    const detail = text(item.detail);
    if (detail) todo.detail = detail;
    const dueAt = time(item.dueAt);
    if (dueAt !== undefined) todo.dueAt = dueAt;
    const projectId = text(item.projectId);
    if (projectId) todo.projectId = projectId;
    const conversationId = text(item.conversationId);
    if (conversationId) todo.conversationId = conversationId;
    const doneAt = time(item.doneAt);
    if (doneAt !== undefined) todo.doneAt = doneAt;
    const problem = parseTodoProblem(item.problem);
    if (problem) todo.problem = problem;
    if (isObject(item.from)) {
      const secretaryId = text(item.from.secretaryId);
      if (secretaryId) {
        todo.from = {
          secretaryId,
          name: typeof item.from.name === 'string' ? item.from.name : secretaryId,
        };
      }
    }
    if (
      item.reportedAs === 'done' ||
      item.reportedAs === 'failed' ||
      item.reportedAs === 'stopped' ||
      item.reportedAs === 'deleted'
    ) {
      todo.reportedAs = item.reportedAs;
    }
    const waitFor = parseTodoWait(item.waitFor, updatedAt);
    if (waitFor) todo.waitFor = waitFor;
    const waitingOn = parseTodoUserWait(item.waitingOn, updatedAt);
    if (waitingOn) todo.waitingOn = waitingOn;
    const firedAt = time(item.firedAt);
    if (firedAt !== undefined) todo.firedAt = firedAt;
    const firedText = text(item.firedText);
    if (firedText) todo.firedText = firedText.slice(0, 300);
    if (item.closedAs === 'obsolete') todo.closedAs = 'obsolete';
    if (Array.isArray(item.triage)) {
      const entries: TodoTriageEntry[] = [];
      for (const raw of item.triage) {
        const parsed = parseTodoTriageEntry(raw);
        if (parsed) entries.push(parsed);
      }
      if (entries.length > 0) todo.triage = entries.slice(-TODO_TRIAGE_HISTORY_LIMIT);
    }
    todos.push(todo);
  }
  return todos;
}

function isIsoTime(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function isCron(value: unknown): value is string {
  return typeof value === 'string' && value.trim().split(/\s+/u).length === 5;
}

export function parseSchedules(value: unknown): SecretarySchedule[] {
  if (!Array.isArray(value)) return [];
  const schedules: SecretarySchedule[] = [];
  for (const item of value) {
    if (!isObject(item)) continue;
    const id = text(item.id);
    const name = text(item.name);
    const prompt = text(item.prompt);
    const createdAt = time(item.createdAt);
    if (!id || !name || !prompt || createdAt === undefined) continue;
    if (schedules.some((schedule) => schedule.id === id)) continue;
    const at = isIsoTime(item.at) ? item.at : undefined;
    const cron = isCron(item.cron) ? item.cron.trim() : undefined;
    if (Boolean(at) === Boolean(cron)) continue;
    const schedule: SecretarySchedule = at
      ? { id, name, prompt, createdAt, at }
      : { id, name, prompt, createdAt, cron: cron as string };
    const lastFiredAt = time(item.lastFiredAt);
    if (lastFiredAt !== undefined) schedule.lastFiredAt = lastFiredAt;
    if (item.enabled === false) schedule.enabled = false;
    const secretaryConversationId = text(item.secretaryConversationId);
    if (secretaryConversationId) schedule.secretaryConversationId = secretaryConversationId;
    if (item.system === 'daily-brief') schedule.system = 'daily-brief';
    else if (item.system === 'todo-sweep') schedule.system = 'todo-sweep';
    else if (isObject(item.system) && text(item.system.todoId))
      schedule.system = { todoId: text(item.system.todoId)! };
    schedules.push(schedule);
  }
  return schedules;
}
