import { describe, expect, it } from 'vitest';
import { type EvictionCandidate, IDLE_SESSION_TTL_MS, selectEvictable } from './sessionEviction';

const now = 10_000_000;
const stale = now - IDLE_SESSION_TTL_MS;
/** 只打了字、没发送的预热会话：与 MCP 空闲回收同为 5 分钟 */
const PREWARM_TTL = 5 * 60_000;

function candidate(overrides: Partial<EvictionCandidate> = {}): EvictionCandidate {
  return {
    sessionId: 'p1',
    isChild: false,
    status: 'idle',
    lastActivityAt: stale,
    hasPendingWork: false,
    hasChildren: false,
    warmOnly: false,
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

  describe('预热会话（spawn/resume 后还没开过回合）', () => {
    const warm = (overrides: Partial<EvictionCandidate> = {}) =>
      candidate({ warmOnly: true, lastActivityAt: now - PREWARM_TTL, ...overrides });

    it('正在查看（pinned）也在空闲满 5 分钟时回收', () => {
      expect(selectEvictable([warm()], new Set(['p1']), now)).toEqual(['p1']);
    });

    it('空闲不足 5 分钟不回收', () => {
      expect(
        selectEvictable([warm({ lastActivityAt: now - PREWARM_TTL + 1 })], new Set(['p1']), now)
      ).toEqual([]);
    });

    it('有挂起工作、有子会话、非 idle 或是子会话时照旧不回收', () => {
      expect(selectEvictable([warm({ hasPendingWork: true })], new Set(['p1']), now)).toEqual([]);
      expect(selectEvictable([warm({ hasChildren: true })], new Set(['p1']), now)).toEqual([]);
      expect(selectEvictable([warm({ status: 'running' })], new Set(['p1']), now)).toEqual([]);
      expect(
        selectEvictable([warm({ sessionId: 'p1::cw-a', isChild: true })], new Set(), now)
      ).toEqual([]);
    });

    it('开过回合的会话：正在查看时仍不回收，未查看时仍按 30 分钟', () => {
      const used = candidate({ lastActivityAt: now - PREWARM_TTL });
      expect(selectEvictable([used], new Set(['p1']), now)).toEqual([]);
      expect(selectEvictable([used], new Set(), now)).toEqual([]);
      expect(selectEvictable([candidate()], new Set(['p1']), now)).toEqual([]);
    });
  });
});
