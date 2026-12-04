/**
 * 删 worktree 之前结束 cwd 还在目录里的进程，启动时再清扫 ppid 为 1 的孤儿。
 * 谁该被结束由纯函数决定。采集或发信号失败就什么都不杀。
 */
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';

const KILL_LIMIT = 64;
const TERM_WAIT_MS = 1_500;
const BUDGET_MS = 8_000;
const LIST_TIMEOUT_MS = 5_000;
const COMMAND_MAX = 120;
/** 与 src/agent/shell/detachedRun.ts 的 run-<uuid>.json 同一格式 */
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface ProcRow {
  pid: number;
  ppid: number;
  pgid: number;
  cwd: string;
  command: string;
}

export interface StopQuery {
  rows: readonly ProcRow[];
  dir: string;
  selfPid: number;
  ancestors: ReadonlySet<number>;
  descendants: ReadonlySet<number>;
  limit?: number;
}

export interface ReapQuery {
  rows: readonly ProcRow[];
  roots: readonly string[];
  selfPid: number;
  ancestors: ReadonlySet<number>;
  protectedPgids: ReadonlySet<number>;
  execPath: string;
  limit?: number;
}

export interface ProcCtl {
  termWaitMs?: number;
  budgetMs?: number;
  limit?: number;
  taskLogDir?: string;
  log?: (line: string) => void;
}

export interface KillPick {
  victims: ProcRow[];
  overflow: number;
}

type Log = (line: string) => void;
type ExecHit = { code: number; stdout: string } | 'missing' | null;

export function cwdIsUnder(cwd: string, dir: string): boolean {
  if (!cwd || !dir) return false;
  const root = dir.length > 1 && dir.endsWith(path.sep) ? dir.slice(0, -1) : dir;
  if (root === path.parse(root).root) return false;
  return cwd === root || cwd.startsWith(`${root}${path.sep}`);
}

/** argv0 相同才算同一个可执行文件，避免 /path/Enso 误伤 /path/EnsoHelper */
export function commandIsExecPath(command: string, execPath: string): boolean {
  if (!command || !execPath) return false;
  return command === execPath || command.startsWith(`${execPath} `);
}

export function briefCommand(command: string, max = COMMAND_MAX): string {
  if (command.length <= max) return command;
  if (max <= 3) return command.slice(0, max);
  return `${command.slice(0, max - 3)}...`;
}

export function sameIdentity(
  before: { ppid: number; command: string },
  after: { ppid: number; command: string } | null
): boolean {
  return after !== null && after.ppid === before.ppid && after.command === before.command;
}

export function ancestorSet(rows: readonly ProcRow[], selfPid: number): Set<number> {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const set = new Set<number>();
  let pid = byPid.get(selfPid)?.ppid ?? 0;
  for (let guard = 0; guard < 64 && pid > 0 && !set.has(pid); guard += 1) {
    set.add(pid);
    pid = byPid.get(pid)?.ppid ?? 0;
  }
  return set;
}

export function descendantSet(rows: readonly ProcRow[], selfPid: number): Set<number> {
  const children = new Map<number, number[]>();
  for (const row of rows) {
    const list = children.get(row.ppid);
    if (list) list.push(row.pid);
    else children.set(row.ppid, [row.pid]);
  }
  const set = new Set<number>();
  const queue = [...(children.get(selfPid) ?? [])];
  let pid = queue.pop();
  while (pid !== undefined) {
    if (pid !== selfPid && pid > 1 && !set.has(pid)) {
      set.add(pid);
      for (const child of children.get(pid) ?? []) queue.push(child);
    }
    pid = queue.pop();
  }
  return set;
}

export function protectedPgids(rows: readonly ProcRow[], pids: readonly number[]): Set<number> {
  const wanted = new Set(pids);
  const groups = new Set<number>();
  for (const row of rows) {
    if (wanted.has(row.pid) && row.pgid > 1) groups.add(row.pgid);
  }
  return groups;
}

function withinLimit(rows: readonly ProcRow[], limit: number): KillPick {
  const ordered = [...rows].sort((left, right) => left.pid - right.pid);
  const cap = limit > 0 ? limit : KILL_LIMIT;
  if (ordered.length <= cap) return { victims: ordered, overflow: 0 };
  return { victims: ordered.slice(0, cap), overflow: ordered.length - cap };
}

export function selectStopVictims(query: StopQuery): KillPick {
  const chosen: ProcRow[] = [];
  for (const row of query.rows) {
    if (row.pid <= 1 || row.pid === query.selfPid) continue;
    if (query.ancestors.has(row.pid) || query.descendants.has(row.pid)) continue;
    if (!cwdIsUnder(row.cwd, query.dir)) continue;
    chosen.push(row);
  }
  return withinLimit(chosen, query.limit ?? KILL_LIMIT);
}

/**
 * 只认 ppid 为 1 的孤儿。Linux 上 systemd --user 会自己收割子进程，
 * 那些孤儿的 ppid 不是 1，这一轮认不出，也不扩大到别的 ppid。
 */
