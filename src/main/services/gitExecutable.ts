import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { dirname, win32 } from 'node:path';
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
  return resolve().command;
}

/**
 * 要种进 PATH 的目录。主进程可以直接用绝对路径，但 agent 的 bash、插件、后台任务都只认
 * PATH 上的 `git`，所以把这个目录也前插到 PATH。
 */
export function gitPathSeedEntries(): string[] {
  const { command } = resolve();
  // 'git' 是「交给 PATH」的哨兵，没有目录可种
  return command === 'git' ? [] : [dirname(command)];
}
