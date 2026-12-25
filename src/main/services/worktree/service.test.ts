import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setGitExecutablePath } from '../../../shared/gitExecutable';
import {
  clearSquashMergeCache,
  collectWorktreeStatuses,
  createSessionWorktree,
  deleteUntouchedSessionBranch,
  isSquashMerged,
  probeDispatchBase,
  rebuildSessionWorktree,
  removeSessionWorktree,
  repoIsClean,
  SquashMergeCache,
  worktreeStatus,
} from './service';
import { worktreeTrash } from './trash';

// 生产删除走 macOS background QoS，负载高时排队数秒；这里换成普通优先级，只验证接线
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

// 真实 git 仓库 + worktree 操作，放宽超时（参照 checkpoint.test.ts）
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

let repo: string;
let root: string;
let templateRepo: string;

beforeAll(() => {
  templateRepo = mkdtempSync(join(tmpdir(), 'enso-wt-tpl-'));
  runGit(templateRepo, 'init', '-q', '-b', 'main');
  runGit(templateRepo, 'config', 'user.name', 'test');
  runGit(templateRepo, 'config', 'user.email', 'test@test');
  writeFileSync(join(templateRepo, 'a.txt'), 'v1\n');
  runGit(templateRepo, 'add', '.');
  runGit(templateRepo, 'commit', '-q', '-m', 'init');
});

beforeEach(() => {
  clearSquashMergeCache();
  repo = mkdtempSync(join(tmpdir(), 'enso-wt-repo-'));
  rmSync(repo, { recursive: true, force: true });
  cpSync(templateRepo, repo, { recursive: true });
  root = mkdtempSync(join(tmpdir(), 'enso-wt-root-'));
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});
afterAll(() => {
  rmSync(templateRepo, { recursive: true, force: true });
});

describe('createSessionWorktree', () => {
  it('从 HEAD 创建 worktree，记录分支与基准', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'conv-abc12345',
      projectId: 'proj-1',
      root,
    });
    expect(existsSync(join(record.path, 'a.txt'))).toBe(true);
    expect(record.branch).toMatch(/^enso\//);
    expect(record.baseBranch).toBe('main');
    expect(record.baseCommit).toBe(runGit(repo, 'rev-parse', 'HEAD'));
    expect(record.path.startsWith(root)).toBe(true);
    // worktree 的当前分支是新分支
    expect(runGit(record.path, 'branch', '--show-current')).toBe(record.branch);
  });

  it('无提交的仓库报错', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'enso-wt-empty-'));
    runGit(empty, 'init', '-q');
    await expect(
      createSessionWorktree({ repoPath: empty, conversationId: 'c1', projectId: 'p1', root })
    ).rejects.toThrow(/no commits|提交/i);
    rmSync(empty, { recursive: true, force: true });
  });

  it('非 git 目录报错', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'enso-wt-plain-'));
    await expect(
      createSessionWorktree({ repoPath: plain, conversationId: 'c1', projectId: 'p1', root })
    ).rejects.toThrow();
    rmSync(plain, { recursive: true, force: true });
  });

  it('同会话重复创建生成不冲突的分支名', async () => {
    const a = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'conv-dup',
      projectId: 'p1',
      root,
    });
    const b = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'conv-dup',
      projectId: 'p1',
      root,
    });
    expect(b.branch).not.toBe(a.branch);
    expect(b.path).not.toBe(a.path);
  });

  it('指定基线与分支：从 baseRef 起新分支，分支名照用', async () => {
    runGit(repo, 'branch', 'feat/base');
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'conv-base',
      projectId: 'p1',
      root,
      baseRef: 'feat/base',
      branch: 'feat/dispatch-plus',
    });
    expect(record.branch).toBe('feat/dispatch-plus');
    expect(record.baseBranch).toBe('feat/base');
    expect(record.baseCommit).toBe(runGit(repo, 'rev-parse', 'feat/base'));
    expect(runGit(record.path, 'branch', '--show-current')).toBe('feat/dispatch-plus');
  });

  it('分支重名直接报错，不覆盖已有分支', async () => {
    runGit(repo, 'branch', 'feat/taken');
    const before = runGit(repo, 'rev-parse', 'feat/taken');
    await expect(
      createSessionWorktree({
        repoPath: repo,
        conversationId: 'conv-taken',
        projectId: 'p1',
        root,
        branch: 'feat/taken',
      })
    ).rejects.toThrow(/already exists/);
    expect(runGit(repo, 'rev-parse', 'feat/taken')).toBe(before);
  });

  it('baseRef 不存在时报错，不建任何东西', async () => {
    await expect(
      createSessionWorktree({
        repoPath: repo,
        conversationId: 'conv-noref',
        projectId: 'p1',
        root,
        baseRef: 'feat/missing',
      })
    ).rejects.toThrow();
    expect(runGit(repo, 'worktree', 'list')).not.toContain('conv-noref');
  });
});

