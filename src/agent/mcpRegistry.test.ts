import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseStartTimes,
  recordMcpServer,
  sweepOrphanMcpServers,
  windowsStartTimesScript,
} from './mcpRegistry';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'enso-mcp-registry-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('parseStartTimes', () => {
  it('解析 POSIX ps 输出（lstart 含空格）', () => {
    const out = ' 123 Thu Jan  1 00:00:00 1970\n456  Fri May 30 10:00:00 2025\n';
    expect(parseStartTimes(out).get(123)).toBe('Thu Jan  1 00:00:00 1970');
    expect(parseStartTimes(out).get(456)).toBe('Fri May 30 10:00:00 2025');
  });

  it('解析 Windows PowerShell 输出（filetime ticks 单行）', () => {
    const out = '1234 133456789012345678\r\n42 133000000000000000\r\n';
    const times = parseStartTimes(out);
    expect(times.get(1234)).toBe('133456789012345678');
    expect(times.get(42)).toBe('133000000000000000');
  });

  it('空行与脏行不进表', () => {
    const out = '\n  \nnot-a-number\n 789 Mon Jun  2 08:00:00 2025 extra\n';
    const times = parseStartTimes(out);
    expect(times.size).toBe(1);
    expect(times.get(789)).toBe('Mon Jun  2 08:00:00 2025 extra');
    expect(times.has(Number.NaN)).toBe(false);
  });
});

describe('windowsStartTimesScript', () => {
  it('给了 pids 就用 ProcessId 过滤', () => {
    const script = windowsStartTimesScript([12, 34]);
    expect(script).toContain('ProcessId=12');
    expect(script).toContain('ProcessId=34');
    expect(script).toContain('ToFileTimeUtc');
  });

  it('不给 pids 时列全机（不带 Filter）', () => {
    const script = windowsStartTimesScript();
    expect(script).not.toContain('-Filter');
    expect(script).toContain('Win32_Process');
  });
});

describe('sweepOrphanMcpServers (win32, 注入依赖)', () => {
  const deadOwner = { pid: 999_999, started: 'never' };
  const record = {
    pid: 4321,
    started: '133456789012345678',
    owner: deadOwner,
    command: 'npx',
  };

  function harness(startTimesImpl: (pids?: readonly number[]) => Promise<Map<number, string>>) {
    const killed: number[] = [];
    return {
      killed,
      deps: {
        platform: 'win32' as NodeJS.Platform,
        startTimes: startTimesImpl,
        killTree: (pid: number) => killed.push(pid),
        signalTree: () => {
          throw new Error('Windows 没有 SIGTERM 语义，不该走 signalTree');
        },
        graceMs: 0,
      },
    };
  }

  it('登记者已不在 → taskkill 整树并撤销登记（复查时已退出，只杀一次）', async () => {
    const registry = tempDir();
    recordMcpServer(registry, record);
    let calls = 0;
    const { killed, deps } = harness(async () => {
      calls += 1;
      return calls === 1 ? new Map([[record.pid, record.started]]) : new Map();
    });

    await sweepOrphanMcpServers(registry, undefined, deps);

    expect(killed).toEqual([record.pid]);
    expect(readdirSync(registry)).toEqual([]);
  });

  it('登记者还活着 → 不杀、登记保留', async () => {
    const registry = tempDir();
    const liveOwner = { pid: 777, started: '133400000000000000' };
    recordMcpServer(registry, { ...record, owner: liveOwner });
    const { killed, deps } = harness(
      async () =>
        new Map([
          [liveOwner.pid, liveOwner.started],
          [record.pid, record.started],
        ])
    );

    await sweepOrphanMcpServers(registry, undefined, deps);

    expect(killed).toEqual([]);
    expect(readdirSync(registry)).toHaveLength(1);
  });

  it('pid 已被复用（启动时间对不上）→ 不杀、只撤销登记', async () => {
    const registry = tempDir();
    recordMcpServer(registry, record);
    const { killed, deps } = harness(async () => new Map([[record.pid, '999999999999999999']]));

    await sweepOrphanMcpServers(registry, undefined, deps);

    expect(killed).toEqual([]);
    expect(readdirSync(registry)).toEqual([]);
  });

  it('宽限复查时进程还活着 → 再杀一次（首轮+复查各一次）', async () => {
    const registry = tempDir();
    recordMcpServer(registry, record);
    const { killed, deps } = harness(async () => new Map([[record.pid, record.started]]));

    await sweepOrphanMcpServers(registry, undefined, deps);

    expect(killed).toEqual([record.pid, record.pid]);
    expect(readdirSync(registry)).toEqual([]);
  });

  it('查不到进程表（PowerShell / CIM 失败返回空表）→ 什么都不做，活着的登记不能被清掉', async () => {
    const registry = tempDir();
    const liveOwner = { pid: 777, started: '133400000000000000' };
    recordMcpServer(registry, record);
    recordMcpServer(registry, { ...record, pid: 5678, owner: liveOwner });
    const { killed, deps } = harness(async () => new Map());

    await sweepOrphanMcpServers(registry, undefined, deps);

    expect(killed).toEqual([]);
    expect(readdirSync(registry)).toHaveLength(2);
  });
});
