import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';
import { parseWincExecutablePath, WINC_EXECUTABLE_DEFAULT } from '@shared/winc';

export type WincExecutableError = 'winc-not-executable' | 'winc-not-found';

export interface WincExecutableResolution {
  ok: boolean;
  executable?: string;
  error?: WincExecutableError;
}

let configuredExecutable = WINC_EXECUTABLE_DEFAULT;

/** 设置里的 Winc 可执行文件路径；改完立即生效，不用重启。 */
export function setWincExecutablePath(value: unknown): void {
  configuredExecutable = parseWincExecutablePath(value) ?? WINC_EXECUTABLE_DEFAULT;
}

export function wincExecutablePathSetting(): string {
  return configuredExecutable;
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[a-z]:[/\\]/i.test(value) || /^\\\\/.test(value);
}

function executableFile(file: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(file);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return /\.exe$/i.test(file);
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * 解析 Winc CLI：绝对路径（portable ZIP）优先，否则按平台可执行名在 PATH 中查找。
 * Windows 默认补 `.exe`；macOS / Linux 查找可执行位。
 */
export function resolveWincExecutable({
  platform = process.platform,
  env = process.env,
  configured = configuredExecutable,
}: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  configured?: string;
} = {}): WincExecutableResolution {
  const value = parseWincExecutablePath(configured) ?? WINC_EXECUTABLE_DEFAULT;
  if (isAbsolutePath(value)) {
    try {
      if (!statSync(value).isFile()) return { ok: false, error: 'winc-not-found' };
    } catch {
      return { ok: false, error: 'winc-not-found' };
    }
    if (platform === 'win32') {
      return /\.exe$/i.test(value)
        ? { ok: true, executable: value }
        : { ok: false, error: 'winc-not-executable' };
    }
    try {
      accessSync(value, constants.X_OK);
      return { ok: true, executable: value };
    } catch {
      return { ok: false, error: 'winc-not-executable' };
    }
  }

  const win = platform === 'win32';
  const name = win && !/\.exe$/i.test(value) ? `${value}.exe` : value;
  const pathValue = env.PATH ?? env.Path ?? '';
  for (const dir of pathValue.split(win ? ';' : ':')) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (!executableFile(candidate, platform)) continue;
    return { ok: true, executable: candidate };
  }
  return { ok: false, error: 'winc-not-found' };
}
