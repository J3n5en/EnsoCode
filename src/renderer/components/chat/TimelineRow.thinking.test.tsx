import { translate } from '@shared/i18n';
import type { ProjectedMessage } from '@shared/types/agent';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyHistoryPage, emptyProjection } from '@/stores/sessions/reducer';
import { buildTimeline, type TimelineItem } from '@/stores/sessions/timeline';
import { quoteButtonPosition } from './quoteSelection';
import { SessionCollapseProvider, SessionCollapseStore } from './sessionCollapse';
import { TimelineRow } from './TimelineRow';
import { ThinkingCollapseProvider } from './thinkingCollapse';
import { HoldTimelinePositionContext } from './timelineFollow';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? '')) : key,
  }),
}));
// 默认值：流式推理自动展开开启
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) => select({ expandLiveReasoning: true }),
}));
vi.mock('@/stores/sessions', () => ({ useSessionsStore: () => null }));

afterEach(() => {
  vi.unstubAllGlobals();
});

const BODY = '第一步先读配置';
const COLLAPSE = 'Collapse thinking';

const turn = (n: number): ProjectedMessage[] => [
  { role: 'user', content: [{ type: 'text', text: `问题 ${n}` }] },
  {
    role: 'assistant',
    content: [
      { type: 'thinking', text: `${BODY} ${n}` },
      { type: 'text', text: `回答 ${n}` },
    ],
    stopReason: 'stop',
  },
];

const thinking = (
  streaming: boolean,
  text = BODY
): Extract<TimelineItem, { kind: 'thinking' }> => ({
  kind: 'thinking',
  key: '3-0',
  text,
  streaming,
  durationMs: 1200,
});

function mount() {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = dom.document.getElementById('root') as unknown as HTMLElement;
  const root = createRoot(container);
  const buttons = () => [...container.querySelectorAll('button')] as HTMLButtonElement[];
  return {
    container,
    render: (item: TimelineItem) =>
      act(async () => root.render(createElement(TimelineRow, { item }))),
    head: () => buttons()[0],
    collapse: () => buttons().find((button) => button.textContent?.includes(COLLAPSE)),
    unmount: () => act(async () => root.unmount()),
  };
}

describe('历史会话的思考块', () => {
  it('尾窗补水 + 上滑分页后，已完成的思考在任何 running 取值下都不是 streaming', () => {
    const tail = { ...emptyProjection, messages: turn(2), historyBaseIndex: 2 };
    const paged = applyHistoryPage(tail, { baseIndex: 0, messages: turn(1) });
    for (const projection of [tail, paged]) {
      for (const running of [false, true]) {
        const rows = buildTimeline(projection.messages, running, [], undefined, {
          historyBaseIndex: projection.historyBaseIndex,
        }).filter((item) => item.kind === 'thinking');
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((item) => item.kind === 'thinking' && !item.streaming)).toBe(true);
      }
    }
  });

  it('首帧即收起：不渲染思考正文，也没有底部收起按钮', () => {
    const [item] = buildTimeline(turn(1), false).filter((row) => row.kind === 'thinking');
    const html = renderToStaticMarkup(createElement(TimelineRow, { item }));
    expect(html).toContain('data-enso="thinking"');
    expect(html).not.toContain(BODY);
    expect(html).not.toContain(COLLAPSE);
  });
});

