import { execFileSync } from 'node:child_process';
import { accessSync, constants, readlinkSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve as resolvePath, win32 } from 'node:path';
import { parseGitForWindowsInstallPath } from '../../shared/gitForWindows';

/** 解析结果的来源，排障与日志用 */
export type GitExecutableSource =
  | 'override'
  | 'program-files'
  | 'program-files-x86'
  | 'local-appdata'
  | 'registry'
  | 'path';

export interface GitExecutableProbe {
  platform?: string;
  env: Record<string, string | undefined>;
  /** 文件存在；Windows 上用 access 而不是 existsSync（后者会拒掉商店别名） */
  exists: (path: string) => boolean;
  /** 跑 reg 这类系统命令，失败或无输出返回 undefined；不提供就跳过注册表 */
  run?: (file: string, args: string[]) => string | undefined;
}

export interface GitExecutableResolution {
  /** 传给 spawn/execFile 的命令；没找到绝对路径时是 'git'，交给 PATH */
  command: string;
  source: GitExecutableSource;
}

const GIT_EXE_NAME = 'git.exe';
/** git.exe 在 Git for Windows 安装根下的已知位置，按优先级排列 */
const GIT_EXE_LAYOUTS = ['cmd', 'bin'];

function under(root: string | undefined, ...rest: string[]): string | undefined {
  return root ? win32.join(root, ...rest) : undefined;
}

function layoutCandidates(root: string | undefined): Array<string | undefined> {
  return GIT_EXE_LAYOUTS.map((layout) => under(root, layout, GIT_EXE_NAME));
}

/**
 * 主进程该用哪个 git。留空 = 自动探测：非 Windows 只认 PATH（保底目录由 shellPath 种）；
 * Windows 上 GUI 进程的 PATH 可能压根没有 git（安装时没勾「add to PATH」），先按常见安装
 * 位置和注册表找 git.exe，都找不到才回落 'git' 让 PATH 决定。
 *
 * 纯函数：平台、环境变量、文件是否存在全部由调用方给，Windows 分支可以在这里单测。
 */
export function resolveGitExecutable(
  probe: GitExecutableProbe,
  override?: string
): GitExecutableResolution {
  const configured = override?.trim();
  if (configured) return { command: configured, source: 'override' };
  if ((probe.platform ?? process.platform) !== 'win32') return { command: 'git', source: 'path' };

  const { env } = probe;
  const fixed: Array<[GitExecutableSource, string | undefined]> = [
    ['program-files', env.ProgramFiles ? win32.join(env.ProgramFiles, 'Git') : undefined],
    [
      'program-files-x86',
      env['ProgramFiles(x86)'] ? win32.join(env['ProgramFiles(x86)'], 'Git') : undefined,
    ],
    [
      'local-appdata',
      env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, 'Programs', 'Git') : undefined,
    ],
  ];
  for (const [source, root] of fixed) {
    const command = layoutCandidates(root).find(
      (candidate) => candidate && probe.exists(candidate)
    );
    if (command) return { command, source };
  }

  // 装在自定义目录：问注册表，最后才问，避免每次 git 调用都 spawn reg
  if (probe.run) {
    const installPath = parseGitForWindowsInstallPath(
      probe.run('reg', ['query', 'HKLM\\SOFTWARE\\GitForWindows', '/v', 'InstallPath'])
    );
    const command = layoutCandidates(installPath).find(
      (candidate) => candidate && probe.exists(candidate)
    );
    if (command) return { command, source: 'registry' };
  }

  return { command: 'git', source: 'path' };
}

