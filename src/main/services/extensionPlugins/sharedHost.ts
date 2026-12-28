import { StringDecoder } from 'node:string_decoder';
import type {
  MainToPluginHost,
  MainToSharedPluginHost,
  PluginAgentRunEvent,
  PluginCallMethod,
  PluginHostApi,
  PluginLogLevel,
  PluginRegistrations,
  SharedPluginHostToMain,
  SharedPluginSlotToMain,
} from '@shared/extensionPlugins/protocol';
import { PLUGIN_HOST_APIS } from '@shared/extensionPlugins/protocol';
import type { WorkerForkOptions, WorkerProcess } from '../../platform/types';
import type { PluginLogSource } from './logTail';
import {
  type PluginCallOptions,
  type PluginError,
  type PluginProcessHandle,
  pluginError,
} from './process';

export interface SharedPluginHostDeps {
  fork(modulePath: string, args: string[], options: WorkerForkOptions): WorkerProcess;
  hostPath: string;
  env: NodeJS.ProcessEnv;
  cwd?: string;
  mirrorOutput?: boolean;
  /** 所有槽位退出后，共享进程保留多久再彻底关闭；缺省 30 秒 */
  hostIdleMs?: number;
  /** 共享宿主级日志（含已退出旧世代的遗留日志/异常） */
  onHostLog?(level: PluginLogLevel, message: string): void;
}

export interface SharedPluginSlotDeps {
  init: { pluginId: string; pluginRoot: string; main: string; dataDir: string };
  handleHostCall(
    api: PluginHostApi,
    args: unknown,
    invocationId: string | undefined
  ): Promise<unknown>;
  onExit(info: { unexpected: boolean }): void;
  onLog?(level: PluginLogLevel, message: string, source: PluginLogSource): void;
  idleMs?: number;
  readyTimeoutMs?: number;
  resident?: boolean;
  busy?(): boolean;
  onReadyAttempt?(pending: Promise<PluginRegistrations>): void;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  invocationId: string;
  touchIdle: boolean;
  idleMs?: number;
}

const DEFAULT_IDLE_MS = 5 * 60_000;
const DEFAULT_HOST_IDLE_MS = 30_000;
const DEFAULT_READY_TIMEOUT_MS = 10_000;
const SHUTDOWN_GRACE_MS = 3_000;
const STOP_FORCE_MS = 5_000;
const MAX_PARTIAL_CHARS = 8192;
const LOG_LEVELS: readonly unknown[] = ['debug', 'info', 'warn', 'error'];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/**
 * 共享插件宿主进程：无独立 env 隔离需求的插件复用同一 utilityProcess，
 * 按 pluginId 多路复用协议帧；所有槽位退出后按 hostIdleMs 自动回收进程。
 */
export class SharedPluginHost {
  private child: WorkerProcess | null = null;
  private spawned = false;
  private pendingBoot: MainToSharedPluginHost[] = [];
  private stopping = false;
  private disposed = false;
  private hostIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private stopWait: Promise<void> = Promise.resolve();
  private finishStop: (() => void) | null = null;
  private readonly activeSlots = new Map<string, SharedPluginSlot>();
  private nextSlotSeq = 1;

  constructor(private readonly deps: SharedPluginHostDeps) {}

  get processRunning(): boolean {
    return this.child !== null;
  }

  get activeSlotCount(): number {
    return this.activeSlots.size;
  }

  createSlot(deps: SharedPluginSlotDeps): SharedPluginSlot {
    return new SharedPluginSlot(this, deps);
  }

  nextSlotId(pluginId: string): string {
    return `${pluginId}#${this.nextSlotSeq++}`;
  }

  /** 注册活跃槽位并确保共享进程已启动；进程正在退出时先等其收尾再拉新进程 */
  async attachSlot(slot: SharedPluginSlot): Promise<void> {
    if (this.disposed) throw pluginError('PLUGIN_EXITED', '插件宿主已关闭');
    this.clearHostIdle();
    while (this.stopping) {
      await this.stopWait;
      if (this.disposed) throw pluginError('PLUGIN_EXITED', '插件宿主已关闭');
    }
    this.activeSlots.set(slot.slotId, slot);
    if (!this.child) this.spawnHost();
  }

  detachSlot(slot: SharedPluginSlot): void {
    if (this.activeSlots.get(slot.slotId) === slot) {
      this.activeSlots.delete(slot.slotId);
    }
    if (this.activeSlots.size === 0 && this.child && !this.stopping && !this.disposed) {
      this.armHostIdle();
    }
  }

