import type { ProjectedMessage } from '@shared/types/agent';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTimeline, type TimelineItem } from '@/stores/sessions/timeline';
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
vi.mock('react-virtuoso', () => ({ Virtuoso: () => null }));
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
  useFoldedTimeline: (rows: TimelineItem[]) => rows,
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

const render = () =>
  act(async () =>
    root.render(
      createElement(MessageTimeline, {
        items,
        busy: false,
        running: false,
        emptyTitle: 'Project',
        virtualize: false,
        conversationId: 'c1',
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
});
