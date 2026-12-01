import {
  activityKeepsLive,
  type PairSessionActivity,
  pairSessionActivity,
} from '@shared/pair/sessionActivity';
import type {
  NativeWidgetSecretaryItem,
  NativeWidgetSessionItem,
  NativeWidgetSnapshot,
} from './nativeBridge';

/** 小组件展示的前 N 个秘书上限（按侧栏顺序） */
export const MAX_WIDGET_SECRETARIES = 4;
const DEFAULT_SECRETARY_AVATAR_COLOR = '#7c5cff';
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/iu;

export interface WidgetSecretaryAvatarSpec {
  secretaryId: string;
  fileName: string;
  localImageUrl: string;
}

/**
 * 本轮需要推给原生的头像：跳过已同步和正在拉取的。
 * 原生每次写快照都会清掉快照不再引用的头像，所以不在 specs 里的已同步记录要忘掉，再被引用时才会重推。
 */
export function takeWidgetAvatarsToPush(
  specs: readonly WidgetSecretaryAvatarSpec[],
  synced: Set<string>,
  inFlight: ReadonlySet<string>
): WidgetSecretaryAvatarSpec[] {
  const wanted = new Set(specs.map((spec) => spec.fileName));
  for (const fileName of synced) {
    if (!wanted.has(fileName)) synced.delete(fileName);
  }
  return specs.filter((spec) => !synced.has(spec.fileName) && !inFlight.has(spec.fileName));
}

export interface WidgetCatalogEntry {
  id: string;
  title?: string;
  projectId?: string;
  projectName?: string;
  status: string;
  unread?: boolean;
  archived?: boolean;
  parentId?: string;
  parked?: 'reminder' | 'upstream';
  queueFailed?: string;
  backgroundRunning?: boolean;
  pendingApprovalCount?: number;
  pendingAskCount?: number;
  updatedAt?: number;
}

/** 前端推送到 iOS 小组件 / 灵动岛的状态快照聚合器（纯函数，便于单测） */
export interface PhoneWidgetInput {
  deviceLabel: string;
  connectionState: string;
  transport: string;
  rttMs: number | null;
  catalog: WidgetCatalogEntry[];
  activeId: string | null;
  activeDetail?: string | null;
  secretaries?: NativeWidgetSecretaryItem[];
  now?: number;
}

function pendingOf(entry: WidgetCatalogEntry): number {
  return (entry.pendingApprovalCount ?? 0) + (entry.pendingAskCount ?? 0);
}

/** 原生侧的会话状态词：waiting / running / background / reminder / failed / queued / idle（未知词按已完成画） */
function nativeStatus(activity: PairSessionActivity): string {
  return activity === 'unread' ? 'idle' : activity;
}

const RANK: Record<PairSessionActivity, number> = {
  waiting: 5,
  running: 4,
  background: 3,
  reminder: 2,
  unread: 1,
  failed: 1,
  queued: 0,
  idle: 0,
};

export function buildWidgetSnapshotFromCatalog(input: PhoneWidgetInput): NativeWidgetSnapshot {
  const now = input.now ?? Date.now();
  const visible = input.catalog
    .filter((c) => !c.archived && !c.parentId)
    .map((entry) => ({ entry, activity: pairSessionActivity(entry) }));

  // runningCount 含等后台任务：旧 App 按它决定灵动岛是否收起，等后台时不能被当成已完成
  let runningCount = 0;
  let ownRunning = 0;
  let pendingCount = 0;
  let unreadCount = 0;
  let reminderCount = 0;
  for (const { entry, activity } of visible) {
    // 待确认的会话自身也在跑（卡在审批上），与原口径一样计入运行数
    if (entry.status === 'running' || activity === 'background') runningCount += 1;
    if (entry.status === 'running') ownRunning += 1;
    if (activity === 'reminder') reminderCount += 1;
    pendingCount += pendingOf(entry);
    if (entry.unread) unreadCount += 1;
  }

  const sorted = [...visible].sort((a, b) => {
    const diff = RANK[b.activity] - RANK[a.activity];
    if (diff !== 0) return diff;
    return (b.entry.updatedAt ?? 0) - (a.entry.updatedAt ?? 0);
  });

  const focusRow =
    sorted.find((c) => activityKeepsLive(c.activity)) ??
    visible.find((c) => c.entry.id === input.activeId) ??
    sorted[0];
  const focus = focusRow?.entry ?? null;

  const sessions: NativeWidgetSessionItem[] = sorted.slice(0, 6).map(({ entry: c, activity }) => ({
    id: c.id,
    title: c.title || '未命名会话',
    projectName: c.projectName || input.deviceLabel,
    status: nativeStatus(activity),
    pendingCount: pendingOf(c),
    unread: Boolean(c.unread),
    updatedAt: c.updatedAt ?? now,
  }));

  const activeStatus =
    pendingCount > 0
      ? 'pending'
      : ownRunning > 0
        ? 'running'
        : runningCount > 0
          ? 'background'
          : input.connectionState !== 'online'
            ? 'offline'
            : reminderCount > 0
              ? 'reminder'
              : 'idle';

  const activeDetail =
    input.activeDetail ??
    (pendingCount > 0
      ? `有 ${pendingCount} 项待确认`
      : activeStatus === 'running'
        ? runningCount > 1
          ? `${runningCount} 个会话运行中`
          : 'Agent 执行中'
        : activeStatus === 'background'
          ? '等待后台任务'
          : activeStatus === 'offline'
            ? '等待重连桌面端'
            : activeStatus === 'reminder'
              ? '等待提醒'
              : '已连接，暂无运行中任务');

  return {
    deviceLabel: input.deviceLabel || 'EnsoCode',
    connectionState: input.connectionState,
    transport: input.transport,
    rttMs:
      typeof input.rttMs === 'number' && Number.isFinite(input.rttMs)
        ? Math.round(input.rttMs)
        : null,
    runningCount,
    pendingCount,
    unreadCount,
    activeTitle: focus?.title ?? null,
    activeProject: focus?.projectName ?? null,
    activeSessionId: focus?.id ?? null,
    activeStatus,
    activeDetail,
    startedAt: runningCount > 0 ? (focus?.updatedAt ?? now) : null,
    sessions,
    ...(input.secretaries !== undefined ? { secretaries: input.secretaries } : {}),
    updatedAt: now,
  };
}

