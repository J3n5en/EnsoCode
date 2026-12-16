/**
 * `.worktreeinclude`：新建 worktree 后，把源检出里被 git 忽略、又被清单点名的文件
 * （.env、本地证书、本地配置）复制进新 worktree。git 只检出被跟踪的文件，这些文件不会自己过去。
 *
 * 清单是 gitignore 语法，匹配规则与 paseo 的 worktree-include 插件一致，同一份文件两边通用。
 * Adapted from paseo plugins/worktree-include, derived from cprecioso/paseo-worktreeinclude
 * (MIT License, Copyright (c) 2026 Carlos Precioso)：
 *
 *   Permission is hereby granted, free of charge, to any person obtaining a copy of this software
 *   and associated documentation files (the "Software"), to deal in the Software without
 *   restriction, including without limitation the rights to use, copy, modify, merge, publish,
 *   distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
 *   Software is furnished to do so, subject to the following conditions:
 *   The above copyright notice and this permission notice shall be included in all copies or
 *   substantial portions of the Software.
 *   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
 *   BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
 *   NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
 *   DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 *
 * 改动：重写为本项目风格；清单只认普通文件；复制前校验路径不逃出仓库根、源文件真实路径
 * 不出仓库（符号链接逃逸跳过）、目标父目录不经过符号链接；总文件数与总字节数超限整批跳过；
 * 用 COPYFILE_EXCL 保证不覆盖已有文件；单个文件失败只记入结果，不中断其余文件。
 */

import { execFile } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { gitCommand } from '../../../shared/gitExecutable';

export const WORKTREE_INCLUDE_FILE = '.worktreeinclude';

export interface WorktreeIncludeLimits {
  maxFiles: number;
  maxBytes: number;
}

/** 防误写 node_modules 之类的大目录：超任一上限整批不复制 */
export const WORKTREE_INCLUDE_LIMITS: WorktreeIncludeLimits = {
  maxFiles: 1000,
  maxBytes: 100 * 1024 * 1024,
};

export type WorktreeIncludeSkipReason =
  /** 新 worktree 里已有同名路径，不覆盖 */
  | 'exists'
  /** 路径逃出仓库根，或目标父目录是符号链接 */
  | 'unsafe-path'
  /** 源文件（经符号链接解析后）不在源检出里，或落在 .git 里 */
  | 'outside-repo'
  /** 不是普通文件（目录、套接字、坏链接等） */
  | 'not-file'
  | 'error';

export type WorktreeIncludeResult =
  | { kind: 'none' }
  /** 超限时整批不复制；文件数先超限时不再统计字节数（bytes 为 null） */
  | { kind: 'over-limit'; files: number; bytes: number | null; limits: WorktreeIncludeLimits }
  | {
      kind: 'copied';
      copied: string[];
      skipped: { path: string; reason: WorktreeIncludeSkipReason }[];
    };

export interface CopyWorktreeIncludesOptions {
  /** 源检出（项目主工作树） */
  source: string;
  /** 刚建好的 worktree */
  worktree: string;
  limits?: WorktreeIncludeLimits;
}

/**
 * 复制同时满足两条的文件：匹配 `.worktreeinclude`，且在源检出里被 git 忽略（被跟踪的文件永不复制）。
 * 清单与复制源都在源检出的仓库根：项目是仓库子目录时先找到仓库根。
 * 项目就是仓库根且没有清单时只花两次 lstat。git 调用失败会抛出，由调用方降级为警告。
 */
export async function copyWorktreeIncludes(
  options: CopyWorktreeIncludesOptions
): Promise<WorktreeIncludeResult> {
  const { worktree, limits = WORKTREE_INCLUDE_LIMITS } = options;
  const source = await checkoutRoot(options.source);
  const includeFile = join(source, WORKTREE_INCLUDE_FILE);
  const manifest = await lstat(includeFile).catch(() => null);
  if (!manifest?.isFile()) return { kind: 'none' };

  const listed = await findIncludedFiles(source, includeFile);
  // 候选都来自 ls-files --ignored 或整体被忽略的目录，下面的 check-ignore 只是复核；
  // 先按候选数判超限，误写 node_modules/ 时不必把几万条路径再喂给 check-ignore
  if (listed.length > limits.maxFiles) {
    return { kind: 'over-limit', files: listed.length, bytes: null, limits };
  }
  const ignored = (await checkIgnore(source, [], listed)).sort();

  const sourceRoot = await realpath(source);
  const worktreeRoot = await realpath(worktree);
  const skipped: { path: string; reason: WorktreeIncludeSkipReason }[] = [];
  const planned: { path: string; from: string; size: number }[] = [];
  for (const path of ignored) {
    const reason = await planSkip(sourceRoot, worktreeRoot, path);
    if (typeof reason === 'string') skipped.push({ path, reason });
    else planned.push({ path, ...reason });
  }

  const bytes = planned.reduce((total, file) => total + file.size, 0);
  if (bytes > limits.maxBytes) {
    return { kind: 'over-limit', files: planned.length, bytes, limits };
  }

  const copied: string[] = [];
  for (const file of planned) {
    const reason = await copyOne(worktreeRoot, file.path, file.from);
    if (reason) skipped.push({ path: file.path, reason });
    else copied.push(file.path);
  }
  return { kind: 'copied', copied, skipped };
}

