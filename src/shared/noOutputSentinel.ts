/**
 * Multilingual sentinel for background patrols, scheduled checks, and bot cron routines
 * indicating that nothing requires the user's attention.
 */
export const NO_OUTPUT_SENTINEL = '(no output)';

export const NO_OUTPUT_PROMPT_INSTRUCTION = `If nothing requires the user's attention, reply strictly with ${NO_OUTPUT_SENTINEL} and nothing else.`;

/** 逐条附在定时 / 停滞条目末尾的写法 */
export const NO_OUTPUT_ITEM_SUFFIX = ` · ${NO_OUTPUT_PROMPT_INSTRUCTION}`;

/** 这句只写给模型：界面把回传画成卡片时去掉 */
export function stripNoOutputInstruction(text: string): string {
  return text.replaceAll(NO_OUTPUT_ITEM_SUFFIX, '');
}

const NO_OUTPUT_PHRASES: ReadonlySet<string> = new Set([
  'no output',
  'nothing to report',
  '无输出',
  '無輸出',
  '没有输出',
  '沒有輸出',
  '无内容',
  '無內容',
  '出力なし',
]);

const INVISIBLE_RE = /(?:\u200b|\u200c|\u200d|\u2060|\ufeff)/gu;
const FENCED_CODE_RE = /^```[^\n`]*\r?\n([\s\S]*?)\r?\n```$/u;
const INLINE_TRIPLE_CODE_RE = /^```([^`]+)```$/u;
const BLOCKQUOTE_SINGLE_LINE_RE = /^>\s+/u;
const TRAILING_PERIOD_RE = /[.。．]+$/u;
const HORIZONTAL_SPACE_RE = /[ \t\u3000]+/gu;

const WRAPPERS: readonly [open: string, close: string][] = [
  ['***', '***'],
  ['___', '___'],
  ['**', '**'],
  ['__', '__'],
  ['~~', '~~'],
  ['*', '*'],
  ['_', '_'],
  ['`', '`'],
  ['(', ')'],
  ['（', '）'],
  ['[', ']'],
  ['【', '】'],
  ['「', '」'],
  ['『', '』'],
  ['〈', '〉'],
  ['《', '》'],
  ['<', '>'],
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['‘', '’'],
];

const MAX_PEEL_DEPTH = 16;

function unwrapSingleFencedBlock(text: string): string {
  const fenced = FENCED_CODE_RE.exec(text);
  if (fenced && !fenced[1].includes('```')) return fenced[1].trim();
  const inline = INLINE_TRIPLE_CODE_RE.exec(text);
  if (inline) return inline[1].trim();
  return text;
}

/**
 * Returns true strictly when the entire reply is a multilingual "no output / nothing to report"
 * sentinel, tolerating surrounding whitespace, parentheses, brackets, quotes, markdown
 * emphasis/code wrappers, and trailing period/full-stop.
 * Any reply containing substantive content returns false.
 */
export function isNoOutputReply(text: string): boolean {
  if (typeof text !== 'string') return false;
  let current = text.replace(INVISIBLE_RE, '').trim();
  if (!current) return false;

  current = unwrapSingleFencedBlock(current);
  if (!current) return false;

  for (let depth = 0; depth < MAX_PEEL_DEPTH; depth += 1) {
    const before = current;
    current = current.trim();
    if (!current.includes('\n') && BLOCKQUOTE_SINGLE_LINE_RE.test(current)) {
      current = current.replace(BLOCKQUOTE_SINGLE_LINE_RE, '').trim();
    }
    if (TRAILING_PERIOD_RE.test(current)) {
      current = current.replace(TRAILING_PERIOD_RE, '').trim();
    }
    for (const [open, close] of WRAPPERS) {
      if (
        current.length > open.length + close.length &&
        current.startsWith(open) &&
        current.endsWith(close)
      ) {
        const inner = current.slice(open.length, current.length - close.length);
        if (open === '`' && inner.includes('`')) continue;
        current = inner.trim();
        break;
      }
    }
    if (current === before) break;
  }

  const normalized = current.replace(HORIZONTAL_SPACE_RE, ' ').trim().toLowerCase();
  return NO_OUTPUT_PHRASES.has(normalized);
}
