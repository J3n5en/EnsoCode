import type { ProjectedMessage } from '@shared/types/agent';
import { parseHTML } from 'linkedom';
import {
  act,
  type ComponentProps,
  createElement,
  type ReactNode,
  type Ref,
  useImperativeHandle,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildTimeline,
  foldTimeline,
  type TimelineItem,
  type TimelinePrep,
} from '@/stores/sessions/timeline';
import { useTurnCollapseStore } from '@/stores/turnCollapse';
import { MessageTimeline } from './MessageTimeline';

const settings = {
  autoCollapseTurns: true,
  autoCollapseOldTurns: false,
  autoCollapseOldTurnsHours: 24,
  expandLiveReasoning: true,
  autoExpandImageViews: true,
  compactReadOnlyTools: false,
  expandLiveEdits: false,
  collapseCompletedActivity: false,
  collapseLiveActivity: false,
  liveActivityFoldDelaySec: 0,
};

const virtualRange = { start: 0, end: Number.POSITIVE_INFINITY };
const markdownRenders = new Map<string, number>();
const virtuosoFollowOutputs: unknown[] = [];
const virtuosoScrollCalls: unknown[] = [];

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
vi.mock('react-virtuoso', () => ({
  Virtuoso: ({
    ref,
    data,
    firstItemIndex = 0,
    followOutput,
    itemContent,
  }: {
    ref?: Ref<{ scrollToIndex: (opts: unknown) => void }>;
    data: TimelineItem[];
    firstItemIndex?: number;
    followOutput?: unknown;
    itemContent: (index: number, item: TimelineItem) => ReactNode;
  }) => {
    virtuosoFollowOutputs.push(followOutput);
    useImperativeHandle(ref, () => ({
      scrollToIndex: (opts: unknown) => virtuosoScrollCalls.push(opts),
    }));
    const start = Math.max(0, virtualRange.start);
    const end = Math.min(data.length, virtualRange.end);
    return createElement(
      'div',
      { 'data-virtuoso-mock': '' },
      data
        .slice(start, end)
        .map((item, offset) => itemContent(firstItemIndex + start + offset, item))
    );
  },
}));
vi.mock('./chatHost', () => ({ useChatHost: () => null }));
vi.mock('./NavRail', () => ({ NavRail: () => null }));
vi.mock('./WelcomeSuggestions', () => ({ WelcomeSuggestions: () => null }));
vi.mock('./Markdown', () => ({
  Markdown: ({ text }: { text: string }) => {
    markdownRenders.set(text, (markdownRenders.get(text) ?? 0) + 1);
    return createElement('div', { 'data-markdown': '' }, text);
  },
  LocalFileTrigger: ({ children }: { children: unknown }) => children,
}));
vi.mock('./EditDiff', () => ({ EditDiff: () => null }));
vi.mock('./ReadFileView', () => ({ ReadFileView: () => null }));
vi.mock('./TerminalOutput', () => ({
  TerminalOutput: ({ output }: { output: string }) => createElement('pre', null, output),
}));
vi.mock('./useFoldedTimeline', () => ({
  useFoldedTimeline: (
    rows: TimelineItem[],
    running: boolean,
    expandedGroups: ReadonlySet<string>,
    prep: TimelinePrep
  ) => foldTimeline(rows, running, expandedGroups, prep),
}));

const LONG_ONE = `第一轮很长的话 ${'内容 '.repeat(80)}`;
const LONG_TWO = `第二轮很长的话 ${'内容 '.repeat(80)}`;
const LONG_THREE = `第三轮很长的话 ${'内容 '.repeat(80)}`;
const THINK_ONE = '思考一：先看配置';
const THINK_TWO = '思考二：再看日志';
const THINK_THREE = '思考三：运行中的当前轮';
const TOOL_OUTPUT = 'TOOL_OUTPUT_MARKER';

const completedMessages = [
  { role: 'user', entryId: 'u1', content: [{ type: 'text', text: LONG_ONE }] },
  {
    role: 'assistant',
    content: [
      { type: 'thinking', text: THINK_ONE },
      { type: 'text', text: '第一轮回答' },
    ],
    stopReason: 'stop',
  },
  { role: 'user', entryId: 'u2', content: [{ type: 'text', text: LONG_TWO }] },
  {
    role: 'assistant',
    content: [
      { type: 'thinking', text: THINK_TWO },
      { type: 'text', text: '第二轮回答' },
    ],
    stopReason: 'stop',
  },
] as unknown as ProjectedMessage[];

