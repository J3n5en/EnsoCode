import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionWorktree } from '../../../shared/types/worktree';
import {
  ancestorSet,
  briefCommand,
  commandIsExecPath,
  cwdIsUnder,
  descendantSet,
  type ProcRow,
  parseIdentity,
  parseLsofCwd,
  parsePs,
  protectedPgids,
  readRegisteredRunPids,
  reapOrphansUnder,
  sameIdentity,
  selectReapVictims,
  selectStopVictims,
  stopProcessesUnder,
} from './procs';
import { removeSessionWorktree } from './service';
import { realTrashFs, WorktreeTrash } from './trash';

const EXEC = '/Applications/EnsoCode.app/Contents/MacOS/EnsoCode';

function row(partial: Partial<ProcRow> & Pick<ProcRow, 'pid' | 'cwd'>): ProcRow {
  return {
    ppid: 1,
    pgid: partial.pid,
    command: 'sleep',
    ...partial,
  };
}

describe('cwdIsUnder', () => {
  it('只认目录自身和它的子路径，不认共享前缀，也不认文件系统根', () => {
    expect(cwdIsUnder('/work/wt', '/work/wt')).toBe(true);
    expect(cwdIsUnder('/work/wt/sub', '/work/wt')).toBe(true);
    expect(cwdIsUnder('/work/wt', '/work/wt/')).toBe(true);
    expect(cwdIsUnder('/work/wt2', '/work/wt')).toBe(false);
    expect(cwdIsUnder('/work/wt', '/work/wt2')).toBe(false);
    expect(cwdIsUnder('/private/var/a', '/var/a')).toBe(false);
    expect(cwdIsUnder('/usr', '/')).toBe(false);
    expect(cwdIsUnder('/work/wt', '')).toBe(false);
    expect(cwdIsUnder('', '/work/wt')).toBe(false);
  });
});

describe('commandIsExecPath', () => {
  it('argv0 与本进程可执行文件相同才算同一应用', () => {
    expect(commandIsExecPath(EXEC, EXEC)).toBe(true);
    expect(commandIsExecPath(`${EXEC} --flag`, EXEC)).toBe(true);
    expect(commandIsExecPath(`${EXEC}Helper`, EXEC)).toBe(false);
    expect(commandIsExecPath('sleep 300', EXEC)).toBe(false);
    expect(commandIsExecPath('', EXEC)).toBe(false);
  });
});

describe('briefCommand', () => {
  it('超长命令截断，短命令原样', () => {
    expect(briefCommand('sleep')).toBe('sleep');
    expect(briefCommand('abcdefghijklmnop', 10)).toBe('abcdefg...');
    expect(briefCommand('abcdefghijklmnop', 10).length).toBe(10);
  });
});

describe('sameIdentity', () => {
  const before = { ppid: 1, command: 'sleep 300' };

  it('ppid 和命令都没变才是同一个进程', () => {
    expect(sameIdentity(before, { ppid: 1, command: 'sleep 300' })).toBe(true);
    expect(sameIdentity(before, { ppid: 2, command: 'sleep 300' })).toBe(false);
    expect(sameIdentity(before, { ppid: 1, command: 'node' })).toBe(false);
    expect(sameIdentity(before, null)).toBe(false);
  });
});

describe('进程树', () => {
  const rows: ProcRow[] = [
    row({ pid: 1, ppid: 0, cwd: '/', command: 'launchd' }),
    row({ pid: 2, ppid: 1, cwd: '/work', command: 'parent' }),
    row({ pid: 4, ppid: 2, cwd: '/work', command: 'self' }),
    row({ pid: 5, ppid: 4, cwd: '/work/wt', command: 'worker' }),
    row({ pid: 6, ppid: 4, cwd: '/work/wt', command: 'plugin' }),
    row({ pid: 7, ppid: 5, cwd: '/work/wt', command: 'bash' }),
    row({ pid: 8, ppid: 9, cwd: '/work', command: 'loop' }),
    row({ pid: 9, ppid: 8, cwd: '/work', command: 'loop' }),
  ];

  it('祖先走到 pid 1，不含自己', () => {
    expect(ancestorSet(rows, 4)).toEqual(new Set([2, 1]));
  });

  it('后代含孙进程，不含自己，环不会死循环', () => {
    expect(descendantSet(rows, 4)).toEqual(new Set([5, 6, 7]));
    expect(descendantSet(rows, 8)).toEqual(new Set([9]));
  });
});