  sendMux(pluginId: string, frame: MainToPluginHost): void {
    this.post({ t: 'mux', pluginId, frame });
  }

  dispose(): Promise<void> {
    this.disposed = true;
    this.clearHostIdle();
    if (!this.child) return Promise.resolve();
    if (!this.stopping) this.beginHostStop();
    return this.stopWait;
  }

  private post(message: MainToSharedPluginHost): void {
    if (!this.child) return;
    if (!this.spawned) {
      this.pendingBoot.push(message);
      return;
    }
    try {
      this.child.postMessage(message);
    } catch {
      // 进程正在退出；exit 处理会统一回落所有活跃槽位
    }
  }

  private spawnHost(): void {
    this.stopping = false;
    this.spawned = false;
    this.pendingBoot = [];
    const child = this.deps.fork(this.deps.hostPath, [], {
      serviceName: 'enso-plugin-shared',
      env: { ...this.deps.env, ENSO_PLUGIN_HOST_MODE: 'shared' },
      ...(this.deps.cwd ? { cwd: this.deps.cwd } : {}),
      stdio: 'pipe',
    });
    this.child = child;
    const flushOutput = [
      drainLines(child.stdout, (line) => {
        if (this.deps.mirrorOutput) process.stdout.write(`${line}\n`);
      }),
      drainLines(child.stderr, (line) => {
        if (this.deps.mirrorOutput) process.stderr.write(`${line}\n`);
      }),
    ];
    child.once('spawn', () => {
      if (this.child !== child) return;
      this.spawned = true;
      const queued = this.pendingBoot;
      this.pendingBoot = [];
      for (const msg of queued) {
        try {
          child.postMessage(msg);
        } catch {
          break;
        }
      }
    });
    child.on('message', (raw: unknown) => {
      if (this.child !== child || !isRecord(raw)) return;
      const msg = raw as SharedPluginHostToMain;
      if (msg.t === 'mux' && typeof msg.pluginId === 'string' && isRecord(msg.frame)) {
        this.activeSlots.get(msg.pluginId)?.handleFrame(msg.frame as SharedPluginSlotToMain);
      } else if (
        msg.t === 'host-log' &&
        LOG_LEVELS.includes(msg.level) &&
        typeof msg.message === 'string'
      ) {
        this.deps.onHostLog?.(msg.level, msg.message);
      }
    });
    child.on('exit', () => {
      if (this.child !== child) return;
      const unexpected = !this.stopping;
      for (const flush of flushOutput) flush();
      this.child = null;
      this.spawned = false;
      this.pendingBoot = [];
      this.clearHostIdle();
      const slots = [...this.activeSlots.values()];
      this.activeSlots.clear();
      for (const slot of slots) slot.handleHostExit(unexpected);
      this.stopping = false;
      this.finishStop?.();
      this.finishStop = null;
    });
  }

  private beginHostStop(): void {
    this.clearHostIdle();
    const child = this.child;
    if (!child || this.stopping) return;
    this.stopping = true;
    this.stopWait = new Promise((resolve) => {
      this.finishStop = resolve;
    });
    this.post({ t: 'host-shutdown' });
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout>;
    let forceTimer: ReturnType<typeof setTimeout>;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(forceTimer);
      if (this.child === child) {
        this.child = null;
        this.spawned = false;
        this.pendingBoot = [];
        const slots = [...this.activeSlots.values()];
        this.activeSlots.clear();
        for (const slot of slots) slot.handleHostExit(false);
      }
      this.stopping = false;
      this.finishStop?.();
      this.finishStop = null;
    };
    killTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 进程已退出
      }
    }, SHUTDOWN_GRACE_MS);
    forceTimer = setTimeout(() => {
      if (typeof child.pid === 'number') {
        try {
          process.kill(child.pid, 'SIGKILL');
        } catch {
          // 进程已退出
        }
      }
      if (!settled) child.emit('exit');
      finish();
    }, SHUTDOWN_GRACE_MS + STOP_FORCE_MS);
    child.once('exit', finish);
  }

  private armHostIdle(): void {
    this.clearHostIdle();
    const delay = this.deps.hostIdleMs ?? DEFAULT_HOST_IDLE_MS;
    this.hostIdleTimer = setTimeout(() => {
      this.hostIdleTimer = null;
      if (this.activeSlots.size === 0 && this.child && !this.stopping) {
        this.beginHostStop();
      }
    }, delay);
    this.hostIdleTimer.unref?.();
  }

  private clearHostIdle(): void {
    if (this.hostIdleTimer) clearTimeout(this.hostIdleTimer);
    this.hostIdleTimer = null;
  }
}

