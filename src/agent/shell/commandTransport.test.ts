import { SHELL_COMMAND_ENV_VAR } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import {
  type ShellCommandConfig,
  shellCommandArgs,
  shellCommandEnv,
  shellCommandTransport,
} from './commandTransport';

const command = "export A=1 && echo '$A' | cat";
const baseEnv = { PATH: '/usr/bin', PI_BASH_COMMAND: undefined } as NodeJS.ProcessEnv;

const GIT_BASH: ShellCommandConfig = {
  shell: 'C:\\Program Files\\Git\\bin\\bash.exe',
  args: ['-c'],
};

describe('shellCommandTransport', () => {
  it('pi 的三种传输都认，缺省是 argv', () => {
    expect(shellCommandTransport({ shell: 'bash', args: [] })).toBe('argv');
    expect(shellCommandTransport({ ...GIT_BASH, commandTransport: 'stdin' })).toBe('stdin');
    // pi 1.8 起 Windows Git Bash 返回这个值
    expect(shellCommandTransport({ ...GIT_BASH, commandTransport: 'env' })).toBe('env');
  });

  it('env 传的是 pi 导出的 SHELL_COMMAND_ENV_VAR', () => {
    expect(SHELL_COMMAND_ENV_VAR).toBe('PI_BASH_COMMAND');
  });
});

describe('shellCommandArgs', () => {
  it('argv：命令拼在 args 末尾', () => {
    expect(shellCommandArgs(GIT_BASH, command)).toEqual(['-c', command]);
  });

  it('stdin：只留下 args，命令由调用方写进 stdin', () => {
    expect(shellCommandArgs({ ...GIT_BASH, commandTransport: 'stdin' }, command)).toEqual(['-c']);
  });

  it('env：只留下 args（runner 已在里面），命令不进命令行', () => {
    const args = shellCommandArgs({ ...GIT_BASH, commandTransport: 'env' }, command);
    expect(args).toEqual(['-c']);
    expect(args.join(' ')).not.toContain('export A=1');
  });
});

describe('shellCommandEnv', () => {
  it('argv 与 stdin：环境原样返回，不掺 PI_BASH_COMMAND', () => {
    expect(shellCommandEnv(GIT_BASH, command, baseEnv)).toBe(baseEnv);
    expect(shellCommandEnv({ ...GIT_BASH, commandTransport: 'stdin' }, command, baseEnv)).toBe(
      baseEnv
    );
  });

  it('env：命令整段进环境变量，其它环境不变', () => {
    const env = shellCommandEnv({ ...GIT_BASH, commandTransport: 'env' }, command, baseEnv);
    expect(env[SHELL_COMMAND_ENV_VAR]).toBe(command);
    expect(env.PATH).toBe('/usr/bin');
    // 不改调用方传进来的对象，避免多个任务共享同一个 env
    expect(baseEnv[SHELL_COMMAND_ENV_VAR]).toBeUndefined();
  });
});