interface DeskConversationRow {
  id?: unknown;
  title?: unknown;
  projectName?: unknown;
  projectId?: unknown;
  cwd?: unknown;
  status?: unknown;
  unread?: unknown;
  archived?: unknown;
  parentId?: unknown;
  btwParentId?: unknown;
  pendingApprovalCount?: unknown;
  pendingAskCount?: unknown;
  secretaryOrigin?: unknown;
  updatedAt?: unknown;
  createdAt?: unknown;
}

interface LiveSessionRuntime {
  status: string;
  approvals: Set<string>;
  asks: Set<string>;
  /** 运行中的后台命令 / 子代理：回合结束后它们还在跑，会话算等后台任务 */
  tasks: Set<string>;
  subagents: Set<string>;
  detail?: string;
  startedAt?: number;
  updatedAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 列表里 status === 'running' 的条目 id（idKey：任务是 taskId，子代理是 id） */
function runningIds(list: unknown, idKey: 'taskId' | 'id'): Set<string> {
  const out = new Set<string>();
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    if (isRecord(item) && item.status === 'running' && typeof item[idKey] === 'string')
      out.add(item[idKey]);
  }
  return out;
}

/** 把一个 id 按是否仍在跑写进集合，返回集合是否变了 */
function toggle(set: Set<string>, id: unknown, running: boolean): boolean {
  if (typeof id !== 'string' || !id) return false;
  if (running === set.has(id)) return false;
  if (running) set.add(id);
  else set.delete(id);
  return true;
}

function basenameOfPath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] ?? '';
}

function extractConversationRows(parsed: unknown): DeskConversationRow[] {
  if (Array.isArray(parsed)) {
    return parsed.filter(isRecord);
  }
  if (!isRecord(parsed)) return [];
  // 真实 conversations:read 结构：{ seq, value: { state: { conversations: Record<id, Row> } } }
  const value = isRecord(parsed.value) ? parsed.value : parsed;
  const state = isRecord(value.state) ? value.state : value;
  const convs = state.conversations ?? parsed.conversations ?? parsed.items;
  if (Array.isArray(convs)) {
    return convs.filter(isRecord);
  }
  if (isRecord(convs)) {
    const out: DeskConversationRow[] = [];
    for (const [id, row] of Object.entries(convs)) {
      if (!isRecord(row)) continue;
      out.push(typeof row.id === 'string' ? row : { ...row, id });
    }
    return out;
  }
  return [];
}

function activeIdOf(parsed: unknown): string | null {
  if (!isRecord(parsed)) return null;
  const value = isRecord(parsed.value) ? parsed.value : parsed;
  const state = isRecord(value.state) ? value.state : value;
  const id = state.activeConversationId;
  return typeof id === 'string' && id ? id : null;
}

interface DeskSecretarySummary {
  id: string;
  projectId: string | null;
  name: string | null;
  avatarColor: string | null;
  imageVersion: number;
  imageHash: string | null;
  order: number;
}

interface DeskSecretaryStateSnapshot {
  enabled: boolean;
  projectId: string | null;
  name: string | null;
  avatarColor: string | null;
  imageVersion: number;
  imageHash: string | null;
  hasProfile: boolean;
  needsYou: number;
  running: number;
  dispatchedIds: Set<string>;
  takeoverIds: Set<string>;
}

function unwrapCachedValue(raw: unknown): unknown {
  if (!isRecord(raw) || !isRecord(raw.__ensoCached)) return raw;
  // same / 增量回包只有 hash 与差异，完整值在 shim 的读缓存里，不是这份状态本身
  return 'v' in raw.__ensoCached ? raw.__ensoCached.v : undefined;
}

function normalizeAvatarColor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function parseAvatarMeta(raw: unknown): {
  color: string | null;
  imageVersion: number;
  imageHash: string | null;
} {
  if (!isRecord(raw)) return { color: null, imageVersion: 0, imageHash: null };
  const color = normalizeAvatarColor(raw.color);
  const version =
    typeof raw.imageVersion === 'number' &&
    Number.isFinite(raw.imageVersion) &&
    raw.imageVersion > 0
      ? Math.floor(raw.imageVersion)
      : 0;
  const hash =
    typeof raw.imageHash === 'string' && raw.imageHash.trim() ? raw.imageHash.trim() : null;
  return { color, imageVersion: version, imageHash: hash };
}

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
}

