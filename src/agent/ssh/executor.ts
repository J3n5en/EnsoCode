/**
 * worker 内的 SSH 执行器:系统 ssh 子进程。非 Windows 启用 ControlMaster 连接复用;
 * ControlPath 按 host 哈希(%C)落在 controlDir,同 host 多会话共享一条真连接,
 * worker 退出后 ControlPersist 到期自动断。Windows OpenSSH 不支持 Unix socket,禁用复用。
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildRemoteCommand, buildSshExecArgs } from '@shared/ssh';
import type { AgentRemoteConfig } from '@shared/types/agent';

export interface SshExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface SshExecRawResult {
  stdout: Buffer;
  stderr: string;
  code: number;
}

export interface SshExecOptions {
  /** 写入远端命令 stdin 后关闭(write 工具传文件内容用) */
  stdin?: string | Buffer;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 远端工作目录 */
  cwd?: string;
}

export interface SshStreamOptions {
  onData: (chunk: Buffer) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  cwd?: string;
}

/**
 * 单次非流式 ssh 命令在内存里保留的输出上限（stdout + stderr 合计，字节）。
 *
 * 累积发生在 data 监听里，没有上限时一路涨到 V8 单串上限（约 512M 字符）才抛
 * RangeError: Invalid string length —— 那是回调里的同步异常，外面 await 的 .catch() 接不住，
 * 直接变成 uncaughtException，整个 agent worker 退出（不是某次 checkpoint 失败）。
 * 取值：git 类命令的正常输出在几 MiB 量级，64 MiB 留足余量，又低一个数量级于崩溃点。
 */
export const SSH_EXEC_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

