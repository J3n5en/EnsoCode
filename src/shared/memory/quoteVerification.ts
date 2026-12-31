/**
 * user_stated 记忆写入前的用户原话引用校验（纯函数，Main / 单测共用）。
 *
 * 规则：quote 必须是某条真实用户消息的连续子串（规范化空白、引号、大小写与全半角后）。
 * 宿主注入的合成块（长期记忆、秘书 flush/brief/同事消息）不算用户原话。
 */

export const MEMORY_QUOTE_MIN_CHARS = 4;

const SYNTHETIC_USER_BLOCKS: readonly RegExp[] = [
  /<long_term_memory>[\s\S]*?(?:<\/long_term_memory>|$)/gi,
  /<secretary-flush>[\s\S]*?(?:<\/secretary-flush>|$)/gi,
  /<secretary-brief>[\s\S]*?(?:<\/secretary-brief>|$)/gi,
  /<secretary-message>[\s\S]*?(?:<\/secretary-message>|$)/gi,
];

/** 去掉宿主注入的非用户原话块；若整条消息只剩合成块则返回空串 */
export function stripNonUserMemoryQuoteBlocks(text: string): string {
  let out = text;
  for (const re of SYNTHETIC_USER_BLOCKS) out = out.replace(re, ' ');
  return out.replace(/[ \t]{2,}/g, ' ').trim();
}

/** 规范化用于子串比较：全半角、引号、零宽字符、空白与大小写差异不应导致合法引用失败 */
export function normalizeMemoryQuoteText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u3000\s]+/g, ' ')
    .replace(/\s*([,.;:!?])\s*/g, '$1')
    .trim()
    .toLowerCase();
}

function quoteVariants(normalizedQuote: string): string[] {
  const variants = new Set<string>([normalizedQuote]);
  const content = quoteContent(normalizedQuote);
  if (content !== normalizedQuote) variants.add(content);
  return [...variants];
}

function quoteContent(normalizedQuote: string): string {
  const first = normalizedQuote[0];
  const last = normalizedQuote.at(-1);
  const wrapped =
    normalizedQuote.length >= 2 &&
    ((first === '"' && last === '"') ||
      (first === "'" && last === "'") ||
      (first === '「' && last === '」') ||
      (first === '『' && last === '』'));
  if (wrapped) {
    const inner = normalizedQuote.slice(1, -1).trim();
    if (inner) return inner;
  }
  return normalizedQuote;
}

const compactLength = (text: string): number => text.replace(/\s+/g, '').length;

/** 去掉外层引号后仍需至少 4 个非空白字符，避免借引号凑长度 */
export function memoryQuoteHasMinimumLength(quote: string): boolean {
  const normalizedQuote = normalizeMemoryQuoteText(quote);
  if (!normalizedQuote) return false;
  return compactLength(quoteContent(normalizedQuote)) >= MEMORY_QUOTE_MIN_CHARS;
}

/**
 * 判断 quote 是否可匹配任意一条（已确认是用户角色的）消息。
 * 过短或规范化后为空的 quote 一律视为无效，避免单字/空白蒙混过关。
 */
export function memoryQuoteMatchesAnyUserMessage(
  quote: string,
  userMessages: readonly string[]
): boolean {
  const normalizedQuote = normalizeMemoryQuoteText(quote);
  if (!normalizedQuote) return false;
  if (compactLength(quoteContent(normalizedQuote)) < MEMORY_QUOTE_MIN_CHARS) return false;
  const variants = quoteVariants(normalizedQuote);

  for (const rawMessage of userMessages) {
    const message = stripNonUserMemoryQuoteBlocks(rawMessage);
    if (!message) continue;
    const normalizedMessage = normalizeMemoryQuoteText(message);
    if (!normalizedMessage) continue;
    if (variants.some((variant) => normalizedMessage.includes(variant))) return true;
  }
  return false;
}
