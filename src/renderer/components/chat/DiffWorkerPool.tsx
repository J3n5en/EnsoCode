import { WorkerPoolContext } from '@pierre/diffs/react';
import { type WorkerInitializationRenderOptions, WorkerPoolManager } from '@pierre/diffs/worker';
import DiffWorker from '@pierre/diffs/worker/worker.js?worker';
import { type ReactNode, useEffect, useState } from 'react';
import { CODE_THEME, LANGS } from './codeHighlighter';

/** 高亮 worker 池空闲后自动终止的超时时间（5 分钟），释放后台 worker 与 Shiki 语法表内存 */
export const DIFF_WORKER_IDLE_MS = 5 * 60_000;

// shiki 的 JS 正则引擎同步高亮 100 KB 源码要 2s+；放 worker 里主线程才不被卡住。
// 没挂这个 provider 的 CodeView/FileDiff 会退回主线程高亮。
const POOL_OPTIONS = { workerFactory: () => new DiffWorker(), poolSize: 1 };
const HIGHLIGHTER_OPTIONS: WorkerInitializationRenderOptions = {
  theme: CODE_THEME,
  langs: [...LANGS],
  preferredHighlighter: 'shiki-js',
};

export interface LazyIdleWorkerPool {
  proxy: WorkerPoolManager;
  dispose: () => void;
  /** 仅供测试检查当前是否已懒初始化底层池 */
  getPool: () => WorkerPoolManager | undefined;
}

/**
 * 惰性创建 + 空闲自动终止的 WorkerPoolManager 代理：
 * - 启动阶段不创建 WorkerPoolManager / DiffWorker，直到首个 diff/源码视图真正访问池方法；
 * - 每次调用重置空闲定时器，空闲满 idleMs 且无在途/排队任务时 terminate() 释放 worker 内存，
 *   后续再有渲染任务时 WorkerPoolManager 会自动按需重新初始化。
 */
export function createLazyIdleWorkerPool(
  factory: () => WorkerPoolManager,
  idleMs = DIFF_WORKER_IDLE_MS
): LazyIdleWorkerPool {
  let pool: WorkerPoolManager | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const scheduleIdleTerminate = () => {
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!pool) return;
      const stats = pool.getStats();
      if (stats.activeTasks > 0 || stats.queuedTasks > 0) {
        scheduleIdleTerminate();
        return;
      }
      pool.terminate();
    }, idleMs);
  };

  const ensurePool = (): WorkerPoolManager => {
    if (!pool) pool = factory();
    scheduleIdleTerminate();
    return pool;
  };

  const proxy = new Proxy({} as WorkerPoolManager, {
    get(_target, prop) {
      if (prop === 'then') return undefined;
      const target = ensurePool();
      const value = Reflect.get(target, prop, target);
      if (typeof value === 'function') {
        return (...args: unknown[]) => {
          if (prop === 'terminate') clearIdleTimer();
          else scheduleIdleTerminate();
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
  });

  const dispose = () => {
    clearIdleTimer();
    pool?.terminate();
    pool = undefined;
  };

  return {
    proxy,
    dispose,
    getPool: () => pool,
  };
}

export function DiffWorkerPool({ children }: { children: ReactNode }) {
  const [handle] = useState<LazyIdleWorkerPool | null>(() =>
    typeof Worker === 'undefined'
      ? null
      : createLazyIdleWorkerPool(() => new WorkerPoolManager(POOL_OPTIONS, HIGHLIGHTER_OPTIONS))
  );

  useEffect(() => () => handle?.dispose(), [handle]);

  return <WorkerPoolContext.Provider value={handle?.proxy}>{children}</WorkerPoolContext.Provider>;
}
