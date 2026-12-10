import { DEFAULT_PRESSURE_DELTA_BYTES } from '@shared/memoryGovernor';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearMemoryGovernanceHistory,
  getMainMemoryGovernor,
  getMemoryGovernanceStats,
  observeMainMemory,
  startMemoryGovernance,
  stopMemoryGovernance,
  triggerMemorySweep,
} from './resourceMonitor';
import { createFileMemo } from './sessionHistoryCache';

const MB = 1024 * 1024;

describe('resourceMonitor MemoryGovernor 联动', () => {
  const disposers: Array<() => void> = [];

  beforeEach(() => {
    stopMemoryGovernance();
    clearMemoryGovernanceHistory();
    getMainMemoryGovernor().resetBaseline(32 * MB);
  });

  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
    stopMemoryGovernance();
    clearMemoryGovernanceHistory();
    vi.useRealTimers();
  });

  it('主进程 sessionHistoryCache 默认接入共享 governor，堆净增触发降压清空并记录治理统计', () => {
    const files = new Map<string, { mtimeMs: number; size: number }>([
      ['/tmp/s1.jsonl', { mtimeMs: 1, size: 1024 }],
      ['/tmp/s2.jsonl', { mtimeMs: 1, size: 2048 }],
    ]);
    const load = vi.fn((file: string) => `parsed:${file}`);
    const memo = createFileMemo<string>({
      stat: (file) => files.get(file) ?? null,
      name: 'main:test-history-cache',
    });
    disposers.push(() => memo.dispose());

    memo.get('/tmp/s1.jsonl', 'history', load);
    memo.get('/tmp/s2.jsonl', 'history', load);
    expect(memo.stats()).toEqual({ entries: 2, bytes: 3072 });

    // 未达压力阈值，不触发清理
    const noPressure = observeMainMemory(32 * MB + DEFAULT_PRESSURE_DELTA_BYTES - 1);
    expect(noPressure).toBeNull();
    expect(memo.stats().entries).toBe(2);

    // 堆净增达到阈值，触发 Pressure 级回收并联动清空历史缓存
    const report = observeMainMemory(32 * MB + DEFAULT_PRESSURE_DELTA_BYTES + 4 * MB);
    expect(report).not.toBeNull();
    expect(report?.level).toBe('pressure');
    expect(report?.reclaimed).toBeGreaterThanOrEqual(2);
    expect(memo.stats()).toEqual({ entries: 0, bytes: 0 });

    // 再次读取触发重新解析
    memo.get('/tmp/s1.jsonl', 'history', load);
    expect(load).toHaveBeenCalledTimes(3);

    // resourceMonitor 记录了治理统计与最近报告
    const stats = getMemoryGovernanceStats();
    expect(stats.governor.registeredNames).toContain('main:test-history-cache');
    expect(stats.governor.pressureSweepCount).toBeGreaterThanOrEqual(1);
    expect(stats.recentReports.at(-1)?.level).toBe('pressure');
    expect(
      stats.recentReports
        .at(-1)
        ?.results.some((r) => r.name === 'main:test-history-cache' && r.reclaimed === 2)
    ).toBe(true);
  });

  it('startMemoryGovernance / stopMemoryGovernance 控制周期治理并有界记录最近清扫报告', () => {
    vi.useFakeTimers();
    startMemoryGovernance();
    expect(getMemoryGovernanceStats().governor.running).toBe(true);

    // 连续触发 25 次手动清扫，最近报告列表应被限制在 20 条内
    for (let i = 0; i < 25; i += 1) {
      triggerMemorySweep('idle');
    }
    const stats = getMemoryGovernanceStats();
    expect(stats.recentReports).toHaveLength(20);
    expect(stats.governor.idleSweepCount).toBeGreaterThanOrEqual(25);

    stopMemoryGovernance();
    expect(getMemoryGovernanceStats().governor.running).toBe(false);
  });
});
