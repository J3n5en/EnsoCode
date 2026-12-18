import rehypeKatex from 'rehype-katex';
import remarkMath from 'remark-math';
import type { PluggableList } from 'unified';

/**
 * KaTeX 选项：
 * - strict: 'ignore'：agent 正文常把中文/Unicode 写进公式，默认 warn 会把每个
 *   字符刷进控制台；解析失败由 rehype-katex 兜底成红色 katex-error，不抛出。
 * - trust: false（KaTeX 默认）：禁止 \href / \htmlClass / \htmlStyle 等可注入
 *   HTML 属性的宏，输出的标签、class、style 完全由 KaTeX 内部生成。
 */
export const KATEX_OPTIONS = { strict: 'ignore', trust: false } as const;

/**
 * remark-math 默认单美元规则很宽：`$100 到 $200` 会把 `100 到 ` 当公式（实测
 * remark-math@6 / micromark-extension-math@3），聊天正文里的货币必须先在源码层
 * 拦住。这里只做一件事：把「不构成严格公式」的 `$` 转义成 `\$`，其余源码原样
 * 交给 remark-math 解析——它仍然负责代码围栏、行内代码、转义等一切语义。
 *
 * 严格规则（Pandoc 风格，去掉歧义）：
 * - 行内 `$...$` 不跨行；`$` 后、结尾 `$` 前不能是空白；结尾 `$` 后不能紧跟数字；
 * - `$` 后紧跟数字时其结尾 `$` 后也不能是数字（`$100+$200` 保持原样）；
 * - 块级 `$$` 在行首（最多 3 个空格）成立；开围栏行上的内容会挪到下一行，避免被
 *   remark-math 当作 meta 丢弃；找不到闭合围栏行时按字面输出，
 *   流式输出里半截 `$$` 不会把后面的正文整段吞成公式；
 * - 行内 `$$...$$` 只匹配同一行内等长的 `$$` 结尾，未闭合同样按字面输出。
 *
 * 跳过不处理的内容：围栏代码块、缩进代码块、行内代码、`\$` 转义、原始 HTML 块/标签、
 * 自动链接 URL。blockquote 与列表项里的围栏代码、块级公式按原容器前缀识别，避免把
 * 代码里的 `$` 或块级公式的 `$$` 误转义。
 */