describe('probeDispatchBase', () => {
  it('项目目录本身、它的 worktree 都算这个项目的检出', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'conv-probe',
      projectId: 'p1',
      root,
    });
    expect(await probeDispatchBase({ projectPath: repo })).toEqual({
      knownCheckout: true,
      sameRepo: true,
      baseRefExists: true,
      branchExists: false,
      branchValid: true,
    });
    const sameRepo = await probeDispatchBase({ projectPath: repo, checkout: record.path });
    expect(sameRepo.knownCheckout).toBe(true);
    expect(sameRepo.sameRepo).toBe(true);
  });

  it('别的仓库或别的目录一律不算这个项目的检出', async () => {
    const other = mkdtempSync(join(tmpdir(), 'enso-wt-other-'));
    runGit(other, 'init', '-q', '-b', 'main');
    const outside = await probeDispatchBase({ projectPath: repo, checkout: other });
    expect(outside.knownCheckout).toBe(false);
    expect(outside.sameRepo).toBe(false);
    const plain = mkdtempSync(join(tmpdir(), 'enso-wt-plain3-'));
    expect((await probeDispatchBase({ projectPath: repo, checkout: plain })).knownCheckout).toBe(
      false
    );
    rmSync(other, { recursive: true, force: true });
    rmSync(plain, { recursive: true, force: true });
  });

  it('查 baseRef 是否存在、分支是否重名与名字是否合法', async () => {
    runGit(repo, 'branch', 'feat/base');
    expect(
      await probeDispatchBase({ projectPath: repo, baseRef: 'feat/base', branch: 'feat/new' })
    ).toMatchObject({ baseRefExists: true, branchExists: false, branchValid: true });
    expect(
      await probeDispatchBase({ projectPath: repo, baseRef: 'feat/missing', branch: 'feat/base' })
    ).toMatchObject({ baseRefExists: false, branchExists: true });
    expect(
      (await probeDispatchBase({ projectPath: repo, branch: 'feat/../bad name' })).branchValid
    ).toBe(false);
  });
});

