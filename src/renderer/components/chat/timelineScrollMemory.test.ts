import { beforeEach, describe, expect, it } from 'vitest';
import {
  captureScrollAnchor,
  captureScrollAnchors,
  clearTimelineScrollMemory,
  pickExistingScrollAnchor,
  pickScrollAnchor,
  readTimelineScrollState,
  scrollTopForAnchor,
  writeTimelineScrollState,
} from './timelineScrollMemory';

function row(key: string, top: number, height: number) {
  return {
    getAttribute: (name: string) => (name === 'data-nav-key' ? key : null),
    getBoundingClientRect: () => ({ top, bottom: top + height }),
  };
}

beforeEach(() => {
  clearTimelineScrollMemory();
});

describe('timelineScrollMemory', () => {
  it('pickScrollAnchor 取视口顶部第一条未完全滚出的行', () => {
    const rows = [
      { key: 'a', top: -80, bottom: 20 },
      { key: 'b', top: 20, bottom: 120 },
    ];
    expect(pickScrollAnchor(rows, 0)).toEqual({ key: 'a', offset: -80 });
    expect(pickScrollAnchor(rows, 30)).toEqual({ key: 'b', offset: -10 });
    expect(pickScrollAnchor([{ key: 'x', top: -200, bottom: -10 }], 0)).toBeNull();
  });

  it('read/write 按会话键保存并 clear 清空', () => {
    expect(readTimelineScrollState('a')).toBeUndefined();
    writeTimelineScrollState('a', { atBottom: true });
    expect(readTimelineScrollState('a')).toEqual({ atBottom: true });
    writeTimelineScrollState(undefined, { atBottom: true });
    expect(readTimelineScrollState(undefined)).toBeUndefined();
    clearTimelineScrollMemory();
    expect(readTimelineScrollState('a')).toBeUndefined();
  });

  it('captureScrollAnchor / scrollTopForAnchor 用 DOM 行位置换算', () => {
    const rows = [row('a', -80, 100), row('b', 20, 100)];
    const scroller = {
      scrollTop: 500,
      getBoundingClientRect: () => ({ top: 0 }),
      querySelectorAll: () => rows,
    } as unknown as HTMLElement;
    expect(captureScrollAnchor(scroller)).toEqual({ key: 'a', offset: -80 });
    expect(scrollTopForAnchor(scroller, { key: 'b', offset: 20 })).toBe(500);
    expect(scrollTopForAnchor(scroller, { key: 'a', offset: -100 })).toBe(520);
    expect(scrollTopForAnchor(scroller, { key: 'missing', offset: 0 })).toBeNull();
  });

  it('captureScrollAnchors 按顺序收集可见行，pickExistingScrollAnchor 取第一个仍存在的', () => {
    const rows = [
      row('hidden', -200, 100),
      row('a', -80, 100),
      row('b', 20, 100),
      row('c', 120, 100),
    ];
    const scroller = {
      getBoundingClientRect: () => ({ top: 0 }),
      querySelectorAll: () => rows,
    } as unknown as HTMLElement;
    expect(captureScrollAnchors(scroller)).toEqual([
      { key: 'a', offset: -80 },
      { key: 'b', offset: 20 },
      { key: 'c', offset: 120 },
    ]);
    const folded = new Map([
      ['b', 3],
      ['c', 4],
    ]);
    expect(
      pickExistingScrollAnchor(
        [null, { key: 'a', offset: -80 }, { key: 'c', offset: 120 }],
        (key) => folded.get(key) ?? -1
      )
    ).toEqual({ anchor: { key: 'c', offset: 120 }, index: 4 });
    expect(pickExistingScrollAnchor([{ key: 'a', offset: 0 }], () => -1)).toBeNull();
  });
});
