import { describe, expect, it } from 'vitest';
import { parseGitHistoryRefs } from './gitHistoryRefs';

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
