import { StringDecoder } from 'node:string_decoder';
import type {
  MainToPluginHost,
  PluginAgentRunEvent,
  PluginAgentSource,
  PluginCallMethod,
  PluginHostApi,
  PluginLogLevel,
  PluginRegistrations,
  PluginSessionKind,
} from '@shared/extensionPlugins/protocol';
import { PLUGIN_HOST_APIS } from '@shared/extensionPlugins/protocol';
import type { WorkerForkOptions, WorkerProcess } from '../../platform/types';
import type { PluginLogSource } from './logTail';

export type { PluginLogLevel };
export type PluginError = Error & { code: string; userMessage?: string; expected?: true };
export const pluginError = (code: string, message: string, userMessage?: string): PluginError =>
  Object.assign(new Error(message), { code }, userMessage ? { userMessage } : {});

export interface PluginProcessDeps {
  fork(modulePath: string, args: string[], options: WorkerForkOptions): WorkerProcess;
  hostPath: string;
  env: NodeJS.ProcessEnv;
  init: { pluginId: string; pluginRoot: string; main: string; dataDir: string };
  handleHostCall(
    api: PluginHostApi,
    args: unknown,
    invocationId: string | undefined
  ): Promise<unknown>;
  onExit(info: { unexpected: boolean }): void;
  /** console、stdout/stderr 与进程起停；开关由 Main 决定是否落盘 */
  onLog?(level: PluginLogLevel, message: string, source: PluginLogSource): void;
  /** 开发时把子进程 stdout/stderr 原样也写到 Main 的终端；生产缺省不写 */
  mirrorOutput?: boolean;
  idleMs?: number;
  readyTimeoutMs?: number;
  /** 常驻进程不因空闲退出 */
  resident?: boolean;
  /** 有插件代理在跑：进程要收进度，不因空闲退出 */
  busy?(): boolean;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  invocationId: string;
  touchIdle: boolean;
  idleMs: number;
}

const DEFAULT_IDLE_MS = 5 * 60_000;
const DEFAULT_READY_TIMEOUT_MS = 10_000;
const SHUTDOWN_GRACE_MS = 3_000;
const STOP_FORCE_MS = 5_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

const LOG_LEVELS: readonly unknown[] = ['debug', 'info', 'warn', 'error'];
/** 没有换行的输出攒到这么长就先记一条，免得缓冲无限增长 */
const MAX_PARTIAL_CHARS = 8192;

export interface PluginCallOptions {
  invocationId: string;
  sessionId: string | null;
  sessionKind?: PluginSessionKind;
  projectRoot: string | null;
  agent?: PluginAgentSource;
  timeoutMs: number;
  /** 被动事件（如 observe）传 false：不重置空闲计时器，避免高频事件无限续命 */
  touchIdle?: boolean;
  /** 本次调用结束后的空闲宽限；若已有更长的交互空闲截止时间则保留更长者 */
  idleMs?: number;
}

/** 单插件独立进程与共享宿主槽位共用的最小控制接口 */
export interface PluginProcessHandle {
  readonly running: boolean;
  readonly inflight: number;
  readonly stopped: boolean;
  ready(): Promise<PluginRegistrations>;
  call(method: PluginCallMethod, payload: unknown, options: PluginCallOptions): Promise<unknown>;
  cancel(invocationId: string): void;
  stop(): void;
  whenStopped(): Promise<void>;
  notifyTurnEnd(sessionId: string): void;
  notifyAgentRun(runId: string, event: PluginAgentRunEvent): void;
}

/** 一个插件一个进程：按需拉起、闲置退出；超时先 cancel 再失败，晚到结果丢弃 */
export class PluginProcess implements PluginProcessHandle {
  private child: WorkerProcess | null = null;
  private readyPromise: Promise<PluginRegistrations> | null = null;
  private stopping = false;
  /** 服务主动 stop 后置上；空闲退出和加载失败都不置，调用可以重新拉起 */
  private closed = false;
  private readonly pending = new Map<string, Pending>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private idleDeadline = 0;
  private idleExpired = false;
  private stopWait: Promise<void> = Promise.resolve();
  private finishStop: (() => void) | null = null;
  private nextId = 1;

