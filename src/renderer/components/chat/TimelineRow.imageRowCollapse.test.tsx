import type { PriorGenerationEntry, ProjectedMessage } from '@shared/types/agent';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTimeline, type TimelineItem } from '@/stores/sessions/timeline';
import { useTurnCollapseStore } from '@/stores/turnCollapse';
import { TimelineRow } from './TimelineRow';

// persist 在模块加载时就要拿到 storage，所以放在 hoisted 里先备好
const storageControl = vi.hoisted(() => {
  const control = { failWrites: false };
  const cells = new Map<string, string>();
  const storage = {
    getItem: (key: string) => cells.get(key) ?? null,
    setItem: (key: string, value: string) => {
      // 模拟 localStorage 配额写满：浏览器在这里抛 QuotaExceededError
      if (control.failWrites) throw new Error('QuotaExceededError');
      cells.set(key, value);
    },
    removeItem: (key: string) => void cells.delete(key),
    clear: () => cells.clear(),
    key: (index: number) => [...cells.keys()][index] ?? null,
    get length() {
      return cells.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  return control;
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
  useTurnCollapseStore.setState({ byConversation: {}, toolRowsByConversation: {} });
  container = window.document.getElementById('root') as unknown as HTMLElement;
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  storageControl.failWrites = false;
  vi.unstubAllGlobals();
});

const details = () => container.querySelector('[data-slot="tool-details"]');
const rowHeader = () =>
  container.querySelector('[data-enso="tool-row"] button') as HTMLElement | null;

async function mount(item: TimelineItem, conversationId = 'c1', secretarySession = false) {
  root = createRoot(container);
  await act(async () => {
    root?.render(createElement(TimelineRow, { item, conversationId, secretarySession }));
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

/**
 * 老代（上下文轮换前）的行 key 是 prior-<段号>-<下标>，上滑翻页前置更早一页时整段重新编号。
 * 收起选择要跟着这次工具调用走，不能跟着位置性的行 key 走。
 */
describe('带图工具行的收起态跨上滑翻页稳定', () => {
  const page = (prefix: string, at: number, generationIndex: number): PriorGenerationEntry[] =>
    [
      {
        role: 'user',
        entryId: `${prefix}-u`,
        content: [{ type: 'text', text: '截图' }],
        timestamp: at,
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: `${prefix}-shot`,
            name: 'mcp__srv__take_screenshot',
            arguments: {},
          },
        ],
        timestamp: at + 1,
      },
      {
        role: 'toolResult',
        toolCallId: `${prefix}-shot`,
        toolName: 'mcp__srv__take_screenshot',
        content: [SHOT, { type: 'text', text: `${prefix} shot` }],
        timestamp: at + 2,
      },
      { kind: 'generation', at: at + 3, generationIndex },
    ] as unknown as PriorGenerationEntry[];
  const current = [
    { role: 'user', entryId: 'cur-u', content: [{ type: 'text', text: '本轮' }], timestamp: 9000 },
  ] as unknown as ProjectedMessage[];
  const shotOf = (pages: PriorGenerationEntry[], prefix: string) => {
    const row = buildTimeline(current, false, [], '/tmp', { priorGenerations: pages }).find(
      (item) => item.kind === 'tool' && item.output?.includes(`${prefix} shot`)
    );
    if (row?.kind !== 'tool') throw new Error(`没有 ${prefix} 的工具行`);
    return row;
  };
  const gen2 = page('g2', 1000, 2);
  const gen3 = page('g3', 2000, 3);

  it('收起的老代截图行在前置更早一页后仍然收起，占了它旧 key 的新行照常展开', async () => {
    const before = shotOf(gen3, 'g3');
    await mount(before);
    await click();
    expect(details()).toBeNull();

    const after = shotOf([...gen2, ...gen3], 'g3');
    await remount(after);
    expect(details()).toBeNull();

    // 前置后 g2 那一行拿到了 g3 原来的位置性 key，但用户从没收起过它
    const newcomer = shotOf([...gen2, ...gen3], 'g2');
    await remount(newcomer);
    expect(details()).not.toBeNull();
  });
});

describe('localStorage 写不进时', () => {
  it.each([
    [false, '[data-enso="tool-row"] button'],
    [true, '[data-enso="tool-card-expand"]'],
  ])('secretarySession=%s：点行头照样收起，不把写盘错误抛给点击', async (secretary, header) => {
    // React 把事件回调里的异常转成 window 上的 error 事件；linkedom 没有 ErrorEvent，补一个才收得到
    const win = window as unknown as Record<string, unknown>;
    win.ErrorEvent = class extends (win.Event as typeof Event) {
      error: unknown;
      constructor(type: string, init: { error?: unknown; cancelable?: boolean } = {}) {
        super(type, init);
        this.error = init.error;
      }
    };
    const errors: unknown[] = [];
    const onError = (event: Event & { error?: unknown }) => {
      errors.push(event.error);
      event.preventDefault();
    };
    window.addEventListener('error', onError as never);
    const row = shotRow();
    await mount(row, 'c1', secretary);
    expect(container.querySelector('img')).not.toBeNull();

    storageControl.failWrites = true;
    await act(async () => (container.querySelector(header) as HTMLElement).click());
    expect(container.querySelector('img')).toBeNull();
    expect(errors).toEqual([]);
    window.removeEventListener('error', onError as never);
  });
});
