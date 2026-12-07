import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseAppLogLines } from './appLog';
import { installConsoleLog, RotatingLogFile, setAppLoggingEnabled } from './appLogFile';
import { appendCappedLog } from './cappedLog';

let dir = '';
afterEach(() => {
  setAppLoggingEnabled(false);
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});

function temp(): string {
  dir = mkdtempSync(path.join(tmpdir(), 'enso-applog-'));
  return dir;
}

describe('RotatingLogFile', () => {
  it('超过单文件上限滚动，只保留 keep 份', () => {
    const file = path.join(temp(), 'logs', 'main.log');
    const log = new RotatingLogFile(file, { maxBytes: 100, keep: 2 });
    for (let i = 0; i < 50; i++) log.append(`${String(i).padStart(2, '0')}${'x'.repeat(18)}\n`);
    const names = readdirSync(path.dirname(file)).sort();
    expect(names).toEqual(['main.1.log', 'main.2.log', 'main.log']);
    for (const name of names) {
      expect(statSync(path.join(path.dirname(file), name)).size).toBeLessThanOrEqual(100);
    }
    expect(readFileSync(file, 'utf8')).toContain('49');
  });
});

describe('installConsoleLog', () => {
  it('console 输出写成脱敏的结构化行，并按前缀区分来源', () => {
    setAppLoggingEnabled(true);
    const file = path.join(temp(), 'agent.log');
    const sink = { log() {}, info() {}, warn() {}, error() {}, debug() {} } as unknown as Console;
    const uninstall = installConsoleLog(file, 'agent', { console: sink });
    sink.error('[mcp] connect failed', new Error('Bearer abcdefghijk'));
    sink.warn('slow');
    sink.log('hello');
    sink.debug('stale abort');
    uninstall();
    sink.error('after uninstall');
    const entries = parseAppLogLines(readFileSync(file, 'utf8'));
    expect(entries.map((e) => [e.level, e.source])).toEqual([
      ['error', 'mcp'],
      ['warn', 'agent'],
      ['info', 'agent'],
      ['debug', 'agent'],
    ]);
    expect(entries[0].detail).toContain('Error: Bearer ***');
    expect(entries[0].detail).not.toContain('abcdefghijk');
  });

  it('应用日志默认关闭：console 照常输出但不写盘，打开后立即开始写，再关又停', () => {
    const file = path.join(temp(), 'main.log');
    const seen: string[] = [];
    const sink = {
      log: (text: string) => seen.push(text),
      info() {},
      warn() {},
      error: (text: string) => seen.push(text),
      debug() {},
    } as unknown as Console;
    const uninstall = installConsoleLog(file, 'main', { console: sink });
    sink.error('while off');
    expect(seen).toEqual(['while off']);
    expect(existsSync(file)).toBe(false);
    setAppLoggingEnabled(true);
    sink.log('while on');
    setAppLoggingEnabled(false);
    sink.log('off again');
    uninstall();
    expect(seen).toEqual(['while off', 'while on', 'off again']);
    expect(parseAppLogLines(readFileSync(file, 'utf8')).map((e) => e.message)).toEqual([
      'while on',
    ]);
  });
});

describe('appendCappedLog', () => {
  it('纯日志跟随应用日志开关，force 的现场不受开关约束', () => {
    const file = path.join(temp(), 'worker-exits.log');
    appendCappedLog(file, 'off');
    expect(existsSync(file)).toBe(false);
    // worker 崩溃栈是「开关关着就等于没记录」的现场:必须强制落盘
    appendCappedLog(file, 'forced', 512 * 1024, { force: true });
    expect(readFileSync(file, 'utf8')).toMatch(/^\[[^\]]+\] forced\n$/);
    setAppLoggingEnabled(true);
    appendCappedLog(file, 'on');
    expect(readFileSync(file, 'utf8')).toMatch(/forced\n\[[^\]]+\] on\n$/);
  });

  // 唯一的写盘点，所有调用方（含 force 的崩溃栈）都必须经过同一层脱敏
  it('落盘前统一脱敏：API Key 与 Authorization 原文不写进文件', () => {
    const file = path.join(temp(), 'turn-failures.log');
    setAppLoggingEnabled(true);
    const key = 'sk-live-9f8e7d6c5b4a3210';
    appendCappedLog(file, `req Authorization: Bearer ${key} url=https://x.test/v1?key=${key}`);
    appendCappedLog(file, `crash api_key=${key}`, 512 * 1024, { force: true });
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain(key);
    expect(text).not.toContain(`Bearer ${key}`);
    expect(text).toContain('[REDACTED]');
    expect(text).toContain('crash');
  });

  it('写日志失败不影响调用方：路径不可写时静默跳过', () => {
    // 把日志目录指到一个普通文件上，appendFileSync 必然抛 ENOTDIR
    const blocker = path.join(temp(), 'blocker');
    writeFileSync(blocker, 'x');
    expect(() => appendCappedLog(path.join(blocker, 'deep', 'x.log'), 'boom')).not.toThrow();
  });

  // 失败收口（worker）与退出日志（Main）都同步调用这里：点号/连字符/加号连成的长串
  // （域名列表、版本串、序列化 id）不能让脱敏正则二次方回溯，把进程卡住几十秒
  it.each([
    ['点号', 'a.'],
    ['连字符', 'a-'],
    ['加号', 'a+'],
  ])('%s分隔的超长连续串照常快速落盘并脱敏', (_label, unit) => {
    const file = path.join(temp(), 'turn-failures.log');
    setAppLoggingEnabled(true);
    const run = unit.repeat(100_000);
    const start = Date.now();
    appendCappedLog(file, `${run} https://u:p4ss@h ${run}http://v:s3cr3t@h`, 2 * 1024 * 1024);
    expect(Date.now() - start).toBeLessThan(2_000);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('https://u:[REDACTED]@h');
    expect(text).not.toContain('p4ss');
    expect(text).not.toContain('s3cr3t');
  });
});
