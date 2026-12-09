import { useSyncExternalStore } from 'react';

export type SidebarGroupBy = 'project' | 'location' | 'status' | 'none';
export type SidebarSortBy = 'last_updated' | 'last_prompt' | 'manual';
export type SidebarLastActivityDays = 0 | 7 | 14 | 21;
export type SidebarInboxAutoResolveDays = 0 | 3 | 7 | 14;

export interface SidebarCustomizeState {
  groupBy: SidebarGroupBy;
  /** 非项目分组（环境/无）下的会话排序 */
  sortBy: SidebarSortBy;
  /** 项目分组下的项目排序（默认 manual 保持既有拖拽体验） */
  projectSortBy: SidebarSortBy;
  archivedOnly: boolean;
  inboxMode: boolean;
  inboxFoldWorking: boolean;
  inboxAutoResolveDays: SidebarInboxAutoResolveDays;
  /** 手动标记为已解决的会话 id → 解决时间戳 */
  inboxResolvedAt: Record<string, number>;
  /** 手动移回收件箱的会话 id → 移回时间戳；自动解决从这一刻重新计时 */
  inboxReopenedAt: Record<string, number>;
  lastActivityDays: SidebarLastActivityDays;
  /** 'all' | 'local' | 'ssh:<host>' */
  environmentFilter: string;
  showSecretary: boolean;
  showScratch: boolean;
  showSubtitle: boolean;
  /** 被隐藏的显示项 key（如 'worktree' | 'subagents' | 'backgroundTasks' | 'reminders' | 'plugin:<id>'） */
  hiddenDecorations: string[];
  autoPin: boolean;
  /** 手动排序模式下的会话顺序 */
  conversationOrder: string[];
  /** 非项目分组 / Inbox 分节的折叠状态 */
  collapsedSections: Record<string, boolean>;
}

export const SIDEBAR_CUSTOMIZE_STORAGE_KEY = 'enso-sidebar-customize';

export const DEFAULT_SIDEBAR_CUSTOMIZE: SidebarCustomizeState = {
  groupBy: 'project',
  sortBy: 'last_updated',
  projectSortBy: 'manual',
  archivedOnly: false,
  inboxMode: false,
  inboxFoldWorking: true,
  inboxAutoResolveDays: 3,
  inboxResolvedAt: {},
  inboxReopenedAt: {},
  lastActivityDays: 0,
  environmentFilter: 'all',
  showSecretary: true,
  showScratch: true,
  showSubtitle: false,
  hiddenDecorations: [],
  autoPin: false,
  conversationOrder: [],
  collapsedSections: {},
};

const VALID_GROUP_BY = new Set<SidebarGroupBy>(['project', 'location', 'status', 'none']);
const VALID_SORT_BY = new Set<SidebarSortBy>(['last_updated', 'last_prompt', 'manual']);
const VALID_ACTIVITY_DAYS = new Set<SidebarLastActivityDays>([0, 7, 14, 21]);
const VALID_AUTO_RESOLVE_DAYS = new Set<SidebarInboxAutoResolveDays>([0, 3, 7, 14]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function sanitizeNumberRecord(value: unknown): Record<string, number> {
  if (!isPlainRecord(value)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) out[k] = v;
  }
  return out;
}

function sanitizeBooleanRecord(value: unknown): Record<string, boolean> {
  if (!isPlainRecord(value)) return {};
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}

