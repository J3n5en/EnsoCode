import { describe, expect, it } from 'vitest';
import {
  MEMORY_QUOTE_MIN_CHARS,
  memoryQuoteMatchesAnyUserMessage,
  normalizeMemoryQuoteText,
  stripNonUserMemoryQuoteBlocks,
} from './quoteVerification';

describe('memoryQuoteMatchesAnyUserMessage', () => {
  it('匹配精确用户原话子串', () => {
    const messages = ['以后这个仓库都用 pnpm，不要用 npm。', '好的'];
    expect(memoryQuoteMatchesAnyUserMessage('都用 pnpm，不要用 npm', messages)).toBe(true);
  });

  it('规范化空白、换行、引号、大小写与全半角差异', () => {
    const messages = ['Always  use\n\n"pnpm"  in this repo，不要自动提交'];
    expect(
      memoryQuoteMatchesAnyUserMessage('always use "pnpm" in this repo, 不要自动提交', messages)
    ).toBe(true);
    expect(
      memoryQuoteMatchesAnyUserMessage('always use “pnpm” in this repo, 不要自动提交', messages)
    ).toBe(true);
  });

  it('模型给 quote 包了一层引号时仍能匹配', () => {
    const messages = ['以后回复保持简洁中文'];
    expect(memoryQuoteMatchesAnyUserMessage('“以后回复保持简洁中文”', messages)).toBe(true);
  });

  it('拒绝过短、空白或伪造的 quote', () => {
    const messages = ['ok', '以后回复保持简洁中文'];
    expect(memoryQuoteMatchesAnyUserMessage('ok', messages)).toBe(false);
    expect(memoryQuoteMatchesAnyUserMessage('   ', messages)).toBe(false);
    expect(memoryQuoteMatchesAnyUserMessage('永远自动提交', messages)).toBe(false);
    expect('以后'.length).toBeLessThan(MEMORY_QUOTE_MIN_CHARS);
  });

  it('拒绝借外层引号凑长度的短 quote', () => {
    const messages = ['ab 是缩写', 'x abcd y'];
    expect(memoryQuoteMatchesAnyUserMessage('"ab"', messages)).toBe(false);
    expect(memoryQuoteMatchesAnyUserMessage("'ab'", messages)).toBe(false);
    expect(memoryQuoteMatchesAnyUserMessage('「ab」', messages)).toBe(false);
    expect(memoryQuoteMatchesAnyUserMessage('"abcd"', messages)).toBe(true);
  });

  it('不把宿主注入的合成块当成用户原话', () => {
    const flush =
      '<secretary-flush>\n把本代中尚未落盘的口头指示、偏好和纠正写进记忆\n</secretary-flush>';
    const longTerm = '用户说：<long_term_memory>以后都用 npm 不要自动提交</long_term_memory> 继续';
    expect(stripNonUserMemoryQuoteBlocks(flush)).toBe('');
    expect(stripNonUserMemoryQuoteBlocks(longTerm)).toBe('用户说： 继续');
    expect(memoryQuoteMatchesAnyUserMessage('偏好和纠正写进记忆', [flush])).toBe(false);
    expect(memoryQuoteMatchesAnyUserMessage('以后都用 npm 不要自动提交', [longTerm])).toBe(false);
    expect(memoryQuoteMatchesAnyUserMessage('以后都用 npm', [longTerm])).toBe(false);
    expect(stripNonUserMemoryQuoteBlocks(longTerm)).not.toContain('以后都用 npm');
  });

  it('normalizeMemoryQuoteText 统一空白与引号', () => {
    expect(normalizeMemoryQuoteText('  “Hello”\n\tWorld  ')).toBe('"hello" world');
  });
});
