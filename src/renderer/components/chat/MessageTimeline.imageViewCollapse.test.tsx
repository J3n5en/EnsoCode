import type { ProjectedMessage } from '@shared/types/agent';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, createElement, type ReactElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTimeline, foldTimeline, type TimelineItem } from '@/stores/sessions/timeline';
import { useTurnCollapseStore } from '@/stores/turnCollapse';
import { imageViewCollapseTargets } from './imageViewCollapse';
import { MessageTimeline } from './MessageTimeline';

const viewport = { width: 1280, coarse: false };
const DESKTOP = { width: 1280, coarse: false };
const PHONE = { width: 390, coarse: true };
const PHONE_LANDSCAPE = { width: 844, coarse: true };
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
  Object.assign(viewport, DESKTOP);
  settings.autoExpandImageViews = true;
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'innerWidth', { configurable: true, get: () => viewport.width });
  Object.assign(window, {
    matchMedia: (query: string) => ({ matches: query === '(pointer: coarse)' && viewport.coarse }),
    getComputedStyle: (node: Element) => ({
      overflowY: node.classList.contains('overflow-y-auto') ? 'auto' : 'visible',
    }),
  });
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
const bulkButtons = () =>
  [...container.querySelectorAll('button')].filter((node) =>
    /^(Show|Hide) all images$/.test(node.textContent ?? '')
  );
const bulkLabels = () => bulkButtons().map((node) => node.textContent);
const clickBulk = (index = 0) => act(async () => bulkButtons()[index]?.click());
/** b 在文档里排在 a 后面 */
const follows = (a: Element | null | undefined, b: Element | null | undefined) => {
  const order = [...container.querySelectorAll('*')];
  return !!a && !!b && order.indexOf(b) > order.indexOf(a);
};

/** 滚动校正分几帧落定：默认的空 rAF 换成会执行的 */
const runAnimationFrames = () =>
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => setTimeout(run, 0));

type Step = 'image' | 'denied' | 'thinking' | 'text' | 'bash';
/** 按步骤拼一条回复：image 成功看图、denied 看图失败、其余是夹在中间的行 */
const replyWith = (...steps: Step[]) => {
  const rows: object[] = [{ role: 'user', content: [{ type: 'text', text: '看图' }] }];
  steps.forEach((step, index) => {
    if (step === 'text' || step === 'thinking') {
      rows.push({
        role: 'assistant',
        content: [
          step === 'text' ? { type: 'text', text: '说明' } : { type: step, thinking: '想' },
        ],
        stopReason: 'stop',
      });
      return;
    }
    const id = `step-${index}`;
    const name = step === 'bash' ? 'bash' : 'image_view';
    rows.push(
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id, name, arguments: { path: '/tmp/a.png', command: 'ls' } }],
        stopReason: 'toolUse',
      },
      {
        role: 'toolResult',
        toolCallId: id,
        toolName: name,
        isError: step === 'denied',
        content:
          step === 'image'
            ? [{ type: 'text', text: facts('/tmp/a.png') }, IMAGE]
            : [{ type: 'text', text: 'x' }],
      }
    );
  });
  return buildTimeline(rows as unknown as ProjectedMessage[], false);
};

