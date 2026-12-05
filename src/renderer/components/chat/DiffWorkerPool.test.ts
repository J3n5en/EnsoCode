import type { WorkerPoolManager } from '@pierre/diffs/worker';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pierre/diffs/worker/worker.js?worker', () => ({
  default: class FakeDiffWorker {},
}));

import { createLazyIdleWorkerPool, DIFF_WORKER_IDLE_MS } from './DiffWorkerPool';

function makeFakePool(stats = { activeTasks: 0, queuedTasks: 0 }) {
  const state = { ...stats };
  return {
    state,
    pool: {
      isWorkingPool: vi.fn(() => true),
      getStats: vi.fn(() => ({ ...state })),
      terminate: vi.fn(),
    } as unknown as WorkerPoolManager,
  };
}

describe('createLazyIdleWorkerPool', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not construct the worker pool until first property access', () => {
    const fake = makeFakePool();
    const factory = vi.fn(() => fake.pool);
    const handle = createLazyIdleWorkerPool(factory, DIFF_WORKER_IDLE_MS);

    expect(factory).not.toHaveBeenCalled();
    expect(handle.getPool()).toBeUndefined();

    expect(handle.proxy.isWorkingPool()).toBe(true);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(handle.getPool()).toBe(fake.pool);

    handle.dispose();
  });

  it('terminates idle workers after the idle timeout and resets timer on activity', () => {
    const fake = makeFakePool();
    const handle = createLazyIdleWorkerPool(() => fake.pool, 10_000);

    handle.proxy.isWorkingPool();
    vi.advanceTimersByTime(6_000);
    expect(fake.pool.terminate).not.toHaveBeenCalled();

    // Activity resets the idle timer
    handle.proxy.isWorkingPool();
    vi.advanceTimersByTime(6_000);
    expect(fake.pool.terminate).not.toHaveBeenCalled();

    vi.advanceTimersByTime(4_000);
    expect(fake.pool.terminate).toHaveBeenCalledTimes(1);

    handle.dispose();
  });

  it('defers termination while tasks are active or queued', () => {
    const fake = makeFakePool({ activeTasks: 1, queuedTasks: 0 });
    const handle = createLazyIdleWorkerPool(() => fake.pool, 5_000);

    handle.proxy.isWorkingPool();
    vi.advanceTimersByTime(5_000);
    expect(fake.pool.terminate).not.toHaveBeenCalled();

    fake.state.activeTasks = 0;
    vi.advanceTimersByTime(5_000);
    expect(fake.pool.terminate).toHaveBeenCalledTimes(1);

    handle.dispose();
  });
});
