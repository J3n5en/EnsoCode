import { describe, expect, it } from 'vitest';
import { pickProjectFileConversation } from './projectFileConversation';

const conversation = (id: string, projectId: string, overrides: Record<string, unknown> = {}) => ({
  id,
  projectId,
  createdAt: 1,
  lastActiveAt: 1,
  ...overrides,
});

describe('pickProjectFileConversation', () => {
  it('命中 worktree 时只认那条 worktree 的会话', () => {
    const conversations = {
      a: conversation('a', 'p1'),
      b: conversation('b', 'p1', { worktree: { path: '/worktrees/b' } }),
      c: conversation('c', 'p2'),
    };
    expect(
      pickProjectFileConversation(conversations, {
        projectId: 'p1',
        worktreeConversationId: 'b',
      })
    ).toBe('b');
    // worktree 会话已经不在（被删/被移除）时宁可返回 null，也不退回项目根打开同名文件
    expect(
      pickProjectFileConversation(conversations, {
        projectId: 'p1',
        worktreeConversationId: 'gone',
      })
    ).toBeNull();
    expect(
      pickProjectFileConversation(conversations, {
        projectId: 'p2',
        worktreeConversationId: 'b',
      })
    ).toBeNull();
  });

  it('命中项目根时挑该项目里没有 worktree 的顶层会话，优先未归档与最近活跃', () => {
    const conversations = {
      older: conversation('older', 'p1', { lastActiveAt: 5 }),
      newest: conversation('newest', 'p1', { lastActiveAt: 9 }),
      archived: conversation('archived', 'p1', { lastActiveAt: 99, archived: true }),
      child: conversation('child', 'p1', { parentId: 'newest', lastActiveAt: 120 }),
      worktree: conversation('worktree', 'p1', {
        worktree: { path: '/worktrees/worktree' },
        lastActiveAt: 200,
      }),
      other: conversation('other', 'p2', { lastActiveAt: 300 }),
    };
    expect(pickProjectFileConversation(conversations, { projectId: 'p1' })).toBe('newest');
    expect(pickProjectFileConversation(conversations, { projectId: 'p2' })).toBe('other');
    expect(pickProjectFileConversation(conversations, { projectId: 'nope' })).toBeNull();
  });

  it('该项目只剩归档会话时仍返回它：文件点开比"没有会话"有用', () => {
    expect(
      pickProjectFileConversation(
        { only: conversation('only', 'p1', { archived: true }) },
        { projectId: 'p1' }
      )
    ).toBe('only');
  });
});
