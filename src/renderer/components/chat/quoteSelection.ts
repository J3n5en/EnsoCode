import type { QuoteSegment } from './mentionComposer';

/** 超过即截断：约两屏代码，足够追问一段；更长的整段内容应走粘贴（≥5 万字转附件）或 @文件 */
export const QUOTE_MAX_LINES = 200;
/** 单行超长（压缩 JSON 等）的兜底上限 */
export const QUOTE_MAX_CHARS = 20_000;
const PREVIEW_LINES = 3;

const FENCE_LINE = /^```/gm;
const FENCE = /^```/;

/** 引用的行数：代码块按代码行计，包裹的围栏行不算 */
export function quoteLineCount(text: string): number {
  return text.split('\n').filter((line) => !FENCE.test(line)).length;
}

/** 输入框引用与剪贴板「复制引用」共用同一份文本规范化与截断规则。 */
export function buildQuoteSegment(raw: string): QuoteSegment | null {
  const text = raw.replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '');
  if (!text.trim()) return null;
  const lines = text.split('\n');
  const total = quoteLineCount(text);
  if (total <= QUOTE_MAX_LINES && text.length <= QUOTE_MAX_CHARS) {
    return { type: 'quote', text };
  }
  let end = 0;
  for (let count = 0; end < lines.length; end++) {
    if (!FENCE.test(lines[end]) && ++count > QUOTE_MAX_LINES) break;
  }
  let kept = lines.slice(0, end).join('\n').slice(0, QUOTE_MAX_CHARS);
  // 截断切开了代码围栏就补上收尾，不让后面的正文被吞进代码块
  if ((kept.match(FENCE_LINE)?.length ?? 0) % 2 === 1) kept += '\n```';
  return { type: 'quote', text: kept, originalLines: total };
}

/** 引用正文 → Markdown 引用块：每行加 `> `，空行写 `>`，代码围栏行同样前缀 `> ` */
export function formatQuoteMarkdown(text: string): string {
  return text
    .split('\n')
    .map((line) => (line.length === 0 ? '>' : `> ${line}`))
    .join('\n');
}

const QUOTE_HTML_MARKER = /data-enso-quote/i;
const QUOTE_HTML_ELEMENT =
  /^<div\b([^>]*\bdata-enso-quote=(?:"1"|'1')[^>]*)>\s*<pre(?:\s[^>]*)?>([\s\S]*?)<\/pre>\s*<\/div>$/i;