/** 共享宿主中的单个插件槽位：对外与 PluginProcess 保持完全一致的生命周期语义 */
export class SharedPluginSlot implements PluginProcessHandle {
  private active = false;
  private readyPromise: Promise<PluginRegistrations> | null = null;
  private readyResolve: ((reg: PluginRegistrations) => void) | null = null;
  private readyReject: ((err: Error) => void) | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private stopping = false;
  private closed = false;
  private readonly pending = new Map<string, Pending>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private idleDeadline = 0;
  private idleExpired = false;
  private stopWait: Promise<void> = Promise.resolve();
  private finishStop: (() => void) | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private nextId = 1;
  private routeId: string;

  constructor(
    private readonly host: SharedPluginHost,
    private readonly deps: SharedPluginSlotDeps
  ) {
    this.routeId = host.nextSlotId(deps.init.pluginId);
  }

  /** 与宿主进程通信用的路由 id；每次激活换新，旧世代迟到的帧因此找不到新实例 */
  get slotId(): string {
    return this.routeId;
  }

  get pluginId(): string {
    return this.deps.init.pluginId;
  }

  get running(): boolean {
    return this.active;
  }

  get inflight(): number {
    return this.pending.size;
  }

  get stopped(): boolean {
    return this.closed;
  }

  ready(): Promise<PluginRegistrations> {
    if (this.closed) return Promise.reject(pluginError('PLUGIN_EXITED', '插件进程已退出'));
    if (!this.readyPromise) {
      this.readyPromise = this.activateSlot();
      this.deps.onReadyAttempt?.(this.readyPromise);
    }
    return this.readyPromise;
  }

