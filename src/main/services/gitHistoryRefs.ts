import type { GitHistoryRef, GitHistoryRefKind } from '@shared/types/git';

const KIND_ORDER: Record<GitHistoryRefKind, number> = {
  head: 0,
  local: 1,
  tag: 2,
  remote: 3,
};

/**
 * 解析 `git log --decorate=full --format=%D` 的一行输出。
 *
 * git 用 `, ` 分隔多个装饰，而 refname 不允许包含空格，所以即使分支名里带逗号
 * （例如 `a,b`）也不会被拆开。annotated tag 由 git log 自己 peel 到提交上，
 * `%D` 里同样是 `tag: refs/tags/x`。
 */
export function parseGitHistoryRefs(decorations: string): GitHistoryRef[] {
  const refs: GitHistoryRef[] = [];
  const seen = new Set<string>();
  const push = (kind: GitHistoryRefKind, name: string) => {
    if (!name) return;
    const key = `${kind}:${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ kind, name });
  };

  for (const token of decorations.split(', ')) {
    const entry = token.trim();
    if (!entry) continue;
    let ref = entry;
    if (entry.startsWith('HEAD -> ')) {
      push('head', 'HEAD');
      ref = entry.slice('HEAD -> '.length);
    } else if (entry === 'HEAD') {
      // detached HEAD
      push('head', 'HEAD');
      continue;
    } else if (entry.startsWith('tag: ')) {
      ref = entry.slice('tag: '.length);
      if (ref.startsWith('refs/tags/')) push('tag', ref.slice('refs/tags/'.length));
      continue;
    }
    if (ref.startsWith('refs/heads/')) {
      push('local', ref.slice('refs/heads/'.length));
    } else if (ref.startsWith('refs/remotes/')) {
      const name = ref.slice('refs/remotes/'.length);
      // 符号远端 HEAD（origin/HEAD）会和它指向的分支重复，跳过
      if (/^[^/]+\/HEAD$/.test(name)) continue;
      push('remote', name);
    }
  }

  // Array.prototype.sort 是稳定排序，同类保持 git 输出顺序
  return refs.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
}
