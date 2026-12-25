import { parseHTML } from 'linkedom';
import { act, type ComponentProps, createElement, type ReactElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLayoutAnimating } from '@/stores/layoutAnimation';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { MessageTimeline } from './MessageTimeline';

type VirtuosoProps = {
  atBottomStateChange: (value: boolean) => void;
  followOutput: (isAtBottom: boolean) => unknown;
  initialTopMostItemIndex: unknown;
  scrollerRef: (el: unknown) => void;
};

let virtuosoProps: VirtuosoProps | null = null;

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => ({ useSettingsStore: () => false }));
vi.mock('@/stores/sessions/timeline', () => ({
  historyPageChrome: () => 'none',
  shouldPrefetchOlderHistory: () => false,
}));
vi.mock('@/components/secretary/useSecretaryFace', () => ({ useSecretaryFace: () => null }));
vi.mock('@/components/secretary/SecretaryAvatar', () => ({ SecretaryAvatar: () => null }));
vi.mock('@/components/ui/button', () => ({
  Button: (props: ComponentProps<'button'>) =>
    createElement('button', { type: 'button', ...props }),
}));
vi.mock('react-virtuoso', () => ({
  Virtuoso: (props: VirtuosoProps) => {
    virtuosoProps = props;
    return null;
  },
}));
vi.mock('./chatHost', () => ({ useChatHost: () => null }));
vi.mock('./NavRail', () => ({ NavRail: () => null }));
vi.mock('./WelcomeSuggestions', () => ({ WelcomeSuggestions: () => null }));
vi.mock('./useFoldedTimeline', () => ({ useFoldedTimeline: (items: unknown) => items }));
vi.mock('./TimelineRow', () => ({
  TimelineRow: () => createElement('p', null, 'row'),
  ReplyHeader: () => null,
  RetryTurnButton: () => null,
  isCompactRow: () => false,
  isToolStepRow: () => false,
}));

const makeItems = (keys = ['u1', 'u2', 'u3']) =>
  keys.map((key) => ({ kind: 'user', key, text: key })) as unknown as TimelineItem[];

const geometry = { scrollHeight: 2000, clientHeight: 500 };
let layout = new Map<string, { top: number; height: number }>();
let scrollTops = new WeakMap<Element, number>();
let roots: { root: Root; container: HTMLElement }[] = [];
let rafId = 0;
let rafQueue = new Map<number, FrameRequestCallback>();

async function runFrame() {
  const pending = [...rafQueue.values()];
  rafQueue.clear();
  await act(async () => {
    for (const callback of pending) callback(0);
  });
}

function resetLayout() {
  layout = new Map([
    ['u1', { top: 0, height: 400 }],
    ['u2', { top: 400, height: 400 }],
    ['u3', { top: 800, height: 400 }],
  ]);
}

