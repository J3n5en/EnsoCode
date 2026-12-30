/**
 * 选中文本引用块的 wire 形态（发给模型的上下文）：
 *   <quote>\n正文\n</quote>
 *   <quote truncated="true" original-lines="N">\n前若干行\n</quote>
 *   <quote side-question-id="uuid" side-question-title="标题">\n正文\n</quote>
 * 界面一律解析后渲染，标签不得原样展示；正文里的 </quote> 转义为 <\/quote>。
 */
export interface QuoteBlock {
  text: string;
  /** 有值 = 已截断，原文总行数 */
  originalLines?: number;
  /** 源自支线提问的引用块：在主对话里渲染为可点击跳回对应支线的胶囊 */
  sideQuestionId?: string;
  sideQuestionTitle?: string;
}

export const INLINE_QUOTE_REF =
  /<quote((?: (?:truncated="true"|original-lines="\d+"|side-question-id="[^"\n]+"|side-question-title="[^"\n]*"))*)>\n([\s\S]*?)\n<\/quote>/g;

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/[\r\n]+/g, ' ');
}

function unescapeAttr(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

export function formatQuoteBlock(quote: QuoteBlock): string {
  const attrs: string[] = [];
  if (quote.originalLines) {
    attrs.push('truncated="true"', `original-lines="${quote.originalLines}"`);
  }
  if (quote.sideQuestionId?.trim()) {
    attrs.push(`side-question-id="${escapeAttr(quote.sideQuestionId.trim())}"`);
    if (quote.sideQuestionTitle?.trim()) {
      attrs.push(`side-question-title="${escapeAttr(quote.sideQuestionTitle.trim())}"`);
    }
  }
  const attrStr = attrs.length > 0 ? ` ${attrs.join(' ')}` : '';
  return `<quote${attrStr}>\n${quote.text.replace(/<\/quote>/g, '<\\/quote>')}\n</quote>`;
}

export function quoteFromMatch(match: RegExpMatchArray): QuoteBlock {
  const attrStr = match[1] ?? '';
  const text = match[2].replace(/<\\\/quote>/g, '</quote>');
  const originalLinesMatch = /original-lines="(\d+)"/.exec(attrStr);
  const sideQuestionIdMatch = /side-question-id="([^"\n]+)"/.exec(attrStr);
  const sideQuestionTitleMatch = /side-question-title="([^"\n]*)"/.exec(attrStr);
  return {
    text,
    ...(originalLinesMatch ? { originalLines: Number(originalLinesMatch[1]) } : {}),
    ...(sideQuestionIdMatch ? { sideQuestionId: unescapeAttr(sideQuestionIdMatch[1]) } : {}),
    ...(sideQuestionTitleMatch
      ? { sideQuestionTitle: unescapeAttr(sideQuestionTitleMatch[1]) }
      : {}),
  };
}

export function hasQuoteBlock(text: string): boolean {
  return text.search(INLINE_QUOTE_REF) >= 0;
}

/** 引用块 → Markdown 引用（复制 / 纯文本展示） */
export function quotesAsMarkdown(text: string): string {
  if (!text.includes('<quote')) return text;
  return text.replace(INLINE_QUOTE_REF, (...args) => {
    const quote = quoteFromMatch(args as unknown as RegExpMatchArray);
    const header = quote.sideQuestionId
      ? `Side question (conversation ${quote.sideQuestionId}): ${quote.sideQuestionTitle || 'Side Question'}\n\n`
      : '';
    const body = `${header}${quote.text}`.replace(/^/gm, '> ');
    return quote.originalLines ? `${body}\n> …` : body;
  });
}

/** 标题用：去掉引用块；只剩引用时退回引用正文 */
export function withoutQuoteBlocks(text: string): string {
  const rest = text.replace(INLINE_QUOTE_REF, '').trim();
  if (rest) return rest;
  return [...text.matchAll(INLINE_QUOTE_REF)].map((m) => quoteFromMatch(m).text).join('\n');
}