  constructor(private readonly deps: PluginProcessDeps) {}

  get running(): boolean {
    return this.child !== null;
  }

  get inflight(): number {
    return this.pending.size;
  }

  /** 服务主动停过：之后的 PLUGIN_EXITED 是停用、卸载、换版或退出的预期收尾 */
  get stopped(): boolean {
    return this.closed;
  }

  ready(): Promise<PluginRegistrations> {
    if (this.closed) return Promise.reject(pluginError('PLUGIN_EXITED', '插件进程已退出'));
    this.readyPromise ??= this.spawn();
    return this.readyPromise;
  }

  async call(
    method: PluginCallMethod,
    payload: unknown,
    options: {
      invocationId: string;
      sessionId: string | null;
      sessionKind?: PluginSessionKind;
      projectRoot: string | null;
      agent?: PluginAgentSource;
      timeoutMs: number;
      /** 为 false 时不刷新空闲计时（例如被动 observe 事件），进行中仍不因空闲停进程 */
      touchIdle?: boolean;
      /** 本次调用结束后的空闲宽限；缺省用进程配置，不缩短已有更长宽限 */
      idleMs?: number;
    }
  ): Promise<unknown> {
    await this.ensureCallable();
    if (!this.child || this.stopping) throw pluginError('PLUGIN_EXITED', '插件进程已退出');
    const touchIdle = options.touchIdle !== false;
    const idleMs = options.idleMs ?? this.defaultIdleMs;
    if (touchIdle) {
      this.idleExpired = false;
      this.clearIdle();
    }
    const id = `m${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        this.post({ t: 'cancel', invocationId: options.invocationId });
        reject(pluginError('TIMEOUT', `插件调用超时（${options.timeoutMs}ms）`));
        this.onCallSettled(entry);
      }, options.timeoutMs);
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        invocationId: options.invocationId,
        touchIdle,
        idleMs,
      });
      this.post({
        t: 'call',
        id,
        method,
        payload,
        invocationId: options.invocationId,
        sessionId: options.sessionId,
        ...(options.sessionKind ? { sessionKind: options.sessionKind } : {}),
        projectRoot: options.projectRoot,
        ...(options.agent ? { agent: options.agent } : {}),
      });
    });
  }

  /** 主动 stop 后直接失败。只有空闲退出才等旧进程结束再拉起 */
  private async ensureCallable(): Promise<void> {
    if (this.closed) throw pluginError('PLUGIN_EXITED', '插件进程已退出');
    for (;;) {
      if (this.stopping) await this.stopWait;
      if (this.closed) throw pluginError('PLUGIN_EXITED', '插件进程已退出');
      await this.ready();
      if (this.closed) throw pluginError('PLUGIN_EXITED', '插件进程已退出');
      if (!this.stopping && this.child) return;
    }
  }

  /** 主动取消一次调用：通知插件并立即以 ABORTED 失败 */
  cancel(invocationId: string): void {
    let touched = false;
    let maxIdleMs = 0;
    for (const [id, entry] of this.pending) {
      if (entry.invocationId !== invocationId) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      if (entry.touchIdle) {
        touched = true;
        maxIdleMs = Math.max(maxIdleMs, entry.idleMs);
      }
      entry.reject(pluginError('ABORTED', '调用已取消'));
    }
    this.post({ t: 'cancel', invocationId });
    if (touched) this.onCallSettled({ touchIdle: true, idleMs: maxIdleMs });
    else if (this.pending.size === 0 && this.idleExpired)
      this.onCallSettled({ touchIdle: false, idleMs: 0 });
  }

  /** 服务主动停进程：退出后不再拉起 */
  stop(): void {
    this.closed = true;
    this.beginStop();
  }

  /** 只推给活着的进程；不拉起、不影响空闲计时 */
  notifyTurnEnd(sessionId: string): void {
    if (this.child && !this.stopping) this.post({ t: 'session-turn-end', sessionId });
  }

  /** 只推给活着的进程；终态之后重新计算空闲 */
  notifyAgentRun(runId: string, event: PluginAgentRunEvent): void {
    if (!this.child || this.stopping) return;
    this.post({ t: 'agent-run', runId, event });
    if (event.type === 'end') {
      this.idleExpired = false;
      this.idleDeadline = Date.now() + this.defaultIdleMs;
      this.armIdle(this.defaultIdleMs);
    }
  }

  /** 先发 shutdown，最多等 3 秒再 kill；再过 5 秒仍无 exit 则 SIGKILL 并结束等待 */
  private beginStop(): void {
    this.resetIdle();
    const child = this.child;
    if (!child || this.stopping) return;
    this.stopping = true;
    this.stopWait = new Promise((resolve) => {
      this.finishStop = resolve;
    });
    this.post({ t: 'shutdown' });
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
        this.readyPromise = null;
        this.resetIdle();
        for (const [id, entry] of this.pending) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(pluginError('PLUGIN_EXITED', '插件进程已退出'));
        }
        this.deps.onExit({ unexpected: false });
      }
      this.finishStop?.();
      this.finishStop = null;
    };
    killTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 进程已经退出
      }
    }, SHUTDOWN_GRACE_MS);
    forceTimer = setTimeout(() => {
      if (typeof child.pid === 'number') {
        try {
          process.kill(child.pid, 'SIGKILL');
        } catch {
          // 进程已经退出
        }
      }
      if (!settled) child.emit('exit');
      finish();
    }, SHUTDOWN_GRACE_MS + STOP_FORCE_MS);
    child.once('exit', finish);
  }

  /** 停进程并等到它退出；没有进程时立即完成 */
  whenStopped(): Promise<void> {
    if (!this.child) return Promise.resolve();
    if (!this.stopping) this.stop();
    return this.stopWait;
  }

  private post(message: MainToPluginHost): void {
    try {
      this.child?.postMessage(message);
    } catch {
      // 进程正在退出；exit 处理会统一回落挂起调用
    }
  }

  private spawn(): Promise<PluginRegistrations> {
    this.stopping = false;
    const child = this.deps.fork(this.deps.hostPath, [], {
      serviceName: `enso-plugin-${this.deps.init.pluginId}`,
      env: this.deps.env,
      stdio: 'pipe',
    });
    this.child = child;
    const log = (level: PluginLogLevel, message: string, source: PluginLogSource) =>
      this.deps.onLog?.(level, message, source);
    const flushOutput = [
      drainLines(child.stdout, (line) => log('info', line, 'stdout')),
      drainLines(child.stderr, (line) => log('warn', line, 'stderr')),
    ];
    if (this.deps.mirrorOutput) {
      child.stdout?.on('data', (chunk: Buffer | string) => process.stdout.write(chunk));
      child.stderr?.on('data', (chunk: Buffer | string) => process.stderr.write(chunk));
    }
    return new Promise<PluginRegistrations>((resolve, reject) => {
      let settled = false;
      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        log('warn', `加载失败：${message}`, 'lifecycle');
        reject(pluginError('PLUGIN_INIT_FAILED', message));
        this.beginStop();
      };
      const readyTimer = setTimeout(
        () => fail('插件加载超时'),
        this.deps.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
      );
      child.once('spawn', () => {
        log(
          'info',
          typeof child.pid === 'number' ? `进程已启动 pid=${child.pid}` : '进程已启动',
          'lifecycle'
        );
        this.post({ t: 'init', ...this.deps.init });
      });
      child.on('message', (raw: unknown) => {
        if (!isRecord(raw)) return;
        if (raw.t === 'ready' && !settled) {
          settled = true;
          clearTimeout(readyTimer);
          resolve(raw.registered as PluginRegistrations);
          this.idleExpired = false;
          this.idleDeadline = 0;
          this.armIdle(this.defaultIdleMs);
          return;
        }
        if (raw.t === 'init-error') {
          fail(typeof raw.message === 'string' ? raw.message : '插件加载失败');
          return;
        }
        this.onMessage(raw);
      });
      child.on('exit', (code?: unknown) => {
        if (this.child !== child) return;
        const unexpected = !this.stopping;
        for (const flush of flushOutput) flush();
        log(
          unexpected ? 'warn' : 'info',
          `进程${unexpected ? '意外' : ''}退出 code=${typeof code === 'number' ? code : '?'}`,
          'lifecycle'
        );
        this.child = null;
        this.readyPromise = null;
        this.resetIdle();
        for (const [id, entry] of this.pending) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(pluginError('PLUGIN_EXITED', '插件进程已退出'));
        }
        fail('插件进程在加载期间退出');
        this.deps.onExit({ unexpected });
      });
    });
  }

  private onMessage(message: Record<string, unknown>): void {
    if (message.t === 'log') {
      if (typeof message.message !== 'string') return;
      const level = LOG_LEVELS.includes(message.level) ? (message.level as PluginLogLevel) : 'info';
      this.deps.onLog?.(level, message.message, 'console');
      return;
    }
    if (message.t === 'res' && typeof message.id === 'string') {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok === true) entry.resolve(message.value);
      else {
        const error = isRecord(message.error) ? message.error : {};
        const failure: PluginError = pluginError(
          typeof error.code === 'string' ? error.code : 'PLUGIN_ERROR',
          typeof error.message === 'string' ? error.message : '插件调用失败',
          typeof error.userMessage === 'string' ? error.userMessage : undefined
        );
        if (error.expected === true) failure.expected = true;
        entry.reject(failure);
      }
      this.onCallSettled(entry);
      return;
    }
    if (message.t === 'call' && typeof message.id === 'string') {
      const id = message.id;
      const api = message.api;
      const invocationId =
        typeof message.invocationId === 'string' ? message.invocationId : undefined;
      if (!(PLUGIN_HOST_APIS as readonly unknown[]).includes(api)) {
        this.post({
          t: 'res',
          id,
          ok: false,
          error: { code: 'UNKNOWN_API', message: `未知宿主接口 ${String(api)}` },
        });
        return;
      }
      this.deps.handleHostCall(api as PluginHostApi, message.args, invocationId).then(
        (value) => this.post({ t: 'res', id, ok: true, value }),
        (error: unknown) =>
          this.post({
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
          })
      );
    }
  }

  private get defaultIdleMs(): number {
    return this.deps.idleMs ?? DEFAULT_IDLE_MS;
  }

  private onCallSettled(entry: Pick<Pending, 'touchIdle' | 'idleMs'>): void {
    if (entry.touchIdle) {
      this.idleExpired = false;
      this.idleDeadline = Math.max(this.idleDeadline, Date.now() + entry.idleMs);
      if (this.pending.size > 0) return;
      this.armIdle(Math.max(0, this.idleDeadline - Date.now()));
      return;
    }
    if (this.pending.size > 0 || !this.idleExpired) return;
    this.idleExpired = false;
    if (this.deps.resident || !this.child || this.stopping) return;
    if (this.deps.busy?.()) {
      this.armIdle(this.defaultIdleMs);
      return;
    }
    this.beginStop();
  }

  private armIdle(delayMs = this.defaultIdleMs): void {
    this.clearIdle();
    if (this.deps.resident || this.pending.size > 0 || !this.child || this.stopping) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.deps.resident || !this.child || this.stopping) return;
      if (this.pending.size > 0) {
        this.idleExpired = true;
        return;
      }
      if (this.deps.busy?.()) {
        this.armIdle(this.defaultIdleMs);
        return;
      }
      this.beginStop();
    }, delayMs);
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private resetIdle(): void {
    this.clearIdle();
    this.idleDeadline = 0;
    this.idleExpired = false;
  }
}

/** 一直读走输出（管道写满会卡住子进程），按行交出；返回的 flush 交出最后不完整的一行 */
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
