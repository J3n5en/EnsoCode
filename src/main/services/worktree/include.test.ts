import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyWorktreeIncludes, isSafeRelative, type WorktreeIncludeResult } from './include';

// 真实 git 仓库，放宽超时（参照 service.test.ts）
vi.setConfig({ testTimeout: 60_000 });

const posixOnly = it.skipIf(process.platform === 'win32');
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

let root: string;
let source: string;
let worktree: string;

const runGit = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' });

async function writeSource(files: Record<string, string>): Promise<void> {
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(dirname(join(source, file)), { recursive: true });
    await writeFile(join(source, file), contents);
  }
}

const run = (limits?: { maxFiles: number; maxBytes: number }) =>
  copyWorktreeIncludes({ source, worktree, ...(limits ? { limits } : {}) });

function copiedOf(result: WorktreeIncludeResult): string[] {
  if (result.kind !== 'copied') throw new Error(`expected a copy, got ${result.kind}`);
  return result.copied;
}

const copied = async () => copiedOf(await run());

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'enso-wt-include-'));
  source = join(root, 'source');
  worktree = join(root, 'worktree');
  await mkdir(source);
  await mkdir(worktree);
  runGit(source, 'init', '-q');
});

afterEach(async () => {
  await chmod(worktree, 0o755).catch(() => {});
  await rm(root, { recursive: true, force: true });
});

