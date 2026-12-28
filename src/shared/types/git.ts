export interface GitRequest {
  conversationId: string;
  projectId: string;
}

export interface GitPathsRequest extends GitRequest {
  /** 省略表示全部；空数组不会操作任何文件。 */
  paths?: string[];
}

export interface GitDiscardRequest extends GitRequest {
  paths: string[];
  confirmUntracked?: boolean;
}

export interface GitFileDiffRequest extends GitRequest {
  path: string;
  staged: boolean;
}

export interface GitHistoryRequest extends GitRequest {
  skip?: number;
  limit?: number;
  head?: string;
}

export interface GitGraphHistoryRequest extends GitRequest {
  skip?: number;
  limit?: number;
}

export interface GitCommitRequest extends GitRequest {
  hash: string;
}

export interface GitCommitDiffRequest extends GitCommitRequest {
  path: string;
}

export interface GitCreateCommitRequest extends GitRequest {
  message: string;
}

export interface GitFile {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'untracked' | 'conflicted';
}

export type GitErrorCode =
  | 'invalid-request'
  | 'unavailable'
  | 'workspace-busy'
  | 'workspace-running'
  | 'workspace-blocked'
  | 'invalid-path'
  | 'stale-file'
  | 'confirmation-required'
  | 'empty-index'
  | 'invalid-message'
  | 'git-busy'
  | 'conflict'
  | 'no-upstream'
  | 'no-remote'
  | 'dirty'
  | 'binary'
  | 'too-large'
  | 'unsupported'
  | 'invalid-encoding'
  /** git 可执行文件不存在（spawn ENOENT）：不是「不是仓库」 */
  | 'missing-git'
  /** git 因仓库所有者与当前用户不一致而拒绝（detected dubious ownership） */
  | 'dubious-ownership'
  /** 真正不是 Git 仓库 */
  | 'not-repo'
  /** 超过等待上限被我们杀掉 */
  | 'timeout'
  | 'git-error';

export type GitFailure = { ok: false; code?: GitErrorCode; error: string; unavailable?: true };
export type GitOperationResult = { ok: true } | GitFailure;

export type GitStatusResult =
  | {
      ok: true;
      /** 工作区根相对仓库顶层的路径（`/` 分隔，无首尾斜杠），工作区就是仓库顶层时为空串；下面的文件路径都相对仓库顶层 */
      prefix: string;
      branch: string | null;
      head: string | null;
      upstream: string | null;
      ahead: number;
      behind: number;
      staged: GitFile[];
      unstaged: GitFile[];
    }
  | GitFailure;

export type GitFileDiffResult =
  | { ok: true; path: string; oldText: string; newText: string }
  | GitFailure;

export type GitHistoryRefKind = 'head' | 'local' | 'remote' | 'tag';

export interface GitHistoryRef {
  kind: GitHistoryRefKind;
  /** 显示名：当前分支 main（detached HEAD 为 HEAD）、本地分支、远端 origin/main、tag v1.2.3 */
  name: string;
}

export type GitGraphReferenceKind = GitHistoryRefKind;

export interface GitGraphReference {
  /** 完整引用名：refs/heads/main、refs/remotes/origin/main、HEAD 等 */
  id: string;
  /** 显示名：main、origin/main、HEAD */
  name: string;
  /** 引用指向的提交哈希 */
  revision: string;
  kind: GitGraphReferenceKind;
}

export interface GitGraphRef {
  id: string;
  name: string;
  revision: string;
}

export interface GitGraphRefs {
  current: GitGraphRef | null;
  remote: GitGraphRef | null;
  base: GitGraphRef | null;
}

export type GitGraphRowKind = 'HEAD' | 'node' | 'incoming' | 'outgoing';
export type GitGraphSegmentKind = 'straight' | 'branch' | 'merge' | 'dangling';

export interface GitHistoryEntry {
  hash: string;
  /** 父提交哈希，顺序与 git 一致（第一个是主线父提交）；根提交与浅克隆边界为空数组 */
  parents: string[];
  subject: string;
  /** 完整提交正文（`%B`），保留标题下面的 body */
  fullMessage: string;
  author: string;
  author_email: string;
  date: string;
  refs: GitHistoryRef[];
}

export type GitHistoryResult =
  | { ok: true; commits: GitHistoryEntry[]; hasMore: boolean }
  | GitFailure;

export interface GitGraphHistoryEntry extends GitHistoryEntry {
  /** 提交上的引用及其完整 id（按 git 输出顺序），供图表角色配色匹配 */
  references: GitGraphReference[];
}

export type GitGraphHistoryResult =
  | {
      ok: true;
      entries: GitGraphHistoryEntry[];
      refs: GitGraphRefs;
      mergeBase: string | null;
      hasMore: boolean;
    }
  | GitFailure;

export type GitCommitFilesResult = { ok: true; files: GitFile[] } | GitFailure;
