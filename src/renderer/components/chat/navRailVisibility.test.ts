import { describe, expect, it } from 'vitest';
import { navRailEnabled, navRailSideOf } from './navRailVisibility';

describe('navRailEnabled', () => {
  it('左侧或右侧且至少两轮时显示，铺满宽度也不再隐藏', () => {
    expect(navRailEnabled('left', 2)).toBe(true);
    expect(navRailEnabled('right', 2)).toBe(true);
    expect(navRailEnabled('left', 8)).toBe(true);
    expect(navRailEnabled('right', 8)).toBe(true);
  });

  it('不足两轮时没有可跳目标', () => {
    expect(navRailEnabled('left', 1)).toBe(false);
    expect(navRailEnabled('right', 1)).toBe(false);
    expect(navRailEnabled('left', 0)).toBe(false);
  });

  it('关闭后即使有多轮也不显示', () => {
    expect(navRailEnabled('off', 8)).toBe(false);
  });
});

describe('navRailSideOf', () => {
  it('缺省和脏值都回到左边', () => {
    expect(navRailSideOf(undefined)).toBe('left');
    expect(navRailSideOf('nope')).toBe('left');
    expect(navRailSideOf('right')).toBe('right');
    expect(navRailSideOf('off')).toBe('off');
  });
});
