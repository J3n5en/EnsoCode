import { type ChildProcess, spawn } from 'node:child_process';
import { killProcessTree } from '../killTree';
import { createJsonRpcConnection, type JsonRpcConnection } from './connection';
import { stopProcessGroup } from './processGroup';

export interface AgyProcess {
  rpc: JsonRpcConnection;
  kill(): Promise<void>;
}

export function startAgyProcess(options: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}): AgyProcess {
  // Windows 下 detached 是 DETACHED_PROCESS：agy 没有控制台，它拉起的每个 MCP / 终端子进程都会新开可见 conhost。
  // 不 detached + windowsHide 让 agy 拿到隐藏控制台，子进程继承；进程树由 taskkill /T 清理。
  const child = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: options.env,
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stopping = false;
  let rpc: JsonRpcConnection;
  const closeStdin = () => {
    try {
      child.stdin?.end();
    } catch {
      // 管道已关
    }
  };
  const stop = () => {
    if (stopping) return Promise.resolve();
    stopping = true;
    rpc?.close();
    // Windows 先 taskkill /T 再关 stdin：agy 收到 EOF 抢先退出的话，/T 就找不到它的 MCP 子进程树
    if (process.platform === 'win32') return stopWindowsTree(child).then(closeStdin);
    closeStdin();
    return stopProcessGroup(child.pid).then(() => undefined);
  };
  rpc = createJsonRpcConnection(
    (line) => {
      child.stdin?.write(line);
    },
    {
      onFault: () => {
        void stop();
      },
    }
  );
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => rpc.push(chunk));
  child.once('exit', () => rpc.close());
  child.once('error', () => rpc.close());
  return { rpc, kill: stop };
}

function stopWindowsTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  // TerminateProcess 是异步的：等进程真正退出（最多 2s），调用方随后才能删它的 cwd
  const exited = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  killProcessTree(child, 'SIGTERM');
  return exited;
}
