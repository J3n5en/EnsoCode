/** shell 语法扫描：heredoc / 注释 / 引号 / 转义 / 算术展开，供命令分类、后台逃逸判断与 dcg 共用 */
const HEREDOC_START =
  /<<(-)?(?!<)[^\S\n]*(?:'([^'\n]+)'|"([^"\n]+)"|(\\)?([A-Za-z_][A-Za-z0-9_-]*))/y;

interface HeredocStart {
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

/** 行尾有奇数个反斜杠：展开型 heredoc 的正文里它会和下一行接成一行，下一行即使等于定界符也不是结束行 */
function continuesNextLine(line: string): boolean {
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

interface HeredocBody {
  body: string;
  expands: boolean;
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

  /**
   * offset 是第一段正文的开头；返回最后一个结束行之后的位置与各段正文，任何一个未闭合都返回 null。
   * joined 表示最后一段的定界符其实被续行接走，shell 会把它后面的内容也当正文。
   */
  skip(
    heredocs: readonly HeredocStart[],
    offset: number
  ): { end: number; found: HeredocBody[]; joined: boolean } | null {
    if (this.starts.length === 0) this.index();
    let line = lowerBound(this.starts, offset);
    const found: HeredocBody[] = [];
    let joined = false;
    for (const { stripTabs, delim, expands } of heredocs) {
      const find = (kind: 'raw' | 'expands') => {
        const strict = this.next(`${kind}:${stripTabs ? 'tabs' : 'exact'}:${delim}`, line);
        return strict === -1 ? this.next(`${kind}:loose:${delim}`, line) : strict;
      };
      let end = find(expands ? 'expands' : 'raw');
      // 只剩被续行接走的定界符时退回用它；同一行后面的 heredoc 不再跳过，留给调用方照常判断
      joined = end === -1 && expands;
      if (joined) end = find('raw');
      if (end === -1) return null;
      found.push({ body: this.text.slice(this.starts[line], this.starts[end]), expands });
      line = end + 1;
      if (joined) break;
    }
    return { end: this.starts[line] ?? this.text.length, found, joined };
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
 * macOS 自带的 bash 3.2 只按括号与引号配对找 $(…) 的收尾，不认识里面的 heredoc，
 * 正文里多出的 ) 会让替换提前结束。返回提前结束后剩下的文本，没有提前结束返回空串。
 */
function textAfterEarlyClose(script: string): string {
  if (!script.includes('<<')) return '';
  let depth = 0;
  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    if (ch === '\\') i++;
    else if (ch === "'" || ch === '"' || ch === '`') {
      i = findClosingQuote(script, i, ch);
      if (i === -1) return '';
    } else if (ch === '(') depth++;
    else if (ch === ')' && depth-- === 0) return script.slice(i + 1);
  }
  return '';
}

/** 从左到右读同一段文本里的 $(…)、反引号与算术展开；没有收尾的替换取到文本末尾 */
class SubstitutionReader {
  readonly bodies: HeredocBodies;
  private arithmetic = true;

  constructor(private readonly text: string) {
    this.bodies = new HeredocBodies(text);
  }

  /** index 处 $((…)) 的末尾下标，不是算术展开返回 -1 */
  arithmeticEnd(index: number): number {
    if (!this.arithmetic || !this.text.startsWith('$((', index)) return -1;
    const end = findArithmeticEnd(this.text, index);
    this.arithmetic = end !== -1;
    return end;
  }

  /** index 处的命令替换：end 是收尾字符的下标，script 是交给子 shell 的脚本，tail 见 textAfterEarlyClose */
  at(index: number, quoted: boolean): { end: number; script: string; tail: string } | null {
    const { text } = this;
    if (text[index] === '`') {
      const close = findClosingQuote(text, index, '`');
      const end = close === -1 ? text.length : close;
      const script = text.slice(index + 1, end);
      return {
        end,
        script: script.replace(quoted ? /\\([\\`$"])/g : /\\([\\`$])/g, '$1'),
        tail: '',
      };
    }
    if (text[index] !== '$' || text[index + 1] !== '(') return null;
    const { end } = scanShell(text, this.bodies, { substitutionAt: index + 2 });
    const script = text.slice(index + 2, end);
    return { end, script, tail: textAfterEarlyClose(script) };
  }
}

/**
 * 列出未加引号 heredoc 正文里会被 shell 执行的 $(…) 与反引号脚本（不含嵌套在脚本内部的替换）。
 * 正文里的引号与 # 是普通字符，只有反斜杠能阻止替换。earlyClose 时把 bash 3.2 提前收尾后露出的替换也列出来。
 */
function heredocSubstitutions(body: string, earlyClose = false): string[] {
  // 反斜杠加换行是续行，shell 读正文时就会接起来
  const text = body.replace(/\\([\s\S])/g, (pair, next) => (next === '\n' ? '' : pair));
  const reader = new SubstitutionReader(text);
  const scripts: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      i++;
      continue;
    }
    const arithmeticEnd = reader.arithmeticEnd(i);
    if (arithmeticEnd !== -1) {
      i = arithmeticEnd;
      continue;
    }
    const found = reader.at(i, false);
    if (!found) continue;
    scripts.push(found.script);
    if (earlyClose) scripts.push(...heredocSubstitutions(found.tail));
    i = found.end;
  }
  return scripts;
}

export interface ShellSubstitution {
  /** 在子 shell 里执行的脚本 */
  script: string;
  /** 替换在命令里的原文；取自 heredoc 正文的为空，它的输出只是正文 */
  raw: string;
  /** 写在双引号里 */
  quoted: boolean;
  /** bash 3.2 提前收尾后，剩下的正文里有双引号，会跳出外层引号变成命令 */
  breaksOut: boolean;
}