function rect(top: number, height: number) {
  return {
    top,
    bottom: top + height,
    left: 0,
    right: 800,
    width: 800,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

async function mountTimeline(props: ComponentProps<typeof MessageTimeline>) {
  return mountElement(createElement(MessageTimeline, props));
}

async function mountElement(element: ReactElement) {
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  const entry = { root, container };
  roots.push(entry);
  await act(async () => root.render(element));
  await runFrame();
  const scroller = container.querySelector('.overflow-y-auto') as HTMLElement | null;
  return { ...entry, scroller };
}

async function unmountTimeline(entry: { root: Root; container: HTMLElement }) {
  roots = roots.filter((item) => item !== entry);
  await act(async () => entry.root.unmount());
  entry.container.remove();
}

const fire = (el: Element, type: string, bubbles = true) =>
  act(async () => {
    el.dispatchEvent(new window.Event(type, { bubbles }));
  });

async function swipeUp(scroller: HTMLElement, top: number) {
  await fire(scroller, 'touchstart');
  scroller.scrollTop = top;
  await fire(scroller, 'scroll', false);
  await fire(scroller, 'touchend');
  await act(async () => vi.advanceTimersByTime(500));
}

const bottomButton = (container: HTMLElement) =>
  [...container.querySelectorAll('button')].find((el) => el.textContent === 'Scroll to bottom');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { window } = parseHTML('<html><body></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  rafId = 0;
  rafQueue = new Map();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    rafId += 1;
    rafQueue.set(rafId, callback);
    return rafId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    rafQueue.delete(id);
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  geometry.scrollHeight = 2000;
  geometry.clientHeight = 500;
  resetLayout();
  scrollTops = new WeakMap();
  Object.defineProperty(window.HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get: () => geometry.scrollHeight,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => geometry.clientHeight,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get() {
      return scrollTops.get(this) ?? 0;
    },
    set(value: number) {
      const max = Math.max(0, geometry.scrollHeight - geometry.clientHeight);
      scrollTops.set(this, Math.max(0, Math.min(value, max)));
    },
  });
  Object.defineProperty(window.HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: HTMLElement) {
      if (this.classList?.contains('overflow-y-auto')) return rect(0, geometry.clientHeight);
      const key = this.getAttribute?.('data-nav-key');
      if (key && layout.has(key)) {
        let node: Element | null = this.parentElement;
        while (node && !node.classList?.contains('overflow-y-auto')) node = node.parentElement;
        const scrollTop = node ? (scrollTops.get(node) ?? 0) : 0;
        const row = layout.get(key)!;
        return rect(row.top - scrollTop, row.height);
      }
      return rect(0, 0);
    },
  });
  virtuosoProps = null;
});

