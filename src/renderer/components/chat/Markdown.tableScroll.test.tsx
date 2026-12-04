import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Markdown, MarkdownLinkContext } from './Markdown';
import { setTableWrap } from './markdownTable';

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
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      contextMenuOpen: [],
      projects: [],
      disabledBuiltinTools: [],
      openLinksInBuiltinBrowser: false,
    }),
}));

const layout = { scrollWidth: 900, clientWidth: 400, gutterLeft: 16, gutterRight: 16 };
const rowBox = { left: 0, right: 500 };

function box(left: number, right: number) {
  return {
    left,
    right,
    width: right - left,
    top: 0,
    bottom: 0,
    height: 0,
    x: left,
    y: 0,
    toJSON() {
      return { left, right, width: right - left, top: 0, bottom: 0, height: 0, x: left, y: 0 };
    },
  };
}

let root: Root;
let container: HTMLElement;

function stubDom() {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('navigator', { userAgent: 'Mac', clipboard: { writeText: vi.fn() } });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // linkedom 没有布局：用 data-table-scroll 当锚点给出滚动/可视宽度，其他元素的内宽取盒子宽度
  Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollWidth', {
    configurable: true,
    get(this: Element) {
      return this.hasAttribute('data-table-scroll') ? layout.scrollWidth : 0;
    },
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: Element) {
      return this.hasAttribute('data-table-scroll')
        ? layout.clientWidth
        : this.getBoundingClientRect().width;
    },
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientLeft', {
    configurable: true,
    get: () => 0,
  });
  // 消息行（data-nav-key）、带内边距的容器（data-test-box="left,right"）与表格壳
  // （data-table-viewport）之间的差值就是可用 gutter
  Object.defineProperty(dom.window.Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: Element) {
      if (this.hasAttribute('data-nav-key')) return box(rowBox.left, rowBox.right);
      if (this.hasAttribute('data-table-viewport'))
        return box(rowBox.left + layout.gutterLeft, rowBox.right - layout.gutterRight);
      const testBox = this.getAttribute('data-test-box');
      if (testBox) {
        const [left, right] = testBox.split(',').map(Number);
        return box(left, right);
      }
      return box(0, 0);
    },
  });
  return dom;
}

async function render(
  text: string,
  inChat = true,
  wrapBody: (body: ReactNode) => ReactNode = (body) => body
) {
  const markdown = <div data-nav-key="row">{wrapBody(<Markdown text={text} />)}</div>;
  await act(async () =>
    root.render(
      inChat ? (
        <MarkdownLinkContext.Provider value={{ conversationId: 'c1', projectId: 'p1' }}>
          {markdown}
        </MarkdownLinkContext.Provider>
      ) : (
        markdown
      )
    )
  );
}

async function click(element: Element | null | undefined) {
  expect(element).toBeTruthy();
  await act(async () => {
    element?.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
}

const table = [
  '| name | latency | note |',
  '| --- | --- | --- |',
  '| beta | 412 ms | 一个很长的说明文本，用来把表格撑得比消息宽度还宽 |',
  '| alpha | 9 ms | short |',
].join('\n');

const scroller = () => container.querySelector('[data-table-scroll]');
const shell = () => container.querySelector('[data-table-viewport]') as HTMLElement | null;
const grow = () => shell()?.style.getPropertyValue('--table-hover-grow') ?? '';
const isScrollable = () => scroller()?.getAttribute('data-table-scrollable') === 'true';

beforeEach(() => {
  const dom = stubDom();
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
  layout.scrollWidth = 900;
  layout.clientWidth = 400;
  layout.gutterLeft = 16;
  layout.gutterRight = 16;
});

afterEach(async () => {
  await act(async () => root.unmount());
  setTableWrap(false);
  vi.unstubAllGlobals();
});

describe('对话页宽表格横向滚动', () => {
  it('横向溢出的表格标记为可滚动，并带上悬停滚动条/加宽类', async () => {
    await render(table);
    expect(scroller()).toBeTruthy();
    expect(isScrollable()).toBe(true);
    const cls = scroller()?.className ?? '';
    expect(cls).toContain('overflow-x-auto');
    expect(cls).toContain('enso-table-scroll');
    // 外扩量集中由 --table-hover-grow 驱动（CSS 里左右各一份）
    expect(grow()).toBe('16px');
  });

  it('不溢出的表格不加滚动条/加宽类', async () => {
    layout.clientWidth = 900;
    await render(table);
    expect(scroller()).toBeTruthy();
    expect(isScrollable()).toBe(false);
    expect(scroller()?.className).not.toContain('enso-table-scroll');
  });

  it('对话页之外（设置页、文件预览等复用点）不加滚动条/加宽类', async () => {
    await render(table, false);
    expect(scroller()).toBeTruthy();
    expect(isScrollable()).toBe(false);
    expect(scroller()?.className).not.toContain('enso-table-scroll');
  });

  it('左右对称外扩：外扩量取两侧 gutter 的较小值，中心不动', async () => {
    // 左 6px、右 16px：只能按小的那侧让，否则会把表格推出消息容器的可用区
    layout.gutterLeft = 6;
    await render(table);
    expect(grow()).toBe('6px');
  });

  it('窄容器（消息列没有可用 gutter）把外扩量收敛到 0', async () => {
    layout.gutterLeft = 0;
    layout.gutterRight = 0;
    await render(table);
    expect(isScrollable()).toBe(true);
    expect(grow()).toBe('0px');
  });

  it('卡片里的表格只吃卡片自己的内边距，不外扩到卡片边框之外', async () => {
    // 消息行 0–500，卡片内容层 20–480（px-3），表格壳 32–468：离消息行 32px，离卡片边只有 12px。
    // 按消息行算会外扩 16px，压到卡片边框上、被 overflow-hidden 裁掉或撑出卡片内横向滚动条。
    layout.gutterLeft = 32;
    layout.gutterRight = 32;
    await render(table, true, (body) => <div data-test-box="20,480">{body}</div>);
    expect(isScrollable()).toBe(true);
    expect(grow()).toBe('12px');
  });

  it('列表缩进只占一侧时，另一侧继续向外找可让出的空间', async () => {
    // 列表容器 16–484，表格壳 36–484：左侧有 20px 缩进，右侧贴边；右侧只能用消息行的 px-4（16px）
    layout.gutterLeft = 36;
    layout.gutterRight = 16;
    await render(table, true, (body) => <div data-test-box="16,484">{body}</div>);
    expect(grow()).toBe('16px');
  });

  it('换行开关照常工作：换行后表格铺满容器，不再标记可滚动', async () => {
    await render(table);
    expect(isScrollable()).toBe(true);
    const wrapButton = () =>
      [...container.querySelectorAll('button')].find((button) =>
        ['Wrap lines', 'Disable line wrap'].includes(button.getAttribute('title') ?? '')
      );
    await click(wrapButton());
    expect(container.querySelector('table')?.getAttribute('data-wrap')).toBe('true');
    // 换行后表格铺满容器，量出来的不溢出
    layout.clientWidth = 900;
    await act(async () => {
      window.dispatchEvent(new window.Event('resize'));
    });
    expect(isScrollable()).toBe(false);
  });
});