/** 检出的仓库根：自带 .git 的目录就是根，否则问 git（项目是仓库子目录） */
async function checkoutRoot(path: string): Promise<string> {
  if (await lstat(join(path, '.git')).catch(() => null)) return path;
  return (await git(path, ['rev-parse', '--show-toplevel'])).trim();
}

/** 复制前的安全检查：返回跳过原因，或源文件的真实路径与大小 */
async function planSkip(
  sourceRoot: string,
  worktreeRoot: string,
  path: string
): Promise<WorktreeIncludeSkipReason | { from: string; size: number }> {
  if (!isSafeRelative(path)) return 'unsafe-path';
  let from: string;
  let info: Stats;
  try {
    from = await realpath(join(sourceRoot, path));
    info = await stat(from);
  } catch {
    // 坏链接或复制前被删
    return 'not-file';
  }
  // .git 里有远端凭据等仓库内部数据，经符号链接也不复制；嵌套仓库的 .git 同样算
  if (!isInside(sourceRoot, from) || relative(sourceRoot, from).split(sep).includes('.git')) {
    return 'outside-repo';
  }
  if (!info.isFile()) return 'not-file';
  if (await lstat(join(worktreeRoot, path)).catch(() => null)) return 'exists';
  if (!(await parentsAreDirectories(worktreeRoot, path))) return 'unsafe-path';
  return { from, size: info.size };
}

async function copyOne(
  worktreeRoot: string,
  path: string,
  from: string
): Promise<WorktreeIncludeSkipReason | null> {
  const to = join(worktreeRoot, path);
  try {
    await mkdir(dirname(to), { recursive: true });
    // EXCL：与检查之间冒出来的同名文件也不覆盖；FICLONE：APFS/btrfs 写时复制，不支持时退回普通复制。
    // 权限位随 copyFile 保留。
    await copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    return null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'exists' : 'error';
  }
}

/** git 给出的相对路径必须留在仓库根内：非绝对、无空段、无 `.` / `..` 段 */
export function isSafeRelative(path: string): boolean {
  if (path === '' || isAbsolute(path) || path.includes('\\')) return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/** 目标的每一级已存在父目录都必须是真目录：worktree 里被跟踪的符号链接目录可能指向仓库外 */
async function parentsAreDirectories(worktreeRoot: string, path: string): Promise<boolean> {
  const segments = path.split('/').slice(0, -1);
  let current = worktreeRoot;
  for (const segment of segments) {
    current = join(current, segment);
    const info = await lstat(current).catch(() => null);
    if (!info) return true;
    if (!info.isDirectory()) return false;
  }
  return true;
}

// core.fsmonitor=false：不让仓库配置借 git 调用启动命令；safe.bareRepository=explicit：不把
// 长得像裸仓库的目录当仓库。
const GIT_CONFIG_ARGS = ['-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit'];

function git(cwd: string, args: string[], input = ''): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      gitCommand(),
      [...GIT_CONFIG_ARGS, ...args],
      // 超时：慢文件系统上卡住的 git 不能让 worktree 创建永远等下去
      { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60_000 },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        const command = args.find((arg) => /^[a-z]/.test(arg) && !arg.includes('=')) ?? 'git';
        reject(
          Object.assign(new Error(`git ${command} failed: ${stderr.trim() || error.message}`), {
            exitCode: error.code,
          })
        );
      }
    );
    // git 提前退出时写 stdin 会 EPIPE；不接住就是 Main 的未捕获异常。失败由上面的回调报告
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

const splitNul = (output: string) => output.split('\0').filter(Boolean);
const isDirectoryEntry = (entry: string) => entry.endsWith('/');

