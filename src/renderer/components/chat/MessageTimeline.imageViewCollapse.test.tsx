import type { ProjectedMessage } from '@shared/types/agent';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, createElement, type ReactElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTimeline, foldTimeline, type TimelineItem } from '@/stores/sessions/timeline';
import { useTurnCollapseStore } from '@/stores/turnCollapse';
import { imageViewCollapseTargets } from './imageViewCollapse';
import { MessageTimeline } from './MessageTimeline';

const viewport = vi.hoisted(() => ({ mobile: false }));
const settings = {
  autoCollapseTurns: false,
  expandLiveReasoning: true,
  autoExpandImageViews: true,
};

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? '')) : key,
  }),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) => select(settings),
}));
vi.mock('@/stores/sessions', () => ({ useSessionsStore: () => null }));
vi.mock('@/components/secretary/useSecretaryFace', () => ({ useSecretaryFace: () => null }));
vi.mock('@/components/secretary/SecretaryAvatar', () => ({ SecretaryAvatar: () => null }));
vi.mock('@/components/ui/button', () => ({
  Button: (props: ComponentProps<'button'>) =>
    createElement('button', { type: 'button', ...props }),
}));
vi.mock('@/hooks/useViewport', () => ({ useIsMobile: () => viewport.mobile }));
// Base UI 的弹层定位在 linkedom 里跑不起来：保留触发器的事件约定（contextmenu 打开、touchstart 不外传）
vi.mock('@/components/ui/context-menu', async () => {
  const { cloneElement, createContext, useContext, useState } = await import('react');
  const Menu = createContext<{ open: boolean; setOpen: (open: boolean) => void }>({
    open: false,
    setOpen: () => {},
  });
  return {
    ContextMenu: ({
      children,
      onOpenChange,
    }: {
      children: ReactNode;
      onOpenChange?: (open: boolean) => void;
    }) => {
      const [open, set] = useState(false);
      const setOpen = (next: boolean) => {
        set(next);
        onOpenChange?.(next);
      };
      return <Menu.Provider value={{ open, setOpen }}>{children}</Menu.Provider>;
    },
    ContextMenuTrigger: ({
      render: element,
      onContextMenu,
      onTouchStart,
      onTouchEnd,
    }: ComponentProps<'button'> & { render: ReactElement<ComponentProps<'button'>> }) => {
      const { setOpen } = useContext(Menu);
      return cloneElement(element, {
        onContextMenu: (event) => {
          onContextMenu?.(event);
          setOpen(true);
        },
        onTouchStart: (event) => {
          onTouchStart?.(event);
          event.stopPropagation();
        },
        onTouchEnd,
      });
    },
    ContextMenuPopup: ({ children }: { children: ReactNode }) =>
      useContext(Menu).open ? <div role="menu">{children}</div> : null,
    ContextMenuItem: ({ children, onClick }: ComponentProps<'button'>) => {
      const { setOpen } = useContext(Menu);
      return (
        <button
          type="button"
          role="menuitem"
          onClick={(event) => {
            onClick?.(event);
            setOpen(false);
          }}
        >
          {children}
        </button>
      );
    },
  };
});
vi.mock('react-virtuoso', () => ({ Virtuoso: () => null }));
vi.mock('./chatHost', () => ({ useChatHost: () => null }));
vi.mock('./NavRail', () => ({ NavRail: () => null }));
vi.mock('./WelcomeSuggestions', () => ({ WelcomeSuggestions: () => null }));
vi.mock('./Markdown', () => ({ Markdown: () => null }));
// 不做分组与轮次折叠：只看所有 image_view 工具行的展开态
vi.mock('./useFoldedTimeline', () => ({
  useFoldedTimeline: (rows: TimelineItem[]) => rows,
}));

const IMAGE = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' };
const facts = (path: string) =>
  JSON.stringify({ path, size: 2048, width: 1280, height: 720, mimeType: 'image/png' });