describe('worktreeStatus', () => {
  it('干净且无领先提交', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'c-clean',
      projectId: 'p1',
      root,
    });
    const status = await worktreeStatus(record);
    expect(status).toEqual({ exists: true, dirty: false, ahead: 0 });
  });

  it('未提交改动 → dirty；提交后 → ahead', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'c-dirty',
      projectId: 'p1',
      root,
    });
    writeFileSync(join(record.path, 'b.txt'), 'new\n');
    let status = await worktreeStatus(record);
    expect(status.dirty).toBe(true);
    expect(status.ahead).toBe(0);

    runGit(record.path, 'add', '.');
    runGit(record.path, 'commit', '-q', '-m', 'work');
    status = await worktreeStatus(record);
    expect(status.dirty).toBe(false);
    expect(status.ahead).toBe(1);
  });

  it('base 分支被删后回退到 baseCommit 计算 ahead', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'c-nobranch',
      projectId: 'p1',
      root,
    });
    writeFileSync(join(record.path, 'b.txt'), 'new\n');
    runGit(record.path, 'add', '.');
    runGit(record.path, 'commit', '-q', '-m', 'work');
    // 主工作树切走并删掉 main
    runGit(repo, 'checkout', '-q', '-b', 'other');
    runGit(repo, 'branch', '-D', 'main');
    const status = await worktreeStatus(record);
    expect(status.ahead).toBe(1);
  });

  it('worktree 目录被删 → exists=false', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'c-gone',
      projectId: 'p1',
      root,
    });
    rmSync(record.path, { recursive: true, force: true });
    const status = await worktreeStatus(record);
    expect(status.exists).toBe(false);
  });

  it('worktree 的 .git 丢失：很快返回 exists:false', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'conv-nogit',
      projectId: 'p1',
      root,
    });
    rmSync(join(record.path, '.git'), { force: true });
    const startedAt = Date.now();
    const status = await worktreeStatus(record, { timeoutMs: 5_000 });
    expect(status.exists).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  describe('git 挂住', () => {
    let fakeBin: string;
    let originalPath: string | undefined;
    beforeEach(() => {
      fakeBin = mkdtempSync(join(tmpdir(), 'enso-wt-fakegit-'));
      writeFileSync(join(fakeBin, 'git'), '#!/bin/sh\nexec sleep 30\n');
      chmodSync(join(fakeBin, 'git'), 0o755);
      originalPath = process.env.PATH;
    });
    afterEach(() => {
      process.env.PATH = originalPath;
      rmSync(fakeBin, { recursive: true, force: true });
    });

    it('超时后以错误收口，不当作不存在或干净', async () => {
      const record = await createSessionWorktree({
        repoPath: repo,
        conversationId: 'conv-hang',
        projectId: 'p1',
        root,
      });
      process.env.PATH = `${fakeBin}:${originalPath ?? ''}`;
      const startedAt = Date.now();
      await expect(worktreeStatus(record, { timeoutMs: 300 })).rejects.toThrow(/timed out/i);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    });
  });

  describe('squash-merge 检测与 (head, base) 缓存', () => {
    it('分支被 squash-merge 进 base 后（即使 base 前后有其他提交）ahead 归零；新增未合并提交后恢复 > 0', async () => {
      const record = await createSessionWorktree({
        repoPath: repo,
        conversationId: 'c-squash',
        projectId: 'p1',
        root,
      });
      writeFileSync(join(record.path, 'feat.txt'), 'part1\n');
      runGit(record.path, 'add', '.');
      runGit(record.path, 'commit', '-q', '-m', 'feat 1');
      writeFileSync(join(record.path, 'feat.txt'), 'part1\npart2\n');
      runGit(record.path, 'add', '.');
      runGit(record.path, 'commit', '-q', '-m', 'feat 2');

      // 合并前：领先 2 个提交
      expect(await worktreeStatus(record)).toEqual({ exists: true, dirty: false, ahead: 2 });

      // main 先有一个无关提交，再 squash-merge 该分支，再跟一个无关提交
      writeFileSync(join(repo, 'other-before.txt'), 'before\n');
      runGit(repo, 'add', '.');
      runGit(repo, 'commit', '-q', '-m', 'other before');
      runGit(repo, 'merge', '--squash', record.branch);
      runGit(repo, 'commit', '-q', '-m', 'squash feat');
      writeFileSync(join(repo, 'other-after.txt'), 'after\n');
      runGit(repo, 'add', '.');
      runGit(repo, 'commit', '-q', '-m', 'other after');

      // rev-list 仍然 > 0，但 merge-tree 判定树相等 → ahead 归零
      expect(Number.parseInt(runGit(record.path, 'rev-list', '--count', 'main..HEAD'), 10)).toBe(2);
      expect(await worktreeStatus(record)).toEqual({ exists: true, dirty: false, ahead: 0 });

      // squash-merge 后 worktree 存在未提交改动时，dirty 仍为 true、ahead 仍为 0
      writeFileSync(join(record.path, 'untracked.txt'), 'wip\n');
      expect(await worktreeStatus(record)).toEqual({ exists: true, dirty: true, ahead: 0 });
      rmSync(join(record.path, 'untracked.txt'));

      // squash-merge 后再追加新提交 → headSha 变化，重新检出未合并提交
      writeFileSync(join(record.path, 'follow-up.txt'), 'new\n');
      runGit(record.path, 'add', '.');
      runGit(record.path, 'commit', '-q', '-m', 'follow up');
      expect(await worktreeStatus(record)).toEqual({ exists: true, dirty: false, ahead: 3 });
    });

    it('与 base 有冲突的未合并分支保持 ahead > 0', async () => {
      const record = await createSessionWorktree({
        repoPath: repo,
        conversationId: 'c-conflict',
        projectId: 'p1',
        root,
      });
      writeFileSync(join(record.path, 'a.txt'), 'branch-change\n');
      runGit(record.path, 'add', '.');
      runGit(record.path, 'commit', '-q', '-m', 'branch change');
      writeFileSync(join(repo, 'a.txt'), 'main-change\n');
      runGit(repo, 'add', '.');
      runGit(repo, 'commit', '-q', '-m', 'main change');

      expect(await worktreeStatus(record)).toEqual({ exists: true, dirty: false, ahead: 1 });
    });

    it('命中 (headSha, baseSha) 缓存时不再重复执行 git merge-tree；head 或 base 变化才重新计算', async () => {
      const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      const wrapDir = mkdtempSync(join(tmpdir(), 'enso-wt-gitwrap-'));
      const logFile = join(wrapDir, 'merge-tree.log');
      const wrapper = join(wrapDir, 'git');
      writeFileSync(
        wrapper,
        `#!/bin/sh\nif [ "$1" = "merge-tree" ]; then echo "$*" >> "${logFile}"; fi\nexec "${realGit}" "$@"\n`
      );
      chmodSync(wrapper, 0o755);

      const countMergeTreeCalls = () =>
        existsSync(logFile)
          ? readFileSync(logFile, 'utf8')
              .split('\n')
              .filter((line) => line.trim().length > 0).length
          : 0;

      try {
        const record = await createSessionWorktree({
          repoPath: repo,
          conversationId: 'c-cache',
          projectId: 'p1',
          root,
        });
        writeFileSync(join(record.path, 'feat.txt'), 'v1\n');
        runGit(record.path, 'add', '.');
        runGit(record.path, 'commit', '-q', '-m', 'feat');
        runGit(repo, 'merge', '--squash', record.branch);
        runGit(repo, 'commit', '-q', '-m', 'squash feat');

        setGitExecutablePath(wrapper);

        // 连续三次查询同一 (headSha, baseSha)：merge-tree 只调用 1 次
        expect(await worktreeStatus(record)).toEqual({ exists: true, dirty: false, ahead: 0 });
        expect(await worktreeStatus(record)).toEqual({ exists: true, dirty: false, ahead: 0 });
        expect(await worktreeStatus(record)).toEqual({ exists: true, dirty: false, ahead: 0 });
        expect(countMergeTreeCalls()).toBe(1);

        // head 变化（追加新提交）：触发第 2 次 merge-tree，且再次刷新命中缓存
        writeFileSync(join(record.path, 'extra.txt'), 'v2\n');
        runGit(record.path, 'add', '.');
        runGit(record.path, 'commit', '-q', '-m', 'extra');
        expect(await worktreeStatus(record)).toEqual({ exists: true, dirty: false, ahead: 2 });
        expect(await worktreeStatus(record)).toEqual({ exists: true, dirty: false, ahead: 2 });
        expect(countMergeTreeCalls()).toBe(2);

        // base 变化（main 前进）：触发第 3 次 merge-tree
        writeFileSync(join(repo, 'main-extra.txt'), 'm\n');
        runGit(repo, 'add', '.');
        runGit(repo, 'commit', '-q', '-m', 'main extra');
        expect(await worktreeStatus(record)).toEqual({ exists: true, dirty: false, ahead: 2 });
        expect(countMergeTreeCalls()).toBe(3);
      } finally {
        setGitExecutablePath('');
        rmSync(wrapDir, { recursive: true, force: true });
      }
    });

    it('merge-tree 太慢超时：照常报未提交与领先提交数，不把整条状态变成未知', async () => {
      const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      const wrapDir = mkdtempSync(join(tmpdir(), 'enso-wt-slowmerge-'));
      const wrapper = join(wrapDir, 'git');
      writeFileSync(
        wrapper,
        `#!/bin/sh\nif [ "$1" = "merge-tree" ]; then exec sleep 30; fi\nexec "${realGit}" "$@"\n`
      );
      chmodSync(wrapper, 0o755);
      try {
        const record = await createSessionWorktree({
          repoPath: repo,
          conversationId: 'c-slow-merge',
          projectId: 'p1',
          root,
        });
        writeFileSync(join(record.path, 'feat.txt'), 'v1\n');
        runGit(record.path, 'add', '.');
        runGit(record.path, 'commit', '-q', '-m', 'feat');
        writeFileSync(join(record.path, 'wip.txt'), 'wip\n');
        setGitExecutablePath(wrapper);
        expect(await worktreeStatus(record, { timeoutMs: 1_500 })).toEqual({
          exists: true,
          dirty: true,
          ahead: 1,
        });
      } finally {
        setGitExecutablePath('');
        rmSync(wrapDir, { recursive: true, force: true });
      }
    });

    it('SquashMergeCache 按有界 LRU 淘汰最久未用条目，isSquashMerged 命中缓存不调用 runGit', async () => {
      const cache = new SquashMergeCache(2);
      const runner = vi.fn(async () => 'tree-base');

      expect(await isSquashMerged(repo, 'h1', 'b1', 'tree-base', { cache, runGit: runner })).toBe(
        true
      );
      // 同一对 (h1, b1) 再次查询命中缓存
      expect(await isSquashMerged(repo, 'h1', 'b1', 'tree-base', { cache, runGit: runner })).toBe(
        true
      );
      expect(runner).toHaveBeenCalledTimes(1);

      // 写入第 2 条 (h2, b1)，访问 (h1, b1) 使其变热，再写入第 3 条 (h3, b1) 淘汰 (h2, b1)
      expect(await isSquashMerged(repo, 'h2', 'b1', 'tree-other', { cache, runGit: runner })).toBe(
        false
      );
      expect(cache.get('h1', 'b1')).toBe(true);
      expect(await isSquashMerged(repo, 'h3', 'b1', 'tree-base', { cache, runGit: runner })).toBe(
        true
      );
      expect(cache.size).toBe(2);
      expect(cache.get('h2', 'b1')).toBeUndefined();
      expect(cache.get('h1', 'b1')).toBe(true);
      expect(cache.get('h3', 'b1')).toBe(true);
      expect(runner).toHaveBeenCalledTimes(3);
    });
  });
});

