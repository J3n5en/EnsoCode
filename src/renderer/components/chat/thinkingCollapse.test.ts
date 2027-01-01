import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TimelineItem } from '@/stores/sessions/timeline';
import {
  captureThinkingCollapseAnchor,
  findScrollContainer,
  settleThinkingCollapseAnchor,
  ThinkingToggleStore,
  thinkingCollapseScrollTop,
  thinkingToggleAtEpoch,
  thinkingToggleIds,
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

  it('行头原本就在视口里且靠近边缘时保持原偏移，不被推到 16px 边距', () => {
    expect(thinkingCollapseScrollTop({ ...base, offset: 4, currentOffset: 4 })).toBe(1000);
    expect(thinkingCollapseScrollTop({ ...base, offset: 716, currentOffset: 716 })).toBe(1000);
  });

  it('行头折叠后被挤出视口，也放回折叠前的位置', () => {
    expect(thinkingCollapseScrollTop({ ...base, currentOffset: -400 })).toBe(1000 - 400 - 200);
    expect(thinkingCollapseScrollTop({ ...base, currentOffset: 900 })).toBe(1000 + 900 - 200);
  });

  it('折叠前行头就在视口外时贴到最近的边距', () => {
    // 长块底部收起：行头在视口上方
    expect(thinkingCollapseScrollTop({ ...base, offset: -900, currentOffset: -900 })).toBe(
      1000 - 900 - 16
    );
    expect(thinkingCollapseScrollTop({ ...base, offset: 900, currentOffset: 900 })).toBe(
      1000 + 900 - 720 + 16
    );
  });

  it('落到位后再算一次不再挪动', () => {
    for (const offset of [-900, 5, 200, 900]) {
      const first = thinkingCollapseScrollTop({ ...base, offset, currentOffset: offset });
      const settled = offset + 1000 - first;
      expect(
        thinkingCollapseScrollTop({ ...base, offset, currentOffset: settled, scrollTop: first })
      ).toBe(first);
    }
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

describe('settleThinkingCollapseAnchor', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** 折叠已落定的时间线：行头在内容里的位置固定，视口位置只随 scrollTop 走 */
  const settle = (input: { offset: number; headTop: number; scrollTop: number }) => {
    const { window } = parseHTML(
      '<html><body><div data-virtuoso-scroller><div id="row"><button>head</button></div></div></body></html>'
    );
    vi.stubGlobal('window', window);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    const scroller = window.document.querySelector('[data-virtuoso-scroller]') as HTMLElement;
    const head = window.document.querySelector('button') as HTMLElement;
    let scrollTop = input.scrollTop;
    const writes: number[] = [];
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
        writes.push(value);
      },
    });
    Object.assign(scroller, { scrollHeight: 4000, clientHeight: 600 });
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600 }) as DOMRect;
    head.getBoundingClientRect = () =>
      ({ top: input.headTop - scrollTop, bottom: input.headTop - scrollTop + 24 }) as DOMRect;
    settleThinkingCollapseAnchor({ scroller, offset: input.offset, pinned: false }, head);
    for (let guard = 0; frames.length > 0 && guard < 100; guard++) frames.shift()?.(0);
    return { writes, headOffset: input.headTop - scrollTop };
  };

  it('长块底部收起：行头一次拉回视口上边距，之后每帧都不再挪', () => {
    // 用户滚到长思考块底部点收起，行头在视口上方 900px，下面还有大段内容
    const { writes, headOffset } = settle({ offset: -900, headTop: 600, scrollTop: 1500 });
    expect(headOffset).toBe(16);
    expect(writes).toEqual([584]);
  });

  it('行头原本在视口里、被上方内容收缩挤出去：一次放回折叠前的位置', () => {
    // 折叠前行头在 200，上方的块一起收起后它被挤到 -400
    const { writes, headOffset } = settle({ offset: 200, headTop: 600, scrollTop: 1000 });
    expect(headOffset).toBe(200);
    expect(writes).toEqual([400]);
  });

  it('整条时间线卸载后不再查找已不存在的行', () => {
    const { document } = parseHTML('<html><body><div><button>head</button></div></body></html>');
    const scroller = document.querySelector('div') as HTMLElement;
    const head = document.querySelector('button') as HTMLElement;
    const relocate = vi.fn(() => null);
    scroller.remove();
    settleThinkingCollapseAnchor({ scroller, offset: 0, pinned: false }, head, relocate);
    expect(relocate).not.toHaveBeenCalled();
  });

  it('被点的行被虚拟化收走又重建：找到新节点后仍放回原位', async () => {
    const { window } = parseHTML(
      '<html><body><div data-virtuoso-scroller><div id="row"><button>head</button></div></div></body></html>'
    );
    vi.stubGlobal('window', window);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    const runFrames = () => {
      for (const run of frames.splice(0)) run(0);
    };
    const scroller = window.document.querySelector('[data-virtuoso-scroller]') as HTMLElement;
    const row = window.document.querySelector('#row') as HTMLElement;
    Object.assign(scroller, { scrollTop: 1000, scrollHeight: 4000, clientHeight: 600 });
    scroller.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    const head = row.querySelector('button') as HTMLElement;
    head.remove();
    settleThinkingCollapseAnchor({ scroller, offset: 200, pinned: false }, head, () =>
      row.querySelector('button')
    );
    await vi.waitFor(() => expect(frames).not.toHaveLength(0));
    runFrames();
    expect(scroller.scrollTop).toBe(1000);

    const rebuilt = window.document.createElement('button') as unknown as HTMLElement;
    rebuilt.getBoundingClientRect = () => ({ top: 2000 - scroller.scrollTop }) as DOMRect;
    row.append(rebuilt);
    await vi.waitFor(() => {
      runFrames();
      expect(rebuilt.getBoundingClientRect().top).toBe(200);
    });
  });

  it('锚点行被虚拟化收走时回调 onMissing，kick 立即再触发，不误报 onSettled', () => {
    const { window } = parseHTML(
      '<html><body><div data-virtuoso-scroller><div id="row"><button>head</button></div></div></body></html>'
    );
    vi.stubGlobal('window', window);
    vi.stubGlobal('requestAnimationFrame', () => 0);
    const scroller = window.document.querySelector('[data-virtuoso-scroller]') as HTMLElement;
    const head = window.document.querySelector('button') as HTMLElement;
    Object.assign(scroller, { scrollTop: 0, scrollHeight: 4000, clientHeight: 600 });
    scroller.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    head.remove();
    const onMissing = vi.fn();
    const onSettled = vi.fn();
    const handle = settleThinkingCollapseAnchor(
      { scroller, offset: 0, pinned: false },
      head,
      () => null,
      { onMissing, onSettled }
    );
    expect(onMissing).toHaveBeenCalledTimes(1);
    expect(onSettled).not.toHaveBeenCalled();
    handle.kick();
    expect(onMissing).toHaveBeenCalledTimes(2);
    expect(onSettled).not.toHaveBeenCalled();
    handle();
  });

  it('键盘滚动键停止补偿，不再与用户键盘滚动抢位置', () => {
    const { window } = parseHTML(
      '<html><body><div data-virtuoso-scroller><div id="row"><button>head</button></div></div></body></html>'
    );
    vi.stubGlobal('window', window);
    vi.stubGlobal('requestAnimationFrame', () => 0);
    const scroller = window.document.querySelector('[data-virtuoso-scroller]') as HTMLElement;
    const head = window.document.querySelector('button') as HTMLElement;
    let scrollTop = 500;
    const writes: number[] = [];
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
        writes.push(value);
      },
    });
    Object.assign(scroller, { scrollHeight: 4000, clientHeight: 600 });
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600 }) as DOMRect;
    let headTop = 700;
    head.getBoundingClientRect = () =>
      ({ top: headTop - scrollTop, bottom: headTop - scrollTop + 24 }) as DOMRect;
    // 初始位置正好在锚点上，不产生写入
    const handle = settleThinkingCollapseAnchor(
      { scroller, offset: 200, pinned: false, clampOffscreen: false },
      head
    );
    expect(writes).toEqual([]);
    const event = new window.Event('keydown', { bubbles: true });
    Object.defineProperty(event, 'key', { value: 'PageUp' });
    scroller.dispatchEvent(event);
    headTop = 900;
    handle.kick();
    expect(writes).toEqual([]);
  });

  it('落位后连续两帧不再移动才回调一次 onSettled，kick 可立即再校准', async () => {
    const { window } = parseHTML(
      '<html><body><div data-virtuoso-scroller><div id="row"><button>head</button></div></div></body></html>'
    );
    vi.stubGlobal('window', window);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    const runFrames = () => {
      for (const run of frames.splice(0)) run(0);
    };
    const scroller = window.document.querySelector('[data-virtuoso-scroller]') as HTMLElement;
    const head = window.document.querySelector('button') as HTMLElement;
    let scrollTop = 0;
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    Object.assign(scroller, { scrollHeight: 4000, clientHeight: 600 });
    scroller.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    let contentTop = 500;
    head.getBoundingClientRect = () => ({ top: contentTop - scrollTop }) as DOMRect;
    const onSettled = vi.fn();
    const handle = settleThinkingCollapseAnchor(
      { scroller, offset: 100, pinned: false },
      head,
      undefined,
      { onSettled }
    );
    expect(scrollTop).toBe(400);
    expect(onSettled).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(frames).not.toHaveLength(0));
    runFrames();
    expect(onSettled).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(frames).not.toHaveLength(0));
    runFrames();
    expect(onSettled).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(frames).not.toHaveLength(0));
    runFrames();
    expect(onSettled).toHaveBeenCalledTimes(1);

    contentTop = 560;
    handle.kick();
    expect(scrollTop).toBe(460);
    handle();
  });
});