/** 生成 App Group `widget-avatars/` 下的安全单段文件名，带版本与哈希确保换图自动刷新 */
export function widgetSecretaryAvatarFileName(
  secretaryId: string,
  imageVersion: number,
  imageHash?: string | null
): string {
  const safeId = sanitizeFileSegment(secretaryId) || 'default';
  const safeHash = imageHash ? sanitizeFileSegment(imageHash).slice(0, 16) : '';
  return safeHash
    ? `sec-${safeId}-v${imageVersion}-${safeHash}.img`
    : `sec-${safeId}-v${imageVersion}.img`;
}

/** 构造与 `@shared/localImage` `secretaryAvatarUrl` 同口径的原始 `local-image://` 地址 */
function secretaryAvatarLocalUrl(
  secretaryId: string,
  imageVersion: number,
  imageHash?: string | null
): string {
  const hashPart = imageHash ? `&h=${encodeURIComponent(imageHash)}` : '';
  return `local-image://secretary-avatar/avatar.png?v=${imageVersion}${hashPart}&s=${encodeURIComponent(secretaryId)}`;
}

function parseSecretarySummaryList(raw: unknown): DeskSecretarySummary[] | null {
  const unwrapped = unwrapCachedValue(raw);
  if (!Array.isArray(unwrapped)) return null;
  const seen = new Set<string>();
  const out: DeskSecretarySummary[] = [];
  for (let i = 0; i < unwrapped.length; i += 1) {
    const item = unwrapped[i];
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()) continue;
    const id = item.id.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const avatar = parseAvatarMeta(item.avatar);
    out.push({
      id,
      projectId: typeof item.projectId === 'string' && item.projectId ? item.projectId : null,
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : null,
      avatarColor: avatar.color,
      imageVersion: avatar.imageVersion,
      imageHash: avatar.imageHash,
      order: typeof item.order === 'number' && Number.isFinite(item.order) ? item.order : i,
    });
  }
  out.sort((a, b) => a.order - b.order);
  return out;
}

function parseSecretaryState(
  raw: unknown,
  fallbackId?: string
): { id: string; state: DeskSecretaryStateSnapshot } | null {
  const unwrapped = unwrapCachedValue(raw);
  if (!isRecord(unwrapped)) return null;
  if ('__ensoReread' in unwrapped) return null;
  const id =
    typeof unwrapped.secretaryId === 'string' && unwrapped.secretaryId.trim()
      ? unwrapped.secretaryId.trim()
      : fallbackId?.trim() || '';
  if (!id) return null;
  const profile = isRecord(unwrapped.profile) ? unwrapped.profile : null;
  const avatar = parseAvatarMeta(profile?.avatar);
  const board = isRecord(unwrapped.board) ? unwrapped.board : null;
  const needsYou = Array.isArray(board?.needsYou) ? board.needsYou.length : 0;
  let running = 0;
  if (Array.isArray(board?.running)) {
    for (const card of board.running) {
      if (isRecord(card) && card.kind === 'session' && card.state === 'queued') continue;
      running += 1;
    }
  }
  const dispatchedIds = new Set<string>();
  const takeoverIds = new Set<string>();
  if (board) {
    for (const list of [board.running, board.needsYou, board.done]) {
      if (!Array.isArray(list)) continue;
      for (const card of list) {
        if (!isRecord(card) || card.kind !== 'session') continue;
        if (typeof card.conversationId !== 'string' || !card.conversationId) continue;
        if (card.takeover === true) takeoverIds.add(card.conversationId);
        else dispatchedIds.add(card.conversationId);
      }
    }
  }
  if (Array.isArray(unwrapped.takeovers)) {
    for (const entry of unwrapped.takeovers) {
      if (isRecord(entry) && typeof entry.conversationId === 'string' && entry.conversationId) {
        takeoverIds.add(entry.conversationId);
      }
    }
  }
  return {
    id,
    state: {
      enabled: unwrapped.enabled !== false,
      projectId:
        typeof unwrapped.projectId === 'string' && unwrapped.projectId ? unwrapped.projectId : null,
      name: typeof profile?.name === 'string' && profile.name.trim() ? profile.name.trim() : null,
      avatarColor: avatar.color,
      imageVersion: avatar.imageVersion,
      imageHash: avatar.imageHash,
      hasProfile: profile !== null,
      needsYou,
      running,
      dispatchedIds,
      takeoverIds,
    },
  };
}

function sameSecretaryList(
  a: readonly DeskSecretarySummary[],
  b: readonly DeskSecretarySummary[]
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      !x ||
      !y ||
      x.id !== y.id ||
      x.projectId !== y.projectId ||
      x.name !== y.name ||
      x.avatarColor !== y.avatarColor ||
      x.imageVersion !== y.imageVersion ||
      x.imageHash !== y.imageHash ||
      x.order !== y.order
    ) {
      return false;
    }
  }
  return true;
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function sameSecretaryState(
  a: DeskSecretaryStateSnapshot | undefined,
  b: DeskSecretaryStateSnapshot
): boolean {
  if (!a) return false;
  return (
    a.enabled === b.enabled &&
    a.projectId === b.projectId &&
    a.name === b.name &&
    a.avatarColor === b.avatarColor &&
    a.imageVersion === b.imageVersion &&
    a.imageHash === b.imageHash &&
    a.hasProfile === b.hasProfile &&
    a.needsYou === b.needsYou &&
    a.running === b.running &&
    sameStringSet(a.dispatchedIds, b.dispatchedIds) &&
    sameStringSet(a.takeoverIds, b.takeoverIds)
  );
}

