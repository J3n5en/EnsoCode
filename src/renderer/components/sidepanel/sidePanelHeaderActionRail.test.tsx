// @vitest-environment jsdom
/** 顶栏动作排的容器自适应：ResizeObserver 量容器 + 按钮真实宽度，按 tier 依次隐藏。 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SidePanelHeaderActionRail,
  type SidePanelHeaderActionRailItem,
} from './sidePanelHeaderActionRail';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
const originalRect = HTMLElement.prototype.getBoundingClientRect;
const originalComputedStyle = window.getComputedStyle;

let rowContentWidth = 0;
let rowHidden = false;
let spacerWidth = 0;
let fixedSiblingWidth = 0;
let tabsStripWidth = 0;
let overflowDropdownWidth = 0;
let resizeCallbacks: (() => void)[] = [];
let observedElements = new Set<Element>();

const WIDTHS: Record<string, number> = {
  'custom-a': 24,
  'new-tab': 24,
  'secondary-x': 24,
  fullscreen: 24,
  'toggle-panel': 32,
};

class FakeResizeObserver {
  private callback: () => void;
  constructor(callback: ResizeObserverCallback) {
    this.callback = () => callback([], this as unknown as ResizeObserver);
    resizeCallbacks.push(this.callback);
  }
  observe(target: Element) {
    observedElements.add(target);
  }
  unobserve(target: Element) {
    observedElements.delete(target);
  }
  disconnect() {
    resizeCallbacks = resizeCallbacks.filter((entry) => entry !== this.callback);
    observedElements.clear();
  }
}

const triggerResize = () => {
  for (const callback of [...resizeCallbacks]) callback();
};

const makeButton = (label: string) => (
  <button type="button" aria-label={label}>
    <span aria-hidden>icon</span>
  </button>
);

const actions: SidePanelHeaderActionRailItem[] = [
  { id: 'custom-a', tier: 'custom', content: makeButton('Custom A') },
  { id: 'new-tab', tier: 'core', hideRank: 1, content: makeButton('New tab') },
  { id: 'secondary-x', tier: 'secondary', content: makeButton('Secondary X') },
  { id: 'fullscreen', tier: 'core', hideRank: 0, content: makeButton('Expand side panel') },
  { id: 'toggle-panel', tier: 'core', hideRank: 2, content: makeButton('Toggle side panel') },
];

const visibleIds = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>('[data-header-action]')].map(
    (element) => element.dataset.headerAction
  );

let container: HTMLDivElement;
let root: Root;

const renderRail = async (trailing?: ReactNode) => {
  const defaultTrailing = spacerWidth > 0 ? <span data-header-caption-spacer /> : undefined;
  await act(async () => {
    root.render(
      <div data-test-row className="enso-side-dock-header">
        <span data-test-fixed>overflow</span>
        <SidePanelHeaderActionRail actions={actions} trailing={trailing ?? defaultTrailing} />
      </div>
    );
  });
};

const setRowContentWidth = (content: number) => {
  rowContentWidth = content;
};

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute('data-test-row')) return rowHidden ? 0 : rowContentWidth + 16;
      return 0;
    },
  });
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    const id = this.getAttribute?.('data-header-action');
    let width = 0;
    if (id) width = WIDTHS[id] ?? 0;
    else if (this.hasAttribute?.('data-header-caption-spacer')) width = spacerWidth;
    else if (this.hasAttribute?.('data-test-fixed')) width = fixedSiblingWidth;
    else if (
      this.classList?.contains('dv-scrollable') ||
      this.classList?.contains('dv-tabs-container')
    )
      width = tabsStripWidth;
    else if (this.classList?.contains('dv-tabs-overflow-dropdown-root'))
      width = overflowDropdownWidth;
    return {
      x: 0,
      y: 0,
      width,
      height: 24,
      top: 0,
      left: 0,
      right: width,
      bottom: 24,
      toJSON: () => ({}),
    } as DOMRect;
  };
  vi.spyOn(window, 'getComputedStyle').mockImplementation(
    () =>
      ({
        paddingLeft: '8px',
        paddingRight: '8px',
        columnGap: '2px',
        gap: '2px',
      }) as unknown as CSSStyleDeclaration
  );
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterAll(() => {
  if (originalClientWidth) {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
  } else {
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  }
  HTMLElement.prototype.getBoundingClientRect = originalRect;
  window.getComputedStyle = originalComputedStyle;
  vi.unstubAllGlobals();
});

beforeEach(() => {
  document.body.innerHTML = '';
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  rowContentWidth = 0;
  rowHidden = false;
  spacerWidth = 0;
  fixedSiblingWidth = 0;
  tabsStripWidth = 0;
  overflowDropdownWidth = 0;
  resizeCallbacks = [];
  observedElements = new Set();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('SidePanelHeaderActionRail', () => {
  it('宽度足够时全部动作常显，包含自定义按钮', async () => {
    // 24*4 + 32 + 4*2 = 136
    setRowContentWidth(136);
    await renderRail();
    expect(visibleIds(container)).toEqual(actions.map((action) => action.id));
  });

  it('宽度不足时先隐藏自定义按钮，再隐藏次级工具，核心按钮最后隐藏且不挤压', async () => {
    setRowContentWidth(120);
    await renderRail();
    // 136 > 120，先去掉 custom-a，其余仍可见（110 <= 120）
    expect(visibleIds(container)).toEqual(['new-tab', 'secondary-x', 'fullscreen', 'toggle-panel']);
    // 宽度变化由 ResizeObserver 驱动：直接改容器宽度并触发回调
    await act(async () => {
      setRowContentWidth(80);
      triggerResize();
    });
    // 110 > 80 -> 去掉 secondary-x(84 > 80) -> 去掉 fullscreen -> new-tab + toggle = 58
    expect(visibleIds(container)).toEqual(['new-tab', 'toggle-panel']);
    await act(async () => {
      setRowContentWidth(40);
      triggerResize();
    });
    expect(visibleIds(container)).toEqual(['toggle-panel']);
    await act(async () => {
      setRowContentWidth(20);
      triggerResize();
    });
    expect(visibleIds(container)).toEqual([]);
    // 拉宽后重新按顺序出现
    await act(async () => {
      setRowContentWidth(136);
      triggerResize();
    });
    expect(visibleIds(container)).toEqual(actions.map((action) => action.id));
  });

  it('Windows 窗口按钮安全占位计入可用宽度', async () => {
    spacerWidth = 50;
    // 容器内容宽 200，扣掉占位 50 与间隔 2 后可用 148；总宽 136 仍能全显
    setRowContentWidth(200);
    await renderRail();
    expect(visibleIds(container)).toEqual(actions.map((action) => action.id));

    // 可用宽度 136 - 1 = 135：需要隐藏最右边的自定义按钮
    await act(async () => {
      spacerWidth = 63;
      triggerResize();
    });
    expect(visibleIds(container)).toEqual(['new-tab', 'secondary-x', 'fullscreen', 'toggle-panel']);
  });

  it('所有动作都是图标按钮并保留 aria-label', async () => {
    setRowContentWidth(136);
    await renderRail();
    const buttons = [...container.querySelectorAll('button')];
    expect(buttons).toHaveLength(5);
    for (const button of buttons) {
      expect(button.getAttribute('aria-label')).toBeTruthy();
      expect(button.textContent?.trim()).toBe('icon');
    }
  });

  it('扣除顶栏其他固定占位（如 tab 溢出下拉）后的可用宽度再决定隐藏', async () => {
    fixedSiblingWidth = 40;
    // 容器内容宽 160，固定项 40，剩余给动作栏 120；总宽 136 > 120 -> 先隐藏 custom-a
    setRowContentWidth(160);
    await renderRail();
    expect(visibleIds(container)).toEqual(['new-tab', 'secondary-x', 'fullscreen', 'toggle-panel']);
    // 固定项变小后动作重新恢复，证明可用宽度是动态测量的
    await act(async () => {
      fixedSiblingWidth = 0;
      triggerResize();
    });
    expect(visibleIds(container)).toEqual(actions.map((action) => action.id));
  });

  it('不把 dockview 可滚动标签条（dv-scrollable / dv-tabs-container）当成固定占位扣减，只扣溢出下拉等固定兄弟', async () => {
    setRowContentWidth(200);
    tabsStripWidth = 140;
    overflowDropdownWidth = 30;
    await act(async () => {
      root.render(
        <div data-test-row className="dv-tabs-and-actions-container">
          <div className="dv-scrollable">
            <div className="dv-tabs-container" />
          </div>
          <div className="dv-void-container" />
          <div className="dv-right-actions-container">
            <div className="dv-tabs-overflow-dropdown-root" />
            <SidePanelHeaderActionRail actions={actions} />
          </div>
        </div>
      );
    });
    // 可用宽度应为 200 - 30 = 170 >= 136，不应把 140px 的可滚动标签条当成固定占位扣掉
    expect(visibleIds(container)).toEqual(actions.map((action) => action.id));
    // .dv-right-actions-container 应被 ResizeObserver 监听，溢出下拉增删时能触发重算
    const rightActions = container.querySelector('.dv-right-actions-container');
    expect(rightActions && observedElements.has(rightActions)).toBe(true);
  });

  it('trailing 占位在首次挂载后延迟出现时，ResizeObserver 仍会重新监听它', async () => {
    setRowContentWidth(200);
    await act(async () => {
      root.render(
        <div data-test-row className="enso-side-dock-header">
          <SidePanelHeaderActionRail actions={actions} />
        </div>
      );
    });
    expect(container.querySelector('[data-header-caption-spacer]')).toBeNull();

    spacerWidth = 50;
    await act(async () => {
      root.render(
        <div data-test-row className="enso-side-dock-header">
          <SidePanelHeaderActionRail
            actions={actions}
            trailing={<span data-header-caption-spacer />}
          />
        </div>
      );
    });
    const spacer = container.querySelector('[data-header-caption-spacer]');
    expect(spacer).not.toBeNull();
    expect(spacer && observedElements.has(spacer)).toBe(true);
  });

  it('容器被隐藏（display:none 导致 clientWidth/clientHeight 均为 0）时保留上次可见状态，不清空按钮', async () => {
    setRowContentWidth(136);
    await renderRail();
    expect(visibleIds(container)).toEqual(actions.map((action) => action.id));

    await act(async () => {
      rowHidden = true;
      triggerResize();
    });
    expect(visibleIds(container)).toEqual(actions.map((action) => action.id));
  });
});
