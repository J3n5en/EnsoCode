import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  MainToPluginHost,
  MainToSharedPluginHost,
  PluginHostToMain,
  PluginLogLevel,
  SharedPluginHostToMain,
} from '@shared/extensionPlugins/protocol';
import {
  beginChildTracking,
  installChildProcessHooks,
  killTrackedChildren,
  killTrackedChildrenFor,
  setChildTrackingScopeResolver,
} from './children';
import {
  type HostProcess,
  type HostTransport,
  type PluginHostControl,
  runPluginHost,
} from './host';

export interface SharedHostTransport {
  send(message: SharedPluginHostToMain): void;
  onMessage(handler: (message: unknown) => void): void;
  exit?(code: number): void;
}

export function createSharedProcessTransport(proc: HostProcess): SharedHostTransport {
  const parentPort = proc.parentPort;
  return {
    send: (message) => {
      if (parentPort) parentPort.postMessage(message);
      else proc.send?.(message);
    },
    onMessage: (handler) => {
      if (parentPort) parentPort.on('message', (event: { data: unknown }) => handler(event.data));
      else proc.on('message', handler);
    },
    exit: (code) => proc.exit(code),
  };
}

const MAX_LOG_CHARS = 8 * 1024;
const HOST_SHUTDOWN_MS = 2_500;
const CRASH_DEACTIVATE_MS = 500;

const generationKey = (pluginId: string, generation: number): string =>
  `${pluginId}\0${generation}`;

const pluginIdFromScope = (scopeKey: string): string => {
  const sep = scopeKey.indexOf('\0');
  return sep === -1 ? scopeKey : scopeKey.slice(0, sep);
};

const formatLogArg = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack ?? String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};

/** 共享宿主进程内按 AsyncLocalStorage 归属 console 输出；活跃世代发 mux，已退出世代改发 host-log */
export function captureSharedConsole(
  target: Pick<Console, 'log' | 'info' | 'warn' | 'error' | 'debug'>,
  scope: AsyncLocalStorage<string>,
  send: (message: SharedPluginHostToMain) => void,
  isGenerationActive?: (scopeKey: string) => boolean
): void {
  const levels: Record<'log' | 'info' | 'warn' | 'error' | 'debug', PluginLogLevel> = {
    log: 'info',
    info: 'info',
    debug: 'info',
    warn: 'warn',
    error: 'error',
  };
  for (const [method, level] of Object.entries(levels) as [keyof typeof levels, PluginLogLevel][]) {
    target[method] = (...args: unknown[]) => {
      const message = args.map(formatLogArg).join(' ').slice(0, MAX_LOG_CHARS);
      const scopeKey = scope.getStore();
      if (!scopeKey) {
        send({ t: 'host-log', level, message });
        return;
      }
      const pluginId = pluginIdFromScope(scopeKey);
      if (isGenerationActive && !isGenerationActive(scopeKey)) {
        send({ t: 'host-log', level, message: `${pluginId}: ${message}` });
      } else {
        send({ t: 'mux', pluginId, frame: { t: 'log', level, message } });
      }
    };
  }
}

interface SlotHandle {
  readonly pluginId: string;
  readonly generationId: string;
  deliver(frame: MainToPluginHost): void;
  crash(message: string): void;
  done: Promise<void>;
}

