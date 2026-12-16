import {
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scanDependencyDirs, seedWorktreeDependencies } from './seed';

// link 用可 mock 的包装，硬链接失败的回退分支只能在测试里合成；默认透传真实 link。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, link: vi.fn(actual.link) };
});
// 整树 clonefile 快路径经 execFile 调 python3；让它失败，macOS 上也能走逐文件路径
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const fsPromises = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
const childProcess =
  await vi.importActual<typeof import('node:child_process')>('node:child_process');
const { link: linkMock } = await import('node:fs/promises');
const { execFile: execFileMock } = await import('node:child_process');

function disableTreeClone() {
  vi.mocked(execFileMock).mockImplementation(((...args: unknown[]) => {
    const callback = args.at(-1) as (error: Error) => void;
    callback(new Error('python3 unavailable'));
  }) as never);
}

let repo: string;
let worktree: string;

function makeNodeModules(base: string, rel: string, files: Record<string, string>) {
  const dir = join(base, rel, 'node_modules');
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'enso-seed-repo-'));
  worktree = mkdtempSync(join(tmpdir(), 'enso-seed-wt-'));
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(worktree, { recursive: true, force: true });
  vi.mocked(linkMock).mockImplementation(fsPromises.link);
  vi.mocked(execFileMock).mockImplementation(childProcess.execFile);
});

describe('scanDependencyDirs', () => {
  it('找到根 node_modules', () => {
    makeNodeModules(repo, '.', { 'a.js': 'x' });
    expect(scanDependencyDirs(repo)).toEqual(['node_modules']);
  });

  it('找到 packages 下的嵌套 node_modules，相对路径返回', () => {
    makeNodeModules(repo, '.', { 'a.js': 'x' });
    makeNodeModules(repo, 'packages/alpha', { 'b.js': 'y' });
    makeNodeModules(repo, 'packages/beta', { 'c.js': 'z' });
    const found = scanDependencyDirs(repo);
    expect(found).toContain('node_modules');
    expect(found).toContain('packages/alpha/node_modules');
    expect(found).toContain('packages/beta/node_modules');
  });

  it('不进 node_modules 内部、不进 .git 与隐藏目录', () => {
    makeNodeModules(repo, '.', { 'a.js': 'x' });
    // node_modules 里面的 node_modules（依赖的依赖）不该算作种子单元
    makeNodeModules(repo, 'node_modules/some-dep', { 'd.js': 'w' });
    makeNodeModules(repo, '.git', { 'e.js': 'v' });
    makeNodeModules(repo, '.hidden', { 'f.js': 'u' });
    const found = scanDependencyDirs(repo);
    expect(found).toEqual(['node_modules']);
  });

  it('深度受限：超过 4 层目录的 node_modules 不扫', () => {
    makeNodeModules(repo, 'a/b/c', { 'g.js': 't' });
    makeNodeModules(repo, 'a/b/c/d/e', { 'h.js': 's' });
    const found = scanDependencyDirs(repo);
    expect(found).toContain('a/b/c/node_modules');
    expect(found).not.toContain('a/b/c/d/e/node_modules');
  });

  it('没有 node_modules 返回空', () => {
    mkdirSync(join(repo, 'src'), { recursive: true });
    expect(scanDependencyDirs(repo)).toEqual([]);
  });
});

