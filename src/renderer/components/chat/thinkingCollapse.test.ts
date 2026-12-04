import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  captureThinkingCollapseAnchor,
  findScrollContainer,
  thinkingCollapseScrollTop,
  thinkingToggleAtEpoch,
} from './thinkingCollapse';

describe('thinkingToggleAtEpoch', () => {
  it('同一代数原样返回手动展开态', () => {
    for (const toggled of [null, true, false]) {
      expect(thinkingToggleAtEpoch({ toggled, epoch: 3 }, 3)).toBe(toggled);
    }
  });

  it('落态之后发生过「收起全部」时一律视为手动收起', () => {
    for (const toggled of [null, true, false]) {
      expect(thinkingToggleAtEpoch({ toggled, epoch: 0 }, 1)).toBe(false);
      expect(thinkingToggleAtEpoch({ toggled, epoch: 2 }, 5)).toBe(false);
    }
  });
});

describe('thinkingCollapseScrollTop', () => {
  const base = {
    offset: 200,
    currentOffset: 200,
    scrollTop: 1000,
    scrollHeight: 3000,
    clientHeight: 720,
  };

  it('贴底时钉在底部，不把行头拉回视口', () => {
    expect(thinkingCollapseScrollTop({ ...base, pinned: true })).toBe(3000 - 720);
  });

  it('行头还在视口里时按折叠前的偏移钉住它', () => {
    // 折叠把行头往下推了 120px：scrollTop 要多走 120px 才能把它放回原位
    expect(thinkingCollapseScrollTop({ ...base, currentOffset: 320 })).toBe(1120);
    // 往上推也照样补回来
    expect(thinkingCollapseScrollTop({ ...base, currentOffset: 80 })).toBe(880);
  });

  it('行头被挤出视口上方时贴到上边距', () => {
    expect(thinkingCollapseScrollTop({ ...base, currentOffset: -400 })).toBe(1000 - 400 - 16);
  });

  it('行头被挤出视口下方时贴到下边距', () => {
    expect(thinkingCollapseScrollTop({ ...base, currentOffset: 900 })).toBe(1000 + 900 - 720 + 16);
  });

  it('结果落在可滚动范围内', () => {
    expect(thinkingCollapseScrollTop({ ...base, scrollTop: 0, currentOffset: -300 })).toBe(0);
    expect(
      thinkingCollapseScrollTop({ ...base, scrollTop: 2270, currentOffset: 700, offset: 0 })
    ).toBe(2280);
    // 内容比视口还短时底部就是 0
    expect(
      thinkingCollapseScrollTop({ ...base, pinned: true, scrollHeight: 500, clientHeight: 720 })
    ).toBe(0);
  });
});

describe('captureThinkingCollapseAnchor / findScrollContainer', () => {
  afterEach(() => vi.unstubAllGlobals());

  const mount = (html: string) => {
    const { window } = parseHTML(`<html><body>${html}</body></html>`);
    vi.stubGlobal('window', window);
    return window.document.body;
  };
  const rect = (top: number, bottom = top + 20) =>
    ({ top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top }) as DOMRect;

  it('沿祖先找 Virtuoso 的滚动容器', () => {
    const body = mount(
      '<div data-virtuoso-scroller><div><div id="row"><button>head</button></div></div></div>'
    );
    const scroller = body.querySelector('[data-virtuoso-scroller]') as HTMLElement;
    expect(findScrollContainer(body.querySelector('#row') as HTMLElement)).toBe(scroller);
  });

  it('没有滚动容器时不记锚点', () => {
    const body = mount('<div id="row"><button>head</button></div>');
    expect(findScrollContainer(body.querySelector('#row') as HTMLElement)).toBeNull();
    expect(captureThinkingCollapseAnchor(body.querySelector('#row') as HTMLElement)).toBeNull();
  });

  it('记下行头的视口偏移，并按离底距离判定贴底', () => {
    const body = mount(
      '<div data-virtuoso-scroller><div id="row"><button>head</button></div></div>'
    );
    const scroller = body.querySelector('[data-virtuoso-scroller]') as HTMLElement;
    const head = body.querySelector('button') as HTMLElement;
    Object.assign(scroller, { scrollTop: 900, scrollHeight: 3000, clientHeight: 720 });
    scroller.getBoundingClientRect = () => rect(100, 820);
    head.getBoundingClientRect = () => rect(340);

    expect(captureThinkingCollapseAnchor(body.querySelector('#row') as HTMLElement)).toEqual({
      scroller,
      offset: 240,
      pinned: false,
    });

    // 离底 40px 以内算贴底
    Object.assign(scroller, { scrollTop: 3000 - 720 - 40 });
    expect(captureThinkingCollapseAnchor(body.querySelector('#row') as HTMLElement)?.pinned).toBe(
      true
    );
    Object.assign(scroller, { scrollTop: 3000 - 720 - 41 });
    expect(captureThinkingCollapseAnchor(body.querySelector('#row') as HTMLElement)?.pinned).toBe(
      false
    );
  });
});