describe('protectedPgids', () => {
  it('登记 pid 所在的进程组都要躲开，表里没有的 pid 忽略', () => {
    const rows = [
      row({ pid: 10, pgid: 10, cwd: '/work' }),
      row({ pid: 11, pgid: 77, cwd: '/work' }),
      row({ pid: 12, pgid: 77, cwd: '/work' }),
    ];
    expect(protectedPgids(rows, [11, 99])).toEqual(new Set([77]));
  });
});

describe('selectStopVictims', () => {
  const rows: ProcRow[] = [
    row({ pid: 1, ppid: 0, cwd: '/work/wt', command: 'launchd' }),
    row({ pid: 2, ppid: 1, cwd: '/work/wt', command: 'self' }),
    row({ pid: 10, cwd: '/work/wt', command: 'sleep' }),
    row({ pid: 11, cwd: '/work/wt2', command: 'sleep' }),
    row({ pid: 12, cwd: '/work/wt/sub', command: 'node' }),
    row({ pid: 13, cwd: '/other', command: 'sleep' }),
    row({ pid: 14, cwd: '', command: 'sleep' }),
    row({ pid: 20, ppid: 2, cwd: '/work/wt', command: 'worker' }),
    row({ pid: 21, ppid: 20, cwd: '/work/wt', command: 'bash' }),
    row({ pid: 3, ppid: 1, cwd: '/work/wt', command: 'ancestor' }),
  ];

  it('只留 cwd 在目录里、又不属于自己这棵树的进程', () => {
    const picked = selectStopVictims({
      rows,
      dir: '/work/wt',
      selfPid: 2,
      ancestors: new Set([3, 1]),
      descendants: new Set([20, 21]),
    });
    expect(picked.victims.map((item) => item.pid)).toEqual([10, 12]);
    expect(picked.overflow).toBe(0);
  });

  it('超过 64 个只取 pid 最小的 64 个，其余记溢出', () => {
    const many = Array.from({ length: 65 }, (_, index) =>
      row({ pid: index + 10, cwd: '/work/wt' })
    );
    const picked = selectStopVictims({
      rows: many,
      dir: '/work/wt',
      selfPid: 2,
      ancestors: new Set(),
      descendants: new Set(),
    });
    expect(picked.victims.map((item) => item.pid)).toEqual(
      many.slice(0, 64).map((item) => item.pid)
    );
    expect(picked.overflow).toBe(1);
  });
});

describe('selectReapVictims', () => {
  const rows: ProcRow[] = [
    row({ pid: 1, ppid: 0, cwd: '/work', command: 'launchd' }),
    row({ pid: 2, ppid: 1, cwd: '/work/a', command: 'self' }),
    row({ pid: 30, cwd: '/work/a', command: 'sleep' }),
    row({ pid: 31, cwd: '/work/a/sub', command: 'node' }),
    row({ pid: 32, pgid: 77, cwd: '/work/a', command: 'sleep' }),
    row({ pid: 33, pgid: 77, cwd: '/work/b', command: 'sleep' }),
    row({ pid: 34, cwd: '/outside', command: 'sleep' }),
    row({ pid: 35, ppid: 8, cwd: '/work/a', command: 'sleep' }),
    row({ pid: 36, cwd: '/work/a', command: EXEC }),
    row({ pid: 37, cwd: '/work/a', command: `${EXEC} --flag` }),
    row({ pid: 38, cwd: '/work/a', command: `${EXEC}Helper` }),
    row({ pid: 4, cwd: '/work/a', command: 'ancestor' }),
    row({ pid: 39, cwd: '/trash/old', command: 'sleep' }),
  ];

  it('只收 ppid 为 1、cwd 在某个根下、且不是登记组或同一应用的进程', () => {
    const picked = selectReapVictims({
      rows,
      roots: ['/work', '/trash'],
      selfPid: 2,
      ancestors: new Set([4, 1]),
      protectedPgids: new Set([77]),
      execPath: EXEC,
    });
    expect(picked.victims.map((item) => item.pid)).toEqual([30, 31, 38, 39]);
    expect(picked.overflow).toBe(0);
  });
});

describe('ps 与 lsof 解析', () => {
  it('解析 pid、ppid、pgid 和命令', () => {
    const rows = parsePs('  12  1  12 sleep 300\n  13  1  13 node -e loop\n\nnot a row\n');
    expect(rows).toEqual([
      { pid: 12, ppid: 1, pgid: 12, cwd: '', command: 'sleep 300' },
      { pid: 13, ppid: 1, pgid: 13, cwd: '', command: 'node -e loop' },
    ]);
  });

  it('核对身份时没有 pgid', () => {
    expect(parseIdentity('  12  1 sleep 300\n')).toEqual({
      pid: 12,
      ppid: 1,
      command: 'sleep 300',
    });
    expect(parseIdentity('')).toBeNull();
  });

  it('lsof 的 fcwd 行不当成路径', () => {
    const map = parseLsofCwd('p12\nfcwd\nn/private/var/wt\np13\nn/other\n');
    expect(map.get(12)).toBe('/private/var/wt');
    expect(map.get(13)).toBe('/other');
  });
});

