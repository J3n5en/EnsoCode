import { type ChildProcess, spawn } from 'node:child_process';
import { killProcessTree } from '../killTree';
import { createJsonRpcConnection, type JsonRpcConnection } from './connection';
import { stopProcessGroup } from './processGroup';

export const MAX_STDERR_CHARS = 4_096;
const REDACTED_URL_RE = /https?:\/\/accounts\.google\.com\/\S+/gi;

export interface AgyProcess {
  rpc: JsonRpcConnection;
  stderr(): string;
  onExit(listener: () => void): () => void;
  kill(): Promise<void>;
}

export function sanitizeAgyStderr(raw: string): string {
  return raw.replace(REDACTED_URL_RE, '[auth-url]').trim();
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
  let terminated = child.exitCode !== null || child.signalCode !== null;
  let stderrTail = '';
  const exitListeners = new Set<() => void>();
  let rpc: JsonRpcConnection;
  const notifyExit = () => {
    if (terminated) return;
    terminated = true;
    rpc?.close();
    for (const listener of [...exitListeners]) {
      exitListeners.delete(listener);
      listener();
    }
  };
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
  child.stdin?.on('error', () => {
    // 子进程抢先退出时 stdin 写端可能触发 EPIPE，交由 exit/rpc.close 收口
  });
  rpc = createJsonRpcConnection(
    (line) => {
      try {
        child.stdin?.write(line);
      } catch {
        // 管道已断
      }
    },
    {
      onFault: () => {
        void stop();
      },
    }
  );
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => rpc.push(chunk));
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-MAX_STDERR_CHARS);
  });
  child.once('exit', notifyExit);
  child.once('error', notifyExit);
  return {
    rpc,
    stderr: () => sanitizeAgyStderr(stderrTail),
    onExit: (listener) => {
      if (terminated) {
        listener();
        return () => {};
      }
      exitListeners.add(listener);
      return () => {
        exitListeners.delete(listener);
      };
    },
    kill: stop,
  };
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
