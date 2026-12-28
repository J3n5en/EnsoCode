import type {
  GitGraphRef,
  GitGraphReference,
  GitGraphRefs,
  GitHistoryRef,
  GitHistoryRefKind,
} from '@shared/types/git';

const SYMBOLIC_REMOTE_HEAD = /^refs\/remotes\/[^/]+\/HEAD$/;

const KIND_ORDER: Record<GitHistoryRefKind, number> = {
  head: 0,
  remote: 1,
  local: 2,
  tag: 3,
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
  let headBranch: string | null = null;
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
      ref = entry.slice('HEAD -> '.length);
      headBranch = getGitGraphRefName(ref);
      push('head', headBranch);
      continue;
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
      const name = ref.slice('refs/heads/'.length);
      // HEAD 已经以单个 head 分支名展示同一分支时不再重复成 local
      if (name !== headBranch) push('local', name);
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

export function getGitGraphRefName(id: string): string {
  if (id === 'HEAD') return 'HEAD';
  return id
    .replace(/^refs\/heads\//, '')
    .replace(/^refs\/remotes\//, '')
    .replace(/^refs\/tags\//, '');
}

function getGraphReferenceKind(id: string, isHead: boolean): GitHistoryRefKind | null {
  if (isHead || id === 'HEAD') return 'head';
  if (id.startsWith('refs/heads/')) return 'local';
  if (id.startsWith('refs/remotes/')) return 'remote';
  if (id.startsWith('refs/tags/')) return 'tag';
  return null;
}

/** 解析 `git log --decorate=full` 的装饰，保留引用完整 id 供图表角色匹配。 */
export function parseGitGraphReferences(
  decorations: string,
  revision: string
): GitGraphReference[] {
  if (!decorations) return [];
  const refs: GitGraphReference[] = [];
  const seen = new Set<string>();
  for (const token of decorations.split(', ')) {
    const entry = token.trim();
    if (!entry) continue;
    const isHead = entry.startsWith('HEAD -> ');
    let id = entry;
    if (isHead) id = entry.slice('HEAD -> '.length);
    else if (entry.startsWith('tag: ')) id = entry.slice('tag: '.length);
    else if (entry === 'HEAD') id = 'HEAD';
    if (SYMBOLIC_REMOTE_HEAD.test(id)) continue;
    const kind = getGraphReferenceKind(id, isHead);
    if (!kind) continue;
    const key = `${kind}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ id, name: getGitGraphRefName(id), revision, kind });
  }
  return refs;
}

export function normalizeGitGraphRefs(
  current: GitGraphRef | null,
  remote: GitGraphRef | null,
  base: GitGraphRef | null
): GitGraphRefs {
  const distinctRemote = remote?.id === current?.id ? null : remote;
  const distinctBase =
    base && base.id !== current?.id && base.id !== distinctRemote?.id ? base : null;
  return { current, remote: distinctRemote, base: distinctBase };
}
