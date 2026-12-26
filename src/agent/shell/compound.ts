/** 一条语句与它后面的分隔符（; ;; ;& && || & 换行，末尾为空串） */
export interface ShellStatement {
  text: string;
  end: string;
}

/**
 * 语句里影响执行环境的一步。复合语句以 open 开始、close 结束，两者总是成对：
 * - body：then / do，前面的条件已经执行
 * - next：elif / else / ;; / ;&，换到另一个分支；last 表示 else，不会出现一个分支都不执行的情况
 * - pipe：前一个命令是管道成员或后台命令
 * - end：语句结束，text 是去掉前缀关键字与括号后的语句
 */
export type ShellStep =
  | { op: 'command'; name: string; text: string; piped: boolean }
  | { op: 'open'; kind: BlockKind; optional: boolean; defines?: string }
  | { op: 'body' }
  | { op: 'next'; last: boolean; falls: boolean }
  | { op: 'close' }
  | { op: 'pipe' }
  | { op: 'end'; statement: string; text: string };

type BlockKind = 'subshell' | 'group' | 'if' | 'loop' | 'case';

/** args 是数组、extglob 等不含命令的括号；case 的 at 表示读到哪一部分 */
interface Block {
  kind: BlockKind | 'args';
  at?: 'subject' | 'in' | 'pattern' | 'clause';
  /** 括号前正在读的命令，收尾后接着读 */
  outer: { command: OpenCommand | null; start: boolean };
}

/** 还没读完的命令：step.text 先取到语句末尾，读到管道或右括号时再截短 */
interface OpenCommand {
  step: Extract<ShellStep, { op: 'command' }>;
  source: string;
  from: number;
}

