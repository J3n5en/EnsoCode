// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NavRail, type NavRailItem } from './NavRail';

const state = {
  navRailSide: 'left' as 'left' | 'right' | 'off',
  chatWide: false,
};

vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (value: typeof state) => unknown) => select(state),
}));

const items: NavRailItem[] = [
  { key: 'turn-1', question: 'First question', answer: 'First answer' },
  { key: 'turn-2', question: 'Second question', answer: 'Second answer' },
];

const render = (props?: { items?: NavRailItem[]; onJump?: (key: string) => void }) =>
  renderToStaticMarkup(
    createElement(NavRail, {
      items: props?.items ?? items,
      activeKey: 'turn-1',
      onJump: props?.onJump ?? (() => {}),
    })
  );

const mount = (markup: string): HTMLElement => {
  const host = document.createElement('div');
  host.innerHTML = markup;
  return host;
};

const classesOf = (node: Element | null) =>
  (node?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);

describe('NavRail 可见性', () => {
  beforeEach(() => {
    state.navRailSide = 'left';
    state.chatWide = false;
  });

  it('铺满宽度时仍渲染刻度，左/右两侧都支持', () => {
    state.chatWide = true;
    state.navRailSide = 'left';
    expect(render()).toContain('data-ui-slot="nav-rail"');
    state.navRailSide = 'right';
    expect(render()).toContain('data-ui-slot="nav-rail"');
  });

  it('关闭或不足两轮时不渲染', () => {
    state.navRailSide = 'off';
    expect(render()).toBe('');
    state.navRailSide = 'left';
    expect(render({ items: items.slice(0, 1) })).toBe('');
  });
});

describe('NavRail 指针命中', () => {
  beforeEach(() => {
    state.navRailSide = 'left';
    state.chatWide = true;
  });

  it('外层穿透、感应带窄且可悬停、刻度区只在显示时可点', () => {
    const host = mount(render());
    const rail = host.querySelector('[data-ui-slot="nav-rail"]');
    const sensor = host.querySelector('[data-ui-slot="nav-rail-sensor"]');
    const bars = host.querySelector('[data-ui-slot="nav-rail-bars"]');

    expect(classesOf(rail)).toEqual(
      expect.arrayContaining(['group/rail', 'pointer-events-none', '@min-[52rem]:block'])
    );
    expect(classesOf(sensor)).toEqual(
      expect.arrayContaining(['pointer-events-auto', 'absolute', 'inset-y-0', 'w-3'])
    );
    expect(classesOf(sensor)).toContain('left-0');
    expect(classesOf(bars)).toEqual(
      expect.arrayContaining([
        'pointer-events-none',
        'group-hover/rail:pointer-events-auto',
        'group-hover/rail:opacity-100',
        'opacity-0',
      ])
    );
    expect(classesOf(bars)).not.toContain('pointer-events-auto');
    for (const button of host.querySelectorAll('button')) {
      expect(classesOf(button)).not.toContain('pointer-events-auto');
    }
  });

  it('右侧感应带让开 8px 滚动条命中区', () => {
    state.navRailSide = 'right';
    const host = mount(render());
    const rail = host.querySelector('[data-ui-slot="nav-rail"]');
    const sensor = host.querySelector('[data-ui-slot="nav-rail-sensor"]');
    expect(classesOf(rail)).toContain('right-0');
    expect(classesOf(sensor)).toEqual(
      expect.arrayContaining(['pointer-events-auto', 'right-2', 'w-3'])
    );
    expect(classesOf(sensor)).not.toContain('left-0');
  });
});

describe('NavRail 交互', () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    state.navRailSide = 'left';
    state.chatWide = true;
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    host?.remove();
    host = null;
    root = null;
  });

  it('悬停刻度显示预览，离开清除，点击跳转', async () => {
    const onJump = vi.fn();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
      root!.render(createElement(NavRail, { items, activeKey: 'turn-1', onJump }))
    );

    const buttons = [...host.querySelectorAll('button')];
    expect(buttons).toHaveLength(2);
    expect(host.querySelector('[data-ui-slot="nav-rail-preview"]')).toBeNull();

    await act(async () => {
      buttons[1]!.dispatchEvent(
        new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })
      );
    });
    expect(host.querySelector('[data-ui-slot="nav-rail-preview"]')?.textContent).toContain(
      'Second question'
    );

    await act(async () => {
      buttons[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onJump).toHaveBeenCalledWith('turn-2');

    await act(async () => {
      buttons[1]!.dispatchEvent(
        new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })
      );
    });
    expect(host.querySelector('[data-ui-slot="nav-rail-preview"]')).toBeNull();
  });
});
