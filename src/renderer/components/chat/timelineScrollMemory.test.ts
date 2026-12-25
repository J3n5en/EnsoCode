import { beforeEach, describe, expect, it } from 'vitest';
import {
  captureScrollAnchor,
  clearTimelineScrollMemory,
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
});
