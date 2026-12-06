import {
  type BashOperations,
  createPowerShellToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { describe, expect, it, vi } from 'vitest';
import { createSessionCommandTool, resolveSessionShellKind } from './sessionShell';

describe('resolveSessionShellKind', () => {
  it('远程会话即便在 win32 上也选 bash', () => {
    expect(resolveSessionShellKind({ platform: 'win32', remote: true })).toBe('bash');
  });

  it('本地 win32 选 powershell', () => {
    expect(resolveSessionShellKind({ platform: 'win32' })).toBe('powershell');
  });

  it('本地非 win32(如 darwin)选 bash', () => {
    expect(resolveSessionShellKind({ platform: 'darwin' })).toBe('bash');
  });

  it('本地 win32 偏好 bash 时选 bash', () => {
    expect(resolveSessionShellKind({ platform: 'win32', preference: 'bash' })).toBe('bash');
  });

  it('本地 win32 偏好 powershell 或 auto 时选 powershell', () => {
    expect(resolveSessionShellKind({ platform: 'win32', preference: 'auto' })).toBe('powershell');
    expect(resolveSessionShellKind({ platform: 'win32', preference: 'powershell' })).toBe(
      'powershell'
    );
  });

  it('远程忽略偏好,仍选 bash', () => {
    expect(
      resolveSessionShellKind({ platform: 'win32', remote: true, preference: 'powershell' })
    ).toBe('bash');
  });

  it('非 win32 强制 powershell 也不生效', () => {
    expect(resolveSessionShellKind({ platform: 'darwin', preference: 'powershell' })).toBe('bash');
  });

  it('远程且非 win32 也选 bash', () => {
    expect(resolveSessionShellKind({ platform: 'linux', remote: true })).toBe('bash');
  });
});

describe('createSessionCommandTool', () => {
  it('本地 win32 建出的工具名为 powershell', () => {
    const tool = createSessionCommandTool({ cwd: '/tmp', platform: 'win32' });
    expect(tool.name).toBe('powershell');
  });

  it('本地 win32 偏好 bash 时建出 bash', () => {
    const tool = createSessionCommandTool({
      cwd: '/tmp',
      platform: 'win32',
      preference: 'bash',
    });
    expect(tool.name).toBe('bash');
  });

  it('远程 win32 建出的工具名仍为 bash', () => {
    const tool = createSessionCommandTool({ cwd: '/tmp', platform: 'win32', remote: true });
    expect(tool.name).toBe('bash');
  });

  it('本地 darwin 建出的工具名为 bash', () => {
    const tool = createSessionCommandTool({ cwd: '/tmp', platform: 'darwin' });
    expect(tool.name).toBe('bash');
  });

  it('不传 platform 时按 process.platform 判断', () => {
    const tool = createSessionCommandTool({ cwd: '/tmp' });
    expect(tool.name).toBe(process.platform === 'win32' ? 'powershell' : 'bash');
  });

  describe('PowerShell 版本提示', () => {
    const resolved = (shell: string) => () => ({ shell, args: ['-NoProfile', '-Command'] });

    it('解析到 pwsh 时告诉模型是 PowerShell 7+', () => {
      const tool = createSessionCommandTool({
        cwd: '/tmp',
        platform: 'win32',
        resolvePowerShell: resolved('C:\\Program Files\\PowerShell\\7\\pwsh.exe'),
      });
      expect(tool.description).toContain('PowerShell 7+');
      expect(tool.description).not.toContain('5.1');
    });

    it('回落到 Windows PowerShell 时告诉模型是 5.1 及其不支持的写法与默认编码', () => {
      const tool = createSessionCommandTool({
        cwd: '/tmp',
        platform: 'win32',
        resolvePowerShell: resolved(
          'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
        ),
      });
      expect(tool.description).toContain('Windows PowerShell 5.1');
      expect(tool.description).toContain('&&');
      expect(tool.description).toContain('UTF-16');
    });

    it('按文件名识别 pwsh，不区分大小写', () => {
      const tool = createSessionCommandTool({
        cwd: '/tmp',
        platform: 'win32',
        resolvePowerShell: resolved('D:\\Tools\\PWSH.EXE'),
      });
      expect(tool.description).toContain('PowerShell 7+');
    });

    it('找不到 PowerShell 时保留原描述，不在建工具时抛错', () => {
      const tool = createSessionCommandTool({
        cwd: '/tmp',
        platform: 'win32',
        resolvePowerShell: () => {
          throw new Error('No PowerShell executable found');
        },
      });
      expect(tool.name).toBe('powershell');
      expect(tool.description).toBe(createPowerShellToolDefinition('/tmp').description);
    });

    it('bash 会话不探测 PowerShell', () => {
      const resolvePowerShell = vi.fn(resolved('pwsh.exe'));
      createSessionCommandTool({
        cwd: '/tmp',
        platform: 'win32',
        preference: 'bash',
        resolvePowerShell,
      });
      createSessionCommandTool({ cwd: '/tmp', platform: 'win32', remote: true, resolvePowerShell });
      createSessionCommandTool({ cwd: '/tmp', platform: 'darwin', resolvePowerShell });
      expect(resolvePowerShell).not.toHaveBeenCalled();
    });
  });

  it.skipIf(process.platform === 'win32')('本地命令跑在非交互硬化环境里', async () => {
    const tool = createSessionCommandTool({ cwd: process.cwd() });
    const result = await tool.execute(
      't1',
      { command: 'printf "%s|%s|%s" "$GIT_TERMINAL_PROMPT" "$PAGER" "$NO_COLOR"' },
      undefined,
      undefined,
      undefined as never
    );
    const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
    expect(text).toContain('0|cat|1');
  });

  it('远程（外部传入的 operations）不注入本地硬化 env', async () => {
    // 在 agent shell 里跑测试时 process.env 本身已带硬化键，先清掉才能区分「注入」与「继承」
    vi.stubEnv('GIT_TERMINAL_PROMPT', undefined);
    const seen: Array<NodeJS.ProcessEnv | undefined> = [];
    const operations: BashOperations = {
      exec: async (_command, _cwd, options) => {
        seen.push(options.env);
        return { exitCode: 0 };
      },
    };
    const tool = createSessionCommandTool({ cwd: '/srv/app', remote: true, operations });
    try {
      await tool.execute('t1', { command: 'true' }, undefined, undefined, undefined as never);
      expect(seen[0]?.GIT_TERMINAL_PROMPT).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe('Windows 本地 bash 的 shellPath 与 WSL 告警', () => {
    const wsl = { wsl: true, source: 'path' as const };
    const run = async (tool: ReturnType<typeof createSessionCommandTool>, command: string) => {
      const result = await tool.execute(
        't1',
        { command },
        undefined,
        undefined,
        undefined as never
      );
      return result.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
    };

    it('探测到的绝对路径作为 shellPath 交给 pi', async () => {
      const tool = createSessionCommandTool({
        cwd: '/tmp',
        platform: 'win32',
        preference: 'bash',
        // 不存在的路径：pi 会拒绝，以此证明 shellPath 真的传进去了
        resolveBashShell: () => ({
          shellPath: '/nonexistent/git-bash',
          wsl: false,
          source: 'where-git',
        }),
      });
      await expect(run(tool, 'true')).rejects.toThrow(
        /Custom shell path not found: \/nonexistent\/git-bash/
      );
    });

    it.skipIf(process.platform === 'win32')('shellPath 指定的那个 shell 真的被启动', async () => {
      // $0 是实际启动的 shell：默认解析到 /bin/bash，指定成 /bin/sh 才能看出区别
      const tool = createSessionCommandTool({
        cwd: process.cwd(),
        platform: 'win32',
        preference: 'bash',
        resolveBashShell: () => ({ shellPath: '/bin/sh', wsl: false, source: 'program-files' }),
      });
      expect(await run(tool, 'printf "%s" "$0"')).toBe('/bin/sh');
    });

    it('只找到 WSL bash 时首次输出标注，命令照常执行且之后不再重复', async () => {
      const tool = createSessionCommandTool({
        cwd: process.cwd(),
        platform: 'win32',
        preference: 'bash',
        resolveBashShell: () => wsl,
      });
      const first = await run(tool, 'printf hi');
      expect(first).toContain('No Git Bash was found');
      expect(first).toContain('/mnt/');
      expect(first).toContain('hi');
      const second = await run(tool, 'printf hi');
      expect(second).not.toContain('No Git Bash was found');
      expect(second).toContain('hi');
    });

    it('没有 WSL 迹象时不加告警', async () => {
      const tool = createSessionCommandTool({
        cwd: process.cwd(),
        platform: 'win32',
        preference: 'bash',
        resolveBashShell: () => ({ wsl: false, source: 'path' }),
      });
      expect(await run(tool, 'printf hi')).toBe('hi');
    });

    it('PowerShell 会话与远程会话不探测 Windows bash', () => {
      const resolveBashShell = vi.fn(() => wsl);
      createSessionCommandTool({ cwd: '/tmp', platform: 'win32', resolveBashShell });
      createSessionCommandTool({
        cwd: '/tmp',
        platform: 'win32',
        preference: 'bash',
        remote: true,
        resolveBashShell,
      });
      createSessionCommandTool({ cwd: '/tmp', platform: 'darwin', resolveBashShell });
      expect(resolveBashShell).not.toHaveBeenCalled();
    });
  });
});