const runningMessages = [
  ...completedMessages,
  { role: 'user', entryId: 'u3', content: [{ type: 'text', text: LONG_THREE }] },
  {
    role: 'assistant',
    content: [
      { type: 'thinking', text: THINK_THREE },
      { type: 'toolCall', id: 'c3', name: 'bash', arguments: { command: 'ls' } },
    ],
    stopReason: 'toolUse',
  },
  {
    role: 'toolResult',
    toolCallId: 'c3',
    toolName: 'bash',
    content: [{ type: 'text', text: TOOL_OUTPUT }],
  },
  { role: 'assistant', content: [{ type: 'text', text: '第三轮回答' }], stopReason: 'stop' },
] as unknown as ProjectedMessage[];

const completedItems = buildTimeline(completedMessages, false);
const runningItems = buildTimeline(runningMessages, true);

let root: Root;
let container: HTMLElement;
const memoryStorage = new Map<string, string>();

beforeEach(() => {
  settings.autoCollapseTurns = true;
  settings.autoCollapseOldTurns = false;
  settings.autoCollapseOldTurnsHours = 24;
  settings.collapseCompletedActivity = false;
  settings.collapseLiveActivity = false;
  virtualRange.start = 0;
  virtualRange.end = Number.POSITIVE_INFINITY;
  markdownRenders.clear();
  virtuosoFollowOutputs.length = 0;
  virtuosoScrollCalls.length = 0;
  memoryStorage.clear();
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
  useTurnCollapseStore.setState({ byConversation: {}, toolRowsByConversation: {}, recent: [] });
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  Object.assign(window, {
    matchMedia: () => ({ matches: false }),
    getComputedStyle: (node: Element) => ({
      overflowY: node.classList.contains('overflow-y-auto') ? 'auto' : 'visible',
    }),
  });
  Object.defineProperty(window.HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute('data-collapsible-body') ? 800 : 0;
    },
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
  container = window.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const render = (opts?: {
  rows?: TimelineItem[];
  conversationId?: string;
  virtualize?: boolean;
  key?: string;
  running?: boolean;
}) =>
  act(async () =>
    root.render(
      createElement(MessageTimeline, {
        ...(opts?.key ? { key: opts.key } : {}),
        items: opts?.rows ?? completedItems,
        busy: false,
        running: opts?.running ?? false,
        emptyTitle: 'Project',
        virtualize: opts?.virtualize ?? false,
        conversationId: opts && 'conversationId' in opts ? opts.conversationId : 'c1',
      })
    )
  );

const expandTurns = (...turnIds: string[]) =>
  useTurnCollapseStore.getState().setTurnsCollapsed('c1', turnIds, false);

const bulkButtons = () =>
  [...container.querySelectorAll('[data-enso="turn-collapse-all"]')] as HTMLButtonElement[];
const turnCollapseButtons = () =>
  [...container.querySelectorAll('[data-enso="turn-collapse"]')] as HTMLButtonElement[];
const collapsedTurnButtons = () =>
  [...container.querySelectorAll('[data-enso="message-user"] button')].filter(
    (button) => button.textContent === 'Expand'
  ) as HTMLButtonElement[];
const bodies = () => [...container.querySelectorAll('[data-collapsible-body]')] as HTMLElement[];
const messageToggles = () =>
  [...container.querySelectorAll('[data-collapsible-toggle]')] as HTMLButtonElement[];
const thinkingHeads = () =>
  [...container.querySelectorAll('[data-enso="thinking"] > button')] as HTMLButtonElement[];
const toolHead = () =>
  container.querySelector('[data-enso="tool-row"] button') as HTMLButtonElement | null;
const storedTurnOverrides = () =>
  Object.fromEntries(
    Object.entries(useTurnCollapseStore.getState().byConversation.c1 ?? {}).map(([id, value]) => [
      id,
      value.collapsed,
    ])
  );

describe('点击工作过程', () => {
  it.each([false, true])(
    '默认只显示摘要，点击可查看步骤、失败详情并重新收起（虚拟化 %s）',
    async (virtualize) => {
      settings.autoCollapseTurns = false;
      settings.collapseCompletedActivity = true;
      settings.collapseLiveActivity = true;
      const rows = buildTimeline(
        [
          { role: 'user', content: [{ type: 'text', text: '检查' }] },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', text: THINK_ONE },
              { type: 'toolCall', id: 'cmd', name: 'bash', arguments: { command: 'ls' } },
            ],
          },
          {
            role: 'toolResult',
            toolName: 'bash',
            toolCallId: 'cmd',
            isError: true,
            content: [{ type: 'text', text: TOOL_OUTPUT }],
          },
          { role: 'assistant', content: [{ type: 'text', text: '最终回复' }], stopReason: 'stop' },
        ] as ProjectedMessage[],
        false
      );
      const summary = () =>
        container.querySelector<HTMLButtonElement>('[data-ui-slot="work-summary"]');
      await render({ rows, virtualize });
      expect(summary()?.getAttribute('aria-expanded')).toBe('false');
      expect(summary()?.textContent).toContain('1 failed');
      expect(container.textContent).toContain('最终回复');
      expect(container.textContent).not.toContain(TOOL_OUTPUT);
      expect(thinkingHeads()).toHaveLength(0);
      expect(toolHead()).toBeNull();
      await act(async () => summary()?.click());
      expect(summary()?.getAttribute('aria-expanded')).toBe('true');
      expect(thinkingHeads()).toHaveLength(1);
      expect(toolHead()).not.toBeNull();
      expect(container.textContent).toContain(TOOL_OUTPUT);
      await act(async () => summary()?.click());
      expect(toolHead()).toBeNull();
      expect(container.textContent).toContain('最终回复');
      expect(container.textContent).not.toContain(TOOL_OUTPUT);
    }
  );
});