export interface SharedPluginHostControl {
  /** 未捕获异常归属到某个槽位时只结束该槽位并返回 true；归属不到返回 false，由调用方整体退出 */
  failCurrentSlot(error: unknown): boolean;
  /** 按当前作用域归属日志；活跃世代发 mux，已退出旧世代改发 host-log 带插件 id */
  logCurrentSlot(level: PluginLogLevel, message: string): void;
  /** 检查作用域对应的世代是否仍处于活跃状态 */
  isGenerationActive(scopeKey: string): boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * 共享插件宿主：同一进程内按 pluginId 多路复用多个 runPluginHost 槽位，
 * 每个槽位以独立世代 id 隔离作用域、子进程分桶与异常归属，互不干扰。
 */
export function runSharedPluginHost(
  transport: SharedHostTransport,
  scope = new AsyncLocalStorage<string>()
): SharedPluginHostControl {
  installChildProcessHooks();
  beginChildTracking();
  setChildTrackingScopeResolver(() => scope.getStore());

  const slots = new Map<string, SlotHandle>();
  const activeGenerations = new Map<string, SlotHandle>();
  const pendingCleanup = new Set<Promise<void>>();
  let nextGeneration = 0;
  let hostShuttingDown = false;

  const createSlot = (pluginId: string): SlotHandle => {
    const generationId = generationKey(pluginId, ++nextGeneration);
    let messageHandler: ((message: unknown) => void) | null = null;
    let hostCtrl!: PluginHostControl;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    let crashing = false;
    let exited = false;
    const detachRoutes = () => {
      if (slots.get(pluginId) === slot) slots.delete(pluginId);
      activeGenerations.delete(generationId);
    };
    const finish = (unexpected: boolean) => {
      if (exited) return;
      exited = true;
      detachRoutes();
      transport.send({
        t: 'mux',
        pluginId,
        frame: unexpected ? { t: 'exited', unexpected: true } : { t: 'exited' },
      });
      resolveDone();
    };
    const slot: SlotHandle = {
      pluginId,
      generationId,
      deliver: (frame) => {
        if (!exited && !crashing) messageHandler?.(frame);
      },
      crash: (message) => {
        if (exited || crashing) return;
        crashing = true;
        detachRoutes();
        transport.send({ t: 'mux', pluginId, frame: { t: 'log', level: 'error', message } });
        const cleanup = (async () => {
          try {
            await hostCtrl.runDeactivate(CRASH_DEACTIVATE_MS);
          } finally {
            killTrackedChildrenFor(generationId);
            finish(true);
          }
        })();
        pendingCleanup.add(cleanup);
        void cleanup.finally(() => pendingCleanup.delete(cleanup));
      },
      done,
    };
    const slotTransport: HostTransport = {
      send: (frame: PluginHostToMain) => {
        if (exited) return;
        transport.send({ t: 'mux', pluginId, frame });
      },
      onMessage: (handler) => {
        messageHandler = handler;
      },
      exit: () => {
        if (!crashing) finish(false);
      },
    };
    slots.set(pluginId, slot);
    activeGenerations.set(generationId, slot);
    hostCtrl = runPluginHost(slotTransport, {
      shared: true,
      runInScope: (fn) => scope.run(generationId, fn),
      killChildren: () => killTrackedChildrenFor(generationId),
    });
    return slot;
  };

  const shutdownHost = async (): Promise<void> => {
    if (hostShuttingDown) return;
    hostShuttingDown = true;
    const active = [...slots.values()];
    for (const slot of active) slot.deliver({ t: 'shutdown' });
    await Promise.race([
      Promise.allSettled([...active.map((slot) => slot.done), ...pendingCleanup]),
      new Promise<void>((resolve) => setTimeout(resolve, HOST_SHUTDOWN_MS)),
    ]);
    killTrackedChildren();
    setChildTrackingScopeResolver(null);
    transport.exit?.(0);
  };

  transport.onMessage((raw) => {
    if (!isRecord(raw)) return;
    const message = raw as MainToSharedPluginHost;
    if (message.t === 'host-shutdown') {
      void shutdownHost();
      return;
    }
    if (message.t !== 'mux' || typeof message.pluginId !== 'string' || !isRecord(message.frame))
      return;
    if (hostShuttingDown) return;
    const { pluginId, frame } = message;
    if (frame.t === 'init') {
      const existing = slots.get(pluginId);
      if (existing) {
        // 同 id 已有旧槽位未退完：新槽位直接顶替路由表，旧槽位收尾不再覆盖新槽位
        existing.deliver({ t: 'shutdown' });
      }
      const slot = createSlot(pluginId);
      slot.deliver(frame);
      return;
    }
    slots.get(pluginId)?.deliver(frame);
  });

  const isGenerationActive = (scopeKey: string): boolean => activeGenerations.has(scopeKey);

  return {
    failCurrentSlot: (error) => {
      const scopeKey = scope.getStore();
      if (!scopeKey) return false;
      const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
      const slot = activeGenerations.get(scopeKey);
      if (slot) slot.crash(message);
      // 已退出或正在收尾的旧世代遗留异常：不打扰活跃新实例，改记宿主日志并带插件 id
      else
        transport.send({
          t: 'host-log',
          level: 'error',
          message: `${pluginIdFromScope(scopeKey)}: ${message}`,
        });
      return true;
    },
    logCurrentSlot: (level, message) => {
      const scopeKey = scope.getStore();
      if (!scopeKey) {
        transport.send({ t: 'host-log', level, message });
        return;
      }
      const slot = activeGenerations.get(scopeKey);
      if (slot)
        transport.send({ t: 'mux', pluginId: slot.pluginId, frame: { t: 'log', level, message } });
      else
        transport.send({
          t: 'host-log',
          level,
          message: `${pluginIdFromScope(scopeKey)}: ${message}`,
        });
    },
    isGenerationActive,
  };
}
