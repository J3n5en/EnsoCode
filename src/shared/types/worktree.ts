/** 会话级 git worktree 隔离的共享类型（main 权威，renderer 只读投影） */

/** 一条会话与其隔离 worktree 的绑定记录（持久化在 main 的 worktrees.json） */
export interface SessionWorktree {
  conversationId: string;
  /** 显示名，不改变分支或目录；空值使用默认显示。 */
  name?: string;
  projectId: string;
  /** 项目主工作树根（project.canonicalPath） */
  repoPath: string;
  /** worktree 目录（托管在 userData 下，项目外） */
  path: string;
  /** 当前隔离工作树分支；切换后同步所有共享绑定。 */
  branch: string;
  /** 创建时主工作树所在分支；detached HEAD 时为 null */
  baseBranch: string | null;
  /** 创建时 HEAD commit（baseBranch 被删后 ahead 计算的兜底基准） */
  baseCommit: string;
  createdAt: number;
}

export interface WorktreeUsageRecord {
  path: string;
  projectId: string;
  repoPath: string;
}

/** worktree 的轻量状态（侧边栏徽标 / 清理拦截用） */
export interface WorktreeStatus {
  /** 目录仍存在且是有效 worktree */
  exists: boolean;
  /** 有未提交改动（含未跟踪文件） */
  dirty: boolean;
  /** 领先 base 的提交数（>0 即「未合并」） */
  ahead: number;
  /** 这次没能查清（git 超时/出错）：状态未知，既不算干净也不算丢失，其余字段无意义 */
  error?: string;
}

export interface WorkspaceBranch {
  name: string;
  occupied: boolean;
  worktreeConversationId?: string;
}

export interface WorkspaceBranches {
  currentBranch: string | null;
  defaultBranch?: string | null;
  headCommit: string | null;
  branches: WorkspaceBranch[];
  affectedConversationIds: string[];
  blockedReason?: 'busy' | 'running' | 'dirty';
}

export type WorkspaceBranchErrorCode =
  | 'unavailable'
  | 'invalid-branch'
  | 'busy'
  | 'running'
  | 'dirty'
  | 'same-branch'
  | 'occupied'
  | 'branch-exists'
  | 'branch-not-found'
  | 'git-error';

export type WorkspaceBranchChange = WorkspaceBranches & {
  worktrees: SessionWorktree[];
  requestId: string;
};

export interface WorkspaceBranchFailure {
  ok: false;
  code: WorkspaceBranchErrorCode;
  changed?: WorkspaceBranchChange;
  workspaceBlocked?: boolean;
  error: string;
  worktreeConversationId?: string;
}

export type WorkspaceBranchesResult =
  | { ok: true; value: WorkspaceBranches }
  | WorkspaceBranchFailure;

export interface WorkspaceBranchSwitchRequest {
  conversationId: string;
  branch: string;
  create?: boolean;
}

export type WorkspaceBranchSwitchResult =
  | { ok: true; value: WorkspaceBranchChange }
  | WorkspaceBranchFailure;

export type WorktreeMergeErrorCode =
  | 'unavailable'
  | 'invalid-branch'
  | 'busy'
  | 'running'
  | 'worktree-missing'
  | 'worktree-dirty'
  | 'repo-dirty'
  | 'target-branch-missing'
  | 'same-branch'
  | 'no-commits-ahead'
  | 'merge-conflict'
  | 'git-error';

export interface WorktreeMergeRequest {
  conversationId: string;
  /** 目标本地分支，缺省使用 worktree 创建时的 baseBranch */
  targetBranch?: string;
  /** 合并成功后是否安全清理 worktree 与已合并分支（默认 false） */
  cleanup?: boolean;
}

export interface WorktreeMergeSuccess {
  sourceBranch: string;
  targetBranch: string;
  strategy: 'fast-forward' | 'merge-commit';
  previousHead: string;
  mergedHead: string;
  commitsMerged: number;
  worktreeRemoved: boolean;
  branchDeleted: boolean;
  cleanupWarning?: string;
}

export interface WorktreeMergeFailure {
  ok: false;
  code: WorktreeMergeErrorCode;
  error: string;
  conflictedFiles?: string[];
}

export type WorktreeMergeResult = { ok: true; value: WorktreeMergeSuccess } | WorktreeMergeFailure;
