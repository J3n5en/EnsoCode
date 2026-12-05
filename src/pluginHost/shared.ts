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
import { type HostProcess, type HostTransport, runPluginHost } from './host';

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

const formatLogArg = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack ?? String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};

/** 共享宿主进程内按 AsyncLocalStorage 归属 console 输出到对应插件，无归属则记为宿主日志 */
export function captureSharedConsole(
  target: Pick<Console, 'log' | 'info' | 'warn' | 'error' | 'debug'>,
  scope: AsyncLocalStorage<string>,
  send: (message: SharedPluginHostToMain) => void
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
      const pluginId = scope.getStore();
      if (pluginId) {
        send({ t: 'mux', pluginId, frame: { t: 'log', level, message } });
      } else {
        send({ t: 'host-log', level, message });
      }
    };
  }
}

interface SlotHandle {
  deliver(frame: MainToPluginHost): void;
  done: Promise<void>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * 共享插件宿主：同一进程内按 pluginId 多路复用多个 runPluginHost 槽位，
 * 每个槽位独立 init / call / cancel / shutdown 与子进程分桶，互不干扰。
 */
export function runSharedPluginHost(
  transport: SharedHostTransport,
  scope = new AsyncLocalStorage<string>()
): void {
  installChildProcessHooks();
  beginChildTracking();
  setChildTrackingScopeResolver(() => scope.getStore());

  const slots = new Map<string, SlotHandle>();
  let hostShuttingDown = false;

  const createSlot = (pluginId: string): SlotHandle => {
    let messageHandler: ((message: unknown) => void) | null = null;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    let exited = false;
    const slot: SlotHandle = {
      deliver: (frame) => {
        if (!exited) messageHandler?.(frame);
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
        if (exited) return;
        exited = true;
        if (slots.get(pluginId) === slot) slots.delete(pluginId);
        transport.send({ t: 'mux', pluginId, frame: { t: 'exited' } });
        resolveDone();
      },
    };
    slots.set(pluginId, slot);
    runPluginHost(slotTransport, {
      shared: true,
      runInScope: (fn) => scope.run(pluginId, fn),
      killChildren: () => killTrackedChildrenFor(pluginId),
    });
    return slot;
  };

  const shutdownHost = async (): Promise<void> => {
    if (hostShuttingDown) return;
    hostShuttingDown = true;
    const active = [...slots.values()];
    for (const slot of active) slot.deliver({ t: 'shutdown' });
    await Promise.race([
      Promise.allSettled(active.map((slot) => slot.done)),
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
}
