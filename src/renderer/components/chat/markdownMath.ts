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
 * 跳过不处理的内容：围栏代码块、缩进代码块、行内代码、`\$` 转义。
 */
export function normalizeMathDelimiters(source: string): string {
  if (!source.includes('$')) return source;
  const lines = source.split('\n');
  const out: string[] = [];
  let fence: { char: string; len: number } | null = null;
  let prevBlank = true;
  let indentedCode = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;

    if (fence) {
      out.push(line);
      if (isClosingFence(line, fence.char, fence.len)) fence = null;
      prevBlank = false;
      continue;
    }

    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (open) {
      fence = { char: open[1]![0]!, len: open[1]!.length };
      out.push(line);
      prevBlank = false;
      indentedCode = false;
      continue;
    }

    if (line.trim() === '') {
      out.push(line);
      prevBlank = true;
      continue;
    }

    if (prevBlank && /^(?: {4}|\t)/.test(line)) {
      indentedCode = true;
      out.push(line);
      prevBlank = false;
      continue;
    }
    if (indentedCode && /^(?: {4}|\t|\s*$)/.test(line)) {
      out.push(line);
      prevBlank = line.trim() === '';
      continue;
    }
    indentedCode = false;
    prevBlank = false;

    const flow = /^( {0,3})(\${2,})(.*)$/.exec(line);
    if (flow && !flow[3]!.includes('$')) {
      const fenceLen = flow[2]!.length;
      const closeAt = findClosingDollarFence(lines, index + 1, fenceLen);
      if (closeAt !== -1) {
        if (flow[3]!.trim() === '') {
          out.push(...lines.slice(index, closeAt + 1));
        } else {
          // remark-math 把开围栏行 `$$` 后面的内容当 info string/meta，不渲染成公式；
          // 把开围栏行上的公式内容挪到下一行，避免公式被静默丢成空块。
          out.push(flow[1]! + flow[2]!);
          out.push(flow[3]!.trim());
          out.push(...lines.slice(index + 1, closeAt + 1));
        }
        index = closeAt;
        prevBlank = false;
        continue;
      }
      // 未闭合的块级公式：转义开头，按字面显示，不吞掉后续正文
      out.push(flow[1]! + escapeDollars(flow[2]!) + flow[3]!);
      continue;
    }

    out.push(normalizeInlineDollars(line));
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
function findClosingDollarFence(lines: string[], from: number, fenceLen: number): number {
  for (let i = from; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (isClosingFence(line, '`', 3) || isClosingFence(line, '~', 3)) return -1;
    const match = /^ {0,3}(\${2,})\s*$/.exec(line);
    if (match && match[1]!.length >= fenceLen) return i;
  }
  return -1;
}

/** 聊天正文与文件预览共用的 remark 数学插件 */
export const remarkMathPlugins: PluggableList = [remarkMath];

/** 放在 rehype-sanitize 之后：KaTeX 输出由 KaTeX 自己生成（trust:false），不再经白名单裁剪 */
export const rehypeMathPlugins: PluggableList = [[rehypeKatex, KATEX_OPTIONS]];