/**
 * 完整版（Desk 模式）小组件与灵动岛状态追踪器：
 * - 从 `conversations:read` / `settings:read` / `source-authority:read` / `conversations:patch` 维护会话与项目元数据
 * - 从 `secretary:list` / `secretary:list-changed` / `secretary:get-state` / `secretary:state-changed` 维护前 4 个秘书信息与头像版本
 * - 从 `agent:event`（snapshot / status / approval-* / ask-* / turn-*）实时跟踪运行中与待确认状态
 */
export class DeskWidgetTracker {
  private projects = new Map<string, string>();
  private conversations = new Map<string, DeskConversationRow>();
  private live = new Map<string, LiveSessionRuntime>();
  private secretaryEnabled: boolean | null = null;
  private secretaryListKnown = false;
  private secretaries: DeskSecretarySummary[] = [];
  private secretaryStates = new Map<string, DeskSecretaryStateSnapshot>();
  /** conversations:read 里桌面当前选中的会话 */
  activeConversationId: string | null = null;

  ingestSettingsJson(json: string | undefined): boolean {
    if (!json) return false;
    try {
      const parsed: unknown = JSON.parse(json);
      if (!isRecord(parsed)) return false;
      const ensoSettings = isRecord(parsed['enso-settings']) ? parsed['enso-settings'] : parsed;
      const state = isRecord(ensoSettings.state) ? ensoSettings.state : ensoSettings;
      let changed = false;
      if (
        typeof state.secretaryEnabled === 'boolean' &&
        this.secretaryEnabled !== state.secretaryEnabled
      ) {
        this.secretaryEnabled = state.secretaryEnabled;
        changed = true;
      }
      const projects = state.projects;
      if (!Array.isArray(projects)) return changed;
      for (const proj of projects) {
        if (!isRecord(proj) || typeof proj.id !== 'string') continue;
        const name =
          (typeof proj.name === 'string' && proj.name.trim()) ||
          (typeof proj.path === 'string' ? basenameOfPath(proj.path) : '');
        if (name && this.projects.get(proj.id) !== name) {
          this.projects.set(proj.id, name);
          changed = true;
        }
      }
      return changed;
    } catch {
      return false;
    }
  }

  ingestSecretaryListJson(json: string | undefined): boolean {
    if (!json) return false;
    try {
      const list = parseSecretarySummaryList(JSON.parse(json));
      if (!list) return false;
      const changed = !this.secretaryListKnown || !sameSecretaryList(this.secretaries, list);
      this.secretaryListKnown = true;
      this.secretaries = list;
      const keep = new Set(list.map((entry) => entry.id));
      for (const id of [...this.secretaryStates.keys()]) {
        if (!keep.has(id)) this.secretaryStates.delete(id);
      }
      return changed;
    } catch {
      return false;
    }
  }

  applySecretaryListChangedPayload(payloadJson: string): boolean {
    try {
      const args: unknown = JSON.parse(payloadJson);
      const raw = Array.isArray(args) ? args[0] : args;
      const list = parseSecretarySummaryList(raw);
      if (!list) return false;
      const changed = !this.secretaryListKnown || !sameSecretaryList(this.secretaries, list);
      this.secretaryListKnown = true;
      this.secretaries = list;
      const keep = new Set(list.map((entry) => entry.id));
      for (const id of [...this.secretaryStates.keys()]) {
        if (!keep.has(id)) this.secretaryStates.delete(id);
      }
      return changed;
    } catch {
      return false;
    }
  }

  ingestSecretaryStateJson(json: string | undefined, fallbackId?: string): boolean {
    if (!json) return false;
    try {
      const parsed = parseSecretaryState(JSON.parse(json), fallbackId);
      if (!parsed) return false;
      const prev = this.secretaryStates.get(parsed.id);
      if (sameSecretaryState(prev, parsed.state)) return false;
      this.secretaryStates.set(parsed.id, parsed.state);
      return true;
    } catch {
      return false;
    }
  }

  applySecretaryStateChangedPayload(payloadJson: string): boolean {
    try {
      const args: unknown = JSON.parse(payloadJson);
      const raw = Array.isArray(args) ? args[0] : args;
      const parsed = parseSecretaryState(raw);
      if (!parsed) return false;
      const prev = this.secretaryStates.get(parsed.id);
      if (sameSecretaryState(prev, parsed.state)) return false;
      this.secretaryStates.set(parsed.id, parsed.state);
      return true;
    } catch {
      return false;
    }
  }

  ingestSourceAuthorityJson(json: string | undefined): boolean {
    if (!json) return false;
    try {
      const parsed: unknown = JSON.parse(json);
      if (!isRecord(parsed) || !Array.isArray(parsed.projects)) return false;
      let changed = false;
      for (const proj of parsed.projects) {
        if (!isRecord(proj) || typeof proj.projectId !== 'string') continue;
        if (this.projects.has(proj.projectId)) continue;
        const name =
          typeof proj.canonicalPath === 'string' ? basenameOfPath(proj.canonicalPath) : '';
        if (name) {
          this.projects.set(proj.projectId, name);
          changed = true;
        }
      }
      return changed;
    } catch {
      return false;
    }
  }

