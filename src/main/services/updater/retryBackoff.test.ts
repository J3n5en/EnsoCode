import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearUpdateRetry,
  readUpdateRetry,
  retryDelayMs,
  UPDATE_RETRY_FILE,
  writeUpdateRetry,
} from './retryBackoff';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'enso-retry-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('retryDelayMs', () => {
  it('1 分钟 → 10 分钟 → 1 小时 → 6 小时，之后封顶；非法次数按第一次算', () => {
    expect(retryDelayMs(1)).toBe(60_000);
    expect(retryDelayMs(2)).toBe(10 * 60_000);
    expect(retryDelayMs(3)).toBe(60 * 60_000);
    expect(retryDelayMs(4)).toBe(6 * 60 * 60_000);
    expect(retryDelayMs(99)).toBe(6 * 60 * 60_000);
    expect(retryDelayMs(0)).toBe(60_000);
  });
});

describe('下载失败记账落盘', () => {
  const now = 1_700_000_000_000;

  it('写入后能读回，文件只给本人读写；清掉后读不到', () => {
    writeUpdateRetry(dir, { version: '1.2.3', failures: 2, nextAttemptAt: now + 60_000 });
    expect(readUpdateRetry(dir, now)).toEqual({
      version: '1.2.3',
      failures: 2,
      nextAttemptAt: now + 60_000,
    });
    if (process.platform !== 'win32') {
      expect(statSync(path.join(dir, UPDATE_RETRY_FILE)).mode & 0o777).toBe(0o600);
    }
    clearUpdateRetry(dir);
    expect(readUpdateRetry(dir, now)).toBeNull();
    // 没有文件时清理也不报错
    expect(() => clearUpdateRetry(dir)).not.toThrow();
  });

  it('坏数据一律当没有：不是 JSON、缺字段、次数不合法、时刻远在一天之后', () => {
    const file = path.join(dir, UPDATE_RETRY_FILE);
    const bad = [
      'not json',
      'null',
      JSON.stringify({ version: '', failures: 1, nextAttemptAt: now }),
      JSON.stringify({ version: '1.2.3', failures: 0, nextAttemptAt: now }),
      JSON.stringify({ version: '1.2.3', failures: '2', nextAttemptAt: now }),
      JSON.stringify({ version: '1.2.3', failures: 1 }),
      JSON.stringify({ version: '1.2.3', failures: 1, nextAttemptAt: now + 25 * 60 * 60_000 }),
    ];
    for (const raw of bad) {
      writeFileSync(file, raw);
      expect(readUpdateRetry(dir, now)).toBeNull();
    }
    // 过去的时刻是合法的：表示退避已到点
    writeFileSync(file, JSON.stringify({ version: '1.2.3', failures: 3, nextAttemptAt: now - 1 }));
    expect(readUpdateRetry(dir, now)).toEqual({
      version: '1.2.3',
      failures: 3,
      nextAttemptAt: now - 1,
    });
  });
});
