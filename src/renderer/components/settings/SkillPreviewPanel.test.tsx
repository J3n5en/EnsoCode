import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SkillPreviewPanel } from './SkillPreviewPanel';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
// 桩只保留 CodeBlock 可观察的契约（渲染出这段代码），不让 shiki 的高亮拖慢这条用例
vi.mock('@/components/chat/CodeBlock', () => ({
  CodeBlock: ({ code }: { code: string }) => <pre data-test-code="">{code}</pre>,
}));
vi.mock('@/components/chat/MermaidRenderer', () => ({ MermaidRenderer: () => null }));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));
vi.mock('@/components/ui/context-menu', () => {
  const Wrap = ({ children }: { children?: React.ReactNode }) => <span>{children}</span>;
  return {
    ContextMenu: Wrap,
    ContextMenuPopup: Wrap,
    ContextMenuTrigger: () => null,
    ContextMenuItem: Wrap,
  };
});
vi.mock('@/lib/sidePanelDock', () => ({
  openSidePanelFile: vi.fn(),
  openFileInProject: vi.fn(),
  openSidePanelBrowserUrl: vi.fn(),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      contextMenuOpen: [],
      projects: [],
      disabledBuiltinTools: [],
      openLinksInBuiltinBrowser: true,
    }),
}));

let root: Root;
let container: HTMLElement;
const onClose = vi.fn();

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('navigator', { userAgent: 'Linux' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
  onClose.mockReset();
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function render(body: string) {
  await act(async () => root.render(<SkillPreviewPanel body={body} onClose={onClose} />));
}

const LONG_LINE = `长行:${'a'.repeat(4000)}`;
const FIXTURE = [
  '---',
  'name: 中文技能',
  '---',
  '# 技能说明',
  '',
  '这是一段中文正文，用来确认预览里的中日韩字符正常渲染。',
  '',
  '```ts',
  'const answer = 42;',
  '```',
  '',
  LONG_LINE,
  '',
  '<img src=x onerror="alert(1)">',
  '<script>alert(2)</script>',
].join('\n');

describe('SKILL.md 预览', () => {
  it('代码块、中文、超长行与内联 HTML 都能渲染，不崩', async () => {
    await render(FIXTURE);
    const html = container.innerHTML;
    expect(html).toContain('data-enso="skill-preview"');
    expect(html).toContain('技能说明');
    expect(html).toContain('这是一段中文正文');
    expect(html).toContain('<pre');
    expect(html).toContain('const answer = 42;');
    expect(html).toContain('aaaa');
    // 原始 HTML 按文本转义展示，不会变成活的 img / script 元素
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script>alert(2)</script>');
    expect(html).toContain('&lt;img src=x onerror="alert(1)"&gt;');
  });

  it('空 SKILL.md 显示一句说明而不是空白面板', async () => {
    await render('   \n');
    expect(container.innerHTML).toContain('This SKILL.md is empty');
  });

  it('只有中文名的技能正文同样可渲染', async () => {
    await render('# 只有中文\n\n内容');
    expect(container.innerHTML).toContain('只有中文');
  });

  it('右上角的关闭按钮把面板交给调用方收起', async () => {
    await render('# 技能说明');
    const close = container.querySelector('[aria-label="Close preview"]');
    expect(close).not.toBeNull();
    await act(async () => {
      close?.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