  ingestConversationsJson(json: string | undefined): boolean {
    if (!json) return false;
    try {
      const parsed: unknown = JSON.parse(json);
      const rows = extractConversationRows(parsed);
      this.conversations.clear();
      for (const row of rows) {
        if (typeof row.id !== 'string' || !row.id) continue;
        this.conversations.set(row.id, row);
      }
      this.activeConversationId = activeIdOf(parsed);
      return rows.length > 0;
    } catch {
      return false;
    }
  }

  applyConversationsPatchPayload(payloadJson: string): boolean {
    try {
      const args: unknown = JSON.parse(payloadJson);
      const patch = Array.isArray(args) ? args[0] : args;
      if (!isRecord(patch)) return false;
      let changed = false;
      if (isRecord(patch.upserts)) {
        for (const [id, rowPatch] of Object.entries(patch.upserts)) {
          if (!isRecord(rowPatch)) continue;
          const prev: DeskConversationRow = { ...(this.conversations.get(id) ?? { id }) };
          if (isRecord(rowPatch.set)) {
            Object.assign(prev, rowPatch.set);
          }
          if (Array.isArray(rowPatch.unset)) {
            for (const key of rowPatch.unset) {
              if (typeof key === 'string') delete (prev as Record<string, unknown>)[key];
            }
          }
          prev.id = id;
          this.conversations.set(id, prev);
          changed = true;
        }
      }
      if (Array.isArray(patch.removes)) {
        for (const id of patch.removes) {
          if (typeof id === 'string') {
            if (this.conversations.delete(id)) changed = true;
            if (this.live.delete(id)) changed = true;
          }
        }
      }
      return changed;
    } catch {
      return false;
    }
  }

  applyAgentEventPayload(payloadJson: string, now = Date.now()): boolean {
    try {
      const args: unknown = JSON.parse(payloadJson);
      const event = Array.isArray(args) ? args[0] : args;
      if (!isRecord(event) || typeof event.type !== 'string') return false;
      return this.applyAgentEvent(event, now);
    } catch {
      return false;
    }
  }

