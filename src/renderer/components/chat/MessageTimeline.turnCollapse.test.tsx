import { parseHTML } from 'linkedom';
import { act, type ComponentProps, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireOverlayGuard, resetOverlayGuard, setOverlayGuardSink } from '@/lib/overlayGuard';
import type { TimelineItem } from '@/stores/sessions/timeline';
import {
  type TurnCollapseOverride,
  useTurnCollapseStore,
  writeAutoCollapseFirstPaint,
  writeAutoCollapseOldTurnsFirstPaint,
} from '@/stores/turnCollapse';
import { MessageTimeline } from './MessageTimeline';

const settings = {
  autoCollapseTurns: true,
  autoCollapseOldTurns: false,
  autoCollapseOldTurnsHours: 24,
};
const hydration = { hydrated: true };
/** 每次折叠计算的入参：断言首个渲染帧就用对了默认值和折叠态 */
const foldCalls: {
  autoCollapse: boolean;
  oldTurnCutoff?: number;
  pendingPlanKey?: string | null;
  overrides: ReadonlyMap<string, TurnCollapseOverride>;
}[] = [];
const memoryStorage = new Map<string, string>();

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: Object.assign((select: (state: object) => unknown) => select(settings), {
    persist: {
      hasHydrated: () => hydration.hydrated,
      onFinishHydration: () => () => {},
    },
  }),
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
// 只模拟整轮折叠：被收起轮次的回复行隐藏，用户行带 collapsed
vi.mock('./useFoldedTimeline', () => ({
  useFoldedTimeline: (
    rows: TimelineItem[],
    running: boolean,
    _groups: unknown,
    options: {
      autoCollapseCompletedTurns?: boolean;
      oldTurnCutoff?: number;
      pendingPlanKey?: string | null;
      turnOverrides: ReadonlyMap<string, TurnCollapseOverride>;
    }
  ) => {
    foldCalls.push({
      autoCollapse: options.autoCollapseCompletedTurns === true,
      oldTurnCutoff: options.oldTurnCutoff,
      pendingPlanKey: options.pendingPlanKey,
      overrides: options.turnOverrides,
    });
    const out: TimelineItem[] = [];
    let hidden = false;
    const lastUserIndex = rows.findLastIndex((row) => row.kind === 'user' && !row.deliveryState);
    for (const [index, row] of rows.entries()) {
      if (row.kind === 'user') {
        const isLast = index === lastUserIndex;
        const override = options.turnOverrides.get(row.turnId ?? row.key);
        const defaultCollapsed =
          options.oldTurnCutoff !== undefined &&
          row.canCollapse === true &&
          row.timestamp !== undefined &&
          row.timestamp < options.oldTurnCutoff &&
          !(running && isLast);
        hidden =
          !row.deliveryState && !(running && isLast) && (override?.collapsed ?? defaultCollapsed);
        out.push(hidden ? { ...row, collapsed: true } : row);
      } else if (!hidden) out.push(row);
    }
    return out;
  },
}));
vi.mock('./TimelineRow', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./TimelineRow')>()),
  ReplyHeader: () => null,
  TimelineRow: ({ item }: { item: TimelineItem }) =>
    item.kind === 'text' ? createElement('textarea') : createElement('p', null, item.key),
}));

const items = [
  { kind: 'user', key: '0', turnId: 'q1', text: 'q1', images: [], canCollapse: true },
  { kind: 'text', key: '1-0', text: 'a1', streaming: false },
  { kind: 'user', key: '2', turnId: 'q2', text: 'q2', images: [], canCollapse: false },
  { kind: 'text', key: '3-0', text: 'a2', streaming: false },
] as unknown as TimelineItem[];

const oldItems = [
  {
    kind: 'user',
    key: '0',
    turnId: 'q1',
    text: 'q1',
    images: [],
    canCollapse: true,
    timestamp: Date.now() - 48 * 60 * 60 * 1000,
  },
  { kind: 'text', key: '1-0', text: 'a1', streaming: false },
  {
    kind: 'user',
    key: '2',
    turnId: 'q2',
    text: 'q2',
    images: [],
    canCollapse: true,
    timestamp: Date.now() - 30 * 60 * 60 * 1000,
  },
  { kind: 'text', key: '3-0', text: 'a2', streaming: false },
] as unknown as TimelineItem[];

/** 视口 0..600：第一轮用户行已滚出上方，回复跨进视口；第二轮完整可见 */
const RECTS: Record<string, [number, number]> = {
  '0': [-900, -800],
  '1-0': [-800, 300],
  '2': [300, 400],
  '3-0': [400, 500],
};