describe('copyWorktreeIncludes 清单', () => {
  it('没有 .worktreeinclude 时什么都不做', async () => {
    await writeSource({ '.gitignore': '.env\n', '.env': 'A=1' });
    expect(await run()).toEqual({ kind: 'none' });
    expect(existsSync(join(worktree, '.env'))).toBe(false);
  });

  posixOnly('.worktreeinclude 是符号链接时视为没有清单', async () => {
    await writeFile(join(root, 'shared-include'), '.env\n');
    await writeSource({ '.gitignore': '.env\n', '.env': 'A=1' });
    await symlink(join(root, 'shared-include'), join(source, '.worktreeinclude'));
    expect(await run()).toEqual({ kind: 'none' });
  });

  it('空清单不复制任何文件', async () => {
    await writeSource({ '.gitignore': '.env\n', '.worktreeinclude': '', '.env': 'A=1' });
    expect(await run()).toEqual({ kind: 'copied', copied: [], skipped: [] });
  });

  it('注释、空行和 CRLF 不当成模式', async () => {
    await writeSource({
      '.gitignore': '.env\n#secret\n',
      '.worktreeinclude': '# local env\r\n\r\n   \r\n.env\r\n',
      '.env': 'A=1',
      '#secret': 'no',
    });
    expect(await copied()).toEqual(['.env']);
  });

  it('通配模式匹配任意深度，内容原样复制', async () => {
    await writeSource({
      '.gitignore': '*.local\n',
      '.worktreeinclude': '*.local\n',
      'a.local': 'a',
      'apps/web/b.local': 'b',
      'c.txt': 'not ignored',
    });
    expect(await copied()).toEqual(['a.local', 'apps/web/b.local']);
    expect(await readFile(join(worktree, 'apps/web/b.local'), 'utf8')).toBe('b');
  });

  it('目录模式复制整个被忽略目录', async () => {
    await writeSource({
      '.gitignore': '.secrets/\nbuild/\n',
      '.worktreeinclude': '.secrets/\n',
      '.secrets/a.key': 'a',
      '.secrets/nested/b.key': 'b',
      'build/out.js': 'built',
    });
    expect(await copied()).toEqual(['.secrets/a.key', '.secrets/nested/b.key']);
    expect(existsSync(join(worktree, 'build'))).toBe(false);
  });

  it('取反模式排除文件', async () => {
    await writeSource({
      '.gitignore': '*.env\nconfig/\n',
      '.worktreeinclude': '*.env\n!prod.env\nconfig/*.json\n!config/production.json\n',
      'dev.env': 'dev',
      'prod.env': 'prod',
      'config/dev.json': 'dev',
      'config/production.json': 'prod',
    });
    expect(await copied()).toEqual(['config/dev.json', 'dev.env']);
  });

  it('被跟踪的文件不复制，即使它匹配忽略规则（git add -f）', async () => {
    await writeSource({
      '.gitignore': '*.env\n',
      '.worktreeinclude': '*.env\nREADME.md\n',
      'tracked.env': 'tracked',
      'local.env': 'local',
      'README.md': 'readme',
    });
    runGit(source, 'add', '-f', 'tracked.env', 'README.md');
    expect(await copied()).toEqual(['local.env']);
  });

  it('未被忽略的未跟踪文件不复制', async () => {
    await writeSource({
      '.gitignore': '.env\n',
      '.worktreeinclude': '.env\nnotes.txt\n',
      'notes.txt': 'untracked, not ignored',
    });
    expect(await copied()).toEqual([]);
  });

  it('不进清单没点名的被忽略目录（node_modules 里的 .env 不复制）', async () => {
    await writeSource({
      '.gitignore': 'node_modules/\n.env\n',
      '.worktreeinclude': '.env\n',
      '.env': 'root',
      'apps/web/.env': 'web',
      'node_modules/pkg/.env': 'package',
    });
    expect(await copied()).toEqual(['.env', 'apps/web/.env']);
    expect(existsSync(join(worktree, 'node_modules'))).toBe(false);
  });

  it('**/ 模式会进被忽略目录查找', async () => {
    await writeSource({
      '.gitignore': 'node_modules/\n.env\n',
      '.worktreeinclude': '**/.env\n',
      '.env': 'root',
      'node_modules/pkg/.env': 'package',
    });
    expect(await copied()).toEqual(['.env', 'node_modules/pkg/.env']);
  });

  it('模式点名被忽略目录里的具体路径', async () => {
    await writeSource({
      '.gitignore': 'node_modules/\n',
      '.worktreeinclude': 'node_modules/pkg/.env\n',
      'node_modules/pkg/.env': 'package',
      'node_modules/other/.env': 'other',
    });
    expect(await copied()).toEqual(['node_modules/pkg/.env']);
  });

  it('读取 UTF-8 BOM 之后的第一个模式', async () => {
    await writeSource({
      '.gitignore': '.env\n',
      '.worktreeinclude': '\uFEFF.env\n',
      '.env': 'A=1',
    });
    expect(await copied()).toEqual(['.env']);
  });

  it('源仓库忽略大小写时按不区分大小写匹配', async () => {
    runGit(source, 'config', 'core.ignoreCase', 'true');
    await writeSource({
      '.gitignore': '.env\nconfig/\n',
      '.worktreeinclude': '.ENV\nCONFIG/a.json\n',
      '.env': 'A=1',
      'config/a.json': 'a',
    });
    expect(await copied()).toEqual(['.env', 'config/a.json']);
  });

  posixOnly('文件名像 pathspec magic 时照常工作', async () => {
    await writeSource({
      '.gitignore': '*.log\n.env\n',
      '.worktreeinclude': '.env\n',
      '.env': 'A=1',
      ':(oops.log': 'log',
      ':!c.log': 'log',
    });
    expect(await copied()).toEqual(['.env']);
  });

  posixOnly('不执行源仓库配置的 fsmonitor 命令', async () => {
    const marker = join(root, 'fsmonitor.marker');
    const hook = join(root, 'fsmonitor-hook.sh');
    await writeFile(hook, `#!/bin/sh\n: > '${marker}'\nprintf '1\\n'\n`);
    await chmod(hook, 0o755);
    await writeSource({ '.gitignore': '.env\n', '.worktreeinclude': '.env\n', '.env': 'A=1' });
    runGit(source, 'add', '.gitignore', '.worktreeinclude');
    runGit(source, 'config', 'core.fsmonitor', hook);
    expect(await copied()).toEqual(['.env']);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('copyWorktreeIncludes 安全边界', () => {
  it('目标已存在时不覆盖', async () => {
    await writeSource({ '.gitignore': '.env\n', '.worktreeinclude': '.env\n', '.env': 'source' });
    await writeFile(join(worktree, '.env'), 'mine');
    expect(await run()).toEqual({
      kind: 'copied',
      copied: [],
      skipped: [{ path: '.env', reason: 'exists' }],
    });
    expect(await readFile(join(worktree, '.env'), 'utf8')).toBe('mine');
  });

  posixOnly('目标是坏符号链接时也算已存在，不写穿', async () => {
    await writeSource({ '.gitignore': '.env\n', '.worktreeinclude': '.env\n', '.env': 'source' });
    const outside = join(root, 'outside.env');
    await symlink(outside, join(worktree, '.env'));
    expect(await run()).toEqual({
      kind: 'copied',
      copied: [],
      skipped: [{ path: '.env', reason: 'exists' }],
    });
    expect(existsSync(outside)).toBe(false);
  });

  posixOnly('指向仓库外的符号链接不跟随', async () => {
    await writeFile(join(root, 'host-secret'), 'outside');
    await writeSource({ '.gitignore': '*.env\n', '.worktreeinclude': '*.env\n', 'ok.env': 'ok' });
    await symlink(join(root, 'host-secret'), join(source, 'escape.env'));
    await symlink('../host-secret', join(source, 'relative.env'));
    expect(await run()).toEqual({
      kind: 'copied',
      copied: ['ok.env'],
      skipped: [
        { path: 'escape.env', reason: 'outside-repo' },
        { path: 'relative.env', reason: 'outside-repo' },
      ],
    });
    expect(existsSync(join(worktree, 'escape.env'))).toBe(false);
  });

  posixOnly('指向仓库内文件的符号链接复制目标内容', async () => {
    await writeSource({
      '.gitignore': '*.env\n',
      '.worktreeinclude': 'link.env\n',
      'real.txt': 'inside',
    });
    await symlink('real.txt', join(source, 'link.env'));
    expect(await copied()).toEqual(['link.env']);
    expect(await readFile(join(worktree, 'link.env'), 'utf8')).toBe('inside');
  });

  posixOnly('经符号链接指向 .git 内部的文件不复制', async () => {
    await writeSource({ '.gitignore': '*.env\n', '.worktreeinclude': '*.env\n' });
    await symlink('.git/config', join(source, 'config.env'));
    await writeSource({ 'vendor/lib/.git/config': '[remote]' });
    await symlink('vendor/lib/.git/config', join(source, 'nested.env'));
    expect(await run()).toEqual({
      kind: 'copied',
      copied: [],
      skipped: [
        { path: 'config.env', reason: 'outside-repo' },
        { path: 'nested.env', reason: 'outside-repo' },
      ],
    });
  });

  posixOnly('坏符号链接记为 not-file', async () => {
    await writeSource({ '.gitignore': '*.env\n', '.worktreeinclude': '*.env\n' });
    await symlink('missing.txt', join(source, 'dangling.env'));
    expect(await run()).toEqual({
      kind: 'copied',
      copied: [],
      skipped: [{ path: 'dangling.env', reason: 'not-file' }],
    });
  });

  it('项目是仓库子目录时按仓库根读清单、按仓库根相对路径复制', async () => {
    await writeSource({
      '.gitignore': '.env\n',
      '.worktreeinclude': '.env\n',
      'app/.env': 'app',
      'app/main.ts': '',
    });
    expect(copiedOf(await copyWorktreeIncludes({ source: join(source, 'app'), worktree }))).toEqual(
      ['app/.env']
    );
    expect(await readFile(join(worktree, 'app/.env'), 'utf8')).toBe('app');
    expect(existsSync(join(worktree, '.env'))).toBe(false);
  });

  posixOnly('worktree 里的父目录是符号链接时不写穿到仓库外', async () => {
    const outside = join(root, 'outside-dir');
    await mkdir(outside);
    await writeSource({
      '.gitignore': 'config/*.local\n',
      '.worktreeinclude': 'config/*.local\n',
      'config/a.local': 'a',
    });
    // 模拟 worktree 检出了一个指向仓库外的被跟踪符号链接 config/
    await symlink(outside, join(worktree, 'config'));
    expect(await run()).toEqual({
      kind: 'copied',
      copied: [],
      skipped: [{ path: 'config/a.local', reason: 'unsafe-path' }],
    });
    expect(existsSync(join(outside, 'a.local'))).toBe(false);
  });

  it('清单里的 .. 与绝对路径不会复制仓库外的文件', async () => {
    await writeFile(join(root, 'host.env'), 'outside');
    await writeSource({
      '.gitignore': '*.env\n',
      '.worktreeinclude': `../host.env\n${join(root, 'host.env')}\n/../host.env\n`,
    });
    expect(await copied()).toEqual([]);
    expect(existsSync(join(root, 'worktree', 'host.env'))).toBe(false);
  });

  it('isSafeRelative 拒绝逃出仓库根的路径', () => {
    expect(isSafeRelative('a/b.env')).toBe(true);
    expect(isSafeRelative('.env')).toBe(true);
    expect(isSafeRelative('..env')).toBe(true);
    for (const bad of ['', '../a', 'a/../../b', './a', 'a//b', 'a/', '/etc/passwd', 'a\\..\\b']) {
      expect(isSafeRelative(bad), bad).toBe(false);
    }
  });

  it('文件数超限时整批跳过', async () => {
    await writeSource({
      '.gitignore': '*.env\n',
      '.worktreeinclude': '*.env\n',
      'a.env': 'a',
      'b.env': 'b',
      'c.env': 'c',
    });
    const limits = { maxFiles: 2, maxBytes: 1024 };
    expect(await run(limits)).toEqual({ kind: 'over-limit', files: 3, bytes: null, limits });
    expect(existsSync(join(worktree, 'a.env'))).toBe(false);
  });

  it('总大小超限时整批跳过，恰好等于上限时照常复制', async () => {
    await writeSource({
      '.gitignore': '*.env\n',
      '.worktreeinclude': '*.env\n',
      'a.env': '12345',
      'b.env': '67890',
    });
    const tight = { maxFiles: 10, maxBytes: 9 };
    expect(await run(tight)).toEqual({ kind: 'over-limit', files: 2, bytes: 10, limits: tight });
    expect(existsSync(join(worktree, 'a.env'))).toBe(false);
    expect(copiedOf(await run({ maxFiles: 2, maxBytes: 10 }))).toEqual(['a.env', 'b.env']);
  });

  posixOnly('保留文件权限位', async () => {
    await writeSource({
      '.gitignore': '*.local\n',
      '.worktreeinclude': '*.local\n',
      'key.local': 'secret',
      'run.local': '#!/bin/sh\n',
    });
    await chmod(join(source, 'key.local'), 0o600);
    await chmod(join(source, 'run.local'), 0o755);
    expect(await copied()).toEqual(['key.local', 'run.local']);
    expect(statSync(join(worktree, 'key.local')).mode & 0o777).toBe(0o600);
    expect(statSync(join(worktree, 'run.local')).mode & 0o777).toBe(0o755);
  });

  it.skipIf(process.platform === 'win32' || isRoot)(
    '单个文件复制失败只记入结果，其余文件照常复制',
    async () => {
      await writeSource({
        '.gitignore': '*.env\n',
        '.worktreeinclude': '*.env\n',
        'a.env': 'a',
        'locked/b.env': 'b',
      });
      await mkdir(join(worktree, 'locked'));
      await chmod(join(worktree, 'locked'), 0o555);
      try {
        expect(await run()).toEqual({
          kind: 'copied',
          copied: ['a.env'],
          skipped: [{ path: 'locked/b.env', reason: 'error' }],
        });
      } finally {
        await chmod(join(worktree, 'locked'), 0o755);
      }
    }
  );
});
