import { SHELL_COMMAND_ENV_VAR } from '@earendil-works/pi-coding-agent';

/**
 * 命令怎么进 shell：拼在 args 末尾（argv，默认）、写进 stdin，或放进 SHELL_COMMAND_ENV_VAR 指向的环境变量。
 * pi 1.8 起 getShellConfig() 在 Windows Git Bash 上返回 "env"：Cygwin 解析命令行时超过约 8 KB 会被截断，
 * 所以命令改走环境变量（runner 见 pi 的 WINDOWS_ENV_COMMAND_RUNNER，args 里已经带上）。
 * EnsoCode 自己起 shell 的两处（后台任务、前台文件直写）都从这里取 args/env，不在业务层各自特判。
 */
export type ShellCommandTransport = 'argv' | 'stdin' | 'env';

export interface ShellCommandConfig {
  shell: string;
  args: readonly string[];
  commandTransport?: ShellCommandTransport;
}

export function shellCommandTransport(config: ShellCommandConfig): ShellCommandTransport {
  return config.commandTransport ?? 'argv';
}

/** 交给 shell 的参数：只有 argv 传输才把命令拼在末尾 */
export function shellCommandArgs(config: ShellCommandConfig, command: string): string[] {
  return shellCommandTransport(config) === 'argv' ? [...config.args, command] : [...config.args];
}

/** 子进程环境：env 传输把命令放进 SHELL_COMMAND_ENV_VAR，其余传输原样返回传入的 env */
export function shellCommandEnv(
  config: ShellCommandConfig,
  command: string,
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  if (shellCommandTransport(config) !== 'env') return env;
  return { ...env, [SHELL_COMMAND_ENV_VAR]: command };
}
