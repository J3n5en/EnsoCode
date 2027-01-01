import type { AgentSessionCustomEntry, ProjectedMessage } from '@shared/types/agent';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, createElement, type ReactNode, useRef } from 'react';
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
  autoCollapseOldTurns: false,
  autoCollapseOldTurnsHours: 24,
  pureModeEnabled: false,
  pureModeKeepTurns: 5,
  expandLiveReasoning: true,
  autoExpandImageViews: true,
  compactReadOnlyTools: false,
  expandLiveEdits: false,
  collapseCompletedActivity: false,
  collapseLiveActivity: false,
  liveActivityFoldDelaySec: 0,
};

let hydrated = true;
const hydrationListeners = new Set<() => void>();

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? '')) : key,
  }),
}));
vi.mock('@/stores/settings', () => {
  const useSettingsStore = (select: (state: object) => unknown) => select(settings);
  useSettingsStore.persist = {
    hasHydrated: () => hydrated,
    onFinishHydration: (cb: () => void) => {
      hydrationListeners.add(cb);
      return () => hydrationListeners.delete(cb);
    },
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
  Virtuoso: ({
    data,
    firstItemIndex = 0,
    itemContent,
  }: {
    data: TimelineItem[];
    firstItemIndex?: number;
    itemContent: (index: number, item: TimelineItem) => ReactNode;
  }) =>
    createElement(
      'div',
      { 'data-virtuoso-mock': '' },
      data.map((item, offset) => itemContent(firstItemIndex + offset, item))
    ),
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
  ) => {
    const boundaryRef = useRef({ mode: 'off', turnId: null as string | null, captured: false });
    const pureModeKey =
      prep.pureModeKeepTurns === undefined ? 'off' : String(prep.pureModeKeepTurns);
    if (boundaryRef.current.mode !== pureModeKey) {
      boundaryRef.current = { mode: pureModeKey, turnId: null, captured: false };
    }
    const pin =
      prep.pureModeHoldTrimBoundary === true &&
      pureModeKey !== 'off' &&
      boundaryRef.current.captured;
    const frozen = pin ? boundaryRef.current.turnId : null;
    const meta = { pureTrimStartTurnId: null as string | null };
    const result = foldTimeline(
      rows,
      running,
      expandedGroups,
      {
        ...prep,
        pureModeHoldTrimBoundary: pin,
        pureModeTrimStartTurnId: frozen,
      },
      meta
    );
    if (pureModeKey === 'off') {
      boundaryRef.current = { mode: 'off', turnId: null, captured: false };
    } else if (meta.pureTrimStartTurnId === null) {
      boundaryRef.current = { mode: pureModeKey, turnId: null, captured: false };
    } else if (!pin || frozen !== meta.pureTrimStartTurnId) {
      boundaryRef.current = {
        mode: pureModeKey,
        turnId: meta.pureTrimStartTurnId,
        captured: true,
      };
    }
    return result;
  },
}));

const messages = [
  { role: 'user', entryId: 'u1', content: [{ type: 'text', text: 'Q1' }] },
  {
    role: 'assistant',
    content: [
      { type: 'thinking', text: 'T1' },
      { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'echo 1' } },
    ],
    stopReason: 'toolUse',
  },
  {
    role: 'toolResult',
    toolCallId: 'c1',
    toolName: 'bash',
    content: [{ type: 'text', text: 'OUTPUT_1' }],
  },
  { role: 'assistant', content: [{ type: 'text', text: 'Answer 1' }], stopReason: 'stop' },
  { role: 'user', entryId: 'u2', content: [{ type: 'text', text: 'Q2' }] },
  {
    role: 'assistant',
    content: [
      { type: 'thinking', text: 'T2' },
      { type: 'text', text: 'Answer 2' },
    ],
    stopReason: 'stop',
  },
  { role: 'user', entryId: 'u3', content: [{ type: 'text', text: 'Q3' }] },
  {
    role: 'assistant',
    content: [
      { type: 'thinking', text: 'T3' },
      { type: 'text', text: 'Answer 3' },
    ],
    stopReason: 'stop',
  },
] as unknown as ProjectedMessage[];

const items = buildTimeline(messages, false);
let root: Root;
let container: HTMLElement;
const memoryStorage = new Map<string, string>();

