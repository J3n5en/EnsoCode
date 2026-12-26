/** shell 语法扫描：heredoc / 注释 / 引号 / 转义 / 算术展开，供命令分类、后台逃逸判断与 dcg 共用 */
const HEREDOC_START =
  /<<(-)?(?!<)[^\S\n]*(?:'([^'\n]+)'|"([^"\n]+)"|(\\)?([A-Za-z_][A-Za-z0-9_-]*))/y;

export interface HeredocStart {
  stripTabs: boolean;
  delim: string;
  /** 定界符没有引号或转义：shell 会执行正文里的命令替换 */
  expands: boolean;
}

function heredocAt(text: string, index: number): (HeredocStart & { end: number }) | null {
  if (text[index] !== '<' || text[index + 1] !== '<' || text[index - 1] === '<') return null;
  HEREDOC_START.lastIndex = index;
  const match = HEREDOC_START.exec(text);
  if (!match) return null;
  return {
    stripTabs: match[1] === '-',
    delim: match[2] ?? match[3] ?? match[5],
    expands: match[5] !== undefined && match[4] === undefined,
    end: HEREDOC_START.lastIndex,
  };
}

/** 按出现顺序列出单行引号外的 heredoc 起点（忽略字符串、注释与算术移位里的 <<） */
export function findUnquotedHeredocs(line: string): HeredocStart[] {
  const found: HeredocStart[] = [];
  let quote: "'" | '"' | null = null;
  let arithmetic = true;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < line.length) i++;
      else if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) break;
    if (arithmetic && line.startsWith('$((', i)) {
      const end = findArithmeticEnd(line, i);
      if (end !== -1) {
        i = end;
        continue;
      }
      arithmetic = false;
    }
    const heredoc = heredocAt(line, i);
    if (heredoc) {
      found.push(heredoc);
      i = heredoc.end - 1;
    }
  }
  return found;
}

/** 剥离引号外的 # 行注释，保留换行作为语句分隔。只认空白后的 #：dcg 用它，宁可少剥也不能吞掉命令 */
export function stripShellComments(text: string): string {
  let out = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[++i];
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      out += ch + text[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      while (i < text.length && text[i] !== '\n') i++;
      if (i < text.length) out += '\n';
      continue;
    }
    out += ch;
  }
  return out;
}

/** 行尾有奇数个反斜杠：展开型 heredoc 的正文里它会和下一行接成一行，下一行即使等于定界符也不是结束行 */
export function continuesNextLine(line: string): boolean {
  let count = 0;
  while (line[line.length - 1 - count] === '\\') count++;
  return count % 2 === 1;
}

function findClosingQuote(text: string, start: number, quote: "'" | '"' | '`'): number {
  const allowEscapes = quote !== "'" || text[start - 1] === '$';
  for (let i = start + 1; i < text.length; i++) {
    if (allowEscapes && text[i] === '\\') i++;
    else if (text[i] === quote) return i;
  }
  return -1;
}

/** $((…)) 的末尾下标；没有以 )) 收尾（其实是命令替换里的子 shell）或内含命令替换时返回 -1 */
function findArithmeticEnd(text: string, start: number): number {
  let depth = 0;
  for (let i = start + 3; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') i++;
    else if (ch === '`' || (ch === '$' && text[i + 1] === '(' && text[i + 2] !== '(')) return -1;
    else if (ch === "'" || ch === '"') {
      i = findClosingQuote(text, i, ch);
      if (i === -1) return -1;
    } else if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth === 0) return text[i + 1] === ')' ? i + 1 : -1;
      depth--;
    }
  }
  return -1;
}

/** 结束行查找表：先认 shell 真正接受的结束行；没有时才容忍缩进、行尾空白、`PY;` 与 `PY # comment` */
class HeredocBodies {
  private readonly starts: number[] = [];
  private readonly lines = new Map<string, number[]>();
  /** 整条命令没有真实换行时，heredoc 之后的字面量 \n 按换行处理（模型把多行脚本写成了一行） */
  readonly newline: '\n' | '\\n';

  constructor(private readonly text: string) {
    this.newline = text.includes('\n') ? '\n' : '\\n';
  }

  private index(): void {
    let start = 0;
    let continued = false;
    for (const line of this.text.split(this.newline)) {
      const index = this.starts.push(start) - 1;
      start += line.length + this.newline.length;
      this.addLine(line, index, 'raw');
      if (!continued) this.addLine(line, index, 'expands');
      continued = continuesNextLine(line);
    }
  }

