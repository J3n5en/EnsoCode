/**
 * 会话级 git worktree 的安全本地合并操作（零 electron 依赖，可独立测试）。
 *
 * 原则：
 * - 合并前严格预检主仓与 worktree 工作区，任一脏或有进行中操作直接拒绝，不动现场；
 * - 合并冲突自动 `git merge --abort` 并还原现场；
 * - 清理阶段严禁使用 `git branch -D` / `--force`，只允许安全删除已合并分支（`git branch -d`）。
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import type {
  SessionWorktree,
  WorktreeMergeFailure,
  WorktreeMergeResult,
} from '../../../shared/types/worktree';
import { removeSessionWorktree } from './service';

const IN_PROGRESS_REFS = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'] as const;

export interface MergeWorktreeOptions {
  /** 目标本地分支，缺省使用 record.baseBranch */
  targetBranch?: string;
  /** 合并成功后是否安全清理 worktree 与已合并分支（默认 false） */
  cleanup?: boolean;
  /** worktree 托管根目录（传给 removeSessionWorktree 的回收站快路径） */
  root?: string;
}

function git(cwd: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (!error) resolve(stdout.trim());
      else reject(new Error(`git ${args[0]} failed: ${stderr.trim() || error.message}`));
    });
  });
}

async function gitOk(cwd: string, ...args: string[]): Promise<boolean> {
  try {
    await git(cwd, ...args);
    return true;
  } catch {
    return false;
  }
}

async function hasInProgressOperation(cwd: string): Promise<boolean> {
  for (const ref of IN_PROGRESS_REFS) {
    if (await gitOk(cwd, 'rev-parse', '--verify', '--quiet', ref)) return true;
  }
  return false;
}

async function isValidLocalBranchName(repoPath: string, branch: string): Promise<boolean> {
  if (!branch || branch.startsWith('-')) return false;
  return gitOk(repoPath, 'check-ref-format', '--branch', branch);
}

