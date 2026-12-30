/**
 * 轻量 HTML 开始标签词法扫描器（参考 Kettu artifact-source 思路）：
 * 在渲染前给每个 HTML 开始标签注入源码 UTF-16 偏移量 `data-enso-src="<offset>"`，
 * 让查看器里的元素点选 / 拖拽框选直接锚定回准确源码位置与行号，不依赖脆弱的 CSS selector。
 */

export const ARTIFACT_SOURCE_ATTR = 'data-enso-src';

const RAW_TEXT_TAGS = new Map(
  ['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript'].map(
    (name) => [name, new RegExp(`</${name}[\\s/>]`, 'gi')]
  )
);

const SKIP_INJECT_TAGS = new Set(['html', 'head', 'meta', 'link', 'title', 'style', 'script']);

export interface HtmlStartTag {
  /** `<` 在源码中的 UTF-16 偏移 */
  start: number;
  /** `>` 之后的偏移 */
  end: number;
  /** 小写标签名 */
  name: string;
  /** 标签名结束偏移（在此处注入 data-enso-src 最安全） */
  nameEnd: number;
  /** 1-based 源码行号 */
  line: number;
}

function isSpace(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
}

function isLetter(c: number): boolean {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}

function skipTagAttributes(html: string, from: number): number {
  const n = html.length;
  let i = from;
  while (i < n) {
    const c = html.charCodeAt(i);
    if (c === 0x3e) return i + 1;
    if (c === 0x22 || c === 0x27) {
      const close = html.indexOf(html.charAt(i), i + 1);
      if (close < 0) return -1;
      i = close + 1;
      continue;
    }
    i += 1;
  }
  return -1;
}

/** 遍历 HTML 源码里的所有开始标签（跳过注释、DOCTYPE 与 raw-text 块） */
export function scanHtmlStartTags(html: string): HtmlStartTag[] {
  const tags: HtmlStartTag[] = [];
  const n = html.length;
  let i = 0;
  let line = 1;
  const countLines = (from: number, to: number): void => {
    for (let k = from; k < to; k += 1) {
      if (html.charCodeAt(k) === 0x0a) line += 1;
    }
  };
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    countLines(i, lt);
    i = lt;
    if (html.startsWith('<!--', i)) {
      const close = html.indexOf('-->', i + 4);
      const next = close < 0 ? n : close + 3;
      countLines(i, next);
      i = next;
      continue;
    }
    if (html.startsWith('<!', i) || html.startsWith('<?', i)) {
      const close = html.indexOf('>', i + 2);
      const next = close < 0 ? n : close + 1;
      countLines(i, next);
      i = next;
      continue;
    }
    if (i + 1 < n && html.charCodeAt(i + 1) === 0x2f) {
      const close = html.indexOf('>', i + 2);
      const next = close < 0 ? n : close + 1;
      countLines(i, next);
      i = next;
      continue;
    }
    if (i + 1 >= n || !isLetter(html.charCodeAt(i + 1))) {
      i += 1;
      continue;
    }
    let nameEnd = i + 2;
    while (
      nameEnd < n &&
      !isSpace(html.charCodeAt(nameEnd)) &&
      html.charCodeAt(nameEnd) !== 0x3e &&
      html.charCodeAt(nameEnd) !== 0x2f
    ) {
      nameEnd += 1;
    }
    const name = html.slice(i + 1, nameEnd).toLowerCase();
    const tagEnd = skipTagAttributes(html, nameEnd);
    if (tagEnd < 0) break;
    tags.push({ start: i, end: tagEnd, name, nameEnd, line });
    countLines(i, tagEnd);
    i = tagEnd;
    const rawClose = RAW_TEXT_TAGS.get(name);
    if (rawClose) {
      rawClose.lastIndex = i;
      const match = rawClose.exec(html);
      const next = match ? match.index : n;
      countLines(i, next);
      i = next;
    }
  }
  return tags;
}

/** 在不改语义的前提下给可见元素开始标签注入 data-enso-src 偏移属性 */
export function injectArtifactSourceOffsets(html: string): string {
  const tags = scanHtmlStartTags(html);
  if (tags.length === 0) return html;
  const chunks: string[] = [];
  let cursor = 0;
  for (const tag of tags) {
    if (SKIP_INJECT_TAGS.has(tag.name)) continue;
    // 已有 data-enso-src 就不重复注入
    const head = html.slice(tag.nameEnd, tag.end);
    if (head.includes(ARTIFACT_SOURCE_ATTR)) continue;
    chunks.push(html.slice(cursor, tag.nameEnd));
    chunks.push(` ${ARTIFACT_SOURCE_ATTR}="${tag.start}"`);
    cursor = tag.nameEnd;
  }
  if (cursor === 0) return html;
  chunks.push(html.slice(cursor));
  return chunks.join('');
}

export function lineNumberAtOffset(text: string, offset: number): number {
  const end = Math.min(text.length, Math.max(0, offset));
  let line = 1;
  for (let i = 0; i < end; i += 1) {
    if (text.charCodeAt(i) === 0x0a) line += 1;
  }
  return line;
}

/** 产物改版后重新核验 HTML 元素锚点：原偏移命中同类标签则直接保留，否则尝试按标签+文本重定位 */
export function reconcileHtmlElementOffset(
  html: string,
  params: { tagName: string; sourceOffset?: number; quote?: string }
): { found: true; sourceOffset: number; sourceLine: number } | { found: false } {
  const tags = scanHtmlStartTags(html);
  const targetTag = params.tagName.toLowerCase();
  if (params.sourceOffset !== undefined) {
    const exact = tags.find((tag) => tag.start === params.sourceOffset && tag.name === targetTag);
    if (exact) {
      return { found: true, sourceOffset: exact.start, sourceLine: exact.line };
    }
  }
  const needle = params.quote?.trim();
  if (needle && needle.length >= 3) {
    const snippet = needle.slice(0, 80);
    for (const tag of tags) {
      if (tag.name !== targetTag) continue;
      const windowText = html.slice(tag.end, Math.min(html.length, tag.end + 400));
      if (windowText.includes(snippet)) {
        return { found: true, sourceOffset: tag.start, sourceLine: tag.line };
      }
    }
  }
  return { found: false };
}
