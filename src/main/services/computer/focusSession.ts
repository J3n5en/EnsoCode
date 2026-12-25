import { ComputerError, PermissionError } from '@shared/computer/errors';

export type FocusWatchMode = 'event' | 'poll' | 'idle';

/** 原生焦点原语；全部同步，便于在事件回调或退化轮询里即时还回前台。 */
export interface FocusDeps {
  /** 系统真前台进程；不可读时 undefined */
  frontPid(): number | undefined;
  /** 让目标进程相信自己处于激活态、该窗口为 key（不改变系统真前台） */
  activate(pid: number, windowId: number): void;
  deactivate(pid: number, windowId: number): void;
  /** 把系统真前台还给 pid；失败返回 false */
  setFront(pid: number): boolean;
  /** 距上次物理键鼠的秒数；null 表示不可检测 */
  hidIdleSeconds(): number | null;
  sleep(ms: number): Promise<void>;
  /**
   * 订阅系统前台应用切换事件（如 macOS NSWorkspaceDidActivateApplicationNotification）。
   * 返回取消订阅函数；返回 null 或省略时自动退回自适应轮询。
   */
  onFrontAppActivated?: (
    listener: (activatedPid: number | undefined) => void
  ) => (() => void) | null;
  /** 检查辅助功能 / TCC 权限是否仍有效；false 时清晰上报权限丢失错误 */
  isAccessibilityTrusted?: () => boolean;
}

export interface FocusSessionOptions {
  /** 激活包投递后给目标处理的时间 */
  settleMs?: number;
  /** 单个会话内容忍的焦点窃取次数 */
  maxSteals?: number;
  /** 物理输入距今小于该秒数视为用户正在操作 */
  userActiveSeconds?: number;
  /** 事件订阅不可用时的退化轮询初始间隔；0 关闭 */
  pollMs?: number;
  /** 自适应退化轮询的最大间隔（毫秒） */
  maxPollMs?: number;
}

const DEFAULTS = {
  settleMs: 40,
  maxSteals: 3,
  userActiveSeconds: 1,
  pollMs: 30,
  maxPollMs: 250,
} satisfies Required<FocusSessionOptions>;

export const MAC_WORKSPACE_DID_ACTIVATE_APP = 'NSWorkspaceDidActivateApplicationNotification';

export interface WorkspaceNotificationSource {
  subscribeWorkspaceNotification?: (
    event: string,
    callback: (event: string, userInfo: Record<string, unknown>, object: string) => void
  ) => number;
  unsubscribeWorkspaceNotification?: (id: number) => void;
}

function extractActivatedPid(userInfo: Record<string, unknown> | undefined): number | undefined {
  if (!userInfo || typeof userInfo !== 'object') return undefined;
  for (const key of ['NSApplicationProcessIdentifier', 'processIdentifier'] as const) {
    const value = userInfo[key];
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  }
  const app = userInfo.NSWorkspaceApplicationKey;
  if (app && typeof app === 'object' && !Array.isArray(app)) {
    const pid = (app as Record<string, unknown>).processIdentifier;
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) return pid;
  }
  return undefined;
}

/**
 * 基于 macOS NSWorkspaceDidActivateApplicationNotification 的事件驱动前台监听。
 * 非 macOS 或通知中心不可用时返回 null，由 FocusSession 自动退回自适应轮询。
 */
export function createWorkspaceActivationObserver(input: {
  frontPid: () => number | undefined;
  workspace?: WorkspaceNotificationSource;
  platform?: NodeJS.Platform;
}): NonNullable<FocusDeps['onFrontAppActivated']> {
  const platform = input.platform ?? process.platform;
  return (listener) => {
    if (platform !== 'darwin') return null;
    const subscribe = input.workspace?.subscribeWorkspaceNotification;
    const unsubscribe = input.workspace?.unsubscribeWorkspaceNotification;
    if (typeof subscribe !== 'function' || typeof unsubscribe !== 'function') return null;
    let id: number;
    try {
      id = subscribe(MAC_WORKSPACE_DID_ACTIVATE_APP, (_event, userInfo) => {
        listener(extractActivatedPid(userInfo) ?? input.frontPid());
      });
    } catch {
      return null;
    }
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      try {
        unsubscribe(id);
      } catch {
        // 应用退出或通知中心已释放时忽略
      }
    };
  };
}