afterEach(async () => {
  for (const entry of [...roots]) await unmountTimeline(entry);
  setLayoutAnimating(false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('MessageTimeline 会话滚动位置记忆（全量渲染）', () => {
  it('切走再切回时恢复用户原先的非底部位置', async () => {
    const items = makeItems();
    const first = await mountTimeline({
      items,
      busy: false,
      running: false,
      emptyTitle: 'Project',
      virtualize: false,
      conversationId: 'a',
    });
    if (!first.scroller) throw new Error('Missing scroller');
    expect(first.scroller.scrollTop).toBe(1500);
    await swipeUp(first.scroller, 300);
    expect(bottomButton(first.container)).toBeDefined();
    await unmountTimeline(first);

    const second = await mountTimeline({
      items,
      busy: false,
      running: false,
      emptyTitle: 'Project',
      virtualize: false,
      conversationId: 'a',
    });
    if (!second.scroller) throw new Error('Missing scroller');
    expect(second.scroller.scrollTop).toBe(300);
    expect(bottomButton(second.container)).toBeDefined();
  });

  it('分别记住每个会话的位置：非底部会话恢复，底部会话仍回到底部并跟随', async () => {
    const items = makeItems();
    const a = await mountTimeline({
      items,
      busy: false,
      running: false,
      emptyTitle: 'Project',
      virtualize: false,
      conversationId: 'a',
    });
    if (!a.scroller) throw new Error('Missing scroller');
    await swipeUp(a.scroller, 300);
    await unmountTimeline(a);

    const b = await mountTimeline({
      items,
      busy: false,
      running: false,
      emptyTitle: 'Project',
      virtualize: false,
      conversationId: 'b',
    });
    if (!b.scroller) throw new Error('Missing scroller');
    expect(b.scroller.scrollTop).toBe(1500);
    await unmountTimeline(b);

    geometry.scrollHeight = 2600;
    const aAgain = await mountTimeline({
      items,
      busy: false,
      running: false,
      emptyTitle: 'Project',
      virtualize: false,
      conversationId: 'a',
    });
    if (!aAgain.scroller) throw new Error('Missing scroller');
    expect(aAgain.scroller.scrollTop).toBe(300);
    await unmountTimeline(aAgain);

    const bAgain = await mountTimeline({
      items,
      busy: false,
      running: false,
      emptyTitle: 'Project',
      virtualize: false,
      conversationId: 'b',
    });
    if (!bAgain.scroller) throw new Error('Missing scroller');
    expect(bAgain.scroller.scrollTop).toBe(2100);
  });

  it('切回时按锚点恢复，不因上方布局变化漂移', async () => {
    const items = makeItems();
    const first = await mountTimeline({
      items,
      busy: false,
      running: false,
      emptyTitle: 'Project',
      virtualize: false,
      conversationId: 'anchor',
    });
    if (!first.scroller) throw new Error('Missing scroller');
    await swipeUp(first.scroller, 500);
    await unmountTimeline(first);

    // 离开期间上方第一行变高 200px，锚点行 u2 从 400 移到 600
    layout.set('u1', { top: 0, height: 600 });
    layout.set('u2', { top: 600, height: 400 });
    layout.set('u3', { top: 1000, height: 400 });

    const second = await mountTimeline({
      items,
      busy: false,
      running: false,
      emptyTitle: 'Project',
      virtualize: false,
      conversationId: 'anchor',
    });
    if (!second.scroller) throw new Error('Missing scroller');
    expect(second.scroller.scrollTop).toBe(700);
  });

  it('加载中切走不会把已记住的位置覆盖成默认底部', async () => {
    const items = makeItems();
    const first = await mountTimeline({
      items,
      busy: false,
      running: false,
      emptyTitle: 'Project',
      virtualize: false,
      conversationId: 'loading',
    });
    if (!first.scroller) throw new Error('Missing scroller');
    await swipeUp(first.scroller, 300);
    await unmountTimeline(first);

    const loading = await mountTimeline({
      items: [],
      busy: true,
      running: false,
      emptyTitle: 'Project',
      virtualize: false,
      conversationId: 'loading',
    });
    expect(loading.scroller).toBeNull();
    await unmountTimeline(loading);

    const again = await mountTimeline({
      items,
      busy: false,
      running: false,
      emptyTitle: 'Project',
      virtualize: false,
      conversationId: 'loading',
    });
    if (!again.scroller) throw new Error('Missing scroller');
    expect(again.scroller.scrollTop).toBe(300);
  });

  it('StrictMode 下切回仍恢复非底部位置', async () => {
    const items = makeItems();
    const first = await mountTimeline({
      items,
      busy: false,
      running: false,
      emptyTitle: 'Project',
      virtualize: false,
      conversationId: 'strict',
    });
    if (!first.scroller) throw new Error('Missing scroller');
    await swipeUp(first.scroller, 300);
    await unmountTimeline(first);

    const second = await mountElement(
      createElement(
        StrictMode,
        null,
        createElement(MessageTimeline, {
          items,
          busy: false,
          running: false,
          emptyTitle: 'Project',
          virtualize: false,
          conversationId: 'strict',
        })
      )
    );
    if (!second.scroller) throw new Error('Missing scroller');
    expect(second.scroller.scrollTop).toBe(300);
    expect(bottomButton(second.container)).toBeDefined();
  });
});

function TimelineHost({
  conversationId,
  items,
  busy = false,
}: {
  conversationId: string;
  items: TimelineItem[];
  busy?: boolean;
}) {
  return createElement(MessageTimeline, {
    key: conversationId,
    conversationId,
    items,
    busy,
    running: false,
    emptyTitle: 'Project',
    virtualize: false,
  });
}

describe('MessageTimeline 主会话 ↔ 子代理 tab 切换', () => {
  it('ChatView 保持挂载只换 key 时，主/子会话各自恢复位置且子会话加载中切走不丢', async () => {
    const items = makeItems();
    const host = await mountElement(
      createElement(TimelineHost, { conversationId: 'parent', items })
    );
    if (!host.scroller) throw new Error('Missing scroller');
    await swipeUp(host.scroller, 300);

    await act(async () =>
      host.root.render(createElement(TimelineHost, { conversationId: 'child', items }))
    );
    await runFrame();
    let scroller = host.container.querySelector('.overflow-y-auto') as HTMLElement | null;
    if (!scroller) throw new Error('Missing child scroller');
    expect(scroller.scrollTop).toBe(1500);
    await swipeUp(scroller, 600);

    await act(async () =>
      host.root.render(createElement(TimelineHost, { conversationId: 'parent', items }))
    );
    await runFrame();
    scroller = host.container.querySelector('.overflow-y-auto') as HTMLElement | null;
    if (!scroller) throw new Error('Missing parent scroller');
    expect(scroller.scrollTop).toBe(300);

    // 切回子代理时历史还在加载（无滚动容器），立即切走也不应把子会话位置覆盖掉
    await act(async () =>
      host.root.render(
        createElement(TimelineHost, { conversationId: 'child', items: [], busy: true })
      )
    );
    await runFrame();
    expect(host.container.querySelector('.overflow-y-auto')).toBeNull();

    await act(async () =>
      host.root.render(createElement(TimelineHost, { conversationId: 'parent', items }))
    );
    await runFrame();
    scroller = host.container.querySelector('.overflow-y-auto') as HTMLElement | null;
    if (!scroller) throw new Error('Missing parent scroller');
    expect(scroller.scrollTop).toBe(300);

    await act(async () =>
      host.root.render(createElement(TimelineHost, { conversationId: 'child', items }))
    );
    await runFrame();
    scroller = host.container.querySelector('.overflow-y-auto') as HTMLElement | null;
    if (!scroller) throw new Error('Missing child scroller');
    expect(scroller.scrollTop).toBe(600);
  });
});

describe('MessageTimeline 会话滚动位置记忆（虚拟化）', () => {
  it('切回非底部会话时用锚点作为初始定位，而不是 LAST', async () => {
    const items = makeItems();
    const first = await mountTimeline({
      items,
      busy: false,
      running: false,
      emptyTitle: 'Project',
      conversationId: 'v',
    });
    if (!virtuosoProps) throw new Error('Virtuoso not rendered');
    const scroller = window.document.createElement('div') as unknown as HTMLElement;
    scroller.classList.add('overflow-y-auto');
    for (const key of ['u1', 'u2', 'u3']) {
      const row = window.document.createElement('div');
      row.setAttribute('data-nav-key', key);
      scroller.appendChild(row);
    }
    await act(async () => virtuosoProps!.scrollerRef(scroller));
    scroller.scrollTop = 500;
    await fire(first.container.firstElementChild as Element, 'wheel');
    await act(async () => virtuosoProps!.atBottomStateChange(false));
    await unmountTimeline(first);

    const second = await mountTimeline({
      items,
      busy: false,
      running: false,
      emptyTitle: 'Project',
      conversationId: 'v',
    });
    expect(virtuosoProps?.initialTopMostItemIndex).toEqual({
      index: 1,
      align: 'start',
      offset: 100,
    });
    expect(second.container).toBeDefined();
  });

  it('底部会话切回仍从 LAST 跟随到底', async () => {
    const items = makeItems();
    const first = await mountTimeline({
      items,
      busy: false,
      running: false,
      emptyTitle: 'Project',
      conversationId: 'v-bottom',
    });
    if (!virtuosoProps) throw new Error('Virtuoso not rendered');
    const scroller = window.document.createElement('div') as unknown as HTMLElement;
    scroller.classList.add('overflow-y-auto');
    await act(async () => virtuosoProps!.scrollerRef(scroller));
    scroller.scrollTop = 1500;
    await unmountTimeline(first);

    await mountTimeline({
      items,
      busy: false,
      running: false,
      emptyTitle: 'Project',
      conversationId: 'v-bottom',
    });
    expect(virtuosoProps?.initialTopMostItemIndex).toEqual({ index: 'LAST', align: 'end' });
    expect(virtuosoProps?.followOutput(true)).toBe('auto');
  });
});