let root: Root;
let container: HTMLElement;
let scroller: HTMLElement;

beforeEach(() => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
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
  settings.autoCollapseTurns = true;
  settings.autoCollapseOldTurns = false;
  settings.autoCollapseOldTurnsHours = 24;
  hydration.hydrated = true;
  foldCalls.length = 0;
  memoryStorage.clear();
  useTurnCollapseStore.setState({ byConversation: {} });
  // 首帧快照读 localStorage：node 环境下装一份内存实现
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
  // linkedom 的 window 首次 addEventListener 前不在事件路径里；真机 App 常驻窗口级 keydown 监听
  window.addEventListener('keydown', () => {});
  container = window.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function mount(props: Partial<ComponentProps<typeof MessageTimeline>> = {}) {
  await act(async () =>
    root.render(
      createElement(MessageTimeline, {
        items,
        busy: false,
        running: false,
        emptyTitle: 'Project',
        virtualize: false,
        ...props,
      })
    )
  );
  const el = container.querySelector('.overflow-y-auto');
  if (!el) throw new Error('Missing scroller');
  scroller = el as HTMLElement;
  let top = 1500;
  Object.defineProperty(scroller, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = value;
    },
  });
  Object.defineProperty(scroller, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ top: 0, bottom: 600, left: 0, right: 390, width: 390, height: 600 }),
  });
  for (const row of container.querySelectorAll('[data-nav-key]')) {
    const [rowTop, rowBottom] = RECTS[row.getAttribute('data-nav-key') ?? ''] ?? [0, 100];
    Object.defineProperty(row, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: rowTop, bottom: rowBottom, left: 0, right: 390 }),
    });
  }
}

const footers = () => [...container.querySelectorAll('[data-enso="turn-collapse"]')];
const collapsed = () => !container.querySelector('[data-nav-key="1-0"]');

async function pressEscape(target: Element): Promise<boolean> {
  const event = new window.Event('keydown', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'key', { value: 'Escape' });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event.defaultPrevented;
}

describe('MessageTimeline 轮次末尾收起', () => {
  it('只在已展开且可折叠的轮次末尾出现；点击后收起并把视口拉回该轮顶部', async () => {
    await mount();
    expect(footers()).toHaveLength(1);
    expect(container.querySelector('[data-nav-key="1-0"] [data-enso="turn-collapse"]')).not.toBe(
      null
    );
    await act(async () => (footers()[0] as HTMLButtonElement).click());
    expect(collapsed()).toBe(true);
    expect(footers()).toHaveLength(0);
    // 用户行顶在视口上方 900px：-900 - 0 - 16 = -916
    expect(scroller.scrollTop).toBe(584);
  });

  it('关闭自动折叠时没有底部收起，Esc 也不拦截', async () => {
    settings.autoCollapseTurns = false;
    await mount();
    expect(footers()).toHaveLength(0);
    expect(await pressEscape(scroller)).toBe(false);
    expect(collapsed()).toBe(false);
  });
});

const rowVisible = (key: string) => container.querySelector(`[data-nav-key="${key}"]`) !== null;

