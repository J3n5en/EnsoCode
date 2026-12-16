import { afterEach, describe, expect, it } from 'vitest';
import {
  applyDarwinGitShimGuard,
  DARWIN_GIT_SHIM_TTL_MS,
  type DarwinGitShimCache,
  type DarwinGitShimInput,
  developerDirCandidates,
  type GitExecutableProbe,
  gitCommand,
  gitPathSeedEntries,
  MACOS_GIT_MISSING_COMMAND,
  MACOS_GIT_SHIM_PATH,
  realpathForGitCommand,
  resolveGitExecutable,
  setGitExecutablePath,
} from './gitExecutable';

const windowsEnv = {
  ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
};

function probe(
  existing: string[],
  overrides: Partial<GitExecutableProbe> = {}
): GitExecutableProbe {
  return {
    platform: 'win32',
    env: windowsEnv,
    exists: (path) => existing.includes(path),
    run: () => undefined,
    ...overrides,
  };
}

describe('resolveGitExecutable', () => {
  it('非 Windows 交给 PATH，不探测固定目录', () => {
    expect(resolveGitExecutable(probe([], { platform: 'darwin' }))).toEqual({
      command: 'git',
      source: 'path',
    });
  });

  it('Windows 命中 Program Files 安装', () => {
    expect(resolveGitExecutable(probe(['C:\\Program Files\\Git\\cmd\\git.exe']))).toMatchObject({
      command: 'C:\\Program Files\\Git\\cmd\\git.exe',
      source: 'program-files',
    });
  });

  it('只装了 x86 版本时命中 Program Files (x86)', () => {
    expect(
      resolveGitExecutable(probe(['C:\\Program Files (x86)\\Git\\cmd\\git.exe']))
    ).toMatchObject({
      command: 'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
      source: 'program-files-x86',
    });
  });

  it('用户级安装（免管理员）命中 LOCALAPPDATA', () => {
    expect(
      resolveGitExecutable(probe(['C:\\Users\\me\\AppData\\Local\\Programs\\Git\\cmd\\git.exe']))
    ).toMatchObject({
      command: 'C:\\Users\\me\\AppData\\Local\\Programs\\Git\\cmd\\git.exe',
      source: 'local-appdata',
    });
  });

  it('装在自定义目录时用注册表的 InstallPath', () => {
    const resolution = resolveGitExecutable(
      probe(['D:\\tools\\Git\\cmd\\git.exe'], {
        run: (file) =>
          file === 'reg' ? '    InstallPath    REG_SZ    D:\\tools\\Git\r\n' : undefined,
      })
    );
    expect(resolution).toMatchObject({
      command: 'D:\\tools\\Git\\cmd\\git.exe',
      source: 'registry',
    });
  });

  it('哪儿都没找到时回落到 PATH 上的 git', () => {
    expect(resolveGitExecutable(probe([]))).toEqual({ command: 'git', source: 'path' });
  });

  it('环境变量缺失不崩，直接回落', () => {
    expect(resolveGitExecutable(probe([], { env: {} }))).toEqual({
      command: 'git',
      source: 'path',
    });
  });

  it('设置里填了路径就无条件优先，哪怕探测不到', () => {
    expect(
      resolveGitExecutable(probe(['C:\\Program Files\\Git\\cmd\\git.exe']), ' D:\\bin\\git.exe ')
    ).toEqual({
      command: 'D:\\bin\\git.exe',
      source: 'override',
    });
  });

  it('设置留空或只有空格等同于没设置', () => {
    expect(resolveGitExecutable(probe([]), '   ')).toEqual({ command: 'git', source: 'path' });
  });
});