describe('思考块底部收起入口', () => {
  it('点行头展开/收起会先让时间线停止贴底，避免被贴底跟随拉走', async () => {
    const dom = parseHTML('<html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = dom.document.getElementById('root') as unknown as HTMLElement;
    const root = createRoot(container);
    const hold = vi.fn();
    try {
      await act(async () =>
        root.render(
          createElement(
            HoldTimelinePositionContext.Provider,
            { value: hold },
            createElement(TimelineRow, { item: thinking(false) })
          )
        )
      );
      const head = container.querySelector('[data-enso="thinking"] > button') as HTMLButtonElement;
      await act(async () => head.click());
      expect(hold).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain(BODY);
      const expandedHead = container.querySelector(
        '[data-enso="thinking"] > button'
      ) as HTMLButtonElement;
      await act(async () => expandedHead.click());
      expect(hold).toHaveBeenCalledTimes(2);
      expect(container.textContent).not.toContain(BODY);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('点开后正文底部出现收起按钮，点它与顶部按钮同样收起', async () => {
    const view = mount();
    try {
      await view.render(thinking(false));
      expect(view.collapse()).toBeUndefined();
      await act(async () => view.head().click());
      expect(view.container.textContent).toContain(BODY);
      const bottom = view.collapse();
      expect(bottom).toBeDefined();
      await act(async () => bottom?.click());
      expect(view.container.textContent).not.toContain(BODY);
      expect(view.collapse()).toBeUndefined();
      // 同一份手动状态：顶部按钮仍能再次展开
      await act(async () => view.head().click());
      expect(view.container.textContent).toContain(BODY);
    } finally {
      await view.unmount();
    }
  });

  it('流式中自动展开时不显示底部收起按钮', async () => {
    const view = mount();
    try {
      await view.render(thinking(true));
      expect(view.container.textContent).toContain(BODY);
      expect(view.collapse()).toBeUndefined();
    } finally {
      await view.unmount();
    }
  });

  it('流式结束仍保持手动展开时，底部按钮随之出现', async () => {
    const view = mount();
    try {
      await view.render(thinking(true));
      // 流式中手动收起再展开 → userToggled=true
      await act(async () => view.head().click());
      await act(async () => view.head().click());
      expect(view.collapse()).toBeUndefined();
      await view.render(thinking(false));
      expect(view.container.textContent).toContain(BODY);
      expect(view.collapse()).toBeDefined();
    } finally {
      await view.unmount();
    }
  });

  it('用户手动展开过的思考块，在流式更新期间不会被强行收起', async () => {
    const view = mount();
    try {
      await view.render(thinking(true));
      await act(async () => view.head().click());
      await act(async () => view.head().click());
      expect(view.container.textContent).toContain(BODY);
      await view.render(thinking(true, `${BODY}\n第二步继续推导`));
      expect(view.container.textContent).toContain('第二步继续推导');
      await view.render(thinking(false, `${BODY}\n第二步继续推导`));
      expect(view.container.textContent).toContain('第二步继续推导');
      expect(view.collapse()).toBeDefined();
    } finally {
      await view.unmount();
    }
  });

  it('顶部与底部收起按钮标记 data-quote-skip，避免被 #410 引用按钮遮挡或带入引用文本', async () => {
    const view = mount();
    try {
      await view.render(thinking(false));
      await act(async () => view.head().click());
      const head = view.head();
      const bottom = view.collapse();
      expect(head.hasAttribute('data-quote-skip')).toBe(true);
      expect(bottom?.hasAttribute('data-quote-skip')).toBe(true);
      expect(bottom?.className).toContain('select-none');

      // 窄屏（390px）移动端选区紧贴思考块底部：引用按钮优先放下方，
      // 底部收起按钮作为 obstacle 时应避让而不压在按钮上
      const selectionRect = { top: 200, bottom: 220, left: 40, right: 200 };
      const collapseObstacle = { top: 224, bottom: 248, left: 47, right: 160 };
      const pos = quoteButtonPosition(
        selectionRect,
        { width: 390, height: 844 },
        { width: 72, height: 28 },
        true,
        [collapseObstacle]
      );
      const overlaps =
        pos.left < collapseObstacle.right &&
        pos.left + 72 > collapseObstacle.left &&
        pos.top < collapseObstacle.bottom &&
        pos.top + 28 > collapseObstacle.top;
      expect(overlaps).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  it('长思考块顶部滚出视口上方时，点底部收起会把滚动位置拉回思考行顶部附近；短思考块不乱滚', async () => {
    const dom = parseHTML(
      '<html><body><div id="scroller" data-virtuoso-scroller="true" style="overflow-y:auto"><div id="root"></div></div></body></html>'
    );
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    // 折叠补偿靠 rAF 追高度变化；这里只量同步那一次，别让后续帧改结果
    vi.stubGlobal('requestAnimationFrame', () => 0);
    const scroller = dom.document.getElementById('scroller') as unknown as HTMLElement;
    const container = dom.document.getElementById('root') as unknown as HTMLElement;
    scroller.scrollTop = 1500;
    // 离底还有一大截：不该走贴底分支
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 4000 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 600 });
    Object.defineProperty(scroller, 'getBoundingClientRect', {
      value: () => ({ top: 0, bottom: 600, left: 0, right: 390, width: 390, height: 600 }),
    });
    const root = createRoot(container);
    const buttons = () => [...container.querySelectorAll('button')] as HTMLButtonElement[];
    try {
      await act(async () => root.render(createElement(TimelineRow, { item: thinking(false) })));
      await act(async () => buttons()[0].click());
      const row = container.querySelector('[data-enso="thinking"]') as HTMLElement;
      // 折叠补偿的锚点是行头（行内第一个 button），两处一起摆
      const head = row.querySelector('button') as HTMLElement;
      const rowRect = (top: number) => () => ({
        top,
        bottom: top + 24,
        left: 16,
        right: 374,
        width: 358,
        height: 24,
      });
      const place = (top: number) => {
        Object.defineProperty(row, 'getBoundingClientRect', {
          configurable: true,
          value: rowRect(top),
        });
        Object.defineProperty(head, 'getBoundingClientRect', {
          configurable: true,
          value: rowRect(top),
        });
      };
      // 模拟长思考块：用户滚到底部，行头已滚出视口上方 900px
      place(-900);
      const bottom = buttons().find((b) => b.textContent?.includes(COLLAPSE));
      await act(async () => bottom?.click());
      expect(scroller.scrollTop).toBe(584);

      // 短思考块：行头仍在视口内，点底部收起不动 scrollTop
      await act(async () => buttons()[0].click());
      scroller.scrollTop = 300;
      place(120);
      const bottom2 = buttons().find((b) => b.textContent?.includes(COLLAPSE));
      await act(async () => bottom2?.click());
      expect(scroller.scrollTop).toBe(300);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('流式思考自动收起且收起前贴底时，视口继续贴到底部', async () => {
    const dom = parseHTML(
      '<html><body><div id="scroller" data-virtuoso-scroller="true" style="overflow-y:auto"><div id="root"></div></div></body></html>'
    );
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const scroller = dom.document.getElementById('scroller') as unknown as HTMLElement;
    const container = dom.document.getElementById('root') as unknown as HTMLElement;
    let top = 1262; // 2000 - 700 - 38：距底 38px，仍在 40px 贴底阈值内
    const bodyMounted = () =>
      container.querySelector('[data-enso="thinking"] > button + *') !== null;
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, get: () => (bodyMounted() ? 2000 : 1976) },
      clientHeight: { configurable: true, value: 700 },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (value: number) => {
          top = Math.max(0, Math.min(value, scroller.scrollHeight - 700));
        },
      },
      getBoundingClientRect: {
        configurable: true,
        value: () => ({ top: 0, bottom: 700, left: 0, right: 390, width: 390, height: 700 }),
      },
    });
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(TimelineRow, { item: thinking(true) })));
      expect(bodyMounted()).toBe(true);
      const head = container.querySelector('[data-enso="thinking"] > button') as HTMLElement;
      Object.defineProperty(head, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ top: 200, bottom: 224, left: 16, right: 374, width: 358, height: 24 }),
      });
      // streaming true → false：自动收起，无新行；高度只缩了 24px（小于原距底 38px）
      await act(async () => root.render(createElement(TimelineRow, { item: thinking(false) })));
      expect(bodyMounted()).toBe(false);
      // 新底部 = 1976 - 700 = 1276；不贴底会停在 1262，距底 14px
      expect(top).toBe(1276);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('用户已上翻查看历史时，流式思考自动收起不把视口拉回底部', async () => {
    const dom = parseHTML(
      '<html><body><div id="scroller" data-virtuoso-scroller="true" style="overflow-y:auto"><div id="root"></div></div></body></html>'
    );
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const scroller = dom.document.getElementById('scroller') as unknown as HTMLElement;
    const container = dom.document.getElementById('root') as unknown as HTMLElement;
    let top = 200;
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 2000 },
      clientHeight: { configurable: true, value: 700 },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (value: number) => {
          top = value;
        },
      },
      getBoundingClientRect: {
        configurable: true,
        value: () => ({ top: 0, bottom: 700, left: 0, right: 390, width: 390, height: 700 }),
      },
    });
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(TimelineRow, { item: thinking(true) })));
      const head = container.querySelector('[data-enso="thinking"] > button') as HTMLElement;
      Object.defineProperty(head, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ top: 200, bottom: 224, left: 16, right: 374, width: 358, height: 24 }),
      });
      await act(async () => root.render(createElement(TimelineRow, { item: thinking(false) })));
      expect(top).toBe(200);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('自动收起后在补偿窗口内手动点开，旧的贴底补偿会立即停止，不再把视口拉回底部', async () => {
    const dom = parseHTML(
      '<html><body><div id="scroller" data-virtuoso-scroller="true" style="overflow-y:auto"><div id="root"></div></div></body></html>'
    );
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const scroller = dom.document.getElementById('scroller') as unknown as HTMLElement;
    const container = dom.document.getElementById('root') as unknown as HTMLElement;
    let top = 1262;
    const bodyMounted = () =>
      container.querySelector('[data-enso="thinking"] > button + *') !== null;
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, get: () => (bodyMounted() ? 2000 : 1976) },
      clientHeight: { configurable: true, value: 700 },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (value: number) => {
          top = Math.max(0, Math.min(value, scroller.scrollHeight - 700));
        },
      },
      getBoundingClientRect: {
        configurable: true,
        value: () => ({ top: 0, bottom: 700, left: 0, right: 390, width: 390, height: 700 }),
      },
    });
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(TimelineRow, { item: thinking(true) })));
      const head = container.querySelector('[data-enso="thinking"] > button') as HTMLButtonElement;
      Object.defineProperty(head, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ top: 200, bottom: 224, left: 16, right: 374, width: 358, height: 24 }),
      });
      // 流式结束自动收起：贴到新底部 1276，同时排起后续 rAF 补偿帧
      await act(async () => root.render(createElement(TimelineRow, { item: thinking(false) })));
      expect(top).toBe(1276);
      await vi.waitFor(() => expect(frames.length).toBeGreaterThan(0));
      // 补偿窗口内用户手动点开思考块（高度涨回 2000，新底部 1300）：应保持原位 1276，不能被旧贴底循环拉到底部
      await act(async () => head.click());
      expect(bodyMounted()).toBe(true);
      for (const run of frames.splice(0)) run(0);
      expect(top).toBe(1276);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('会话级全部收起不是流式自动收起，不会误触发自动贴底补偿', async () => {
    const dom = parseHTML(
      '<html><body><div id="scroller" data-virtuoso-scroller="true" style="overflow-y:auto"><div id="root"></div></div></body></html>'
    );
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const scroller = dom.document.getElementById('scroller') as unknown as HTMLElement;
    const container = dom.document.getElementById('root') as unknown as HTMLElement;
    let top = 1262;
    const bodyMounted = () =>
      container.querySelector('[data-enso="thinking"] > button + *') !== null;
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, get: () => (bodyMounted() ? 2000 : 1976) },
      clientHeight: { configurable: true, value: 700 },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (value: number) => {
          top = Math.max(0, Math.min(value, scroller.scrollHeight - 700));
        },
      },
      getBoundingClientRect: {
        configurable: true,
        value: () => ({ top: 0, bottom: 700, left: 0, right: 390, width: 390, height: 700 }),
      },
    });
    const store = new SessionCollapseStore();
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <SessionCollapseProvider store={store}>
            <TimelineRow item={thinking(true)} />
          </SessionCollapseProvider>
        )
      );
      const head = container.querySelector('[data-enso="thinking"] > button') as HTMLElement;
      Object.defineProperty(head, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ top: 200, bottom: 224, left: 16, right: 374, width: 358, height: 24 }),
      });
      await act(async () => store.collapseAll());
      expect(bodyMounted()).toBe(false);
      expect(top).toBe(1262);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('底部收起文案在中英文环境下均有对应文本', () => {
    expect(translate('en', 'Collapse thinking')).toBe('Collapse thinking');
    expect(translate('zh', 'Collapse thinking')).toBe('收起思考过程');
  });
});