function userActiveError(): ComputerError {
  return new ComputerError(
    'user-active',
    'The user is using the target app right now; background input was not sent. Wait until they switch away, or ask them.'
  );
}

function accessibilityLostError(): PermissionError {
  return new PermissionError(
    'input',
    'Accessibility permission (TCC) was lost; background focus cannot be maintained. Re-enable Accessibility for EnsoCode in System Settings, then restart.'
  );
}

/**
 * 每个目标进程一份合成焦点状态：
 * believed-active（目标相信自己激活、key 窗口）与 really-active（系统真前台）分开跟踪。
 * 动作期间优先通过系统前台切换事件即时还回前台；仅在事件订阅不可用时启用自适应退化轮询。
 */
export class FocusSession {
  private believed = false;
  private window: number | undefined;
  private userFront: number | undefined;
  private steals = 0;
  private closed = false;
  private mode: FocusWatchMode = 'idle';
  private readonly activeDisposers = new Set<() => void>();
  /** 进行中的动作数；大于 0 时不按空闲收尾 */
  busy = 0;
  private readonly options: Required<FocusSessionOptions>;

  constructor(
    readonly pid: number,
    private readonly deps: FocusDeps,
    options: FocusSessionOptions = {}
  ) {
    this.options = { ...DEFAULTS, ...options };
  }

  state(): { believedActive: boolean; window: number | undefined; reallyActive: boolean } {
    return {
      believedActive: this.believed,
      window: this.window,
      reallyActive: this.deps.frontPid() === this.pid,
    };
  }

  watchMode(): FocusWatchMode {
    return this.mode;
  }

  private userActive(): boolean {
    const idle = this.deps.hidIdleSeconds();
    return typeof idle === 'number' && idle < this.options.userActiveSeconds;
  }

  private checkAccessibilityTrusted(): PermissionError | undefined {
    if (this.deps.isAccessibilityTrusted?.() === false) {
      this.believed = false;
      return accessibilityLostError();
    }
    return undefined;
  }

  async enforce(windowId: number): Promise<void> {
    if (this.closed) throw new Error('focus session closed');
    const permError = this.checkAccessibilityTrusted();
    if (permError) throw permError;
    const front = this.deps.frontPid();
    if (front === this.pid) {
      // 目标就是真前台：合成激活态与“用户原前台”都已作废，不能再按窃取处理
      this.believed = false;
      this.userFront = undefined;
      if (this.userActive()) throw userActiveError();
      this.window = windowId;
      return;
    }
    if (front !== undefined) this.userFront = front;
    if (this.believed && this.window === windowId) return;
    if (this.believed && this.window !== undefined) {
      this.deps.deactivate(this.pid, this.window);
      this.believed = false;
    }
    try {
      this.deps.activate(this.pid, windowId);
    } catch (error) {
      const lost = this.checkAccessibilityTrusted();
      if (lost) throw lost;
      throw error;
    }
    this.believed = true;
    this.window = windowId;
    await this.deps.sleep(this.options.settleMs);
  }

  /** 目标成了真前台时的处置；返回需要抛给调用方的错误 */
  private detectSteal(observedFrontPid?: number): ComputerError | undefined {
    const permError = this.checkAccessibilityTrusted();
    if (permError) return permError;
    const front = observedFrontPid ?? this.deps.frontPid();
    if (front !== this.pid) return undefined;
    const userFront = this.userFront;
    if (userFront === undefined || userFront === this.pid) return undefined;
    // 系统已把真激活给了目标，原来的合成激活态不再成立
    this.believed = false;
    if (this.userActive()) {
      this.userFront = undefined;
      return userActiveError();
    }
    this.steals += 1;
    const restored = this.deps.setFront(userFront);
    if (!restored) {
      const lost = this.checkAccessibilityTrusted();
      if (lost) return lost;
    }
    if (this.steals > this.options.maxSteals) {
      return new ComputerError(
        'focus-steal',
        'The target app keeps taking the foreground from the user; background input stopped. Use delivery:"foreground" or ask the user.'
      );
    }
    return undefined;
  }

