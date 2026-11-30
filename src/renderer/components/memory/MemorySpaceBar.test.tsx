import type { MemoryV2SpaceSummary } from '@shared/memory/v2';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemorySpaceBar } from './MemorySpaceBar';

const NOW = Date.now();
const iso = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();

function space(
  spaceId: string,
  label: string,
  kind: MemoryV2SpaceSummary['kind'],
  docCount: number,
  activityScore: number,
  minutesAgo = 60
): MemoryV2SpaceSummary {
  return {
    spaceId,
    label,
    kind,
    docCount,
    totalUsage: Math.round(activityScore * 3),
    lastActiveAt: iso(minutesAgo),
    activityScore,
    docs: [],
  };
}

// 与 Main 的 spaceLabeler 一致：bot: 是「成员：」，chat: 是「群：」，秘书是一个 proj: 空间
const MANY: MemoryV2SpaceSummary[] = [
  space('global', '全局', 'global', 3, 1),
  space('proj:p1', 'big-1', 'project', 90, 0.2, 90 * 1440),
  space('proj:p2', 'big-2', 'project', 80, 0.19, 90 * 1440),
  space('proj:p3', 'big-3', 'project', 70, 0.18, 90 * 1440),
  space('proj:p4', 'big-4', 'project', 60, 0.17, 90 * 1440),
  space('proj:p5', 'big-5', 'project', 50, 0.16, 90 * 1440),
  space('bot:aaaaaaaa-1111', '成员：Alice', 'bot', 2, 6, 5),
  space('bot:bbbbbbbb-2222', '成员：Bob', 'bot', 1, 5, 10),
  space('chat:cccccccc-3333', '群：dev', 'chat', 2, 4, 20),
  space('proj:secretary', '秘书', 'project', 3, 3, 30),
];

let root: Root;
let container: HTMLElement;
let dom: ReturnType<typeof parseHTML>;
let resizeCallbacks: (() => void)[];

const q = (selector: string) => container.querySelector(selector) as HTMLElement | null;
const buttonsIn = (el: HTMLElement | null) =>
  Array.from(el?.querySelectorAll('button') ?? []) as HTMLElement[];
const text = (el: HTMLElement) => (el.textContent ?? '').trim();
const inlineLabels = () =>
  buttonsIn(q('[data-enso="memory-space-row"]')).map(
    (b) => b.querySelector('span.truncate')?.textContent ?? ''
  );
const popover = () => q('[data-enso="memory-space-popover"]');
const popoverLabels = () =>
  Array.from(popover()?.querySelectorAll('[data-enso="memory-space-option"]') ?? []).map(
    (b) => (b as HTMLElement).querySelector('span.truncate')?.textContent ?? ''
  );
const click = (el: HTMLElement | null | undefined) =>
  act(() => {
    el?.click();
  });
const openPopover = () => click(q('[data-enso="memory-space-all-toggle"]'));

function render(spaces: MemoryV2SpaceSummary[], onSelect = vi.fn()) {
  act(() => {
    root.render(createElement(MemorySpaceBar, { spaces, activeSpaceId: 'global', onSelect }));
  });
  return onSelect;
}