beforeEach(() => {
  Object.assign(settings, {
    autoCollapseTurns: false,
    autoCollapseOldTurns: false,
    autoCollapseOldTurnsHours: 24,
    pureModeEnabled: false,
    pureModeKeepTurns: 5,
    expandLiveReasoning: true,
    autoExpandImageViews: true,
    compactReadOnlyTools: false,
    expandLiveEdits: false,
    collapseCompletedActivity: false,
    collapseLiveActivity: false,
    liveActivityFoldDelaySec: 0,
  });
  hydrated = true;
  hydrationListeners.clear();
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

const render = (rows: TimelineItem[] = items) =>
  act(async () =>
    root.render(
      createElement(MessageTimeline, {
        items: rows,
        busy: false,
        running: false,
        emptyTitle: 'Project',
        virtualize: false,
        conversationId: 'c1',
      })
    )
  );

const thinkingCount = () => container.querySelectorAll('[data-enso="thinking"]').length;
const toolRowCount = () => container.querySelectorAll('[data-enso="tool-row"]').length;
const pureButton = () =>
  container.querySelector<HTMLButtonElement>('[data-enso="pure-mode-toggle"]');

describe('会话纯净模式', () => {
  it('全局开关关闭时保持原布局，不裁剪也不显示切换按钮', async () => {
    await render();
    expect(pureButton()).toBeNull();
    expect(thinkingCount()).toBe(3);
    expect(toolRowCount()).toBe(1);
  });

  it('打开后裁剪阈值外的历史轮次，通过会话覆盖可即时切回', async () => {
    settings.pureModeEnabled = true;
    settings.pureModeKeepTurns = 1;
    await render();
    expect(thinkingCount()).toBe(1);
    expect(toolRowCount()).toBe(0);
    expect(container.textContent).toContain('Q1');
    expect(container.textContent).toContain('Answer 1');
    expect(container.textContent).toContain('Q2');
    expect(container.textContent).toContain('Answer 2');
    expect(container.textContent).toContain('Answer 3');
    expect(pureButton()).toBeNull();

    await act(async () => useTurnCollapseStore.getState().setPureMode('c1', false));
    expect(thinkingCount()).toBe(3);
    expect(toolRowCount()).toBe(1);
    expect(pureButton()).toBeNull();

    await act(async () => useTurnCollapseStore.getState().setPureMode('c1', true));
    expect(thinkingCount()).toBe(1);
  });

  it('收起按钮行不再包含纯净模式按钮', async () => {
    settings.pureModeEnabled = true;
    settings.autoCollapseTurns = true;
    await render();
    expect(pureButton()).toBeNull();
    const row = container.querySelector('[data-enso="turn-collapse"]')?.parentElement;
    expect(row?.querySelector('[data-enso="turn-collapse-all"]')).not.toBeNull();
  });

  it('未开启轮次自动折叠时，纯净模式开启也不会让 Escape 收起当前轮', async () => {
    settings.pureModeEnabled = true;
    settings.pureModeKeepTurns = 1;
    const proto = window.HTMLElement.prototype as unknown as {
      getBoundingClientRect?: () => DOMRect;
    };
    const original = proto.getBoundingClientRect;
    proto.getBoundingClientRect = () =>
      ({
        top: 100,
        bottom: 200,
        left: 0,
        right: 200,
        width: 200,
        height: 100,
        x: 0,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect;
    try {
      await render();
      const row = container.querySelector<HTMLElement>('[data-nav-key]');
      expect(row).not.toBeNull();
      await act(async () => {
        const event = new window.Event('keydown', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'key', { value: 'Escape' });
        row?.dispatchEvent(event);
      });
      expect(useTurnCollapseStore.getState().byConversation.c1 ?? {}).toEqual({});
    } finally {
      proto.getBoundingClientRect = original;
    }
  });

  it('settings 未水合时首帧就按镜像值裁剪，不会先展开再收起', async () => {
    hydrated = false;
    settings.pureModeEnabled = false;
    memoryStorage.set('enso-pure-mode', JSON.stringify({ enabled: true, keepTurns: 1 }));
    await render();
    expect(thinkingCount()).toBe(1);
    expect(toolRowCount()).toBe(0);
    expect(pureButton()).toBeNull();
  });

  it('纯净模式旧轮次不渲染 task-wrap-up-nudge DOM 标记与文案，最近保留轮次仍渲染', async () => {
    const msg = (role: string, text: string, timestamp: number) =>
      ({ role, content: [{ type: 'text', text }], timestamp }) as unknown as ProjectedMessage;
    const messages: ProjectedMessage[] = [
      msg('user', 'Q1', 1000),
      msg('assistant', 'A1', 2000),
      msg('user', 'Q2', 3000),
      msg('assistant', 'A2', 4000),
      msg('user', 'Q3', 5000),
      msg('assistant', 'A3', 6000),
    ];
    const entries = [
      { kind: 'task-wrap-up-nudge', count: 2, at: 1500 },
      { kind: 'task-wrap-up-nudge', count: 3, at: 3500 },
      { kind: 'task-wrap-up-nudge', count: 4, at: 5500 },
    ] as AgentSessionCustomEntry[];
    const rows = buildTimeline(messages, false, entries);

    settings.pureModeEnabled = true;
    settings.pureModeKeepTurns = 1;
    await render(rows);
    const nudges = [...container.querySelectorAll('[data-enso="task-wrap-up-nudge"]')];
    expect(nudges).toHaveLength(1);
    expect(nudges[0]?.textContent).toContain('4 background tasks are still undeclared');
    expect(container.textContent).not.toContain('2 background tasks are still undeclared');
    expect(container.textContent).not.toContain('3 background tasks are still undeclared');

    settings.pureModeEnabled = false;
    await render(rows);
    const plainNudges = [...container.querySelectorAll('[data-enso="task-wrap-up-nudge"]')];
    expect(plainNudges).toHaveLength(3);
    for (const count of [2, 3, 4]) {
      expect(container.textContent).toContain(`${count} background tasks are still undeclared`);
    }
  });

  it('提醒轮次聚合行里的 task-wrap-up-nudge 在纯净旧轮次中不渲染，展开和非纯净仍可见', async () => {
    const injection = (id: string) =>
      `<agent-notification>\nReminder ${id} "巡检" is due: you set it yourself with remind_me at 2026-01-01T06:00:00+08:00, due 2026-01-01T06:30:00+08:00. The note:\n巡检\n</agent-notification>`;
    const msg = (role: string, text: string, timestamp: number) =>
      ({ role, content: [{ type: 'text', text }], timestamp }) as unknown as ProjectedMessage;
    const rows = buildTimeline(
      [
        msg('user', injection('r0000000a'), 1000),
        msg('assistant', '巡检完成1', 2000),
        msg('user', injection('r0000000b'), 3000),
        msg('assistant', '巡检完成2', 4000),
        msg('user', 'Q2', 5000),
        msg('assistant', 'A2', 6000),
      ],
      false,
      [{ kind: 'task-wrap-up-nudge', count: 2, at: 3500 }]
    );
    const group = foldTimeline(rows, false, new Set(), { pureModeKeepTurns: 1 }).find(
      (item) => item.kind === 'reminder-turns'
    );
    expect(group?.kind).toBe('reminder-turns');
    if (group?.kind !== 'reminder-turns') return;

    settings.pureModeEnabled = true;
    settings.pureModeKeepTurns = 1;
    await render(rows);
    expect(container.querySelector('[data-enso="task-wrap-up-nudge"]')).toBeNull();
    expect(container.textContent).not.toContain('2 background tasks are still undeclared');

    await act(async () => {
      const toggle = container.querySelector<HTMLButtonElement>(
        `[data-nav-key="${group.key}"] button`
      );
      toggle?.click();
    });
    expect(
      container
        .querySelector(`[data-nav-key="${group.key}"] [data-enso="reminder-turns"]`)
        ?.getAttribute('data-open')
    ).toBe('true');
    expect(container.querySelector('[data-enso="reminder-turn"]')).not.toBeNull();
    expect(container.querySelector('[data-enso="task-wrap-up-nudge"]')).toBeNull();

    settings.pureModeEnabled = false;
    await render(rows);
    const plain = container.querySelector('[data-enso="task-wrap-up-nudge"]');
    expect(plain?.textContent).toContain('2 background tasks are still undeclared');
  });
});
