import { type BashOperations, getShellConfig } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import {
  isWslBashPath,
  parseGitForWindowsInstallPath,
  probeWindowsBash,
  sessionBashConfig,
  type WindowsBashProbe,
  withFirstCallNotice,
} from './windowsBash';

const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
const GIT_BASH_X86 = 'C:\\Program Files (x86)\\Git\\bin\\bash.exe';
const GIT_BASH_LOCAL = 'C:\\Users\\u\\AppData\\Local\\Programs\\Git\\bin\\bash.exe';
const GIT_BASH_OTHER_DRIVE = 'D:\\Git\\bin\\bash.exe';
const WSL_BASH = 'C:\\Windows\\System32\\bash.exe';
const REG_GIT = ['query', 'HKLM\\SOFTWARE\\GitForWindows', '/v', 'InstallPath'];

function resolve(
  input: {
    env?: Record<string, string | undefined>;
    files?: string[];
    run?: (file: string, args: string[]) => string | undefined;
    platform?: string;
  } = {}
) {
  const files = new Set(input.files ?? []);
  const calls: string[] = [];
  const probe: WindowsBashProbe = {
    platform: input.platform ?? 'win32',
    env: input.env ?? {},
    exists: (path) => files.has(path),
    run: (file, args) => {
      calls.push([file, ...args].join(' '));
      return input.run?.(file, args);
    },
  };
  return { value: probeWindowsBash(probe), calls };
}