const QUOTE_HTML_ORIGINAL_LINES = /\bdata-original-lines=(?:"(\d+)"|'(\d+)')/i;
const START_FRAGMENT = '<!--StartFragment-->';
const END_FRAGMENT = '<!--EndFragment-->';
const HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': '\u00a0',
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function unescapeHtml(text: string): string {
  return text.replace(
    /&(?:amp|lt|gt|quot|#39|nbsp);/g,
    (entity) => HTML_ENTITIES[entity] ?? entity
  );
}

function unwrapClipboardHtml(html: string): string {
  let inner = html.trim();
  const start = inner.indexOf(START_FRAGMENT);
  if (start !== -1) {
    const end = inner.indexOf(END_FRAGMENT, start + START_FRAGMENT.length);
    if (end !== -1) inner = inner.slice(start + START_FRAGMENT.length, end).trim();
  }
  inner = inner
    .replace(/^<!doctype\b[^>]*>\s*/i, '')
    .replace(/^<html\b[^>]*>\s*/i, '')
    .replace(/\s*<\/html>$/i, '')
    .replace(/^<head\b[^>]*>[\s\S]*?<\/head>\s*/i, '')
    .replace(/^<body\b[^>]*>\s*/i, '')
    .replace(/\s*<\/body>$/i, '');
  while (/^<meta\b[^>]*>\s*/i.test(inner)) {
    inner = inner.replace(/^<meta\b[^>]*>\s*/i, '');
  }
  return inner.trim();
}

/** 引用 + 截断元数据 → 带内部标记的 text/html（正文 HTML 转义，不产生可执行标签） */
export function encodeQuoteHtml(quote: { text: string; originalLines?: number }): string {
  const floored = quote.originalLines !== undefined ? Math.floor(quote.originalLines) : 0;
  const original =
    Number.isSafeInteger(floored) && floored > 0 ? ` data-original-lines="${floored}"` : '';
  return `<div data-enso-quote="1"${original}><pre>${escapeHtml(quote.text)}</pre></div>`;
}

/** text/html → 带内部标记的引用数据；只认整段内部标记，外部普通 HTML 或夹带正文返回 null */
export function decodeQuoteHtml(html: string): { text: string; originalLines?: number } | null {
  if (!QUOTE_HTML_MARKER.test(html)) return null;
  const match = QUOTE_HTML_ELEMENT.exec(unwrapClipboardHtml(html));
  if (!match || match[2].includes('<')) return null;
  const lines = QUOTE_HTML_ORIGINAL_LINES.exec(match[1]);
  const parsed = lines ? Number(lines[1] ?? lines[2]) : 0;
  const originalLines = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  return {
    text: unescapeHtml(match[2]),
    ...(originalLines > 0 ? { originalLines } : {}),
  };
}

/** 粘贴回输入框：按内部标记解析文本，再走 buildQuoteSegment 统一截断 / 围栏校验 */
export function quoteFromClipboardHtml(html: string): QuoteSegment | null {
  const decoded = decodeQuoteHtml(html);
  if (!decoded) return null;
  const segment = buildQuoteSegment(decoded.text);
  if (!segment) return null;
  const keptLines = quoteLineCount(segment.text);
  const normalizedDecoded = decoded.text.replace(/\r\n?/g, '\n');
  const atTruncationLimit =
    segment.originalLines !== undefined ||
    quoteLineCount(normalizedDecoded) >= QUOTE_MAX_LINES ||
    normalizedDecoded.length >= QUOTE_MAX_CHARS;
  if (!atTruncationLimit) return segment;
  const originalLines = Math.max(segment.originalLines ?? 0, decoded.originalLines ?? 0);
  if (originalLines > keptLines) return { ...segment, originalLines };
  if (
    normalizedDecoded.length >= QUOTE_MAX_CHARS &&
    originalLines >= keptLines &&
    originalLines > 0
  )
    return { ...segment, originalLines };
  return segment;
}

export function quotePreview(text: string): { preview: string; clipped: boolean } {
  const lines = text.split('\n');
  if (lines.length <= PREVIEW_LINES) return { preview: text, clipped: false };
  return { preview: lines.slice(0, PREVIEW_LINES).join('\n'), clipped: true };
}

/** 引用正文按代码围栏切段，气泡里代码段按代码块样式渲染 */
export function splitQuoteFences(
  text: string
): ({ type: 'text'; text: string } | { type: 'code'; code: string })[] {
  const parts: ({ type: 'text'; text: string } | { type: 'code'; code: string })[] = [];
  let cursor = 0;
  for (const match of text.matchAll(/^```[^\n]*\n([\s\S]*?)\n?^```[ \t]*$/gm)) {
    const before = text.slice(cursor, match.index).replace(/^\n|\n$/g, '');
    if (before) parts.push({ type: 'text', text: before });
    parts.push({ type: 'code', code: match[1] });
    cursor = match.index + match[0].length;
  }
  const rest = text.slice(cursor).replace(/^\n/, '');
  if (rest || parts.length === 0) parts.push({ type: 'text', text: rest });
  return parts;
}

const CODE_BLOCK = '[data-enso="code-block"]';
/** 消息行里的界面元素（模型抬头、悬停操作条）：拖选越界时不进引用 */
const SKIP = '[data-quote-skip]';
const BLOCK_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'UL',
  'OL',
  'TR',
  'TABLE',
  'BLOCKQUOTE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'PRE',
]);