export function selectReapVictims(query: ReapQuery): KillPick {
  const chosen: ProcRow[] = [];
  for (const row of query.rows) {
    if (row.pid <= 1 || row.ppid !== 1 || row.pid === query.selfPid) continue;
    if (query.ancestors.has(row.pid) || query.protectedPgids.has(row.pgid)) continue;
    if (commandIsExecPath(row.command, query.execPath)) continue;
    if (!query.roots.some((root) => cwdIsUnder(row.cwd, root))) continue;
    chosen.push(row);
  }
  return withinLimit(chosen, query.limit ?? KILL_LIMIT);
}

export function parsePs(text: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*(.*)$/.exec(line);
    if (!match?.[1] || !match[2] || !match[3]) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const pgid = Number(match[3]);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || !Number.isInteger(pgid)) {
      continue;
    }
    rows.push({ pid, ppid, pgid, cwd: '', command: match[4] ?? '' });
  }
  return rows;
}

export function parseIdentity(text: string): { pid: number; ppid: number; command: string } | null {
  const line = text.split('\n').find((item) => item.trim());
  if (!line) return null;
  const match = /^\s*(\d+)\s+(\d+)\s*(.*)$/.exec(line);
  if (!match?.[1] || !match[2]) return null;
  const pid = Number(match[1]);
  const ppid = Number(match[2]);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid)) return null;
  return { pid, ppid, command: match[3] ?? '' };
}

export function parseLsofCwd(text: string): Map<number, string> {
  const map = new Map<number, string>();
  let pid = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) {
      const next = Number(line.slice(1));
      pid = Number.isInteger(next) && next > 0 ? next : 0;
      continue;
    }
    if (!line.startsWith('n') || pid <= 0 || map.has(pid)) continue;
    const cwd = line.slice(1);
    if (cwd) map.set(pid, cwd);
  }
  return map;
}

export function readRegisteredRunPids(dir: string): number[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const pids: number[] = [];
  for (const name of names) {
    const runId = /^run-(.+)\.json$/.exec(name)?.[1];
    if (!runId || !RUN_ID.test(runId)) continue;
    try {
      const meta = JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as { pid?: unknown };
      if (typeof meta.pid === 'number' && Number.isInteger(meta.pid) && meta.pid > 1) {
        pids.push(meta.pid);
      }
    } catch {
      // 坏文件留给 sweepOrphanRuns，这里跳过
    }
  }
  return pids;
}

function defaultLog(line: string): void {
  console.warn(line);
}

function execText(file: string, args: readonly string[], timeoutMs: number): Promise<ExecHit> {
  if (timeoutMs <= 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        const text = typeof stdout === 'string' ? stdout : '';
        if (!error) {
          resolve({ code: 0, stdout: text });
          return;
        }
        const failed = error as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: NodeJS.Signals;
        };
        if (failed.code === 'ENOENT') {
          resolve('missing');
          return;
        }
        if (failed.killed || failed.signal) {
          resolve(null);
          return;
        }
        if (typeof failed.code === 'number') {
          resolve({ code: failed.code, stdout: text });
          return;
        }
        resolve(null);
      }
    );
  });
}

function resolvedDir(dir: string): string | null {
  try {
    return realpathSync(dir);
  } catch {
    return null;
  }
}

function psBin(): string {
  return process.platform === 'darwin' ? '/bin/ps' : 'ps';
}

async function readCwds(
  rows: readonly ProcRow[],
  timeoutMs: number
): Promise<Map<number, string> | null> {
  if (process.platform === 'linux') {
    const map = new Map<number, string>();
    for (const row of rows) {
      try {
        map.set(row.pid, readlinkSync(`/proc/${row.pid}/cwd`));
      } catch {
        // 进程已退出，或没有权限读 /proc
      }
    }
    return map;
  }
  if (process.platform !== 'darwin') return null;
  const first = await execText('/usr/sbin/lsof', ['-a', '-d', 'cwd', '-Fpn'], timeoutMs);
  const listed =
    first === 'missing' ? await execText('lsof', ['-a', '-d', 'cwd', '-Fpn'], timeoutMs) : first;
  if (!listed || listed === 'missing') return null;
  if (listed.stdout.trim() === '') return new Map();
  return parseLsofCwd(listed.stdout);
}

async function listRows(timeoutMs: number): Promise<ProcRow[] | null> {
  const listed = await execText(psBin(), ['-axww', '-o', 'pid=,ppid=,pgid=,command='], timeoutMs);
  if (!listed || listed === 'missing' || listed.code !== 0) return null;
  const parsed = parsePs(listed.stdout);
  const cwds = await readCwds(parsed, timeoutMs);
  if (!cwds) return null;
  const cache = new Map<string, string>();
  return parsed.map((row) => {
    const raw = cwds.get(row.pid);
    if (!raw) return row;
    let cwd = cache.get(raw);
    if (cwd === undefined) {
      cwd = resolvedDir(raw) ?? '';
      cache.set(raw, cwd);
    }
    return cwd ? { ...row, cwd } : row;
  });
}