// check-ignore --stdin 把每行当 pathspec，`:(x` 这样的名字会被解析成 pathspec magic；`./` 前缀让它保持字面。
async function checkIgnore(cwd: string, config: string[], paths: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  let output: string;
  try {
    output = await git(
      cwd,
      [...config, 'check-ignore', '--stdin', '-z'],
      paths.map((path) => `./${path}\0`).join('')
    );
  } catch (error) {
    // 一个都没匹配时 check-ignore 退出码为 1
    if ((error as { exitCode?: unknown }).exitCode === 1) return [];
    throw error;
  }
  return splitNul(output).map((path) => path.replace(/^\.\//, ''));
}

/**
 * 列出匹配清单的未跟踪文件。git 把整体被忽略的目录（如 node_modules/）列成一条，
 * 只有清单点名的目录、或模式指向其内部路径的目录才往里找，且只找到模式写到的深度，
 * 建 worktree 不会遍历大目录里的每个文件。
 */
async function findIncludedFiles(source: string, includeFile: string): Promise<string[]> {
  const ignored = splitNul(
    await git(source, [
      'ls-files',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
      '-z',
    ])
  );
  if (ignored.length === 0) return [];

  const ignoreCase = await sourceIgnoresCase(source);
  const patterns = parsePatterns(await readFile(includeFile, 'utf8'));
  const matched = new Set(await matchIncludePatterns(includeFile, ignored, ignoreCase));
  const files = ignored.filter((entry) => !isDirectoryEntry(entry) && matched.has(entry));
  // 只装着被忽略条目的未跟踪目录也会列出，其中的条目另有单列；只搜整体被忽略的目录
  const directories = await checkIgnore(source, [], ignored.filter(isDirectoryEntry));
  const searched = new Set<string>();
  for (const directory of directories) {
    if (matched.has(directory)) {
      searched.add(directory);
      continue;
    }
    for (const pattern of patterns) {
      const inside = searchedPathInside(pattern, directory, ignoreCase);
      if (inside !== null) searched.add(inside);
    }
  }
  if (searched.size === 0) return files;

  const magic = ignoreCase ? 'literal,icase' : 'literal';
  const inside: string[] = [];
  for (const batch of commandLineBatches([...searched].map((path) => `:(${magic})${path}`))) {
    const listed = await git(source, [
      'ls-files',
      '--others',
      '--ignored',
      `--exclude-from=${includeFile}`,
      '-z',
      '--',
      ...batch,
    ]);
    inside.push(...splitNul(listed));
  }
  return [...new Set([...files, ...inside])];
}

// Windows 命令行上限 32,767 字符，`**/.env` 这类模式在被忽略目录很多的仓库里要分几次 git 调用
const COMMAND_LINE_BATCH_CHARS = 16_000;

function commandLineBatches(args: string[]): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let length = 0;
  for (const arg of args) {
    if (batch.length > 0 && length + arg.length + 1 > COMMAND_LINE_BATCH_CHARS) {
      batches.push(batch);
      batch = [];
      length = 0;
    }
    batch.push(arg);
    length += arg.length + 1;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/**
 * 只用清单本身匹配条目：在没有其它忽略规则的临时仓库里跑 check-ignore。
 * 目录条目保留结尾斜杠，目录模式不必看磁盘就能匹配。
 */
async function matchIncludePatterns(
  includeFile: string,
  entries: string[],
  ignoreCase: boolean
): Promise<string[]> {
  const scratch = await mkdtemp(join(tmpdir(), 'enso-worktree-include-'));
  try {
    // 空模板：用户模板里的 info/exclude 不参与匹配
    await git(scratch, ['init', '-q', '--template=']);
    return await checkIgnore(
      scratch,
      ['-c', `core.excludesFile=${includeFile}`, '-c', `core.ignoreCase=${ignoreCase}`],
      entries
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// 临时仓库的 core.ignoreCase 会跟临时目录所在文件系统走，要显式沿用源仓库的
async function sourceIgnoresCase(source: string): Promise<boolean> {
  try {
    return (await git(source, ['config', '--type=bool', 'core.ignoreCase'])).trim() === 'true';
  } catch {
    // 未设置时 git config 退出码为 1
    return false;
  }
}

function parsePatterns(contents: string): string[] {
  // git 读排除文件时跳过开头的 UTF-8 BOM
  return contents
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line !== '' && !line.startsWith('#') && !line.startsWith('!'));
}

/**
 * 结尾之前带斜杠的模式锚定在仓库根，其字面前缀与目录重叠时可能指向目录内部。
 * 不含 `**` 的模式只匹配与自己同深度的路径，同深或更深的目录里不可能有匹配。
 * 返回要搜的最窄路径：无通配时是整条路径，否则是第一个通配之前的目录；比 directory 浅时取 directory。
 */
function searchedPathInside(
  pattern: string,
  rawDirectory: string,
  ignoreCase: boolean
): string | null {
  // git 忽略大小写时只折叠 ASCII 字母
  const fold = (text: string) =>
    ignoreCase ? text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase()) : text;
  const path = fold(pattern.replace(/^\//, ''));
  const directory = fold(rawDirectory);
  const depth = (text: string) => text.replace(/\/$/, '').split('/').length;
  if (depth(path) < 2) return null;
  if (!path.includes('**') && depth(directory) >= depth(path)) return null;
  const globAt = path.search(/[*?[\\]/);
  const literal = globAt === -1 ? path : path.slice(0, globAt);
  if (!literal.startsWith(directory) && !directory.startsWith(literal)) return null;
  const searched = globAt === -1 ? literal : literal.slice(0, literal.lastIndexOf('/') + 1);
  return searched.length > directory.length ? searched : directory;
}