describe('ThinkingToggleStore', () => {
  it('按块身份读回手动展开态；没落过态的块返回 null（交给自动展开规则）', () => {
    const store = new ThinkingToggleStore();
    expect(store.get('1-0')).toBe(null);
    store.set('1-0', true);
    store.set('3-0', false);
    expect(store.get('1-0')).toBe(true);
    expect(store.get('3-0')).toBe(false);
  });

  it('只通知被改的那一块', () => {
    const store = new ThinkingToggleStore();
    const seen: string[] = [];
    store.subscribe('1-0', () => seen.push('1-0'));
    store.subscribe('3-0', () => seen.push('3-0'));
    store.set('1-0', true);
    expect(seen).toEqual(['1-0']);
    store.set('3-0', true);
    expect(seen).toEqual(['1-0', '3-0']);
  });

  it('退订之后不再收到通知', () => {
    const store = new ThinkingToggleStore();
    let calls = 0;
    const unsubscribe = store.subscribe('1-0', () => (calls += 1));
    store.set('1-0', true);
    unsubscribe();
    store.set('1-0', false);
    expect(calls).toBe(1);
  });

  it('收起全部之后再滚出滚回：残留的手动展开态一律读成收起', () => {
    const store = new ThinkingToggleStore();
    // 行已经不在渲染范围内（没有订阅者）时用户点了「收起全部」
    store.set('1-0', true);
    store.collapseAll();
    expect(store.get('1-0')).toBe(false);
  });

  it('收起全部把正挂着的行记成收起并逐个通知', () => {
    const store = new ThinkingToggleStore();
    const seen: string[] = [];
    store.subscribe('1-0', () => seen.push('1-0'));
    store.subscribe('3-0', () => seen.push('3-0'));
    store.set('1-0', true);
    seen.length = 0;
    store.collapseAll();
    expect(seen.sort()).toEqual(['1-0', '3-0']);
    expect(store.get('1-0')).toBe(false);
    expect(store.get('3-0')).toBe(false);
  });

  it('批量收起之后用户重新手动展开，以新的手动状态为准', () => {
    const store = new ThinkingToggleStore();
    store.set('1-0', true);
    store.collapseAll();
    store.set('1-0', true);
    expect(store.get('1-0')).toBe(true);
  });
});

