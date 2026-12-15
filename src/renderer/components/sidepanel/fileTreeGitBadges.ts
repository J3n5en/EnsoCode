import type { GitStatusSnapshot } from '@/stores/gitStatus';

/** 文件树只分「改过」和「未跟踪」两种，不区分暂存与否 */
export type FileTreeGitBadge = 'modified' | 'untracked';

export interface FileTreeGitBadges {
  files: ReadonlyMap<string, FileTreeGitBadge>;
  /** 有带标记后代的目录（含未展开、未加载的目录） */
  directories: ReadonlySet<string>;
}

export const NO_GIT_BADGES: FileTreeGitBadges = { files: new Map(), directories: new Set() };

/** git 的路径相对仓库顶层，树里的 rel 相对工作区根：去掉工作区前缀再对，工作区外的改动不标 */
export function buildFileTreeGitBadges(status: GitStatusSnapshot | null): FileTreeGitBadges {
  if (!status) return NO_GIT_BADGES;
  const base = status.prefix ? `${status.prefix}/` : '';
  const files = new Map<string, FileTreeGitBadge>();
  const directories = new Set<string>();
  for (const file of [...status.staged, ...status.unstaged]) {
    if (!file.path.startsWith(base)) continue;
    const rel = file.path.slice(base.length);
    if (file.status === 'untracked') files.set(rel, 'untracked');
    else if (!files.has(rel)) files.set(rel, 'modified');
    for (let slash = rel.indexOf('/'); slash > 0; slash = rel.indexOf('/', slash + 1)) {
      directories.add(rel.slice(0, slash));
    }
  }
  return { files, directories };
}
