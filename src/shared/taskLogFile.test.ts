import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  grepTaskLogLines,
  readTaskLogLines,
  readTaskLogPage,
  resolveTaskLogPath,
  searchTaskLogFile,
} from './taskLogFile';

describe('taskLogFile', () => {
  let dir: string;
  let outside: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'enso-tasklog-'));
    outside = mkdtempSync(path.join(tmpdir(), 'enso-tasklog-out-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('resolveTaskLogPath 只放行合法 taskId 普通文件，拒绝符号链接和穿越', () => {
    writeFileSync(path.join(dir, 'task-1-abc.log'), 'hello\n');
    writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'task-2-link.log'));

    expect(resolveTaskLogPath(dir, 'task-1-abc')).toMatch(/task-1-abc\.log$/);
    expect(resolveTaskLogPath(dir, 'task-2-link')).toBeNull();
    expect(resolveTaskLogPath(dir, '../secret')).toBeNull();
    expect(resolveTaskLogPath(dir, 'task-99-missing')).toBeNull();
  });

  it('readTaskLogPage 支持 tail / backward / forward 无缝拼接与精确行号', async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `第${i + 1}行: payload-${i + 1}\n`).join('');
    writeFileSync(path.join(dir, 'task-1-a.log'), lines, 'utf8');

    const tail = await readTaskLogPage(dir, {
      taskId: 'task-1-a',
      mode: 'tail',
      maxBytes: 120,
    });
    expect(tail.ok).toBe(true);
    if (!tail.ok) return;
    expect(tail.hasMoreBefore).toBe(true);
    expect(tail.hasMoreAfter).toBe(false);
    expect(tail.startLine).toBeGreaterThan(1);
    expect(tail.text).toContain('第40行');

    // 从 tail.startOffset 一直往回翻到开头，再拼起来等于全文
    const parts = [tail.text];
    let cursor = tail.startOffset;
    while (cursor > 0) {
      const prev = await readTaskLogPage(dir, {
        taskId: 'task-1-a',
        mode: 'backward',
        offset: cursor,
        maxBytes: 120,
      });
      expect(prev.ok).toBe(true);
      if (!prev.ok) return;
      expect(prev.endOffset).toBe(cursor);
      expect(prev.startOffset).toBeLessThan(cursor);
      parts.unshift(prev.text);
      cursor = prev.startOffset;
    }
    expect(parts.join('')).toBe(lines);
  });

  it('readTaskLogPage 识别 256MB 截断标记并置 capped=true', async () => {
    writeFileSync(
      path.join(dir, 'task-2-cap.log'),
      'ok\n[log truncated: reached 268435456 bytes; further output is not recorded]\n'
    );
    const page = await readTaskLogPage(dir, { taskId: 'task-2-cap', mode: 'tail' });
    expect(page.ok).toBe(true);
    if (!page.ok) return;
    expect(page.capped).toBe(true);
  });

  it('searchTaskLogFile 返回精确 byteOffset 与行号，且支持按 byteOffset 跳转读取', async () => {
    const content = 'alpha\n10%\r50%\rERROR: boom\nomega\n';
    writeFileSync(path.join(dir, 'task-3-s.log'), content, 'utf8');

    const found = await searchTaskLogFile(dir, { taskId: 'task-3-s', query: 'error: boom' });
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    expect(found.matches).toEqual([
      {
        byteOffset: Buffer.byteLength('alpha\n'),
        lineNumber: 2,
        preview: 'ERROR: boom',
      },
    ]);

    const jumped = await readTaskLogPage(dir, {
      taskId: 'task-3-s',
      mode: 'forward',
      offset: found.matches[0].byteOffset,
      maxBytes: 128,
    });
    expect(jumped.ok).toBe(true);
    if (!jumped.ok) return;
    expect(jumped.startLine).toBe(2);
    expect(jumped.text).toContain('ERROR: boom');
  });

  it('searchTaskLogFile 拒绝非法正则与空查询', async () => {
    writeFileSync(path.join(dir, 'task-4-q.log'), 'a\n');
    expect(await searchTaskLogFile(dir, { taskId: 'task-4-q', query: '' })).toEqual({
      ok: false,
      error: 'invalid-query',
    });
    expect(
      await searchTaskLogFile(dir, { taskId: 'task-4-q', query: '[unclosed', regex: true })
    ).toEqual({
      ok: false,
      error: 'invalid-query',
    });
  });

  it('模型侧 readTaskLogLines 与 grepTaskLogLines 流式读搜带分页与上下文', async () => {
    const file = path.join(dir, 'task-5-m.log');
    writeFileSync(file, 'first\n10%\rneedle here\nthird\nfourth\n', 'utf8');

    const page1 = await readTaskLogLines(file, { offset: 2, limit: 2 });
    expect(page1).toContain('needle here\nthird');
    expect(page1).toContain('Use offset=4 to continue');

    const grep = await grepTaskLogLines(file, { pattern: 'needle', context: 1 });
    expect(grep).toBe('1- first\n2: needle here\n3- third');
  });
});