beforeEach(() => {
  dom = parseHTML('<html><body><div id="root"></div><button id="outside">x</button></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0));
  resizeCallbacks = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: () => void) {
        resizeCallbacks.push(cb);
      }
      observe() {}
      disconnect() {}
    }
  );
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe('MemorySpaceBar', () => {
  it('空间 >7 时单行只放全局 + 活跃 Top 6，右侧给出「全部 N」', () => {
    render(MANY);
    expect(inlineLabels()).toEqual([
      '全局',
      '成员：Alice',
      '成员：Bob',
      '群：dev',
      '秘书',
      'big-1',
      'big-2',
    ]);
    expect(text(q('[data-enso="memory-space-all-toggle"]') as HTMLElement)).toContain('全部 10');
  });

  it('成员（bot:）进「成员」筛选，群（chat:）进「群聊」筛选', () => {
    render(MANY);
    openPopover();
    const chips = buttonsIn(q('[data-enso="memory-space-filters"]'));
    const member = chips.find((b) => text(b).startsWith('成员'));
    expect(member && text(member)).toBe('成员2');
    click(member);
    expect(popoverLabels()).toEqual(['成员：Alice', '成员：Bob']);
    const group = chips.find((b) => text(b).startsWith('群聊'));
    click(group);
    expect(popoverLabels()).toEqual(['群：dev']);
  });

  it('弹层里切换排序只重排弹层列表，不改单行热空间', () => {
    render(MANY);
    const before = inlineLabels();
    openPopover();
    click(buttonsIn(q('[role="group"]')).find((b) => text(b) === '笔记数'));
    expect(inlineLabels()).toEqual(before);
    expect(popoverLabels().slice(0, 3)).toEqual(['全局', 'big-1', 'big-2']);
    expect(popover()?.textContent).not.toContain('高活跃推荐');
  });

  it('搜索框回车选中当前列表第一个匹配并收起弹层', () => {
    const onSelect = render(MANY);
    openPopover();
    // linkedom 下 react-dom 不走原生 input 事件，用类型筛选收窄列表
    click(
      buttonsIn(q('[data-enso="memory-space-filters"]')).find((b) => text(b).startsWith('群聊'))
    );
    expect(popoverLabels()).toEqual(['群：dev']);
    const input = popover()?.querySelector('input') as HTMLInputElement;
    // react-dom 在 linkedom 下走 IE 输入 polyfill，keydown 前必须有 focusin 让它记住当前 input
    act(() => {
      Object.assign(input, { attachEvent() {}, detachEvent() {} });
      input.dispatchEvent(new dom.window.Event('focusin', { bubbles: true }));
    });
    act(() => {
      const ev = new dom.window.Event('keydown', { bubbles: true }) as unknown as KeyboardEvent;
      Object.defineProperty(ev, 'key', { value: 'Enter' });
      input.dispatchEvent(ev);
    });
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ spaceId: 'chat:cccccccc-3333' })
    );
    expect(popover()).toBeNull();
  });

  it('焦点 Tab 离开空间条时收起弹层', () => {
    render(MANY);
    openPopover();
    expect(popover()).not.toBeNull();
    act(() => {
      const ev = new dom.window.Event('focusout', { bubbles: true });
      Object.defineProperty(ev, 'relatedTarget', { value: dom.document.getElementById('outside') });
      popover()?.querySelector('input')?.dispatchEvent(ev);
    });
    expect(popover()).toBeNull();
  });

  it('空间 ≤7 平铺；窄宽度放不下时也给出「全部 N」入口', () => {
    const few = MANY.slice(0, 1).concat(MANY.slice(6));
    render(few);
    expect(inlineLabels()).toHaveLength(5);
    expect(q('[data-enso="memory-space-all-toggle"]')).toBeNull();

    const row = q('[data-enso="memory-space-row"]') as HTMLElement;
    Object.defineProperty(row, 'scrollWidth', { value: 900, configurable: true });
    Object.defineProperty(row, 'clientWidth', { value: 400, configurable: true });
    act(() => {
      for (const cb of resizeCallbacks) cb();
    });
    expect(text(q('[data-enso="memory-space-all-toggle"]') as HTMLElement)).toContain('全部 5');
    openPopover();
    expect(popoverLabels()).toHaveLength(5);
  });

  it('支持在空间条右侧渲染自定义 trailingAction（如单空间深度整理按钮）', () => {
    const onSelect = vi.fn();
    act(() => {
      root.render(
        createElement(MemorySpaceBar, {
          spaces: MANY.slice(0, 3),
          activeSpaceId: 'global',
          onSelect,
          trailingAction: createElement(
            'button',
            { type: 'button', 'data-enso': 'memory-space-deep-dream' },
            '深度整理此空间'
          ),
        })
      );
    });
    const btn = q('[data-enso="memory-space-deep-dream"]') as HTMLElement | null;
    expect(btn).not.toBeNull();
    expect(text(btn!)).toContain('深度整理此空间');
  });
});
