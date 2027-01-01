import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TURN_COLLAPSE_RETENTION_DAYS,
  isTurnCollapseRetentionDays,
  normalizeTurnCollapseRetentionDays,
  TURN_COLLAPSE_RETENTION_DAYS,
  turnCollapseRetentionMs,
} from './turnCollapseRetention';

describe('turnCollapseRetention', () => {
  it('只接受预设天数，非法值回落默认 30 天', () => {
    expect(TURN_COLLAPSE_RETENTION_DAYS).toEqual([1, 7, 30, 0]);
    expect(DEFAULT_TURN_COLLAPSE_RETENTION_DAYS).toBe(30);
    expect(isTurnCollapseRetentionDays(1)).toBe(true);
    expect(isTurnCollapseRetentionDays(7)).toBe(true);
    expect(isTurnCollapseRetentionDays(30)).toBe(true);
    expect(isTurnCollapseRetentionDays(0)).toBe(true);
    expect(isTurnCollapseRetentionDays(2)).toBe(false);
    expect(isTurnCollapseRetentionDays('7')).toBe(false);
    expect(isTurnCollapseRetentionDays(undefined)).toBe(false);
    expect(normalizeTurnCollapseRetentionDays(999)).toBe(30);
    expect(normalizeTurnCollapseRetentionDays(7)).toBe(7);
  });

  it('0 表示永不过期，其余换算为毫秒', () => {
    expect(turnCollapseRetentionMs(0)).toBeNull();
    expect(turnCollapseRetentionMs(1)).toBe(24 * 60 * 60 * 1000);
    expect(turnCollapseRetentionMs(7)).toBe(7 * 24 * 60 * 60 * 1000);
    expect(turnCollapseRetentionMs(999)).toBe(30 * 24 * 60 * 60 * 1000);
  });
});