describe('MessageTimeline 旧轮次超过时限默认折叠', () => {
  it('开关关闭时完全保持现状，不传 oldTurnCutoff 也不折叠', async () => {
    settings.autoCollapseTurns = false;
    settings.autoCollapseOldTurns = false;

    await mount({ items: oldItems, conversationId: 'c1' });

    expect(foldCalls[0]?.oldTurnCutoff).toBeUndefined();
    expect(rowVisible('1-0')).toBe(true);
    expect(rowVisible('3-0')).toBe(true);
  });

  it('开启后旧会话里超过时限的轮次全部默认折叠', async () => {
    settings.autoCollapseTurns = false;
    settings.autoCollapseOldTurns = true;

    await mount({ items: oldItems, conversationId: 'c1' });

    expect(foldCalls[0]?.oldTurnCutoff).toEqual(expect.any(Number));
    expect(rowVisible('1-0')).toBe(false);
    expect(rowVisible('3-0')).toBe(false);
  });

  it('只开旧轮次折叠时，手动展开一轮后仍有单轮「收起」并可用', async () => {
    settings.autoCollapseTurns = false;
    settings.autoCollapseOldTurns = true;

    await mount({ items: oldItems, conversationId: 'c1' });
    expect(rowVisible('1-0')).toBe(false);

    await act(async () => {
      useTurnCollapseStore.getState().setTurnCollapsed('c1', 'q1', false);
    });
    expect(rowVisible('1-0')).toBe(true);
    expect(footers()).toHaveLength(1);

    await act(async () => (footers()[0] as HTMLButtonElement).click());
    expect(rowVisible('1-0')).toBe(false);
  });

  it('手动展开后重挂会话仍保持展开，不会弹回折叠', async () => {
    settings.autoCollapseTurns = false;
    settings.autoCollapseOldTurns = true;
    useTurnCollapseStore.getState().setTurnCollapsed('c1', 'q1', false);

    await mount({ items: oldItems, conversationId: 'c1' });

    expect(foldCalls[0]?.overrides.get('q1')?.collapsed).toBe(false);
    expect(rowVisible('1-0')).toBe(true);
    expect(rowVisible('3-0')).toBe(false);
  });

  it('切会话时折叠态互不影响', async () => {
    settings.autoCollapseTurns = false;
    settings.autoCollapseOldTurns = true;
    useTurnCollapseStore.getState().setTurnCollapsed('c1', 'q1', false);

    await mount({ items: oldItems, conversationId: 'c1' });
    expect(rowVisible('1-0')).toBe(true);

    await act(async () => root.unmount());
    foldCalls.length = 0;
    root = createRoot(container);
    await mount({ items: oldItems, conversationId: 'c2' });
    expect(foldCalls[0]?.overrides.size).toBe(0);
    expect(rowVisible('1-0')).toBe(false);

    await act(async () => root.unmount());
    foldCalls.length = 0;
    root = createRoot(container);
    await mount({ items: oldItems, conversationId: 'c1' });
    expect(foldCalls[0]?.overrides.get('q1')?.collapsed).toBe(false);
    expect(rowVisible('1-0')).toBe(true);
  });

  it('新消息到来时不重算快照，旧轮次保持折叠且最新轮保持展开', async () => {
    settings.autoCollapseTurns = false;
    settings.autoCollapseOldTurns = true;
    await mount({ items: oldItems, conversationId: 'c1' });
    const cutoffAtMount = foldCalls.at(-1)?.oldTurnCutoff;
    expect(rowVisible('1-0')).toBe(false);
    expect(rowVisible('3-0')).toBe(false);

    const withNewTurn = [
      ...oldItems,
      {
        kind: 'user',
        key: '4',
        turnId: 'q3',
        text: 'q3',
        images: [],
        canCollapse: true,
        timestamp: Date.now(),
      },
      { kind: 'text', key: '5-0', text: 'a3', streaming: false },
    ] as unknown as TimelineItem[];
    await mount({ items: withNewTurn, conversationId: 'c1' });

    expect(foldCalls.at(-1)?.oldTurnCutoff).toBe(cutoffAtMount);
    expect(rowVisible('1-0')).toBe(false);
    expect(rowVisible('3-0')).toBe(false);
    expect(rowVisible('5-0')).toBe(true);
  });

  it('设置未水合时按 localStorage 首帧镜像的开关和时限折叠，水合后用实时值', async () => {
    settings.autoCollapseTurns = false;
    settings.autoCollapseOldTurns = false;
    settings.autoCollapseOldTurnsHours = 24;
    hydration.hydrated = false;
    writeAutoCollapseOldTurnsFirstPaint(true, 6);

    const before = Date.now();
    await mount({ items: oldItems, conversationId: 'c1' });
    const after = Date.now();
    const cutoff = foldCalls[0]?.oldTurnCutoff;
    expect(cutoff).toBeGreaterThanOrEqual(before - 6 * 60 * 60 * 1000 - 5);
    expect(cutoff).toBeLessThanOrEqual(after - 6 * 60 * 60 * 1000 + 5);
    expect(rowVisible('1-0')).toBe(false);

    hydration.hydrated = true;
    foldCalls.length = 0;
    await mount({ items: oldItems, conversationId: 'c1' });
    expect(foldCalls[0]?.oldTurnCutoff).toBeUndefined();
    expect(rowVisible('1-0')).toBe(true);
  });
});

describe('MessageTimeline 只开旧轮次折叠时的 Esc', () => {
  it('任一折叠开关打开即可收起当前轮', async () => {
    settings.autoCollapseTurns = false;
    settings.autoCollapseOldTurns = true;
    await mount();

    expect(footers()).toHaveLength(1);
    expect(await pressEscape(scroller)).toBe(true);
    expect(collapsed()).toBe(true);
  });
});

