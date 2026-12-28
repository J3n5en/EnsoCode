/**
 * userData 根路径的轻量来源：Main 用 Electron app 注入，记忆服务子进程由
 * memoryRoot 反推注入（子进程没有 app）。让模型/路径类模块不再依赖 @platform，
 * 这样它们既能跑在 Main 也能跑进记忆服务的独立 bundle。
 */
import { mkdirSync } from 'node:fs';
import path, { dirname } from 'node:path';

let userDataDir: string | null = null;

export function setUserDataDir(dir: string | null): void {
  userDataDir = dir;
}

/** 调用方必须先经 initMemoryService（服务侧）或 Main 启动时注入；测试可用 setUserDataDir */
export function userDataPath(): string {
  if (userDataDir) return userDataDir;
  // 兜底：dev 脚本/测试环境可直接给环境变量；生产必须显式注入，否则暴露接线缺失
  const envDir = process.env.ENSO_USER_DATA;
  if (envDir) {
    userDataDir = envDir;
    return envDir;
  }
  throw new Error('userDataPath(): userData dir not injected');
}

/** memoryRoot 默认布局下的反推（memory root 是 userData/memory） */
export function inferUserDataFromMemoryRoot(memoryRoot: string): string {
  return dirname(memoryRoot);
}

export interface LeaveInstallDirCwdOptions {
  platform?: NodeJS.Platform;
  isPackaged: boolean;
  execPath?: string;
  targetDir: string;
  cwd?: () => string;
  mkdir?: (dir: string) => void;
  chdir?: (dir: string) => void;
  warn?: (message: string, error: unknown) => void;
}

/**
 * Windows 打包版启动时默认 cwd 往往就是安装目录（$INSTDIR）。若主进程把该目录传给插件/MCP/脱离后台子进程，
 * 任一残留子进程都会锁死 $INSTDIR 目录句柄，导致 NSIS 更新无法 RMDir/Rename。
 * 启动早期把 cwd 切到 userData，避免子进程继承安装目录。
 */
export function leaveInstallDirCwd(options: LeaveInstallDirCwdOptions): boolean {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32' || !options.isPackaged) return false;
  const execPath = options.execPath ?? process.execPath;
  if (!execPath || !options.targetDir) return false;
  const getCwd = options.cwd ?? (() => process.cwd());
  let current: string;
  try {
    current = getCwd();
  } catch {
    return false;
  }
  const normalize = (p: string) =>
    path.win32
      .resolve(p)
      .replace(/[\\]+$/, '')
      .toLowerCase();
  const installDir = normalize(path.win32.dirname(execPath));
  const currentDir = normalize(current);
  if (currentDir !== installDir && !currentDir.startsWith(`${installDir}\\`)) return false;
  try {
    (options.mkdir ?? ((dir) => mkdirSync(dir, { recursive: true })))(options.targetDir);
    (options.chdir ?? ((dir) => process.chdir(dir)))(options.targetDir);
    return true;
  } catch (error) {
    (options.warn ?? ((msg, err) => console.warn(msg, err)))(
      `[appPaths] failed to leave install dir cwd (${current} -> ${options.targetDir}):`,
      error
    );
    return false;
  }
}
