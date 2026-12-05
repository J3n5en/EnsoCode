import { describe, expect, it } from 'vitest';
import { nextMountedDockIds } from './mountedDockLru';

describe('nextMountedDockIds', () => {
  const existing = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, true]));

  it('移除已删除的会话 ID', () => {
    const next = nextMountedDockIds({
      mountedIds: ['a', 'deleted', 'b'],
      activeId: 'b',
      existingIds: existing(['a', 'b']),
      isPinned: () => false,
    });
    expect(next).toEqual(['a', 'b']);
  });

  it('按 LRU 上限保留当前激活会话 + 最多 3 个最近访问会话', () => {
    const next = nextMountedDockIds({
      mountedIds: ['c1', 'c2', 'c3', 'c4'],
      activeId: 'c5',
      existingIds: existing(['c1', 'c2', 'c3', 'c4', 'c5']),
      isPinned: () => false,
    });
    expect(next).toEqual(['c2', 'c3', 'c4', 'c5']);
  });

  it('重访旧会话时将其提升为最新，避免被淘汰', () => {
    const afterRevisit = nextMountedDockIds({
      mountedIds: ['c1', 'c2', 'c3', 'c4'],
      activeId: 'c1',
      existingIds: existing(['c1', 'c2', 'c3', 'c4', 'c5']),
      isPinned: () => false,
    });
    expect(afterRevisit).toEqual(['c2', 'c3', 'c4', 'c1']);

    const afterNew = nextMountedDockIds({
      mountedIds: afterRevisit,
      activeId: 'c5',
      existingIds: existing(['c1', 'c2', 'c3', 'c4', 'c5']),
      isPinned: () => false,
    });
    expect(afterNew).toEqual(['c3', 'c4', 'c1', 'c5']);
  });

  it('带活跃终端或浏览器的会话不受 LRU 淘汰影响', () => {
    const next = nextMountedDockIds({
      mountedIds: ['term-conv', 'c2', 'c3', 'c4', 'c5'],
      activeId: 'c6',
      existingIds: existing(['term-conv', 'c2', 'c3', 'c4', 'c5', 'c6']),
      isPinned: (id) => id === 'term-conv',
    });
    expect(next).toEqual(['term-conv', 'c3', 'c4', 'c5', 'c6']);
  });
});
