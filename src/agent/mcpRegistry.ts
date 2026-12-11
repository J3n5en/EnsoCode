import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { killProcessTree, listProcesses, signalProcessTree } from './killTree';

const execFileAsync = promisify(execFile);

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

/** 解析「pid 启动时间」行：POSIX 的 ps lstart 与 Windows 的 filetime ticks 共用同一个格式约定 */
export function parseStartTimes(stdout: string): Map<number, string> {
  const times = new Map<number, string>();
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (match) times.set(Number(match[1]), match[2]);
  }
  return times;
}

/** 进程启动时间（ps lstart，C locale 下格式固定）；不给 pids 时列全机。ps 不可用为空。
 *  Windows 上没有 ps，恒返回空表；清扫请用 startTimesAsync */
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
  return parseStartTimes(out);
}

/** Windows 的进程身份来源：CIM 的 CreationDate 转 UTC filetime ticks。
 *  与 POSIX 的 lstart 字符串同样只用来做「相等即同一进程」，格式本身不参与比较 */
export function windowsStartTimesScript(pids?: readonly number[]): string {
  const filter = pids?.length
    ? ` -Filter "${pids.map((pid) => `ProcessId=${Math.trunc(pid)}`).join(' or ')}"`
    : '';
  return (
    `Get-CimInstance Win32_Process${filter} | ForEach-Object {` +
    ' if ($null -ne $_.CreationDate) { Write-Output "$($_.ProcessId) $($_.CreationDate.ToFileTimeUtc())" } }'
  );
}

/** POSIX 直接用 ps；Windows 走 PowerShell/CIM。任何一步失败都返回空表：清扫是尽力而为，不能反过来影响启动 */
export async function startTimesAsync(pids?: readonly number[]): Promise<Map<number, string>> {
  if (process.platform !== 'win32') return startTimes(pids);
  const exe = path.win32.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  try {
    const { stdout } = await execFileAsync(
      exe,
      ['-NoProfile', '-NonInteractive', '-Command', windowsStartTimesScript(pids)],
      { encoding: 'utf8', timeout: 5000, windowsHide: true }
    );
    return parseStartTimes(stdout);
  } catch {
    return new Map();
  }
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

/** 组长还在，或组里还有成员（组号在用时 pid 不会被复用）；Windows 没有进程组，只看身份相等 */
function groupAlive(
  record: McpServerRecord,
  starts: Map<number, string>,
  platform: NodeJS.Platform
): boolean {
  if (platform === 'win32') return starts.get(record.pid) === record.started;
  return (
    starts.get(record.pid) === record.started ||
    listProcesses().some((entry) => entry.pgid === record.pid)
  );
}

export interface SweepDeps {
  platform?: NodeJS.Platform;
  startTimes?: (pids?: readonly number[]) => Promise<Map<number, string>>;
  /** Windows 的整树强杀（taskkill /T /F），一次就够：没有 SIGTERM 语义 */
  killTree?: (pid: number) => void;
  /** POSIX 的整树信号；known 跨两轮记下见过的组 */
  signalTree?: (pid: number, signal: NodeJS.Signals, known: Set<number>) => void;
  /** 首轮杀完后等多久复查；测试给 0 让整轮可以确定性 await */
  graceMs?: number;
}

/**
 * 清扫登记者（worker）已经不在的 stdio MCP server：worker 被强杀、随应用被直接结束时没机会收尾，
 * 不理 stdin EOF 的 server（HopperMCPServer、`npm exec` 外壳）会一直活着。只认 pid 与启动时间都对得上的，
 * POSIX 整棵树先 SIGTERM，宽限后还在的 SIGKILL；Windows 直接 taskkill /T /F。
 * exitedOwner：刚报告退出的 worker。应用退出时 Electron 报 exit 那一刻它可能还在进程表里，不能按表判断。
 */
export async function sweepOrphanMcpServers(
  dir: string,
  exitedOwner?: number,
  deps: SweepDeps = {}
): Promise<void> {
  const platform = deps.platform ?? process.platform;
  const lookup = deps.startTimes ?? startTimesAsync;
  const graceMs = deps.graceMs ?? TERM_GRACE_MS;
  const records = readRecords(dir);
  if (records.length === 0) return;
  const starts = await lookup();
  // 全机进程表至少有自己：空表只能是 ps / PowerShell 查询失败。按空表判断会把活着的登记当孤儿全撤掉
  if (starts.size === 0) return;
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
  const killTree =
    deps.killTree ??
    ((pid: number) => {
      killProcessTree({ pid, kill: () => false }, 'SIGKILL', { platform });
    });
  const signalTree =
    deps.signalTree ??
    ((pid: number, signal: NodeJS.Signals, seen: Set<number>) => {
      signalProcessTree(pid, signal, seen, {}, ignore);
    });
  for (const record of orphans) {
    if (platform === 'win32') killTree(record.pid);
    else signalTree(record.pid, 'SIGTERM', known.get(record.pid) as Set<number>);
  }
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, graceMs);
    timer.unref();
  });
  const now = await lookup();
  for (const record of orphans) {
    if (groupAlive(record, now, platform)) {
      if (platform === 'win32') killTree(record.pid);
      else signalTree(record.pid, 'SIGKILL', known.get(record.pid) as Set<number>);
    }
    forgetMcpServer(dir, record.pid);
  }
}