  private applyAgentEvent(event: Record<string, unknown>, now: number): boolean {
    const type = event.type;
    if (type === 'worker-crashed' || type === 'worker-restarted') {
      const hadAny = this.live.size > 0;
      this.live.clear();
      return hadAny;
    }

    if (type === 'snapshot' && Array.isArray(event.sessions)) {
      const isFull = event.partial !== true && typeof event.sessionId !== 'string';
      const next = isFull ? new Map<string, LiveSessionRuntime>() : new Map(this.live);
      for (const snap of event.sessions) {
        if (!isRecord(snap) || !isRecord(snap.identity)) continue;
        const sid = snap.identity.sessionId;
        if (typeof sid !== 'string' || !sid) continue;
        if (typeof snap.identity.parentSessionId === 'string' && snap.identity.parentSessionId) {
          continue;
        }
        const status = typeof snap.status === 'string' ? snap.status : 'idle';
        const approvals = new Set<string>();
        let detail: string | undefined;
        if (Array.isArray(snap.pendingApprovals)) {
          for (const req of snap.pendingApprovals) {
            if (!isRecord(req) || typeof req.requestId !== 'string') continue;
            approvals.add(req.requestId);
            const tool =
              typeof req.tool === 'string' && req.tool
                ? req.tool
                : typeof req.toolName === 'string'
                  ? req.toolName
                  : '';
            if (!detail && tool) {
              detail = `等待审批 ${tool}`;
            }
          }
        }
        const asks = new Set<string>();
        if (Array.isArray(snap.pendingAsks)) {
          for (const ask of snap.pendingAsks) {
            if (!isRecord(ask) || typeof ask.requestId !== 'string') continue;
            if (ask.answered) continue;
            asks.add(ask.requestId);
            if (!detail && typeof ask.question === 'string' && ask.question.trim()) {
              detail = ask.question.trim();
            }
          }
        }
        const prev = this.live.get(sid);
        next.set(sid, {
          status,
          approvals,
          asks,
          tasks: runningIds(snap.backgroundTasks, 'taskId'),
          subagents: runningIds(snap.subagents, 'id'),
          detail,
          startedAt: status === 'running' ? (prev?.startedAt ?? now) : undefined,
          updatedAt: now,
        });
      }
      this.live = next;
      return true;
    }

    const identity = isRecord(event.identity) ? event.identity : null;
    const sid = identity && typeof identity.sessionId === 'string' ? identity.sessionId : '';
    if (!sid) return false;
    if (identity && typeof identity.parentSessionId === 'string' && identity.parentSessionId) {
      return false;
    }

    const ensure = (): LiveSessionRuntime => {
      const existing = this.live.get(sid);
      if (existing) return existing;
      const created: LiveSessionRuntime = {
        status: 'idle',
        approvals: new Set(),
        asks: new Set(),
        tasks: new Set(),
        subagents: new Set(),
        updatedAt: now,
      };
      this.live.set(sid, created);
      return created;
    };

    switch (type) {
      case 'task-started': {
        const task = isRecord(event.task) ? event.task : null;
        return toggle(ensure().tasks, task?.taskId, task?.status === 'running');
      }
      case 'task-output':
      case 'task-ended': {
        const rt = this.live.get(sid);
        if (!rt || typeof event.status !== 'string') return false;
        return toggle(rt.tasks, event.taskId, event.status === 'running');
      }
      case 'background-tasks-level': {
        const rt = ensure();
        const next = runningIds(event.tasks, 'taskId');
        const changed = next.size !== rt.tasks.size || [...next].some((id) => !rt.tasks.has(id));
        rt.tasks = next;
        return changed;
      }
      case 'subagent-update': {
        const agent = isRecord(event.agent) ? event.agent : null;
        return toggle(ensure().subagents, agent?.id, agent?.status === 'running');
      }
      case 'status': {
        if (typeof event.status !== 'string') return false;
        const rt = ensure();
        const prevStatus = rt.status;
        rt.status = event.status;
        rt.updatedAt = now;
        if (event.status === 'running') {
          rt.startedAt ??= now;
        } else {
          rt.startedAt = undefined;
        }
        return prevStatus !== rt.status;
      }
      case 'approval-request': {
        const req = isRecord(event.request) ? event.request : null;
        const reqId = req && typeof req.requestId === 'string' ? req.requestId : '';
        if (!reqId) return false;
        const rt = ensure();
        rt.approvals.add(reqId);
        const tool =
          req && typeof req.tool === 'string' && req.tool
            ? req.tool
            : req && typeof req.toolName === 'string'
              ? req.toolName
              : '';
        if (tool) {
          rt.detail = `等待审批 ${tool}`;
        }
        rt.updatedAt = now;
        return true;
      }
      case 'approval-resolved': {
        const reqId = typeof event.requestId === 'string' ? event.requestId : '';
        const rt = this.live.get(sid);
        if (!rt || !reqId) return false;
        const deleted = rt.approvals.delete(reqId);
        if (rt.approvals.size === 0 && rt.asks.size === 0) rt.detail = undefined;
        rt.updatedAt = now;
        return deleted;
      }
      case 'ask-request': {
        const ask = isRecord(event.ask) ? event.ask : null;
        const reqId = ask && typeof ask.requestId === 'string' ? ask.requestId : '';
        if (!reqId) return false;
        const rt = ensure();
        rt.asks.add(reqId);
        if (ask && typeof ask.question === 'string' && ask.question.trim()) {
          rt.detail = ask.question.trim();
        }
        rt.updatedAt = now;
        return true;
      }
      case 'ask-resolved': {
        const reqId = typeof event.requestId === 'string' ? event.requestId : '';
        const rt = this.live.get(sid);
        if (!rt || !reqId) return false;
        const deleted = rt.asks.delete(reqId);
        if (rt.approvals.size === 0 && rt.asks.size === 0) rt.detail = undefined;
        rt.updatedAt = now;
        return deleted;
      }
      case 'turn-completed':
      case 'turn-failed': {
        const rt = this.live.get(sid);
        if (!rt) return false;
        const changed = rt.status !== 'idle' || rt.approvals.size > 0 || rt.asks.size > 0;
        rt.status = 'idle';
        rt.startedAt = undefined;
        rt.approvals.clear();
        rt.asks.clear();
        rt.detail = undefined;
        rt.updatedAt = now;
        return changed;
      }
      case 'parent-ended':
      case 'child-ended': {
        return this.live.delete(sid);
      }
      default:
        return false;
    }
  }

  private secretaryNameByProjectId(projectId: string): string | null {
    if (!projectId) return null;
    for (const summary of this.secretaries) {
      const state = this.secretaryStates.get(summary.id);
      if ((state?.projectId ?? summary.projectId) === projectId) {
        const name = state?.name ?? summary.name;
        if (name) return name;
      }
    }
    for (const state of this.secretaryStates.values()) {
      if (state.projectId === projectId && state.name) return state.name;
    }
    return null;
  }

  private projectNameOf(row: DeskConversationRow | undefined, fallback: string): string {
    const projectId = typeof row?.projectId === 'string' ? row.projectId : '';
    return (
      (projectId ? this.secretaryNameByProjectId(projectId) : null) ||
      (typeof row?.projectName === 'string' && row.projectName.trim()) ||
      (projectId ? this.projects.get(projectId) : undefined) ||
      (typeof row?.cwd === 'string' ? basenameOfPath(row.cwd) : '') ||
      fallback
    );
  }

  /** 回合之外仍有后台命令 / 子代理在跑（实时事件口径） */
  backgroundRunning(id: string): boolean {
    const rt = this.live.get(id);
    return rt ? rt.tasks.size + rt.subagents.size > 0 : false;
  }

  /** 会话目录里的标题与项目名；目录里没有这一行时为 null */
  describeSession(
    id: string,
    fallbackProject: string
  ): { title: string | null; projectName: string } | null {
    const row = this.conversations.get(id);
    if (!row) return null;
    const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : null;
    return { title, projectName: this.projectNameOf(row, fallbackProject) };
  }