async function readIdentity(pid: number): Promise<{ ppid: number; command: string } | null> {
  const listed = await execText(
    psBin(),
    ['-ww', '-o', 'pid=,ppid=,command=', '-p', String(pid)],
    2_000
  );
  if (!listed || listed === 'missing') return null;
  const parsed = parseIdentity(listed.stdout);
  if (!parsed || parsed.pid !== pid) return null;
  return { ppid: parsed.ppid, command: parsed.command };
}

function send(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // 进程已经没了
  }
}

function stillAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function signalVictims(
  victims: readonly ProcRow[],
  deadline: number,
  termWaitMs: number,
  log: Log
): Promise<void> {
  const confirmed: ProcRow[] = [];
  for (const row of victims) {
    if (Date.now() > deadline) {
      log('[worktree-procs] 超时，剩下的进程不发 SIGTERM');
      return;
    }
    if (row.pid <= 1 || row.pid === process.pid) continue;
    const now = await readIdentity(row.pid);
    if (!sameIdentity(row, now)) continue;
    log(
      `[worktree-procs] SIGTERM pid=${row.pid} cwd=${row.cwd} command=${briefCommand(row.command)}`
    );
    send(row.pid, 'SIGTERM');
    confirmed.push(row);
  }
  if (confirmed.length === 0) return;
  await sleep(Math.min(termWaitMs, Math.max(0, deadline - Date.now())));
  for (const row of confirmed) {
    if (Date.now() > deadline) {
      log('[worktree-procs] 超时，剩下的进程不发 SIGKILL');
      return;
    }
    if (!stillAlive(row.pid)) continue;
    const now = await readIdentity(row.pid);
    if (!sameIdentity(row, now)) continue;
    log(
      `[worktree-procs] SIGKILL pid=${row.pid} cwd=${row.cwd} command=${briefCommand(row.command)}`
    );
    send(row.pid, 'SIGKILL');
  }
}

function logOverflow(log: Log, overflow: number, where: string): void {
  if (overflow > 0) log(`[worktree-procs] 超过上限，跳过 ${overflow} 个进程：${where}`);
}

export async function stopProcessesUnder(dir: string, opts: ProcCtl = {}): Promise<void> {
  const log = opts.log ?? defaultLog;
  const deadline = Date.now() + (opts.budgetMs ?? BUDGET_MS);
  if (process.platform === 'win32') {
    log('[worktree-procs] 跳过：Windows 读不到进程 cwd，不结束任何进程');
    return;
  }
  const resolved = resolvedDir(dir);
  if (!resolved) return;
  const rows = await listRows(Math.min(LIST_TIMEOUT_MS, Math.max(0, deadline - Date.now())));
  if (!rows) {
    log('[worktree-procs] 跳过：进程表或 cwd 没拿到，不结束任何进程');
    return;
  }
  if (Date.now() > deadline) {
    log('[worktree-procs] 超时，剩下的进程不结束');
    return;
  }
  const selfPid = process.pid;
  const picked = selectStopVictims({
    rows,
    dir: resolved,
    selfPid,
    ancestors: ancestorSet(rows, selfPid),
    descendants: descendantSet(rows, selfPid),
    limit: opts.limit,
  });
  logOverflow(log, picked.overflow, resolved);
  await signalVictims(picked.victims, deadline, opts.termWaitMs ?? TERM_WAIT_MS, log);
}

export async function reapOrphansUnder(
  roots: readonly string[],
  opts: ProcCtl = {}
): Promise<void> {
  const log = opts.log ?? defaultLog;
  const deadline = Date.now() + (opts.budgetMs ?? BUDGET_MS);
  if (process.platform === 'win32') {
    log('[worktree-procs] 跳过：Windows 读不到进程 cwd，不结束任何进程');
    return;
  }
  const resolved = roots.flatMap((root) => {
    const real = resolvedDir(root);
    return real ? [real] : [];
  });
  if (resolved.length === 0) return;
  const rows = await listRows(Math.min(LIST_TIMEOUT_MS, Math.max(0, deadline - Date.now())));
  if (!rows) {
    log('[worktree-procs] 跳过：进程表或 cwd 没拿到，不结束任何进程');
    return;
  }
  if (Date.now() > deadline) {
    log('[worktree-procs] 超时，剩下的进程不结束');
    return;
  }
  const selfPid = process.pid;
  const registered = opts.taskLogDir ? readRegisteredRunPids(opts.taskLogDir) : [];
  const picked = selectReapVictims({
    rows,
    roots: resolved,
    selfPid,
    ancestors: ancestorSet(rows, selfPid),
    protectedPgids: protectedPgids(rows, registered),
    execPath: process.execPath,
    limit: opts.limit,
  });
  logOverflow(log, picked.overflow, resolved.join(','));
  await signalVictims(picked.victims, deadline, opts.termWaitMs ?? TERM_WAIT_MS, log);
}