function describeSshCommand(command: string[] | string): string {
  const text = Array.isArray(command) ? command.slice(0, 3).join(' ') : command;
  const line = text.split('\n', 1)[0] ?? '';
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/** 超限错误必须是普通的可捕获错误：绝不能在 data 回调里抛出去变成 uncaughtException */
function sshOutputTooLargeError(command: string[] | string, bytes: number): Error {
  const limitMiB = Math.round(SSH_EXEC_MAX_OUTPUT_BYTES / 1024 ** 2);
  return new Error(
    `ssh ${describeSshCommand(command)} produced more than ${limitMiB} MiB of output (${bytes} bytes read); ` +
      'refusing to buffer it in memory'
  );
}

export type SpawnLike = (
  command: string,
  args: readonly string[],
  options?: { env?: NodeJS.ProcessEnv }
) => ChildProcess;

export function writeSshAskpassHelper(dir: string, platform = process.platform): string {
  mkdirSync(dir, { recursive: true });
  if (platform === 'win32') {
    const file = path.join(dir, 'askpass.cjs');
    writeFileSync(
      file,
      "process.stdout.write(process.env.ENSO_SSH_ASKPASS_PASSWORD ?? '');\nprocess.exit(0);\n"
    );
    return file;
  }
  const file = path.join(dir, 'askpass.sh');
  writeFileSync(file, '#!/bin/sh\nprintf %s "$ENSO_SSH_ASKPASS_PASSWORD"\n', { mode: 0o700 });
  return file;
}

export function sshPasswordEnv(
  dir: string,
  password: string,
  platform = process.platform
): NodeJS.ProcessEnv {
  const helper = writeSshAskpassHelper(dir, platform);
  if (platform === 'win32') {
    return {
      ...process.env,
      SSH_ASKPASS: process.execPath,
      SSH_ASKPASS_REQUIRE: 'force',
      DISPLAY: process.env.DISPLAY || ':',
      ENSO_SSH_ASKPASS_PASSWORD: password,
      SSH_AUTH_SOCK: '',
      ELECTRON_RUN_AS_NODE: '1',
      NODE_OPTIONS: `--require ${JSON.stringify(helper)}`,
    };
  }
  return {
    ...process.env,
    SSH_ASKPASS: helper,
    SSH_ASKPASS_REQUIRE: 'force',
    DISPLAY: process.env.DISPLAY || ':',
    ENSO_SSH_ASKPASS_PASSWORD: password,
    SSH_AUTH_SOCK: '',
  };
}

export interface SshExecutor {
  readonly host: string;
  /** argv 数组 = 精确参数;字符串 = 远端 bash -lc 脚本 */
  exec(command: string[] | string, options?: SshExecOptions): Promise<SshExecResult>;
  execRaw(command: string[] | string, options?: SshExecOptions): Promise<SshExecRawResult>;
  /** 流式执行(bash 工具用)：stdout/stderr 合流回调；中止/超时时 exitCode=null,对齐 BashOperations */
  execStream(
    command: string[] | string,
    options: SshStreamOptions
  ): Promise<{ exitCode: number | null }>;
}

/**
 * Darwin AF_UNIX 路径上限 104 字节;%C 展开约 40 字节。
 * userData/agent/ssh/%C 在 macOS 上会直接超限导致全部 ssh 失败,
 * 所以 socket 落 /tmp/ec-ssh/<controlDir 8 位哈希>/%C(同 agentDir 复用同一条 multiplex)。
 */
export function resolveSshControlPath(
  controlDir: string,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  // Windows OpenSSH 不支持 Unix socket ControlMaster,强制启用会 getsockname failed: Not a socket
  if (platform === 'win32') return undefined;
  const digest = createHash('sha1').update(controlDir).digest('hex').slice(0, 8);
  const dir = `/tmp/ec-ssh/${digest}`;
  mkdirSync(dir, { recursive: true });
  return `${dir}/%C`;
}

export function createSshExecutor(
  host: string,
  controlDir: string,
  spawnImpl: SpawnLike = spawn,
  remote: Pick<AgentRemoteConfig, 'auth' | 'port' | 'password' | 'keyPath'> = { auth: 'key' },
  platform: NodeJS.Platform = process.platform
): SshExecutor {
  const controlPath = resolveSshControlPath(controlDir, platform);
  const sshOptions = {
    ...(controlPath ? { controlPath } : {}),
    auth: remote.auth,
    ...(remote.port ? { port: remote.port } : {}),
    ...(remote.auth === 'key' && remote.keyPath ? { keyPath: remote.keyPath } : {}),
  };
  const env =
    remote.auth === 'password' && remote.password
      ? sshPasswordEnv(controlDir, remote.password, platform)
      : undefined;

  function run(command: string[] | string, options: SshExecOptions): Promise<SshExecRawResult> {
    return new Promise((resolve, reject) => {
      const remoteCommand = buildRemoteCommand(command, { cwd: options.cwd });
      const args = buildSshExecArgs(host, remoteCommand, sshOptions);
      const proc = spawnImpl('ssh', args, env ? { env } : undefined);
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let seenBytes = 0;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        proc.kill('SIGTERM');
        reject(error);
      };
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => fail(new Error('ssh command aborted'));

      if (options.timeoutMs !== undefined) {
        timer = setTimeout(
          () => fail(new Error(`ssh command timed out after ${options.timeoutMs}ms`)),
          options.timeoutMs
        );
      }
      if (options.signal) {
        if (options.signal.aborted) return onAbort();
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      const collect = (target: Buffer[]) => (chunk: Buffer) => {
        if (settled) return;
        seenBytes += chunk.length;
        if (seenBytes > SSH_EXEC_MAX_OUTPUT_BYTES) {
          fail(sshOutputTooLargeError(command, seenBytes));
          return;
        }
        target.push(chunk);
      };
      proc.stdout?.on('data', collect(stdout));
      proc.stderr?.on('data', collect(stderr));
      proc.on('error', (error) => fail(new Error(`failed to spawn ssh: ${error.message}`)));
      proc.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr).toString('utf8'),
          code: code ?? -1,
        });
      });

      // ssh 读完 stdin 前退出(建连失败/超时/中止被 kill)时,超出管道缓冲的写入会 EPIPE;
      // 无人监听的 stream error 会变成未捕获异常拖垮 worker/主进程。写错误吞掉,结果以 close 退出码为准。
      proc.stdin?.on('error', () => {});
      if (options.stdin !== undefined && proc.stdin) {
        proc.stdin.write(options.stdin);
        proc.stdin.end();
      } else {
        proc.stdin?.end();
      }
    });
  }

  function stream(
    command: string[] | string,
    options: SshStreamOptions
  ): Promise<{ exitCode: number | null }> {
    return new Promise((resolve, reject) => {
      const remoteCommand = buildRemoteCommand(command, { cwd: options.cwd });
      const proc = spawnImpl(
        'ssh',
        buildSshExecArgs(host, remoteCommand, sshOptions),
        env ? { env } : undefined
      );
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        resolve({ exitCode });
      };
      const onAbort = () => {
        proc.kill('SIGTERM');
        finish(null);
      };
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(onAbort, options.timeoutMs);
      }
      if (options.signal) {
        if (options.signal.aborted) return onAbort();
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      proc.stdout?.on('data', (chunk: Buffer) => options.onData(chunk));
      proc.stderr?.on('data', (chunk: Buffer) => options.onData(chunk));
      proc.on('error', (error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        reject(new Error(`failed to spawn ssh: ${error.message}`));
      });
      proc.on('close', (code) => finish(code));
      proc.stdin?.end();
    });
  }

  return {
    host,
    async exec(command, options = {}) {
      const result = await run(command, options);
      return { ...result, stdout: result.stdout.toString('utf8') };
    },
    execRaw: (command, options = {}) => run(command, options),
    execStream: stream,
  };
}