describe('collectWorktreeStatuses', () => {
  const fake = (conversationId: string, path: string) => ({
    conversationId,
    projectId: 'p1',
    repoPath: repo,
    path,
    branch: `enso/${conversationId}`,
    baseBranch: 'main',
    baseCommit: 'abc',
    createdAt: 1,
  });

  it('单条记录出错得到 error 条目，其余照常返回真实状态', async () => {
    const statuses = await collectWorktreeStatuses(
      [fake('ok', '/ok'), fake('broken', '/broken'), fake('gone', '/gone')],
      2,
      async (record) => {
        if (record.conversationId === 'broken') throw new Error('git status timed out');
        if (record.conversationId === 'gone') return { exists: false, dirty: false, ahead: 0 };
        return { exists: true, dirty: true, ahead: 2 };
      }
    );
    expect(statuses).toEqual({
      ok: { exists: true, dirty: true, ahead: 2 },
      broken: { exists: true, dirty: false, ahead: 0, error: 'git status timed out' },
      gone: { exists: false, dirty: false, ahead: 0 },
    });
  });

  describe('git 用不了', () => {
    let bin: string;
    beforeEach(() => {
      bin = mkdtempSync(join(tmpdir(), 'enso-wt-badgit-'));
    });
    afterEach(() => {
      setGitExecutablePath('');
      rmSync(bin, { recursive: true, force: true });
    });
    const worktree = (conversationId: string) =>
      createSessionWorktree({ repoPath: repo, conversationId, projectId: 'p1', root });

    it('没装 git：已有的 worktree 报没查清并带 missing-git，不报不存在', async () => {
      const record = await worktree('conv-no-git');
      setGitExecutablePath(join(bin, 'git'));
      expect(await collectWorktreeStatuses([record], 4)).toEqual({
        'conv-no-git': expect.objectContaining({ error: expect.any(String), code: 'missing-git' }),
      });
    });

    it('仓库归属被拒：已有的 worktree 报没查清并带 dubious-ownership，不报不存在', async () => {
      const record = await worktree('conv-dubious');
      const git = join(bin, 'git');
      writeFileSync(
        git,
        `#!/bin/sh\necho "fatal: detected dubious ownership in repository at '$PWD'" >&2\nexit 128\n`
      );
      chmodSync(git, 0o755);
      setGitExecutablePath(git);
      expect(await collectWorktreeStatuses([record], 4)).toEqual({
        'conv-dubious': expect.objectContaining({
          error: expect.any(String),
          code: 'dubious-ownership',
        }),
      });
    });
  });
});

