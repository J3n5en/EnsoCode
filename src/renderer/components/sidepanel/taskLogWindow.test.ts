import { describe, expect, it } from 'vitest';
import {
  appendTaskLogPage,
  buildTaskLogLines,
  prependTaskLogPage,
  replaceTaskLogWindow,
  type TaskLogSuccessPage,
} from './taskLogWindow';

const page = (overrides: Partial<TaskLogSuccessPage>): TaskLogSuccessPage => ({
  ok: true,
  taskId: 'task-1-a',
  text: '',
  startOffset: 0,
  endOffset: 0,
  fileSize: 0,
  hasMoreBefore: false,
  hasMoreAfter: false,
  startLine: 1,
  capped: false,
  ...overrides,
});

describe('taskLogWindow', () => {
  it('appendTaskLogPage 合并连续块，跨块进度覆写折叠正确，超限裁剪头部', () => {
    const s1 = replaceTaskLogWindow(
      page({ text: 'line1\n10%\r', startOffset: 0, endOffset: 10, fileSize: 10, startLine: 1 })
    );
    const s2 = appendTaskLogPage(
      s1,
      page({ text: '100%\nline3\n', startOffset: 10, endOffset: 21, fileSize: 21, startLine: 2 }),
      1024
    );
    expect(buildTaskLogLines(s2)).toEqual([
      { index: 0, lineNumber: 1, text: 'line1' },
      { index: 1, lineNumber: 2, text: '100%' },
      { index: 2, lineNumber: 3, text: 'line3' },
    ]);

    // 限制 15 字节：再追加第 3 块应把第 1 块裁掉并标 hasMoreBefore=true
    const s3 = appendTaskLogPage(
      s2,
      page({ text: 'line4\n', startOffset: 21, endOffset: 27, fileSize: 27, startLine: 4 }),
      18
    );
    expect(s3.windowStart).toBe(10);
    expect(s3.windowEnd).toBe(27);
    expect(s3.hasMoreBefore).toBe(true);
  });

  it('prependTaskLogPage 向前加载并超限裁剪尾部', () => {
    const tail = replaceTaskLogWindow(
      page({
        text: 'line3\n',
        startOffset: 12,
        endOffset: 18,
        fileSize: 18,
        hasMoreBefore: true,
        startLine: 3,
      })
    );
    const mid = prependTaskLogPage(
      tail,
      page({
        text: 'line2\n',
        startOffset: 6,
        endOffset: 12,
        fileSize: 18,
        hasMoreBefore: true,
        hasMoreAfter: true,
        startLine: 2,
      }),
      100
    );
    expect(mid.windowStart).toBe(6);
    expect(mid.windowEnd).toBe(18);

    const head = prependTaskLogPage(
      mid,
      page({
        text: 'line1\n',
        startOffset: 0,
        endOffset: 6,
        fileSize: 18,
        hasMoreBefore: false,
        hasMoreAfter: true,
        startLine: 1,
      }),
      12
    );
    expect(head.windowStart).toBe(0);
    expect(head.windowEnd).toBe(12);
    expect(head.hasMoreBefore).toBe(false);
    expect(head.hasMoreAfter).toBe(true);
    expect(buildTaskLogLines(head).map((l) => l.text)).toEqual(['line1', 'line2']);
  });
});
