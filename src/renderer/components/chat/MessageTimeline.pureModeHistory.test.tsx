import { zhTranslations } from '@shared/i18n';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, createElement, createRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { thinkingItem, userItem } from '@/stores/sessions/timeline.testUtils';
import { useTurnCollapseStore } from '@/stores/turnCollapse';
import { MessageTimeline, type MessageTimelineHandle } from './MessageTimeline';
import { clearTimelineScrollMemory, writeTimelineScrollState } from './timelineScrollMemory';

const settings = {
  autoCollapseTurns: false,
  autoCollapseOldTurns: false,
  autoCollapseOldTurnsHours: 24,
  pureModeEnabled: true,
  pureModeKeepTurns: 1,
  expandLiveReasoning: true,
  autoExpandImageViews: true,
  compactReadOnlyTools: false,
  expandLiveEdits: false,
  collapseCompletedActivity: false,
  collapseLiveActivity: false,
  liveActivityFoldDelaySec: 0,
};

const virtuoso = vi.hoisted(() => ({
  props: null as Record<string, unknown> | null,
  renders: [] as string[],
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? '')) : key,
  }),
}));
vi.mock('@/stores/settings', () => {
  const useSettingsStore = (select: (state: object) => unknown) => select(settings);
  useSettingsStore.persist = {
    hasHydrated: () => true,
    onFinishHydration: () => () => {},
  };
  useSettingsStore.getState = () => settings;
  return { useSettingsStore };
});
vi.mock('@/stores/sessions', () => ({ useSessionsStore: () => null }));
vi.mock('@/components/secretary/useSecretaryFace', () => ({ useSecretaryFace: () => null }));
vi.mock('@/components/secretary/SecretaryAvatar', () => ({ SecretaryAvatar: () => null }));
vi.mock('@/components/ui/button', () => ({
  Button: (props: ComponentProps<'button'>) =>
    createElement('button', { type: 'button', ...props }),
}));
vi.mock('react-virtuoso', () => ({
  Virtuoso: (props: {
    data: TimelineItem[];
    firstItemIndex?: number;
    itemContent: (index: number, item: TimelineItem) => ReactNode;
    scrollerRef?: (el: HTMLElement | null) => void;
    context?: { pageChrome?: string };
    startReached?: () => void;
    rangeChanged?: (range: { startIndex: number; endIndex: number }) => void;
    atBottomStateChange?: (value: boolean) => void;
  }) => {
    virtuoso.props = props as unknown as Record<string, unknown>;
    virtuoso.renders.push(String(props.context?.pageChrome ?? ''));
    return createElement(
      'div',
      {
        'data-virtuoso-scroller': '',
        ref: (el: HTMLElement | null) => props.scrollerRef?.(el),
      },
      props.data.map((item, offset) =>
        props.itemContent((props.firstItemIndex ?? 0) + offset, item)
      )
    );
  },
}));
vi.mock('./chatHost', () => ({ useChatHost: () => null }));
vi.mock('./NavRail', () => ({ NavRail: () => null }));
vi.mock('./WelcomeSuggestions', () => ({ WelcomeSuggestions: () => null }));
vi.mock('./Markdown', () => ({
  Markdown: ({ text }: { text: string }) => createElement('div', { 'data-markdown': '' }, text),
  LocalFileTrigger: ({ children }: { children: unknown }) => children,
}));
vi.mock('./EditDiff', () => ({ EditDiff: () => null }));
vi.mock('./ReadFileView', () => ({ ReadFileView: () => null }));
vi.mock('./TerminalOutput', () => ({
  TerminalOutput: ({ output }: { output: string }) => createElement('pre', null, output),
}));
const namedText = (key: string, text: string): TimelineItem => ({
  kind: 'text',
  key,
  text,
  streaming: false,
});

const turnRows = (n: string): TimelineItem[] => [
  userItem(`u${n}`),
  thinkingItem(`thinku${n}`),
  namedText(`finalu${n}`, `answer ${n}`),
];

const simpleTurn = (n: string): TimelineItem[] => [
  userItem(`u${n}`),
  namedText(`finalu${n}`, `answer ${n}`),
];