const messages = [
  { role: 'user', content: [{ type: 'text', text: '看看这两张图' }] },
  {
    role: 'assistant',
    content: [
      { type: 'toolCall', id: 'iv-1', name: 'image_view', arguments: { path: '/tmp/a.png' } },
    ],
    stopReason: 'toolUse',
  },
  {
    role: 'toolResult',
    toolCallId: 'iv-1',
    toolName: 'image_view',
    content: [{ type: 'text', text: facts('/tmp/a.png') }, IMAGE],
  },
  {
    role: 'assistant',
    content: [
      { type: 'toolCall', id: 'iv-2', name: 'image_view', arguments: { path: '/tmp/b.png' } },
    ],
    stopReason: 'toolUse',
  },
  {
    role: 'toolResult',
    toolCallId: 'iv-2',
    toolName: 'image_view',
    content: [{ type: 'text', text: facts('/tmp/b.png') }, IMAGE],
  },
  { role: 'assistant', content: [{ type: 'text', text: '看完了' }], stopReason: 'stop' },
] as unknown as ProjectedMessage[];
const items = buildTimeline(messages, false);
const rowIds = imageViewCollapseTargets(items, true).map((target) => target.id);
const secretaryMessages = (firstError: boolean) =>
  [
    { role: 'user', content: [{ type: 'text', text: '看看这几张图' }] },
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'gv-1', name: 'image_view', arguments: { path: '/tmp/a.png' } },
      ],
      stopReason: 'toolUse',
    },
    firstError
      ? {
          role: 'toolResult',
          toolCallId: 'gv-1',
          toolName: 'image_view',
          isError: true,
          content: [{ type: 'text', text: 'path is out of scope' }],
        }
      : {
          role: 'toolResult',
          toolCallId: 'gv-1',
          toolName: 'image_view',
          content: [{ type: 'text', text: facts('/tmp/a.png') }, IMAGE],
        },
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'gv-2', name: 'image_view', arguments: { path: '/tmp/b.png' } },
      ],
      stopReason: 'toolUse',
    },
    {
      role: 'toolResult',
      toolCallId: 'gv-2',
      toolName: 'image_view',
      content: [{ type: 'text', text: facts('/tmp/b.png') }, IMAGE],
    },
    { role: 'assistant', content: [{ type: 'text', text: '看完了' }], stopReason: 'stop' },
  ] as unknown as ProjectedMessage[];
const foldedSecretary = (firstError: boolean) =>
  foldTimeline(
    buildTimeline(secretaryMessages(firstError), false, [], '/tmp', { secretarySession: true }),
    false,
    new Set(),
    { readableToolCards: true }
  );

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  viewport.mobile = false;
  settings.autoExpandImageViews = true;
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  useTurnCollapseStore.setState({ byConversation: {}, toolRowsByConversation: {}, recent: [] });
  container = window.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  settings.autoExpandImageViews = true;
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const render = (rows: TimelineItem[] = items, secretarySession = false) =>
  act(async () =>
    root.render(
      createElement(MessageTimeline, {
        items: rows,
        busy: false,
        running: false,
        emptyTitle: 'Project',
        virtualize: false,
        conversationId: 'c1',
        secretarySession,
      })
    )
  );

const imgs = () => container.querySelectorAll('img').length;
const placeholders = () =>
  container.querySelectorAll('[data-enso="image-view-placeholder"]').length;
const toggleAll = () =>
  container.querySelector('[data-enso="image-view-toggle-all"]') as HTMLButtonElement | null;

describe('MessageTimeline 全部收起 / 全部展开 image_view 结果图', () => {
  it('默认自动展开时显示「全部收起」，点击全部收起/全部展开并写回覆盖', async () => {
    expect(rowIds).toHaveLength(2);
    await render();
    expect(imgs()).toBe(2);
    expect(toggleAll()?.textContent).toContain('Collapse all images');

    await act(async () => toggleAll()?.click());
    expect(imgs()).toBe(0);
    expect(placeholders()).toBe(2);
    expect(toggleAll()?.textContent).toContain('Expand all images');
    expect(useTurnCollapseStore.getState().toolRowsByConversation.c1).toEqual({
      [rowIds[0] ?? '']: true,
      [rowIds[1] ?? '']: true,
    });

    await act(async () => toggleAll()?.click());
    expect(imgs()).toBe(2);
    expect(placeholders()).toBe(0);
    expect(toggleAll()?.textContent).toContain('Collapse all images');
    expect(useTurnCollapseStore.getState().toolRowsByConversation.c1).toBeUndefined();
  });

  it('关闭自动展开后默认全部收起为占位，按钮初始是「全部展开」', async () => {
    settings.autoExpandImageViews = false;
    await render();
    expect(imgs()).toBe(0);
    expect(placeholders()).toBe(2);
    expect(toggleAll()?.textContent).toContain('Expand all images');

    await act(async () => toggleAll()?.click());
    expect(imgs()).toBe(2);
    expect(placeholders()).toBe(0);
    expect(toggleAll()?.textContent).toContain('Collapse all images');
    expect(useTurnCollapseStore.getState().toolRowsByConversation.c1).toEqual({
      [rowIds[0] ?? '']: false,
      [rowIds[1] ?? '']: false,
    });

    await act(async () => toggleAll()?.click());
    expect(imgs()).toBe(0);
    expect(placeholders()).toBe(2);
    expect(toggleAll()?.textContent).toContain('Expand all images');
    expect(useTurnCollapseStore.getState().toolRowsByConversation.c1).toBeUndefined();
  });

  it('秘书会话：连续 image_view 并成卡片组时、「全部展开」要打开组内每张图，再点全部收起', async () => {
    settings.autoExpandImageViews = false;
    await render(foldedSecretary(false), true);
    expect(imgs()).toBe(0);
    expect(toggleAll()?.textContent).toContain('Expand all images');

    await act(async () => toggleAll()?.click());
    expect(imgs()).toBe(2);
    expect(placeholders()).toBe(0);
    expect(toggleAll()?.textContent).toContain('Collapse all images');

    await act(async () => toggleAll()?.click());
    expect(imgs()).toBe(0);
    expect(toggleAll()?.textContent).toContain('Expand all images');
  });

  it('秘书会话：失败与成功 image_view 并组时，成功那张默认也收成占位并可全部展开', async () => {
    settings.autoExpandImageViews = false;
    await render(foldedSecretary(true), true);
    expect(imgs()).toBe(0);
    expect(placeholders()).toBe(1);
    expect(toggleAll()?.textContent).toContain('Expand all images');

    await act(async () => toggleAll()?.click());
    expect(imgs()).toBe(1);
    expect(placeholders()).toBe(0);
    expect(toggleAll()?.textContent).toContain('Collapse all images');
  });
});

