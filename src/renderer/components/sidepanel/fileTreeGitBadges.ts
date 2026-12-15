import type { GitStatusSnapshot } from '@/stores/gitStatus';

/** 文件树只分「改过」和「未跟踪」两种，不区分暂存与否 */
export type FileTreeGitBadge = 'modified' | 'untracked';

export interface FileTreeGitBadges {
  files: ReadonlyMap<string, FileTreeGitBadge>;
  /** 有带标记后代的目录（含未展开、未加载的目录） */
  directories: ReadonlySet<string>;
}

export const NO_GIT_BADGES: FileTreeGitBadges = { files: new Map(), directories: new Set() };

/** 路径与树里的 rel 一样相对工作区根；工作区根就是仓库顶层时二者一致 */
export function buildFileTreeGitBadges(status: GitStatusSnapshot | null): FileTreeGitBadges {
  if (!status) return NO_GIT_BADGES;
  const files = new Map<string, FileTreeGitBadge>();
  const directories = new Set<string>();
  for (const file of [...status.staged, ...status.unstaged]) {
    if (file.status === 'untracked') files.set(file.path, 'untracked');
    else if (!files.has(file.path)) files.set(file.path, 'modified');
    for (let slash = file.path.indexOf('/'); slash > 0; slash = file.path.indexOf('/', slash + 1)) {
      directories.add(file.path.slice(0, slash));
    }
  }
  return { files, directories };
}
