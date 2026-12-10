export const DEFAULT_INVALIDATION_DEBOUNCE_MS = 100;
export const DEFAULT_INVALIDATION_SCOPE = '*';

export interface InvalidationViewKey {
  pluginId: string;
  viewId: string;
}

export interface InvalidationPayload {
  pluginId: string;
  viewId: string;
  /** 按 (pluginId, viewId) 单调递增的游标 */
  cursor: number;
  /** 本次合并下发的去重 scope 列表 */
  scopes: string[];
  /** 本次推送合并覆盖的失效次数 */
  coalescedCount: number;
}

export interface InvalidationViewSnapshot {
  pluginId: string;
  viewId: string;
  visible: boolean;
  cursor: number;
  deliveredCursor: number;
  pendingScopes: string[];
  coalescedCount: number;
  hasPending: boolean;
}

export interface PluginInvalidationHubOptions {
  /** 合并后实际下发通知的回调 */
  onNotify: (payload: InvalidationPayload) => void;
  /** 可见状态下的防抖合并窗口（毫秒）；<= 0 时立即同步派发 */
  debounceMs?: number;
  /** 新视图在显式调用 setVisible 前的默认可见性，默认 true */
  defaultVisible?: boolean;
  /** 单个视图未送达 scope 上限；超过后折叠为 ['*'] 防止内存膨胀 */
  maxScopesPerView?: number;
}

