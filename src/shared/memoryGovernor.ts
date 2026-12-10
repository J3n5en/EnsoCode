export type MemorySweepLevel = 'idle' | 'pressure';

export type MemorySweepCallback = (() => number) | (() => void);

export interface MemoryGovernorHandler {
  /** 周期 Idle 轻清扫回调；可选返回本次回收的条目/单元数 */
  onIdle?: MemorySweepCallback;
  /** 堆内存净增超过阈值时的 Pressure 级回收回调；可选返回本次回收的条目/单元数 */
  onPressure?: MemorySweepCallback;
}

export interface MemoryGovernorHandlerResult {
  name: string;
  reclaimed: number;
  error?: string;
}

export interface MemorySweepReport {
  level: MemorySweepLevel;
  triggeredAt: number;
  durationMs: number;
  heapBefore: number;
  heapAfter: number;
  heapDelta: number;
  baselineHeap: number;
  invoked: number;
  succeeded: number;
  failed: number;
  reclaimed: number;
  results: MemoryGovernorHandlerResult[];
}

export interface MemoryGovernorStats {
  running: boolean;
  registeredCount: number;
  registeredNames: string[];
  baselineHeap: number;
  lastHeapUsed: number;
  idleSweepCount: number;
  pressureSweepCount: number;
  totalReclaimed: number;
  totalFailures: number;
  lastIdleAt: number | null;
  lastPressureAt: number | null;
  lastReport: MemorySweepReport | null;
}

export interface MemoryGovernorOptions {
  /** 周期 Idle 轻清扫间隔（毫秒），默认 60_000 */
  idleIntervalMs?: number;
  /** Pressure 触发阈值：当前 heapUsed 相对基线净增达到该字节数时触发，默认 64 MiB */
  pressureDeltaBytes?: number;
  /** Pressure 触发后的冷却期（毫秒），默认 30_000 */
  pressureCooldownMs?: number;
  /** 读取当前进程 heapUsed（字节） */
  readHeapUsed?: () => number;
  /** 时间源（毫秒），默认 Date.now */
  now?: () => number;
  /** 每次清扫完成后的结构化报告回调 */
  onSweep?: (report: MemorySweepReport) => void;
  /** 单个回收回调抛错时的通知（不阻断其余回调） */
  onError?: (name: string, level: MemorySweepLevel, error: unknown) => void;
}

export interface MemoryGovernor {
  register(name: string, handler: MemoryGovernorHandler): () => void;
  subscribe(listener: (report: MemorySweepReport) => void): () => void;
  start(): void;
  stop(): void;
  sweep(level: MemorySweepLevel): MemorySweepReport;
  observe(heapUsed?: number): MemorySweepReport | null;
  resetBaseline(heapUsed?: number): void;
  stats(): MemoryGovernorStats;
}

export const DEFAULT_IDLE_INTERVAL_MS = 60_000;
export const DEFAULT_PRESSURE_DELTA_BYTES = 64 * 1024 * 1024;
export const DEFAULT_PRESSURE_COOLDOWN_MS = 30_000;

interface RegisteredEntry {
  name: string;
  handler: MemoryGovernorHandler;
}

function defaultReadHeapUsed(): number {
  const proc = (globalThis as { process?: { memoryUsage?: () => { heapUsed?: number } } }).process;
  if (typeof proc?.memoryUsage !== 'function') return 0;
  try {
    const used = proc.memoryUsage().heapUsed;
    return typeof used === 'number' && Number.isFinite(used) && used > 0 ? used : 0;
  } catch {
    return 0;
  }
}