  private addLine(line: string, index: number, kind: 'raw' | 'expands'): void {
    this.add(`${kind}:exact:${line}`, index);
    this.add(`${kind}:tabs:${line.replace(/^\t+/, '')}`, index);
    const trimmed = line.trim();
    const cut = trimmed.search(/[;#]/);
    if (cut === -1) this.add(`${kind}:loose:${trimmed}`, index);
    else if (/^(?:#|;[ \t]*(?:#|$))/.test(trimmed.slice(cut)))
      this.add(`${kind}:loose:${trimmed.slice(0, cut).trimEnd()}`, index);
  }

  private add(key: string, index: number): void {
    const found = this.lines.get(key);
    if (found) found.push(index);
    else this.lines.set(key, [index]);
  }

  private next(key: string, from: number): number {
    const found = this.lines.get(key) ?? [];
    return found[lowerBound(found, from)] ?? -1;
  }

  /** offset 是第一段正文的开头；返回最后一个结束行之后的位置与会展开的正文，任何一个未闭合都返回 null */
  skip(
    heredocs: readonly HeredocStart[],
    offset: number
  ): { end: number; expanding: string[] } | null {
    if (this.starts.length === 0) this.index();
    let line = lowerBound(this.starts, offset);
    const expanding: string[] = [];
    for (const { stripTabs, delim, expands } of heredocs) {
      const find = (kind: 'raw' | 'expands') => {
        const strict = this.next(`${kind}:${stripTabs ? 'tabs' : 'exact'}:${delim}`, line);
        return strict === -1 ? this.next(`${kind}:loose:${delim}`, line) : strict;
      };
      let end = find(expands ? 'expands' : 'raw');
      // 只剩被续行接走的定界符时退回用它；同一行后面的 heredoc 不再跳过，留给调用方照常判断
      const joined = end === -1 && expands;
      if (joined) end = find('raw');
      if (end === -1) return null;
      if (expands) expanding.push(this.text.slice(this.starts[line], this.starts[end]));
      line = end + 1;
      if (joined) break;
    }
    return { end: this.starts[line] ?? this.text.length, expanding };
  }
}

function lowerBound(sorted: readonly number[], value: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sorted[mid] < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** 替换里的 heredoc 正文又带替换时的展开层数上限；更深的正文原样保留 */
const MAX_BODY_DEPTH = 3;
const CASE_START = /case\s[\s\S]{1,200}?\sin(?=\s)/y;
const CASE_END = /esac(?![\w-])/y;

function matchesWordAt(pattern: RegExp, text: string, index: number): boolean {
  pattern.lastIndex = index;
  return pattern.test(text) && !/[\w$./-]/.test(text[index - 1] ?? '');
}

/**
 * 列出未加引号 heredoc 正文里会被 shell 执行的 $(…) 与反引号脚本（不含嵌套在脚本内部的替换）。
 * 正文里的引号与 # 是普通字符，只有反斜杠能阻止替换；没有收尾的替换取到正文末尾。
 */
export function heredocSubstitutions(body: string): string[] {
  // 反斜杠加换行是续行，shell 读正文时就会接起来
  const text = body.replace(/\\([\s\S])/g, (pair, next) => (next === '\n' ? '' : pair));
  const bodies = new HeredocBodies(text);
  const scripts: string[] = [];
  let arithmetic = true;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      i++;
      continue;
    }
    if (text[i] === '`') {
      const close = findClosingQuote(text, i, '`');
      const end = close === -1 ? text.length : close;
      scripts.push(text.slice(i + 1, end).replace(/\\([\\`$])/g, '$1'));
      i = end;
      continue;
    }
    if (text[i] !== '$' || text[i + 1] !== '(') continue;
    if (arithmetic && text[i + 2] === '(') {
      const end = findArithmeticEnd(text, i);
      if (end !== -1) {
        i = end;
        continue;
      }
      arithmetic = false;
    }
    const { end } = scanShell(text, bodies, { substitutionAt: i + 2 });
    scripts.push(text.slice(i + 2, end));
    i = end;
  }
  return scripts;
}

/**
 * 去掉不会被当前 shell 当成命令执行的文本：heredoc 正文（会执行的命令替换除外）、注释、引号内容、算术展开与转义字符。
 * 未闭合的 heredoc 或引号原样保留，宁可误报也不吞掉后面的命令。
 */
export function stripShellData(command: string): string {
  return stripData(command.replace(/\r\n?/g, '\n'), 0);
}

function stripData(text: string, bodyDepth: number): string {
  return scanShell(text, new HeredocBodies(text), { bodyDepth }).bare;
}

function expandBody(body: string, depth: number): string {
  if (depth >= MAX_BODY_DEPTH) return body;
  return heredocSubstitutions(body)
    .map((script) => `$(${stripData(script, depth + 1)})\n`)
    .join('');
}

/**
 * 扫描整段命令得到剥离后的文本；给了 substitutionAt 就只从那里扫到替换的收尾括号，end 是它的下标（没有收尾为文本末尾）。
 */
function scanShell(
  text: string,
  bodies: HeredocBodies,
  options: { bodyDepth: number } | { substitutionAt: number }
): { bare: string; end: number } {
  const { newline } = bodies;
  const start = 'substitutionAt' in options ? options.substitutionAt : null;
  // 未闭合的语法层：" 双引号，( 命令替换或子 shell，{ 参数展开，case 里模式的 ) 不收尾任何括号
  const stack: Array<'"' | '(' | '{' | 'case'> = start === null ? [] : ['('];
  let quoteDepth = 0;
  let outerQuote = 0;
  let pending: HeredocStart[] = [];
  let arithmetic = true;
  let backtick = false;
  let wordStart = true;
  let out = '';
  const emit = (value: string) => {
    if (quoteDepth === 0) out += value;
  };

  for (let i = start ?? 0; i < text.length; i++) {
    const ch = text[i];
    const top = stack.at(-1);
    const atWordStart: boolean = wordStart;
    wordStart = false;

    if (start !== null && ch === '`') {
      // 反引号先于引号与括号配对，整段跳过
      const end = findClosingQuote(text, i, ch);
      i = end === -1 ? text.length : end;
      continue;
    }
    if (arithmetic && text.startsWith('$((', i)) {
      const end = findArithmeticEnd(text, i);
      if (end !== -1) {
        emit(' ');
        i = end;
        continue;
      }
      arithmetic = false;
    }
    if (ch === '$' && text[i + 1] === '(') {
      emit('$(');
      stack.push('(');
      wordStart = true;
      i++;
      continue;
    }
    if (ch === '"') {
      if (top === '"') {
        stack.pop();
        quoteDepth--;
        emit(' ');
      } else {
        if (quoteDepth === 0) outerQuote = i;
        stack.push('"');
        quoteDepth++;
      }
      continue;
    }
    if (pending.length > 0 && top !== '"' && text.startsWith(newline, i)) {
      const skipped = bodies.skip(pending, i + newline.length);
      pending = [];
      if (skipped) {
        emit('\n');
        if ('bodyDepth' in options && quoteDepth === 0)
          for (const body of skipped.expanding) emit(expandBody(body, options.bodyDepth));
        wordStart = true;
        i = skipped.end - 1;
        continue;
      }
    }
    if (ch === '\\') {
      const next = text[++i] ?? '';
      emit(next === '\n' ? ' ' : /[\w./-]/.test(next) ? next : '_');
      wordStart = next === '\n' && atWordStart;
      continue;
    }
    if (top === '"') continue;
    if (ch === "'") {
      const end = findClosingQuote(text, i, ch);
      if (end === -1)
        return { bare: out + text.slice(quoteDepth > 0 ? outerQuote : i), end: text.length };
      emit(' ');
      i = end;
      continue;
    }
    if (ch === '$' && text[i + 1] === '{') {
      emit('${');
      stack.push('{');
      i++;
      continue;
    }
    if (top === '{') {
      if (ch === '}') stack.pop();
      emit(ch);
      continue;
    }
    if (ch === '#' && atWordStart) {
      // 反引号先于注释配对：`date # now` 的注释到收尾反引号为止
      while (i + 1 < text.length && text[i + 1] !== '\n' && !(backtick && text[i + 1] === '`')) i++;
      continue;
    }
    if (ch === '`') backtick = !backtick;
    const heredoc = heredocAt(text, i);
    if (heredoc) {
      pending.push(heredoc);
      emit('<< ');
      i = heredoc.end - 1;
      continue;
    }
    if (ch === '(') stack.push('(');
    else if (ch === ')' && top === '(') {
      stack.pop();
      if (start !== null && stack.length === 0) return { bare: out, end: i };
    } else if (start !== null && ch === 'c' && matchesWordAt(CASE_START, text, i)) {
      stack.push('case');
    } else if (top === 'case' && ch === 'e' && matchesWordAt(CASE_END, text, i)) stack.pop();
    wordStart = /[\s;&]/.test(ch);
    emit(ch);
  }
  return { bare: quoteDepth > 0 ? out + text.slice(outerQuote) : out, end: text.length };
}

/** 只把 shell 控制符位置的裸 & 判为后台符，排除 &&、|&、;&、;;&、>&、<&、&>、&>> */
export function hasShellBackgroundAmp(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '&') continue;
    const prev = text[i - 1] ?? '';
    const next = text[i + 1] ?? '';
    if (prev === '&' || next === '&') continue;
    if (prev === '>' || prev === '<' || next === '>') continue;
    if (prev === '|' || prev === ';') continue;
    return true;
  }
  return false;
}
