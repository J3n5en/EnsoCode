import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { win32 } from 'node:path';
import { type BashOperations, getShellConfig } from '@earendil-works/pi-coding-agent';

/**
 * Windows 上「本地命令壳 = bash」到底是哪个 bash.exe。
 *
 * 设置里的选择只是一个标签，pi 自己的探测只认 `%ProgramFiles%\Git` 与 PATH 上的第一个
 * `bash.exe`，后者在装了 WSL 的机器上就是 `System32\bash.exe`（WSL 启动器）：选了 Git Bash
 * 却跑进 WSL，路径、curl、`J:\` 盘符全部对不上。这里自己找 Git Bash，并把结果显式交给 pi。
 */

/** WSL 启动器而不是 Git Bash：System32/Sysnative 下的 bash.exe，以及商店别名的 WindowsApps */
export function isWslBashPath(shell: string): boolean {
  const segments = win32.normalize(shell).toLowerCase().split('\\');
  const name = segments.at(-1) ?? '';
  if (name === 'wsl.exe' || name === 'wsl') return true;
  return segments.some(
    (segment) => segment === 'system32' || segment === 'sysnative' || segment === 'windowsapps'
  );
}

/** 候选来源，顺序即优先级 */
export type WindowsBashSource =
  | 'program-files'
  | 'program-files-x86'
  | 'local-appdata'
  | 'registry'
  | 'where-git'
  | 'path'
  | 'none';

export interface WindowsBashResolution {
  /** 探测到的 Git Bash 绝对路径；undefined 表示没找到 Git Bash，沿用 pi 自己的 PATH 回退 */
  shellPath?: string;
  /** 没找到 Git Bash 时，PATH 上那个 bash 是 WSL 启动器（shell 仍交给 pi 解析） */
  wsl: boolean;
  source: WindowsBashSource;
}

export interface WindowsBashProbe {
  platform?: string;
  env: Record<string, string | undefined>;
  /** 文件存在；Windows 上用 access 而不是 existsSync（后者会拒掉商店别名） */
  exists: (path: string) => boolean;
  /** 跑 reg / where 这类系统命令，失败或无输出返回 undefined */
  run: (file: string, args: string[]) => string | undefined;
}

/** `reg query ... /v InstallPath` 输出里取出 InstallPath；其它行与非 REG_SZ 一律忽略 */
export function parseGitForWindowsInstallPath(stdout: string | undefined): string | undefined {
  if (!stdout) return undefined;
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*InstallPath\s+REG_[A-Z_]+\s+(\S.*?)\s*$/i.exec(line);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function firstLine(stdout: string | undefined): string | undefined {
  return stdout
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
}

/** `where git.exe` 第一个结果反推：git 落在 <安装根>\cmd 或 <安装根>\bin，bash 在 <安装根>\bin */
function gitBashNextToGit(probe: WindowsBashProbe): string | undefined {
  const git = firstLine(probe.run('where', ['git.exe']));
  return git ? win32.join(win32.dirname(git), '..', 'bin', 'bash.exe') : undefined;
}

function gitForWindowsInstallPath(probe: WindowsBashProbe): string | undefined {
  return parseGitForWindowsInstallPath(
    probe.run('reg', ['query', 'HKLM\\SOFTWARE\\GitForWindows', '/v', 'InstallPath'])
  );
}

function under(root: string | undefined, ...rest: string[]): string | undefined {
  return root ? win32.join(root, ...rest) : undefined;
}

export function probeWindowsBash(probe: WindowsBashProbe): WindowsBashResolution {
  if ((probe.platform ?? process.platform) !== 'win32') return { wsl: false, source: 'none' };
  const { env } = probe;
  const candidates: Array<[WindowsBashSource, string | undefined]> = [
    ['program-files', under(env.ProgramFiles, 'Git', 'bin', 'bash.exe')],
    ['program-files-x86', under(env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe')],
    ['local-appdata', under(env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe')],
    ['registry', under(gitForWindowsInstallPath(probe), 'bin', 'bash.exe')],
    ['where-git', gitBashNextToGit(probe)],
  ];
  for (const [source, path] of candidates) {
    if (path && probe.exists(path)) return { shellPath: path, wsl: false, source };
  }
  // 没有 Git Bash：pi 的回退是 PATH 上第一个 bash.exe，认下来才能判断要不要告警
  const onPath = firstLine(probe.run('where', ['bash.exe']));
  return { wsl: onPath ? isWslBashPath(onPath) : false, source: onPath ? 'path' : 'none' };
}

function fileExists(path: string): boolean {
  try {
    accessSync(path, constants.F_OK);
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

export function windowsBashProbe(overrides: Partial<WindowsBashProbe> = {}): WindowsBashProbe {
  return {
    platform: overrides.platform ?? process.platform,
    env: overrides.env ?? process.env,
    exists: overrides.exists ?? fileExists,
    run: overrides.run ?? runCommand,
  };
}

/** 探测要 spawn reg / where；命令工具、RTK、后台任务都会问，进程内缓存一小段时间 */
const CACHE_MS = 30_000;
let cache: { at: number; value: WindowsBashResolution } | undefined;

export function resolveWindowsBash(probe?: WindowsBashProbe): WindowsBashResolution {
  if (probe) return probeWindowsBash(probe);
  const now = Date.now();
  if (!cache || now - cache.at > CACHE_MS) {
    cache = { at: now, value: probeWindowsBash(windowsBashProbe()) };
  }
  return cache.value;
}

/**
 * 本地 bash 的解析结果：与 bash 工具拿到的 shellPath 同一依据，后台任务与 RTK 都用它，
 * 免得前台在 Git Bash 而转后台后在 WSL。非 win32 与找不到 Git Bash 时就是 pi 原来那套。
 */
export function sessionBashConfig(
  resolution: WindowsBashResolution = resolveWindowsBash()
): ReturnType<typeof getShellConfig> {
  return getShellConfig(resolution.shellPath);
}

export function wslBashNotice(): string {
  return (
    '[shell] No Git Bash was found, so this command runs in the Windows Subsystem for Linux bash ' +
    '(the bash.exe on PATH is the WSL launcher), not Git Bash. In WSL a Windows path is ' +
    '/mnt/<drive>/... (J:\\code\\btts is /mnt/j/code/btts), Windows programs are not on PATH, and ' +
    'services on the host are not reachable from WSL. Install Git for Windows or switch ' +
    'Settings > Windows local command shell to PowerShell if this is not what you want.'
  );
}

/** 首次执行时在输出前插一行：shell 被静默换成 WSL 时，模型和 UI 都要看得见 */
export function withFirstCallNotice(inner: BashOperations, notice: string): BashOperations {
  let pending = true;
  return {
    exec(command, cwd, options) {
      if (pending) {
        pending = false;
        options.onData(Buffer.from(`${notice}\n`));
      }
      return inner.exec(command, cwd, options);
    },
  };
}