  private resolveSecretaryFace(secretaryId: string): {
    name: string;
    avatarColor: string;
    avatarFile: string | null;
    avatarSpec: WidgetSecretaryAvatarSpec | null;
  } | null {
    const summary = this.secretaries.find((entry) => entry.id === secretaryId);
    const state = this.secretaryStates.get(secretaryId);
    if (!summary && !state) return null;
    if (state && !state.enabled) return null;
    const name = state?.name ?? summary?.name ?? '秘书';
    const avatarColor =
      (state?.hasProfile ? state.avatarColor : null) ??
      summary?.avatarColor ??
      DEFAULT_SECRETARY_AVATAR_COLOR;
    const imageVersion = state?.hasProfile ? state.imageVersion : (summary?.imageVersion ?? 0);
    const imageHash = state?.hasProfile ? state.imageHash : (summary?.imageHash ?? null);
    const avatarFile =
      imageVersion > 0 ? widgetSecretaryAvatarFileName(secretaryId, imageVersion, imageHash) : null;
    const avatarSpec =
      avatarFile && imageVersion > 0
        ? {
            secretaryId,
            fileName: avatarFile,
            localImageUrl: secretaryAvatarLocalUrl(secretaryId, imageVersion, imageHash),
          }
        : null;
    return { name, avatarColor, avatarFile, avatarSpec };
  }

  /**
   * 判定会话的负责秘书（与桌面侧栏一致）：
   * 1. 会话行记录的 secretaryOrigin（派出）
   * 2. 各秘书看板上的派发卡片（dispatchedIds）
   * 3. 各秘书接管清单（takeoverIds，标记 takenOver = true）
   * 4. 会话本身属于某秘书的隐藏项目
   */
  private secretaryForConversation(
    conversationId: string,
    row: DeskConversationRow | undefined
  ): {
    name: string;
    avatarColor: string;
    avatarFile: string | null;
    avatarSpec: WidgetSecretaryAvatarSpec | null;
    takenOver: boolean;
  } | null {
    if (this.secretaryEnabled === false) return null;
    const origin = isRecord(row?.secretaryOrigin) ? row.secretaryOrigin : null;
    if (origin) {
      const explicitId =
        typeof origin.secretaryId === 'string' && origin.secretaryId.trim()
          ? origin.secretaryId.trim()
          : null;
      if (explicitId) {
        const face = this.resolveSecretaryFace(explicitId);
        return face ? { ...face, takenOver: false } : null;
      }
      for (const [id, state] of this.secretaryStates) {
        if (state.dispatchedIds.has(conversationId)) {
          const face = this.resolveSecretaryFace(id);
          if (face) return { ...face, takenOver: false };
        }
      }
      const fallbackId = this.secretaries[0]?.id ?? 'default';
      const fallbackFace = this.resolveSecretaryFace(fallbackId);
      if (fallbackFace) return { ...fallbackFace, takenOver: false };
      return null;
    }

    for (const [id, state] of this.secretaryStates) {
      if (state.dispatchedIds.has(conversationId)) {
        const face = this.resolveSecretaryFace(id);
        if (face) return { ...face, takenOver: false };
      }
    }

    for (const [id, state] of this.secretaryStates) {
      if (state.takeoverIds.has(conversationId)) {
        const face = this.resolveSecretaryFace(id);
        if (face) return { ...face, takenOver: true };
      }
    }

    const projectId = typeof row?.projectId === 'string' ? row.projectId : '';
    if (projectId) {
      for (const summary of this.secretaries) {
        const state = this.secretaryStates.get(summary.id);
        if ((state?.projectId ?? summary.projectId) === projectId) {
          const face = this.resolveSecretaryFace(summary.id);
          if (face) return { ...face, takenOver: false };
        }
      }
      for (const [id, state] of this.secretaryStates) {
        if (state.projectId === projectId) {
          const face = this.resolveSecretaryFace(id);
          if (face) return { ...face, takenOver: false };
        }
      }
    }
    return null;
  }

  private resolvedTopSecretaries(): {
    item: NativeWidgetSecretaryItem;
    avatarSpec: WidgetSecretaryAvatarSpec | null;
  }[] {
    if (this.secretaryEnabled === false) return [];
    const top = this.secretaries.slice(0, MAX_WIDGET_SECRETARIES);
    const out: {
      item: NativeWidgetSecretaryItem;
      avatarSpec: WidgetSecretaryAvatarSpec | null;
    }[] = [];

    for (const summary of top) {
      const state = this.secretaryStates.get(summary.id);
      if (state && !state.enabled) continue;
      const face = this.resolveSecretaryFace(summary.id);
      if (!face) continue;
      const projectId = state?.projectId ?? summary.projectId;

      let unread = false;
      let ownRunning = 0;
      if (projectId) {
        for (const [cid, row] of this.conversations) {
          if (row.projectId !== projectId || row.archived === true) continue;
          if (typeof row.parentId === 'string' && row.parentId) continue;
          if (row.unread === true) unread = true;
          const rt = this.live.get(cid);
          const status = rt?.status ?? (typeof row.status === 'string' ? row.status : 'idle');
          if (status === 'running' || this.backgroundRunning(cid)) ownRunning += 1;
        }
      }

      out.push({
        item: {
          id: summary.id,
          name: face.name,
          avatarColor: face.avatarColor,
          avatarFile: face.avatarFile,
          needsYou: state?.needsYou ?? 0,
          running: Math.max(state?.running ?? 0, ownRunning),
          unread,
        },
        avatarSpec: face.avatarSpec,
      });
    }
    return out;
  }