describe('手机端：长按菜单代替浮动按钮', () => {
  const fire = async (node: Element | null | undefined, type: string) => {
    if (!node) throw new Error(`没有可触发 ${type} 的元素`);
    const event = new window.Event(type, { bubbles: true, cancelable: true });
    await act(async () => {
      node.dispatchEvent(event);
    });
    return event;
  };
  const placeholder = () => container.querySelector('[data-enso="image-view-placeholder"]');
  const toolRowHeader = () => container.querySelector('[data-enso="tool-row"] button');
  const cardHeader = () => container.querySelector('[data-enso="tool-card-expand"]');
  const menuItems = () =>
    [...container.querySelectorAll('[role="menuitem"]')].map((node) => node.textContent);
  const choose = (label: string) =>
    fire(
      [...container.querySelectorAll('[role="menuitem"]')].find(
        (node) => node.textContent === label
      ),
      'click'
    );

  beforeEach(() => {
    viewport.mobile = true;
    settings.autoExpandImageViews = false;
  });

  it('普通会话和秘书会话都不渲染浮动按钮', async () => {
    await render();
    expect(placeholders()).toBe(2);
    expect(toggleAll()).toBeNull();
    await render(foldedSecretary(false), true);
    expect(toggleAll()).toBeNull();
  });

  it('桌面端没有长按菜单，浮动按钮仍在', async () => {
    viewport.mobile = false;
    await render();
    expect(toggleAll()).not.toBeNull();
    await fire(placeholder(), 'contextmenu');
    expect(menuItems()).toEqual([]);
  });

  it('长按占位条展开全部，再长按标题行收起全部', async () => {
    await render();
    await fire(placeholder(), 'contextmenu');
    expect(menuItems()).toEqual(['Show all images']);
    await choose('Show all images');
    expect(imgs()).toBe(2);
    expect(placeholders()).toBe(0);

    await fire(toolRowHeader(), 'contextmenu');
    expect(menuItems()).toEqual(['Hide all images']);
    await choose('Hide all images');
    expect(imgs()).toBe(0);
    expect(placeholders()).toBe(2);
  });

  it('轻点占位条只展开这一张，此时菜单两项都给', async () => {
    await render();
    const touchEnd = await fire(placeholder(), 'touchend');
    expect(touchEnd.defaultPrevented).toBe(false);
    await fire(placeholder(), 'click');
    expect(imgs()).toBe(1);
    expect(placeholders()).toBe(1);
    await fire(placeholder(), 'contextmenu');
    expect(menuItems()).toEqual(['Show all images', 'Hide all images']);
  });

  it('长按打开菜单后松手，取消系统补发的点击；下一次轻点不受影响', async () => {
    await render();
    await fire(placeholder(), 'touchstart');
    await fire(placeholder(), 'contextmenu');
    expect((await fire(placeholder(), 'touchend')).defaultPrevented).toBe(true);
    await fire(placeholder(), 'touchstart');
    expect((await fire(placeholder(), 'touchend')).defaultPrevented).toBe(false);
  });

  it('秘书会话分组卡片：外层收起时从组标题展开全部，再从组内标题收起', async () => {
    await render(foldedSecretary(false), true);
    expect(placeholders()).toBe(0);
    await fire(cardHeader(), 'contextmenu');
    expect(menuItems()).toEqual(['Show all images']);
    await choose('Show all images');
    expect(imgs()).toBe(2);

    const nested = container.querySelectorAll('[data-enso="tool-card-expand"]')[1];
    await fire(nested, 'contextmenu');
    expect(menuItems()).toEqual(['Hide all images']);
    await choose('Hide all images');
    expect(imgs()).toBe(0);
  });

  it('秘书会话分组卡片：组内占位条的菜单同样有效', async () => {
    await render(foldedSecretary(true), true);
    await fire(placeholder(), 'contextmenu');
    expect(menuItems()).toEqual(['Show all images']);
    await choose('Show all images');
    expect(imgs()).toBe(1);
    expect(placeholders()).toBe(0);
  });

  it('从占位条开始上滑也算用户滚动，停止跟随到底', async () => {
    await render();
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    Object.defineProperties(scroller, {
      scrollHeight: { value: 2000 },
      clientHeight: { value: 500 },
      scrollTop: { value: 0, writable: true },
    });
    await fire(placeholder(), 'touchstart');
    await fire(scroller, 'scroll');
    expect(container.textContent).toContain('Scroll to bottom');
  });
});
