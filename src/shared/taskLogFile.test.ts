import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  grepTaskLogLines,
  readTaskLogLines,
  readTaskLogOwner,
  readTaskLogPage,
  resolveTaskLogPath,
  searchTaskLogFile,
  writeTaskLogOwner,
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

  it('硬链接到日志目录外的文件不算任务日志：读、搜、模型侧都拒绝', async () => {
    writeFileSync(path.join(outside, 'id_rsa'), 'PRIVATE KEY\n');
    linkSync(path.join(outside, 'id_rsa'), path.join(dir, 'task-3-hard.log'));

    expect(resolveTaskLogPath(dir, 'task-3-hard')).toBeNull();
    expect(await readTaskLogPage(dir, { taskId: 'task-3-hard', mode: 'tail' })).toEqual({
      ok: false,
      error: 'not-found',
    });
    expect(await searchTaskLogFile(dir, { taskId: 'task-3-hard', query: 'KEY' })).toEqual({
      ok: false,
      error: 'not-found',
    });
    await expect(readTaskLogLines(path.join(dir, 'task-3-hard.log'), {})).rejects.toThrow();
    await expect(
      grepTaskLogLines(path.join(dir, 'task-3-hard.log'), { pattern: 'KEY' })
    ).rejects.toThrow();
  });

  it('模型侧直接拿到符号链接路径也不跟随', async () => {
    writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');
    symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'task-4-link.log'));
    await expect(readTaskLogLines(path.join(dir, 'task-4-link.log'), {})).rejects.toThrow();
  });

  it('归属记录写入不跟随预先放好的符号链接或硬链接，目录外文件不被改写', () => {
    const victim = path.join(outside, 'victim.txt');
    writeFileSync(victim, 'keep me');
    symlinkSync(victim, path.join(dir, 'task-6-own.owner.json'));
    linkSync(victim, path.join(dir, 'task-7-own.owner.json'));

    writeTaskLogOwner(dir, 'task-6-own', 's1');
    writeTaskLogOwner(dir, 'task-7-own', 's1::c');

    expect(readFileSync(victim, 'utf8')).toBe('keep me');
    expect(readTaskLogOwner(dir, 'task-6-own')).toBe('s1');
    expect(readTaskLogOwner(dir, 'task-7-own')).toBe('s1::c');
    expect(readTaskLogOwner(dir, 'task-8-none')).toBeNull();
    expect(readTaskLogOwner(dir, '../victim')).toBeNull();
  });

  it('模型侧 read 首行超出字节预算时只给这一行的截断，并提示从下一行继续', async () => {
    const file = path.join(dir, 'task-5-long.log');
    writeFileSync(file, `${'y'.repeat(5_000)}\n${'z'.repeat(900)}\nshort\n`, 'utf8');
    const out = await readTaskLogLines(file, { maxBytes: 1_024 });
    expect(out).toContain('[line 1 truncated');
    expect(out).not.toContain('zzz');
    expect(out).toContain('offset=2');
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

  describe('分页边界', () => {
    // 确定性伪随机：多字节字符、空行、超长行与无结尾换行混排
    const makeLog = (seed: number): string => {
      let state = seed;
      const rand = (n: number) => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state % n;
      };
      const atoms = ['a', 'Z', '7', ' ', '中', 'é', '😀', '\r', '\n', '\n', '𝕏'];
      let out = '';
      for (let i = 0; i < 600; i += 1) out += atoms[rand(atoms.length)];
      out += 'x'.repeat(300);
      if (rand(2) === 0) out += '\n';
      return out;
    };
    const sizes = [7, 33, 257];

    it('forward 从 0 翻到尾、tail 往回翻到头，任意块大小都无缝拼回原文且行号精确', async () => {
      for (let seed = 1; seed <= 3; seed += 1) {
        const content = makeLog(seed);
        const total = Buffer.byteLength(content);
        writeFileSync(path.join(dir, 'task-6-p.log'), content, 'utf8');
        for (const maxBytes of sizes) {
          const label = `seed=${seed} maxBytes=${maxBytes}`;
          const forward: string[] = [];
          let cursor = 0;
          while (cursor < total) {
            const page = await readTaskLogPage(dir, {
              taskId: 'task-6-p',
              mode: 'forward',
              offset: cursor,
              maxBytes,
            });
            if (!page.ok) throw new Error(label);
            expect(page.startOffset, label).toBe(cursor);
            expect(page.endOffset, label).toBeGreaterThan(cursor);
            const before = Buffer.from(content, 'utf8').subarray(0, cursor).toString('utf8');
            expect(page.startLine, label).toBe(before.split('\n').length);
            forward.push(page.text);
            cursor = page.endOffset;
          }
          expect(forward.join(''), label).toBe(content);

          const tail = await readTaskLogPage(dir, { taskId: 'task-6-p', mode: 'tail', maxBytes });
          if (!tail.ok) throw new Error(label);
          expect(tail.endOffset, label).toBe(total);
          const backward = [tail.text];
          cursor = tail.startOffset;
          while (cursor > 0) {
            const page = await readTaskLogPage(dir, {
              taskId: 'task-6-p',
              mode: 'backward',
              offset: cursor,
              maxBytes,
            });
            if (!page.ok) throw new Error(label);
            expect(page.endOffset, label).toBe(cursor);
            expect(page.startOffset, label).toBeLessThan(cursor);
            backward.unshift(page.text);
            cursor = page.startOffset;
          }
          expect(backward.join(''), label).toBe(content);
        }
      }
    }, 60_000);

    it('调用方给 1~3 字节的块也恒有前进量，不劈开多字节字符', async () => {
      const content = '😀中\n😀';
      writeFileSync(path.join(dir, 'task-7-t.log'), content, 'utf8');
      for (const maxBytes of [1, 2, 3]) {
        const parts: string[] = [];
        let cursor = 0;
        for (let guard = 0; cursor < Buffer.byteLength(content); guard += 1) {
          expect(guard, `maxBytes=${maxBytes}`).toBeLessThan(50);
          const page = await readTaskLogPage(dir, {
            taskId: 'task-7-t',
            mode: 'forward',
            offset: cursor,
            maxBytes,
          });
          if (!page.ok) throw new Error('read failed');
          expect(page.endOffset, `maxBytes=${maxBytes}`).toBeGreaterThan(cursor);
          parts.push(page.text);
          cursor = page.endOffset;
        }
        expect(parts.join('')).toBe(content);
      }
    });

    it('空文件与越界偏移返回空页而不是报错', async () => {
      writeFileSync(path.join(dir, 'task-8-e.log'), '');
      const empty = await readTaskLogPage(dir, { taskId: 'task-8-e', mode: 'tail' });
      expect(empty).toMatchObject({ ok: true, text: '', fileSize: 0, startLine: 1 });
      writeFileSync(path.join(dir, 'task-8-e.log'), 'ab\ncd\n');
      const beyond = await readTaskLogPage(dir, {
        taskId: 'task-8-e',
        mode: 'forward',
        offset: 10_000,
      });
      expect(beyond).toMatchObject({ ok: true, text: '', startOffset: 6, hasMoreAfter: false });
    });
  });

  it('模型侧 grepTaskLogLines 的输出受字节上限约束，并提示收窄', async () => {
    const file = path.join(dir, 'task-9-g.log');
    writeFileSync(file, `${'hit '.repeat(120)}\n`.repeat(2_000), 'utf8');
    const out = await grepTaskLogLines(
      file,
      { pattern: 'hit', limit: 100_000, context: 20 },
      { maxBytes: 8 * 1024 }
    );
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(8 * 1024 + 200);
    expect(out).toMatch(/refine the pattern/);
    expect(out.startsWith('1: hit')).toBe(true);
  });
});