/** 私用区字符，不会出现在正常命令里 */
const SUBSTITUTION_MARK = '\uE000';
const SUBSTITUTION_REF = new RegExp(`\\$\\(${SUBSTITUTION_MARK}(\\d+)\\)`, 'g');

/** 语句里的占位对应的替换 */
export function substitutionsIn(
  text: string,
  substitutions: readonly ShellSubstitution[]
): ShellSubstitution[] {
  return Array.from(text.matchAll(SUBSTITUTION_REF), ([, index]) => substitutions[Number(index)]);
}

/** 把占位换回替换的原文 */
export function restoreSubstitutions(
  text: string,
  substitutions: readonly ShellSubstitution[]
): string {
  return text.replace(SUBSTITUTION_REF, (_, index) => substitutions[Number(index)].raw);
}

/**
 * 把命令拆成当前 shell 的语句与各个子 shell 的脚本：命令替换换成 $(占位)，去掉注释、续行和 heredoc 正文。
 * 会展开的正文只留下其中的替换；runsBody 认定由解释器执行的正文也作为脚本留下。
 * extract 为 false 时替换留在原处，会展开或会执行的正文也原样保留。未闭合的引号与 heredoc 不吞后面的内容。
 */
export function splitSubshells(
  command: string,
  options: { extract: boolean; runsBody: (head: string) => boolean }
): { text: string; substitutions: ShellSubstitution[]; hasHeredoc: boolean } {
  const { extract, runsBody } = options;
  const text = command.replaceAll(SUBSTITUTION_MARK, '').replace(/\r\n/g, '\n');
  const reader = new SubstitutionReader(text);
  const substitutions: ShellSubstitution[] = [];
  // 未闭合的语法层：" 双引号，{ 参数展开
  const stack: Array<'"' | '{'> = [];
  let quoteDepth = 0;
  let pending: HeredocStart[] = [];
  let hasHeredoc = false;
  let restRead = false;
  let wordStart = true;
  let out = '';
  const mark = (script: string, raw = '', quoted = false, breaksOut = false) => {
    const index = substitutions.push({ script, raw, quoted, breaksOut }) - 1;
    out += `$(${SUBSTITUTION_MARK}${index})`;
  };
  const markBody = (body: string) => {
    for (const script of heredocSubstitutions(body, true)) {
      mark(script);
      out += '\n';
    }
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const top = stack.at(-1);
    const atWordStart: boolean = wordStart;
    wordStart = false;

    if (ch === '\\') {
      const joined = extract && text[i + 1] === '\n';
      if (!joined) out += text.slice(i, i + 2);
      wordStart = joined && atWordStart;
      i++;
      continue;
    }
    const arithmeticEnd = reader.arithmeticEnd(i);
    if (arithmeticEnd !== -1) {
      out += text.slice(i, arithmeticEnd + 1);
      i = arithmeticEnd;
      continue;
    }
    const found = extract ? reader.at(i, quoteDepth > 0) : null;
    if (found) {
      mark(found.script, text.slice(i, found.end + 1), quoteDepth > 0, found.tail.includes('"'));
      for (const script of heredocSubstitutions(found.tail)) mark(script);
      i = found.end;
      continue;
    }
    if (ch === '"') {
      if (top === '"') stack.pop();
      else stack.push('"');
      quoteDepth += top === '"' ? -1 : 1;
      out += ch;
      continue;
    }
    if (ch === '$' && text[i + 1] === '{') {
      stack.push('{');
      out += '${';
      i++;
      continue;
    }
    if (ch === "'" && quoteDepth === 0) {
      const end = findClosingQuote(text, i, ch);
      if (end === -1) return { text: out + text.slice(i), substitutions, hasHeredoc };
      out += text.slice(i, end + 1);
      i = end;
      continue;
    }
    if (top !== undefined) {
      if (ch === '}' && top === '{') stack.pop();
      out += ch;
      continue;
    }
    if (ch === '#' && atWordStart) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
      continue;
    }
    if (ch === '\n' && pending.length > 0) {
      out += '\n';
      const skipped = reader.bodies.skip(pending, i + 1);
      // 没有结束行时 shell 把余下全部当正文展开；只需读一次
      if (extract && !restRead && (!skipped || skipped.joined) && pending.some((h) => h.expands)) {
        restRead = true;
        markBody(text.slice(i + 1));
      }
      if (skipped) {
        const runs = runsBody(logicalLineBefore(text, i));
        for (const { body, expands } of skipped.found) {
          if (!extract) {
            if (runs || expands) out += body;
            continue;
          }
          if (runs) {
            mark(body);
            out += '\n';
          }
          if (expands) markBody(body);
        }
        i = skipped.end - 1;
      }
      pending = [];
      wordStart = true;
      continue;
    }
    const heredoc = heredocAt(text, i);
    if (heredoc) {
      hasHeredoc = true;
      pending.push(heredoc);
      out += text.slice(i, heredoc.end);
      i = heredoc.end - 1;
      continue;
    }
    wordStart = /[\s;&]/.test(ch);
    out += ch;
  }
  return { text: out, substitutions, hasHeredoc };
}

/** end 处换行之前的一整行，反斜杠续行算同一行 */
function logicalLineBefore(text: string, end: number): string {
  let start = end;
  do start = text.lastIndexOf('\n', start - 1);
  while (start > 0 && text[start - 1] === '\\');
  return text.slice(start + 1, end);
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
          for (const { body, expands } of skipped.found)
            if (expands) emit(expandBody(body, options.bodyDepth));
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
