import { parseHTML } from 'linkedom';
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TimelineItem } from '@/stores/sessions/timeline';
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
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', undefined);
  const host = window.document.getElementById('root') as unknown as HTMLElement;
  const root = createRoot(host);
  await act(async () => root.render(createElement(TimelineRow, { item: userItem(text) })));
  const body = () => host.querySelector('[data-collapsible-body]') as HTMLElement | null;
  const toggle = () => host.querySelector('[data-collapsible-toggle]') as HTMLElement | null;
  return { host, body, toggle, unmount: () => act(async () => root.unmount()) };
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
});
