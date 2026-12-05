export type ActiveNode = 'local' | string;

export interface NodeLayerHost<V> {
  create(nodeId: string): V;
  /** null = 本机 workbench；实现负责只露出这一层并把焦点给它 */
  show(view: V | null): void;
  destroy(view: V): void;
}

export interface NodeLayersOptions<V = unknown> {
  /** 后台保活的远程节点视图上限，超出按 LRU 销毁 */
  maxInactive?: number;
  /** 后台节点视图空闲超过该时长后销毁 */
  idleMs?: number;
  /** 空闲清理轮询间隔 */
  sweepIntervalMs?: number;
  now?: () => number;
  /** 为真的后台层不销毁（未发送草稿等拆掉就丢的状态） */
  retain?: (view: V) => boolean;
}

const DEFAULT_MAX_INACTIVE = 2;
const DEFAULT_IDLE_MS = 10 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

/**
 * 主窗口里的远程节点界面层：本机 workbench 垫在最底，每个节点至多一层。
 * 切走短期隐藏以快速切回，但后台视图受 LRU 上限与空闲超时约束，避免长期常驻多个 Chromium 渲染进程。
 */
export class NodeLayers<V> {
  private current: ActiveNode = 'local';
  private readonly views = new Map<string, V>();
  private readonly lastInactiveAt = new Map<string, number>();
  private readonly maxInactive: number;
  private readonly idleMs: number;
  private readonly sweepIntervalMs: number;
  private readonly now: () => number;
  private readonly retain: (view: V) => boolean;
  private idleTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly host: NodeLayerHost<V>,
    private readonly onChange: (active: ActiveNode) => void,
    options?: NodeLayersOptions<V>
  ) {
    this.maxInactive = Math.max(0, options?.maxInactive ?? DEFAULT_MAX_INACTIVE);
    this.idleMs = Math.max(0, options?.idleMs ?? DEFAULT_IDLE_MS);
    this.sweepIntervalMs = Math.max(100, options?.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
    this.now = options?.now ?? (() => Date.now());
    this.retain = options?.retain ?? (() => false);
  }

  get active(): ActiveNode {
    return this.current;
  }

  view(nodeId: string): V | undefined {
    return this.views.get(nodeId);
  }

  all(): V[] {
    return [...this.views.values()];
  }

  switchTo(target: ActiveNode): void {
    const prev = this.current;
    let view: V | null = null;
    if (target !== 'local') {
      view = this.views.get(target) ?? null;
      if (view) {
        this.views.delete(target);
        this.views.set(target, view);
      } else {
        view = this.host.create(target);
        this.views.set(target, view);
      }
      this.lastInactiveAt.delete(target);
    }
    this.host.show(view);
    const changed = prev !== target;
    if (changed) {
      if (prev !== 'local' && this.views.has(prev)) {
        this.lastInactiveAt.set(prev, this.now());
      }
      this.current = target;
      this.onChange(target);
    }
    this.evictExcessInactive();
    this.syncIdleTimer();
  }

  drop(nodeId: string): void {
    if (this.current === nodeId) this.switchTo('local');
    const view = this.views.get(nodeId);
    if (!view) return;
    this.views.delete(nodeId);
    this.lastInactiveAt.delete(nodeId);
    this.host.destroy(view);
    this.syncIdleTimer();
  }

  /** 主动清理已超过空闲时限的后台节点层 */
  evictIdle(): void {
    if (this.idleMs <= 0) return;
    const cutoff = this.now() - this.idleMs;
    for (const [nodeId, view] of [...this.views.entries()]) {
      if (nodeId === this.current) continue;
      if (this.retain(view)) continue;
      const idleSince = this.lastInactiveAt.get(nodeId) ?? 0;
      if (idleSince > cutoff) continue;
      this.views.delete(nodeId);
      this.lastInactiveAt.delete(nodeId);
      this.host.destroy(view);
    }
    this.syncIdleTimer();
  }

  /** 窗口已关闭：不再 show，只销毁并回到本机 */
  reset(): void {
    this.stopIdleTimer();
    const views = this.all();
    this.views.clear();
    this.lastInactiveAt.clear();
    for (const view of views) this.host.destroy(view);
    if (this.current === 'local') return;
    this.current = 'local';
    this.onChange('local');
  }

  private evictExcessInactive(): void {
    const inactive: Array<[string, V]> = [];
    for (const entry of this.views.entries()) {
      if (entry[0] !== this.current) inactive.push(entry);
    }
    let overflow = inactive.length - this.maxInactive;
    for (const [nodeId, view] of inactive) {
      if (overflow <= 0) break;
      if (this.retain(view)) continue;
      this.views.delete(nodeId);
      this.lastInactiveAt.delete(nodeId);
      this.host.destroy(view);
      overflow -= 1;
    }
  }

  private hasInactiveViews(): boolean {
    for (const nodeId of this.views.keys()) {
      if (nodeId !== this.current) return true;
    }
    return false;
  }

  private syncIdleTimer(): void {
    if (this.idleMs <= 0 || !this.hasInactiveViews()) {
      this.stopIdleTimer();
      return;
    }
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => this.evictIdle(), this.sweepIntervalMs);
    this.idleTimer.unref?.();
  }

  private stopIdleTimer(): void {
    if (!this.idleTimer) return;
    clearInterval(this.idleTimer);
    this.idleTimer = undefined;
  }
}
