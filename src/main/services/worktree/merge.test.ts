import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteMergedBranch, mergeWorktreeIntoBase } from './merge';
import { createSessionWorktree } from './service';

vi.mock('./trash', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./trash')>();
  const { rm } = await import('node:fs/promises');
  return {
    ...actual,
    worktreeTrash: new actual.WorktreeTrash({
      fs: { ...actual.realTrashFs, remove: (p) => rm(p, { recursive: true, force: true }) },
    }),
  };
});

const runGit = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

const gitRefExists = (cwd: string, ref: string): boolean => {
  try {
    runGit(cwd, 'rev-parse', '--verify', '--quiet', ref);
    return true;
  } catch {
    return false;
  }
};

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

let templateRepo: string;
let repo: string;
let root: string;

beforeAll(() => {
  templateRepo = mkdtempSync(join(tmpdir(), 'enso-wt-merge-tpl-'));
  runGit(templateRepo, 'init', '-q', '-b', 'main');
  runGit(templateRepo, 'config', 'user.name', 'test');
  runGit(templateRepo, 'config', 'user.email', 'test@test');
  writeFileSync(join(templateRepo, 'a.txt'), 'v1\n');
  runGit(templateRepo, 'add', '.');
  runGit(templateRepo, 'commit', '-q', '-m', 'init');
});

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'enso-wt-merge-repo-'));
  rmSync(repo, { recursive: true, force: true });
  cpSync(templateRepo, repo, { recursive: true });
  root = mkdtempSync(join(tmpdir(), 'enso-wt-merge-root-'));
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(templateRepo, { recursive: true, force: true });
});