async function localBranchExists(repoPath: string, branch: string): Promise<boolean> {
  return gitOk(repoPath, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
}

function fail(
  code: WorktreeMergeFailure['code'],
  error: string,
  conflictedFiles?: string[]
): WorktreeMergeFailure {
  return {
    ok: false,
    code,
    error,
    ...(conflictedFiles && conflictedFiles.length > 0 ? { conflictedFiles } : {}),
  };
}

/**
 * 仅使用 `git branch -d` 安全删除已合并的本地分支，绝不使用 `-D` 或 `--force`。
 * 未合并分支会被 git 拒绝并完整保留。
 */
export async function deleteMergedBranch(
  repoPath: string,
  branch: string
): Promise<{ deleted: boolean; error?: string }> {
  if (!(await isValidLocalBranchName(repoPath, branch))) {
    return { deleted: false, error: `Invalid branch name: ${branch}` };
  }
  try {
    await git(repoPath, 'branch', '-d', branch);
    return { deleted: true };
  } catch (error) {
    return {
      deleted: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * 将会话 worktree 分支安全合并回目标本地基线分支。
 */
export async function mergeWorktreeIntoBase(
  record: SessionWorktree,
  options: MergeWorktreeOptions = {}
): Promise<WorktreeMergeResult> {
  if (
    !existsSync(record.repoPath) ||
    !(await gitOk(record.repoPath, 'rev-parse', '--is-inside-work-tree'))
  ) {
    return fail('unavailable', `Main repository is unavailable: ${record.repoPath}`);
  }
  if (
    !existsSync(record.path) ||
    !(await gitOk(record.path, 'rev-parse', '--is-inside-work-tree'))
  ) {
    return fail('worktree-missing', `Worktree directory is missing: ${record.path}`);
  }

  if (await hasInProgressOperation(record.repoPath)) {
    return fail('busy', 'Main repository has an in-progress git operation.');
  }
  if (await hasInProgressOperation(record.path)) {
    return fail('busy', 'Worktree has an in-progress git operation.');
  }

  const targetBranch = (options.targetBranch ?? record.baseBranch ?? '').trim();
  if (!targetBranch) {
    return fail('target-branch-missing', 'No target base branch is configured for this worktree.');
  }
  if (!(await isValidLocalBranchName(record.repoPath, targetBranch))) {
    return fail('invalid-branch', `Invalid target branch name: ${targetBranch}`);
  }
  if (!(await localBranchExists(record.repoPath, targetBranch))) {
    return fail('target-branch-missing', `Target branch "${targetBranch}" does not exist.`);
  }

  const sourceBranch = await git(record.path, 'branch', '--show-current').catch(() => '');
  if (!sourceBranch || !(await isValidLocalBranchName(record.repoPath, sourceBranch))) {
    return fail('invalid-branch', 'Worktree is not on a valid local branch.');
  }
  if (!(await localBranchExists(record.repoPath, sourceBranch))) {
    return fail('invalid-branch', `Worktree branch "${sourceBranch}" does not exist.`);
  }
  if (sourceBranch === targetBranch) {
    return fail('same-branch', `Worktree branch and target branch are both "${targetBranch}".`);
  }

  // 严格脏检查：任一侧有未提交修改或未跟踪文件，直接拒绝且不动现场
  const repoPorcelain = await git(record.repoPath, 'status', '--porcelain');
  if (repoPorcelain.length > 0) {
    return fail(
      'repo-dirty',
      'Main repository has uncommitted changes. Commit or stash them before merging.'
    );
  }
  const worktreePorcelain = await git(record.path, 'status', '--porcelain');
  if (worktreePorcelain.length > 0) {
    return fail(
      'worktree-dirty',
      'Worktree has uncommitted changes. Commit or stash them before merging.'
    );
  }

  const aheadRaw = await git(
    record.repoPath,
    'rev-list',
    '--count',
    `refs/heads/${targetBranch}..refs/heads/${sourceBranch}`
  );
  const ahead = Number.parseInt(aheadRaw, 10);
  if (!Number.isFinite(ahead) || ahead <= 0) {
    return fail(
      'no-commits-ahead',
      `Branch "${sourceBranch}" has no new commits ahead of "${targetBranch}".`
    );
  }

  const previousHead = await git(record.repoPath, 'rev-parse', `refs/heads/${targetBranch}`);
  const isFastForward = await gitOk(
    record.repoPath,
    'merge-base',
    '--is-ancestor',
    previousHead,
    `refs/heads/${sourceBranch}`
  );

  const originalBranch = (await git(record.repoPath, 'branch', '--show-current')) || null;
  const originalHead = await git(record.repoPath, 'rev-parse', 'HEAD');
  const needCheckout = originalBranch !== targetBranch;

  if (needCheckout) {
    try {
      await git(record.repoPath, 'checkout', targetBranch);
    } catch (error) {
      return fail(
        'git-error',
        `Could not switch main repository to "${targetBranch}": ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  try {
    try {
      await git(record.repoPath, 'merge', '--no-edit', sourceBranch);
    } catch (error) {
      const conflictedRaw = await git(
        record.repoPath,
        'diff',
        '--name-only',
        '--diff-filter=U'
      ).catch(() => '');
      const conflictedFiles = conflictedRaw
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const mergeInProgress = await gitOk(
        record.repoPath,
        'rev-parse',
        '--verify',
        '--quiet',
        'MERGE_HEAD'
      );
      if (mergeInProgress || conflictedFiles.length > 0) {
        await git(record.repoPath, 'merge', '--abort').catch(() => {});
        return fail(
          'merge-conflict',
          `Merge conflict while merging "${sourceBranch}" into "${targetBranch}"; merge aborted.`,
          conflictedFiles
        );
      }
      return fail('git-error', error instanceof Error ? error.message : String(error));
    }

    const mergedHead = await git(record.repoPath, 'rev-parse', 'HEAD');
    const strategy = isFastForward ? 'fast-forward' : 'merge-commit';

    let worktreeRemoved = false;
    let branchDeleted = false;
    let cleanupWarning: string | undefined;

    if (options.cleanup) {
      try {
        await removeSessionWorktree(record, options.root);
        worktreeRemoved = true;
      } catch (error) {
        cleanupWarning = `Merged successfully, but failed to remove worktree: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (worktreeRemoved) {
        // 必须在主仓仍处于 targetBranch 时执行 `git branch -d`，确保 git 以 targetBranch 校验可达性
        const branchResult = await deleteMergedBranch(record.repoPath, sourceBranch);
        branchDeleted = branchResult.deleted;
        if (!branchResult.deleted) {
          cleanupWarning = `Merged successfully, but branch "${sourceBranch}" was not deleted: ${branchResult.error ?? 'unknown error'}`;
        }
      }
    }

    return {
      ok: true,
      value: {
        sourceBranch,
        targetBranch,
        strategy,
        previousHead,
        mergedHead,
        commitsMerged: ahead,
        worktreeRemoved,
        branchDeleted,
        ...(cleanupWarning ? { cleanupWarning } : {}),
      },
    };
  } finally {
    if (needCheckout) {
      if (originalBranch) {
        await git(record.repoPath, 'checkout', originalBranch).catch(() => {});
      } else {
        await git(record.repoPath, 'checkout', '--detach', originalHead).catch(() => {});
      }
    }
  }
}
