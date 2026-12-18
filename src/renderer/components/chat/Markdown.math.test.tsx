import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Markdown } from './Markdown';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars?.[name] ?? '')),
  }),
}));
vi.mock('@/lib/sidePanelDock', () => ({
  openSidePanelFile: vi.fn(),
  openSidePanelBrowserUrl: vi.fn(),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));
vi.mock('./CodeBlock', () => ({
  CodeBlock: ({ code }: { code: string }) => <pre data-testid="code">{code}</pre>,
}));
vi.mock('./MermaidRenderer', () => ({ MermaidRenderer: () => null }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      contextMenuOpen: [],
      projects: [],
      disabledBuiltinTools: [],
      openLinksInBuiltinBrowser: false,
    }),
}));

let root: Root;
let container: HTMLElement;

function stubDom() {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('navigator', { userAgent: 'Mac', clipboard: { writeText: vi.fn() } });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return dom;
}

async function render(text: string, streaming = false) {
  await act(async () => root.render(<Markdown text={text} streaming={streaming} />));
}

beforeEach(() => {
  const dom = stubDom();
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('Markdown 公式', () => {
  it('行内 $...$ 渲染成 KaTeX', async () => {
    await render('质能方程 $E = mc^2$ 是相对的。');
    expect(container.querySelector('.katex')).not.toBeNull();
    expect(container.querySelector('.katex-display')).toBeNull();
    expect(container.textContent).toContain('是相对的。');
    expect(container.textContent).not.toContain('$');
  });

  it('块级 $$...$$ 渲染成 katex-display', async () => {
    await render('推导：\n\n$$\n\\int_0^1 x^2 dx = \\frac{1}{3}\n$$\n\n结束。');
    expect(container.querySelector('.katex-display .katex')).not.toBeNull();
    expect(container.textContent).toContain('结束。');
  });

  it('块级 $$ 开头行带公式内容时仍渲染出公式内容', async () => {
    await render('$$ x^2 + y^2\n$$');
    const display = container.querySelector('.katex-display');
    expect(display).not.toBeNull();
    expect(display?.querySelector('annotation')?.textContent).toContain('x^2 + y^2');
  });

  it('代码围栏与行内代码里的 $ 不触发公式', async () => {
    await render('```js\nconst a = "$x^2$";\n```\n\n行内 `$y$` 不是公式');
    expect(container.querySelector('.katex')).toBeNull();
    expect(container.querySelector('[data-testid="code"]')?.textContent).toContain('$x^2$');
    expect(container.querySelector('code')?.textContent).toBe('$y$');
  });

  it('普通文本里的货币 $100 不被误判成公式', async () => {
    await render('价格 $100 到 $200 之间，between $5 and $10。');
    expect(container.querySelector('.katex')).toBeNull();
    expect(container.textContent).toContain('价格 $100 到 $200 之间');
    expect(container.textContent).toContain('between $5 and $10');
  });

  it('流式输出里未闭合的 $ 与 $$ 不炸、不吞掉后续内容', async () => {
    await render('半截 $x^2 + 1 还在写', true);
    expect(container.querySelector('.katex')).toBeNull();
    expect(container.textContent).toContain('$x^2 + 1 还在写');

    await render('$$\nx^2 + y^2\n\n后文正常段落', true);
    expect(container.querySelector('.katex')).toBeNull();
    expect(container.textContent).toContain('后文正常段落');

    // 闭合后同一段文本恢复成公式
    await render('$$\nx^2 + y^2\n$$\n\n后文正常段落', true);
    expect(container.querySelector('.katex-display')).not.toBeNull();
    expect(container.textContent).toContain('后文正常段落');
  });

  it('写坏的 TeX 渲染成 katex-error，不抛错也不拖垮整条消息', async () => {
    await render('坏公式 $\\frac{1}$ 后面的文字还在。');
    expect(container.querySelector('.katex-error')).not.toBeNull();
    expect(container.textContent).toContain('后面的文字还在。');
  });

  it('转义的 \\$ 保持字面，不参与公式', async () => {
    await render('\\$x^2\\$ 不是公式');
    expect(container.querySelector('.katex')).toBeNull();
    expect(container.textContent).toContain('$x^2$ 不是公式');
  });
  it('块引用与列表里的块级公式能渲染成 KaTeX', async () => {
    await render('> $$\n> x^2 + y^2\n> $$');
    expect(container.querySelector('.katex-display annotation')?.textContent).toContain(
      'x^2 + y^2'
    );

    await render('- $$\n  x^2 + y^2\n  $$');
    expect(container.querySelector('.katex-display annotation')?.textContent).toContain(
      'x^2 + y^2'
    );
  });

  it('块引用围栏代码里的 $ 不被转义', async () => {
    await render('> ```js\n> const price = "$100";\n> ```');
    expect(container.textContent).toContain('$100');
    expect(container.textContent).not.toContain('\\$100');
  });

  it('GFM 自动链接里的 $ 不被转义', async () => {
    await render('见 https://a.com/$100 结束');
    const link = container.querySelector('a');
    expect(link?.getAttribute('href')).toBe('https://a.com/$100');
    expect(link?.textContent).toBe('https://a.com/$100');
  });
});