  async call(
    method: PluginCallMethod,
    payload: unknown,
    options: PluginCallOptions
  ): Promise<unknown> {
    await this.ensureCallable();
    if (!this.active || this.stopping) throw pluginError('PLUGIN_EXITED', '插件进程已退出');
    const touchIdle = options.touchIdle !== false;
    if (touchIdle) this.clearIdle();
    const id = `m${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        this.host.sendMux(this.slotId, { t: 'cancel', invocationId: options.invocationId });
        reject(pluginError('TIMEOUT', `插件调用超时（${options.timeoutMs}ms）`));
        this.onCallSettled(touchIdle, options.idleMs);
      }, options.timeoutMs);
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        invocationId: options.invocationId,
        touchIdle,
        idleMs: options.idleMs,
      });
      this.host.sendMux(this.slotId, {
        t: 'call',
        id,
        method,
        payload,
        invocationId: options.invocationId,
        sessionId: options.sessionId,
        ...(options.sessionKind ? { sessionKind: options.sessionKind } : {}),
        projectRoot: options.projectRoot,
        ...(options.projectRemote !== undefined ? { projectRemote: options.projectRemote } : {}),
        ...(options.agent ? { agent: options.agent } : {}),
      });
    });
  }

  cancel(invocationId: string): void {
    for (const [id, entry] of this.pending) {
      if (entry.invocationId !== invocationId) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(pluginError('ABORTED', '调用已取消'));
    }
    if (this.active) this.host.sendMux(this.slotId, { t: 'cancel', invocationId });
    this.onCallSettled(true);
  }

  stop(): void {
    this.closed = true;
    this.beginStop();
  }

  whenStopped(): Promise<void> {
    if (!this.active && !this.stopping) return Promise.resolve();
    if (!this.stopping) this.stop();
    return this.stopWait;
  }

  notifyTurnEnd(sessionId: string): void {
    if (this.active && !this.stopping) {
      this.host.sendMux(this.slotId, { t: 'session-turn-end', sessionId });
    }
  }

  notifyAgentRun(runId: string, event: PluginAgentRunEvent): void {
    if (!this.active || this.stopping) return;
    this.host.sendMux(this.slotId, { t: 'agent-run', runId, event });
    if (event.type === 'end') this.armIdle();
  }

  /** 由 SharedPluginHost 路由进来的本槽位消息 */
  handleFrame(frame: SharedPluginSlotToMain): void {
    if (frame.t === 'exited') {
      this.completeStop(frame.unexpected === true && !this.stopping);
      return;
    }
    if (frame.t === 'ready' && this.readyResolve) {
      this.clearReadyTimer();
      const resolve = this.readyResolve;
      this.readyResolve = null;
      this.readyReject = null;
      resolve(frame.registered);
      this.armIdle();
      return;
    }
    if (frame.t === 'init-error' && this.readyReject) {
      const msg = typeof frame.message === 'string' ? frame.message : '插件加载失败';
      this.failInit(msg);
      return;
    }
    if (frame.t === 'log') {
      if (typeof frame.message !== 'string') return;
      const level = LOG_LEVELS.includes(frame.level) ? frame.level : 'info';
      this.deps.onLog?.(level, frame.message, 'console');
      return;
    }
    if (frame.t === 'res' && typeof frame.id === 'string') {
      const entry = this.pending.get(frame.id);
      if (!entry) return;
      this.pending.delete(frame.id);
      clearTimeout(entry.timer);
      if (frame.ok === true) entry.resolve(frame.value);
      else {
        const error: Record<string, unknown> = isRecord(frame.error) ? frame.error : {};
        const failure: PluginError = pluginError(
          typeof error.code === 'string' ? error.code : 'PLUGIN_ERROR',
          typeof error.message === 'string' ? error.message : '插件调用失败',
          typeof error.userMessage === 'string' ? error.userMessage : undefined
        );
        if (error.expected === true) failure.expected = true;
        entry.reject(failure);
      }
      this.onCallSettled(entry.touchIdle, entry.idleMs);
      return;
    }
    if (frame.t === 'call' && typeof frame.id === 'string') {
      const { id, api, invocationId } = frame;
      // 应答只回给发起调用的那个世代：各世代的调用 id 都从 h1 起，发错会顶掉新世代的调用
      const slotId = this.slotId;
      if (!(PLUGIN_HOST_APIS as readonly unknown[]).includes(api)) {
        this.host.sendMux(slotId, {
          t: 'res',
          id,
          ok: false,
          error: { code: 'UNKNOWN_API', message: `未知宿主接口 ${String(api)}` },
        });
        return;
      }
      this.deps.handleHostCall(api, frame.args, invocationId).then(
        (value) => {
          if (this.active) this.host.sendMux(slotId, { t: 'res', id, ok: true, value });
        },
        (error: unknown) => {
          if (!this.active) return;
          this.host.sendMux(slotId, {
            t: 'res',
            id,
            ok: false,
            error: {
              code:
                typeof (error as PluginError)?.code === 'string'
                  ? (error as PluginError).code
                  : 'HOST_ERROR',
              message: error instanceof Error ? error.message : String(error),
            },
          });
        }
      );
    }
  }

  /** 共享进程整体退出（崩溃或 dispose）时回调 */
  handleHostExit(unexpected: boolean): void {
    const wasActive = this.active || this.stopping;
    const isUnexpected = unexpected && !this.stopping;
    this.clearReadyTimer();
    this.clearStopTimer();
    this.clearIdle();
    this.active = false;
    this.stopping = false;
    this.readyPromise = null;
    this.rejectLoading('PLUGIN_INIT_FAILED');
    this.rejectAllPending();
    this.finishStop?.();
    this.finishStop = null;
    if (wasActive) {
      this.deps.onLog?.(
        isUnexpected ? 'warn' : 'info',
        isUnexpected ? '共享宿主进程意外退出' : '共享宿主槽位已退出',
        'lifecycle'
      );
      this.deps.onExit({ unexpected: isUnexpected });
    }
  }

  private async ensureCallable(): Promise<void> {
    if (this.closed) throw pluginError('PLUGIN_EXITED', '插件进程已退出');
    for (;;) {
      if (this.stopping) await this.stopWait;
      if (this.closed) throw pluginError('PLUGIN_EXITED', '插件进程已退出');
      await this.ready();
      if (this.closed) throw pluginError('PLUGIN_EXITED', '插件进程已退出');
      if (!this.stopping && this.active) return;
    }
  }

  private activateSlot(): Promise<PluginRegistrations> {
    this.stopping = false;
    this.routeId = this.host.nextSlotId(this.pluginId);
    return new Promise<PluginRegistrations>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
      this.host
        .attachSlot(this)
        .then(() => {
          if (this.closed || this.readyResolve !== resolve) {
            this.host.detachSlot(this);
            return;
          }
          this.active = true;
          this.deps.onLog?.('info', '进程已启动（共享宿主）', 'lifecycle');
          this.readyTimer = setTimeout(
            () => this.failInit('插件加载超时'),
            this.deps.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
          );
          this.host.sendMux(this.slotId, { t: 'init', ...this.deps.init });
        })
        .catch((error: unknown) => {
          if (this.readyReject !== reject) return;
          this.readyResolve = null;
          this.readyReject = null;
          this.readyPromise = null;
          reject(error instanceof Error ? error : pluginError('PLUGIN_EXITED', String(error)));
        });
    });
  }

  private failInit(message: string): void {
    this.clearReadyTimer();
    const reject = this.readyReject;
    this.readyResolve = null;
    this.readyReject = null;
    this.deps.onLog?.('warn', `加载失败：${message}`, 'lifecycle');
    reject?.(pluginError('PLUGIN_INIT_FAILED', message));
    this.beginStop();
  }

  private beginStop(): void {
    this.clearIdle();
    this.clearReadyTimer();
    if (!this.active || this.stopping) {
      if (this.readyReject) {
        const reject = this.readyReject;
        this.readyResolve = null;
        this.readyReject = null;
        this.readyPromise = null;
        reject(pluginError('PLUGIN_EXITED', '插件进程已退出'));
      }
      return;
    }
    this.stopping = true;
    this.stopWait = new Promise((resolve) => {
      this.finishStop = resolve;
    });
    this.host.sendMux(this.slotId, { t: 'shutdown' });
    this.stopTimer = setTimeout(() => this.completeStop(false), SHUTDOWN_GRACE_MS);
  }

  private completeStop(unexpected: boolean): void {
    this.clearStopTimer();
    this.clearReadyTimer();
    this.clearIdle();
    const wasActive = this.active || this.stopping;
    this.active = false;
    this.stopping = false;
    this.readyPromise = null;
    // 主动停止不算加载失败，免得计入崩溃熔断
    this.rejectLoading(unexpected ? 'PLUGIN_INIT_FAILED' : 'PLUGIN_EXITED');
    this.host.detachSlot(this);
    this.rejectAllPending();
    if (wasActive) {
      this.deps.onLog?.(
        unexpected ? 'warn' : 'info',
        unexpected ? '插件未捕获异常，共享宿主槽位已退出' : '共享宿主槽位已退出',
        'lifecycle'
      );
      this.deps.onExit({ unexpected });
    }
    this.finishStop?.();
    this.finishStop = null;
  }

  private rejectLoading(code: 'PLUGIN_INIT_FAILED' | 'PLUGIN_EXITED'): void {
    const reject = this.readyReject;
    this.readyResolve = null;
    this.readyReject = null;
    reject?.(pluginError(code, '插件进程在加载期间退出'));
  }

  private rejectAllPending(): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(pluginError('PLUGIN_EXITED', '插件进程已退出'));
    }
  }

  private onCallSettled(touchIdle: boolean, idleMs?: number): void {
    if (touchIdle) {
      this.armIdle(idleMs);
      return;
    }
    if (this.idleExpired && this.pending.size === 0 && this.active && !this.stopping) {
      this.idleExpired = false;
      if (this.deps.resident) return;
      if (this.deps.busy?.()) this.armIdle();
      else this.beginStop();
    }
  }

  private armIdle(overrideMs?: number): void {
    const defaultDelay = this.deps.idleMs ?? DEFAULT_IDLE_MS;
    const requestedMs = overrideMs ?? defaultDelay;
    const targetDeadline = Math.max(this.idleDeadline, Date.now() + requestedMs);
    this.clearIdle();
    if (this.deps.resident || this.pending.size > 0 || !this.active || this.stopping) return;
    const delay = Math.max(0, targetDeadline - Date.now());
    this.idleDeadline = targetDeadline;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.idleDeadline = 0;
      if (this.deps.resident || !this.active || this.stopping) return;
      if (this.pending.size > 0) {
        this.idleExpired = true;
        return;
      }
      if (this.deps.busy?.()) {
        this.armIdle();
        return;
      }
      this.beginStop();
    }, delay);
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.idleDeadline = 0;
    this.idleExpired = false;
  }

  private clearReadyTimer(): void {
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = null;
  }

  private clearStopTimer(): void {
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.stopTimer = null;
  }
}

function drainLines(
  stream: NodeJS.ReadableStream | null | undefined,
  onLine: (line: string) => void
): () => void {
  if (!stream) return () => {};
  const decoder = new StringDecoder('utf8');
  let partial = '';
  const emit = (line: string) => {
    const text = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (text.trim()) onLine(text);
  };
  const flush = () => {
    partial += decoder.end();
    const rest = partial;
    partial = '';
    emit(rest);
  };
  stream.on('data', (chunk: Buffer | string) => {
    partial += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    const lines = partial.split('\n');
    partial = lines.pop() ?? '';
    for (const line of lines) emit(line);
    if (partial.length >= MAX_PARTIAL_CHARS) {
      emit(partial);
      partial = '';
    }
  });
  stream.once('end', flush);
  stream.once('error', () => {});
  return flush;
}