describe('gitCommand', () => {
  afterEach(() => setGitExecutablePath(''));

  it('没设置时按平台自动解析（本机 Linux 就是 PATH 上的 git）', () => {
    expect(gitCommand()).toBe('git');
  });

  it('设置后主进程所有 git 调用都走这个路径', () => {
    setGitExecutablePath(' /opt/git/bin/git ');
    expect(gitCommand()).toBe('/opt/git/bin/git');
  });

  it('清空设置后回到自动解析', () => {
    setGitExecutablePath('/opt/git/bin/git');
    setGitExecutablePath('');
    expect(gitCommand()).toBe('git');
  });
});

describe('realpathForGitCommand', () => {
  it('裸 git 先在 PATH 上找文件再 realpath，查找函数自己不执行 git', () => {
    const seen: string[] = [];
    expect(
      realpathForGitCommand('git', {
        findGit: () => '/opt/homebrew/bin/git',
        realpath: (path) => {
          seen.push(path);
          return '/opt/homebrew/Cellar/git/2.48.0/bin/git';
        },
      })
    ).toBe('/opt/homebrew/Cellar/git/2.48.0/bin/git');
    expect(seen).toEqual(['/opt/homebrew/bin/git']);
  });

  it('覆盖路径直接 realpath，不查 PATH', () => {
    let looked = false;
    expect(
      realpathForGitCommand('/usr/local/bin/git', {
        findGit: () => {
          looked = true;
          return MACOS_GIT_SHIM_PATH;
        },
        realpath: (path) => `${path}.real`,
      })
    ).toBe('/usr/local/bin/git.real');
    expect(looked).toBe(false);
  });

  it('PATH 上没有 git 时没有 realpath', () => {
    expect(
      realpathForGitCommand('git', {
        findGit: () => undefined,
        realpath: () => MACOS_GIT_SHIM_PATH,
      })
    ).toBeUndefined();
  });
});

