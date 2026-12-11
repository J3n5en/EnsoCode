import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { McpManager } from './mcp';

/**
 * 假 stdio MCP server：能列工具、能回工具调用，并把自身 pid 写进 argv[2]。
 * 用于验证「空闲回收真的让子进程退出」，而不只是调用了 client.close()。
 */
const SERVER = `
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';
writeFileSync(process.argv[2], String(process.pid));
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize')
    reply(msg.id, { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } });
  else if (msg.method === 'tools/list') reply(msg.id, { tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }] });
  else if (msg.method === 'tools/call') reply(msg.id, { content: [{ type: 'text', text: 'pong:' + process.pid }] });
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
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('会话在跑轮次时不回收，空闲超 TTL 后子进程退出，再调用自动重连', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'enso-mcp-idle-'));
  dirs.push(dir);
  const script = path.join(dir, 'server.mjs');
  const pidFile = path.join(dir, 'pid');
  writeFileSync(script, SERVER);

  let now = 1_000_000;
  let inTurn = true;
  const manager = new McpManager({
    emit: () => {},
    hasActiveSessionReferences: () => inTurn,
    idleStdioTtlMs: 60_000,
    idleSweepIntervalMs: 0,
    now: () => now,
  });
  const tools = await manager.toolsFor([
    { name: 'fake', transport: 'stdio', command: process.execPath, args: [script, pidFile] },
  ]);
  expect(tools.map((tool) => tool.name)).toHaveLength(1);
  const firstPid = Number(readFileSync(pidFile, 'utf8'));
  expect(alive(firstPid)).toBe(true);

  // 会话正在跑轮次：远超 TTL 也不回收
  now += 10 * 60_000;
  inTurn = true;
  expect(await manager.sweepIdleStdio()).toBe(0);
  expect(alive(firstPid)).toBe(true);

  // 轮次结束但会话还开着：空闲超 TTL 就回收，真实子进程随之退出
  inTurn = false;
  now += 10 * 60_000;
  expect(await manager.sweepIdleStdio()).toBe(1);
  expect(await until(() => !alive(firstPid), 5_000)).toBe(true);

  // 会话手里那个已下发的工具闭包照样能用：命中 Not connected 后重连一次
  writeFileSync(pidFile, '');
  const result = await tools[0].execute('c1', {}, undefined, undefined, {} as never);
  const text = JSON.stringify(result.content);
  expect(text).toContain('pong:');
  const secondPid = Number(readFileSync(pidFile, 'utf8'));
  expect(secondPid).not.toBe(firstPid);
  expect(text).toContain(`pong:${secondPid}`);

  await manager.closeAll();
  expect(await until(() => !alive(secondPid), 5_000)).toBe(true);
}, 30_000);