describe('probeWindowsBash', () => {
  it('非 win32 不探测', () => {
    const { value, calls } = resolve({ platform: 'darwin', files: [GIT_BASH] });
    expect(value).toEqual({ wsl: false, source: 'none' });
    expect(calls).toEqual([]);
  });

  it('Program Files 优先于其它候选', () => {
    const { value } = resolve({
      env: { ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
      files: [GIT_BASH, GIT_BASH_LOCAL],
    });
    expect(value).toEqual({ shellPath: GIT_BASH, wsl: false, source: 'program-files' });
  });

  it('依次回落到 Program Files (x86)、LOCALAPPDATA', () => {
    expect(
      resolve({
        env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
        files: [GIT_BASH_X86],
      }).value
    ).toEqual({ shellPath: GIT_BASH_X86, wsl: false, source: 'program-files-x86' });
    expect(
      resolve({
        env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
        files: [GIT_BASH_LOCAL],
      }).value
    ).toEqual({ shellPath: GIT_BASH_LOCAL, wsl: false, source: 'local-appdata' });
  });

  it('候选项存在但文件不在时继续往下找', () => {
    const { value } = resolve({
      env: { ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
      files: [GIT_BASH_LOCAL],
    });
    expect(value.source).toBe('local-appdata');
  });

  it('注册表 InstallPath 覆盖非默认盘安装（D:\\Git）', () => {
    const { value, calls } = resolve({
      files: [GIT_BASH_OTHER_DRIVE],
      run: (file, args) =>
        file === 'reg' && args.join(' ') === REG_GIT.join(' ')
          ? '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\GitForWindows\r\n    InstallPath    REG_SZ    D:\\Git\r\n\r\n'
          : undefined,
    });
    expect(value).toEqual({
      shellPath: GIT_BASH_OTHER_DRIVE,
      wsl: false,
      source: 'registry',
    });
    expect(calls).toContain(`reg ${REG_GIT.join(' ')}`);
  });

  it.each([
    ['cmd', 'D:\\Git\\cmd'],
    ['bin', 'D:\\Git\\bin'],
    ['mingw64\\bin', 'D:\\Git\\mingw64\\bin'],
    ['mingw64\\libexec\\git-core', 'D:\\Git\\mingw64\\libexec\\git-core'],
  ])('PATH 上的 git.exe 在 %s 布局下都找回 <安装根>\\bin\\bash.exe', (_layout, gitDir) => {
    const { value, calls } = resolve({
      env: { Path: `C:\\Windows\\System32;${gitDir}` },
      files: [`${gitDir}\\git.exe`, GIT_BASH_OTHER_DRIVE, WSL_BASH],
    });
    expect(value).toEqual({ shellPath: GIT_BASH_OTHER_DRIVE, wsl: false, source: 'path-git' });
    // 已在 PATH 上找到就不再 spawn 任何子进程（reg / where 都会同步阻塞）
    expect(calls).toEqual([]);
  });

  it('中文、带空格的安装路径不经子进程输出解码，原样命中', () => {
    const bash = 'E:\\软件 工具\\Git\\bin\\bash.exe';
    const { value } = resolve({
      env: { PATH: '"E:\\软件 工具\\Git\\cmd"' },
      files: ['E:\\软件 工具\\Git\\cmd\\git.exe', bash],
    });
    expect(value).toEqual({ shellPath: bash, wsl: false, source: 'path-git' });
  });

  it('PATH 上第一个 git.exe 旁边没有 bash 时继续看后面的', () => {
    const { value } = resolve({
      env: { Path: 'C:\\Users\\u\\scoop\\shims;D:\\Git\\cmd' },
      files: ['C:\\Users\\u\\scoop\\shims\\git.exe', 'D:\\Git\\cmd\\git.exe', GIT_BASH_OTHER_DRIVE],
    });
    expect(value.shellPath).toBe(GIT_BASH_OTHER_DRIVE);
  });

  it('PATH 目录里没有 git.exe 时不把旁边的 bin\\bash.exe 当成 Git Bash', () => {
    const { value } = resolve({
      env: { Path: 'C:\\tools\\bin' },
      files: ['C:\\tools\\bin\\bash.exe'],
    });
    expect(value).toEqual({ wsl: false, source: 'path' });
  });

  it('只找到 WSL bash 时不指定路径，但标记 wsl（告警依据）', () => {
    const { value } = resolve({
      env: {
        Path: 'C:\\Windows\\System32;C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps',
      },
      files: [WSL_BASH, 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe'],
    });
    // 不传 shellPath：这里保持既有行为，由 pi 自己解析 PATH 上的 bash
    expect(value).toEqual({ wsl: true, source: 'path' });
  });

  it('PATH 上是 Cygwin/MSYS2 的真 bash 时不算 WSL', () => {
    const { value } = resolve({
      env: { Path: 'C:\\cygwin64\\bin;C:\\Windows\\System32' },
      files: ['C:\\cygwin64\\bin\\bash.exe', WSL_BASH],
    });
    expect(value).toEqual({ wsl: false, source: 'path' });
  });

  it('什么都没找到时静默返回 none，交给 pi 报错', () => {
    const { value } = resolve();
    expect(value).toEqual({ wsl: false, source: 'none' });
  });
});

describe('parseGitForWindowsInstallPath', () => {
  it.each([
    ['无输出', undefined],
    ['只有键名', 'HKEY_LOCAL_MACHINE\\SOFTWARE\\GitForWindows\r\n'],
    ['空值', '    InstallPath    REG_SZ    \r\n'],
  ])('%s 返回 undefined', (_name, stdout) => {
    expect(parseGitForWindowsInstallPath(stdout)).toBeUndefined();
  });

  it('取 REG_SZ 值并去掉行尾空白', () => {
    expect(
      parseGitForWindowsInstallPath(
        '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\GitForWindows\r\n    InstallPath    REG_SZ    D:\\Git\r\n\r\n'
      )
    ).toBe('D:\\Git');
  });

  it('带空格的安装路径原样保留', () => {
    expect(
      parseGitForWindowsInstallPath('    InstallPath    REG_SZ    C:\\Program Files\\Git\r\n')
    ).toBe('C:\\Program Files\\Git');
  });
});

describe('isWslBashPath', () => {
  it.each([
    'C:\\Windows\\System32\\bash.exe',
    'C:\\Windows\\Sysnative\\bash.exe',
    'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe',
    'C:\\Windows\\System32\\wsl.exe',
    'c:/windows/system32/bash.exe',
  ])('%s 是 WSL', (path) => {
    expect(isWslBashPath(path)).toBe(true);
  });

  it.each([
    GIT_BASH,
    GIT_BASH_OTHER_DRIVE,
    'C:\\cygwin64\\bin\\bash.exe',
    'C:\\msys64\\usr\\bin\\bash.exe',
    '/bin/bash',
  ])('%s 不是 WSL', (path) => {
    expect(isWslBashPath(path)).toBe(false);
  });
});

describe('withFirstCallNotice', () => {
  function inner(seen: string[]): BashOperations {
    return {
      exec: async (command) => {
        seen.push(`ran:${command}`);
        return { exitCode: 0 };
      },
    };
  }

  it('第一次执行前插入提示，之后不再重复', async () => {
    const seen: string[] = [];
    const ops = withFirstCallNotice(inner(seen), '[shell] wsl');
    const chunks: string[] = [];
    const options = {
      onData: (chunk: Buffer) => chunks.push(chunk.toString()),
    };
    await ops.exec('echo a', '/tmp', options);
    await ops.exec('echo b', '/tmp', options);
    expect(chunks).toEqual(['[shell] wsl\n']);
    expect(seen).toEqual(['ran:echo a', 'ran:echo b']);
  });
});

describe('sessionBashConfig', () => {
  it('没探测到 Git Bash 时与 pi 原来的解析完全一致', () => {
    // 非 win32（或没有 Git Bash）：不改变现有行为，仍由 pi 决定 /bin/bash、PATH、报错文案
    expect(sessionBashConfig({ wsl: false, source: 'none' })).toEqual(getShellConfig());
  });
});
