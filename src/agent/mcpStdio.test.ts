import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { McpManager } from './mcp';
import {
  createStdioTransport,
  type McpServerRecord,
  recordMcpServer,
  startTimes,
  sweepOrphanMcpServers,
} from './mcpStdio';

const posix = process.platform !== 'win32';

/**
 * 假 stdio MCP server：像 HopperMCPServer / `npm exec` 外壳一样不理 stdin EOF，
 * SIGTERM 时自己退出但不管它派生的孙进程（孙进程就是 npx 下面真正的 server）
 */
const FAKE_SERVER = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(process.argv[2], JSON.stringify({ server: process.pid, grandchild: grandchild.pid }));
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize')
    reply(msg.id, { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } });
  else if (msg.method === 'tools/list') reply(msg.id, { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] });
});
`;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

const dirs: string[] = [];
const spawned: number[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'enso-mcp-tree-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const pid of spawned.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function startFakeServer(registryDir?: string) {
  const dir = tempDir();
  const script = path.join(dir, 'server.mjs');
  const pidFile = path.join(dir, 'pids.json');
  writeFileSync(script, FAKE_SERVER);
  const manager = new McpManager({ emit: () => {}, processRegistryDir: () => registryDir });
  const tools = await manager.toolsFor([
    { name: 'fake', transport: 'stdio', command: process.execPath, args: [script, pidFile] },
  ]);
  const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as { server: number; grandchild: number };
  spawned.push(pids.server, pids.grandchild);
  return { manager, tools, pids };
}

describe.runIf(posix)('stdio MCP server 进程树', () => {
  it('断开连接后 server 与它派生的孙进程都退出，不留孤儿', async () => {
    const { manager, tools, pids } = await startFakeServer();
    expect(tools.map((tool) => tool.name)).toHaveLength(1);
    expect(alive(pids.server) && alive(pids.grandchild)).toBe(true);

    await manager.closeAll();

    expect(await until(() => !alive(pids.server) && !alive(pids.grandchild), 3_000)).toBe(true);
  }, 10_000);

  it('连接期间登记 server 的 pid 与启动时间，断开后撤销登记', async () => {
    const registry = tempDir();
    const { manager, pids } = await startFakeServer(registry);
    const records = readdirSync(registry).map(
      (file) => JSON.parse(readFileSync(path.join(registry, file), 'utf8')) as Record<string, any>
    );
    expect(records).toHaveLength(1);
    const starts = startTimes();
    expect(records[0]).toMatchObject({
      pid: pids.server,
      started: starts.get(pids.server),
      owner: { pid: process.pid, started: starts.get(process.pid) },
    });

    await manager.closeAll();

    expect(readdirSync(registry)).toEqual([]);
  });
});

describe.runIf(posix)('sweepOrphanMcpServers', () => {
  /** 自立进程组的进程树，模拟上一代 worker 被强杀后留下的 server：组长 + 同组子进程 */
  async function orphanTree(): Promise<{ leader: number; member: number }> {
    const dir = tempDir();
    const pidFile = path.join(dir, 'member');
    const leader = spawn(
      process.execPath,
      [
        '-e',
        `const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
         require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
         setInterval(() => {}, 1000);`,
      ],
      { detached: true, stdio: 'ignore' }
    );
    leader.unref();
    spawned.push(leader.pid as number);
    expect(
      await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '', 3_000)
    ).toBe(true);
    const member = Number(readFileSync(pidFile, 'utf8'));
    spawned.push(member);
    return { leader: leader.pid as number, member };
  }

  const deadOwner = { pid: 999_999, started: 'Thu Jan  1 00:00:00 1970' };

  it('登记者已不在时结束登记的 server 整棵树并撤销登记', async () => {
    const registry = tempDir();
    const { leader, member } = await orphanTree();
    recordMcpServer(registry, {
      pid: leader,
      started: startTimes().get(leader) as string,
      owner: deadOwner,
      command: 'fake',
    });

    await sweepOrphanMcpServers(registry);

    expect(await until(() => !alive(leader) && !alive(member), 3_000)).toBe(true);
    expect(await until(() => readdirSync(registry).length === 0, 3_000)).toBe(true);
  });

  it('pid 已被别的进程复用（启动时间对不上）时不杀，只撤销登记', async () => {
    const registry = tempDir();
    const { leader, member } = await orphanTree();
    recordMcpServer(registry, {
      pid: leader,
      started: 'Thu Jan  1 00:00:00 1970',
      owner: deadOwner,
      command: 'fake',
    });

    await sweepOrphanMcpServers(registry);

    expect(readdirSync(registry)).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(alive(leader) && alive(member)).toBe(true);
  });

  it('登记者还活着（别的 worker 正在用）时不碰', async () => {
    const registry = tempDir();
    const { leader, member } = await orphanTree();
    const starts = startTimes();
    recordMcpServer(registry, {
      pid: leader,
      started: starts.get(leader) as string,
      owner: { pid: process.pid, started: starts.get(process.pid) as string },
      command: 'fake',
    });

    await sweepOrphanMcpServers(registry);

    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(alive(leader) && alive(member)).toBe(true);
    expect(readdirSync(registry)).toHaveLength(1);
  });

  it('刚报告退出的登记者即使还在进程表里也照样清扫（应用退出时 Electron 先报 exit）', async () => {
    const registry = tempDir();
    const { leader, member } = await orphanTree();
    const starts = startTimes();
    recordMcpServer(registry, {
      pid: leader,
      started: starts.get(leader) as string,
      owner: { pid: process.pid, started: starts.get(process.pid) as string },
      command: 'fake',
    });

    await sweepOrphanMcpServers(registry, process.pid);

    expect(await until(() => !alive(leader) && !alive(member), 3_000)).toBe(true);
  });
});

/** 假内层 transport：暴露可控 pid，记录 close/send 调用；测试靠依赖注入在 Linux 上模拟 win32 分支 */
class FakeInnerTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  pid: number | null = 9876;
  closeCalls = 0;
  started = false;

  start(): Promise<void> {
    this.started = true;
    return Promise.resolve();
  }

  send(): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.closeCalls += 1;
    this.onclose?.();
    return Promise.resolve();
  }
}

describe('WindowsStdioTransport (注入依赖模拟 win32)', () => {
  function harness() {
    const inner = new FakeInnerTransport();
    const order: string[] = [];
    const recorded: McpServerRecord[] = [];
    const forgotten: number[] = [];
    const killed: number[] = [];
    const deps = {
      platform: 'win32' as NodeJS.Platform,
      createInner: () => inner,
      startTimes: async (pids?: readonly number[]) => {
        const times = new Map<number, string>();
        for (const pid of pids ?? []) times.set(pid, `filetime-${pid}`);
        return times;
      },
      record: (_dir: string, record: McpServerRecord) => {
        recorded.push(record);
        order.push('record');
      },
      forget: (_dir: string, pid: number) => {
        forgotten.push(pid);
        order.push('forget');
      },
      killTree: (pid: number) => {
        killed.push(pid);
        order.push('killTree');
      },
    };
    return { inner, order, recorded, forgotten, killed, deps };
  }

  const params = { command: 'npx', args: ['fake'], env: {} };

  async function flushMicrotasks(rounds = 20): Promise<void> {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  }

  it('start 后异步登记 pid 与 owner 启动时间', async () => {
    const { recorded, deps } = harness();
    const transport = createStdioTransport(params, tempDir(), deps);

    await transport.start();
    await flushMicrotasks();

    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      pid: 9876,
      started: 'filetime-9876',
      owner: { pid: process.pid, started: `filetime-${process.pid}` },
      command: 'npx',
    });
  });

  it('close() 先 taskkill 整树，再销毁内层 transport', async () => {
    const { inner, order, killed, forgotten, deps } = harness();
    const transport = createStdioTransport(params, tempDir(), deps);
    await transport.start();
    const originalClose = inner.close.bind(inner);
    inner.close = () => {
      order.push('innerClose');
      return originalClose();
    };

    await transport.close();

    expect(killed).toEqual([9876]);
    expect(forgotten).toEqual([9876]);
    expect(inner.closeCalls).toBe(1);
    expect(order.indexOf('killTree')).toBeLessThan(order.indexOf('forget'));
    expect(order.indexOf('forget')).toBeLessThan(order.indexOf('innerClose'));
  });

  it('内层自行关闭时撤销登记并只回调一次外层 onclose', async () => {
    const { inner, forgotten, deps } = harness();
    const transport = createStdioTransport(params, tempDir(), deps);
    await transport.start();
    await flushMicrotasks();
    let closeCount = 0;
    transport.onclose = () => {
      closeCount += 1;
    };

    // 真 SDK 在 onclose 之前就把 _process 置空，pid 取到 null
    inner.pid = null;
    inner.onclose?.();
    inner.onclose?.();

    expect(forgotten).toEqual([9876]);
    expect(closeCount).toBe(1);
  });

  it('登记还没落地就断开：不给已经死掉的 pid 写登记', async () => {
    const inner = new FakeInnerTransport();
    const recorded: McpServerRecord[] = [];
    let release: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      release = resolve;
    });
    const transport = createStdioTransport(params, tempDir(), {
      platform: 'win32',
      createInner: () => inner,
      startTimes: async (pids?: readonly number[]) => {
        await started;
        const times = new Map<number, string>();
        for (const pid of pids ?? []) times.set(pid, `filetime-${pid}`);
        return times;
      },
      record: (_dir: string, record: McpServerRecord) => recorded.push(record),
      forget: () => {},
      killTree: () => {},
    });
    await transport.start();

    await transport.close();
    release?.();
    await flushMicrotasks();

    expect(recorded).toEqual([]);
  });

  it('登记失败不影响连接', async () => {
    const inner = new FakeInnerTransport();
    const transport = createStdioTransport(params, tempDir(), {
      platform: 'win32',
      createInner: () => inner,
      startTimes: async () => {
        throw new Error('powershell 不在');
      },
      record: () => {
        throw new Error('不该走到');
      },
      forget: () => {},
      killTree: () => {},
    });

    await transport.start();
    await flushMicrotasks();

    await transport.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    } as JSONRPCMessage);
  });
});