export function normalizeMathDelimiters(source: string): string {
  if (!source.includes('$')) return source;
  const lines = source.split('\n');
  const out: string[] = [];
  let fence: { char: string; len: number; quoteDepth: number } | null = null;
  let htmlBlock: HtmlBlockState | null = null;
  let prevBlank = true;
  let indentedCode = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const quote = splitQuotePrefix(line);

    if (fence) {
      if (fence.quoteDepth > 0 && quote.depth < fence.quoteDepth) {
        fence = null;
      } else {
        out.push(line);
        const candidate = fence.quoteDepth > 0 ? quote.rest : line;
        if (isClosingFence(candidate, fence.char, fence.len)) fence = null;
        prevBlank = false;
        indentedCode = false;
        continue;
      }
    }

    if (htmlBlock) {
      if (htmlBlock.quoteDepth > 0 && quote.depth < htmlBlock.quoteDepth) {
        htmlBlock = null;
      } else {
        out.push(line);
        const candidate = htmlBlock.quoteDepth > 0 ? quote.rest : line;
        if (candidate.trim() === '') {
          htmlBlock = null;
          prevBlank = true;
        } else {
          if (htmlBlock.end?.test(candidate)) htmlBlock = null;
          prevBlank = false;
        }
        continue;
      }
    }

    const container = splitBlockContainer(line);
    const rest = container.rest;

    const open = /^ {0,3}(`{3,}|~{3,})/.exec(rest);
    if (open) {
      fence = { char: open[1]![0]!, len: open[1]!.length, quoteDepth: container.depth };
      out.push(line);
      prevBlank = false;
      indentedCode = false;
      continue;
    }

    if (rest.trim() === '') {
      out.push(line);
      prevBlank = true;
      continue;
    }

    if (prevBlank && /^(?: {4}|\t)/.test(rest)) {
      indentedCode = true;
      out.push(line);
      prevBlank = false;
      continue;
    }
    if (indentedCode && /^(?: {4}|\t|\s*$)/.test(rest)) {
      out.push(line);
      prevBlank = rest.trim() === '';
      continue;
    }
    indentedCode = false;
    prevBlank = false;

    const html = htmlBlockStart(rest);
    if (html) {
      htmlBlock = { end: html.end, quoteDepth: container.depth };
      out.push(line);
      continue;
    }

    const flow = /^( {0,3})(\${2,})(.*)$/.exec(rest);
    if (flow && !flow[3]!.includes('$')) {
      const fenceLen = flow[2]!.length;
      const closeAt = findClosingDollarFence(lines, index + 1, fenceLen, container.depth);
      if (closeAt !== -1) {
        if (flow[3]!.trim() === '') {
          out.push(...lines.slice(index, closeAt + 1));
        } else {
          // remark-math 把开围栏行 `$$` 后面的内容当 info string/meta，不渲染成公式；
          // 把开围栏行上的公式内容挪到下一行，避免公式被静默丢成空块。
          out.push(container.prefix + flow[1]! + flow[2]!);
          const continuation = container.prefix.replace(/[^\s>]/g, ' ') + flow[1]!;
          out.push(continuation + flow[3]!.trim());
          out.push(...lines.slice(index + 1, closeAt + 1));
        }
        index = closeAt;
        prevBlank = false;
        continue;
      }
      // 未闭合的块级公式：转义开头，按字面显示，不吞掉后续正文
      out.push(container.prefix + flow[1]! + escapeDollars(flow[2]!) + flow[3]!);
      continue;
    }

    out.push(container.prefix + normalizeInlineDollars(rest));
  }
  return out.join('\n');
}

/** 与 remark-math 的 mathText 单美元规则对齐：只认严格配对，其余 `$` 转义成字面 */
function normalizeInlineDollars(line: string): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '\\') {
      out += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '`') {
      const run = backtickRun(line, i);
      const close = findClosingBackticks(line, i + run, run);
      if (close === -1) {
        out += line.slice(i, i + run);
        i += run;
      } else {
        out += line.slice(i, close + run);
        i = close + run;
      }
      continue;
    }
    if (ch === '<') {
      const len = inlineHtmlOrAutolinkLength(line, i);
      if (len > 0) {
        out += line.slice(i, i + len);
        i += len;
        continue;
      }
    }
    if (
      (ch === 'h' || ch === 'H' || ch === 'w' || ch === 'W') &&
      (i === 0 || /[\s([{<"'`]/.test(line[i - 1]!))
    ) {
      const url = /^(?:https?:\/\/|www\.)[^\s<>`]+/i.exec(line.slice(i));
      if (url) {
        out += url[0];
        i += url[0].length;
        continue;
      }
    }
    if (ch !== '$') {
      out += ch;
      i += 1;
      continue;
    }

    const run = dollarRun(line, i);
    if (run === 1) {
      const close = findSingleDollarClose(line, i);
      if (close !== -1) {
        out += line.slice(i, close + 1);
        i = close + 1;
        continue;
      }
      out += '\\$';
      i += 1;
      continue;
    }

    const close = findDollarRunClose(line, i + run, run);
    if (close !== -1 && line.slice(i + run, close).trim() !== '') {
      out += line.slice(i, close + run);
      i = close + run;
      continue;
    }
    out += escapeDollars(line.slice(i, i + run));
    i += run;
  }
  return out;
}

type QuotePrefix = { depth: number; prefix: string; rest: string };

/** 拆出行首的 blockquote 前缀；围栏代码/块级公式在引用块里仍要按原样跳过 */
function splitQuotePrefix(line: string): QuotePrefix {
  let rest = line;
  let prefix = '';
  let depth = 0;
  for (;;) {
    const match = /^ {0,3}> ?/.exec(rest);
    if (!match) break;
    prefix += match[0];
    rest = rest.slice(match[0].length);
    depth += 1;
  }
  return { depth, prefix, rest };
}

/** 拆出 blockquote 与列表标记，只用于判断行内的围栏/块级公式，输出时原样拼回 */
function splitBlockContainer(line: string): QuotePrefix {
  const quote = splitQuotePrefix(line);
  const list = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/.exec(quote.rest);
  if (!list) return quote;
  return {
    depth: quote.depth,
    prefix: quote.prefix + list[0],
    rest: quote.rest.slice(list[0].length),
  };
}

const HTML_BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'base',
  'basefont',
  'blockquote',
  'body',
  'caption',
  'center',
  'col',
  'colgroup',
  'dd',
  'details',
  'dialog',
  'dir',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'frame',
  'frameset',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'header',
  'hr',
  'html',
  'iframe',
  'legend',
  'li',
  'link',
  'main',
  'menu',
  'menuitem',
  'nav',
  'noframes',
  'ol',
  'optgroup',
  'option',
  'p',
  'param',
  'search',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'title',
  'tr',
  'track',
  'ul',
]);

type HtmlBlockState = { end: RegExp | null; quoteDepth: number };

/** 原始 HTML 块里的 `$` 不经过 markdown 反斜杠转义，必须整块跳过 */
function htmlBlockStart(line: string): { end: RegExp | null } | null {
  if (/^ {0,3}<!--/.test(line)) return { end: /-->/ };
  if (/^ {0,3}<\?/.test(line)) return { end: /\?>/ };
  if (/^ {0,3}<!\[CDATA\[/.test(line)) return { end: /\]\]>/ };
  if (/^ {0,3}<![A-Za-z]/.test(line)) return { end: />/ };
  const raw = /^ {0,3}<(script|pre|style|textarea)(?:[\s>]|$)/i.exec(line);
  if (raw) return { end: new RegExp(`</${raw[1]}>`, 'i') };
  const blockTag = /^ {0,3}<\/?([A-Za-z][A-Za-z0-9-]*)(?:[\s/>]|$)/.exec(line);
  if (blockTag && HTML_BLOCK_TAGS.has(blockTag[1]!.toLowerCase())) return { end: null };
  if (
    /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>|<\/[A-Za-z][A-Za-z0-9-]*\s*>)\s*$/.test(line)
  ) {
    return { end: null };
  }
  return null;
}

/** 行内原始 HTML 标签、注释与尖括号自动链接：里面的 `$` 不转义 */
function inlineHtmlOrAutolinkLength(line: string, start: number): number {
  const s = line.slice(start);
  if (s.startsWith('<!--')) {
    const end = s.indexOf('-->');
    return end === -1 ? s.length : end + 3;
  }
  if (s.startsWith('<![CDATA[')) {
    const end = s.indexOf(']]>');
    return end === -1 ? s.length : end + 3;
  }
  const autolink =
    /^<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>/.exec(s) ?? /^<[^\s<>@]+@[^\s<>]+>/.exec(s);
  if (autolink) return autolink[0].length;
  const tag = /^<\/?[A-Za-z][A-Za-z0-9-]*(?:\s+(?:[^<>"']|"[^"]*"|'[^']*')*)?\s*\/?>/.exec(s);
  if (tag) return tag[0].length;
  return 0;
}

function escapeDollars(run: string): string {
  return '\\$'.repeat(run.length);
}

function dollarRun(line: string, start: number): number {
  let end = start;
  while (line[end] === '$') end += 1;
  return end - start;
}

function backtickRun(line: string, start: number): number {
  let end = start;
  while (line[end] === '`') end += 1;
  return end - start;
}

/**
 * 下一个单美元 `$` 结尾：与 remark-math 一致，`$$` 这类长度不同的连续美元不算结尾。
 * 只有结尾满足严格规则才返回位置，否则 -1（调用方转义开头的 `$`）。
 */
function findSingleDollarClose(line: string, open: number): number {
  const start = open + 1;
  if (start >= line.length || /\s/.test(line[start]!)) return -1;
  let j = start;
  while (j < line.length) {
    if (line[j] !== '$') {
      j += 1;
      continue;
    }
    const run = dollarRun(line, j);
    if (run !== 1) {
      j += run;
      continue;
    }
    const content = line.slice(start, j);
    const after = line[j + 1];
    if (!content || /\s$/.test(content)) return -1;
    if (after !== undefined && /\d/.test(after)) return -1;
    return j;
  }
  return -1;
}

/** 行内 `$$`（等长）结尾，跳过长度不等的连续 `$` */
function findDollarRunClose(line: string, from: number, run: number): number {
  let j = from;
  while (j < line.length) {
    if (line[j] !== '$') {
      j += 1;
      continue;
    }
    const size = dollarRun(line, j);
    if (size === run) return j;
    j += size;
  }
  return -1;
}

function findClosingBackticks(line: string, from: number, run: number): number {
  let j = from;
  while (j < line.length) {
    if (line[j] !== '`') {
      j += 1;
      continue;
    }
    const size = backtickRun(line, j);
    if (size === run) return j;
    j += size;
  }
  return -1;
}

function isClosingFence(line: string, char: string, len: number): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  return match !== null && match[1]![0] === char && match[1]!.length >= len;
}

/** 块级 `$$` 闭合围栏行：行首最多 3 个空格 + 至少 fenceLen 个 `$` + 行尾空白 */
function findClosingDollarFence(
  lines: string[],
  from: number,
  fenceLen: number,
  quoteDepth: number
): number {
  for (let i = from; i < lines.length; i += 1) {
    const line = lines[i]!;
    const quote = splitQuotePrefix(line);
    if (quoteDepth > 0 && quote.depth < quoteDepth) return -1;
    const candidate = quoteDepth > 0 ? quote.rest : line;
    if (isClosingFence(candidate, '`', 3) || isClosingFence(candidate, '~', 3)) return -1;
    const match = /^ {0,3}(\${2,})\s*$/.exec(candidate);
    if (match && match[1]!.length >= fenceLen) return i;
  }
  return -1;
}

/** 聊天正文与文件预览共用的 remark 数学插件 */
export const remarkMathPlugins: PluggableList = [remarkMath];

/** 放在 rehype-sanitize 之后：KaTeX 输出由 KaTeX 自己生成（trust:false），不再经白名单裁剪 */
export const rehypeMathPlugins: PluggableList = [[rehypeKatex, KATEX_OPTIONS]];
