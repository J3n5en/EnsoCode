import type { ProjectAuthority } from '@shared/types/agent';
import type { SessionWorktree } from '@shared/types/worktree';
import { describe, expect, it } from 'vitest';
import { collectLinkRoots, MAX_LINK_ROOTS } from './workspaceLinkRoots';

const project = (
  projectId: string,
  overrides: Partial<ProjectAuthority> = {}
): ProjectAuthority => ({
  projectId,
  canonicalPath: `/repo/${projectId}`,
  state: 'active',
  version: 1,
  ...overrides,
});

const worktree = (projectId: string, conversationId: string): SessionWorktree => ({
  conversationId,
  projectId,
  repoPath: `/repo/${projectId}`,
  path: `/worktrees/${conversationId}`,
  branch: 'main',
  baseBranch: 'main',
  baseCommit: 'abc',
  createdAt: 1,
});

describe('collectLinkRoots', () => {
  it('只收 active 的本地项目根，存量无 kind 视为本地', () => {
    expect(
      collectLinkRoots({
        projects: [
          project('plain'),
          project('local', { kind: 'local' }),
          project('gone', { state: 'removed' }),
          project('ssh', { kind: 'ssh' }),
          project('scratch', { kind: 'scratch' }),
          project('secretary', { kind: 'secretary' }),
          project('bot-home', { kind: 'bot-home' }),
        ],
        worktrees: [],
      })
    ).toEqual([
      { projectId: 'plain', path: '/repo/plain' },
      { projectId: 'local', path: '/repo/local' },
    ]);
  });

  it('worktree 只挂在仍有效的本地项目下，并带上它的会话 id', () => {
    expect(
      collectLinkRoots({
        projects: [project('p1'), project('p2', { kind: 'secretary' })],
        worktrees: [worktree('p1', 'c1'), worktree('p2', 'c2')],
      })
    ).toEqual([
      { projectId: 'p1', path: '/repo/p1' },
      { projectId: 'p1', path: '/worktrees/c1', conversationId: 'c1' },
    ]);
  });

  it('根数量有上限，避免退化的 worktree 登记把一次点击拖成上千次 stat', () => {
    const worktrees = Array.from({ length: MAX_LINK_ROOTS + 10 }, (_, index) =>
      worktree('p1', `c${index}`)
    );
    expect(collectLinkRoots({ projects: [project('p1')], worktrees })).toHaveLength(MAX_LINK_ROOTS);
  });
});