describe('轮次「全部收起」按钮', () => {
  it('只在轮次「收起」旁显示一个批量按钮，右上角不再有浮动入口', async () => {
    expandTurns('u1', 'u2');
    await render();
    expect(container.querySelector('[data-enso="collapse-all"]')).toBeNull();
    expect(bulkButtons()).toHaveLength(1);
    const bulk = bulkButtons()[0];
    expect(bulk.textContent).toBe('Collapse all turns');
    const row = bulk.parentElement;
    expect(row?.querySelector('[data-enso="turn-collapse"]')?.textContent).toBe('Collapse');
    expect(turnCollapseButtons()).toHaveLength(2);
  });

  it('点击一次折叠全部已完成可折叠轮次并写入 store，再点「全部展开」恢复', async () => {
    expandTurns('u1', 'u2');
    await render();
    expect(container.textContent).toContain('第一轮回答');
    expect(container.textContent).toContain('第二轮回答');

    await act(async () => bulkButtons()[0]?.click());
    expect(storedTurnOverrides()).toEqual({ u1: true, u2: true });
    expect(collapsedTurnButtons()).toHaveLength(2);
    expect(container.textContent).not.toContain('第一轮回答');
    expect(container.textContent).not.toContain('第二轮回答');
    expect(container.textContent).toContain('第一轮很长的话');
    expect(container.textContent).toContain('第二轮很长的话');
    expect(bulkButtons()).toHaveLength(1);
    expect(bulkButtons()[0].textContent).toBe('Expand all turns');
    expect(bulkButtons()[0].parentElement?.textContent).toContain('Expand');
    expect(container.querySelector('[data-enso="collapse-all"]')).toBeNull();

    await act(async () => bulkButtons()[0]?.click());
    expect(storedTurnOverrides()).toEqual({ u1: false, u2: false });
    expect(collapsedTurnButtons()).toHaveLength(0);
    expect(container.textContent).toContain('第一轮回答');
    expect(container.textContent).toContain('第二轮回答');
    expect(bulkButtons()).toHaveLength(1);
    expect(bulkButtons()[0].textContent).toBe('Collapse all turns');
    expect(
      bulkButtons()[0].parentElement?.querySelector('[data-enso="turn-collapse"]')
    ).not.toBeNull();
  });

  it('重挂后按 store 里的 turnId 恢复折叠态，批量按钮按状态切换', async () => {
    expandTurns('u1', 'u2');
    await render();
    await act(async () => bulkButtons()[0]?.click());
    expect(storedTurnOverrides()).toEqual({ u1: true, u2: true });

    await render({ key: 'c1-remount' });
    expect(collapsedTurnButtons()).toHaveLength(2);
    expect(bulkButtons()[0]?.textContent).toBe('Expand all turns');

    await render({ conversationId: 'c2', key: 'c2' });
    expect(collapsedTurnButtons()).toHaveLength(1);
    expect(bulkButtons()[0]?.textContent).toBe('Collapse all turns');
  });

  it('混合折叠状态时按钮按当前状态切换，并始终只在最后一轮可折叠轮次上出现', async () => {
    useTurnCollapseStore.getState().setTurnCollapsed('c1', 'u1', false);
    useTurnCollapseStore.getState().setTurnCollapsed('c1', 'u2', true);
    await render();
    expect(collapsedTurnButtons()).toHaveLength(1);
    expect(bulkButtons()).toHaveLength(1);
    expect(bulkButtons()[0].textContent).toBe('Collapse all turns');
    expect(bulkButtons()[0].parentElement?.textContent).toContain('Expand');

    await act(async () => bulkButtons()[0]?.click());
    expect(storedTurnOverrides()).toEqual({ u1: true, u2: true });
    expect(bulkButtons()[0].textContent).toBe('Expand all turns');
  });

  it('不影响进行中的当前轮次，并把已展开的行内折叠项一起收起', async () => {
    expandTurns('u1', 'u2');
    await render({ rows: runningItems, running: true });

    for (const toggle of messageToggles()) await act(async () => toggle.click());
    expect(bodies().every((body) => !body.hasAttribute('data-clipped'))).toBe(true);
    for (const head of thinkingHeads()) await act(async () => head.click());
    expect(container.textContent).toContain(THINK_ONE);
    expect(container.textContent).toContain(THINK_TWO);
    expect(container.textContent).toContain(THINK_THREE);
    await act(async () => toolHead()?.click());
    expect(container.textContent).toContain(TOOL_OUTPUT);

    await act(async () => bulkButtons()[0]?.click());
    expect(storedTurnOverrides()).toEqual({ u1: true, u2: true });
    expect(storedTurnOverrides().u3).toBeUndefined();
    expect(collapsedTurnButtons()).toHaveLength(2);
    expect(container.textContent).toContain('第三轮回答');
    expect(container.textContent).not.toContain('第一轮回答');
    expect(container.textContent).not.toContain('第二轮回答');
    expect(bodies().length).toBeGreaterThan(0);
    expect(bodies().every((body) => body.hasAttribute('data-clipped'))).toBe(true);
    expect(container.textContent).not.toContain(THINK_THREE);
    expect(container.textContent).not.toContain(TOOL_OUTPUT);
    expect(bulkButtons()[0]?.textContent).toBe('Expand all turns');
  });

  it('没有可折叠轮次时隐藏批量按钮，单条行内收起仍然可用', async () => {
    const singleRunning = buildTimeline(
      [
        { role: 'user', entryId: 'u1', content: [{ type: 'text', text: LONG_ONE }] },
        { role: 'assistant', content: [{ type: 'text', text: '回答' }], stopReason: 'stop' },
      ] as unknown as ProjectedMessage[],
      true
    );
    await render({ rows: singleRunning, running: true });
    expect(turnCollapseButtons()).toHaveLength(0);
    expect(bulkButtons()).toHaveLength(0);
    expect(container.querySelector('[data-enso="collapse-all"]')).toBeNull();

    await act(async () => messageToggles()[0]?.click());
    expect(bodies()[0]?.hasAttribute('data-clipped')).toBe(false);
    expect(bulkButtons()).toHaveLength(0);
    await act(async () => messageToggles()[0]?.click());
    expect(bodies()[0]?.hasAttribute('data-clipped')).toBe(true);
  });

  it('单轮已完成会话也在「收起」旁显示「全部收起」', async () => {
    const oneTurn = buildTimeline(completedMessages.slice(0, 2), false);
    await render({ rows: oneTurn });
    expect(turnCollapseButtons()).toHaveLength(1);
    expect(bulkButtons()).toHaveLength(1);
    expect(bulkButtons()[0].parentElement).toBe(turnCollapseButtons()[0].parentElement);
  });

  it('running 为 true 时即使末轮数据带 canCollapse 也不写入持久化，并在新轮次完成后刷新按钮', async () => {
    expandTurns('u1', 'u2');
    // 模拟 running 切 true 但 items 尚未按 running 重建的瞬态（末轮 u3 仍带 canCollapse=true）
    const staleRunningRows = buildTimeline(runningMessages, false);
    await render({ rows: staleRunningRows, running: true });

    await act(async () => bulkButtons()[0]?.click());
    expect(storedTurnOverrides()).toEqual({ u1: true, u2: true });
    expect(storedTurnOverrides().u3).toBeUndefined();
    expect(bulkButtons()).toHaveLength(1);
    expect(bulkButtons()[0].textContent).toBe('Expand all turns');

    // 新轮次完成（running 切回 false）：u3 保持展开，批量按钮切到 u3 末尾并恢复「全部收起」
    await render({ rows: staleRunningRows, running: false });
    expect(container.textContent).toContain('第三轮回答');
    expect(bulkButtons()).toHaveLength(1);
    expect(bulkButtons()[0].textContent).toBe('Collapse all turns');
    expect(
      bulkButtons()[0].parentElement?.querySelector('[data-enso="turn-collapse"]')
    ).not.toBeNull();
  });

  it('无 conversationId 的只读时间线只在本地覆盖，不写入持久化且重挂后重置', async () => {
    await render({ conversationId: undefined, key: 'readonly-1' });
    expect(bulkButtons()).toHaveLength(1);
    expect(bulkButtons()[0].textContent).toBe('Collapse all turns');

    await act(async () => bulkButtons()[0]?.click());
    expect(useTurnCollapseStore.getState().byConversation).toEqual({});
    expect(collapsedTurnButtons()).toHaveLength(2);
    expect(bulkButtons()[0].textContent).toBe('Expand all turns');

    await act(async () => bulkButtons()[0]?.click());
    expect(useTurnCollapseStore.getState().byConversation).toEqual({});
    expect(collapsedTurnButtons()).toHaveLength(0);
    expect(bulkButtons()[0].textContent).toBe('Collapse all turns');

    // 收起后重挂：本地覆盖清零，回到默认自动折叠（第一轮收起、最后一轮展开）
    await act(async () => bulkButtons()[0]?.click());
    await render({ conversationId: undefined, key: 'readonly-2' });
    expect(collapsedTurnButtons()).toHaveLength(1);
    expect(bulkButtons()[0].textContent).toBe('Collapse all turns');
  });

  it('allTurnsCollapsed 切换时不触发无关 TimelineRow 重渲染', async () => {
    expandTurns('u1', 'u2');
    await render({ rows: runningItems, running: true });
    const rendersBefore = markdownRenders.get('第三轮回答') ?? 0;
    expect(rendersBefore).toBeGreaterThan(0);

    // 全部收起已完成轮次（u1/u2）：allTurnsCollapsed 从 false 变为 true，但进行中的第三轮正文未变
    await act(async () => bulkButtons()[0]?.click());
    expect(bulkButtons()[0]?.textContent).toBe('Expand all turns');
    expect(markdownRenders.get('第三轮回答')).toBe(rendersBefore);

    // 再全部展开：allTurnsCollapsed 从 true 变为 false，第三轮正文依然不该重渲染
    await act(async () => bulkButtons()[0]?.click());
    expect(bulkButtons()[0]?.textContent).toBe('Collapse all turns');
    expect(markdownRenders.get('第三轮回答')).toBe(rendersBefore);
  });

  it('虚拟化下点击「全部展开」时暂停 followOutput 并将视口锚定到最后可折叠轮次', async () => {
    useTurnCollapseStore.getState().setTurnsCollapsed('c1', ['u1', 'u2'], true);
    await render({ virtualize: true });
    expect(bulkButtons()[0]?.textContent).toBe('Expand all turns');
    virtuosoFollowOutputs.length = 0;
    virtuosoScrollCalls.length = 0;

    await act(async () => bulkButtons()[0]?.click());
    // 暂停贴底跟随（followOutput 必须置为 false，防止 Virtuoso SIZE_INCREASED 抢滚）
    expect(virtuosoFollowOutputs.at(-1)).toBe(false);
    // 全部展开后 u1（index 0）展开出思考/回答行，u2 位于新 folded 中的相对下标，必须主动 scrollToIndex 锚定
    const expandedU2Index = completedItems.findIndex(
      (item) => item.kind === 'user' && item.turnId === 'u2'
    );
    expect(virtuosoScrollCalls).toContainEqual({ index: expandedU2Index, align: 'start' });
  });

  it('只开旧轮次默认折叠时也显示「全部展开/全部收起」，批量展开后旧轮次不被 cutoff 立刻折回', async () => {
    settings.autoCollapseTurns = false;
    settings.autoCollapseOldTurns = true;
    settings.autoCollapseOldTurnsHours = 24;
    const oldAt = Date.now() - 48 * 60 * 60 * 1000;
    const oldItems = buildTimeline(
      completedMessages.map((message, index) => ({ ...message, timestamp: oldAt + index * 1000 })),
      false
    );

    await render({ rows: oldItems });
    expect(collapsedTurnButtons()).toHaveLength(2);
    expect(container.textContent).not.toContain('第一轮回答');
    expect(container.textContent).not.toContain('第二轮回答');
    expect(bulkButtons()).toHaveLength(1);
    expect(bulkButtons()[0]?.textContent).toBe('Expand all turns');

    // 批量展开后写入 overrides=false，不被 oldTurnCutoff 重新折回
    await act(async () => bulkButtons()[0]?.click());
    expect(storedTurnOverrides()).toEqual({ u1: false, u2: false });
    expect(collapsedTurnButtons()).toHaveLength(0);
    expect(container.textContent).toContain('第一轮回答');
    expect(container.textContent).toContain('第二轮回答');
    expect(bulkButtons()).toHaveLength(1);
    expect(bulkButtons()[0]?.textContent).toBe('Collapse all turns');

    // 重挂后重新计算 cutoff 快照，已批量展开的旧轮次仍保持展开
    await render({ rows: oldItems, key: 'old-remount' });
    expect(collapsedTurnButtons()).toHaveLength(0);
    expect(container.textContent).toContain('第一轮回答');
    expect(container.textContent).toContain('第二轮回答');
    expect(bulkButtons()[0]?.textContent).toBe('Collapse all turns');

    // 再点「全部收起」可重新折回全部旧轮次
    await act(async () => bulkButtons()[0]?.click());
    expect(storedTurnOverrides()).toEqual({ u1: true, u2: true });
    expect(collapsedTurnButtons()).toHaveLength(2);
    expect(bulkButtons()[0]?.textContent).toBe('Expand all turns');
  });

  it('只开旧轮次默认折叠且末轮运行中时，批量按钮只作用于历史旧轮次，不折叠运行中末轮', async () => {
    settings.autoCollapseTurns = false;
    settings.autoCollapseOldTurns = true;
    settings.autoCollapseOldTurnsHours = 24;
    const oldAt = Date.now() - 48 * 60 * 60 * 1000;
    const oldRunningItems = buildTimeline(
      runningMessages.map((message, index) => ({ ...message, timestamp: oldAt + index * 1000 })),
      true
    );

    await render({ rows: oldRunningItems, running: true });
    expect(collapsedTurnButtons()).toHaveLength(2);
    expect(container.textContent).toContain('第三轮回答');
    expect(bulkButtons()).toHaveLength(1);
    expect(bulkButtons()[0]?.textContent).toBe('Expand all turns');

    await act(async () => bulkButtons()[0]?.click());
    expect(storedTurnOverrides()).toEqual({ u1: false, u2: false });
    expect(storedTurnOverrides().u3).toBeUndefined();
    expect(container.textContent).toContain('第一轮回答');
    expect(container.textContent).toContain('第二轮回答');
    expect(container.textContent).toContain('第三轮回答');
  });
});
