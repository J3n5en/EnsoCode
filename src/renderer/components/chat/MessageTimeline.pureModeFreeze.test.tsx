import type { ProjectedMessage } from '@shared/types/agent';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Z_INDEX } from '@/lib/z-index';
import {
  buildTimeline,
  foldTimeline,
  type TimelineItem,
  type TimelinePrep,
} from '@/stores/sessions/timeline';
import { useTurnCollapseStore } from '@/stores/turnCollapse';
import { MessageTimeline } from './MessageTimeline';
import { clearTimelineScrollMemory } from './timelineScrollMemory';

const settings = {
  autoCollapseTurns: false,
  autoCollapseOldTurns: false,
  autoCollapseOldTurnsHours: 24,
  pureModeEnabled: true,
  pureModeKeepTurns: 5,
  expandLiveReasoning: true,
  autoExpandImageViews: true,
  compactReadOnlyTools: false,
  expandLiveEdits: false,
  collapseCompletedActivity: false,
  collapseLiveActivity: false,
  liveActivityFoldDelaySec: 0,
};

const virtuoso = vi.hoisted(() => ({
  totalListHeightChanged: null as ((height: number) => void) | null,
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
    totalListHeightChanged?: (height: number) => void;
  }) => {
    virtuoso.totalListHeightChanged = props.totalListHeightChanged ?? null;
    return createElement(
      'div',
      {
        'data-virtuoso-scroller': '',
        ref: (el: HTMLElement | null) => props.scrollerRef?.(el),
      },
      props.data.map((item, offset) =>
        props.itemContent((props.firstItemIndex ?? 0) + offset, item)
      ),
      createElement('iframe', { src: 'https://example.invalid/viz', 'data-test-iframe': '' })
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
    pureModeEnabled: true,
    pureModeKeepTurns: 5,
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
    pureModeByConversation: { c1: false },
    recent: [],
  });
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  Object.assign(window, {
    matchMedia: () => ({ matches: false }),
    getComputedStyle: (node: Element) => ({
      overflowY: node.classList.contains('overflow-y-auto') ? 'auto' : 'visible',
      backgroundColor: 'rgb(255, 255, 255)',
    }),
  });
  const rect = (top: number, height: number, width: number) =>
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
  Object.defineProperty(window.HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: HTMLElement) {
      if (this.hasAttribute('data-virtuoso-scroller')) return rect(0, 600, 400);
      if (this.hasAttribute('data-nav-key')) {
        const rows = [...(this.ownerDocument?.querySelectorAll('[data-nav-key]') ?? [])];
        return rect(rows.indexOf(this) * 50, 50, 400);
      }
      return rect(0, 0, 0);
    },
  });
  Object.defineProperty(window.HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute('data-virtuoso-scroller') ? 3000 : 0;
    },
  });
  Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute('data-virtuoso-scroller') ? 600 : 0;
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

const render = (list: TimelineItem[] = items) =>
  act(async () =>
    root.render(
      createElement(MessageTimeline, {
        items: list,
        busy: false,
        running: false,
        emptyTitle: 'Project',
        virtualize: true,
        conversationId: 'c1',
      })
    )
  );

const overlay = () => window.document.querySelector<HTMLElement>('[data-enso="pure-mode-freeze"]');
const overlays = () => window.document.querySelectorAll('[data-enso="pure-mode-freeze"]');
const scroller = () => container.querySelector<HTMLElement>('[data-virtuoso-scroller]');

const enablePureMode = async () => {
  await act(async () => useTurnCollapseStore.getState().setPureMode('c1', true));
};

describe('虚拟化纯净模式冻结遮罩', () => {
  it('切换挂出遮罩：覆盖滚动区、aria-hidden/inert、静态克隆不重载 iframe、层级低于模态框', async () => {
    await render();
    await enablePureMode();
    const el = overlay();
    expect(el).not.toBeNull();
    expect(el?.getAttribute('aria-hidden')).toBe('true');
    expect(el?.style.position).toBe('fixed');
    expect(el?.style.pointerEvents).toBe('none');
    expect(Number(el?.style.zIndex)).toBeLessThan(Z_INDEX.MODAL_BACKDROP);
    const clone = el?.firstElementChild as HTMLElement | null;
    expect(clone?.getAttribute('aria-hidden')).toBe('true');
    expect(clone?.hasAttribute('inert')).toBe(true);
    expect(clone?.querySelectorAll('iframe').length).toBeGreaterThan(0);
    expect(
      [...(clone?.querySelectorAll('iframe') ?? [])].every((f) => !f.hasAttribute('src'))
    ).toBe(true);
  });

  it('卸载、wheel、touchstart、键盘滚动都会撤掉遮罩', async () => {
    await render();
    await enablePureMode();
    expect(overlay()).not.toBeNull();
    scroller()?.dispatchEvent(new window.Event('wheel'));
    expect(overlay()).toBeNull();

    await act(async () => useTurnCollapseStore.getState().setPureMode('c1', false));
    await enablePureMode();
    expect(overlay()).not.toBeNull();
    scroller()?.dispatchEvent(new window.Event('touchstart'));
    expect(overlay()).toBeNull();

    await act(async () => useTurnCollapseStore.getState().setPureMode('c1', false));
    await enablePureMode();
    expect(overlay()).not.toBeNull();
    await act(async () => root.unmount());
    expect(overlay()).toBeNull();
  });

  it('PageUp 等键盘滚动会立即撤掉遮罩', async () => {
    await render();
    await enablePureMode();
    expect(overlay()).not.toBeNull();
    const event = new window.Event('keydown', { bubbles: true });
    Object.defineProperty(event, 'key', { value: 'PageUp' });
    window.document.dispatchEvent(event);
    expect(overlay()).toBeNull();
  });

  it('连续快速切换只保留一个遮罩', async () => {
    await render();
    await enablePureMode();
    expect(overlays().length).toBe(1);
    await act(async () => useTurnCollapseStore.getState().setPureMode('c1', false));
    expect(overlays().length).toBe(1);
    await enablePureMode();
    expect(overlays().length).toBe(1);
  });

  it('锚点稳定后（totalListHeightChanged kick）撤掉遮罩', async () => {
    await render();
    await enablePureMode();
    expect(overlay()).not.toBeNull();
    await act(async () => virtuoso.totalListHeightChanged?.(3000));
    expect(overlay()).toBeNull();
  });

  it('新切换捕获不到旧视口时也立即撤掉旧遮罩', async () => {
    await render();
    await enablePureMode();
    expect(overlay()).not.toBeNull();
    await render([]);
    expect(overlay()).not.toBeNull();
    await act(async () => useTurnCollapseStore.getState().setPureMode('c1', false));
    expect(overlay()).toBeNull();
  });
});