describe('readRegisteredRunPids', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('只读 run-<uuid>.json 里的数字 pid，坏文件跳过', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-wt-runs-'));
    dirs.push(dir);
    const ok = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const broken = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    writeFileSync(path.join(dir, `run-${ok}.json`), JSON.stringify({ pid: 42 }));
    writeFileSync(path.join(dir, `run-${broken}.json`), '{');
    writeFileSync(path.join(dir, 'run-not-a-uuid.json'), JSON.stringify({ pid: 99 }));
    writeFileSync(path.join(dir, 'notes.txt'), JSON.stringify({ pid: 7 }));
    writeFileSync(path.join(dir, `run-${ok}-extra.json`), JSON.stringify({ pid: 8 }));
    expect(readRegisteredRunPids(dir)).toEqual([42]);
    expect(readRegisteredRunPids(path.join(dir, 'missing'))).toEqual([]);
  });
});

const describeLive = process.platform === 'win32' ? describe.skip : describe;

describeLive('真实进程', () => {
  const dirs: string[] = [];
  const pids: number[] = [];

  afterEach(() => {
    for (const pid of pids.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // 用例已经结束掉的进程，这里再杀一次会失败
      }
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function scratch(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-wt-procs-'));
    dirs.push(dir);
    return dir;
  }

  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async function waitDead(pid: number): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < 1_000) {
      if (!alive(pid)) return true;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    return !alive(pid);
  }

  async function waitPpId(pid: number, ppid: number): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < 3_000) {
      let out = '';
      try {
        out = execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], {
          encoding: 'utf8',
          timeout: 2_000,
        }).trim();
      } catch {
        throw new Error(`pid ${pid} exited before ppid became ${ppid}`);
      }
      if (out === String(ppid)) return;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    throw new Error(`pid ${pid} ppid did not become ${ppid}`);
  }

  async function orphan(cwd: string, file: string, args: readonly string[]): Promise<number> {
    const script = [
      'const {spawn}=require("child_process");',
      'const p=spawn(process.argv[2],process.argv.slice(3),{cwd:process.argv[1],detached:true,stdio:"ignore"});',
      'if(!p.pid)process.exit(1);',
      'process.stdout.write(String(p.pid));',
      'p.unref();',
    ].join('');
    const child = spawn(process.execPath, ['-e', script, cwd, file, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout?.on('data', (buf: Buffer) => {
      out += buf.toString();
    });
    child.stderr?.on('data', (buf: Buffer) => {
      err += buf.toString();
    });
    const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
    const pid = Number(out.trim());
    if (code !== 0 || !Number.isInteger(pid) || pid <= 1) {
      throw new Error(`orphan ${file} failed code=${code} out=${out} err=${err}`);
    }
    pids.push(pid);
    await waitPpId(pid, 1);
    return pid;
  }

  async function orphanPair(cwd: string): Promise<[number, number]> {
    const script = [
      'const {spawn}=require("child_process");',
      'const cwd=process.argv[1];',
      'const a=spawn("sleep",["300"],{cwd,stdio:"ignore"});',
      'const b=spawn("sleep",["300"],{cwd,stdio:"ignore"});',
      'if(!a.pid||!b.pid)process.exit(1);',
      'process.stdout.write(a.pid+"\\n"+b.pid+"\\n");',
      'a.unref();b.unref();',
    ].join('');
    const child = spawn(process.execPath, ['-e', script, cwd], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout?.on('data', (buf: Buffer) => {
      out += buf.toString();
    });
    const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
    const ids = out
      .trim()
      .split(/\s+/)
      .map((item) => Number(item));
    if (code !== 0 || ids.length !== 2 || ids.some((pid) => !Number.isInteger(pid) || pid <= 1)) {
      throw new Error(`orphan pair failed code=${code} out=${out}`);
    }
    const [first, second] = ids as [number, number];
    pids.push(first, second);
    await waitPpId(first, 1);
    await waitPpId(second, 1);
    return [first, second];
  }

  it('retire 改名进回收站之前，结束 cwd 在 worktree 里的 sleep 和 node', async () => {
    const base = scratch();
    const root = path.join(base, 'root');
    const target = path.join(root, 'wt');
    const sub = path.join(target, 'sub');
    const outside = path.join(root, 'outside');
    mkdirSync(sub, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const sleepPid = await orphan(target, 'sleep', ['300']);
    const nodePid = await orphan(sub, process.execPath, ['-e', 'setInterval(()=>{},1e6)']);
    const spared = await orphan(outside, 'sleep', ['300']);
    const lines: string[] = [];
    const orig = console.warn;
    console.warn = (line?: unknown) => {
      lines.push(String(line));
    };
    try {
      const trash = new WorktreeTrash({
        fs: {
          ...realTrashFs,
          remove: (entry) => rm(entry, { recursive: true, force: true }),
        },
        git: async () => ({ code: 0 }),
        warn: (message) => lines.push(message),
      });
      const result = await trash.retire({ repoPath: base, target, root });
      expect(result.status).toBe('trashed');
      expect(await waitDead(sleepPid)).toBe(true);
      expect(await waitDead(nodePid)).toBe(true);
      expect(alive(spared)).toBe(true);
      await trash.idle();
    } finally {
      console.warn = orig;
    }
    expect(
      lines.some((line) => line.includes('[worktree-procs]') && line.includes(String(sleepPid)))
    ).toBe(true);
  }, 20_000);

  it('cwd 在目录外的进程不动，共享前缀的兄弟目录也不动', async () => {
    const base = scratch();
    const parent = path.join(base, 'x');
    const wt = path.join(parent, 'wt');
    const wt2 = path.join(parent, 'wt2');
    const outside = path.join(base, 'outside');
    mkdirSync(wt, { recursive: true });
    mkdirSync(wt2, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const inside = await orphan(wt, 'sleep', ['300']);
    const sibling = await orphan(wt2, 'sleep', ['300']);
    const outer = await orphan(outside, 'sleep', ['300']);
    await stopProcessesUnder(wt, { termWaitMs: 200, budgetMs: 12_000 });
    expect(await waitDead(inside)).toBe(true);
    expect(alive(sibling)).toBe(true);
    expect(alive(outer)).toBe(true);
  }, 20_000);

  it('自己的子进程留给调用方，同目录里已经失去父进程的才结束', async () => {
    const dir = scratch();
    const child = spawn('sleep', ['300'], { cwd: dir, stdio: 'ignore' });
    if (!child.pid) throw new Error('child sleep failed');
    pids.push(child.pid);
    const lost = await orphan(dir, 'sleep', ['300']);
    await stopProcessesUnder(dir, { termWaitMs: 200, budgetMs: 12_000 });
    expect(alive(child.pid)).toBe(true);
    expect(await waitDead(lost)).toBe(true);
  }, 20_000);

  it('忽略 SIGTERM 的进程在函数返回前被 SIGKILL', async () => {
    const dir = scratch();
    const pid = await orphan(dir, process.execPath, [
      '-e',
      'process.on("SIGTERM",()=>{});setInterval(()=>{},1e6)',
    ]);
    await stopProcessesUnder(dir, { termWaitMs: 200, budgetMs: 12_000 });
    expect(await waitDead(pid)).toBe(true);
  }, 20_000);

  it('没有托管根、直接删目录时，也先结束目录里的孤儿', async () => {
    const base = scratch();
    const dir = path.join(base, 'wt');
    mkdirSync(dir);
    const pid = await orphan(dir, 'sleep', ['300']);
    const record: SessionWorktree = {
      conversationId: 'c',
      projectId: 'p',
      repoPath: base,
      path: dir,
      branch: 'enso/c',
      baseBranch: 'main',
      baseCommit: 'abc',
      createdAt: 1,
    };
    await removeSessionWorktree(record);
    expect(await waitDead(pid)).toBe(true);
  }, 20_000);

  it('启动清扫结束 ppid 为 1 的孤儿，不碰 task-logs 登记的进程组', async () => {
    const base = scratch();
    const root = path.join(base, 'root');
    const outside = path.join(base, 'outside');
    const logs = path.join(base, 'task-logs');
    mkdirSync(root);
    mkdirSync(outside);
    mkdirSync(logs);
    const victim = await orphan(root, 'sleep', ['300']);
    const outer = await orphan(outside, 'sleep', ['300']);
    const [kept, mate] = await orphanPair(root);
    const runId = 'cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa';
    writeFileSync(
      path.join(logs, `run-${runId}.json`),
      JSON.stringify({ version: 1, runId, ownerPid: 999999, pid: kept, startedAt: Date.now() })
    );
    await reapOrphansUnder([root], { taskLogDir: logs, termWaitMs: 200, budgetMs: 12_000 });
    expect(await waitDead(victim)).toBe(true);
    expect(alive(kept)).toBe(true);
    expect(alive(mate)).toBe(true);
    expect(alive(outer)).toBe(true);
  }, 20_000);
});
