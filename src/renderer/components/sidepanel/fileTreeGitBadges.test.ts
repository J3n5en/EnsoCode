import type { GitFile } from '@shared/types/git';
import { describe, expect, it } from 'vitest';
import { buildFileTreeGitBadges, NO_GIT_BADGES } from './fileTreeGitBadges';

const status = (unstaged: GitFile[] = [], staged: GitFile[] = []) => ({
  ok: true as const,
  prefix: '',
  branch: 'main',
  head: 'abc',
  upstream: null,
  ahead: 0,
  behind: 0,
  staged,
  unstaged,
});

describe('buildFileTreeGitBadges', () => {
  it('未跟踪标 untracked，其余改动（含新增、删除、冲突）都标 modified', () => {
    const badges = buildFileTreeGitBadges(
      status(
        [
          { path: 'm.ts', status: 'modified' },
          { path: 'u.ts', status: 'untracked' },
          { path: 'd.ts', status: 'deleted' },
          { path: 'c.ts', status: 'conflicted' },
        ],
        [{ path: 'a.ts', status: 'added' }]
      )
    );
    expect(Object.fromEntries(badges.files)).toEqual({
      'a.ts': 'modified',
      'm.ts': 'modified',
      'u.ts': 'untracked',
      'd.ts': 'modified',
      'c.ts': 'modified',
    });
  });

  it('同一路径既暂存又未暂存，只出一个标记', () => {
    const badges = buildFileTreeGitBadges(
      status([{ path: 'src/x.ts', status: 'modified' }], [{ path: 'src/x.ts', status: 'added' }])
    );
    expect([...badges.files]).toEqual([['src/x.ts', 'modified']]);
    expect([...badges.directories]).toEqual(['src']);
  });

  it('未跟踪与已修改文件在同一目录共存，目录只记一次', () => {
    const badges = buildFileTreeGitBadges(
      status([
        { path: 'src/new.ts', status: 'untracked' },
        { path: 'src/old.ts', status: 'modified' },
      ])
    );
    expect(badges.files.get('src/new.ts')).toBe('untracked');
    expect(badges.files.get('src/old.ts')).toBe('modified');
    expect([...badges.directories]).toEqual(['src']);
  });

  it('不在 status 里的路径（被 gitignore、干净文件）没有标记', () => {
    const badges = buildFileTreeGitBadges(status([{ path: 'src/x.ts', status: 'modified' }]));
    expect(badges.files.has('node_modules/pkg/index.js')).toBe(false);
    expect(badges.files.has('src/clean.ts')).toBe(false);
    expect(badges.directories.has('node_modules')).toBe(false);
  });

  it('深层路径把每一级祖先目录都标上，不含根，也不把同前缀的兄弟目录算进去', () => {
    const badges = buildFileTreeGitBadges(status([{ path: 'a/b/c/d/e.ts', status: 'modified' }]));
    expect([...badges.directories]).toEqual(['a', 'a/b', 'a/b/c', 'a/b/c/d']);
    expect(badges.directories.has('')).toBe(false);
    expect(badges.directories.has('a/b/c/d/e.ts')).toBe(false);
    expect(badges.directories.has('a/bc')).toBe(false);
  });

  it('根目录下的文件不产生目录标记', () => {
    const badges = buildFileTreeGitBadges(status([{ path: 'README.md', status: 'untracked' }]));
    expect(badges.files.get('README.md')).toBe('untracked');
    expect(badges.directories.size).toBe(0);
  });

  it('工作区是仓库子目录时按前缀换算成树里的路径，工作区外的改动不标', () => {
    const inSubdirectory = {
      ...status([
        // 仓库顶层的 README：工作区里同名的 README.md 没改过，不能标
        { path: 'README.md', status: 'modified' },
        { path: 'packages/web/src/a.ts', status: 'modified' },
        { path: 'packages/web/new.ts', status: 'untracked' },
        // 前缀相同的兄弟目录不在工作区里
        { path: 'packages/webapp/x.ts', status: 'modified' },
      ]),
      prefix: 'packages/web',
    };
    const badges = buildFileTreeGitBadges(inSubdirectory);
    expect(Object.fromEntries(badges.files)).toEqual({
      'src/a.ts': 'modified',
      'new.ts': 'untracked',
    });
    expect([...badges.directories]).toEqual(['src']);
  });

  it('干净仓库没有任何标记', () => {
    const badges = buildFileTreeGitBadges(status());
    expect(badges.files.size).toBe(0);
    expect(badges.directories.size).toBe(0);
  });

  it('没有状态时返回空标记', () => {
    expect(buildFileTreeGitBadges(null)).toBe(NO_GIT_BADGES);
    expect(NO_GIT_BADGES.files.size).toBe(0);
    expect(NO_GIT_BADGES.directories.size).toBe(0);
  });
});
