import { parseHTML } from 'linkedom';
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { ChatSearchHighlightContext } from './highlightQuery';
import { TimelineRow } from './TimelineRow';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) => select({}),
}));
vi.mock('@/stores/sessions', () => ({ useSessionsStore: () => null }));
vi.mock('./Markdown', () => ({
  Markdown: ({ text }: { text: string }) => createElement('div', { 'data-markdown': '' }, text),
  LocalFileTrigger: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('./EditDiff', () => ({ EditDiff: () => null }));
vi.mock('./ReadFileView', () => ({ ReadFileView: () => null }));

const LONG_TEXT = `第一行\n${'很长的用户消息内容 '.repeat(80)}\n最后一行`;

function userItem(text: string): TimelineItem {
  return { kind: 'user', key: '0', images: [], text };
}

async function mount(text: string, contentHeight: number) {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window.HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get: () => contentHeight,
  });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', undefined);
  const host = window.document.getElementById('root') as unknown as HTMLElement;
  const root = createRoot(host);
  const item = userItem(text);
  /** 会话内搜索：activeKey 是当前命中所在的行 */
  const search = (query: string, activeKey: string, activeNth: number) =>
    act(async () =>
      root.render(
        createElement(
          ChatSearchHighlightContext.Provider,
          { value: { query, activeKey, activeNth } },
          createElement(TimelineRow, { item })
        )
      )
    );
  await search('', '', -1);
  const body = () => host.querySelector('[data-collapsible-body]') as HTMLElement | null;
  const toggle = () => host.querySelector('[data-collapsible-toggle]') as HTMLElement | null;
  return { window, host, body, toggle, search, unmount: () => act(async () => root.unmount()) };
}

describe('超长用户消息默认收缩与展开', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('超过高度上限时默认收缩，保留全文 DOM，点击展开 / 收起', async () => {
    const { body, toggle, unmount } = await mount(LONG_TEXT, 800);
    expect(body()?.hasAttribute('data-clipped')).toBe(true);
    expect(body()?.className).toContain('mask-b-from');
    expect(body()?.style.maxHeight).toBe('320px');
    expect(body()?.textContent).toContain('最后一行');
    expect(toggle()?.textContent).toBe('Show full text');
    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle()?.hasAttribute('data-quote-skip')).toBe(true);

    await act(async () => toggle()?.click());
    expect(body()?.hasAttribute('data-clipped')).toBe(false);
    expect(body()?.style.maxHeight).toBe('');
    expect(body()?.textContent).toContain('最后一行');
    expect(toggle()?.textContent).toBe('Show less');
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');

    await act(async () => toggle()?.click());
    expect(body()?.hasAttribute('data-clipped')).toBe(true);
    expect(toggle()?.textContent).toBe('Show full text');
    await unmount();
  });

  it('未超过高度上限时不显示收缩入口，也不渐隐', async () => {
    const { body, toggle, unmount } = await mount('短消息', 80);
    expect(body()?.hasAttribute('data-clipped')).toBe(false);
    expect(toggle()).toBeNull();
    await unmount();
  });

  it('主 agent 的 Markdown 长消息同样默认收缩，展开不破坏 Markdown 渲染', async () => {
    const { host, body, toggle, unmount } = await mount(
      `<message-from-main-agent>\n${LONG_TEXT}\n</message-from-main-agent>`,
      800
    );
    expect(host.querySelector('[data-markdown]')?.textContent).toContain('最后一行');
    expect(body()?.hasAttribute('data-clipped')).toBe(true);
    expect(toggle()?.textContent).toBe('Show full text');

    await act(async () => toggle()?.click());
    expect(body()?.hasAttribute('data-clipped')).toBe(false);
    expect(host.querySelector('[data-markdown]')?.textContent).toContain('最后一行');
    expect(toggle()?.textContent).toBe('Show less');
    await unmount();
  });

  it.each([
    ['/命令', `/goal ${LONG_TEXT}`],
    [
      '技能',
      `<skill name="diffs" location="/tmp/diffs/SKILL.md">\n# diffs\n</skill>\n\n${LONG_TEXT}`,
    ],
  ])('以%s开头的长消息同样默认收缩', async (_, text) => {
    const { body, toggle, unmount } = await mount(text, 800);
    expect(body()?.hasAttribute('data-clipped')).toBe(true);
    expect(body()?.textContent).toContain('最后一行');
    await act(async () => toggle()?.click());
    expect(body()?.hasAttribute('data-clipped')).toBe(false);
    await unmount();
  });

  it('会话内搜索跳到这条消息时自动展开，命中不会藏在裁切区里', async () => {
    const { body, toggle, search, unmount } = await mount(LONG_TEXT, 800);
    await search('最后', 'other-row', 0);
    expect(body()?.hasAttribute('data-clipped')).toBe(true);

    await search('最后', '0', 0);
    expect(body()?.hasAttribute('data-clipped')).toBe(false);
    // 仍可手动收起；换查询词再次命中时重新展开
    await act(async () => toggle()?.click());
    expect(body()?.hasAttribute('data-clipped')).toBe(true);
    await search('一行', '0', 0);
    expect(body()?.hasAttribute('data-clipped')).toBe(false);
    await unmount();
  });

  it('键盘聚焦到裁切区里的链接时展开，不把预览滚离开头', async () => {
    const { window, body, unmount } = await mount(LONG_TEXT, 800);
    const preview = body() as HTMLElement;
    // 浏览器会为聚焦滚动 overflow: hidden 的容器
    preview.scrollTop = 400;
    await act(async () => {
      preview.dispatchEvent(new window.Event('scroll') as unknown as Event);
    });
    expect(body()?.hasAttribute('data-clipped')).toBe(false);
    await unmount();
  });

  it('滚到长消息底部点收起后，消息开头回到视口内', async () => {
    const { host, body, toggle, unmount } = await mount(LONG_TEXT, 4000);
    await act(async () => toggle()?.click());
    // 视口高 600，消息开头在内容 1000 处，用户已滚到 4500（消息底部附近）
    host.setAttribute('data-virtuoso-scroller', '');
    Object.assign(host, { scrollTop: 4500, clientHeight: 600 });
    Object.defineProperty(host, 'scrollHeight', { value: 9000 });
    const rect = (top: number, height: number) => ({ top, bottom: top + height }) as DOMRect;
    host.getBoundingClientRect = () => rect(0, 600);
    (body() as HTMLElement).getBoundingClientRect = () => rect(1000 - host.scrollTop, 320);

    await act(async () => toggle()?.click());
    const top = 1000 - host.scrollTop;
    expect(top).toBeGreaterThanOrEqual(0);
    expect(top).toBeLessThan(600);
    await unmount();
  });
});
