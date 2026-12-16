import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setGitExecutablePath } from '../../shared/gitExecutable';
import { diffHead, type GitDiffHost, type GitRunResult, localGitDiffHost, runGit } from './gitDiff';

function host(opts: {
  inside?: boolean;
  nameStatus?: string;
  others?: string;
  show?: Record<string, string | null>;
  files?: Record<string, string | null>;
  revParse?: GitRunResult;
}): GitDiffHost {
  return {
    isDir: () => true,
    async run(args) {
      const key = args.join(' ');
      if (key.startsWith('rev-parse --is-inside-work-tree')) {
        if (opts.revParse) return opts.revParse;
        return opts.inside === false
          ? { code: 128, stdout: '', stderr: 'not a git repo' }
          : { code: 0, stdout: 'true\n', stderr: '' };
      }
      if (key.startsWith('diff HEAD --name-status')) {
        return { code: 0, stdout: opts.nameStatus ?? '', stderr: '' };
      }
      if (key.startsWith('ls-files --others')) {
        return { code: 0, stdout: opts.others ?? '', stderr: '' };
      }
      if (args[0] === 'show' && args[1]?.startsWith('HEAD:./')) {
        const path = args[1].slice('HEAD:./'.length);
        const text = opts.show?.[path];
        return text == null
          ? { code: 128, stdout: '', stderr: 'missing' }
          : { code: 0, stdout: text, stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    },
    async readFile(absPath) {
      const rel = absPath.replace(/^\/repo\//, '');
      return opts.files?.[rel] ?? null;
    },
  };
}

describe('diffHead', () => {
  it('非仓库返回 not-repo', async () => {
    const result = await diffHead('/repo', host({ inside: false }));
    expect(result).toEqual({ ok: false, error: 'not-repo' });
  });

  // 用户报「有 .git 却被显示不是 Git 仓库」：git 不在 PATH 时旧实现把 spawn 失败
  // 伪装成 code:1 + 'spawn failed'，和真正的非仓库混成同一个 not-repo
  it('git 缺失返回 missing-git，不是 not-repo', async () => {
    const result = await diffHead(
      '/repo',
      host({
        revParse: {
          code: null,
          stdout: '',
          stderr: '',
          failure: 'missing-git',
          errorCode: 'ENOENT',
          errorMessage: 'spawn git ENOENT',
        },
      })
    );
    expect(result).toEqual({ ok: false, error: 'missing-git' });
  });

  it('git 超时返回 timeout，不是 not-repo', async () => {
    const result = await diffHead(
      '/repo',
      host({
        revParse: {
          code: null,
          stdout: '',
          stderr: 'git timed out',
          failure: 'timeout',
          errorMessage: 'git 在 30000ms 内没有结束',
        },
      })
    );
    expect(result).toEqual({ ok: false, error: 'timeout' });
  });

  it('dubious ownership 返回 dubious-ownership，不是 not-repo', async () => {
    const result = await diffHead(
      '/repo',
      host({
        revParse: {
          code: 128,
          stdout: '',
          stderr:
            "fatal: detected dubious ownership in repository at '/repo'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory /repo\n",
          failure: 'dubious-ownership',
        },
      })
    );
    expect(result).toEqual({ ok: false, error: 'dubious-ownership' });
  });

  it('含已暂存 modified 与 untracked', async () => {
    const result = await diffHead(
      '/repo',
      host({
        nameStatus: 'M\0src/a.ts\0',
        others: 'new.ts\0',
        show: { 'src/a.ts': 'old a' },
        files: { 'src/a.ts': 'new a', 'new.ts': 'fresh' },
      })
    );
    expect(result).toEqual({
      ok: true,
      files: [
        { path: 'src/a.ts', status: 'modified', oldText: 'old a', newText: 'new a' },
        { path: 'new.ts', status: 'untracked', oldText: '', newText: 'fresh' },
      ],
    });
  });

  it('deleted 只有 old', async () => {
    const result = await diffHead(
      '/repo',
      host({
        nameStatus: 'D\0gone.ts\0',
        show: { 'gone.ts': 'bye' },
        files: {},
      })
    );
    expect(result).toEqual({
      ok: true,
      files: [{ path: 'gone.ts', status: 'deleted', oldText: 'bye', newText: '' }],
    });
  });

  it('读不到内容（过大/二进制）则跳过', async () => {
    const result = await diffHead(
      '/repo',
      host({
        nameStatus: 'M\0bin.dat\0',
        show: { 'bin.dat': 'xxx' },
        files: { 'bin.dat': null },
      })
    );
    expect(result).toEqual({ ok: true, files: [] });
  });
});

describe('diffHead 真实仓库', () => {
  let tmp: string;
  let repo: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'enso-git-diff-')));
    // 隔离开发机的全局 / 系统 git 配置（如 diff.relative 会改变输出路径），被测代码的子进程同样继承
    fs.mkdirSync(path.join(tmp, 'home'));
    fs.writeFileSync(path.join(tmp, 'gitconfig'), '');
    vi.stubEnv('HOME', path.join(tmp, 'home'));
    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(tmp, 'gitconfig'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    repo = path.join(tmp, 'repo');
    git(tmp, 'init', '-q', '-b', 'main', repo);
    git(repo, 'config', 'core.autocrlf', 'false');
    git(repo, 'config', 'user.name', 'test');
    git(repo, 'config', 'user.email', 'test@example.com');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 审计实测：diff HEAD 输出相对仓库根、ls-files 输出相对 cwd，统一按 cwd 拼路径后
  // 子目录里的 modified/added 全部丢失，deleted 带着根相对路径并混入子目录之外的删除
  it('项目是仓库子目录时，只列出子目录内的改动且路径相对项目目录', async () => {
    const pkg = path.join(repo, 'pkg');
    fs.mkdirSync(pkg);
    fs.writeFileSync(path.join(pkg, 'a.txt'), 'old a\n');
    fs.writeFileSync(path.join(pkg, 'gone.txt'), 'bye\n');
    fs.writeFileSync(path.join(repo, 'outside.txt'), 'root\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    fs.writeFileSync(path.join(pkg, 'a.txt'), 'new a\n');
    fs.writeFileSync(path.join(pkg, 'new.txt'), 'fresh\n');
    git(repo, 'add', 'pkg/new.txt');
    fs.rmSync(path.join(pkg, 'gone.txt'));
    fs.rmSync(path.join(repo, 'outside.txt'));
    fs.writeFileSync(path.join(pkg, 'u.txt'), 'u\n');

    expect(await diffHead(pkg, localGitDiffHost())).toEqual({
      ok: true,
      files: [
        { path: 'a.txt', status: 'modified', oldText: 'old a\n', newText: 'new a\n' },
        { path: 'gone.txt', status: 'deleted', oldText: 'bye\n', newText: '' },
        { path: 'new.txt', status: 'added', oldText: '', newText: 'fresh\n' },
        { path: 'u.txt', status: 'untracked', oldText: '', newText: 'u\n' },
      ],
    });
  });

  // 背景：恶意仓库可以放一个指向工作区外文件的符号链接，跟随读取会把外部文件内容展示进改动面板；
  // gitVersionControl 的 workingText 已用 lstat 拒绝符号链接，这里保持一致
  it('指向工作区外文件的符号链接不读取目标内容', async () => {
    fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    const secret = path.join(tmp, 'secret.txt');
    fs.writeFileSync(secret, 'top secret\n');
    fs.symlinkSync(secret, path.join(repo, 'leak.txt'));

    expect(await diffHead(repo, localGitDiffHost())).toEqual({ ok: true, files: [] });
  });

  it('runGit 输出超过 maxBuffer 时中止子进程并返回失败', async () => {
    fs.writeFileSync(path.join(repo, 'big.txt'), 'a'.repeat(4096));
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'big');
    const result = await runGit(['show', 'HEAD:./big.txt'], repo, { maxBuffer: 512 });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('maxBuffer');
  });
});

describe('runGit 保留 spawn 失败的原始信息', () => {
  it('git 不在 PATH 时不伪造退出码，原始 error.code 与 message 都在', async () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-no-git-'));
    vi.stubEnv('PATH', emptyDir);
    try {
      const result = await runGit(['--version'], emptyDir);
      expect(result.code).toBeNull();
      expect(result.failure).toBe('missing-git');
      expect(result.errorCode).toBe('ENOENT');
      expect(result.errorMessage).toContain('ENOENT');
      expect(result.stderr).not.toContain('spawn failed');
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('设置里的 Git 路径被 runGit 用上', async () => {
    setGitExecutablePath('/nonexistent/enso-git-binary');
    try {
      const result = await runGit(['--version'], os.tmpdir());
      expect(result.code).toBeNull();
      expect(result.failure).toBe('missing-git');
      expect(result.errorMessage).toContain('ENOENT');
    } finally {
      setGitExecutablePath('');
    }
  });
});

describe('runGit 对 git 自己退出的归类', () => {
  afterEach(() => {
    setGitExecutablePath('');
  });

  function installFakeGit(body: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-fake-git-'));
    fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    setGitExecutablePath(path.join(dir, 'git'));
    return dir;
  }

  it.skipIf(process.platform === 'win32')(
    'git 以 128 退出并报 dubious ownership 时，runGit 与 diffHead 都是 dubious-ownership',
    async () => {
      const binDir = installFakeGit(
        `printf '%s\\n' "fatal: detected dubious ownership in repository at '/srv/repo'" >&2; exit 128`
      );
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-fake-git-cwd-'));
      try {
        const result = await runGit(['rev-parse', '--is-inside-work-tree'], cwd);
        expect(result.code).toBe(128);
        expect(result.failure).toBe('dubious-ownership');
        expect(await diffHead(cwd, localGitDiffHost())).toEqual({
          ok: false,
          error: 'dubious-ownership',
        });
      } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
        fs.rmSync(binDir, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'git 以 128 退出并报英文 not a git repository 时，runGit.failure 是 not-repo',
    async () => {
      const binDir = installFakeGit(
        `printf '%s\\n' "fatal: not a git repository (or any of the parent directories): .git" >&2; exit 128`
      );
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-fake-git-cwd-'));
      try {
        const result = await runGit(['rev-parse', '--is-inside-work-tree'], cwd);
        expect(result.code).toBe(128);
        expect(result.failure).toBe('not-repo');
      } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
        fs.rmSync(binDir, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    '非英文 git 措辞不归成 not-repo，diffHead 交给 git-error',
    async () => {
      const binDir = installFakeGit(
        `printf '%s\\n' "fatal: kein Git-Repository (oder irgendeines der Elternverzeichnisse): .git" >&2; exit 128`
      );
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-fake-git-cwd-'));
      try {
        const result = await runGit(['rev-parse', '--is-inside-work-tree'], cwd);
        expect(result.code).toBe(128);
        expect(result.failure).toBe('git-error');
        expect(await diffHead(cwd, localGitDiffHost())).toEqual({
          ok: false,
          error: 'git-error',
        });
      } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
        fs.rmSync(binDir, { recursive: true, force: true });
      }
    }
  );
});