export function sanitizeSidebarCustomize(raw: unknown): SidebarCustomizeState {
  if (!isPlainRecord(raw)) return { ...DEFAULT_SIDEBAR_CUSTOMIZE };
  return {
    groupBy: VALID_GROUP_BY.has(raw.groupBy as SidebarGroupBy)
      ? (raw.groupBy as SidebarGroupBy)
      : DEFAULT_SIDEBAR_CUSTOMIZE.groupBy,
    sortBy: VALID_SORT_BY.has(raw.sortBy as SidebarSortBy)
      ? (raw.sortBy as SidebarSortBy)
      : DEFAULT_SIDEBAR_CUSTOMIZE.sortBy,
    projectSortBy: VALID_SORT_BY.has(raw.projectSortBy as SidebarSortBy)
      ? (raw.projectSortBy as SidebarSortBy)
      : DEFAULT_SIDEBAR_CUSTOMIZE.projectSortBy,
    archivedOnly: typeof raw.archivedOnly === 'boolean' ? raw.archivedOnly : false,
    inboxMode: typeof raw.inboxMode === 'boolean' ? raw.inboxMode : false,
    inboxFoldWorking: typeof raw.inboxFoldWorking === 'boolean' ? raw.inboxFoldWorking : true,
    inboxAutoResolveDays: VALID_AUTO_RESOLVE_DAYS.has(
      raw.inboxAutoResolveDays as SidebarInboxAutoResolveDays
    )
      ? (raw.inboxAutoResolveDays as SidebarInboxAutoResolveDays)
      : DEFAULT_SIDEBAR_CUSTOMIZE.inboxAutoResolveDays,
    inboxResolvedAt: sanitizeNumberRecord(raw.inboxResolvedAt),
    inboxReopenedAt: sanitizeNumberRecord(raw.inboxReopenedAt),
    lastActivityDays: VALID_ACTIVITY_DAYS.has(raw.lastActivityDays as SidebarLastActivityDays)
      ? (raw.lastActivityDays as SidebarLastActivityDays)
      : DEFAULT_SIDEBAR_CUSTOMIZE.lastActivityDays,
    environmentFilter:
      typeof raw.environmentFilter === 'string' && raw.environmentFilter.length > 0
        ? raw.environmentFilter
        : 'all',
    showSecretary: typeof raw.showSecretary === 'boolean' ? raw.showSecretary : true,
    showScratch: typeof raw.showScratch === 'boolean' ? raw.showScratch : true,
    showSubtitle: typeof raw.showSubtitle === 'boolean' ? raw.showSubtitle : false,
    hiddenDecorations: sanitizeStringArray(raw.hiddenDecorations),
    autoPin: typeof raw.autoPin === 'boolean' ? raw.autoPin : false,
    conversationOrder: sanitizeStringArray(raw.conversationOrder),
    collapsedSections: sanitizeBooleanRecord(raw.collapsedSections),
  };
}

let cachedRaw: string | null | undefined;
let cachedState: SidebarCustomizeState = DEFAULT_SIDEBAR_CUSTOMIZE;
const listeners = new Set<() => void>();

export function readSidebarCustomize(): SidebarCustomizeState {
  try {
    const raw = localStorage.getItem(SIDEBAR_CUSTOMIZE_STORAGE_KEY);
    if (raw === cachedRaw) return cachedState;
    cachedRaw = raw;
    cachedState = raw ? sanitizeSidebarCustomize(JSON.parse(raw)) : DEFAULT_SIDEBAR_CUSTOMIZE;
    return cachedState;
  } catch {
    cachedRaw = null;
    cachedState = DEFAULT_SIDEBAR_CUSTOMIZE;
    return cachedState;
  }
}

export function writeSidebarCustomize(next: SidebarCustomizeState): void {
  const sanitized = sanitizeSidebarCustomize(next);
  const serialized = JSON.stringify(sanitized);
  cachedRaw = serialized;
  cachedState = sanitized;
  try {
    localStorage.setItem(SIDEBAR_CUSTOMIZE_STORAGE_KEY, serialized);
  } catch {
    // 隐私模式或配额满时保留内存态
  }
  for (const listener of listeners) listener();
}

export function updateSidebarCustomize(
  updater: (prev: SidebarCustomizeState) => SidebarCustomizeState
): void {
  writeSidebarCustomize(updater(readSidebarCustomize()));
}

export function subscribeSidebarCustomize(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSidebarCustomize(): SidebarCustomizeState {
  return useSyncExternalStore(
    subscribeSidebarCustomize,
    readSidebarCustomize,
    () => DEFAULT_SIDEBAR_CUSTOMIZE
  );
}

/** 测试用：重置内存缓存 */
export function resetSidebarCustomizeCacheForTest(): void {
  cachedRaw = undefined;
  cachedState = DEFAULT_SIDEBAR_CUSTOMIZE;
}