describe('MessageTimeline Esc 收起当前轮', () => {
  it('收起视口内第一个可折叠的展开轮次；没有可收的轮次时不 preventDefault', async () => {
    await mount();
    expect(await pressEscape(scroller)).toBe(true);
    expect(collapsed()).toBe(true);
    expect(scroller.scrollTop).toBe(584);
    // 剩下的第二轮不可折叠
    expect(await pressEscape(scroller)).toBe(false);
  });

  it('焦点在输入框里时交给输入框处理', async () => {
    await mount();
    const textarea = container.querySelector('textarea');
    if (!textarea) throw new Error('Missing textarea');
    // linkedom 下 React 走旧版 input 事件 polyfill：需先 focusin 且元素带 attachEvent
    Object.assign(textarea, { attachEvent() {}, detachEvent() {} });
    await act(async () => {
      textarea.dispatchEvent(new window.Event('focusin', { bubbles: true }));
    });
    expect(await pressEscape(textarea)).toBe(false);
    expect(collapsed()).toBe(false);
  });

  it('有打开的对话框时不响应', async () => {
    await mount();
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    expect(await pressEscape(scroller)).toBe(false);
    expect(collapsed()).toBe(false);
  });

  // 真实场景：点开消息里的图片预览或 Mermaid 全屏，按 Esc 只该关预览，不该顺带收起整轮
  it('图片预览、Mermaid 全屏等模态浮层打开时不响应', async () => {
    await mount();
    setOverlayGuardSink(() => {});
    acquireOverlayGuard();
    try {
      expect(await pressEscape(scroller)).toBe(false);
      expect(collapsed()).toBe(false);
    } finally {
      resetOverlayGuard();
    }
  });

  // 真实场景：会话内搜索开着、焦点在消息区，按 Esc 只该关搜索条（窗口级监听）
  it('窗口级 Esc 处理（会话内搜索、侧栏全屏）已认领时不收起', async () => {
    await mount();
    const claim = (event: Event) => event.preventDefault();
    window.addEventListener('keydown', claim);
    try {
      expect(await pressEscape(scroller)).toBe(true);
      expect(collapsed()).toBe(false);
    } finally {
      window.removeEventListener('keydown', claim);
    }
  });
});