function fileExists(target: string): boolean {
  try {
    accessSync(target, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function runCommand(file: string, args: string[]): string | undefined {
  try {
    return execFileSync(file, args, {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
  } catch {
    return undefined;
  }
}

/** 设置里的「Git 可执行文件路径」；空串 = 自动探测。写设置时即时生效，不用重启 */
let overridePath: string | undefined;
let cache: { key: string; value: GitExecutableResolution } | undefined;

export function setGitExecutablePath(value: unknown): void {
  overridePath = typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function resolve(): GitExecutableResolution {
  const key = overridePath ?? '';
  if (cache?.key !== key) {
    cache = {
      key,
      value: resolveGitExecutable(
        { platform: process.platform, env: process.env, exists: fileExists, run: runCommand },
        overridePath
      ),
    };
  }
  return cache.value;
}

/** 主进程所有 spawn/execFile 的 git 命令都走这里 */
export function gitCommand(): string {
  const command = resolve().command;
  if (process.platform !== 'darwin') return command;
  return applyDarwinGitShimGuard(
    command,
    {
      platform: process.platform,
      realpath: realpathForGitCommand(command, {
        findGit: findGitOnPath,
        realpath: realpathOrUndefined,
      }),
      now: Date.now(),
      developerDirs: readDeveloperDirs,
      developerGitExists: (dir) => fileExists(join(dir, 'usr', 'bin', 'git')),
    },
    darwinGitShimCache
  );
}

/** macOS 没装命令行工具时，这个路径是会弹安装窗的 xcrun 占位程序，不能 spawn。 */
export const MACOS_GIT_SHIM_PATH = '/usr/bin/git';
/**
 * 必然 ENOENT 的绝对路径。带斜杠，execFile 不会再去 PATH 里找到占位程序。
 * /var/empty 在 macOS 上存在且不可写，这个文件名不会出现。
 */
export const MACOS_GIT_MISSING_COMMAND = '/var/empty/.enso-git-missing';
/** 开发者工具探测的缓存时间。装好命令行工具后，过了这段时间自动恢复，不必重启。 */
export const DARWIN_GIT_SHIM_TTL_MS = 60_000;

export interface GitCommandLookup {
  /** PATH 上第一个可执行的 git。只 stat，不执行。 */
  findGit: () => string | undefined;
  /** realpath。路径不存在时返回 undefined。 */
  realpath: (path: string) => string | undefined;
}

/** 裸命令走 PATH 查找；带斜杠的覆盖路径直接 realpath。都不执行目标文件。 */
export function realpathForGitCommand(
  command: string,
  lookup: GitCommandLookup
): string | undefined {
  const target = command.includes('/') || command.includes('\\') ? command : lookup.findGit();
  if (!target) return undefined;
  return lookup.realpath(target);
}

export interface DarwinGitShimCache {
  at?: number;
  available?: boolean;
}

export interface DarwinGitShimInput {
  platform: string;
  /** `realpathForGitCommand` 的结果。不是占位程序时不要调用 developerDirs。 */
  realpath: string | undefined;
  now: number;
  /** 按 xcrun 顺序排列的候选开发者目录。 */
  developerDirs: () => readonly string[];
  /** 候选目录下的 `usr/bin/git` 是否存在。 */
  developerGitExists: (developerDir: string) => boolean;
}

/**
 * darwin 上，实际要跑的 git 若是 /usr/bin/git，先确认开发者工具在不在。
 * 候选里有一个 `usr/bin/git` 就用原来的命令。一个都没有就换必然 ENOENT 的路径，
 * 让现有 missing-git 分类停掉轮询。探测结果写入 cache，TTL 内不再调用 developerDirs。
 */
export function applyDarwinGitShimGuard(
  command: string,
  input: DarwinGitShimInput,
  cache: DarwinGitShimCache
): string {
  if (input.platform !== 'darwin' || input.realpath !== MACOS_GIT_SHIM_PATH) return command;
  const fresh =
    cache.at !== undefined &&
    cache.available !== undefined &&
    input.now - cache.at < DARWIN_GIT_SHIM_TTL_MS;
  if (!fresh) {
    cache.at = input.now;
    cache.available = input.developerDirs().some((dir) => {
      const trimmed = dir.trim();
      return trimmed.length > 0 && input.developerGitExists(trimmed);
    });
  }
  return cache.available ? command : MACOS_GIT_MISSING_COMMAND;
}

/**
 * 要种进 PATH 的目录。主进程可以直接用绝对路径，但 agent 的 bash、插件、后台任务都只认
 * PATH 上的 `git`，所以把这个目录也前插到 PATH。
 * 用 resolve() 的原命令，不用 gitCommand()：darwin 守卫换成的 ENOENT 哨兵没有目录可种。
 */
export function gitPathSeedEntries(): string[] {
  const { command } = resolve();
  // 'git' 是「交给 PATH」的哨兵，没有目录可种
  return command === 'git' ? [] : [dirname(command)];
}

const darwinGitShimCache: DarwinGitShimCache = {};

/** PATH 上第一个可执行文件 git。只 stat，不 spawn，避免打到 /usr/bin/git 占位程序。 */
function findGitOnPath(): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'git');
    try {
      const stat = statSync(candidate);
      if (!stat.isFile() || (stat.mode & 0o111) === 0) continue;
      return candidate;
    } catch {
      // 这一段没有可执行的 git
    }
  }
  return undefined;
}

function realpathOrUndefined(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

export interface DarwinDeveloperDirProbe {
  /** `process.env.DEVELOPER_DIR`。空串表示未设置。 */
  developerDirEnv: string | undefined;
  /** `/var/db/xcode_select_link` 的目标。没有链接时 undefined。 */
  selectedLink: string | undefined;
  /** 路径是否存在。只用来判断 `.app` 要不要补全，不 spawn。 */
  exists: (path: string) => boolean;
}

const DARWIN_DEFAULT_DEVELOPER_DIRS = [
  '/Applications/Xcode.app/Contents/Developer',
  '/Library/Developer/CommandLineTools',
] as const;

/** 本机 `xcode-select -p` 会去掉尾部斜杠。已存在的 `.app` 才补 `Contents/Developer`。 */
function normalizeExplicitDeveloperDir(raw: string, exists: (path: string) => boolean): string {
  const stripped = raw.replace(/\/+$/, '');
  if (stripped.endsWith('.app') && exists(stripped)) {
    return `${stripped}/Contents/Developer`;
  }
  return stripped;
}

/**
 * xcrun 选择活动开发者目录的顺序。只看路径，不 spawn。
 * 非空 DEVELOPER_DIR 独占。空串视为未设置。
 * 去掉尾部斜杠后以 .app 结尾、且该目录存在时，补上 Contents/Developer。
 * 否则用 /var/db/xcode_select_link。都没有时才查默认位置。
 */
export function developerDirCandidates(probe: DarwinDeveloperDirProbe): string[] {
  if (probe.developerDirEnv) {
    return [normalizeExplicitDeveloperDir(probe.developerDirEnv, probe.exists)];
  }
  const link = probe.selectedLink?.trim();
  if (link) return [normalizeExplicitDeveloperDir(link, probe.exists)];
  return [...DARWIN_DEFAULT_DEVELOPER_DIRS];
}

/**
 * `xcode-select -p` 在没有 DEVELOPER_DIR 时打印的就是这个符号链接的目标。
 * 只 readlink，不 spawn。占位程序的弹窗来自执行 git / xcrun，而 spawn 还会被
 * 只 mock 了 `spawn` 的测试当成失败，从而把已经装了 Xcode 的机器误判成 missing-git。
 */
function readSelectedDeveloperLink(): string | undefined {
  try {
    const target = readlinkSync('/var/db/xcode_select_link');
    return isAbsolute(target) ? target : resolvePath('/var/db', target);
  } catch {
    return undefined;
  }
}

function readDeveloperDirs(): string[] {
  return developerDirCandidates({
    developerDirEnv: process.env.DEVELOPER_DIR,
    selectedLink: readSelectedDeveloperLink(),
    exists: fileExists,
  });
}