describe('repoIsClean', () => {
  it('干净仓库 true，有未提交改动 false', async () => {
    expect(await repoIsClean(repo)).toBe(true);
    writeFileSync(join(repo, 'a.txt'), 'changed\n');
    expect(await repoIsClean(repo)).toBe(false);
  });

  it('非 git 目录报错', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'enso-wt-plain2-'));
    await expect(repoIsClean(plain)).rejects.toThrow();
    rmSync(plain, { recursive: true, force: true });
  });
});

describe('removeSessionWorktree', () => {
  it('删除 worktree 目录并保留分支', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'c-rm',
      projectId: 'p1',
      root,
    });
    // 弄脏也要能强制删（拦截确认在上层，service 层执行即强制）
    writeFileSync(join(record.path, 'dirty.txt'), 'x\n');
    await removeSessionWorktree(record);
    expect(existsSync(record.path)).toBe(false);
    // 分支保留
    expect(runGit(repo, 'branch', '--list', record.branch)).toContain(record.branch);
    // git 元数据已清（可重复创建同名不报错）
    expect(runGit(repo, 'worktree', 'list')).not.toContain(record.path);
  });

  it('给了托管根时改名进 .trash 立即返回，登记已清、分支保留', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'c-rm3',
      projectId: 'p1',
      root,
    });
    await removeSessionWorktree(record, root);
    expect(existsSync(record.path)).toBe(false);
    expect(runGit(repo, 'worktree', 'list')).not.toContain(record.path);
    expect(runGit(repo, 'branch', '--list', record.branch)).toContain(record.branch);
    await worktreeTrash.idle();
    expect(readdirSync(join(root, '.trash'))).toEqual([]);
  });

  it('目录已被手动删除时也能清理元数据不报错', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'c-rm2',
      projectId: 'p1',
      root,
    });
    rmSync(record.path, { recursive: true, force: true });
    await expect(removeSessionWorktree(record)).resolves.toBeUndefined();
    expect(runGit(repo, 'worktree', 'list')).not.toContain(record.path);
  });
});

