/**
 * 删 worktree 之前，以及启动清扫时，选出 cwd 落在目录里的进程。
 * 选择是纯函数；真正发信号的函数在修复里补上。这一版只把形状定下来，不结束任何进程。
 */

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

export function cwdIsUnder(_cwd: string, _dir: string): boolean {
  return false;
}

export function commandIsExecPath(_command: string, _execPath: string): boolean {
  return false;
}

export function briefCommand(command: string, _max = 120): string {
  return command;
}

export function sameIdentity(
  _before: { ppid: number; command: string },
  _after: { ppid: number; command: string } | null
): boolean {
  return false;
}

export function ancestorSet(_rows: readonly ProcRow[], _selfPid: number): Set<number> {
  return new Set();
}

export function descendantSet(_rows: readonly ProcRow[], _selfPid: number): Set<number> {
  return new Set();
}

export function protectedPgids(_rows: readonly ProcRow[], _pids: readonly number[]): Set<number> {
  return new Set();
}

export function selectStopVictims(_query: StopQuery): KillPick {
  return { victims: [], overflow: 0 };
}

export function selectReapVictims(_query: ReapQuery): KillPick {
  return { victims: [], overflow: 0 };
}

export function parsePs(_text: string): ProcRow[] {
  return [];
}

export function parseIdentity(
  _text: string
): { pid: number; ppid: number; command: string } | null {
  return null;
}

export function parseLsofCwd(_text: string): Map<number, string> {
  return new Map();
}

export function readRegisteredRunPids(_dir: string): number[] {
  return [];
}

export async function stopProcessesUnder(_dir: string, _opts?: ProcCtl): Promise<void> {}

export async function reapOrphansUnder(_roots: readonly string[], _opts?: ProcCtl): Promise<void> {}