describe('applyDarwinGitShimGuard', () => {
  function run(
    overrides: Partial<DarwinGitShimInput> & { command?: string },
    cache: DarwinGitShimCache = {}
  ): { command: string; developerDirCalls: number; existsCalls: string[] } {
    let developerDirCalls = 0;
    const existsCalls: string[] = [];
    const developerDirs = overrides.developerDirs ?? (() => []);
    const developerGitExists = overrides.developerGitExists ?? (() => false);
    const command = applyDarwinGitShimGuard(
      overrides.command ?? 'git',
      {
        platform: overrides.platform ?? 'darwin',
        realpath: overrides.realpath,
        now: overrides.now ?? 0,
        developerDirs: () => {
          developerDirCalls += 1;
          return developerDirs();
        },
        developerGitExists: (dir) => {
          existsCalls.push(dir);
          return developerGitExists(dir);
        },
      },
      cache
    );
    return { command, developerDirCalls, existsCalls };
  }

  it('realpath 是 /usr/bin/git 且 xcode-select -p 失败时返回必然 ENOENT 的路径', () => {
    const result = run({ realpath: MACOS_GIT_SHIM_PATH, developerDirs: () => [] });
    expect(result.command).toBe(MACOS_GIT_MISSING_COMMAND);
    expect(result.command).not.toBe(MACOS_GIT_SHIM_PATH);
    expect(result.command.startsWith('/')).toBe(true);
    expect(result.developerDirCalls).toBe(1);
    expect(result.existsCalls).toEqual([]);
  });

  it('xcode-select 返回的目录下没有 usr/bin/git 时同样挡住', () => {
    const result = run({
      realpath: MACOS_GIT_SHIM_PATH,
      developerDirs: () => ['/Library/Developer/CommandLineTools\n'],
      developerGitExists: () => false,
    });
    expect(result.command).toBe(MACOS_GIT_MISSING_COMMAND);
    expect(result.existsCalls).toEqual(['/Library/Developer/CommandLineTools']);
  });

  it('开发者目录里有 git 时仍用原来的命令', () => {
    const result = run({
      realpath: MACOS_GIT_SHIM_PATH,
      developerDirs: () => ['/Applications/Xcode.app/Contents/Developer'],
      developerGitExists: (dir) => dir === '/Applications/Xcode.app/Contents/Developer',
    });
    expect(result.command).toBe('git');
    expect(result.developerDirCalls).toBe(1);
  });

  it('homebrew 等非 /usr/bin/git 不调用 xcode-select', () => {
    const result = run({
      realpath: '/opt/homebrew/bin/git',
      developerDirs: () => [],
    });
    expect(result.command).toBe('git');
    expect(result.developerDirCalls).toBe(0);
  });

  it('覆盖路径的 realpath 不是占位程序时原样返回', () => {
    const result = run({
      command: '/opt/homebrew/bin/git',
      realpath: '/opt/homebrew/Cellar/git/2.48.0/bin/git',
      developerDirs: () => [],
    });
    expect(result.command).toBe('/opt/homebrew/bin/git');
    expect(result.developerDirCalls).toBe(0);
  });

  it('覆盖路径 realpath 到 /usr/bin/git 且工具缺失时挡住', () => {
    const result = run({
      command: '/usr/local/bin/git',
      realpath: MACOS_GIT_SHIM_PATH,
      developerDirs: () => ['   '],
    });
    expect(result.command).toBe(MACOS_GIT_MISSING_COMMAND);
    expect(result.existsCalls).toEqual([]);
  });

  it('非 darwin 不拦，也不探测', () => {
    const result = run({
      platform: 'linux',
      realpath: MACOS_GIT_SHIM_PATH,
      developerDirs: () => [],
    });
    expect(result.command).toBe('git');
    expect(result.developerDirCalls).toBe(0);
  });

  it('缓存未过期不再调用 xcode-select，过期后工具装好则恢复原命令', () => {
    const cache: DarwinGitShimCache = {};
    const dirs = [[], ['/Library/Developer/CommandLineTools']] as const;
    let index = 0;
    const developerDirs = () => dirs[Math.min(index++, dirs.length - 1)];
    const exists = (dir: string) => dir === '/Library/Developer/CommandLineTools';
    const first = run(
      { realpath: MACOS_GIT_SHIM_PATH, now: 0, developerDirs, developerGitExists: exists },
      cache
    );
    const second = run(
      {
        realpath: MACOS_GIT_SHIM_PATH,
        now: DARWIN_GIT_SHIM_TTL_MS - 1,
        developerDirs,
        developerGitExists: exists,
      },
      cache
    );
    const third = run(
      {
        realpath: MACOS_GIT_SHIM_PATH,
        now: DARWIN_GIT_SHIM_TTL_MS,
        developerDirs,
        developerGitExists: exists,
      },
      cache
    );
    expect(first.command).toBe(MACOS_GIT_MISSING_COMMAND);
    expect(second.command).toBe(MACOS_GIT_MISSING_COMMAND);
    expect(third.command).toBe('git');
    expect(first.developerDirCalls + second.developerDirCalls + third.developerDirCalls).toBe(2);
  });

  it('链接不存在但命令行工具目录里有 git 时仍用原命令', () => {
    const dirs = developerDirCandidates({
      developerDirEnv: '',
      selectedLink: undefined,
      exists: () => false,
    });
    const result = run({
      realpath: MACOS_GIT_SHIM_PATH,
      developerDirs: () => dirs,
      developerGitExists: (dir) => dir === '/Library/Developer/CommandLineTools',
    });
    expect(result.command).toBe('git');
    expect(result.existsCalls).toEqual([
      '/Applications/Xcode.app/Contents/Developer',
      '/Library/Developer/CommandLineTools',
    ]);
  });

  it('链接不存在且 Xcode.app 里有 git 时仍用原命令', () => {
    const dirs = developerDirCandidates({
      developerDirEnv: undefined,
      selectedLink: undefined,
      exists: () => false,
    });
    const result = run({
      realpath: MACOS_GIT_SHIM_PATH,
      developerDirs: () => dirs,
      developerGitExists: (dir) => dir === '/Applications/Xcode.app/Contents/Developer',
    });
    expect(result.command).toBe('git');
    expect(result.existsCalls).toEqual(['/Applications/Xcode.app/Contents/Developer']);
  });

  it('DEVELOPER_DIR 指向已存在的 Xcode.app 时只查 Contents/Developer', () => {
    const seen: string[] = [];
    const dirs = developerDirCandidates({
      developerDirEnv: '/Applications/Xcode.app/',
      selectedLink: '/Library/Developer/CommandLineTools',
      exists: (path) => {
        seen.push(path);
        return path === '/Applications/Xcode.app';
      },
    });
    const result = run({
      realpath: MACOS_GIT_SHIM_PATH,
      developerDirs: () => dirs,
      developerGitExists: (dir) => dir === '/Applications/Xcode.app/Contents/Developer',
    });
    expect(seen).toEqual(['/Applications/Xcode.app']);
    expect(result.command).toBe('git');
    expect(result.existsCalls).toEqual(['/Applications/Xcode.app/Contents/Developer']);
  });

  it('DEVELOPER_DIR 覆盖链接和默认目录', () => {
    const dirs = developerDirCandidates({
      developerDirEnv: '/tmp/missing.app',
      selectedLink: '/Library/Developer/CommandLineTools',
      exists: () => false,
    });
    const result = run({
      realpath: MACOS_GIT_SHIM_PATH,
      developerDirs: () => dirs,
      developerGitExists: (dir) =>
        dir === '/Library/Developer/CommandLineTools' ||
        dir === '/Applications/Xcode.app/Contents/Developer',
    });
    expect(result.command).toBe(MACOS_GIT_MISSING_COMMAND);
    expect(result.existsCalls).toEqual(['/tmp/missing.app']);
  });

  it('只有空格的 DEVELOPER_DIR 不回落到默认目录', () => {
    const dirs = developerDirCandidates({
      developerDirEnv: '   ',
      selectedLink: undefined,
      exists: () => false,
    });
    const result = run({
      realpath: MACOS_GIT_SHIM_PATH,
      developerDirs: () => dirs,
      developerGitExists: () => true,
    });
    expect(result.command).toBe(MACOS_GIT_MISSING_COMMAND);
    expect(result.existsCalls).toEqual([]);
  });

  it('选择链接在且没有 git 时不回落到默认目录', () => {
    const dirs = developerDirCandidates({
      developerDirEnv: undefined,
      selectedLink: '/Custom/Selected',
      exists: () => false,
    });
    const result = run({
      realpath: MACOS_GIT_SHIM_PATH,
      developerDirs: () => dirs,
      developerGitExists: (dir) => dir === '/Library/Developer/CommandLineTools',
    });
    expect(result.command).toBe(MACOS_GIT_MISSING_COMMAND);
    expect(result.existsCalls).toEqual(['/Custom/Selected']);
  });

  it('链接、Xcode.app、命令行工具都没有 git 时返回哨兵', () => {
    const dirs = developerDirCandidates({
      developerDirEnv: undefined,
      selectedLink: undefined,
      exists: () => false,
    });
    const result = run({
      realpath: MACOS_GIT_SHIM_PATH,
      developerDirs: () => dirs,
      developerGitExists: () => false,
    });
    expect(result.command).toBe(MACOS_GIT_MISSING_COMMAND);
    expect(result.existsCalls).toEqual([
      '/Applications/Xcode.app/Contents/Developer',
      '/Library/Developer/CommandLineTools',
    ]);
  });
});

describe('gitPathSeedEntries', () => {
  afterEach(() => setGitExecutablePath(''));

  it('仍按解析出的命令取目录，不把缺失哨兵种进 PATH', () => {
    expect(gitPathSeedEntries()).toEqual([]);
    setGitExecutablePath('/opt/homebrew/bin/git');
    expect(gitPathSeedEntries()).toEqual(['/opt/homebrew/bin']);
  });
});