function sanitizeBytes(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function sanitizePositive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function sanitizeNonNegative(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function formatError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

/**
 * 统一两级内存治理器（借鉴 Sailry internal/memory/governor.go）：
 * - Level 1 (idle)：按周期执行轻清扫，释放过期/低价值缓存。
 * - Level 2 (pressure)：观测 heapUsed 相对活跃堆基线的净增，超过阈值且不在冷却期时触发降压回收。
 */
export function createMemoryGovernor(options: MemoryGovernorOptions = {}): MemoryGovernor {
  const idleIntervalMs = sanitizePositive(options.idleIntervalMs, DEFAULT_IDLE_INTERVAL_MS);
  const pressureDeltaBytes = sanitizePositive(
    options.pressureDeltaBytes,
    DEFAULT_PRESSURE_DELTA_BYTES
  );
  const pressureCooldownMs = sanitizeNonNegative(
    options.pressureCooldownMs,
    DEFAULT_PRESSURE_COOLDOWN_MS
  );
  const hasCustomReader = typeof options.readHeapUsed === 'function';
  const readHeapUsed = options.readHeapUsed ?? defaultReadHeapUsed;
  const now = options.now ?? Date.now;

  const safeReadHeap = (): number => {
    try {
      return sanitizeBytes(readHeapUsed());
    } catch {
      return 0;
    }
  };

  const entries = new Map<symbol, RegisteredEntry>();
  const listeners = new Set<(report: MemorySweepReport) => void>();

  let timer: ReturnType<typeof setInterval> | null = null;
  let baselineHeap = safeReadHeap();
  let lastHeapUsed = baselineHeap;
  let idleSweepCount = 0;
  let pressureSweepCount = 0;
  let totalReclaimed = 0;
  let totalFailures = 0;
  let lastIdleAt: number | null = null;
  let lastPressureAt: number | null = null;
  let lastReport: MemorySweepReport | null = null;
  let inSweep = false;

  const notifySweep = (report: MemorySweepReport): void => {
    if (options.onSweep) {
      try {
        options.onSweep(report);
      } catch {
        // 观测钩子异常不影响治理主流程
      }
    }
    const listenerSnapshot = [...listeners];
    for (const listener of listenerSnapshot) {
      try {
        listener(report);
      } catch {
        // 单个订阅者异常不影响其他订阅者
      }
    }
  };

  const executeSweep = (
    level: MemorySweepLevel,
    context?: { heapBefore: number; baselineAtTrigger: number; explicitHeap: boolean }
  ): MemorySweepReport => {
    const triggeredAt = now();
    const heapBefore = context ? context.heapBefore : safeReadHeap();
    const baselineAtTrigger = context ? context.baselineAtTrigger : baselineHeap;
    const heapDelta = Math.max(0, heapBefore - baselineAtTrigger);

    if (level === 'idle') {
      idleSweepCount += 1;
      lastIdleAt = triggeredAt;
    } else {
      pressureSweepCount += 1;
      lastPressureAt = triggeredAt;
    }

    // 在集合快照外执行回调，避免回调内增删注册造成并发修改或锁重入
    const snapshot = [...entries.values()];
    const results: MemoryGovernorHandlerResult[] = [];
    let invoked = 0;
    let succeeded = 0;
    let failed = 0;
    let reclaimed = 0;

    inSweep = true;
    try {
      for (const entry of snapshot) {
        const fn = level === 'idle' ? entry.handler.onIdle : entry.handler.onPressure;
        if (typeof fn !== 'function') continue;
        invoked += 1;
        try {
          const count = fn();
          const normalized =
            typeof count === 'number' && Number.isFinite(count) && count > 0 ? count : 0;
          reclaimed += normalized;
          succeeded += 1;
          results.push({ name: entry.name, reclaimed: normalized });
        } catch (error) {
          failed += 1;
          results.push({ name: entry.name, reclaimed: 0, error: formatError(error) });
          if (options.onError) {
            try {
              options.onError(entry.name, level, error);
            } catch {
              // 错误钩子异常不中断其余回收回调
            }
          }
        }
      }
    } finally {
      inSweep = false;
    }

    const heapAfter = context?.explicitHeap && !hasCustomReader ? heapBefore : safeReadHeap();
    lastHeapUsed = heapAfter;
    if (level === 'pressure') {
      baselineHeap = heapAfter;
    } else if (heapAfter < baselineHeap) {
      baselineHeap = heapAfter;
    }

    totalReclaimed += reclaimed;
    totalFailures += failed;

    const report: MemorySweepReport = {
      level,
      triggeredAt,
      durationMs: Math.max(0, now() - triggeredAt),
      heapBefore,
      heapAfter,
      heapDelta,
      baselineHeap,
      invoked,
      succeeded,
      failed,
      reclaimed,
      results,
    };
    lastReport = report;
    notifySweep(report);
    return report;
  };

  const observe = (heapUsed?: number): MemorySweepReport | null => {
    const explicitHeap = heapUsed !== undefined;
    const currentHeap = explicitHeap ? sanitizeBytes(heapUsed) : safeReadHeap();
    lastHeapUsed = currentHeap;

    if (currentHeap < baselineHeap) {
      baselineHeap = currentHeap;
      return null;
    }

    if (inSweep) return null;

    const netDelta = currentHeap - baselineHeap;
    if (netDelta < pressureDeltaBytes) return null;

    const currentTime = now();
    if (lastPressureAt !== null && currentTime - lastPressureAt < pressureCooldownMs) {
      return null;
    }

    return executeSweep('pressure', {
      heapBefore: currentHeap,
      baselineAtTrigger: baselineHeap,
      explicitHeap,
    });
  };

  const start = (): void => {
    if (timer !== null) return;
    timer = setInterval(() => {
      executeSweep('idle');
      observe();
    }, idleIntervalMs);
    timer.unref?.();
  };

  const stop = (): void => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };

  return {
    register(name: string, handler: MemoryGovernorHandler): () => void {
      const token = Symbol(name);
      entries.set(token, { name, handler });
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        entries.delete(token);
      };
    },
    subscribe(listener: (report: MemorySweepReport) => void): () => void {
      listeners.add(listener);
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        listeners.delete(listener);
      };
    },
    start,
    stop,
    sweep(level: MemorySweepLevel): MemorySweepReport {
      return executeSweep(level);
    },
    observe,
    resetBaseline(heapUsed?: number): void {
      const next = heapUsed !== undefined ? sanitizeBytes(heapUsed) : safeReadHeap();
      baselineHeap = next;
      lastHeapUsed = next;
    },
    stats(): MemoryGovernorStats {
      return {
        running: timer !== null,
        registeredCount: entries.size,
        registeredNames: [...entries.values()].map((e) => e.name),
        baselineHeap,
        lastHeapUsed,
        idleSweepCount,
        pressureSweepCount,
        totalReclaimed,
        totalFailures,
        lastIdleAt,
        lastPressureAt,
        lastReport,
      };
    },
  };
}

let defaultGovernor: MemoryGovernor | null = null;

/** 当前进程共享的默认 MemoryGovernor（按需懒初始化） */
export function getMemoryGovernor(): MemoryGovernor {
  defaultGovernor ??= createMemoryGovernor();
  return defaultGovernor;
}