  private startWatcher(onError: (error: ComputerError) => void): () => void {
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    if (this.deps.onFrontAppActivated) {
      try {
        unsubscribe = this.deps.onFrontAppActivated((activatedPid) => {
          if (disposed || this.closed) return;
          const current = activatedPid ?? this.deps.frontPid();
          if (current !== undefined && current !== this.pid) {
            if (this.userFront !== undefined) this.userFront = current;
            return;
          }
          const error = this.detectSteal(current);
          if (error) onError(error);
        });
      } catch {
        unsubscribe = null;
      }
    }

    if (typeof unsubscribe === 'function') {
      this.mode = 'event';
      const cleanup = () => {
        if (disposed) return;
        disposed = true;
        this.activeDisposers.delete(cleanup);
        try {
          unsubscribe?.();
        } catch {
          // 忽略取消订阅异常
        }
        if (this.activeDisposers.size === 0) this.mode = 'idle';
      };
      this.activeDisposers.add(cleanup);
      return cleanup;
    }

    if (this.options.pollMs <= 0) {
      return () => {};
    }

    // 仅在事件订阅不可用时启用自适应退化轮询：安静期逐步退避，检测到窃取立即重置为高灵敏间隔
    this.mode = 'poll';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let interval = this.options.pollMs;
    const maxInterval = Math.max(this.options.pollMs, this.options.maxPollMs);
    const scheduleNext = () => {
      if (disposed || this.closed) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (disposed || this.closed) return;
        const stealsBefore = this.steals;
        const error = this.detectSteal();
        if (error) {
          onError(error);
          return;
        }
        interval =
          this.steals > stealsBefore
            ? this.options.pollMs
            : Math.min(maxInterval, Math.max(this.options.pollMs, interval * 2));
        scheduleNext();
      }, interval);
      timer.unref?.();
    };
    scheduleNext();

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      this.activeDisposers.delete(cleanup);
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (this.activeDisposers.size === 0) this.mode = 'idle';
    };
    this.activeDisposers.add(cleanup);
    return cleanup;
  }

  async guard<T>(windowId: number, fn: () => Promise<T>): Promise<T> {
    await this.enforce(windowId);
    let pending: ComputerError | undefined;
    const stopWatch = this.startWatcher((error) => {
      pending ??= error;
    });
    let result: T;
    this.busy += 1;
    try {
      result = await fn();
    } catch (error) {
      this.busy -= 1;
      stopWatch();
      // 动作本身失败时只做还回，不改写它的错误
      this.detectSteal();
      throw error;
    }
    this.busy -= 1;
    stopWatch();
    const error = pending ?? this.detectSteal();
    if (error) throw error;
    return result;
  }

  teardown(): void {
    if (this.closed) return;
    this.closed = true;
    for (const dispose of [...this.activeDisposers]) dispose();
    this.mode = 'idle';
    // 目标已是真前台时它的激活是真的，反激活会让它丢掉用户的输入
    if (this.believed && this.window !== undefined && this.deps.frontPid() !== this.pid) {
      this.believed = false;
      this.deps.deactivate(this.pid, this.window);
    }
  }
}

/** 后端级登记：同 pid 复用会话，跨 run 保持（菜单、下拉不会因 run 边界失焦关闭），空闲后收尾 */
export class FocusRegistry {
  private readonly sessions = new Map<number, FocusSession>();
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly idleMs: number;

  constructor(
    private readonly deps: FocusDeps,
    private readonly options: FocusSessionOptions & { idleMs?: number } = {}
  ) {
    this.idleMs = options.idleMs ?? 8_000;
  }

  has(pid: number): boolean {
    return this.sessions.has(pid);
  }

  session(pid: number): FocusSession {
    let session = this.sessions.get(pid);
    if (!session) {
      session = new FocusSession(pid, this.deps, this.options);
      this.sessions.set(pid, session);
    }
    this.touch(pid);
    return session;
  }

  touch(pid: number): void {
    const previous = this.timers.get(pid);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      if ((this.sessions.get(pid)?.busy ?? 0) > 0) this.touch(pid);
      else this.release(pid);
    }, this.idleMs);
    timer.unref?.();
    this.timers.set(pid, timer);
  }

  release(pid: number): void {
    const timer = this.timers.get(pid);
    if (timer) clearTimeout(timer);
    this.timers.delete(pid);
    const session = this.sessions.get(pid);
    this.sessions.delete(pid);
    try {
      session?.teardown();
    } catch {
      // 进程已退出：没有可恢复的激活态
    }
  }

  releaseAll(): void {
    for (const pid of [...this.sessions.keys()]) this.release(pid);
  }
}
