import { describe, expect, it } from 'vitest';
import {
  isNoOutputReply,
  NO_OUTPUT_PROMPT_INSTRUCTION,
  NO_OUTPUT_SENTINEL,
} from './noOutputSentinel';

describe('noOutputSentinel', () => {
  it('exports the canonical sentinel and prompt instruction', () => {
    expect(NO_OUTPUT_SENTINEL).toBe('(no output)');
    expect(NO_OUTPUT_PROMPT_INSTRUCTION).toContain(NO_OUTPUT_SENTINEL);
  });

  it.each([
    '(no output)',
    'no output',
    'NO OUTPUT',
    'No   Output.',
    'nothing to report',
    'Nothing to report.',
    '(nothing to report)',
    '无输出',
    '无输出。',
    '（无输出）',
    '無輸出',
    '（無輸出。）',
    '没有输出',
    '没有输出。',
    '沒有輸出',
    '沒有輸出。',
    '无内容',
    '【无内容】',
    '無內容',
    '出力なし',
    '「出力なし。」',
    '『出力なし』',
  ])('matches multilingual sentinel: %s', (reply) => {
    expect(isNoOutputReply(reply)).toBe(true);
  });

  it.each([
    '   (no output)   ',
    '\n\t (no output) \n',
    '\ufeff\u200b(no output)\u200b',
    '[no output]',
    '【无输出】',
    '"(no output)"',
    "'(no output)'",
    '“无输出”',
    '‘nothing to report’',
    '**(no output)**',
    '*(no output)*',
    '__(no output)__',
    '_(no output)_',
    '***(no output)***',
    '**(no output).**',
    '**(no output.)**',
    '*(nothing to report)*。',
    '`(no output)`',
    '`no output`.',
    '```\n(no output)\n```',
    '```text\n出力なし。\n```',
    '```(no output)```',
    '> (no output)',
    '(((no output)))',
    '<no output>',
    '《無輸出》',
    '( no output )',
  ])(
    'tolerates whitespace, wrappers, markdown formatting, and trailing punctuation: %s',
    (reply) => {
      expect(isNoOutputReply(reply)).toBe(true);
    }
  );

  it.each([
    '',
    '   ',
    '\n\t',
    'There is no output from tests because build failed',
    '无输出，但是磁盘快满了',
    '無輸出，但 CI 失敗了',
    '没有输出，请检查日志',
    '出力なしですが、エラーが発生しました',
    '(no output) except PR #42 failed',
    'no output\nFound 1 warning',
    'Found 1 warning\n(no output)',
    'The command returned (no output).',
    'Nothing to report on PR #1, but deploy stalled',
    '```\n(no output)\n```\nDetails: disk at 95%',
    '```\n(no output)\n```\nwarning\n```\n(no output)\n```',
    '`no output` and `more`',
    '(no output) and (no output)',
    '**no output** extra',
    '(no output',
    'no output)',
    '<secretary-silent/>',
    'All checks passed',
    '一切正常',
  ])('strictly rejects non-sentinel or substantive replies: %s', (reply) => {
    expect(isNoOutputReply(reply)).toBe(false);
  });

  it('handles non-string inputs safely at runtime', () => {
    expect(isNoOutputReply(null as unknown as string)).toBe(false);
    expect(isNoOutputReply(undefined as unknown as string)).toBe(false);
  });
});