function elementOf(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

function fence(code: string, language: string | undefined): string {
  return `\`\`\`${language ?? ''}\n${code.replace(/\n+$/, '')}\n\`\`\``;
}

/** 片段里含代码块时自己拼文本：代码块转围栏，按钮等控件跳过，块级元素断行 */
function fragmentText(node: Node): string {
  if (node.nodeType === 3) return node.textContent ?? '';
  if (!(node.nodeType === 1 || node.nodeType === 11)) return '';
  const element = node.nodeType === 1 ? (node as Element) : null;
  if (element?.tagName === 'BUTTON' || element?.matches(SKIP)) return '';
  if (element?.tagName === 'BR') return '\n';
  if (element?.matches(CODE_BLOCK)) {
    const code = element.querySelector('pre')?.textContent ?? element.textContent ?? '';
    return `\n${fence(code, element.getAttribute('data-language') ?? undefined)}\n`;
  }
  const inner = [...node.childNodes].map(fragmentText).join('');
  return element && BLOCK_TAGS.has(element.tagName) ? `${inner}\n` : inner;
}

function selectionRow(selection: Selection | null, container: Element): Element | null {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const anchor = elementOf(selection.anchorNode);
  const focus = elementOf(selection.focusNode);
  if (!anchor || !focus || !container.contains(anchor) || !container.contains(focus)) return null;
  const row = anchor.closest('[data-nav-key]');
  if (!row || row !== focus.closest('[data-nav-key]')) return null;
  return row;
}

/** 选区所在消息行的 key，用于区分不同消息里相同的选中文本 */
export function selectionRowKey(selection: Selection | null, container: Element): string | null {
  return selectionRow(selection, container)?.getAttribute('data-nav-key') ?? null;
}

/**
 * 当前选区 → 引用原文。只认时间线内、同一条消息内的非空选区：
 * 跨消息会把工具行、时间戳等界面元素一起带进来，且无法说明出处，不支持。
 */
export function selectionQuoteText(selection: Selection | null, container: Element): string | null {
  if (!selection || !selectionRow(selection, container)) return null;
  const plain = selection.toString();
  if (!plain.trim()) return null;
  const range = selection.getRangeAt(0);
  const common = elementOf(range.commonAncestorContainer);
  if (common?.closest(SKIP)) return null;
  const codeBlock = common?.closest(CODE_BLOCK);
  const text = codeBlock
    ? fence(plain, codeBlock.getAttribute('data-language') ?? undefined)
    : (() => {
        const fragment = range.cloneContents();
        if (!fragment.querySelector(`${CODE_BLOCK}, ${SKIP}`)) return plain;
        return fragmentText(fragment)
          .replace(/\n{3,}/g, '\n\n')
          .trim();
      })();
  if (!text.trim()) return null;
  return text;
}

export interface QuoteAnchorRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

const EDGE = 8;
const GAP = 6;

/**
 * 浮动按钮位置（fixed 坐标）：桌面放选区上方居中，放不下翻到下方；
 * 窄屏系统选择菜单在选区上方，按钮优先放下方。会盖住 obstacles（消息操作行等）时
 * 先换到另一侧，再往障碍物旁边让开，再贴到选区左右；都不行才退回默认位置。始终在视口内。
 */
export function quoteButtonPosition(
  rect: QuoteAnchorRect,
  viewport: { width: number; height: number },
  size: { width: number; height: number },
  mobile: boolean,
  obstacles: QuoteAnchorRect[] = []
): { top: number; left: number } {
  const clamp = (value: number, max: number) => Math.min(Math.max(EDGE, value), max);
  const width = Math.min(size.width, Math.max(0, viewport.width - EDGE * 2));
  const height = Math.min(size.height, Math.max(0, viewport.height - EDGE * 2));
  const maxTop = Math.max(EDGE, viewport.height - height - EDGE);
  const maxLeft = Math.max(EDGE, viewport.width - width - EDGE);
  const above = rect.top - height - GAP;
  const below = rect.bottom + GAP;
  const center = clamp((rect.left + rect.right) / 2 - width / 2, maxLeft);
  const tops = (mobile ? [below, above] : [above, below]).filter(
    (top) => top >= EDGE && top <= maxTop
  );
  const blocker = (top: number, left: number) =>
    obstacles.find(
      (o) => left < o.right && left + width > o.left && top < o.bottom && top + height > o.top
    );
  const candidates: { top: number; left: number }[] = tops.map((top) => ({ top, left: center }));
  for (const top of tops) {
    const hit = blocker(top, center);
    if (hit) candidates.push({ top, left: hit.right + GAP }, { top, left: hit.left - width - GAP });
  }
  const middle = clamp((rect.top + rect.bottom) / 2 - height / 2, maxTop);
  candidates.push(
    { top: middle, left: rect.right + GAP },
    { top: middle, left: rect.left - width - GAP }
  );
  const fits = ({ top, left }: { top: number; left: number }) =>
    top >= EDGE && top <= maxTop && left >= EDGE && left <= maxLeft && !blocker(top, left);
  const found = candidates.find(fits);
  if (found) return found;
  return { top: clamp(mobile || above < EDGE ? below : above, maxTop), left: center };
}
