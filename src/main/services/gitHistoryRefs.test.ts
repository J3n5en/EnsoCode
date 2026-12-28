import { describe, expect, it } from 'vitest';
import {
  getGitGraphRefName,
  normalizeGitGraphRefs,
  parseGitGraphReferences,
  parseGitHistoryRefs,
} from './gitHistoryRefs';

describe('parseGitHistoryRefs', () => {
  it('空装饰没有任何 ref', () => {
    expect(parseGitHistoryRefs('')).toEqual([]);
  });

  it('HEAD -> 分支同时产出 head 和 local', () => {
    expect(parseGitHistoryRefs('HEAD -> refs/heads/main')).toEqual([
      { kind: 'head', name: 'HEAD' },
      { kind: 'local', name: 'main' },
    ]);
  });

  it('detached HEAD 只产出 head', () => {
    expect(parseGitHistoryRefs('HEAD')).toEqual([{ kind: 'head', name: 'HEAD' }]);
  });

  it('远端分支带远端名，跳过符号远端 HEAD', () => {
    expect(
      parseGitHistoryRefs(
        'refs/remotes/origin/main, refs/remotes/origin/HEAD, refs/remotes/upstream/HEAD, refs/remotes/origin/feature/x'
      )
    ).toEqual([
      { kind: 'remote', name: 'origin/main' },
      { kind: 'remote', name: 'origin/feature/x' },
    ]);
  });

  it('轻量 tag 和 annotated tag 的装饰形状相同，多个 tag 都保留', () => {
    // annotated tag 由 git log 自己 peel 到提交上，%D 里同样是 tag: refs/tags/x
    expect(parseGitHistoryRefs('tag: refs/tags/v1.2.3, tag: refs/tags/v2.0.0')).toEqual([
      { kind: 'tag', name: 'v1.2.3' },
      { kind: 'tag', name: 'v2.0.0' },
    ]);
  });

  it('一个提交多个 ref 时按 head、local、tag、remote 排序并去重', () => {
    const decorations =
      'refs/remotes/origin/main, tag: refs/tags/v1.0.0, refs/heads/feat, HEAD -> refs/heads/main, refs/remotes/origin/HEAD, refs/heads/main, tag: refs/tags/v1.0.0';
    expect(parseGitHistoryRefs(decorations)).toEqual([
      { kind: 'head', name: 'HEAD' },
      { kind: 'local', name: 'feat' },
      { kind: 'local', name: 'main' },
      { kind: 'tag', name: 'v1.0.0' },
      { kind: 'remote', name: 'origin/main' },
    ]);
  });

  it('同类保持 git 输出顺序', () => {
    expect(
      parseGitHistoryRefs('refs/heads/zeta, HEAD -> refs/heads/alpha, refs/heads/beta')
    ).toEqual([
      { kind: 'head', name: 'HEAD' },
      { kind: 'local', name: 'zeta' },
      { kind: 'local', name: 'alpha' },
      { kind: 'local', name: 'beta' },
    ]);
  });

  it('分支名里的逗号不会被拆开（git 用空格加逗号分隔装饰，refname 不能含空格）', () => {
    expect(parseGitHistoryRefs('refs/heads/a,b, refs/heads/main, refs/heads/x,y,z')).toEqual([
      { kind: 'local', name: 'a,b' },
      { kind: 'local', name: 'main' },
      { kind: 'local', name: 'x,y,z' },
    ]);
  });

  it('忽略不认识的装饰（stash、grafted 等）', () => {
    expect(parseGitHistoryRefs('HEAD, refs/stash, grafted')).toEqual([
      { kind: 'head', name: 'HEAD' },
    ]);
  });
});

describe('parseGitGraphReferences', () => {
  const revision = 'a'.repeat(40);

  it('HEAD -> 分支解析成 head 角色并保留完整引用 id', () => {
    expect(parseGitGraphReferences('HEAD -> refs/heads/main', revision)).toEqual([
      { id: 'refs/heads/main', name: 'main', revision, kind: 'head' },
    ]);
  });

  it('解析本地、远端、tag 引用并跳过符号远端 HEAD', () => {
    expect(
      parseGitGraphReferences(
        'HEAD, refs/heads/main, refs/remotes/origin/main, refs/remotes/origin/HEAD, refs/remotes/upstream/HEAD, tag: refs/tags/v1.0.0',
        revision
      )
    ).toEqual([
      { id: 'HEAD', name: 'HEAD', revision, kind: 'head' },
      { id: 'refs/heads/main', name: 'main', revision, kind: 'local' },
      { id: 'refs/remotes/origin/main', name: 'origin/main', revision, kind: 'remote' },
      { id: 'refs/tags/v1.0.0', name: 'v1.0.0', revision, kind: 'tag' },
    ]);
  });

  it('分支名里的逗号不会被拆开，重复引用只保留一次', () => {
    expect(
      parseGitGraphReferences('refs/heads/a,b, refs/heads/main, refs/heads/main', revision)
    ).toEqual([
      { id: 'refs/heads/a,b', name: 'a,b', revision, kind: 'local' },
      { id: 'refs/heads/main', name: 'main', revision, kind: 'local' },
    ]);
  });

  it('忽略不认识的装饰', () => {
    expect(parseGitGraphReferences('refs/stash, grafted', revision)).toEqual([]);
  });
});

describe('gitGraph 引用辅助', () => {
  it('引用显示名去掉 refs 前缀', () => {
    expect(getGitGraphRefName('HEAD')).toBe('HEAD');
    expect(getGitGraphRefName('refs/heads/main')).toBe('main');
    expect(getGitGraphRefName('refs/remotes/origin/main')).toBe('origin/main');
    expect(getGitGraphRefName('refs/tags/v1.2.3')).toBe('v1.2.3');
  });

  it('base 与 remote 是同一个引用时清空 base', () => {
    const current = { id: 'refs/heads/feature', name: 'feature', revision: '1' };
    const remote = { id: 'refs/remotes/origin/feature', name: 'origin/feature', revision: '2' };
    expect(normalizeGitGraphRefs(current, remote, remote)).toEqual({
      current,
      remote,
      base: null,
    });
    const base = { id: 'refs/heads/main', name: 'main', revision: '3' };
    expect(normalizeGitGraphRefs(current, remote, base).base).toEqual(base);
  });

  it('base 与 current 同引用、remote 与 current 同引用时去掉重复角色', () => {
    const current = { id: 'refs/heads/main', name: 'main', revision: '1' };
    const remote = { id: 'refs/remotes/origin/main', name: 'origin/main', revision: '2' };
    expect(normalizeGitGraphRefs(current, remote, current)).toEqual({
      current,
      remote,
      base: null,
    });
    expect(normalizeGitGraphRefs(current, current, null)).toEqual({
      current,
      remote: null,
      base: null,
    });
  });
});
