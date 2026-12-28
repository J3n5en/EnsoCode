import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { TimelineRow } from './TimelineRow';
import { HoldTimelinePositionContext } from './timelineFollow';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key, locale: 'en' }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) =>
    select({
      projects: [],
      compactReadOnlyTools: false,
      expandLiveReasoning: true,
      expandLiveEdits: false,
      autoExpandImageViews: true,
    }),
}));
vi.mock('@/stores/sessions', () => ({ useSessionsStore: () => null }));
vi.mock('./Markdown', () => ({ Markdown: () => null }));

const user = (over: Partial<Extract<TimelineItem, { kind: 'user' }>> = {}): TimelineItem =>
  ({
    kind: 'user',
    key: '4',
    text: 'probe question',
    images: [],
    timestamp: 1_700_000_000_000,
    ...over,
  }) as TimelineItem;

const tool = (): TimelineItem =>
  ({
    kind: 'tool',
    key: 'tool-1',
    toolCallId: 'c1',
    name: 'mcp__demo__tool',
    summary: 'demo',
    output: 'ok',
    state: 'ok',
    edits: null,
    writeContent: null,
    fileChanges: null,
    todos: null,
    durationMs: 12,
    agentMeta: null,
  }) as TimelineItem;

let root: Root | undefined;
let container: HTMLElement;

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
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
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

describe('行内展开/收起先暂停贴底并保持被点元素位置', () => {
  it('工具行展开与收起都会先停止时间线贴底', async () => {
    const hold = vi.fn();
    await act(async () =>
      root?.render(
        createElement(
          HoldTimelinePositionContext.Provider,
          { value: hold },
          createElement(TimelineRow, { item: tool(), onToggleGroup: () => {} })
        )
      )
    );
    const head = () =>
      container.querySelector('[data-enso="tool-row"] button') as HTMLButtonElement | null;
    await act(async () => head()?.click());
    expect(hold).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-slot="tool-details"]')).not.toBeNull();
    await act(async () => head()?.click());
    expect(hold).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-slot="tool-details"]')).toBeNull();
  });

  it('展开已收起的轮次也会先停止时间线贴底', async () => {
    const hold = vi.fn();
    const onToggleTurn = vi.fn();
    await act(async () =>
      root?.render(
        createElement(
          HoldTimelinePositionContext.Provider,
          { value: hold },
          createElement(TimelineRow, {
            item: user({ collapsed: true, canCollapse: true }),
            onToggleTurn,
          })
        )
      )
    );
    const expand = [...container.querySelectorAll('[data-enso="message-user"] button')].find(
      (button) => button.textContent?.includes('Expand')
    ) as HTMLButtonElement | undefined;
    expect(expand).toBeDefined();
    await act(async () => expand?.click());
    expect(hold).toHaveBeenCalledTimes(1);
    expect(onToggleTurn).toHaveBeenCalledWith('4', false);
  });
});
