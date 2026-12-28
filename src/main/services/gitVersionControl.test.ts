import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setGitExecutablePath } from '../../shared/gitExecutable';
import {
  GitOperationError,
  GitRepository,
  parseGitStatus,
  validateGitPath,
} from './gitVersionControl';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
let templateRoot: string;
let root: string;
let repo: string;
beforeAll(() => {
  templateRoot = mkdtempSync(join(tmpdir(), 'enso-git-panel-tpl-'));
  const templateRepo = join(templateRoot, 'repo');
  git(templateRoot, 'init', '-q', '-b', 'main', templateRepo);
  git(templateRepo, 'config', 'core.autocrlf', 'false');
  git(templateRepo, 'config', 'user.name', 'test');
  git(templateRepo, 'config', 'user.email', 'test@example.com');
});
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'enso-git-panel-'));
  rmSync(root, { recursive: true, force: true });
  cpSync(templateRoot, root, { recursive: true });
  repo = join(root, 'repo');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
afterAll(() => {
  rmSync(templateRoot, { recursive: true, force: true });
});

describe('Git 版本管理', () => {
  it('初始仓库可暂存、取消暂存并创建首个提交', async () => {
    const repository = await GitRepository.open(repo);
    expect(await repository.history()).toEqual({ ok: true, commits: [], hasMore: false });
    writeFileSync(join(repo, 'a.txt'), 'first\n');
    await repository.stage(['a.txt']);
    expect((await repository.status()).staged).toEqual([{ path: 'a.txt', status: 'added' }]);
    await repository.unstage();
    expect(git(repo, 'ls-files')).toBe('');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('first\n');
    await repository.stage();
    await repository.commit('首个提交');
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('首个提交');
  });

  it('changeDiffs 分别给出 staged / unstaged diff，未跟踪文件只列路径', async () => {
    const repository = await GitRepository.open(repo);
    expect(await repository.changeDiffs()).toEqual({ staged: '', unstaged: '' });
    writeFileSync(join(repo, 'a.txt'), 'first\n');
    await repository.stage(['a.txt']);
    writeFileSync(join(repo, 'a.txt'), 'first\nsecond\n');
    writeFileSync(join(repo, 'new.txt'), 'secret body\n');
    const diffs = await repository.changeDiffs();
    expect(diffs.staged).toContain('+first');
    expect(diffs.staged).not.toContain('second');
    expect(diffs.unstaged).toContain('+second');
    expect(diffs.unstaged).toContain('new untracked file: new.txt');
    expect(diffs.unstaged).not.toContain('secret body');
  });

  it('changeDiffs 不改写索引：stat 过期的已跟踪文件也不触发 index 刷新', async () => {
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    writeFileSync(join(repo, 'b.txt'), 'base\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    const later = new Date(Date.now() + 5_000);
    utimesSync(join(repo, 'a.txt'), later, later);
    writeFileSync(join(repo, 'b.txt'), 'changed\n');
    utimesSync(join(repo, 'b.txt'), later, later);
    const index = join(repo, '.git', 'index');
    const before = readFileSync(index);
    const diffs = await (await GitRepository.open(repo)).changeDiffs();
    expect(diffs.unstaged).toContain('+changed');
    expect(diffs.unstaged).not.toContain('a.txt');
    expect(readFileSync(index).equals(before)).toBe(true);
  });

  it('status 不改写索引：内容没变、只更新了 mtime 的文件仍显示为未修改', async () => {
    const file = join(repo, 'a.txt');
    writeFileSync(file, 'same\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const touched = new Date();
    utimesSync(file, touched, touched);
    const index = join(repo, '.git', 'index');
    const before = readFileSync(index);
    const status = await (await GitRepository.open(repo)).status();
    expect(status.unstaged).toEqual([]);
    expect(status.staged).toEqual([]);
    expect(readFileSync(index).equals(before)).toBe(true);
  });

  it('工作区是仓库子目录时，status 带上它在仓库里的前缀；文件路径仍相对仓库顶层', async () => {
    const web = join(repo, 'packages', 'web');
    mkdirSync(join(web, 'src'), { recursive: true });
    writeFileSync(join(repo, 'README.md'), 'root\n');
    writeFileSync(join(web, 'README.md'), 'web\n');
    writeFileSync(join(web, 'src', 'a.ts'), 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    writeFileSync(join(repo, 'README.md'), 'root changed\n');
    writeFileSync(join(web, 'src', 'a.ts'), 'a changed\n');

    expect(await (await GitRepository.open(web)).status()).toMatchObject({
      prefix: 'packages/web',
      unstaged: [
        { path: 'README.md', status: 'modified' },
        { path: 'packages/web/src/a.ts', status: 'modified' },
      ],
    });
    expect(await (await GitRepository.open(repo)).status()).toMatchObject({ prefix: '' });
  });

  it('同一文件的暂存与未暂存内容独立展示，丢弃仅恢复到索引', async () => {
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    const repository = await GitRepository.open(repo);
    writeFileSync(join(repo, 'a.txt'), 'staged\n');
    await repository.stage(['a.txt']);
    writeFileSync(join(repo, 'a.txt'), 'working\n');
    const status = await repository.status();
    expect(status.staged).toEqual([{ path: 'a.txt', status: 'modified' }]);
    expect(status.unstaged).toEqual([{ path: 'a.txt', status: 'modified' }]);
    expect(await repository.fileDiff('a.txt', true)).toMatchObject({
      oldText: 'base\n',
      newText: 'staged\n',
    });
    expect(await repository.fileDiff('a.txt', false)).toMatchObject({
      oldText: 'staged\n',
      newText: 'working\n',
    });
    await repository.discard(['a.txt'], false);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('staged\n');
    expect(git(repo, 'show', ':a.txt')).toBe('staged');
  });

  it('未跟踪文件删除必须确认，且批量校验失败时不先删除其他文件', async () => {
    const repository = await GitRepository.open(repo);
    writeFileSync(join(repo, 'keep.txt'), 'keep');
    await expect(repository.discard(['keep.txt'], false)).rejects.toThrow();
    await expect(repository.discard(['keep.txt', '../outside'], true)).rejects.toThrow();
    expect(readFileSync(join(repo, 'keep.txt'), 'utf8')).toBe('keep');
    await repository.discard(['keep.txt'], true);
    expect((await repository.status()).unstaged).toEqual([]);
  });

  it('文件被目录替换后拒绝暂存父路径，不能带入未选中的目录内容', async () => {
    writeFileSync(join(repo, 'a.txt'), 'base');
    writeFileSync(join(repo, 'b.txt'), 'base');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    unlinkSync(join(repo, 'a.txt'));
    mkdirSync(join(repo, 'a.txt'));
    writeFileSync(join(repo, 'a.txt', 'valuable.txt'), 'keep');
    writeFileSync(join(repo, 'b.txt'), 'changed');
    const repository = await GitRepository.open(repo);
    await expect(repository.stage(['b.txt', 'a.txt'])).rejects.toThrow();
    expect((await repository.status()).staged).toEqual([]);
    expect(readFileSync(join(repo, 'a.txt', 'valuable.txt'), 'utf8')).toBe('keep');
  });

  it('文件被目录替换后拒绝丢弃，校验完全部目标前不恢复其他文件', async () => {
    writeFileSync(join(repo, 'a.txt'), 'base');
    writeFileSync(join(repo, 'b.txt'), 'base');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    unlinkSync(join(repo, 'a.txt'));
    mkdirSync(join(repo, 'a.txt'));
    writeFileSync(join(repo, 'a.txt', 'valuable.txt'), 'keep');
    writeFileSync(join(repo, 'b.txt'), 'changed');
    const repository = await GitRepository.open(repo);
    await expect(repository.discard(['b.txt', 'a.txt'], false)).rejects.toThrow();
    expect(readFileSync(join(repo, 'a.txt', 'valuable.txt'), 'utf8')).toBe('keep');
    expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('changed');
    expect(git(repo, 'show', 'HEAD:a.txt')).toBe('base');
  });

  it('取消暂存删除项不能递归取消未选中的暂存子项', async () => {
    writeFileSync(join(repo, 'a.txt'), 'base');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    unlinkSync(join(repo, 'a.txt'));
    mkdirSync(join(repo, 'a.txt'));
    writeFileSync(join(repo, 'a.txt', 'valuable.txt'), 'keep');
    git(repo, 'add', '--all');
    rmSync(join(repo, 'a.txt'), { recursive: true });
    const repository = await GitRepository.open(repo);
    const before = (await repository.status()).staged;
    await expect(repository.unstage(['a.txt'])).rejects.toThrow();
    expect((await repository.status()).staged).toEqual(before);
    expect(git(repo, 'show', ':a.txt/valuable.txt')).toBe('keep');
  });

  it('取消暂存子路径不能移除未选中的暂存父路径文件', async () => {
    mkdirSync(join(repo, 'folder'));
    writeFileSync(join(repo, 'folder', 'a.txt'), 'base');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    git(repo, 'rm', '-r', 'folder');
    writeFileSync(join(repo, 'folder'), 'replacement');
    git(repo, 'add', 'folder');
    unlinkSync(join(repo, 'folder'));
    const repository = await GitRepository.open(repo);
    const before = (await repository.status()).staged;
    await expect(repository.unstage(['folder/a.txt'])).rejects.toThrow();
    expect((await repository.status()).staged).toEqual(before);
    expect(git(repo, 'show', ':folder')).toBe('replacement');
  });

  it('仅提交暂存区，保留未暂存内容，并可分页查看首个提交 diff', async () => {
    const repository = await GitRepository.open(repo);
    writeFileSync(join(repo, 'a.txt'), 'staged\n');
    await repository.stage();
    writeFileSync(join(repo, 'a.txt'), 'working\n');
    await repository.commit('first');
    const hash = git(repo, 'rev-parse', 'HEAD');
    expect(git(repo, 'show', 'HEAD:a.txt')).toBe('staged');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('working\n');
    expect(await repository.commitFiles(hash)).toEqual({
      ok: true,
      files: [{ path: 'a.txt', status: 'added' }],
    });
    expect(await repository.commitDiff(hash, 'a.txt')).toEqual({
      ok: true,
      path: 'a.txt',
      oldText: '',
      newText: 'staged\n',
    });
    await repository.stage();
    await repository.commit('second');
    expect(await repository.history(0, 1)).toMatchObject({
      commits: [{ subject: 'second' }],
      hasMore: true,
    });
    expect(await repository.history(1, 1)).toMatchObject({
      commits: [{ subject: 'first' }],
      hasMore: false,
    });
  });

  it('二进制和大文件保留在列表且可暂存，预览返回明确不可用', async () => {
    writeFileSync(join(repo, 'binary.dat'), Buffer.from([1, 0, 2]));
    writeFileSync(join(repo, 'large.txt'), 'x'.repeat(2_000_001));
    const repository = await GitRepository.open(repo);
    expect((await repository.status()).unstaged).toHaveLength(2);
    await repository.stage();
    expect((await repository.status()).staged).toHaveLength(2);
    await expect(repository.fileDiff('binary.dat', true)).rejects.toMatchObject({
      unavailable: true,
    });
    await expect(repository.fileDiff('large.txt', true)).rejects.toMatchObject({
      unavailable: true,
    });
  });

  it('历史分页固定 head，新增提交不会让后续页重复或偏移', async () => {
    const repository = await GitRepository.open(repo);
    for (const message of ['first', 'second', 'third']) {
      writeFileSync(join(repo, 'a.txt'), message);
      await repository.stage();
      await repository.commit(message);
    }
    const head = git(repo, 'rev-parse', 'HEAD');
    expect(await repository.history(0, 1, head)).toMatchObject({
      commits: [{ subject: 'third' }],
      hasMore: true,
    });
    writeFileSync(join(repo, 'a.txt'), 'fourth');
    await repository.stage();
    await repository.commit('fourth');
    expect(await repository.history(1, 1, head)).toMatchObject({
      commits: [{ subject: 'second' }],
      hasMore: true,
    });
    expect(await repository.history(2, 1, head)).toMatchObject({
      commits: [{ subject: 'first' }],
      hasMore: false,
    });
    await expect(repository.history(0, 1, '--all')).rejects.toMatchObject({
      code: 'invalid-request',
    });
  });

  it('历史带上父提交：根提交为空，普通提交一个，merge 按 git 的顺序给两个', async () => {
    const repository = await GitRepository.open(repo);
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    await repository.stage();
    await repository.commit('base');
    const base = git(repo, 'rev-parse', 'HEAD');

    git(repo, 'checkout', '-q', '-b', 'side');
    writeFileSync(join(repo, 'b.txt'), 'side\n');
    await repository.stage();
    await repository.commit('side');
    const side = git(repo, 'rev-parse', 'HEAD');

    git(repo, 'checkout', '-q', 'main');
    writeFileSync(join(repo, 'a.txt'), 'main\n');
    await repository.stage();
    await repository.commit('main');
    const lineage = git(repo, 'rev-parse', 'HEAD');

    git(repo, 'merge', '--no-ff', '-m', 'merge side', 'side');
    const merge = git(repo, 'rev-parse', 'HEAD');

    const result = await repository.history();
    expect(result.ok).toBe(true);
    const byHash = new Map(
      (result.ok ? result.commits : []).map((entry) => [entry.hash, entry.parents])
    );
    expect(byHash.get(merge)).toEqual([lineage, side]);
    expect(byHash.get(side)).toEqual([base]);
    expect(byHash.get(base)).toEqual([]);
    // --decorate=full 不能影响 --topo-order 的提交顺序
    expect(result.ok ? result.commits.map((entry) => entry.hash) : []).toEqual(
      git(repo, 'log', '--topo-order', '--format=%H').split('\n')
    );
  });

  it('历史返回 ref：HEAD / 本地 / 远端 / 轻量 tag / annotated tag，跳过符号远端 HEAD', async () => {
    const repository = await GitRepository.open(repo);
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    await repository.stage();
    await repository.commit('base');
    const base = git(repo, 'rev-parse', 'HEAD');

    writeFileSync(join(repo, 'a.txt'), 'tip\n');
    await repository.stage();
    await repository.commit('tip');
    const tip = git(repo, 'rev-parse', 'HEAD');

    git(repo, 'tag', 'v1.0.0');
    git(repo, 'tag', '-a', 'v2.0.0', '-m', 'annotated', base);
    git(repo, 'update-ref', 'refs/remotes/origin/main', tip);
    git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');

    const result = await repository.history();
    expect(result.ok).toBe(true);
    const commits = result.ok ? result.commits : [];
    expect(commits.map((entry) => entry.subject)).toEqual(['tip', 'base']);
    expect(commits[0].refs).toEqual([
      { kind: 'head', name: 'main' },
      { kind: 'remote', name: 'origin/main' },
      { kind: 'tag', name: 'v1.0.0' },
    ]);
    // annotated tag 由 git log peel 到它指向的提交上
    expect(commits[1].refs).toEqual([{ kind: 'tag', name: 'v2.0.0' }]);
  });

  it('用户把 log.excludeDecoration 设成 refs/* 时，历史仍显示 HEAD、分支和 tag', async () => {
    const repository = await GitRepository.open(repo);
    writeFileSync(join(repo, 'a.txt'), 'tip\n');
    await repository.stage();
    await repository.commit('tip');
    const tip = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'tag', 'v1.0.0');
    git(repo, 'update-ref', 'refs/remotes/origin/main', tip);
    git(repo, 'config', 'log.excludeDecoration', 'refs/*');

    const result = await repository.history();
    expect(result.ok).toBe(true);
    const commits = result.ok ? result.commits : [];
    expect(commits[0].refs).toEqual([
      { kind: 'head', name: 'main' },
      { kind: 'remote', name: 'origin/main' },
      { kind: 'tag', name: 'v1.0.0' },
    ]);
  });

  it('历史返回完整提交正文和作者邮箱', async () => {
    writeFileSync(join(repo, 'a.txt'), 'first\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'subject', '-m', 'body line 1\nbody line 2');
    const repository = await GitRepository.open(repo);
    const result = await repository.history();
    expect(result.ok).toBe(true);
    const commits = result.ok ? result.commits : [];
    expect(commits[0]).toMatchObject({
      subject: 'subject',
      fullMessage: 'subject\n\nbody line 1\nbody line 2',
      author: 'test',
      author_email: 'test@example.com',
    });
  });

  it('图表历史空仓库返回空结果和空引用', async () => {
    const repository = await GitRepository.open(repo);
    expect(await repository.graphHistory()).toEqual({
      ok: true,
      entries: [],
      refs: { current: null, remote: null, base: null },
      mergeBase: null,
      hasMore: false,
    });
  });

  it('图表历史联合当前/远端/基准引用，返回 mergeBase 与角色 references，并支持分页', async () => {
    const repository = await GitRepository.open(repo);
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    const base = git(repo, 'rev-parse', 'HEAD');

    git(repo, 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(repo, 'local.txt'), 'local\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'local');
    const local = git(repo, 'rev-parse', 'HEAD');

    git(repo, 'checkout', '-q', '-b', 'remote-side', base);
    writeFileSync(join(repo, 'remote.txt'), 'remote\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'remote');
    const remote = git(repo, 'rev-parse', 'HEAD');

    git(repo, 'checkout', '-q', 'feature');
    git(repo, 'remote', 'add', 'origin', join(root, 'remote.git'));
    git(repo, 'update-ref', 'refs/remotes/origin/feature', remote);
    git(repo, 'config', 'branch.feature.remote', 'origin');
    git(repo, 'config', 'branch.feature.merge', 'refs/heads/feature');
    git(repo, 'config', 'branch.feature.vscode-merge-base', 'refs/heads/main');

    const result = await repository.graphHistory();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.refs).toEqual({
      current: { id: 'refs/heads/feature', name: 'feature', revision: local },
      remote: { id: 'refs/remotes/origin/feature', name: 'origin/feature', revision: remote },
      base: { id: 'refs/heads/main', name: 'main', revision: base },
    });
    expect(result.mergeBase).toBe(base);
    const hashes = result.entries.map((entry) => entry.hash);
    expect(new Set(hashes)).toEqual(new Set([local, remote, base]));
    expect(hashes.indexOf(base)).toBeGreaterThan(hashes.indexOf(local));
    expect(hashes.indexOf(base)).toBeGreaterThan(hashes.indexOf(remote));
    expect(result.hasMore).toBe(false);

    const localEntry = result.entries.find((entry) => entry.hash === local);
    expect(localEntry?.refs).toEqual([{ kind: 'head', name: 'feature' }]);
    expect(localEntry?.fullMessage).toBe('local');
    expect(localEntry?.author_email).toBe('test@example.com');
    expect(localEntry?.references).toContainEqual({
      id: 'refs/heads/feature',
      name: 'feature',
      revision: local,
      kind: 'head',
    });
    const remoteEntry = result.entries.find((entry) => entry.hash === remote);
    expect(remoteEntry?.references).toContainEqual({
      id: 'refs/remotes/origin/feature',
      name: 'origin/feature',
      revision: remote,
      kind: 'remote',
    });
    const baseEntry = result.entries.find((entry) => entry.hash === base);
    expect(baseEntry?.references).toContainEqual({
      id: 'refs/heads/main',
      name: 'main',
      revision: base,
      kind: 'local',
    });

    const page1 = await repository.graphHistory(0, 1);
    expect(page1.ok && page1.entries).toHaveLength(1);
    expect(page1.ok && page1.hasMore).toBe(true);
    const page2 = await repository.graphHistory(1, 1);
    expect(page2.ok && page2.entries).toHaveLength(1);
    expect(page2.ok && page2.hasMore).toBe(true);
    const page3 = await repository.graphHistory(2, 1);
    expect(page3.ok && page3.entries).toHaveLength(1);
    expect(page3.ok && page3.hasMore).toBe(false);
    await expect(repository.graphHistory(-1, 1)).rejects.toMatchObject({
      code: 'invalid-request',
    });
    await expect(repository.graphHistory(0, 101)).rejects.toMatchObject({
      code: 'invalid-request',
    });

    git(repo, 'config', 'branch.feature.vscode-merge-base', 'refs/remotes/origin/feature');
    const normalized = await repository.graphHistory();
    expect(normalized.ok && normalized.refs.base).toBeNull();

    git(repo, 'config', 'branch.feature.vscode-merge-base', 'feature');
    const sameAsCurrent = await repository.graphHistory();
    expect(sameAsCurrent.ok && sameAsCurrent.refs.base).toBeNull();
  });

  it('图表历史 detached HEAD 使用 HEAD 作当前引用且没有上游', async () => {
    const repository = await GitRepository.open(repo);
    writeFileSync(join(repo, 'a.txt'), 'tip\n');
    await repository.stage();
    await repository.commit('tip');
    const tip = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', '--detach', tip);

    const result = await repository.graphHistory();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.refs).toEqual({
      current: { id: 'HEAD', name: 'HEAD', revision: tip },
      remote: null,
      base: null,
    });
    expect(result.mergeBase).toBeNull();
    expect(result.entries.map((entry) => entry.hash)).toEqual([tip]);
    expect(result.entries[0].refs).toContainEqual({ kind: 'head', name: 'HEAD' });
    expect(result.entries[0].references).toContainEqual({
      id: 'HEAD',
      name: 'HEAD',
      revision: tip,
      kind: 'head',
    });
  });

  it('图表历史不吞掉仓库级 git 错误', async () => {
    const repository = await GitRepository.open(repo);
    rmSync(join(repo, '.git'), { recursive: true, force: true });
    await expect(repository.graphHistory()).rejects.toMatchObject({ code: 'not-repo' });
  });

  it('重命名按删除与新增列出，两边均可全部取消暂存', async () => {
    writeFileSync(join(repo, 'old name.txt'), 'content\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    git(repo, 'mv', 'old name.txt', 'new name.txt');
    const repository = await GitRepository.open(repo);
    expect((await repository.status()).staged).toEqual([
      { path: 'new name.txt', status: 'added' },
      { path: 'old name.txt', status: 'deleted' },
    ]);
    await repository.unstage();
    expect((await repository.status()).staged).toEqual([]);
  });

  it('仓库子目录以仓库根为相对路径基准，带特殊字符文件按字面处理', async () => {
    mkdirSync(join(repo, 'nested'));
    writeFileSync(join(repo, '[literal].txt'), 'literal');
    writeFileSync(join(repo, 'l.txt'), 'other');
    const repository = await GitRepository.open(join(repo, 'nested'));
    await repository.stage(['[literal].txt']);
    expect(git(repo, 'ls-files')).toBe('[literal].txt');
  });

  it('丢弃和暂存都拒绝穿过目录符号链接，保留仓库外文件', async () => {
    const nested = join(repo, 'nested');
    const outside = join(root, 'outside');
    mkdirSync(nested);
    mkdirSync(outside);
    writeFileSync(join(nested, 'file.txt'), 'base');
    writeFileSync(join(outside, 'file.txt'), 'outside');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    rmSync(nested, { recursive: true });
    symlinkSync(outside, nested, process.platform === 'win32' ? 'junction' : 'dir');
    const repository = await GitRepository.open(repo);
    await expect(repository.discard(['nested/file.txt'], true)).rejects.toMatchObject({
      code: 'invalid-path',
    });
    await expect(repository.stage(['nested/file.txt'])).rejects.toMatchObject({
      code: 'invalid-path',
    });
    expect(readFileSync(join(outside, 'file.txt'), 'utf8')).toBe('outside');
    expect(git(repo, 'show', 'HEAD:nested/file.txt')).toBe('base');
  });

  it('空文件列表无副作用，提交前授权变化不修改索引或 HEAD', async () => {
    writeFileSync(join(repo, 'a.txt'), 'base');
    let authorized = true;
    const repository = await GitRepository.open(repo, () => {
      if (!authorized) throw new Error('authority changed');
    });
    await repository.stage([]);
    expect(git(repo, 'ls-files')).toBe('');
    await repository.stage(['a.txt']);
    authorized = false;
    await expect(repository.commit('blocked')).rejects.toThrow('authority changed');
    expect((await repository.status()).head).toBeNull();
    expect(git(repo, 'show', ':a.txt')).toBe('base');
  });

  it('解析冲突、特殊字符文件名和分支领先落后，不能静默跳过冲突', () => {
    const status = parseGitStatus(
      [
        '# branch.oid abc',
        '# branch.head main',
        '# branch.upstream origin/main',
        '# branch.ab +2 -3',
        '1 MM N... 100644 100644 100644 abc def file with\nnewline.txt',
        'u UU N... 100644 100644 100644 100644 abc def ghi conflict.txt',
        '? new\tfile.txt',
        '',
      ].join('\0')
    );
    expect(status).toMatchObject({
      branch: 'main',
      head: 'abc',
      upstream: 'origin/main',
      ahead: 2,
      behind: 3,
    });
    expect(status.staged).toEqual([
      { path: 'file with\nnewline.txt', status: 'modified' },
      { path: 'conflict.txt', status: 'conflicted' },
    ]);
    expect(status.unstaged).toEqual([
      { path: 'file with\nnewline.txt', status: 'modified' },
      { path: 'conflict.txt', status: 'conflicted' },
      { path: 'new\tfile.txt', status: 'untracked' },
    ]);
  });

  it.each([
    '',
    '.',
    '..',
    '../file',
    '/file',
    'C:/file',
    '\\server\\file',
    '-x',
    ':(glob)*',
    'a/../b',
    '.. /outside',
    '.git/config',
    'x/.GIT/config',
    'NUL',
    'con.txt',
  ])('拒绝不安全路径 %j', (path) => {
    expect(() => validateGitPath(path)).toThrow();
  });

  it('继承的 Git 环境变量不能把索引写入权威仓库外', async () => {
    const outsideIndex = join(root, 'outside-index');
    vi.stubEnv('GIT_INDEX_FILE', outsideIndex);
    writeFileSync(join(repo, 'a.txt'), 'inside');
    const repository = await GitRepository.open(repo);
    await repository.stage(['a.txt']);
    expect(existsSync(outsideIndex)).toBe(false);
    expect(existsSync(join(repo, '.git', 'index'))).toBe(true);
    expect((await repository.status()).staged).toEqual([{ path: 'a.txt', status: 'added' }]);
  });

  it('没有 upstream 时 pull/push 返回清晰错误且不改工作树', async () => {
    const repository = await GitRepository.open(repo);
    await expect(repository.pull()).rejects.toThrow(/upstream/i);
    await expect(repository.push()).rejects.toThrow(/upstream/i);
    expect((await repository.status()).head).toBeNull();
  });

  it('远端操作使用已跟踪分支且 pull 拒绝分叉历史', async () => {
    const remote = join(root, 'remote.git');
    git(root, 'init', '--bare', '-q', '-b', 'main', remote);
    writeFileSync(join(repo, 'a.txt'), 'base');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'push', '-qu', 'origin', 'main');
    const other = join(root, 'other');
    git(root, 'clone', '-q', remote, other);
    git(other, 'config', 'user.name', 'test');
    git(other, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(other, 'remote.txt'), 'remote');
    git(other, 'add', '.');
    git(other, 'commit', '-qm', 'remote');
    git(other, 'push', '-q');
    const repository = await GitRepository.open(repo);
    await repository.fetch();
    expect(await repository.status()).toMatchObject({
      upstream: 'origin/main',
      ahead: 0,
      behind: 1,
    });
    await repository.pull();
    expect(readFileSync(join(repo, 'remote.txt'), 'utf8')).toBe('remote');
    writeFileSync(join(repo, 'local.txt'), 'local');
    await repository.stage();
    await repository.commit('local');
    await repository.push();
    git(other, 'pull', '--ff-only', '-q');
    writeFileSync(join(other, 'diverge.txt'), 'remote divergence');
    git(other, 'add', '.');
    git(other, 'commit', '-qm', 'diverge remote');
    git(other, 'push', '-q');
    writeFileSync(join(repo, 'local.txt'), 'diverge local');
    await repository.stage();
    await repository.commit('diverge local');
    const before = git(repo, 'rev-parse', 'HEAD');
    await expect(repository.pull()).rejects.toThrow();
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(before);
  }, 30_000);
});

describe('Git 失败归码', () => {
  // 用户报「有 .git 却被显示不是 Git 仓库」：git 没跑起来（PATH 上没有 git）时，
  // 旧实现只把 stderr 拼成一句 message，调用方拿不到原因，UI 只能当「不是仓库」
  it('PATH 上没有 git 时抛 missing-git，并保留 ENOENT 原始信息', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'enso-no-git-'));
    vi.stubEnv('PATH', emptyDir);
    try {
      const error = await GitRepository.open(repo).catch((error_: unknown) => error_);
      expect(error).toBeInstanceOf(GitOperationError);
      expect((error as GitOperationError).code).toBe('missing-git');
      expect((error as GitOperationError).detail).toContain('ENOENT');
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('真正不是仓库时才抛 not-repo', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'enso-not-a-repo-'));
    try {
      const error = await GitRepository.open(plain).catch((error_: unknown) => error_);
      expect(error).toBeInstanceOf(GitOperationError);
      expect((error as GitOperationError).code).toBe('not-repo');
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  // 设置里的路径必须真的走到 spawn 上：指到一个不存在的 git，失败码也得是 missing-git
  it('设置里的 Git 路径被调用点用上，指错时报 missing-git', async () => {
    setGitExecutablePath('/nonexistent/enso-git-binary');
    try {
      const error = await GitRepository.open(repo).catch((error_: unknown) => error_);
      expect(error).toBeInstanceOf(GitOperationError);
      expect((error as GitOperationError).code).toBe('missing-git');
      expect((error as GitOperationError).detail).toContain('ENOENT');
    } finally {
      setGitExecutablePath('');
    }
  });
});
