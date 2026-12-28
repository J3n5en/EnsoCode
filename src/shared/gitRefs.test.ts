import { describe, expect, it } from 'vitest';
import { getGitGraphReferenceRole, sortGitGraphReferences } from './gitRefs';
import type { GitGraphReference, GitGraphRefs } from './types/git';

const refs: GitGraphRefs = {
  current: { id: 'refs/heads/feature', name: 'feature', revision: 'h' },
  remote: { id: 'refs/remotes/origin/main', name: 'origin/main', revision: 'r' },
  base: { id: 'refs/heads/main', name: 'main', revision: 'b' },
};

const reference = (id: string, kind: GitGraphReference['kind']): GitGraphReference => ({
  id,
  name: id.replace(/^refs\/(?:heads|remotes|tags)\//, ''),
  revision: 'x',
  kind,
});

describe('gitRefs 角色排序', () => {
  it('匹配 current / remote / base 角色', () => {
    expect(getGitGraphReferenceRole('refs/heads/feature', refs)).toBe('current');
    expect(getGitGraphReferenceRole('refs/remotes/origin/main', refs)).toBe('remote');
    expect(getGitGraphReferenceRole('refs/heads/main', refs)).toBe('base');
    expect(getGitGraphReferenceRole('refs/tags/v1', refs)).toBeUndefined();
    expect(getGitGraphReferenceRole('refs/heads/feature', null)).toBeUndefined();
  });

  it('按 current、remote、base、tag 稳定排序', () => {
    const references = [
      reference('refs/tags/v1', 'tag'),
      reference('refs/heads/other', 'local'),
      reference('refs/heads/main', 'local'),
      reference('refs/remotes/origin/main', 'remote'),
      reference('refs/heads/feature', 'head'),
    ];
    expect(sortGitGraphReferences(references, refs).map((item) => item.id)).toEqual([
      'refs/heads/feature',
      'refs/remotes/origin/main',
      'refs/heads/main',
      'refs/tags/v1',
      'refs/heads/other',
    ]);
  });

  it('没有角色信息时按 head、remote、local、tag 兜底排序', () => {
    const references = [
      reference('refs/tags/v1', 'tag'),
      reference('refs/heads/main', 'local'),
      reference('refs/remotes/origin/main', 'remote'),
      reference('HEAD', 'head'),
    ];
    expect(sortGitGraphReferences(references, null).map((item) => item.kind)).toEqual([
      'head',
      'remote',
      'local',
      'tag',
    ]);
  });
});
