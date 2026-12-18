import { describe, expect, it } from 'vitest';
import { normalizeMathDelimiters } from './markdownMath';

describe('normalizeMathDelimiters', () => {
  it('保留严格的行内公式与块级公式', () => {
    expect(normalizeMathDelimiters('质能方程 $E = mc^2$ 完')).toBe('质能方程 $E = mc^2$ 完');
    expect(normalizeMathDelimiters('前文\n\n$$\n\\int_0^1 x dx\n$$\n\n后文')).toBe(
      '前文\n\n$$\n\\int_0^1 x dx\n$$\n\n后文'
    );
    expect(normalizeMathDelimiters('行内 $$x+y$$ 中间')).toBe('行内 $$x+y$$ 中间');
  });

  it('块级 $$ 开头行带公式内容时重新排版为块级公式，不把内容丢成 meta', () => {
    expect(normalizeMathDelimiters('$$ x^2 + y^2\n$$')).toBe('$$\nx^2 + y^2\n$$');
  });

  it('转义货币符号，不把 $100 到 $200 当公式', () => {
    expect(normalizeMathDelimiters('价格是 $100 元')).toBe('价格是 \\$100 元');
    expect(normalizeMathDelimiters('价格 $100 到 $200 之间')).toBe('价格 \\$100 到 \\$200 之间');
    expect(normalizeMathDelimiters('between $5 and $10 and $20 here')).toBe(
      'between \\$5 and \\$10 and \\$20 here'
    );
    expect(normalizeMathDelimiters('a $5, b $10')).toBe('a \\$5, b \\$10');
    expect(normalizeMathDelimiters('$100+$200=')).toBe('\\$100+\\$200=');
  });

  it('混合文本里只转义货币，仍保留真正的行内公式', () => {
    expect(normalizeMathDelimiters('价格 $100 到 $200，而 $x^2$ 是公式，$a$ 也是。')).toBe(
      '价格 \\$100 到 \\$200，而 $x^2$ 是公式，$a$ 也是。'
    );
  });

  it('未闭合的 $ 与 $$ 按字面输出，不吞掉后续正文', () => {
    expect(normalizeMathDelimiters('半截 $x^2 + 1 继续')).toBe('半截 \\$x^2 + 1 继续');
    expect(normalizeMathDelimiters('前文\n\n$$\nx^2 + y^2\n\n后文')).toBe(
      '前文\n\n\\$\\$\nx^2 + y^2\n\n后文'
    );
    expect(normalizeMathDelimiters('行内 $$x+y 没闭合')).toBe('行内 \\$\\$x+y 没闭合');
  });

  it('代码围栏、缩进代码、行内代码与已转义的 $ 原样保留', () => {
    expect(normalizeMathDelimiters('```js\nconst a = "$x^2$";\n// $100 到 $200\n```')).toBe(
      '```js\nconst a = "$x^2$";\n// $100 到 $200\n```'
    );
    expect(normalizeMathDelimiters('代码 `$x^2$` 不变')).toBe('代码 `$x^2$` 不变');
    expect(normalizeMathDelimiters('para\n\n    $100 到 $200\n\nnext $a$')).toBe(
      'para\n\n    $100 到 $200\n\nnext $a$'
    );
    expect(normalizeMathDelimiters('\\$x^2\\$ 不是公式')).toBe('\\$x^2\\$ 不是公式');
  });

  it('列表续行里的货币也会转义（不是缩进代码块）', () => {
    expect(normalizeMathDelimiters('- 价格 $100 到 $200\n  继续 $x$')).toBe(
      '- 价格 \\$100 到 \\$200\n  继续 $x$'
    );
  });
  it('块引用与列表里的围栏代码、块级公式保持原样', () => {
    const quotedCode = '> ```js\n> const a = "$100";\n> // $x^2$\n> ```';
    expect(normalizeMathDelimiters(quotedCode)).toBe(quotedCode);
    const quotedMath = '> $$\n> x^2 + y^2\n> $$';
    expect(normalizeMathDelimiters(quotedMath)).toBe(quotedMath);
    const listMath = '- $$\n  x^2 + y^2\n  $$';
    expect(normalizeMathDelimiters(listMath)).toBe(listMath);
  });

  it('原始 HTML 块与标签属性里的 $ 原样保留', () => {
    const html = '<p align="center">Price $100 to $200</p>';
    expect(normalizeMathDelimiters(html)).toBe(html);
    const attr =
      '见 <a href="https://a.com/$100" title="$5 and $10">链接</a> 和 <img src="a$b.png">';
    expect(normalizeMathDelimiters(attr)).toBe(attr);
  });

  it('自动链接 URL 里的 $ 不转义', () => {
    expect(normalizeMathDelimiters('见 https://a.com/$100 结束')).toBe(
      '见 https://a.com/$100 结束'
    );
    expect(normalizeMathDelimiters('<https://a.com/$100>')).toBe('<https://a.com/$100>');
  });
});