describe('宽屏：图片下面的「收起 / 展开全部图片」', () => {
  it('连续两张图只在最后一张下面有一个按钮，点击收起、再点展开', async () => {
    expect(rowIds).toHaveLength(2);
    await render();
    expect(imgs()).toBe(2);
    expect(bulkLabels()).toEqual(['Hide all images']);
    expect(follows(container.querySelectorAll('img')[1], bulkButtons()[0])).toBe(true);

    await clickBulk();
    expect(imgs()).toBe(0);
    expect(placeholders()).toBe(2);
    expect(bulkLabels()).toEqual(['Show all images']);
    const last = container.querySelectorAll('[data-enso="image-view-placeholder"]')[1];
    expect(follows(last, bulkButtons()[0])).toBe(true);
    expect(useTurnCollapseStore.getState().toolRowsByConversation.c1).toEqual({
      [rowIds[0] ?? '']: true,
      [rowIds[1] ?? '']: true,
    });

    await clickBulk();
    expect(imgs()).toBe(2);
    expect(bulkLabels()).toEqual(['Hide all images']);
    expect(useTurnCollapseStore.getState().toolRowsByConversation.c1).toBeUndefined();
  });

  it('关闭自动展开后初始是「展开全部图片」，来回切换并写回覆盖', async () => {
    settings.autoExpandImageViews = false;
    await render();
    expect(imgs()).toBe(0);
    expect(bulkLabels()).toEqual(['Show all images']);

    await clickBulk();
    expect(imgs()).toBe(2);
    expect(placeholders()).toBe(0);
    expect(bulkLabels()).toEqual(['Hide all images']);
    expect(useTurnCollapseStore.getState().toolRowsByConversation.c1).toEqual({
      [rowIds[0] ?? '']: false,
      [rowIds[1] ?? '']: false,
    });

    await clickBulk();
    expect(imgs()).toBe(0);
    expect(bulkLabels()).toEqual(['Show all images']);
  });

  it('按钮跟着它上面那张图：最后一张收起后就是「展开全部图片」', async () => {
    await render();
    const lastRow = container.querySelectorAll('[data-enso="tool-row"]')[1];
    await act(async () => lastRow?.querySelector('button')?.click());
    expect(imgs()).toBe(1);
    expect(bulkLabels()).toEqual(['Show all images']);
    await clickBulk();
    expect(imgs()).toBe(2);
  });

  it('只有一张图时不显示', async () => {
    await render(replyWith('image', 'text'));
    expect(imgs()).toBe(1);
    expect(bulkLabels()).toEqual([]);
    settings.autoExpandImageViews = false;
    await render(replyWith('image', 'denied', 'text'));
    expect(bulkLabels()).toEqual([]);
  });

  it('思考和看图失败不拆开一组，正文和其它工具会', async () => {
    await render(replyWith('image', 'thinking', 'image', 'denied', 'text'));
    expect(imgs()).toBe(2);
    expect(bulkButtons()).toHaveLength(1);
    await render(replyWith('image', 'image', 'text', 'image'));
    expect(bulkButtons()).toHaveLength(2);
    await render(replyWith('image', 'bash', 'image'));
    expect(bulkButtons()).toHaveLength(2);
    await clickBulk(0);
    expect(imgs()).toBe(0);
    expect(bulkLabels()).toEqual(['Show all images', 'Show all images']);
  });

  it('秘书会话的图片组同样只有一个，整组收起时仍能展开', async () => {
    settings.autoExpandImageViews = false;
    await render(foldedSecretary(false), true);
    expect(imgs()).toBe(0);
    expect(bulkLabels()).toEqual(['Show all images']);

    await clickBulk();
    expect(imgs()).toBe(2);
    expect(bulkLabels()).toEqual(['Hide all images']);
    expect(follows(container.querySelectorAll('img')[1], bulkButtons()[0])).toBe(true);

    await clickBulk();
    expect(imgs()).toBe(0);
    expect(bulkLabels()).toEqual(['Show all images']);
  });

  it('秘书会话：一张失败一张成功算一张图，不显示', async () => {
    settings.autoExpandImageViews = false;
    await render(foldedSecretary(true), true);
    expect(placeholders()).toBe(1);
    expect(bulkLabels()).toEqual([]);
  });

  it('收起后被点的按钮留在屏幕原处', async () => {
    runAnimationFrames();
    await render();
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    const height = () => 1200 + imgs() * 300;
    Object.defineProperties(scroller, {
      scrollHeight: { get: height },
      clientHeight: { value: 500 },
      scrollTop: { value: 900, writable: true },
    });
    const rect = (top: () => number) => () => ({ top: top() }) as DOMRect;
    scroller.getBoundingClientRect = rect(() => 0);
    const button = bulkButtons()[0] as HTMLButtonElement;
    // 按钮前面有 600px 固定内容，每张展开的图再占 300px
    button.getBoundingClientRect = rect(() => 600 + imgs() * 300 - scroller.scrollTop);
    const before = button.getBoundingClientRect().top;
    await clickBulk();
    expect(imgs()).toBe(0);
    expect(button.isConnected).toBe(true);
    await vi.waitFor(() => expect(button.getBoundingClientRect().top).toBe(before));
  });
});

describe('手机端：长按菜单，没有行内按钮', () => {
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
    Object.assign(viewport, PHONE);
    settings.autoExpandImageViews = false;
  });

  it('普通会话和秘书会话都没有批量按钮', async () => {
    await render();
    expect(placeholders()).toBe(2);
    expect(bulkLabels()).toEqual([]);
    await render(foldedSecretary(false), true);
    expect(bulkLabels()).toEqual([]);
  });

  it('触屏手机横屏也按手机处理：没有按钮，长按菜单可用', async () => {
    Object.assign(viewport, PHONE_LANDSCAPE);
    await render();
    expect(bulkLabels()).toEqual([]);
    await fire(placeholder(), 'contextmenu');
    expect(menuItems()).toEqual(['Show all images']);
    await choose('Show all images');
    expect(imgs()).toBe(2);
    expect(bulkLabels()).toEqual([]);
  });

  it('桌面端没有长按菜单', async () => {
    Object.assign(viewport, DESKTOP);
    await render();
    await fire(placeholder(), 'contextmenu');
    expect(menuItems()).toEqual([]);
  });

  it('从菜单收起全部后，长按的那一行留在屏幕原处', async () => {
    runAnimationFrames();
    settings.autoExpandImageViews = true;
    await render();
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    Object.defineProperties(scroller, {
      scrollHeight: { get: () => 1200 + imgs() * 300 },
      clientHeight: { value: 500 },
      scrollTop: { value: 700, writable: true },
    });
    scroller.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    const row = container.querySelectorAll('[data-enso="tool-row"]')[1] as HTMLElement;
    // 第二行上面有 600px 固定内容，外加第一张图
    row.getBoundingClientRect = () =>
      ({ top: 600 + (imgs() ? 300 : 0) - scroller.scrollTop }) as DOMRect;
    await fire(row.querySelector('button'), 'contextmenu');
    await choose('Hide all images');
    expect(imgs()).toBe(0);
    await vi.waitFor(() => expect(row.getBoundingClientRect().top).toBe(200));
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
