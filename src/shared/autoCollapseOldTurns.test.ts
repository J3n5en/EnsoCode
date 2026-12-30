import { describe, expect, it } from 'vitest';
import {
  AUTO_COLLAPSE_OLD_TURNS_HOURS,
  autoCollapseOldTurnsCutoff,
  DEFAULT_AUTO_COLLAPSE_OLD_TURNS_HOURS,
  isAutoCollapseOldTurnsHours,
  normalizeAutoCollapseOldTurnsHours,
} from './autoCollapseOldTurns';

describe('autoCollapseOldTurns', () => {
  it('只提供约定的六档时长，默认 24 小时', () => {
    expect(AUTO_COLLAPSE_OLD_TURNS_HOURS).toEqual([1, 6, 24, 72, 168, 720]);
    expect(DEFAULT_AUTO_COLLAPSE_OLD_TURNS_HOURS).toBe(24);
  });

  it('合法选项原样保留，非法值回落默认', () => {
    for (const hours of AUTO_COLLAPSE_OLD_TURNS_HOURS) {
      expect(isAutoCollapseOldTurnsHours(hours)).toBe(true);
      expect(normalizeAutoCollapseOldTurnsHours(hours)).toBe(hours);
    }
    for (const invalid of [0, 2, 24.5, -1, '24', null, undefined, Number.NaN]) {
      expect(isAutoCollapseOldTurnsHours(invalid)).toBe(false);
      expect(normalizeAutoCollapseOldTurnsHours(invalid)).toBe(24);
    }
  });

  it('按打开时刻减去时限算出阈值', () => {
    const now = 1_700_000_000_000;
    expect(autoCollapseOldTurnsCutoff(now, 1)).toBe(now - 60 * 60 * 1000);
    expect(autoCollapseOldTurnsCutoff(now, 168)).toBe(now - 168 * 60 * 60 * 1000);
    expect(autoCollapseOldTurnsCutoff(now, 3)).toBe(now - 24 * 60 * 60 * 1000);
  });
});