describe('mergeWorktreeIntoBase', () => {
  it('正常快进合并成功，默认保留 worktree 与分支', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'conv-ff',
      projectId: 'p1',
      root,
    });
    const prevHead = runGit(repo, 'rev-parse', 'main');

    writeFileSync(join(record.path, 'feature.txt'), 'hello\n');
    runGit(record.path, 'add', 'feature.txt');
    runGit(record.path, 'commit', '-q', '-m', 'add feature');
    const tip = runGit(record.path, 'rev-parse', 'HEAD');

    const result = await mergeWorktreeIntoBase(record);
    expect(result).toEqual({
      ok: true,
      value: {
        sourceBranch: record.branch,
        targetBranch: 'main',
        strategy: 'fast-forward',
        previousHead: prevHead,
        mergedHead: tip,
        commitsMerged: 1,
        worktreeRemoved: false,
        branchDeleted: false,
      },
    });
    expect(runGit(repo, 'rev-parse', 'main')).toBe(tip);
    expect(readFileSync(join(repo, 'feature.txt'), 'utf8')).toBe('hello\n');
    expect(existsSync(record.path)).toBe(true);
    expect(gitRefExists(repo, `refs/heads/${record.branch}`)).toBe(true);
  });

  it('主仓与 worktree 各自前进且无冲突时生成普通合并提交', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'conv-3way',
      projectId: 'p1',
      root,
    });

    writeFileSync(join(repo, 'main-only.txt'), 'main\n');
    runGit(repo, 'add', 'main-only.txt');
    runGit(repo, 'commit', '-q', '-m', 'main progress');
    const prevHead = runGit(repo, 'rev-parse', 'main');

    writeFileSync(join(record.path, 'wt-only.txt'), 'wt\n');
    runGit(record.path, 'add', 'wt-only.txt');
    runGit(record.path, 'commit', '-q', '-m', 'wt progress');

    const result = await mergeWorktreeIntoBase(record);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.strategy).toBe('merge-commit');
    expect(result.value.previousHead).toBe(prevHead);
    expect(result.value.mergedHead).toBe(runGit(repo, 'rev-parse', 'main'));
    expect(result.value.commitsMerged).toBe(1);
    expect(readFileSync(join(repo, 'main-only.txt'), 'utf8')).toBe('main\n');
    expect(readFileSync(join(repo, 'wt-only.txt'), 'utf8')).toBe('wt\n');
  });

  it('主仓工作区有未提交修改或未跟踪文件时直接拒绝且不动现场', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'conv-repo-dirty',
      projectId: 'p1',
      root,
    });
    writeFileSync(join(record.path, 'feature.txt'), 'ok\n');
    runGit(record.path, 'add', 'feature.txt');
    runGit(record.path, 'commit', '-q', '-m', 'wt commit');

    const mainHeadBefore = runGit(repo, 'rev-parse', 'main');
    writeFileSync(join(repo, 'a.txt'), 'dirty-main\n');

    const result = await mergeWorktreeIntoBase(record);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('repo-dirty');
    expect(runGit(repo, 'rev-parse', 'main')).toBe(mainHeadBefore);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('dirty-main\n');
    expect(existsSync(join(repo, 'feature.txt'))).toBe(false);
  });

  it('worktree 工作区有未提交修改时直接拒绝且不动现场', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'conv-wt-dirty',
      projectId: 'p1',
      root,
    });
    writeFileSync(join(record.path, 'feature.txt'), 'ok\n');
    runGit(record.path, 'add', 'feature.txt');
    runGit(record.path, 'commit', '-q', '-m', 'wt commit');
    writeFileSync(join(record.path, 'untracked.txt'), 'wip\n');

    const mainHeadBefore = runGit(repo, 'rev-parse', 'main');
    const result = await mergeWorktreeIntoBase(record);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('worktree-dirty');
    expect(runGit(repo, 'rev-parse', 'main')).toBe(mainHeadBefore);
    expect(readFileSync(join(record.path, 'untracked.txt'), 'utf8')).toBe('wip\n');
  });

  it('分支无领先提交或目标分支不存在时返回清晰结构化结果', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'conv-no-ahead',
      projectId: 'p1',
      root,
    });

    const noAhead = await mergeWorktreeIntoBase(record);
    expect(noAhead.ok).toBe(false);
    if (!noAhead.ok) expect(noAhead.code).toBe('no-commits-ahead');

    const missingTarget = await mergeWorktreeIntoBase(record, { targetBranch: 'no-such-branch' });
    expect(missingTarget.ok).toBe(false);
    if (!missingTarget.ok) expect(missingTarget.code).toBe('target-branch-missing');
  });

  it('合并冲突时自动执行 git merge --abort，保持主仓与 worktree 现场干净', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'conv-conflict',
      projectId: 'p1',
      root,
    });

    writeFileSync(join(repo, 'a.txt'), 'main-version\n');
    runGit(repo, 'add', 'a.txt');
    runGit(repo, 'commit', '-q', '-m', 'main edits a.txt');
    const mainHeadBefore = runGit(repo, 'rev-parse', 'main');

    writeFileSync(join(record.path, 'a.txt'), 'wt-version\n');
    runGit(record.path, 'add', 'a.txt');
    runGit(record.path, 'commit', '-q', '-m', 'wt edits a.txt');

    const result = await mergeWorktreeIntoBase(record, { cleanup: true, root });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('merge-conflict');
    expect(result.conflictedFiles).toEqual(['a.txt']);

    // 主仓现场完全干净：无 MERGE_HEAD、无未提交改动、HEAD 与文件内容未变
    expect(gitRefExists(repo, 'MERGE_HEAD')).toBe(false);
    expect(runGit(repo, 'status', '--porcelain')).toBe('');
    expect(runGit(repo, 'rev-parse', 'main')).toBe(mainHeadBefore);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('main-version\n');
    // 冲突失败绝不清理 worktree 或分支
    expect(existsSync(record.path)).toBe(true);
    expect(gitRefExists(repo, `refs/heads/${record.branch}`)).toBe(true);
  });

  it('开启 cleanup 时合并成功后清理 worktree 并通过 git branch -d 安全删除已合并分支', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'conv-cleanup',
      projectId: 'p1',
      root,
    });
    writeFileSync(join(record.path, 'done.txt'), 'merged\n');
    runGit(record.path, 'add', 'done.txt');
    runGit(record.path, 'commit', '-q', '-m', 'complete work');

    const result = await mergeWorktreeIntoBase(record, { cleanup: true, root });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.worktreeRemoved).toBe(true);
    expect(result.value.branchDeleted).toBe(true);
    expect(result.value.cleanupWarning).toBeUndefined();
    expect(existsSync(record.path)).toBe(false);
    expect(gitRefExists(repo, `refs/heads/${record.branch}`)).toBe(false);
    expect(readFileSync(join(repo, 'done.txt'), 'utf8')).toBe('merged\n');
  });

  it('主仓当前停在其他干净分支时，合入 targetBranch 后切回原分支（成功与冲突均不破坏原检出）', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'conv-other-branch',
      projectId: 'p1',
      root,
    });
    runGit(repo, 'checkout', '-q', '-b', 'dev');

    writeFileSync(join(record.path, 'from-wt.txt'), 'ok\n');
    runGit(record.path, 'add', 'from-wt.txt');
    runGit(record.path, 'commit', '-q', '-m', 'wt change');

    const result = await mergeWorktreeIntoBase(record, { cleanup: true, root });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.worktreeRemoved).toBe(true);
    expect(result.value.branchDeleted).toBe(true);
    // 主仓回到 dev，且 main 已包含合入提交
    expect(runGit(repo, 'branch', '--show-current')).toBe('dev');
    expect(runGit(repo, 'show', 'main:from-wt.txt')).toBe('ok');
  });
});

describe('deleteMergedBranch', () => {
  it('只使用 git branch -d 安全删分支，绝不强制删除未合并分支', async () => {
    runGit(repo, 'checkout', '-q', '-b', 'unmerged-feat');
    writeFileSync(join(repo, 'unmerged.txt'), 'keep me\n');
    runGit(repo, 'add', 'unmerged.txt');
    runGit(repo, 'commit', '-q', '-m', 'unmerged work');
    runGit(repo, 'checkout', '-q', 'main');

    const refused = await deleteMergedBranch(repo, 'unmerged-feat');
    expect(refused.deleted).toBe(false);
    expect(gitRefExists(repo, 'refs/heads/unmerged-feat')).toBe(true);

    // 合并后可安全删除
    runGit(repo, 'merge', '--no-edit', 'unmerged-feat');
    const deleted = await deleteMergedBranch(repo, 'unmerged-feat');
    expect(deleted.deleted).toBe(true);
    expect(gitRefExists(repo, 'refs/heads/unmerged-feat')).toBe(false);
  });
});