describe('deleteUntouchedSessionBranch', () => {
  it('worktree 删掉后，还停在基线上的分支一并删除', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'c-untouched',
      projectId: 'p1',
      root,
    });
    await removeSessionWorktree(record, root);
    await deleteUntouchedSessionBranch(record);
    expect(runGit(repo, 'branch', '--list', record.branch)).toBe('');
  });

  it('分支上有新提交就保留', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'c-touched',
      projectId: 'p1',
      root,
    });
    writeFileSync(join(record.path, 'b.txt'), 'b\n');
    runGit(record.path, 'add', '.');
    runGit(record.path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'b');
    await removeSessionWorktree(record, root);
    await deleteUntouchedSessionBranch(record);
    expect(runGit(repo, 'branch', '--list', record.branch)).toContain(record.branch);
  });
});

describe('rebuildSessionWorktree', () => {
  it('分支仍在：从记录分支重建，保留已提交的工作', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'c-rebuild',
      projectId: 'p1',
      root,
    });
    writeFileSync(join(record.path, 'work.txt'), 'done\n');
    runGit(record.path, 'add', '.');
    runGit(record.path, 'commit', '-q', '-m', 'work');
    rmSync(record.path, { recursive: true, force: true });
    runGit(repo, 'worktree', 'prune');

    const rebuilt = await rebuildSessionWorktree(record, root);
    expect(rebuilt.branch).toBe(record.branch);
    expect(existsSync(join(rebuilt.path, 'work.txt'))).toBe(true);
  });

  it('分支也没了：从 baseCommit 重建新分支', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'c-rebuild2',
      projectId: 'p1',
      root,
    });
    rmSync(record.path, { recursive: true, force: true });
    runGit(repo, 'worktree', 'prune');
    runGit(repo, 'branch', '-D', record.branch);

    const rebuilt = await rebuildSessionWorktree(record, root);
    expect(existsSync(join(rebuilt.path, 'a.txt'))).toBe(true);
    expect(rebuilt.baseCommit).toBe(record.baseCommit);
    expect(runGit(rebuilt.path, 'rev-parse', 'HEAD')).toBe(record.baseCommit);
  });
});

