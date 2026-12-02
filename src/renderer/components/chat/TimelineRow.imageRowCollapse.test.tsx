import type { ProjectedMessage } from '@shared/types/agent';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useChatToolCollapse } from '@/stores/chatToolCollapse';
import { buildTimeline, type TimelineItem } from '@/stores/sessions/timeline';
import { TimelineRow } from './TimelineRow';

// persist 在模块加载时就要拿到 storage，所以放在 hoisted 里先备好
vi.hoisted(() => {
  const cells = new Map<string, string>();
  const storage = {
    getItem: (key: string) => cells.get(key) ?? null,
    setItem: (key: string, value: string) => void cells.set(key, value),
    removeItem: (key: string) => void cells.delete(key),
    clear: () => cells.clear(),
    key: (index: number) => [...cells.keys()][index] ?? null,
    get length() {
      return cells.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
});

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) =>
    select({ compactReadOnlyTools: false, expandLiveEdits: false }),
}));
vi.mock('@/stores/sessions', () => ({ useSessionsStore: () => null }));
vi.mock('./Markdown', () => ({ Markdown: () => null }));
vi.mock('./EditDiff', () => ({ EditDiff: () => null }));
vi.mock('./ReadFileView', () => ({ ReadFileView: () => null }));

const SHOT = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' };

/** MCP 截图工具的一轮：withResult 为假时结果还没回来（图后到的直播态） */
function shotRow(withResult = true): Extract<TimelineItem, { kind: 'tool' }> {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '截个图看看' }] },
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 's', name: 'mcp__srv__take_screenshot', arguments: {} }],
    },
    ...(withResult
      ? [
          {
            role: 'toolResult',
            toolCallId: 's',
            toolName: 'mcp__srv__take_screenshot',
            content: [SHOT, { type: 'text', text: 'Took a screenshot.' }],
          },
        ]
      : []),
    { role: 'assistant', content: [{ type: 'text', text: '登录按钮被横幅挡住了。' }] },
  ] as unknown as ProjectedMessage[];
  const row = buildTimeline(messages, false, [], '/tmp').find((item) => item.kind === 'tool');
  if (row?.kind !== 'tool') throw new Error('没有工具行');
  return row;
}

let root: Root | null = null;
let container: HTMLElement;

beforeEach(() => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // 展开后的输出区用它们起/停贴底跟随
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  // 输出区跟随内容高度
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  // 展开的工具行用它判断是否还在视口里
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  useChatToolCollapse.setState({ collapsed: {} });
  container = window.document.getElementById('root') as unknown as HTMLElement;
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
});

const details = () => container.querySelector('[data-slot="tool-details"]');
const rowHeader = () =>
  container.querySelector('[data-enso="tool-row"] button') as HTMLElement | null;

async function mount(item: TimelineItem, conversationId = 'c1') {
  root = createRoot(container);
  await act(async () => {
    root?.render(createElement(TimelineRow, { item, conversationId }));
  });
}

async function remount(item: TimelineItem, conversationId = 'c1') {
  await act(async () => root?.unmount());
  root = null;
  await mount(item, conversationId);
}

const click = () =>
  act(async () => {
    rowHeader()?.click();
  });

describe('带图工具行的收起态', () => {
  it('收起后重挂（窗口失焦/聚焦重建时间线走的就是这条）仍然收起', async () => {
    const row = shotRow();
    await mount(row);
    expect(details()).not.toBeNull();

    await click();
    expect(details()).toBeNull();

    await remount(row);
    expect(details()).toBeNull();
  });

  it('重新点开就清掉记录，重挂后仍然是展开的', async () => {
    const row = shotRow();
    await mount(row);
    await click();
    expect(details()).toBeNull();

    await click();
    expect(details()).not.toBeNull();

    await remount(row);
    expect(details()).not.toBeNull();
  });

  it('收起选择按会话记：别的会话里这一行照样默认展开', async () => {
    const row = shotRow();
    await mount(row);
    await click();
    expect(details()).toBeNull();

    await remount(row, 'c2');
    expect(details()).not.toBeNull();
  });

  it('图后到的那一次照旧展开', async () => {
    const pending = shotRow(false);
    const arrived = shotRow();
    expect(pending.key).toBe(arrived.key);
    await mount(pending);
    expect(details()).toBeNull();

    await act(async () => {
      root?.render(createElement(TimelineRow, { item: arrived, conversationId: 'c1' }));
    });
    expect(details()).not.toBeNull();
  });
});