describe('thinkingToggleIds', () => {
  const user = (key: string, turnId?: string): TimelineItem =>
    ({ kind: 'user', key, text: 'q', images: [], ...(turnId ? { turnId } : {}) }) as TimelineItem;
  const think = (key: string): TimelineItem => ({
    kind: 'thinking',
    key,
    text: 't',
    streaming: false,
    durationMs: null,
  });

  it('同一块换了行 key 身份不变，接手旧 key 的别的块身份不同', () => {
    const before = thinkingToggleIds([user('prior-0-0', 'g3'), think('prior-0-1-0')]);
    const after = thinkingToggleIds([
      user('prior-0-0', 'g2'),
      think('prior-0-1-0'),
      user('prior-2-0', 'g3'),
      think('prior-2-1-0'),
    ]);
    expect(after.get('prior-2-1-0')).toBe(before.get('prior-0-1-0'));
    expect(after.get('prior-0-1-0')).not.toBe(before.get('prior-0-1-0'));
  });

  it('同轮多块按顺序区分，组内的思考行也算进所属轮次', () => {
    const ids = thinkingToggleIds([
      user('0', 'u1'),
      think('1-0'),
      {
        kind: 'tool-group',
        key: 'g',
        count: 1,
        children: [think('1-2')],
      } as unknown as TimelineItem,
    ]);
    expect(new Set([ids.get('1-0'), ids.get('1-2')]).size).toBe(2);
  });

  it('没有所属用户行时退回行 key；空时间线没有身份', () => {
    expect(thinkingToggleIds([think('5-0')]).get('5-0')).toBe('5-0');
    expect(thinkingToggleIds([]).size).toBe(0);
  });
});
