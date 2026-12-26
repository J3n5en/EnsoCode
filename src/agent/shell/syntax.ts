/** shell 语法扫描：heredoc / 注释 / 引号 / 转义 / 算术展开，供命令分类与后台逃逸判断共用 */
const HEREDOC_START = /^<<(-)?(?!<)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_-]*))/;

export interface HeredocStart {
  stripTabs: boolean;
  delim: string;
}

function isShellCommentStart(text: string, index: number): boolean {
  if (text[index] !== '#') return false;
  if (index === 0) return true;
  return /[\s;&|()]/.test(text[index - 1]);
}

export function findUnquotedHeredocs(line: string): HeredocStart[] {
  const heredocs: HeredocStart[] = [];
  let quote: "'" | '"' | null = null;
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
    if (isShellCommentStart(line, i)) break;
    if (ch === '$' && line[i + 1] === '(' && line[i + 2] === '(') {
      const end = findArithmeticEnd(line, i);
      if (end !== -1) {
        i = end;
        continue;
      }
    }
    if (ch === '<' && line[i + 1] === '<' && line[i - 1] !== '<') {
      const match = HEREDOC_START.exec(line.slice(i));
      if (match) {
        const delim = match[2] ?? match[3] ?? match[4];
        if (delim) {
          heredocs.push({ stripTabs: match[1] === '-', delim });
          i += match[0].length - 1;
        }
      }
    }
  }
  return heredocs;
}

export function findUnquotedHeredoc(line: string): HeredocStart | null {
  return findUnquotedHeredocs(line)[0] ?? null;
}

function isHeredocTerminator(line: string, heredoc: HeredocStart): boolean {
  const candidate = line.replace(/^[ \t]+/, '');
  if (!candidate.startsWith(heredoc.delim)) return false;
  const rest = candidate.slice(heredoc.delim.length);
  if (rest.trim() === '') return true;
  return /^[ \t]*(?:;[ \t]*(?:#.*)?|#.*)$/.test(rest);
}

/** 按真实换行或字面量 \n 切行，兼容把多行脚本写成单行的命令 */
function splitShellLines(command: string): string[] {
  const lines: string[] = [];
  let current = '';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === '\r') {
      if (command[i + 1] === '\n') i++;
      lines.push(current);
      current = '';
      continue;
    }
    if (ch === '\n') {
      lines.push(current);
      current = '';
      continue;
    }
    if (ch === '\\' && command[i + 1] === 'n') {
      let backslashes = 1;
      for (let k = i - 1; k >= 0 && command[k] === '\\'; k--) backslashes++;
      if (backslashes % 2 === 1) {
        lines.push(current);
        current = '';
        i++;
        continue;
      }
    }
    current += ch;
  }
  lines.push(current);
  return lines;
}

export function stripHeredocBodies(command: string): string {
  const lines = splitShellLines(command);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    out.push(line);
    const heredocs = findUnquotedHeredocs(line);
    if (heredocs.length === 0) continue;
    let cursor = i + 1;
    let closed = true;
    for (const heredoc of heredocs) {
      let end = -1;
      for (let j = cursor; j < lines.length; j++) {
        if (isHeredocTerminator(lines[j], heredoc)) {
          end = j;
          break;
        }
      }
      if (end === -1) {
        closed = false;
        break;
      }
      cursor = end + 1;
    }
    if (!closed) continue;
    i = cursor - 1;
  }
  return out.join('\n');
}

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
    if (isShellCommentStart(text, i)) {
      while (i < text.length && text[i] !== '\n') i++;
      if (i < text.length) out += '\n';
      continue;
    }
    out += ch;
  }
  return out;
}

function findClosingQuote(text: string, start: number, quote: "'" | '"'): number {
  const allowEscapes = quote === '"' || text[start - 1] === '$';
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (allowEscapes && ch === '\\' && i + 1 < text.length) {
      i++;
      continue;
    }
    if (ch === quote) return i;
  }
  return -1;
}

function findArithmeticEnd(text: string, start: number): number {
  let depth = 2;
  for (let i = start + 3; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const end = findClosingQuote(text, i, ch);
      if (end === -1) return -1;
      i = end;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function stripQuotedAndEscaped(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      out += next === '&' ? ' ' : next;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const end = findClosingQuote(text, i, ch);
      if (end === -1) {
        out += ch;
        continue;
      }
      out += ' ';
      i = end;
      continue;
    }
    if (ch === '$' && text[i + 1] === '(' && text[i + 2] === '(') {
      const end = findArithmeticEnd(text, i);
      if (end !== -1) {
        out += ' ';
        i = end;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

export function stripShellData(command: string): string {
  return stripQuotedAndEscaped(stripShellComments(stripHeredocBodies(command)));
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
