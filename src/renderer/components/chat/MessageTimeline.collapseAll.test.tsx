import type { ProjectedMessage } from '@shared/types/agent';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, createElement, type ReactNode } from 'react';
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
  autoCollapseTurns: false,
  expandLiveReasoning: true,
  autoExpandImageViews: true,
  compactReadOnlyTools: false,
  expandLiveEdits: false,
  collapseCompletedActivity: false,
  collapseLiveActivity: false,
  liveActivityFoldDelaySec: 0,
};

const virtualRange = { start: 0, end: Number.POSITIVE_INFINITY };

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
    data,
    firstItemIndex = 0,
    itemContent,
  }: {
    data: TimelineItem[];
    firstItemIndex?: number;
    itemContent: (index: number, item: TimelineItem) => ReactNode;
  }) => {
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
  Markdown: ({ text }: { text: string }) => createElement('div', { 'data-markdown': '' }, text),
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
const THINK_ONE = '思考一：先看配置';
const THINK_TWO = '思考二：再看日志';
const TOOL_OUTPUT = 'TOOL_OUTPUT_MARKER';

const messages = [
  { role: 'user', entryId: 'u1', content: [{ type: 'text', text: LONG_ONE }] },
  {
    role: 'assistant',
    content: [
      { type: 'thinking', text: THINK_ONE },
      { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } },
    ],
    stopReason: 'toolUse',
  },
  {
    role: 'toolResult',
    toolCallId: 'c1',
    toolName: 'bash',
    content: [{ type: 'text', text: TOOL_OUTPUT }],
  },
  { role: 'assistant', content: [{ type: 'text', text: '第一轮回答' }], stopReason: 'stop' },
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
const items = buildTimeline(messages, false);

let root: Root;
let container: HTMLElement;
const memoryStorage = new Map<string, string>();

beforeEach(() => {
  settings.collapseCompletedActivity = false;
  virtualRange.start = 0;
  virtualRange.end = Number.POSITIVE_INFINITY;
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
}) =>
  act(async () =>
    root.render(
      createElement(MessageTimeline, {
        ...(opts?.key ? { key: opts.key } : {}),
        items: opts?.rows ?? items,
        busy: false,
        running: false,
        emptyTitle: 'Project',
        virtualize: opts?.virtualize ?? false,
        conversationId: opts?.conversationId ?? 'c1',
      })
    )
  );

const collapseButton = () =>
  container.querySelector('[data-enso="collapse-all"]') as HTMLButtonElement | null;
const bodies = () => [...container.querySelectorAll('[data-collapsible-body]')] as HTMLElement[];
const messageToggles = () =>
  [...container.querySelectorAll('[data-collapsible-toggle]')] as HTMLButtonElement[];
const thinkingHeads = () =>
  [...container.querySelectorAll('[data-enso="thinking"] > button')] as HTMLButtonElement[];
const toolHead = () =>
  container.querySelector('[data-enso="tool-row"] button') as HTMLButtonElement | null;
const storedMessageOverrides = () =>
  Object.entries(useTurnCollapseStore.getState().toolRowsByConversation.c1 ?? {}).filter(([key]) =>
    key.startsWith('message:')
  );

describe('会话级「全部收起」', () => {
  it('展开多条长消息、思考行和工具行后，一键全部收起，并清掉长消息覆盖', async () => {
    await render();
    expect(collapseButton()).toBe(null);

    for (const toggle of messageToggles()) await act(async () => toggle.click());
    expect(bodies().every((body) => !body.hasAttribute('data-clipped'))).toBe(true);
    expect(storedMessageOverrides()).toEqual([
      ['message:u1', false],
      ['message:u2', false],
    ]);

    for (const head of thinkingHeads()) await act(async () => head.click());
    expect(container.textContent).toContain(THINK_ONE);
    expect(container.textContent).toContain(THINK_TWO);

    await act(async () => toolHead()?.click());
    expect(container.textContent).toContain(TOOL_OUTPUT);

    const button = collapseButton();
    expect(button).not.toBe(null);
    expect(button?.textContent).toBe('Collapse everything');

    await act(async () => button?.click());

    expect(bodies().every((body) => body.hasAttribute('data-clipped'))).toBe(true);
    expect(bodies().every((body) => body.style.maxHeight === '320px')).toBe(true);
    expect(messageToggles().map((toggle) => toggle.textContent)).toEqual([
      'Show full text',
      'Show full text',
    ]);
    expect(container.textContent).not.toContain(THINK_ONE);
    expect(container.textContent).not.toContain(THINK_TWO);
    expect(container.textContent).not.toContain(TOOL_OUTPUT);
    expect(container.textContent).toContain('第一轮回答');
    expect(container.textContent).toContain('第二轮回答');
    expect(storedMessageOverrides()).toEqual([]);
    expect(collapseButton()).toBe(null);
  });

  it('手动收起最后一项后按钮自然消失，重新展开又出现', async () => {
    await render();
    await act(async () => messageToggles()[0]?.click());
    expect(collapseButton()).not.toBe(null);
    expect(storedMessageOverrides()).toEqual([['message:u1', false]]);

    await act(async () => messageToggles()[0]?.click());
    expect(bodies()[0]?.hasAttribute('data-clipped')).toBe(true);
    expect(storedMessageOverrides()).toEqual([]);
    expect(collapseButton()).toBe(null);
  });

  it('Virtuoso 虚拟化卸载已展开的思考块后，按钮仍显示且点击可彻底收起', async () => {
    await render({ virtualize: true });
    // 展开第一个思考块（位于第一轮）
    await act(async () => thinkingHeads()[0]?.click());
    expect(container.textContent).toContain(THINK_ONE);
    expect(collapseButton()).not.toBe(null);

    // 滚到后面，让第一个思考块被 Virtuoso 回收卸载
    virtualRange.start = 4;
    virtualRange.end = 10;
    await render({ virtualize: true });
    expect(container.textContent).not.toContain(THINK_ONE);
    expect(collapseButton()).not.toBe(null);

    // 点击「全部收起」后按钮消失，滚回顶部思考块已收起
    await act(async () => collapseButton()?.click());
    expect(collapseButton()).toBe(null);

    virtualRange.start = 0;
    virtualRange.end = 10;
    await render({ virtualize: true });
    expect(container.textContent).not.toContain(THINK_ONE);
  });

  it('Virtuoso 虚拟化卸载已展开的工具组头后，按钮仍显示且点击可收起整组', async () => {
    settings.collapseCompletedActivity = true;
    await render({ virtualize: true });
    const groupHead = container.querySelector(
      '[data-enso="tool-row"]'
    ) as HTMLButtonElement | null;
    expect(groupHead).not.toBe(null);
    expect(thinkingHeads()).toHaveLength(1);
    // 展开工具过程组，组内行平铺出来
    await act(async () => groupHead?.click());
    expect(thinkingHeads()).toHaveLength(2);
    expect(collapseButton()).not.toBe(null);

    // 滚走组头（index 1），只保留后面的子行与第二轮
    virtualRange.start = 2;
    virtualRange.end = 10;
    await render({ virtualize: true });
    expect(collapseButton()).not.toBe(null);

    // 点击「全部收起」应清空 expandedGroups，滚回后组头恢复折叠态
    await act(async () => collapseButton()?.click());
    expect(collapseButton()).toBe(null);

    virtualRange.start = 0;
    virtualRange.end = 10;
    await render({ virtualize: true });
    expect(thinkingHeads()).toHaveLength(1);
  });

  it('聚合提醒轮次（reminder-turns）展开后纳入「全部收起」', async () => {
    const notice = (id: string) =>
      `<agent-notification>\nReminder ${id} "半小时巡检" is due: you set it yourself with remind_me ` +
      'at 2026-01-01T06:00:00+08:00, due 2026-01-01T06:30:00+08:00. Your note:\n巡检\n</agent-notification>';
    const reminderRows = buildTimeline(
      [
        { role: 'user', content: [{ type: 'text', text: notice('r0000000a') }], timestamp: 1_000 },
        { role: 'assistant', content: [{ type: 'text', text: '第一次无变化' }], timestamp: 2_000 },
        { role: 'user', content: [{ type: 'text', text: notice('r0000000b') }], timestamp: 3_000 },
        { role: 'assistant', content: [{ type: 'text', text: '第二次无变化' }], timestamp: 4_000 },
        { role: 'user', content: [{ type: 'text', text: notice('r0000000c') }], timestamp: 5_000 },
        { role: 'assistant', content: [{ type: 'text', text: '第三次无变化' }], timestamp: 6_000 },
        { role: 'user', content: [{ type: 'text', text: '普通问题' }], timestamp: 7_000 },
        { role: 'assistant', content: [{ type: 'text', text: '普通回答' }], timestamp: 8_000 },
      ] as unknown as ProjectedMessage[],
      false
    );
    await render({ rows: reminderRows });
    expect(collapseButton()).toBe(null);
    const head = container.querySelector(
      '[data-enso="reminder-turns"] button'
    ) as HTMLButtonElement | null;
    expect(head).not.toBe(null);
    await act(async () => head?.click());
    expect(
      container.querySelector('[data-enso="reminder-turns"]')?.getAttribute('data-open')
    ).toBe('true');
    expect(collapseButton()).not.toBe(null);

    await act(async () => collapseButton()?.click());
    expect(
      container.querySelector('[data-enso="reminder-turns"]')?.getAttribute('data-open')
    ).toBe('false');
    expect(collapseButton()).toBe(null);
  });

  it('回退删掉已展开的长消息或空时间线时，不因 store 残留记录显示幽灵按钮', async () => {
    await render();
    // 展开第二轮长消息 u2
    await act(async () => messageToggles()[1]?.click());
    expect(storedMessageOverrides()).toEqual([['message:u2', false]]);
    expect(collapseButton()).not.toBe(null);

    // 回退会话，只剩第一轮（u2 已被删掉）
    const rewound = buildTimeline(messages.slice(0, 4), false);
    await render({ rows: rewound });
    expect(collapseButton()).toBe(null);

    // 空时间线同样不显示幽灵按钮
    await render({ rows: [] });
    expect(collapseButton()).toBe(null);
  });

  it('切换会话再切回时，长消息展开态与按钮可见性按各自会话保持一致', async () => {
    await render({ conversationId: 'c1', key: 'c1' });
    await act(async () => messageToggles()[0]?.click());
    expect(collapseButton()).not.toBe(null);

    // 切到 c2：独立挂载，无展开项且不显示按钮
    await render({ conversationId: 'c2', key: 'c2' });
    expect(bodies().every((body) => body.hasAttribute('data-clipped'))).toBe(true);
    expect(collapseButton()).toBe(null);

    // 切回 c1：c1 的第一条长消息仍保持展开，按钮重新出现
    await render({ conversationId: 'c1', key: 'c1' });
    expect(bodies()[0]?.hasAttribute('data-clipped')).toBe(false);
    expect(bodies()[1]?.hasAttribute('data-clipped')).toBe(true);
    expect(collapseButton()).not.toBe(null);
  });

  it('压缩摘要、计划卡片、后台任务日志与系统注入通知展开后均纳入「全部收起」', async () => {
    const rows: TimelineItem[] = [
      {
        kind: 'compaction',
        key: 'cmp-1',
        summary: 'COMPACTION_SUMMARY_BODY',
        tokensBefore: 12000,
        tokensAfter: 3000,
      } as TimelineItem,
      {
        kind: 'tool',
        key: 'plan-1',
        name: 'plan_write',
        summary: 'plan',
        state: 'ok',
        plan: { title: '迁移方案', text: 'PLAN_MARKDOWN_BODY' },
        edits: null,
        writeContent: null,
        todos: null,
        durationMs: 0,
        agentMeta: null,
      } as TimelineItem,
      {
        kind: 'task-note',
        key: 'tn-1',
        summary: 'Background task t1 finished (exit 0, ran 2s)',
        detail: 'TASK_NOTE_DETAIL_BODY',
      } as TimelineItem,
      {
        kind: 'user',
        key: 'inj-1',
        images: [],
        text: [
          '<goal-continuation>\nSession goal: 目标正文\n详细续跑指令 GOAL_INSTRUCTIONS_BODY\n</goal-continuation>',
          '<agent-notification>\nBackground task t2 finished\nSYNTHETIC_DETAIL_BODY\n</agent-notification>',
        ].join('\n'),
      } as TimelineItem,
    ];
    await render({ rows });
    expect(collapseButton()).toBe(null);

    // 逐项展开：compaction、plan、task-note、goal-continuation、synthetic notice
    const buttons = [...container.querySelectorAll('button')] as HTMLButtonElement[];
    const clickContaining = async (needle: string) => {
      const target = buttons.find((btn) => btn.textContent?.includes(needle));
      expect(target, `missing button containing ${needle}`).toBeDefined();
      await act(async () => target?.click());
    };
    await clickContaining('Context compacted');
    await clickContaining('迁移方案');
    await clickContaining('t1');
    await clickContaining('目标正文');
    await clickContaining('Background task t2 finished');

    expect(container.textContent).toContain('COMPACTION_SUMMARY_BODY');
    expect(container.textContent).toContain('PLAN_MARKDOWN_BODY');
    expect(container.textContent).toContain('TASK_NOTE_DETAIL_BODY');
    expect(container.textContent).toContain('GOAL_INSTRUCTIONS_BODY');
    expect(container.textContent).toContain('SYNTHETIC_DETAIL_BODY');
    expect(collapseButton()).not.toBe(null);

    // 一键全部收起
    await act(async () => collapseButton()?.click());

    expect(container.textContent).not.toContain('COMPACTION_SUMMARY_BODY');
    expect(container.textContent).not.toContain('PLAN_MARKDOWN_BODY');
    expect(container.textContent).not.toContain('TASK_NOTE_DETAIL_BODY');
    expect(container.textContent).not.toContain('GOAL_INSTRUCTIONS_BODY');
    expect(container.textContent).not.toContain('SYNTHETIC_DETAIL_BODY');
    expect(collapseButton()).toBe(null);
  });

  it('不误收带图工具行和轮次折叠覆盖，且只清 message: 前缀记录', async () => {
    const IMAGE = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' };
    const mixedMessages = [
      { role: 'user', entryId: 'u1', content: [{ type: 'text', text: LONG_ONE }] },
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
        content: [
          { type: 'text', text: JSON.stringify({ path: '/tmp/a.png', width: 100, height: 100 }) },
          IMAGE,
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: '带图回复' }], stopReason: 'stop' },
    ] as unknown as ProjectedMessage[];
    const mixedItems = buildTimeline(mixedMessages, false);
    useTurnCollapseStore.getState().setTurnCollapsed('c1', 'u1', false);
    useTurnCollapseStore.getState().setToolRowCollapsed('c1', 'iv-other', true);

    await render({ rows: mixedItems });
    // 仅图片默认展开时，不触发会话级「全部收起」按钮
    expect(collapseButton()).toBe(null);
    expect(container.querySelectorAll('img').length).toBeGreaterThan(0);

    // 展开长消息后按钮出现；点击后长消息收起，图片与轮次覆盖原样保留
    await act(async () => messageToggles()[0]?.click());
    expect(collapseButton()).not.toBe(null);

    await act(async () => collapseButton()?.click());
    expect(bodies()[0]?.hasAttribute('data-clipped')).toBe(true);
    expect(container.querySelectorAll('img').length).toBeGreaterThan(0);
    expect(useTurnCollapseStore.getState().byConversation.c1).toEqual({ u1: false });
    expect(useTurnCollapseStore.getState().toolRowsByConversation.c1).toEqual({ 'iv-other': true });
    expect(collapseButton()).toBe(null);
  });

  it('工具卡片与注入折叠卡（无正文时不误登记）行为正确', async () => {
    const rows: TimelineItem[] = [
      {
        kind: 'user',
        key: 'sched-empty',
        images: [],
        text: '<secretary-schedule>\n</secretary-schedule>',
      } as TimelineItem,
      {
        kind: 'user',
        key: 'sched-body',
        images: [],
        text: '<secretary-schedule>\n- [schedule] 有正文任务\nSCHEDULE_DETAIL_BODY\n</secretary-schedule>',
      } as TimelineItem,
    ];
    await render({ rows });
    const cardButtons = [
      ...container.querySelectorAll('[data-enso="secretary-schedule-card"] button'),
    ] as HTMLButtonElement[];
    expect(cardButtons).toHaveLength(2);
    // 无正文卡片点开后不误触发「全部收起」
    await act(async () => cardButtons[0]?.click());
    expect(collapseButton()).toBe(null);
    await act(async () => cardButtons[1]?.click());
    expect(container.textContent).toContain('SCHEDULE_DETAIL_BODY');
    expect(collapseButton()).not.toBe(null);
    await act(async () => collapseButton()?.click());
    expect(container.textContent).not.toContain('SCHEDULE_DETAIL_BODY');
    expect(collapseButton()).toBe(null);
  });

  it('窄容器下按钮收窄为紧凑图标胶囊避免遮挡正文，宽容器恢复带文案胶囊', async () => {
    await render();
    await act(async () => messageToggles()[0]?.click());
    const button = collapseButton();
    expect(button).not.toBe(null);
    expect(button?.getAttribute('aria-label')).toBe('Collapse everything');
    expect(button?.getAttribute('title')).toBe('Collapse everything');
    expect(button?.className).toContain('w-7');
    expect(button?.className).toContain('@min-[36rem]:w-auto');
    expect(button?.className).toContain('@min-[36rem]:px-2.5');
    const labelSpan = button?.querySelector('span');
    expect(labelSpan?.className).toContain('hidden');
    expect(labelSpan?.className).toContain('@min-[36rem]:inline');
  });
});
