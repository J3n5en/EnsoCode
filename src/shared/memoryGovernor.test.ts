import { describe, expect, it, vi } from 'vitest';
import {
  createMemoryGovernor,
  DEFAULT_IDLE_INTERVAL_MS,
  getMemoryGovernor,
  type MemorySweepReport,
} from './memoryGovernor';

const MB = 1024 * 1024;

describe('createMemoryGovernor', () => {
  it('register 返回幂等 unregister，重名注册互不误删', () => {
    const gov = createMemoryGovernor({ readHeapUsed: () => 10 * MB });
    const first = vi.fn(() => 1);
    const second = vi.fn(() => 2);

    const unregisterFirst = gov.register('cache', { onIdle: first });
    const unregisterSecond = gov.register('cache', { onIdle: second });
    expect(gov.stats().registeredCount).toBe(2);

    unregisterFirst();
    unregisterFirst(); // 幂等
    expect(gov.stats().registeredCount).toBe(1);

    const report = gov.sweep('idle');
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(report.reclaimed).toBe(2);

    unregisterSecond();
    expect(gov.stats().registeredCount).toBe(0);
  });

  it('周期触发 Idle 轻清扫，且 start/stop 幂等', () => {
    vi.useFakeTimers();
    try {
      let heap = 20 * MB;
      const onIdle = vi.fn(() => 3);
      const onPressure = vi.fn(() => 5);
      const gov = createMemoryGovernor({
        idleIntervalMs: 5_000,
        pressureDeltaBytes: 50 * MB,
        readHeapUsed: () => heap,
        now: () => Date.now(),
      });
      gov.register('memo', { onIdle, onPressure });

      gov.start();
      gov.start(); // 幂等，不会起第二个定时器
      expect(gov.stats().running).toBe(true);

      vi.advanceTimersByTime(5_000);
      expect(onIdle).toHaveBeenCalledTimes(1);
      expect(onPressure).not.toHaveBeenCalled();
      expect(gov.stats().idleSweepCount).toBe(1);
      expect(gov.stats().totalReclaimed).toBe(3);

      // 堆净增超阈值后，下一轮周期也会自动观测并触发 pressure
      heap = 80 * MB;
      vi.advanceTimersByTime(5_000);
      expect(onIdle).toHaveBeenCalledTimes(2);
      expect(onPressure).toHaveBeenCalledTimes(1);
      expect(gov.stats().pressureSweepCount).toBe(1);

      gov.stop();
      gov.stop(); // 幂等
      expect(gov.stats().running).toBe(false);

      vi.advanceTimersByTime(10_000);
      expect(onIdle).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('基于 heapUsed 相对基线的净增触发 Pressure，并遵守基线下移与冷却期', () => {
    let now = 1_000;
    let heap = 100 * MB;
    const onPressure = vi.fn(() => {
      // 模拟回收后堆降到 90MB
      heap = 90 * MB;
      return 4;
    });

    const gov = createMemoryGovernor({
      pressureDeltaBytes: 32 * MB,
      pressureCooldownMs: 10_000,
      readHeapUsed: () => heap,
      now: () => now,
    });
    gov.register('cache', { onPressure });

    // GC 导致堆下降：基线下移到 60MB，不触发 pressure
    heap = 60 * MB;
    expect(gov.observe()).toBeNull();
    expect(gov.stats().baselineHeap).toBe(60 * MB);

    // 净增 31MB < 32MB，不触发
    heap = 91 * MB;
    expect(gov.observe()).toBeNull();
    expect(onPressure).not.toHaveBeenCalled();

    // 净增 32MB >= 32MB，触发 pressure，回收后基线更新为 90MB
    heap = 92 * MB;
    const firstReport = gov.observe();
    expect(firstReport).not.toBeNull();
    expect(firstReport?.level).toBe('pressure');
    expect(firstReport?.heapBefore).toBe(92 * MB);
    expect(firstReport?.heapAfter).toBe(90 * MB);
    expect(firstReport?.heapDelta).toBe(32 * MB);
    expect(firstReport?.baselineHeap).toBe(90 * MB);
    expect(firstReport?.reclaimed).toBe(4);
    expect(onPressure).toHaveBeenCalledTimes(1);

    // 冷却期内（5s < 10s）即使净增超过阈值也不触发
    now += 5_000;
    heap = 140 * MB;
    expect(gov.observe()).toBeNull();
    expect(onPressure).toHaveBeenCalledTimes(1);

    // 冷却期结束后触发第二次
    now += 5_000;
    const secondReport = gov.observe();
    expect(secondReport).not.toBeNull();
    expect(secondReport?.level).toBe('pressure');
    expect(onPressure).toHaveBeenCalledTimes(2);
    expect(gov.stats().pressureSweepCount).toBe(2);
  });

  it('支持显式传入 heapUsed 驱动 observe', () => {
    let now = 0;
    const onPressure = vi.fn(() => 2);
    const gov = createMemoryGovernor({
      pressureDeltaBytes: 10 * MB,
      pressureCooldownMs: 1_000,
      now: () => now,
    });
    gov.register('cache', { onPressure });
    gov.resetBaseline(20 * MB);

    expect(gov.observe(29 * MB)).toBeNull();
    const report = gov.observe(30 * MB);
    expect(report?.level).toBe('pressure');
    expect(report?.heapDelta).toBe(10 * MB);
    expect(onPressure).toHaveBeenCalledTimes(1);

    // 冷却期后未再净增 10MB 不触发
    now += 2_000;
    expect(gov.observe(35 * MB)).toBeNull();
    expect(onPressure).toHaveBeenCalledTimes(1);
  });

  it('回调在集合快照外执行，单个回调抛错不阻断其余回调并输出结构化统计', () => {
    const order: string[] = [];
    const errors: Array<{ name: string; level: string; message: string }> = [];
    const reports: MemorySweepReport[] = [];

    const gov = createMemoryGovernor({
      readHeapUsed: () => 50 * MB,
      onError: (name, level, err) => {
        errors.push({ name, level, message: err instanceof Error ? err.message : String(err) });
      },
      onSweep: (report) => {
        reports.push(report);
      },
    });

    const lateHandler = vi.fn(() => 99);
    let unregisterSelf: () => void = () => undefined;

    unregisterSelf = gov.register('mutator', {
      onPressure: () => {
        order.push('mutator');
        unregisterSelf();
        gov.register('added-during-sweep', { onPressure: lateHandler });
        return 1;
      },
    });

    gov.register('broken', {
      onPressure: () => {
        order.push('broken');
        throw new Error('sweep failed');
      },
    });

    gov.register('healthy', {
      onPressure: () => {
        order.push('healthy');
        return 7;
      },
    });

    // 只注册 onIdle 的 handler 在 pressure 时跳过
    gov.register('idle-only', {
      onIdle: () => 10,
    });

    const subscribed: MemorySweepReport[] = [];
    const unsub = gov.subscribe((r) => subscribed.push(r));

    const report = gov.sweep('pressure');

    expect(order).toEqual(['mutator', 'broken', 'healthy']);
    // 快照外执行：sweep 过程中新注册的 handler 不在本次 sweep 中执行
    expect(lateHandler).not.toHaveBeenCalled();
    expect(report.invoked).toBe(3);
    expect(report.succeeded).toBe(2);
    expect(report.failed).toBe(1);
    expect(report.reclaimed).toBe(8);
    expect(report.results).toEqual([
      { name: 'mutator', reclaimed: 1 },
      { name: 'broken', reclaimed: 0, error: 'sweep failed' },
      { name: 'healthy', reclaimed: 7 },
    ]);
    expect(errors).toEqual([{ name: 'broken', level: 'pressure', message: 'sweep failed' }]);
    expect(reports).toHaveLength(1);
    expect(subscribed).toHaveLength(1);

    const stats = gov.stats();
    expect(stats.totalReclaimed).toBe(8);
    expect(stats.totalFailures).toBe(1);
    expect(stats.registeredNames).toEqual(['broken', 'healthy', 'idle-only', 'added-during-sweep']);

    unsub();
    gov.sweep('pressure');
    expect(lateHandler).toHaveBeenCalledTimes(1);
    expect(subscribed).toHaveLength(1);
  });

  it('非法配置参数回退到安全默认值，默认单例返回同一实例', () => {
    const gov = createMemoryGovernor({
      idleIntervalMs: -1,
      pressureDeltaBytes: 0,
      pressureCooldownMs: Number.NaN,
      readHeapUsed: () => Number.NaN,
    });
    expect(gov.stats().baselineHeap).toBe(0);
    expect(DEFAULT_IDLE_INTERVAL_MS).toBe(60_000);
    expect(getMemoryGovernor()).toBe(getMemoryGovernor());
  });
});