describe('.worktreeinclude 接线', () => {
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

  beforeEach(() => {
    writeFileSync(join(repo, '.gitignore'), '.env\n');
    writeFileSync(join(repo, '.worktreeinclude'), '.env\n');
    runGit(repo, 'add', '.gitignore', '.worktreeinclude');
    runGit(repo, 'commit', '-q', '-m', 'include');
    writeFileSync(join(repo, '.env'), 'TOKEN=local\n');
  });

  it('新建 worktree 后复制被忽略的清单文件并记日志', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const record = await createSessionWorktree({
        repoPath: repo,
        conversationId: 'c-include',
        projectId: 'p1',
        root,
      });
      expect(readFileSync(join(record.path, '.env'), 'utf8')).toBe('TOKEN=local\n');
      expect(log).toHaveBeenCalledWith(
        `[worktree] .worktreeinclude copied 1 files into ${record.path} (0 already present)`
      );
    } finally {
      log.mockRestore();
    }
  });

  it('重建 worktree 也复制', async () => {
    const record = await createSessionWorktree({
      repoPath: repo,
      conversationId: 'c-include-rebuild',
      projectId: 'p1',
      root,
    });
    rmSync(record.path, { recursive: true, force: true });
    runGit(repo, 'worktree', 'prune');

    const rebuilt = await rebuildSessionWorktree(record, root);
    expect(readFileSync(join(rebuilt.path, '.env'), 'utf8')).toBe('TOKEN=local\n');
  });

  it.skipIf(process.platform === 'win32' || isRoot)(
    '复制出错只记警告，worktree 照常创建',
    async () => {
      chmodSync(join(repo, '.worktreeinclude'), 0o000);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const record = await createSessionWorktree({
          repoPath: repo,
          conversationId: 'c-include-fail',
          projectId: 'p1',
          root,
        });
        expect(runGit(record.path, 'branch', '--show-current')).toBe(record.branch);
        expect(existsSync(join(record.path, '.env'))).toBe(false);
        expect(warn).toHaveBeenCalledWith(
          '[worktree] .worktreeinclude copy failed (non-fatal):',
          expect.any(Error)
        );
      } finally {
        warn.mockRestore();
        chmodSync(join(repo, '.worktreeinclude'), 0o644);
      }
    }
  );
});