const WORD = /(?:\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[^\s\\'"|()<>])+/y;
const FUNCTION_PARENS = /\s*\(\s*\)/y;
const CLOSERS: Record<string, BlockKind> = { fi: 'if', done: 'loop', esac: 'case', '}': 'group' };
const OPENERS: Record<string, BlockKind> = {
  if: 'if',
  while: 'loop',
  until: 'loop',
  for: 'loop',
  select: 'loop',
  case: 'case',
  '{': 'group',
};

/** 按 shell 语法认出命令位置上的关键字与括号；当参数或文字用的 then、do、{ 不算 */
export function shellSteps(statements: readonly ShellStatement[]): ShellStep[] {
  const steps: ShellStep[] = [];
  const blocks: Block[] = [];
  let parens = 0;
  let defines: string | undefined;
  let before = '';

  for (const { text, end } of statements) {
    let command: OpenCommand | null = null;
    let first = -1;
    // 接下来的单词是不是命令或关键字
    let start = blocks.at(-1)?.kind !== 'args';
    let piped = false;

    const finish = (to: number) => {
      if (command?.source === text) command.step.text = text.slice(command.from, to);
      command = null;
    };
    const begin = (name: string, from: number) => {
      command = {
        step: { op: 'command', name, text: text.slice(from), piped },
        source: text,
        from,
      };
      steps.push(command.step);
      if (first === -1) first = from;
      defines = undefined;
      start = false;
    };
    const open = (kind: Block['kind'], at?: Block['at']) => {
      blocks.push({ kind, at, outer: { command, start } });
      if (kind === 'args') return;
      const optional = piped || before === '&&' || before === '||';
      steps.push({ op: 'open', kind, optional, defines });
      defines = undefined;
      before = '';
      command = null;
      piped = false;
      start = true;
    };
    const close = () => {
      const block = blocks.pop();
      if (!block) return;
      if (block.kind !== 'args') steps.push({ op: 'close' });
      ({ command, start } = block.outer);
    };

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const block = blocks.at(-1);
      if (/\s/.test(ch)) continue;
      if (ch === '(') {
        parens++;
        if (block?.at === 'pattern') {
          // 模式前可选的 ( 不成对，后面紧跟的 ) 结束模式
          if (i > 0 && /[?*+@!]/.test(text[i - 1])) open('args');
          else parens--;
        } else if (block?.kind !== 'args' && (start || /[$<>]/.test(text[i - 1] ?? ''))) {
          open('subshell');
        } else open('args');
        continue;
      }
      if (ch === ')') {
        if (block?.at === 'pattern') {
          block.at = 'clause';
          start = true;
          continue;
        }
        if (parens === 0) continue;
        parens--;
        finish(i);
        while (blocks.length > 0) {
          const { kind } = blocks[blocks.length - 1];
          close();
          if (kind === 'args' || kind === 'subshell') break;
        }
        continue;
      }
      if (ch === '|') {
        if (block?.kind === 'args' || block?.at === 'pattern') continue;
        finish(i);
        steps.push({ op: 'pipe' });
        piped = true;
        start = true;
        continue;
      }
      WORD.lastIndex = i;
      const word = WORD.exec(text)?.[0];
      if (!word) {
        if (!/[<>]/.test(ch)) start = false;
        continue;
      }
      const from = i;
      i += word.length - 1;

      if (block?.at && block.at !== 'clause') {
        if (block.at === 'subject') block.at = 'in';
        else if (block.at === 'in' && word === 'in') block.at = 'pattern';
        else if (block.at === 'pattern' && word === 'esac') close();
        continue;
      }
      // 重定向的 fd 与目标不是命令
      const redirect = /[<>]\s*$/.test(text.slice(Math.max(0, from - 8), from));
      if (!start || block?.kind === 'args' || redirect) continue;
      if (/^(?:\d+|&)$/.test(word) && /[<>]/.test(text[i + 1] ?? '')) continue;

      if (word === '!' || word === 'time' || word.startsWith('-')) continue;
      if (block && CLOSERS[word] === block.kind) {
        close();
        start = true;
        continue;
      }
      if (block?.kind === 'if' && word === 'then') {
        steps.push({ op: 'body' });
        continue;
      }
      if (block?.kind === 'if' && (word === 'elif' || word === 'else')) {
        steps.push({ op: 'next', last: word === 'else', falls: false });
        continue;
      }
      if (block?.kind === 'loop' && word === 'do') {
        steps.push({ op: 'body' });
        continue;
      }
      if (Object.hasOwn(OPENERS, word)) {
        // for、select、case 后面跟的是单词；它们自己也算一条命令，语句文本从这里开始
        const takesWords = word === 'for' || word === 'select' || word === 'case';
        if (takesWords) {
          begin(word, from);
          command = null;
          start = true;
        }
        open(OPENERS[word], word === 'case' ? 'subject' : undefined);
        start = !takesWords;
        continue;
      }
      const defined = functionNameAt(text, from, word);
      if (defined) {
        defines = defined.name;
        i = defined.end - 1;
        continue;
      }
      begin(word, from);
    }
    finish(text.length);
    if (text) {
      steps.push({ op: 'end', statement: text, text: text.slice(Math.max(first, 0)) });
      before = end;
    }
    if (end === '&') steps.push({ op: 'pipe' });
    const block = blocks.at(-1);
    if (block?.at === 'clause' && end.startsWith(';') && end !== ';') {
      block.at = 'pattern';
      steps.push({ op: 'next', last: false, falls: end !== ';;' });
    }
  }
  return steps;
}

/** index 处的 name() 或 function name：返回函数名与函数体之前的位置 */
function functionNameAt(
  text: string,
  index: number,
  word: string
): { name: string; end: number } | null {
  let name = word;
  let end = index + word.length;
  if (word === 'function') {
    while (/[ \t]/.test(text[end] ?? '')) end++;
    WORD.lastIndex = end;
    const next = WORD.exec(text)?.[0];
    if (!next) return null;
    name = next;
    end += next.length;
  }
  FUNCTION_PARENS.lastIndex = end;
  if (FUNCTION_PARENS.test(text)) return { name, end: FUNCTION_PARENS.lastIndex };
  return word === 'function' ? { name, end } : null;
}