describe('MessageTimeline 轮次折叠态跨重挂/翻页保持', () => {
  it('重新打开会话：首个渲染帧就按上次的收起态，不再先展开再收起', async () => {
    // 上次在这个会话里把第一轮收起了
    useTurnCollapseStore.getState().setTurnCollapsed('c1', 'q1', true);

    await mount({ conversationId: 'c1' });

    expect(foldCalls[0]?.overrides.get('q1')?.collapsed).toBe(true);
    expect(collapsed()).toBe(true);
  });

  it('收起一轮后关掉再打开会话，重挂的第一次折叠计算就带着收起态', async () => {
    await mount({ conversationId: 'c1' });
    await act(async () => (footers()[0] as HTMLButtonElement).click());
    expect(collapsed()).toBe(true);

    // 关掉会话：整棵时间线卸载
    await act(async () => root.unmount());
    foldCalls.length = 0;
    root = createRoot(container);
    await mount({ conversationId: 'c1' });

    expect(foldCalls[0]?.overrides.get('q1')?.collapsed).toBe(true);
    expect(collapsed()).toBe(true);
  });

  it('虚拟列表把行移出窗口再移回来（行重挂）后，展开态不变', async () => {
    useTurnCollapseStore.getState().setTurnCollapsed('c1', 'q1', false);

    await mount({ conversationId: 'c1' });
    // 只剩后半段行在窗口里：第一轮的行被回收
    await act(async () =>
      root.render(
        createElement(MessageTimeline, {
          items: items.slice(2),
          busy: false,
          running: false,
          emptyTitle: 'Project',
          virtualize: false,
          conversationId: 'c1',
        })
      )
    );
    // 滚回来：第一轮的行重挂
    await mount({ conversationId: 'c1' });

    expect(foldCalls.at(-1)?.overrides.get('q1')?.collapsed).toBe(false);
    expect(collapsed()).toBe(false);
  });

  it('设置还没水合时按上次保存的折叠默认值渲染首帧，水合后用实时值', async () => {
    // 水合前内存里是默认值 false；上次运行已经把「自动折叠」打开过
    settings.autoCollapseTurns = false;
    hydration.hydrated = false;
    writeAutoCollapseFirstPaint(true);

    await mount({ conversationId: 'c1' });
    expect(foldCalls[0]?.autoCollapse).toBe(true);

    // 设置回包后以实时值为准
    foldCalls.length = 0;
    hydration.hydrated = true;
    await mount({ conversationId: 'c1' });
    expect(foldCalls[0]?.autoCollapse).toBe(false);
  });

  it('运行中设置重新水合（别处改了设置）时仍按实时值，不退回挂载时的快照', async () => {
    writeAutoCollapseFirstPaint(true);
    await mount({ conversationId: 'c1' });
    expect(foldCalls.at(-1)?.autoCollapse).toBe(true);

    // 用户关掉自动折叠，随后别的窗口写设置触发重新水合，重读在途
    settings.autoCollapseTurns = false;
    writeAutoCollapseFirstPaint(false);
    hydration.hydrated = false;
    foldCalls.length = 0;
    await mount({ conversationId: 'c1' });

    expect(foldCalls.at(-1)?.autoCollapse).toBe(false);
  });

  it('待审批计划会把对应计划行 key 传给折叠层，避免被旧轮次自动折叠吞掉', async () => {
    const pendingPlan = { planId: 'plan-1', title: 'Refactor', text: 'Plan body' };
    const planItems = [
      {
        kind: 'user',
        key: '0',
        turnId: 'q1',
        text: 'q1',
        images: [],
        canCollapse: true,
        timestamp: 1000,
      },
      {
        kind: 'tool',
        key: '1-0',
        name: 'submit_plan',
        summary: 'submit_plan',
        output: 'ok',
        state: 'ok',
        edits: null,
        writeContent: null,
        todos: null,
        durationMs: 1,
        agentMeta: null,
        plan: { title: 'Refactor', text: 'Plan body' },
      },
    ] as unknown as TimelineItem[];
    await mount({
      conversationId: 'c-plan',
      items: planItems,
      pendingPlan,
    });
    expect(foldCalls.at(-1)?.pendingPlanKey).toBe('1-0');
  });

  it('plugin-message 轮次断开上一轮的 TurnCollapseFooter 与 Esc 归属', async () => {
    settings.autoCollapseTurns = true;
    const mixedItems: TimelineItem[] = [
      { kind: 'user', key: '0', turnId: 'q1', text: 'q1', images: [], canCollapse: true },
      { kind: 'text', key: '1-0', text: 'answer1', streaming: false },
      {
        kind: 'plugin-message',
        key: '2',
        text: '插件通知',
        pluginId: 'p1',
        pluginName: 'Plugin',
      },
      { kind: 'text', key: '3-0', text: 'plugin reply', streaming: false },
    ];
    await mount({ conversationId: 'c-plugin-span', items: mixedItems });
    // q1 展开后，TurnCollapseFooter 应紧跟在 1-0（q1 的回复）下面，而不是 3-0（plugin 回复）下面
    const rows = [...container.querySelectorAll<HTMLElement>('[data-nav-key]')];
    const q1ReplyRow = rows.find((el) => el.getAttribute('data-nav-key') === '1-0');
    const pluginReplyRow = rows.find((el) => el.getAttribute('data-nav-key') === '3-0');
    expect(q1ReplyRow?.querySelector('[data-enso="turn-collapse"]')).not.toBeNull();
    expect(pluginReplyRow?.querySelector('[data-enso="turn-collapse"]')).toBeNull();

    // 视口里只剩下 plugin 轮次时按 Esc，不应折叠已滚出视口的上一轮 q1
    const scroller = container.querySelector<HTMLElement>('.overflow-y-auto');
    if (!scroller) throw new Error('Missing scroller');
    const rectOf = (top: number, bottom: number) =>
      ({
        top,
        bottom,
        left: 0,
        right: 400,
        width: 400,
        height: bottom - top,
        x: 0,
        y: top,
      }) as DOMRect;
    Object.defineProperty(scroller, 'getBoundingClientRect', {
      configurable: true,
      value: () => rectOf(0, 400),
    });
    for (const row of rows) {
      const key = row.getAttribute('data-nav-key');
      const inView = key === '2' || key === '3-0';
      Object.defineProperty(row, 'getBoundingClientRect', {
        configurable: true,
        value: () => (inView ? rectOf(20, 120) : rectOf(-200, -100)),
      });
    }
    const escapeEvent = new window.Event('keydown', { bubbles: true, cancelable: true });
    Object.defineProperty(escapeEvent, 'key', { value: 'Escape' });
    await act(async () => {
      pluginReplyRow?.dispatchEvent(escapeEvent);
    });
    expect(useTurnCollapseStore.getState().byConversation['c-plugin-span']?.q1).toBeUndefined();
  });
});
