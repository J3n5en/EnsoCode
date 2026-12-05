import { type ChildProcess, spawn } from 'node:child_process';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { listProcesses, signalProcessTree } from './killTree';
import {
  forgetMcpServer as forget,
  MCP_SERVER_REGISTRY_DIR,
  type McpServerRecord,
  recordMcpServer,
  startTimes,
  sweepOrphanMcpServers,
} from './mcpRegistry';

export {
  MCP_SERVER_REGISTRY_DIR,
  type McpServerRecord,
  recordMcpServer,
  startTimes,
  sweepOrphanMcpServers,
};

/** 关 stdin 后等 server 自己退出，再给整棵树 SIGTERM、SIGKILL；要赶在 Main 停 worker 的 3 秒内收完 */
const EOF_GRACE_MS = 500;
const TERM_GRACE_MS = 1_000;

export interface StdioServerParams {
  command: string;
  args: string[];
  env: Record<string, string>;
}

const ignore = () => {};

let ownerStarted: string | undefined;

function settle(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
    void promise.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * stdio MCP transport：server 放进自己的进程组，断开时连同它派生的整棵树一起结束
 * （SDK 的 StdioClientTransport 与应用同组、只信号直接子进程，`npx` 外壳下面的真实 server 会留下来）。
 * 给了 registryDir 就登记 pid，worker 来不及收尾时由 Main 清扫。
 */
class ProcessTreeStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private child: ChildProcess | undefined;
  private readonly buffer = new ReadBuffer();
  private readonly known = new Set<number>();

  constructor(
    private readonly params: StdioServerParams,
    private readonly registryDir?: string
  ) {}

  start(): Promise<void> {
    if (this.child) throw new Error('stdio transport already started');
    return new Promise((resolve, reject) => {
      const child = spawn(this.params.command, this.params.args, {
        env: this.params.env,
        stdio: ['pipe', 'pipe', 'inherit'],
        detached: true,
      });
      this.child = child;
      child.on('error', (error) => {
        reject(error);
        this.onerror?.(error);
      });
      child.on('spawn', () => {
        this.register(child);
        resolve();
      });
      child.on('close', () => {
        if (this.child === child) this.child = undefined;
        if (this.registryDir && child.pid) forget(this.registryDir, child.pid);
        this.onclose?.();
      });
      child.stdin?.on('error', (error) => this.onerror?.(error));
      child.stdout?.on('error', (error) => this.onerror?.(error));
      child.stdout?.on('data', (chunk: Buffer) => {
        try {
          this.buffer.append(chunk);
        } catch (error) {
          this.onerror?.(error as Error);
          void this.close().catch(ignore);
          return;
        }
        this.drain();
      });
    });
  }

  private drain(): void {
    for (;;) {
      try {
        const message = this.buffer.readMessage();
        if (message === null) return;
        this.onmessage?.(message);
      } catch (error) {
        this.onerror?.(error as Error);
      }
    }
  }

  private register(child: ChildProcess): void {
    if (!this.registryDir || !child.pid) return;
    try {
      const starts = startTimes([child.pid, process.pid]);
      ownerStarted ??= starts.get(process.pid);
      const started = starts.get(child.pid);
      if (!started || !ownerStarted) return;
      recordMcpServer(this.registryDir, {
        pid: child.pid,
        started,
        owner: { pid: process.pid, started: ownerStarted },
        command: this.params.command,
      });
    } catch {
      // 登记只是强杀后的兜底，写不了不影响连接
    }
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve) => {
      const stdin = this.child?.stdin;
      if (!stdin) throw new Error('Not connected');
      if (stdin.write(serializeMessage(message))) resolve();
      else stdin.once('drain', resolve);
    });
  }

  async close(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.buffer.clear();
    const pid = child?.pid;
    if (!child || !pid) return;
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('exit', () => resolve());
    });
    let rootExited = false;
    void exited.then(() => {
      rootExited = true;
    });
    // 根进程已退出时只看进程表里还有没有它组里（或见过的组里）的成员
    const treeAlive = () =>
      !rootExited ||
      listProcesses().some((entry) => entry.pgid === pid || this.known.has(entry.pgid));
    try {
      child.stdin?.end();
    } catch {}
    await settle(exited, EOF_GRACE_MS);
    for (const [signal, grace] of [
      ['SIGTERM', TERM_GRACE_MS],
      ['SIGKILL', 0],
    ] as const) {
      if (!treeAlive()) break;
      signalProcessTree(pid, signal, this.known, {}, ignore);
      const deadline = Date.now() + grace;
      while (Date.now() < deadline && treeAlive()) {
        await new Promise((resolve) => setTimeout(resolve, 50).unref());
      }
    }
    if (this.registryDir) forget(this.registryDir, pid);
  }
}

export function createStdioTransport(params: StdioServerParams, registryDir?: string): Transport {
  // Windows 没有进程组；沿用 SDK（cross-spawn 解析 npx.cmd 等）
  if (process.platform === 'win32') return new StdioClientTransport(params);
  return new ProcessTreeStdioTransport(params, registryDir);
}