  /**
   * 需要同步到 iOS App Group 的自定义头像列表（前 4 个秘书 + 快照里展示的会话关联的秘书）。
   * 必须与原生 pruneAvatars 的保留集合（快照 secretaries 与 sessions 引用的文件）一致。
   */
  avatarSpecs(): WidgetSecretaryAvatarSpec[] {
    if (this.secretaryEnabled === false) return [];
    const seen = new Set<string>();
    const specs: WidgetSecretaryAvatarSpec[] = [];
    const pushSpec = (spec: WidgetSecretaryAvatarSpec | null) => {
      if (!spec || seen.has(spec.fileName)) return;
      seen.add(spec.fileName);
      specs.push(spec);
    };
    if (this.secretaryListKnown) {
      for (const entry of this.resolvedTopSecretaries()) {
        pushSpec(entry.avatarSpec);
      }
    }
    const shown = this.buildSnapshot({
      deviceLabel: '',
      connectionState: 'online',
      transport: '',
      rttMs: null,
    }).sessions;
    for (const item of shown) {
      pushSpec(
        this.secretaryForConversation(item.id, this.conversations.get(item.id))?.avatarSpec ?? null
      );
    }
    return specs;
  }

  buildSnapshot(params: {
    deviceLabel: string;
    connectionState: string;
    transport: string;
    rttMs: number | null;
    now?: number;
  }): NativeWidgetSnapshot {
    const now = params.now ?? Date.now();
    const ids = new Set<string>([...this.conversations.keys(), ...this.live.keys()]);
    const catalog: WidgetCatalogEntry[] = [];
    let focusDetail: string | null = null;
    let focusStartedAt: number | null = null;

    for (const id of ids) {
      const row = this.conversations.get(id);
      const rt = this.live.get(id);
      if (row?.archived === true && !rt) continue;
      if (typeof row?.parentId === 'string' && row.parentId) continue;
      if (typeof row?.btwParentId === 'string' && row.btwParentId) continue;

      const projectId = typeof row?.projectId === 'string' ? row.projectId : '';
      const projectName = this.projectNameOf(row, params.deviceLabel);

      const pendingApprovalCount =
        rt?.approvals.size ??
        (typeof row?.pendingApprovalCount === 'number' ? row.pendingApprovalCount : 0);
      const pendingAskCount =
        rt?.asks.size ?? (typeof row?.pendingAskCount === 'number' ? row.pendingAskCount : 0);
      const status =
        rt?.status ?? (typeof row?.status === 'string' && row.status ? row.status : 'idle');
      const rowUpdatedAt =
        typeof row?.updatedAt === 'number'
          ? row.updatedAt
          : typeof row?.createdAt === 'number'
            ? row.createdAt
            : 0;
      const updatedAt = Math.max(rowUpdatedAt, rt?.updatedAt ?? 0) || now;

      catalog.push({
        id,
        title:
          typeof row?.title === 'string' && row.title.trim()
            ? row.title.trim()
            : rt
              ? '活跃会话'
              : '未命名会话',
        projectName,
        projectId,
        status,
        unread: row?.unread === true,
        archived: row?.archived === true,
        pendingApprovalCount,
        pendingAskCount,
        updatedAt,
        ...(this.backgroundRunning(id) ? { backgroundRunning: true } : {}),
      });
    }

    const secretaries =
      this.secretaryEnabled === false
        ? []
        : this.secretaryListKnown
          ? this.resolvedTopSecretaries().map((entry) => entry.item)
          : undefined;

    const base = buildWidgetSnapshotFromCatalog({
      deviceLabel: params.deviceLabel,
      connectionState: params.connectionState,
      transport: params.transport,
      rttMs: params.rttMs,
      catalog,
      activeId: null,
      secretaries,
      now,
    });

    if (base.activeSessionId) {
      const activeRt = this.live.get(base.activeSessionId);
      if (activeRt?.detail) focusDetail = activeRt.detail;
      if (activeRt?.startedAt) focusStartedAt = activeRt.startedAt;
    }

    const sessions = base.sessions.map((item) => {
      const owner = this.secretaryForConversation(item.id, this.conversations.get(item.id));
      if (!owner) return item;
      return {
        ...item,
        secretaryName: owner.name,
        secretaryAvatarColor: owner.avatarColor,
        secretaryAvatarFile: owner.avatarFile,
        ...(owner.takenOver ? { secretaryTakenOver: true } : {}),
      };
    });

    return {
      ...base,
      sessions,
      activeDetail: focusDetail ?? base.activeDetail,
      startedAt: focusStartedAt ?? base.startedAt,
    };
  }
}

/** 完整版（Desk 模式）下从已缓存的 `conversations:read` 载荷提取小组件快照 */
export function buildWidgetSnapshotFromDeskReads(params: {
  deviceLabel: string;
  connectionState: string;
  transport: string;
  rttMs: number | null;
  conversationsJson?: string;
  settingsJson?: string;
  authorityJson?: string;
  now?: number;
}): NativeWidgetSnapshot {
  const tracker = new DeskWidgetTracker();
  tracker.ingestSettingsJson(params.settingsJson);
  tracker.ingestSourceAuthorityJson(params.authorityJson);
  tracker.ingestConversationsJson(params.conversationsJson);
  return tracker.buildSnapshot(params);
}
