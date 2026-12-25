import { describe, expect, it } from 'vitest';
import { wrapText } from './posterCanvas';

/** 每个字符宽 1 */
const ctx = {
  measureText: (text: string) => ({ width: Array.from(text).length }) as TextMetrics,
};
const wrap = (text: string, width: number, lines = 9) => wrapText(ctx, text, width, lines);

describe('wrapText', () => {
  it('moves whole words, project names and times to the next line', () => {
    expect(wrap('《04:59 还在改 enso-code》', 14)).toEqual(['《04:59 还在改', 'enso-code》']);
    expect(wrap('中文逐字换行', 4)).toEqual(['中文逐字', '换行']);
  });

  it('breaks inside a word only when it cannot fit on a line of its own', () => {
    expect(wrap('abcdefgh', 3)).toEqual(['abc', 'def', 'gh']);
  });

  it('never starts a line with closing punctuation', () => {
    expect(wrap('一二三。四', 3)).toEqual(['一二三。', '四']);
    expect(wrap('一二三」。四', 3)).toEqual(['一二三」。', '四']);
  });

  it('marks text that did not fit, and only then', () => {
    expect(wrap('一二三四五六七', 3, 2)).toEqual(['一二三', '四五…']);
    expect(wrap('一二三四五六', 3, 2)).toEqual(['一二三', '四五六']);
    expect(wrap('', 3, 2)).toEqual([]);
  });
});