describe('收起全部思考过程', () => {
  const A = '甲块：先读配置';
  const B = '乙块：再查日志';
  const block = (key: string, text: string, streaming = false): TimelineItem => ({
    kind: 'thinking',
    key,
    text,
    streaming,
    durationMs: 1200,
  });

  function mountPair() {
    const dom = parseHTML('<html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = dom.document.getElementById('root') as unknown as HTMLElement;
    const root = createRoot(container);
    const rows = () =>
      [...container.querySelectorAll('[data-enso="thinking"]')] as unknown as HTMLElement[];
    return {
      container,
      render: (items: TimelineItem[]) =>
        act(async () =>
          root.render(
            createElement(
              ThinkingCollapseProvider,
              null,
              items.map((item) => createElement(TimelineRow, { key: item.key, item }))
            )
          )
        ),
      head: (index: number) => rows()[index].querySelector('button') as HTMLButtonElement,
      collapseAll: (index: number) =>
        rows()[index].querySelector(
          '[data-enso="thinking-collapse-all"]'
        ) as HTMLButtonElement | null,
      collapses: () => container.querySelectorAll('[data-enso="thinking-collapse"]').length,
      unmount: () => act(async () => root.unmount()),
    };
  }

  it('两个思考块都展开后，点其中一个的「收起全部」两个都收起，底部入口也一并消失', async () => {
    const view = mountPair();
    try {
      await view.render([block('1-0', A), block('3-0', B)]);
      await act(async () => view.head(0).click());
      await act(async () => view.head(1).click());
      expect(view.container.textContent).toContain(A);
      expect(view.container.textContent).toContain(B);
      expect(view.collapses()).toBe(2);
      await act(async () => view.collapseAll(1)?.click());
      expect(view.container.textContent).not.toContain(A);
      expect(view.container.textContent).not.toContain(B);
      expect(view.collapses()).toBe(0);
      expect(view.collapseAll(0)).toBe(null);
      expect(view.collapseAll(1)).toBe(null);
    } finally {
      await view.unmount();
    }
  });

  it('「收起全部」之后，还在流式的块不会按自动展开规则自己弹开', async () => {
    const view = mountPair();
    try {
      // 甲块还在流式（开着自动展开就是展开的），乙块已完成
      await view.render([block('1-0', A, true), block('3-0', B)]);
      expect(view.container.textContent).toContain(A);
      await act(async () => view.head(1).click());
      await act(async () => view.collapseAll(1)?.click());
      expect(view.container.textContent).not.toContain(A);
      // 流式继续推进也不能自己弹开：批量收起以被收起为准
      await view.render([block('1-0', `${A}\n第二步继续`, true), block('3-0', B)]);
      expect(view.container.textContent).not.toContain(A);
      // 用户点开之后才恢复手动展开
      await act(async () => view.head(0).click());
      expect(view.container.textContent).toContain(A);
    } finally {
      await view.unmount();
    }
  });

  it('收起全部之后再点行头能重新展开，且只展开这一块', async () => {
    const view = mountPair();
    try {
      await view.render([block('1-0', A), block('3-0', B)]);
      await act(async () => view.head(0).click());
      await act(async () => view.head(1).click());
      await act(async () => view.collapseAll(0)?.click());
      await act(async () => view.head(1).click());
      expect(view.container.textContent).toContain(B);
      expect(view.container.textContent).not.toContain(A);
      // 后续重渲染（如流式更新别的行）不会把刚展开的块重置
      await view.render([block('1-0', A), block('3-0', B)]);
      expect(view.container.textContent).toContain(B);
      expect(view.collapses()).toBe(1);
      // 再收起全部一次仍然生效
      await act(async () => view.collapseAll(1)?.click());
      expect(view.container.textContent).not.toContain(B);
    } finally {
      await view.unmount();
    }
  });

  it('「收起全部」标记 data-quote-skip；流式中不出现', async () => {
    const view = mountPair();
    try {
      await view.render([block('1-0', A, true)]);
      expect(view.container.textContent).toContain(A);
      expect(view.collapseAll(0)).toBe(null);
      await view.render([block('1-0', A)]);
      await act(async () => view.head(0).click());
      const all = view.collapseAll(0);
      expect(all?.getAttribute('data-enso')).toBe('thinking-collapse-all');
      expect(all?.hasAttribute('data-quote-skip')).toBe(true);
      expect(all?.className).toContain('select-none');
    } finally {
      await view.unmount();
    }
  });

  it('没有外层 Provider 时，「收起全部」仍收起所在的思考块', async () => {
    const view = mount();
    try {
      await view.render(thinking(false));
      await act(async () => view.head().click());
      expect(view.container.textContent).toContain(BODY);
      const all = view.container.querySelector(
        '[data-enso="thinking-collapse-all"]'
      ) as HTMLButtonElement | null;
      await act(async () => all?.click());
      expect(view.container.textContent).not.toContain(BODY);
      await act(async () => view.head().click());
      expect(view.container.textContent).toContain(BODY);
    } finally {
      await view.unmount();
    }
  });

  it('「收起全部」文案在中英文环境下均有对应文本', () => {
    expect(translate('en', 'Collapse all thinking')).toBe('Collapse all thinking');
    expect(translate('zh', 'Collapse all thinking')).toBe('收起全部思考过程');
  });
});