let root: Root;
let container: HTMLElement;
const memoryStorage = new Map<string, string>();
let scrollTops = new WeakMap<Element, number>();
let rowHeights = new Map<string, number>();

const rect = (top: number, height: number, width = 400) =>
  ({
    top,
    bottom: top + height,
    left: 0,
    right: width,
    width,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;

const findScroller = (node: Element): Element | null => {
  let current: Element | null = node.parentElement;
  while (current) {
    if (current.hasAttribute?.('data-virtuoso-scroller')) return current;
    current = current.parentElement;
  }
  return null;
};

beforeEach(() => {
  Object.assign(settings, {
    autoCollapseTurns: false,
    autoCollapseOldTurns: false,
    autoCollapseOldTurnsHours: 24,
    pureModeEnabled: true,
    pureModeKeepTurns: 1,
    expandLiveReasoning: true,
    autoExpandImageViews: true,
    compactReadOnlyTools: false,
    expandLiveEdits: false,
    collapseCompletedActivity: false,
    collapseLiveActivity: false,
    liveActivityFoldDelaySec: 0,
  });
  memoryStorage.clear();
  clearTimelineScrollMemory();
  scrollTops = new WeakMap();
  rowHeights = new Map();
  virtuoso.props = null;
  virtuoso.renders = [];
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => memoryStorage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memoryStorage.set(key, value);
      },
      removeItem: (key: string) => {
        memoryStorage.delete(key);
      },
    },
  });
  useTurnCollapseStore.setState({
    byConversation: {},
    toolRowsByConversation: {},
    pureModeByConversation: {},
    recent: [],
  });
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  Object.assign(window, {
    matchMedia: () => ({ matches: false }),
    getComputedStyle: (node: Element) => ({
      overflowY: node.classList?.contains('overflow-y-auto') ? 'auto' : 'visible',
      backgroundColor: 'rgb(255, 255, 255)',
    }),
  });
  Object.defineProperty(window.HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return scrollTops.get(this) ?? 0;
    },
    set(this: HTMLElement, value: number) {
      scrollTops.set(this, Math.max(0, value));
    },
  });
  Object.defineProperty(window.HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.hasAttribute?.('data-virtuoso-scroller')) return 0;
      let total = 0;
      for (const row of this.querySelectorAll('[data-nav-key]')) {
        total += rowHeights.get(row.getAttribute('data-nav-key') ?? '') ?? 80;
      }
      return total;
    },
  });
  Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute?.('data-virtuoso-scroller') ? 600 : 0;
    },
  });
  Object.defineProperty(window.HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: HTMLElement) {
      if (this.hasAttribute?.('data-virtuoso-scroller')) return rect(0, 600, 400);
      if (this.hasAttribute?.('data-nav-key')) {
        const scroller = findScroller(this);
        const key = this.getAttribute('data-nav-key') ?? '';
        let top = 0;
        if (scroller) {
          for (const row of scroller.querySelectorAll('[data-nav-key]')) {
            if (row === this) break;
            top += rowHeights.get(row.getAttribute('data-nav-key') ?? '') ?? 80;
          }
        }
        const scrollTop = scroller ? (scrollTops.get(scroller) ?? 0) : 0;
        return rect(top - scrollTop, rowHeights.get(key) ?? 80, 400);
      }
      return rect(0, 0, 0);
    },
  });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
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
  container = window.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

type Props = Omit<
  ComponentProps<typeof MessageTimeline>,
  'items' | 'busy' | 'running' | 'emptyTitle'
> & {
  items: TimelineItem[];
};

const renderTimeline = async (props: Props) => {
  await act(async () => {
    root.render(
      createElement(MessageTimeline, {
        busy: false,
        running: false,
        emptyTitle: 'Project',
        virtualize: true,
        conversationId: 'c1',
        ...props,
      })
    );
  });
};

const renderedKeys = () =>
  [...container.querySelectorAll('[data-nav-key]')].map(
    (node) => node.getAttribute('data-nav-key') ?? ''
  );

