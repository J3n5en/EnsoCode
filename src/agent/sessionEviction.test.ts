import { createMemoryGovernor } from '@shared/memoryGovernor';
import { describe, expect, it, vi } from 'vitest';
import {
  type EvictionCandidate,
  IDLE_SESSION_TTL_MS,
  PRESSURE_SESSION_TTL_MS,
  registerSessionEviction,
  selectEvictable,
  selectPressureEvictable,
} from './sessionEviction';

const now = 10_000_000;
const stale = now - IDLE_SESSION_TTL_MS;
const pressureStale = now - PRESSURE_SESSION_TTL_MS;

function candidate(overrides: Partial<EvictionCandidate> = {}): EvictionCandidate {
  return {
    sessionId: 'p1',
    isChild: false,
    status: 'idle',
    lastActivityAt: stale,
    hasPendingWork: false,
    hasChildren: false,
    ...overrides,
  };
}

describe('selectEvictable', () => {
  it('回收到期且完全空闲的父会话', () => {
    expect(selectEvictable([candidate()], new Set(), now)).toEqual(['p1']);
  });

  it('未到期不回收（刚好到期才回收）', () => {
    expect(selectEvictable([candidate({ lastActivityAt: stale + 1 })], new Set(), now)).toEqual([]);
    expect(selectEvictable([candidate({ lastActivityAt: stale })], new Set(), now)).toEqual(['p1']);
  });

  it('pinned（正在查看/手机订阅）不回收', () => {
    expect(selectEvictable([candidate()], new Set(['p1']), now)).toEqual([]);
  });

  it('非 idle 不回收', () => {
    expect(selectEvictable([candidate({ status: 'running' })], new Set(), now)).toEqual([]);
    expect(selectEvictable([candidate({ status: 'failed' })], new Set(), now)).toEqual([]);
  });

  it('有挂起工作（ask/approval/后台任务/提醒）或有子会话不回收', () => {
    expect(selectEvictable([candidate({ hasPendingWork: true })], new Set(), now)).toEqual([]);
    expect(selectEvictable([candidate({ hasChildren: true })], new Set(), now)).toEqual([]);
  });

  it('子会话本身从不单独回收（随父会话 release）', () => {
    expect(
      selectEvictable([candidate({ sessionId: 'p1::cw-a', isChild: true })], new Set(), now)
    ).toEqual([]);
  });

  it('多会话只挑出满足条件的', () => {
    const result = selectEvictable(
      [
        candidate({ sessionId: 'a' }),
        candidate({ sessionId: 'b', status: 'running' }),
        candidate({ sessionId: 'c', lastActivityAt: now }),
        candidate({ sessionId: 'd' }),
      ],
      new Set(['d']),
      now
    );
    expect(result).toEqual(['a']);
  });
});

describe('selectPressureEvictable', () => {
  it('压力下使用更短 TTL 并按最久未活跃顺序优先驱逐空闲父会话', () => {
    const result = selectPressureEvictable(
      [
        candidate({ sessionId: 'recent-idle', lastActivityAt: pressureStale }),
        candidate({ sessionId: 'oldest-idle', lastActivityAt: stale - 1000 }),
        candidate({ sessionId: 'too-fresh', lastActivityAt: pressureStale + 1 }),
      ],
      new Set(),
      now
    );
    expect(result).toEqual(['oldest-idle', 'recent-idle']);
  });

  it('压力下支持 maxEvict 限制单次驱逐数量', () => {
    const result = selectPressureEvictable(
      [
        candidate({ sessionId: 'p2', lastActivityAt: pressureStale }),
        candidate({ sessionId: 'p1', lastActivityAt: stale }),
      ],
      new Set(),
      now,
      { maxEvict: 1 }
    );
    expect(result).toEqual(['p1']);
  });

  it('压力下绝不驱逐活跃运行中、有挂起工作、有子会话、pinned 或子会话', () => {
    const result = selectPressureEvictable(
      [
        candidate({ sessionId: 'running', status: 'running', lastActivityAt: 0 }),
        candidate({ sessionId: 'failed', status: 'failed', lastActivityAt: 0 }),
        candidate({ sessionId: 'pending', hasPendingWork: true, lastActivityAt: 0 }),
        candidate({ sessionId: 'parent-with-child', hasChildren: true, lastActivityAt: 0 }),
        candidate({ sessionId: 'pinned', lastActivityAt: 0 }),
        candidate({ sessionId: 'child', isChild: true, lastActivityAt: 0 }),
        candidate({ sessionId: 'evict-me', lastActivityAt: pressureStale }),
      ],
      new Set(['pinned']),
      now,
      { ttl: 0 }
    );
    expect(result).toEqual(['evict-me']);
  });
});

describe('registerSessionEviction', () => {
  it('onIdle 沿用 30 分钟空闲驱逐，onPressure 在堆净增触发时激进驱逐空闲父会话且不碰活跃会话', () => {
    const MB = 1024 * 1024;
    let heap = 50 * MB;
    const gov = createMemoryGovernor({
      pressureDeltaBytes: 20 * MB,
      pressureCooldownMs: 1_000,
      readHeapUsed: () => heap,
      now: () => now,
    });

    const candidates: EvictionCandidate[] = [
      candidate({ sessionId: 'idle-30m', lastActivityAt: stale }),
      candidate({ sessionId: 'idle-6m', lastActivityAt: now - 6 * 60_000 }),
      candidate({ sessionId: 'running', status: 'running', lastActivityAt: 0 }),
    ];
    const evicted: Array<{ level: string; ids: string[] }> = [];
    const evict = vi.fn((ids: string[], level: 'idle' | 'pressure') => {
      evicted.push({ level, ids });
      return ids.length;
    });

    const unregister = registerSessionEviction(gov, {
      getCandidates: () => candidates,
      getPinned: () => new Set(),
      evict,
      now: () => now,
    });

    // Idle 仅驱逐满 30 分钟的 idle-30m
    const idleReport = gov.sweep('idle');
    expect(idleReport.reclaimed).toBe(1);
    expect(evicted).toEqual([{ level: 'idle', ids: ['idle-30m'] }]);

    // 模拟 idle-30m 已释放，堆增长 25MB 触发 pressure -> 激进驱逐 idle-6m，绝不驱逐 running
    candidates.shift();
    heap = 75 * MB;
    const pressureReport = gov.observe();
    expect(pressureReport).not.toBeNull();
    expect(pressureReport?.level).toBe('pressure');
    expect(pressureReport?.reclaimed).toBe(1);
    expect(evicted).toEqual([
      { level: 'idle', ids: ['idle-30m'] },
      { level: 'pressure', ids: ['idle-6m'] },
    ]);

    unregister();
    unregister();
    expect(gov.stats().registeredCount).toBe(0);
  });
});