interface ViewEntry {
  pluginId: string;
  viewId: string;
  visible: boolean;
  cursor: number;
  deliveredCursor: number;
  pendingScopes: Set<string>;
  coalescedCount: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_MAX_SCOPES_PER_VIEW = 256;

export function formatInvalidationViewKey(key: InvalidationViewKey): string {
  return JSON.stringify([key.pluginId, key.viewId]);
}

function normalizeScopes(scopes?: string | readonly string[]): string[] {
  if (scopes === undefined) return [DEFAULT_INVALIDATION_SCOPE];
  const rawList = typeof scopes === 'string' ? [scopes] : scopes;
  const out: string[] = [];
  for (const item of rawList) {
    const trimmed = item.trim();
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out.length > 0 ? out : [DEFAULT_INVALIDATION_SCOPE];
}

function isValidKey(key: InvalidationViewKey): boolean {
  return key.pluginId.trim().length > 0 && key.viewId.trim().length > 0;
}

/**
 * 插件侧栏视图的 visible-aware 防抖合并失效通知中心。
 * - 按 (pluginId, viewId) 维护单调递增 cursor、脏 scope 集合与防抖定时器（.unref?.()）；
 * - 视图隐藏时暂停下发推送，仅累积脏 scope 与推进 cursor；
 * - 视图恢复可见时若有未送达变更，一次性合并补发 { cursor, scopes, coalescedCount }。
 */
export class PluginInvalidationHub {
  private readonly entries = new Map<string, ViewEntry>();
  private readonly onNotify: (payload: InvalidationPayload) => void;
  private readonly debounceMs: number;
  private readonly defaultVisible: boolean;
  private readonly maxScopesPerView: number;
  private disposed = false;

  constructor(options: PluginInvalidationHubOptions) {
    this.onNotify = options.onNotify;
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_INVALIDATION_DEBOUNCE_MS);
    this.defaultVisible = options.defaultVisible ?? true;
    this.maxScopesPerView = Math.max(1, options.maxScopesPerView ?? DEFAULT_MAX_SCOPES_PER_VIEW);
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * 标记某个插件视图发生数据失效。
   * 返回推进后的最新 cursor；已 dispose 或 key 非法时返回 0。
   */
  invalidate(key: InvalidationViewKey, scopes?: string | readonly string[]): number {
    if (this.disposed || !isValidKey(key)) return 0;

    const entry = this.ensureEntry(key);
    entry.cursor += 1;
    entry.coalescedCount += 1;

    const normalized = normalizeScopes(scopes);
    if (!entry.pendingScopes.has(DEFAULT_INVALIDATION_SCOPE)) {
      for (const scope of normalized) {
        if (scope === DEFAULT_INVALIDATION_SCOPE) {
          entry.pendingScopes.clear();
          entry.pendingScopes.add(DEFAULT_INVALIDATION_SCOPE);
          break;
        }
        entry.pendingScopes.add(scope);
        if (entry.pendingScopes.size > this.maxScopesPerView) {
          entry.pendingScopes.clear();
          entry.pendingScopes.add(DEFAULT_INVALIDATION_SCOPE);
          break;
        }
      }
    }

    if (!entry.visible) {
      this.clearTimer(entry);
      return entry.cursor;
    }

    if (this.debounceMs === 0) {
      this.clearTimer(entry);
      this.emitPending(entry);
      return entry.cursor;
    }

    this.scheduleFlush(entry);
    return entry.cursor;
  }

  /**
   * 更新视图可见性。
   * - false：立即取消待触发定时器并暂停推送，保留已累积的 cursor/scopes/coalescedCount；
   * - true：若存在未送达变更，立即一次性合并补发并返回 true。
   */
  setVisible(key: InvalidationViewKey, visible: boolean): boolean {
    if (this.disposed || !isValidKey(key)) return false;

    const entry = this.ensureEntry(key);
    if (entry.visible === visible) return false;
    entry.visible = visible;

    if (!visible) {
      this.clearTimer(entry);
      return false;
    }

    if (entry.coalescedCount > 0) {
      this.clearTimer(entry);
      this.emitPending(entry);
      return true;
    }

    return false;
  }

  /** 主动刷出单个可见视图或所有可见视图的未送达变更，返回实际下发条数 */
  flush(key?: InvalidationViewKey): number {
    if (this.disposed) return 0;

    if (key) {
      if (!isValidKey(key)) return 0;
      const entry = this.entries.get(formatInvalidationViewKey(key));
      if (!entry?.visible || entry.coalescedCount === 0) return 0;
      this.clearTimer(entry);
      this.emitPending(entry);
      return 1;
    }

    let delivered = 0;
    for (const entry of [...this.entries.values()]) {
      if (!entry.visible || entry.coalescedCount === 0) continue;
      this.clearTimer(entry);
      this.emitPending(entry);
      delivered += 1;
    }
    return delivered;
  }

  /** 读取某个视图当前状态快照 */
  getState(key: InvalidationViewKey): InvalidationViewSnapshot | undefined {
    const entry = this.entries.get(formatInvalidationViewKey(key));
    if (!entry) return undefined;
    return {
      pluginId: entry.pluginId,
      viewId: entry.viewId,
      visible: entry.visible,
      cursor: entry.cursor,
      deliveredCursor: entry.deliveredCursor,
      pendingScopes: [...entry.pendingScopes],
      coalescedCount: entry.coalescedCount,
      hasPending: entry.coalescedCount > 0,
    };
  }

  /** 移除单个视图状态并清理其定时器 */
  forgetView(key: InvalidationViewKey): void {
    const mapKey = formatInvalidationViewKey(key);
    const entry = this.entries.get(mapKey);
    if (!entry) return;
    this.clearTimer(entry);
    this.entries.delete(mapKey);
  }

  /** 移除某插件下的所有视图状态并清理其定时器 */
  forgetPlugin(pluginId: string): void {
    for (const [mapKey, entry] of this.entries) {
      if (entry.pluginId !== pluginId) continue;
      this.clearTimer(entry);
      this.entries.delete(mapKey);
    }
  }

  /** 释放全部定时器与状态，防止进程退出阻塞或内存泄漏 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.entries.values()) {
      this.clearTimer(entry);
    }
    this.entries.clear();
  }

  private ensureEntry(key: InvalidationViewKey): ViewEntry {
    const mapKey = formatInvalidationViewKey(key);
    let entry = this.entries.get(mapKey);
    if (!entry) {
      entry = {
        pluginId: key.pluginId,
        viewId: key.viewId,
        visible: this.defaultVisible,
        cursor: 0,
        deliveredCursor: 0,
        pendingScopes: new Set(),
        coalescedCount: 0,
        timer: null,
      };
      this.entries.set(mapKey, entry);
    }
    return entry;
  }

  private scheduleFlush(entry: ViewEntry): void {
    this.clearTimer(entry);
    const timer = setTimeout(() => {
      entry.timer = null;
      if (this.disposed || !entry.visible || entry.coalescedCount === 0) return;
      this.emitPending(entry);
    }, this.debounceMs);
    timer.unref?.();
    entry.timer = timer;
  }

  private clearTimer(entry: ViewEntry): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  private emitPending(entry: ViewEntry): void {
    const payload: InvalidationPayload = {
      pluginId: entry.pluginId,
      viewId: entry.viewId,
      cursor: entry.cursor,
      scopes: [...entry.pendingScopes],
      coalescedCount: entry.coalescedCount,
    };
    // 在调用外部回调前重置未送达缓冲，确保回调内重入 invalidate 不会丢失
    entry.deliveredCursor = entry.cursor;
    entry.pendingScopes.clear();
    entry.coalescedCount = 0;
    this.onNotify(payload);
  }
}