describe('seedWorktreeDependencies', () => {
  it('把根 node_modules 种进 worktree，内容一致', async () => {
    makeNodeModules(repo, '.', { 'dep.js': 'module content' });
    const result = await seedWorktreeDependencies({ repoPath: repo, worktreePath: worktree });
    expect(result.seeded).toEqual(['node_modules']);
    expect(readFileSync(join(worktree, 'node_modules', 'dep.js'), 'utf8')).toBe('module content');
  });

  it('符号链接原样保留（pnpm 布局依赖链接结构）', async () => {
    const dir = makeNodeModules(repo, '.', { 'real-pkg.js': 'real' });
    symlinkSync('real-pkg.js', join(dir, 'linked-pkg.js'));
    await seedWorktreeDependencies({ repoPath: repo, worktreePath: worktree });
    const link = join(worktree, 'node_modules', 'linked-pkg.js');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe('real-pkg.js');
  });

  it('嵌套 node_modules 一并播种', async () => {
    makeNodeModules(repo, '.', { 'a.js': 'x' });
    makeNodeModules(repo, 'packages/alpha', { 'b.js': 'y' });
    const result = await seedWorktreeDependencies({ repoPath: repo, worktreePath: worktree });
    expect(result.seeded).toContain('packages/alpha/node_modules');
    expect(existsSync(join(worktree, 'packages/alpha/node_modules/b.js'))).toBe(true);
  });

  it('一部分目录整树克隆、一部分退回逐文件：method 报 mixed', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    // 整树克隆只在 darwin 尝试；任何平台上都合成「根目录克隆成功、alpha 克隆失败」
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    vi.mocked(execFileMock).mockImplementation(((...args: unknown[]) => {
      const [source, target] = (args[1] as string[]).slice(-2);
      const callback = args.at(-1) as (error: Error | null) => void;
      if (source.endsWith(join('packages', 'alpha', 'node_modules'))) {
        callback(new Error('clonefile failed'));
        return;
      }
      cpSync(source, target, { recursive: true });
      callback(null);
    }) as never);
    try {
      makeNodeModules(repo, '.', { 'a.js': 'x' });
      makeNodeModules(repo, 'packages/alpha', { 'b.js': 'y' });
      const result = await seedWorktreeDependencies({ repoPath: repo, worktreePath: worktree });
      expect(result.seeded.sort()).toEqual(['node_modules', 'packages/alpha/node_modules']);
      expect(result.method).toBe('mixed');
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
    }
  });

  it('目标已有 node_modules 时跳过，不覆盖', async () => {
    makeNodeModules(repo, '.', { 'a.js': 'source' });
    mkdirSync(join(worktree, 'node_modules'), { recursive: true });
    writeFileSync(join(worktree, 'node_modules', 'a.js'), 'existing');
    const result = await seedWorktreeDependencies({ repoPath: repo, worktreePath: worktree });
    expect(result.seeded).toEqual([]);
    expect(result.skipped).toEqual([{ dir: 'node_modules', reason: 'exists' }]);
    expect(readFileSync(join(worktree, 'node_modules', 'a.js'), 'utf8')).toBe('existing');
  });

  it('源仓库没有 node_modules：空结果，不报错', async () => {
    const result = await seedWorktreeDependencies({ repoPath: repo, worktreePath: worktree });
    expect(result.seeded).toEqual([]);
    expect(result.skipped).toEqual([]);
  });

  it('源路径不存在也不抛错（best-effort）', async () => {
    const result = await seedWorktreeDependencies({
      repoPath: join(repo, 'missing'),
      worktreePath: worktree,
    });
    expect(result.seeded).toEqual([]);
  });

  it('报告耗时', async () => {
    makeNodeModules(repo, '.', { 'a.js': 'x' });
    const result = await seedWorktreeDependencies({ repoPath: repo, worktreePath: worktree });
    expect(typeof result.durationMs).toBe('number');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe('逐文件播种：只共享本来就共享的 inode', () => {
  /** 模拟 pnpm store 硬链接：源文件在 node_modules 外另有一条链接，nlink=2 */
  function storeLinked(dir: string, name: string, content: string) {
    const storeFile = join(repo, `store-${name}`);
    writeFileSync(storeFile, content);
    linkSync(storeFile, join(dir, name));
  }

  it('nlink=1 的源文件（就地生成的 .node、缓存）播成独立副本，worktree 原地改写不穿透回源', async () => {
    disableTreeClone();
    const dir = makeNodeModules(repo, '.', { 'addon.node': 'abi-v1' });
    const result = await seedWorktreeDependencies({ repoPath: repo, worktreePath: worktree });
    expect(result.method).toBe('per-file');
    expect(result.errors).toBe(0);
    // 等同 node-tar / prebuild-install 的默认覆盖写：O_TRUNC 打开已有路径
    writeFileSync(join(worktree, 'node_modules', 'addon.node'), 'abi-v2');
    expect(readFileSync(join(dir, 'addon.node'), 'utf8')).toBe('abi-v1');
  });

  it('源文件已是 store 硬链接（nlink>1）：播成同一 inode，不额外占盘', async () => {
    disableTreeClone();
    const dir = makeNodeModules(repo, '.', {});
    storeLinked(dir, 'dep.js', 'shared bytes');
    const result = await seedWorktreeDependencies({ repoPath: repo, worktreePath: worktree });
    expect(result.errors).toBe(0);
    const src = statSync(join(dir, 'dep.js'));
    const dst = statSync(join(worktree, 'node_modules', 'dep.js'));
    expect(dst.ino).toBe(src.ino);
  });

  it.each(['EXDEV', 'EPERM', 'EMLINK', 'ENOTSUP'])(
    '硬链接失败（%s）退拷贝：内容一致、不记错误',
    async (code) => {
      disableTreeClone();
      const dir = makeNodeModules(repo, '.', {});
      storeLinked(dir, 'dep.js', 'fallback bytes');
      vi.mocked(linkMock).mockRejectedValue(Object.assign(new Error(code), { code }));
      const result = await seedWorktreeDependencies({ repoPath: repo, worktreePath: worktree });
      expect(result.errors).toBe(0);
      expect(readFileSync(join(worktree, 'node_modules', 'dep.js'), 'utf8')).toBe('fallback bytes');
      expect(statSync(join(worktree, 'node_modules', 'dep.js')).ino).not.toBe(
        statSync(join(dir, 'dep.js')).ino
      );
    }
  );
});