type VirtuosoTestProps = {
  atBottomStateChange: (value: boolean) => void;
  rangeChanged: (range: { startIndex: number; endIndex: number }) => void;
  startReached: () => void;
  firstItemIndex: number;
  initialTopMostItemIndex: unknown;
};

const virtuosoProps = (): VirtuosoTestProps => {
  if (!virtuoso.props) throw new Error('Virtuoso not rendered');
  return virtuoso.props as unknown as VirtuosoTestProps;
};

const fireWheel = async () => {
  await act(async () => {
    container
      .querySelector('[data-enso="timeline"]')
      ?.dispatchEvent(new window.Event('wheel', { bubbles: true }));
  });
};

describe('纯净模式历史阅读（虚拟化）', () => {
  it('会话内搜索跳转到被纯净裁剪的行时展开所属轮次再滚动', async () => {
    settings.pureModeKeepTurns = 1;
    const items = [...turnRows('1'), ...turnRows('2'), ...turnRows('3')];
    const timelineRef = createRef<MessageTimelineHandle>();
    await act(async () => {
      root.render(
        createElement(MessageTimeline, {
          ref: timelineRef,
          items,
          busy: false,
          running: false,
          emptyTitle: 'Project',
          virtualize: true,
          conversationId: 'c1',
        })
      );
    });
    expect(renderedKeys()).not.toContain('thinku1');
    await act(async () => timelineRef.current?.scrollToKey('thinku1'));
    expect(renderedKeys()).toContain('thinku1');
    // 跳转只做临时展开：不写 localStorage 覆盖，也不算纯模式显式展开
    expect(useTurnCollapseStore.getState().byConversation.c1).toBeUndefined();
    const collapse = container.querySelector<HTMLButtonElement>('[data-enso="pure-turn-collapse"]');
    expect(collapse).not.toBeNull();
    await act(async () => collapse?.click());
    expect(renderedKeys()).not.toContain('thinku1');
    expect(useTurnCollapseStore.getState().byConversation.c1).toBeUndefined();
  });

  it('被裁轮次可单轮展开并在收起时回到纯净视图', async () => {
    settings.pureModeKeepTurns = 1;
    expect(zhTranslations.Collapse).toBe('收起');
    await renderTimeline({ items: [...turnRows('1'), ...turnRows('2'), ...turnRows('3')] });
    expect(renderedKeys()).not.toContain('thinku1');
    const expand = container.querySelector<HTMLButtonElement>('[data-enso="pure-turn-expand"]');
    expect(expand).not.toBeNull();
    expect(expand?.textContent?.trim()).toBe('Expand');
    expect(expand?.getAttribute('title')).toBe('Expand');
    const actionsRow = expand?.closest('[data-enso="message-actions"]');
    expect(actionsRow).not.toBeNull();
    await act(async () => expand?.click());
    expect(renderedKeys()).toContain('thinku1');
    const collapse = container.querySelector<HTMLButtonElement>('[data-enso="pure-turn-collapse"]');
    expect(collapse).not.toBeNull();
    expect(collapse?.textContent?.trim()).toBe('Collapse');
    expect(collapse?.getAttribute('title')).toBe('Collapse');
    // 复用现有操作条按钮位：不新增独立按钮区，同轮展开后只有一个收起入口
    expect(collapse?.closest('[data-enso="message-actions"]')).toBe(actionsRow);
    expect(container.querySelectorAll('[data-enso="pure-turn-collapse"]')).toHaveLength(1);
    await act(async () => collapse?.click());
    expect(renderedKeys()).not.toContain('thinku1');
    expect(useTurnCollapseStore.getState().byConversation.c1).toBeUndefined();
  });

  it('pureExpanded 经底部收起回到 pureTrimmed，不变成隐藏结论的折叠条', async () => {
    settings.pureModeKeepTurns = 1;
    settings.autoCollapseTurns = true;
    const collapsibleTurnRows = (n: string): TimelineItem[] => [
      { ...userItem(`u${n}`), canCollapse: true },
      thinkingItem(`thinku${n}`),
      namedText(`finalu${n}`, `answer ${n}`),
    ];
    await renderTimeline({
      items: [
        ...collapsibleTurnRows('1'),
        ...collapsibleTurnRows('2'),
        ...collapsibleTurnRows('3'),
      ],
    });
    await act(async () =>
      useTurnCollapseStore.getState().setTurnCollapsed('c1', 'u1', false, 'manual')
    );
    expect(renderedKeys()).toContain('thinku1');
    expect(useTurnCollapseStore.getState().byConversation.c1?.u1).toMatchObject({
      collapsed: false,
      source: 'manual',
    });

    const footer = container.querySelector<HTMLButtonElement>('[data-enso="turn-collapse"]');
    expect(footer).not.toBeNull();
    await act(async () => footer?.click());
    expect(renderedKeys()).not.toContain('thinku1');
    expect(renderedKeys()).toContain('finalu1');
    expect(useTurnCollapseStore.getState().byConversation.c1).toBeUndefined();
  });

  it('纯净模式批量展开/收起只作用于最近完整轮次，旧轮保持纯裁剪', async () => {
    settings.pureModeKeepTurns = 1;
    settings.autoCollapseTurns = true;
    const collapsibleTurnRows = (n: string): TimelineItem[] => [
      { ...userItem(`u${n}`), canCollapse: true },
      thinkingItem(`thinku${n}`),
      namedText(`finalu${n}`, `answer ${n}`),
    ];
    await renderTimeline({
      items: [
        ...collapsibleTurnRows('1'),
        ...collapsibleTurnRows('2'),
        ...collapsibleTurnRows('3'),
      ],
    });
    const bulk = () =>
      container.querySelector<HTMLButtonElement>('[data-enso="turn-collapse-all"]');
    expect(bulk()).not.toBeNull();
    await act(async () => bulk()?.click());
    // 旧轮仍是纯裁剪，结论可见；最近轮被批量收起
    expect(renderedKeys()).toContain('finalu1');
    expect(renderedKeys()).toContain('finalu2');
    expect(renderedKeys()).not.toContain('finalu3');
    expect(useTurnCollapseStore.getState().byConversation.c1?.u1).toBeUndefined();
    expect(useTurnCollapseStore.getState().byConversation.c1?.u3).toMatchObject({
      collapsed: true,
      source: 'batch',
    });

    await act(async () => bulk()?.click());
    expect(renderedKeys()).toContain('finalu3');
    expect(renderedKeys()).not.toContain('thinku1');
    expect(useTurnCollapseStore.getState().byConversation.c1?.u1).toBeUndefined();
  });

  it('pureExpanded 按 Esc 也回到 pureTrimmed，不生成折叠条', async () => {
    settings.pureModeKeepTurns = 1;
    settings.autoCollapseTurns = true;
    const collapsibleTurnRows = (n: string): TimelineItem[] => [
      { ...userItem(`u${n}`), canCollapse: true },
      thinkingItem(`thinku${n}`),
      namedText(`finalu${n}`, `answer ${n}`),
    ];
    await renderTimeline({
      virtualize: false,
      items: [
        ...collapsibleTurnRows('1'),
        ...collapsibleTurnRows('2'),
        ...collapsibleTurnRows('3'),
      ],
    });
    await act(async () =>
      useTurnCollapseStore.getState().setTurnCollapsed('c1', 'u1', false, 'manual')
    );
    expect(renderedKeys()).toContain('thinku1');
    const scroller = container.querySelector<HTMLElement>('.overflow-y-auto');
    expect(scroller).not.toBeNull();
    if (!scroller) throw new Error('Missing scroller');
    Object.defineProperty(scroller, 'getBoundingClientRect', {
      configurable: true,
      value: () => rect(0, 600, 400),
    });
    const event = new window.Event('keydown', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'key', { value: 'Escape' });
    await act(async () => {
      scroller.dispatchEvent(event);
    });
    expect(renderedKeys()).not.toContain('thinku1');
    expect(renderedKeys()).toContain('finalu1');
    expect(useTurnCollapseStore.getState().byConversation.c1).toBeUndefined();
  });

  it('纯模式无过程行旧轮不显示无效折叠按钮，也不阻塞全部收起/展开切换', async () => {
    settings.pureModeKeepTurns = 1;
    settings.autoCollapseTurns = true;
    const plainOldTurn: TimelineItem[] = [
      { ...userItem('u1'), canCollapse: true },
      namedText('finalu1', 'plain answer 1'),
    ];
    const recentTurn: TimelineItem[] = [
      { ...userItem('u2'), canCollapse: true },
      thinkingItem('thinku2'),
      namedText('finalu2', 'answer 2'),
    ];
    await renderTimeline({
      virtualize: false,
      items: [...plainOldTurn, ...recentTurn],
    });
    // u1 落在纯裁剪阈值外且没有可裁过程行：不能再给它挂无效的单轮收起 footer
    const footers = container.querySelectorAll<HTMLButtonElement>('[data-enso="turn-collapse"]');
    expect(footers.length).toBe(1);

    const bulk = () =>
      container.querySelector<HTMLButtonElement>('[data-enso="turn-collapse-all"]');
    expect(bulk()?.textContent).toContain('Collapse all');
    await act(async () => bulk()?.click());
    // 只收起最近完整轮 u2，不给 u1 写无效覆盖，且批量按钮正确切到「全部展开」
    expect(renderedKeys()).toContain('finalu1');
    expect(renderedKeys()).not.toContain('finalu2');
    expect(useTurnCollapseStore.getState().byConversation.c1?.u1).toBeUndefined();
    expect(bulk()?.textContent).toContain('Expand all');
  });

  it('跳转到已手动 pureExpanded 轮次内不可揭示行时，不覆盖 manual 来源降级成临时展开', async () => {
    settings.pureModeKeepTurns = 1;
    const failedBash: TimelineItem = {
      kind: 'tool',
      key: 'failed-bash-1',
      name: 'bash',
      summary: 'false',
      output: 'Command exited with code 1',
      state: 'error',
      edits: null,
      writeContent: null,
      todos: null,
      durationMs: 10,
      agentMeta: null,
    };
    const timelineRef = createRef<MessageTimelineHandle>();
    await act(async () => {
      root.render(
        createElement(MessageTimeline, {
          ref: timelineRef,
          items: [
            { ...userItem('u1'), canCollapse: true },
            thinkingItem('thinku1'),
            failedBash,
            namedText('finalu1', 'answer 1'),
            ...turnRows('2'),
          ],
          busy: false,
          running: false,
          emptyTitle: 'Project',
          virtualize: true,
          conversationId: 'c1',
        })
      );
    });
    await act(async () =>
      useTurnCollapseStore.getState().setTurnCollapsed('c1', 'u1', false, 'manual')
    );
    const readU1 = () =>
      ((virtuoso.props?.data as TimelineItem[]) ?? []).find(
        (item): item is Extract<TimelineItem, { kind: 'user' }> =>
          item.kind === 'user' && item.key === 'u1'
      );
    expect(readU1()?.pureExpanded).toBe(true);
    await act(async () => timelineRef.current?.scrollToKey('failed-bash-1'));
    // 仍保持 manual 的 pureExpanded，不被临时展开降级
    expect(renderedKeys()).toContain('thinku1');
    expect(readU1()?.pureExpanded).toBe(true);
    expect(readU1()?.pureJumpExpanded).toBeUndefined();
  });

  it('用户离底阅读时新轮到达暂缓裁剪边界前移，回底后再前进', async () => {
    settings.pureModeKeepTurns = 2;
    const base = [...turnRows('1'), ...turnRows('2'), ...turnRows('3'), ...turnRows('4')];
    await renderTimeline({ items: base, olderCursor: '0:0' });
    expect(renderedKeys()).not.toContain('thinku1');
    expect(renderedKeys()).toContain('thinku3');

    await fireWheel();
    await act(async () => {
      virtuosoProps().atBottomStateChange(false);
    });
    const appended = [...base, ...turnRows('5')];
    await renderTimeline({ items: appended, olderCursor: '0:0' });
    // 冻结边界：u3 仍完整保留，新到的 u5 不被裁
    expect(renderedKeys()).toContain('thinku3');
    expect(renderedKeys()).toContain('thinku4');
    expect(renderedKeys()).not.toContain('thinku1');
    expect(renderedKeys()).not.toContain('thinku2');

    await act(async () => {
      virtuosoProps().atBottomStateChange(true);
    });
    // 回到底部后裁剪边界正常前进：u3 被裁
    expect(renderedKeys()).not.toContain('thinku3');
    expect(renderedKeys()).toContain('thinku4');
    expect(renderedKeys()).toContain('thinku5');
  });

  it('翻页前置新行后按真实 DOM 高度把首个可见行放回原位', async () => {
    settings.pureModeKeepTurns = 1;
    rowHeights = new Map([
      ['u1', 60],
      ['finalu1', 200],
      ['u2', 60],
      ['finalu2', 200],
      ['u3', 60],
      ['finalu3', 200],
      ['u4', 60],
      ['thinku4', 100],
      ['finalu4', 620],
    ]);
    // 初始只加载最近两轮：u3 被裁掉 thinku3，u4 完整
    const tailFolded = [...turnRows('3').slice(0, 1), ...turnRows('3').slice(2), ...turnRows('4')];
    await renderTimeline({ items: tailFolded, olderCursor: '10:0' });
    expect(renderedKeys()).toEqual(['u3', 'finalu3', 'u4', 'thinku4', 'finalu4']);
    const scroller = container.querySelector('[data-virtuoso-scroller]') as HTMLElement;
    // 滚到 u4 可见的位置
    scroller.scrollTop = 250;
    const anchorBefore = container.querySelector('[data-nav-key="finalu3"]') as HTMLElement;
    const offsetBefore = anchorBefore.getBoundingClientRect().top;
    expect(offsetBefore).toBeLessThan(0);

    const full = [...turnRows('1'), ...turnRows('2'), ...turnRows('3'), ...turnRows('4')];
    rowHeights.set('thinku1', 100);
    rowHeights.set('thinku2', 100);
    rowHeights.set('thinku3', 100);
    await renderTimeline({ items: full, olderCursor: '0:0' });
    expect(renderedKeys()).toEqual([
      'u1',
      'finalu1',
      'u2',
      'finalu2',
      'u3',
      'finalu3',
      'u4',
      'thinku4',
      'finalu4',
    ]);
    const anchorAfter = container.querySelector('[data-nav-key="finalu3"]') as HTMLElement;
    expect(anchorAfter.getBoundingClientRect().top).toBeCloseTo(offsetBefore, 0);
  });

  it('滚动记忆锚点被纯净裁剪后回退到原始时间线里最近仍然存在的行', async () => {
    settings.pureModeKeepTurns = 1;
    writeTimelineScrollState('c1-anchor', {
      atBottom: false,
      anchor: { key: 'thinku1', offset: -20 },
      scrollTop: 300,
    });
    await renderTimeline({
      conversationId: 'c1-anchor',
      items: [...turnRows('1'), ...turnRows('2')],
    });
    expect(virtuosoProps().initialTopMostItemIndex).toEqual({
      index: 1,
      align: 'start',
      offset: 20,
    });
  });

  it('到顶自动连锁最多拉 2 页，连锁期间头部保持单一 loading 态', async () => {
    settings.pureModeKeepTurns = 1;
    const onStartReached = vi.fn();
    const page0 = [...simpleTurn('1'), ...simpleTurn('2')];
    await renderTimeline({
      items: page0,
      olderCursor: '0:0',
      hasOlder: true,
      historyLoading: false,
      onStartReached,
    });
    const triggerStart = virtuoso.renders.length;
    await act(async () => virtuosoProps().startReached());
    expect(onStartReached).toHaveBeenCalledTimes(1);
    expect(virtuoso.renders.at(-1)).toBe('loading');

    const page1 = [...simpleTurn('0'), ...page0];
    await renderTimeline({
      items: page1,
      olderCursor: '10:0',
      hasOlder: true,
      historyLoading: true,
      onStartReached,
    });
    expect(onStartReached).toHaveBeenCalledTimes(1);
    await act(async () => {
      virtuosoProps().rangeChanged({
        startIndex: virtuosoProps().firstItemIndex,
        endIndex: virtuosoProps().firstItemIndex,
      });
    });
    await renderTimeline({
      items: page1,
      olderCursor: '10:0',
      hasOlder: true,
      historyLoading: false,
      onStartReached,
    });
    expect(onStartReached).toHaveBeenCalledTimes(2);
    expect(virtuoso.renders.at(-1)).toBe('loading');

    const page2 = [...simpleTurn('m1'), ...page1];
    await renderTimeline({
      items: page2,
      olderCursor: '20:0',
      hasOlder: true,
      historyLoading: true,
      onStartReached,
    });
    expect(onStartReached).toHaveBeenCalledTimes(2);
    await act(async () => {
      virtuosoProps().rangeChanged({
        startIndex: virtuosoProps().firstItemIndex,
        endIndex: virtuosoProps().firstItemIndex,
      });
    });
    await renderTimeline({
      items: page2,
      olderCursor: '20:0',
      hasOlder: true,
      historyLoading: false,
      onStartReached,
    });
    expect(onStartReached).toHaveBeenCalledTimes(2);
    expect(virtuoso.renders.at(-1)).toBe('more');
    const chainRenders = virtuoso.renders.slice(triggerStart);
    expect(chainRenders.slice(0, -1).every((chrome) => chrome === 'loading')).toBe(true);

    // 滚离顶部后再到顶，重新获得一次连锁预算
    await fireWheel();
    await act(async () => virtuosoProps().startReached());
    expect(onStartReached).toHaveBeenCalledTimes(3);
  });

  it('最后一页加载完且 onStartReached 变为 undefined 时退出 loading，显示到头提示', async () => {
    settings.pureModeKeepTurns = 1;
    const onStartReached = vi.fn();
    const page0 = [...simpleTurn('2'), ...simpleTurn('3')];
    await renderTimeline({
      items: page0,
      olderCursor: '10:0',
      hasOlder: true,
      historyLoading: false,
      onStartReached,
    });
    await act(async () => virtuosoProps().startReached());
    expect(onStartReached).toHaveBeenCalledTimes(1);
    expect(virtuoso.renders.at(-1)).toBe('loading');

    const page1 = [...simpleTurn('1'), ...page0];
    await renderTimeline({
      items: page1,
      olderCursor: '0:0',
      hasOlder: true,
      historyLoading: true,
      onStartReached,
    });
    // 真实 ChatSessionTimeline 在 hasOlderHistory 变 false 时同时把 onStartReached 置为 undefined
    await renderTimeline({
      items: page1,
      olderCursor: '0:0',
      hasOlder: false,
      historyLoading: false,
      onStartReached: undefined,
    });
    expect(virtuoso.renders.at(-1)).toBe('start');
  });

  it('翻页在途时的滚轮惯性事件不会重置连锁预算，也不会让 loading 闪断', async () => {
    settings.pureModeKeepTurns = 1;
    const onStartReached = vi.fn();
    const page0 = [...simpleTurn('1'), ...simpleTurn('2')];
    await renderTimeline({
      items: page0,
      olderCursor: '0:0',
      hasOlder: true,
      historyLoading: false,
      onStartReached,
    });
    await act(async () => virtuosoProps().startReached());
    expect(onStartReached).toHaveBeenCalledTimes(1);
    expect(virtuoso.renders.at(-1)).toBe('loading');

    // 在 historyLoading 切换前/在途触发惯性滚轮
    await fireWheel();
    expect(virtuoso.renders.at(-1)).toBe('loading');

    const page1 = [...simpleTurn('0'), ...page0];
    await renderTimeline({
      items: page1,
      olderCursor: '10:0',
      hasOlder: true,
      historyLoading: true,
      onStartReached,
    });
    await fireWheel();
    await act(async () => {
      virtuosoProps().rangeChanged({
        startIndex: virtuosoProps().firstItemIndex,
        endIndex: virtuosoProps().firstItemIndex,
      });
    });
    await renderTimeline({
      items: page1,
      olderCursor: '10:0',
      hasOlder: true,
      historyLoading: false,
      onStartReached,
    });
    expect(onStartReached).toHaveBeenCalledTimes(2);

    const page2 = [...simpleTurn('m1'), ...page1];
    await renderTimeline({
      items: page2,
      olderCursor: '20:0',
      hasOlder: true,
      historyLoading: true,
      onStartReached,
    });
    await fireWheel();
    await act(async () => {
      virtuosoProps().rangeChanged({
        startIndex: virtuosoProps().firstItemIndex,
        endIndex: virtuosoProps().firstItemIndex,
      });
    });
    await renderTimeline({
      items: page2,
      olderCursor: '20:0',
      hasOlder: true,
      historyLoading: false,
      onStartReached,
    });
    // 仍严格遵守 MAX_AUTO_OLDER_PAGES = 2，不因在途 wheel 无限续拉第 3 页
    expect(onStartReached).toHaveBeenCalledTimes(2);
    expect(virtuoso.renders.at(-1)).toBe('more');
  });

  it('初始尾窗轮数不超过保留阈值时，离底前置旧页仍会对更早历史轮次生效纯净裁剪', async () => {
    settings.pureModeKeepTurns = 3;
    const tail = [...turnRows('4'), ...turnRows('5')];
    await renderTimeline({ items: tail, olderCursor: '10:0' });
    expect(renderedKeys()).toContain('thinku4');
    expect(renderedKeys()).toContain('thinku5');

    await fireWheel();
    await act(async () => {
      virtuosoProps().atBottomStateChange(false);
    });
    const withOlder = [...turnRows('1'), ...turnRows('2'), ...turnRows('3'), ...tail];
    await renderTimeline({ items: withOlder, olderCursor: '0:0' });
    // 旧页 u1/u2 位于保留阈值之外，应被纯净裁剪；原边界内 u4/u5 保持完整
    expect(renderedKeys()).not.toContain('thinku1');
    expect(renderedKeys()).not.toContain('thinku2');
    expect(renderedKeys()).toContain('thinku4');
    expect(renderedKeys()).toContain('thinku5');

    // 继续离底时底部追加新轮，仍保持原完整轮次 u4/u5 不被挤进裁剪区
    await renderTimeline({
      items: [...withOlder, ...turnRows('6'), ...turnRows('7')],
      olderCursor: '0:0',
    });
    expect(renderedKeys()).toContain('thinku4');
    expect(renderedKeys()).toContain('thinku5');
  });

  it('翻页遮罩未撤时切换纯净模式会清理翻页遮罩，不叠两层遮罩', async () => {
    settings.pureModeKeepTurns = 1;
    await renderTimeline({
      items: [...turnRows('3'), ...turnRows('4')],
      olderCursor: '10:0',
    });
    await renderTimeline({
      items: [...turnRows('1'), ...turnRows('2'), ...turnRows('3'), ...turnRows('4')],
      olderCursor: '0:0',
    });
    expect(window.document.querySelector('[data-enso="pure-mode-page-freeze"]')).not.toBeNull();

    await act(async () => {
      useTurnCollapseStore.getState().setPureMode('c1', false);
    });
    expect(window.document.querySelector('[data-enso="pure-mode-page-freeze"]')).toBeNull();
    expect(
      window.document.querySelectorAll('[data-enso="pure-mode-freeze"]').length
    ).toBeLessThanOrEqual(1);
  });

  it('翻页锚点补偿停止时断开 MutationObserver，不留在滚动容器上泄漏', async () => {
    const disconnect = vi.fn();
    const observe = vi.fn();
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe = observe;
        disconnect = disconnect;
      }
    );
    settings.pureModeKeepTurns = 1;
    await renderTimeline({
      items: [...turnRows('3'), ...turnRows('4')],
      olderCursor: '10:0',
    });
    await renderTimeline({
      items: [...turnRows('1'), ...turnRows('2'), ...turnRows('3'), ...turnRows('4')],
      olderCursor: '0:0',
    });
    expect(observe).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(0);
    // 用户滚轮接管滚动后，settle 停止且 MutationObserver 立即断开
    const scroller = container.querySelector('[data-virtuoso-scroller]') as HTMLElement;
    await act(async () => {
      scroller.dispatchEvent(new window.Event('wheel', { bubbles: true }));
    });
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
