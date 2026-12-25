import { describe, expect, it } from 'vitest';
import {
  normalizePastedTextFileMinChars,
  PASTED_TEXT_FILE_MIN_CHARS,
  PASTED_TEXT_FILE_MIN_CHARS_MAX,
  PASTED_TEXT_FILE_MIN_CHARS_MIN,
  parsePastedTextFileMinCharsDraft,
  pastedTextFileContent,
  splitPastedTextRefs,
  stripPastedTextRefs,
} from './pastedText';

const ID = '45451c80-50eb-464e-bd55-366c66d49bff';
const MAC = `/Users/me/Library/Application Support/enso-code/agent/sessions/pasted-text/${ID}/d76184b6/pasted-text.txt`;
const BOT = `/Users/me/Library/Application Support/enso-code/agent/sessions/pasted-text/bot-${ID}/19462dd5/pasted-text.txt`;
const WIN = `C:\\Users\\me\\AppData\\Roaming\\enso code\\agent\\sessions\\pasted-text\\${ID}\\0a1b2c3d\\pasted-text.txt`;

describe('pastedTextFileContent', () => {
  it('49,999 字符保持正文，50,000 字符转文件', () => {
    expect(PASTED_TEXT_FILE_MIN_CHARS).toBe(50_000);
    expect(pastedTextFileContent('a'.repeat(49_999))).toBeNull();
    expect(pastedTextFileContent('a'.repeat(50_000))).toBe('a'.repeat(50_000));
  });

  it('CRLF / CR 统一为 \\n 后计数', () => {
    const crlf = `${'a'.repeat(24_999)}\r\n${'b'.repeat(24_999)}`;
    expect(crlf.length).toBe(50_000);
    expect(pastedTextFileContent(crlf)).toBeNull();
    const lines = `${'a'.repeat(24_999)}\r\n${'b'.repeat(25_000)}\r${'c'}`;
    expect(pastedTextFileContent(lines)).toBe(`${'a'.repeat(24_999)}\n${'b'.repeat(25_000)}\nc`);
  });

  it('首尾空白不计入，内容按去空白后的文本保存', () => {
    const padded = `  \n\t${'a'.repeat(49_999)}\n \r\n`;
    expect(pastedTextFileContent(padded)).toBeNull();
    expect(pastedTextFileContent(`\n ${'a'.repeat(50_000)} \n`)).toBe('a'.repeat(50_000));
  });

  it('自定义门槛按传入值判定：低于不触发，等于触发', () => {
    expect(pastedTextFileContent('a'.repeat(1_999), 2_000)).toBeNull();
    expect(pastedTextFileContent('a'.repeat(2_000), 2_000)).toBe('a'.repeat(2_000));
    expect(pastedTextFileContent('a'.repeat(99_999), 100_000)).toBeNull();
    expect(pastedTextFileContent('a'.repeat(100_000), 100_000)).toBe('a'.repeat(100_000));
    // 自定义门槛下同样先归一化再计数
    expect(pastedTextFileContent(`\r\n${'a'.repeat(1_999)}\r\n`, 2_000)).toBeNull();
    expect(pastedTextFileContent(`\r\n${'a'.repeat(2_000)}\r\n`, 2_000)).toBe('a'.repeat(2_000));
  });
});

describe('normalizePastedTextFileMinChars', () => {
  it('缺省与非法值回落 50,000', () => {
    expect(normalizePastedTextFileMinChars(undefined)).toBe(PASTED_TEXT_FILE_MIN_CHARS);
    expect(normalizePastedTextFileMinChars(null)).toBe(PASTED_TEXT_FILE_MIN_CHARS);
    expect(normalizePastedTextFileMinChars('50000')).toBe(PASTED_TEXT_FILE_MIN_CHARS);
    expect(normalizePastedTextFileMinChars(Number.NaN)).toBe(PASTED_TEXT_FILE_MIN_CHARS);
    expect(normalizePastedTextFileMinChars(Number.POSITIVE_INFINITY)).toBe(
      PASTED_TEXT_FILE_MIN_CHARS
    );
    expect(normalizePastedTextFileMinChars(0)).toBe(PASTED_TEXT_FILE_MIN_CHARS);
    expect(normalizePastedTextFileMinChars(-1)).toBe(PASTED_TEXT_FILE_MIN_CHARS);
    expect(normalizePastedTextFileMinChars(50_000.5)).toBe(PASTED_TEXT_FILE_MIN_CHARS);
  });

  it('正整数越界夹到上下限', () => {
    expect(normalizePastedTextFileMinChars(1)).toBe(PASTED_TEXT_FILE_MIN_CHARS_MIN);
    expect(normalizePastedTextFileMinChars(2_000)).toBe(2_000);
    expect(normalizePastedTextFileMinChars(100_000)).toBe(PASTED_TEXT_FILE_MIN_CHARS_MAX);
    expect(normalizePastedTextFileMinChars(999_999)).toBe(PASTED_TEXT_FILE_MIN_CHARS_MAX);
  });
});

describe('parsePastedTextFileMinCharsDraft', () => {
  it('拒绝空白、0、负数、小数和非数字', () => {
    for (const draft of ['', '   ', '0', '-1', '1.5', 'abc', '1e5', '50000px']) {
      expect(parsePastedTextFileMinCharsDraft(draft)).toBeUndefined();
    }
  });

  it('合法整数越界夹到上下限', () => {
    expect(parsePastedTextFileMinCharsDraft(' 50000 ')).toBe(50_000);
    expect(parsePastedTextFileMinCharsDraft('10')).toBe(PASTED_TEXT_FILE_MIN_CHARS_MIN);
    expect(parsePastedTextFileMinCharsDraft('999999')).toBe(PASTED_TEXT_FILE_MIN_CHARS_MAX);
  });
});

describe('splitPastedTextRefs', () => {
  it('含空格的绝对路径整体识别为一个文件段，前后正文保留', () => {
    expect(splitPastedTextRefs(`@${MAC} 请总结，再看 @src/a.ts`)).toEqual([
      { type: 'file', path: MAC },
      { type: 'text', text: ' 请总结，再看 @src/a.ts' },
    ]);
    expect(splitPastedTextRefs(`对比@${BOT}\u00a0和\n@${WIN}`)).toEqual([
      { type: 'text', text: '对比' },
      { type: 'file', path: BOT },
      { type: 'text', text: '\u00a0和\n' },
      { type: 'file', path: WIN },
    ]);
  });

  it('非固定形态的路径不识别', () => {
    for (const text of [
      '@/Users/me/Application Support/pasted-text.txt',
      `@/x/pasted-text/${ID}/d76184b/pasted-text.txt`,
      `@/x/pasted-text/not-a-uuid/d76184b6/pasted-text.txt`,
      `/x/pasted-text/${ID}/d76184b6/pasted-text.txt`,
      `@relative/pasted-text/${ID}/d76184b6/pasted-text.txt`,
      `@/a\n/b/pasted-text/${ID}/d76184b6/pasted-text.txt`,
    ]) {
      expect(splitPastedTextRefs(text)).toEqual([{ type: 'text', text }]);
    }
  });

  it('stripPastedTextRefs 剥掉引用只留正文', () => {
    expect(stripPastedTextRefs(`@${MAC} 请总结这份日志`)).toBe(' 请总结这份日志');
    expect(stripPastedTextRefs(`@${MAC}\u00a0`).trim()).toBe('');
  });
});
