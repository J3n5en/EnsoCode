import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { listProcesses, signalProcessTree } from './killTree';

/** 登记目录名（在 agent 数据目录下）：worker 写，Main 在 worker 退出与启动时清扫 */
export const MCP_SERVER_REGISTRY_DIR = 'mcp-servers';

const TERM_GRACE_MS = 1_000;

/** pid 加启动时间才认定是同一个进程：pid 被复用、用户自己起的同名 server 都对不上 */
export interface McpServerRecord {
  pid: number;
  started: string;
  /** 拉起它的 worker；还活着就不清扫 */
  owner: { pid: number; started: string };
  command: string;
}

/** 进程启动时间（ps lstart，C locale 下格式固定）；不给 pids 时列全机。ps 不可用为空 */
export function startTimes(pids?: readonly number[]): Map<number, string> {
  const args = pids ? ['-o', 'pid=,lstart=', '-p', pids.join(',')] : ['-axo', 'pid=,lstart='];
  let out: string;
  try {
    out = execFileSync('ps', args, {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
  } catch (error) {
    // ps -p 里有已退出的 pid 时退出码非 0，活着的那些照样在 stdout 里
    out = String((error as { stdout?: unknown }).stdout ?? '');
  }
  const times = new Map<number, string>();
  for (const line of out.split('\n')) {
    const match = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (match) times.set(Number(match[1]), match[2]);
  }
  return times;
}

export function recordMcpServer(dir: string, record: McpServerRecord): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${record.pid}.json`), JSON.stringify(record));
}

export function forgetMcpServer(dir: string, pid: number): void {
  rmSync(path.join(dir, `${pid}.json`), { force: true });
}

function parseRecord(raw: unknown): McpServerRecord | null {
  const value = raw as Partial<McpServerRecord> | null;
  const owner = value?.owner as Partial<McpServerRecord['owner']> | undefined;
  return Number.isInteger(value?.pid) &&
    typeof value?.started === 'string' &&
    Number.isInteger(owner?.pid) &&
    typeof owner?.started === 'string'
    ? (value as McpServerRecord)
    : null;
}

function readRecords(dir: string): McpServerRecord[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((file) => file.endsWith('.json'));
  } catch {
    return [];
  }
  return files.flatMap((file) => {
    const full = path.join(dir, file);
    try {
      const record = parseRecord(JSON.parse(readFileSync(full, 'utf8')));
      if (record) return [record];
    } catch {}
    rmSync(full, { force: true });
    return [];
  });
}

const ignore = () => {};

/** 组长还在，或组里还有成员（组号在用时 pid 不会被复用） */
function groupAlive(record: McpServerRecord, starts: Map<number, string>): boolean {
  return (
    starts.get(record.pid) === record.started ||
    listProcesses().some((entry) => entry.pgid === record.pid)
  );
}

/**
 * 清扫登记者（worker）已经不在的 stdio MCP server：worker 被强杀、随应用被直接结束时没机会收尾，
 * 不理 stdin EOF 的 server（HopperMCPServer、`npm exec` 外壳）会一直活着。只认 pid 与启动时间都对得上的，
 * 整棵树先 SIGTERM，宽限后还在的 SIGKILL；没来得及 SIGKILL 的登记留到下次清扫。
 * exitedOwner：刚报告退出的 worker。应用退出时 Electron 报 exit 那一刻它可能还在进程表里，不能按表判断。
 */
export function sweepOrphanMcpServers(dir: string, exitedOwner?: number): void {
  if (process.platform === 'win32') return;
  const records = readRecords(dir);
  if (records.length === 0) return;
  const starts = startTimes();
  const orphans = records.filter((record) => {
    const ownerAlive =
      record.owner.pid !== exitedOwner && starts.get(record.owner.pid) === record.owner.started;
    if (ownerAlive) return false;
    if (starts.get(record.pid) === record.started) return true;
    forgetMcpServer(dir, record.pid);
    return false;
  });
  if (orphans.length === 0) return;
  const known = new Map(orphans.map((record) => [record.pid, new Set<number>()]));
  for (const record of orphans) {
    signalProcessTree(record.pid, 'SIGTERM', known.get(record.pid), {}, ignore);
  }
  setTimeout(() => {
    const now = startTimes();
    for (const record of orphans) {
      if (groupAlive(record, now)) {
        signalProcessTree(record.pid, 'SIGKILL', known.get(record.pid), {}, ignore);
      }
      forgetMcpServer(dir, record.pid);
    }
  }, TERM_GRACE_MS).unref();
}
