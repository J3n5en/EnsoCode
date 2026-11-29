// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  liveSidebarReady,
  mountSidebarPass,
  openLiveSidebar,
  PASS_EDGE_PX,
  PASS_SWIPE_PX,
  sidebarZones,
} from './sidebarPass';

afterEach(() => document.body.replaceChildren());

const viewport = { width: 390, height: 844 };

function docOf(html: string): Document {
  return new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
}

/** jsdom 不排版：按 data-rect="left,top,right,bottom" 给矩形 */
const rectOf = (el: Element) => {
  const [left, top, right, bottom] = (el.getAttribute('data-rect') ?? '0,0,0,0')
    .split(',')
    .map(Number);
  return { left, top, right, bottom };
};

const PHONE = `
  <header><button data-enso="sidebar-toggle" data-rect="6,4,42,40">☰</button></header>
  <div data-enso="mobile-drawer" inert data-rect="-300,0,0,844">
    <aside data-enso="sidebar" data-rect="-300,0,0,844">
      <button data-enso="sidebar-toggle" data-rect="-40,4,-4,40">×</button>
    </aside>
  </div>
  <main data-rect="0,48,390,844">聊天</main>`;

const WIDE = `
  <aside data-enso="sidebar" data-rect="0,0,260,900">侧栏</aside>
  <button data-enso="sidebar-toggle" data-rect="8,8,40,40">⇤</button>
  <main data-rect="260,0,1440,900">聊天</main>`;

describe('sidebarZones', () => {
  it('手机布局：只放行可见的侧栏开关和左缘一条，收起的抽屉和聊天区不放行', () => {
    expect(sidebarZones(docOf(PHONE), viewport, rectOf)).toEqual([
      { left: 6, top: 4, width: 36, height: 36 },
      { left: 0, top: 0, width: PASS_EDGE_PX, height: 844 },
    ]);
  });

  it('手机布局抽屉在快照里是开着的：整个抽屉都放行', () => {
    const doc = docOf(
      PHONE.replaceAll('-300,0,0,844', '0,0,300,844').replace('-40,4,-4,40', '260,4,296,40')
    );
    const zones = sidebarZones(doc, viewport, rectOf);
    expect(zones).toContainEqual({ left: 0, top: 0, width: 300, height: 844 });
  });

  it('宽屏：放行侧栏和开关，不加左缘，聊天区不放行', () => {
    const zones = sidebarZones(docOf(WIDE), { width: 1440, height: 900 }, rectOf);
    expect(zones).toEqual([
      { left: 8, top: 8, width: 32, height: 32 },
      { left: 0, top: 0, width: 260, height: 900 },
    ]);
  });

  it('快照里没有侧栏（Bot 模式、设置页）时不放行任何区域', () => {
    expect(sidebarZones(docOf('<main data-rect="0,0,390,844">x</main>'), viewport, rectOf)).toEqual(
      []
    );
  });
});

describe('openLiveSidebar', () => {
  it('手机布局点顶栏的开关，不点抽屉里那个', () => {
    const doc = docOf(PHONE);
    const [outer, inner] = doc.querySelectorAll<HTMLButtonElement>('[data-enso="sidebar-toggle"]');
    const outerClick = vi.fn();
    const innerClick = vi.fn();
    outer.addEventListener('click', outerClick);
    inner.addEventListener('click', innerClick);
    openLiveSidebar(doc);
    expect(outerClick).toHaveBeenCalledTimes(1);
    expect(innerClick).not.toHaveBeenCalled();
  });

  it('抽屉已经开着、或宽屏布局时不点开关（点了反而会收起）', () => {
    const open = docOf(PHONE.replace(' inert', ''));
    const wide = docOf(WIDE);
    for (const doc of [open, wide]) {
      const click = vi.fn();
      for (const el of doc.querySelectorAll('[data-enso="sidebar-toggle"]')) {
        el.addEventListener('click', click);
      }
      openLiveSidebar(doc);
      expect(click).not.toHaveBeenCalled();
    }
  });
});

describe('liveSidebarReady', () => {
  it('live 渲染出侧栏才算可揭开', () => {
    expect(liveSidebarReady(null)).toBe(false);
    expect(liveSidebarReady(docOf('<div id="root"></div>'))).toBe(false);
    expect(liveSidebarReady(docOf(PHONE))).toBe(true);
  });
});

describe('mountSidebarPass', () => {
  const setup = () => {
    const container = document.createElement('div');
    document.body.append(container);
    const onPass = vi.fn();
    const release = mountSidebarPass(
      container,
      [
        { left: 6, top: 4, width: 36, height: 36 },
        { left: 0, top: 0, width: PASS_EDGE_PX, height: 844 },
      ],
      onPass
    );
    const [toggle, edge] = container.querySelectorAll<HTMLElement>('.snapshot-pass > div');
    return { container, onPass, release, toggle, edge };
  };
  const pointer = (el: HTMLElement, type: string, clientX: number) =>
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX }));

  it('按区域摆热区，点一下触发一次', () => {
    const { onPass, toggle } = setup();
    expect(toggle.style.cssText).toContain('left: 6px');
    expect(toggle.style.cssText).toContain('width: 36px');
    toggle.click();
    expect(onPass).toHaveBeenCalledTimes(1);
  });

  it('左缘往右划过阈值就触发，抬手的 click 不重复触发', () => {
    const { onPass, edge } = setup();
    pointer(edge, 'pointerdown', 4);
    pointer(edge, 'pointermove', 4 + PASS_SWIPE_PX - 1);
    expect(onPass).not.toHaveBeenCalled();
    pointer(edge, 'pointermove', 4 + PASS_SWIPE_PX);
    pointer(edge, 'pointermove', 60);
    edge.click();
    expect(onPass).toHaveBeenCalledTimes(1);
  });

  it('往左划不触发', () => {
    const { onPass, edge } = setup();
    pointer(edge, 'pointerdown', 18);
    pointer(edge, 'pointermove', 0);
    expect(onPass).not.toHaveBeenCalled();
  });

  it('撤掉后热区不在了', () => {
    const { container, release } = setup();
    release();
    expect(container.querySelector('.snapshot-pass')).toBeNull();
  });
});
