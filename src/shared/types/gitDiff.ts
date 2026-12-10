export type GitDiffStatus = 'modified' | 'added' | 'deleted' | 'untracked';

export interface GitDiffFile {
  path: string;
  status: GitDiffStatus;
  oldText: string;
  newText: string;
}

export type GitDiffResult = { ok: true; files: GitDiffFile[] } | { ok: false; error: GitDiffError };

/** 读 diff 失败的原因：区分「找不到 git」「被 git 拒绝」「真的不是仓库」 */
export type GitDiffError =
  | 'not-repo'
  | 'unavailable'
  | 'missing-git'
  | 'dubious-ownership'
  | 'timeout'
  | 'git-error';
