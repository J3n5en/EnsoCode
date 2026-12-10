import { afterEach, describe, expect, it } from 'vitest';
import {
  type GitExecutableProbe,
  gitCommand,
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
