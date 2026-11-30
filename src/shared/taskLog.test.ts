import { describe, expect, it } from 'vitest';
import {
  alignTaskLogSlice,
  collapseCarriageReturns,
  extractTaskIdFromLogText,
  formatTaskLogReference,
  isValidTaskId,
  parseTaskLogUri,
  taskLogUri,
} from './taskLog';

describe('taskLog id & URI helpers', () => {
  it('校验合法 taskId，拒绝路径穿越与非法后缀', () => {
    expect(isValidTaskId('task-1-abc')).toBe(true);
    expect(isValidTaskId('task-42-lx9f2k')).toBe(true);
    expect(isValidTaskId('task-1-abc.log')).toBe(false);
    expect(isValidTaskId('../task-1-abc')).toBe(false);
    expect(isValidTaskId('task-1-ABC')).toBe(false);
    expect(isValidTaskId('')).toBe(false);
  });

  it('parseTaskLogUri 解析合法 URI（兼容前导 @ 和空白），拒绝非法 id', () => {
    expect(parseTaskLogUri('enso-task-log://task-3-lx9f2k')).toBe('task-3-lx9f2k');
    expect(parseTaskLogUri('  @enso-task-log://task-3-lx9f2k?x=1 ')).toBe('task-3-lx9f2k');
    expect(parseTaskLogUri('enso-task-log://../secret')).toBeUndefined();
    expect(parseTaskLogUri('enso-artifact://task-3-lx9f2k')).toBeUndefined();
    expect(parseTaskLogUri('/tmp/task-3-lx9f2k.log')).toBeUndefined();
  });

  it('formatTaskLogReference 在本地带本机路径、远端仅给 URI', () => {
    expect(formatTaskLogReference('task-1-a', '/tmp/task-1-a.log')).toBe(
      'enso-task-log://task-1-a (/tmp/task-1-a.log)'
    );
    expect(formatTaskLogReference('task-1-a')).toBe('enso-task-log://task-1-a');
    expect(taskLogUri('task-1-a')).toBe('enso-task-log://task-1-a');
  });

  it('extractTaskIdFromLogText 同时兼容新 URI 与历史 POSIX/Windows 路径', () => {
    expect(
      extractTaskIdFromLogText('Full log: enso-task-log://task-9-ab12 (/tmp/task-9-ab12.log)')
    ).toBe('task-9-ab12');
    expect(extractTaskIdFromLogText('Full log: /data/task-logs/task-3-xy9.log\nok')).toBe(
      'task-3-xy9'
    );
    expect(extractTaskIdFromLogText('Full log: C:\\Users\\a\\task-logs\\task-4-z0.log\nok')).toBe(
      'task-4-z0'
    );
    expect(extractTaskIdFromLogText('read /tmp/task-5-k1.log for the complete log')).toBe(
      'task-5-k1'
    );
    expect(extractTaskIdFromLogText('Full log: /tmp/notes.log')).toBeNull();
  });
});

describe('alignTaskLogSlice', () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  const dec = (b: Uint8Array) => new TextDecoder().decode(b);

  it('tail/backward 从文件中间切入时跳过前导残行与残缺 UTF-8 续字节', () => {
    const full = enc('第一行\n第二行\n第三行\n');
    // 故意切在「第一行」第二个汉字的中间字节
    const readStart = 4;
    const raw = full.subarray(readStart);
    const aligned = alignTaskLogSlice(raw, readStart, full.length, 'tail');
    expect(dec(aligned.slice)).toBe('第二行\n第三行\n');
    expect(aligned.endOffset).toBe(full.length);
  });

  it('forward 未到文件尾时回退到最后一个换行，且连续读取无缝拼接', () => {
    const text = 'line-1-中文\nline-2-中文\nline-3-中文\n';
    const full = enc(text);
    const out: string[] = [];
    let offset = 0;
    while (offset < full.length) {
      const end = Math.min(full.length, offset + 16);
      const chunk = alignTaskLogSlice(full.subarray(offset, end), offset, full.length, 'forward');
      expect(chunk.endOffset).toBeGreaterThan(offset);
      out.push(dec(chunk.slice));
      offset = chunk.endOffset;
    }
    expect(out.join('')).toBe(text);
  });

  it('超长无换行单行按 UTF-8 边界硬切不产生替换字符且保证前进', () => {
    const text = '中'.repeat(30); // 90 bytes
    const full = enc(text);
    const out: string[] = [];
    let offset = 0;
    while (offset < full.length) {
      const end = Math.min(full.length, offset + 10); // 10 字节必然劈开 3 字节汉字
      const chunk = alignTaskLogSlice(full.subarray(offset, end), offset, full.length, 'forward');
      const piece = dec(chunk.slice);
      expect(piece).not.toContain('\ufffd');
      expect(chunk.endOffset).toBeGreaterThan(offset);
      out.push(piece);
      offset = chunk.endOffset;
    }
    expect(out.join('')).toBe(text);
  });
});

describe('collapseCarriageReturns', () => {
  it('按终端覆写语义折叠进度行，保留 CRLF 正常换行与末尾孤立 \\r 前的正文', () => {
    expect(collapseCarriageReturns('10%\r20%\r100%\nDone')).toBe('100%\nDone');
    expect(collapseCarriageReturns('Downloading...\rDone\n')).toBe('Done\n');
    expect(collapseCarriageReturns('Loading 100%\r')).toBe('Loading 100%');
    expect(collapseCarriageReturns('a\r\nb\r\n')).toBe('a\nb\n');
    expect(collapseCarriageReturns('\r\r')).toBe('');
    expect(collapseCarriageReturns('plain text\n')).toBe('plain text\n');
  });
});
