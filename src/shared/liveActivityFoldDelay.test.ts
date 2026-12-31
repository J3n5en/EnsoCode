import { describe, expect, it } from 'vitest';
import { liveActivityFoldDelayMs, liveActivityFoldDelaySec } from './liveActivityFoldDelay';

describe('liveActivityFoldDelaySec', () => {
  it('缺省与 0 表示立即折叠，保留已有等待值，非法值收窄到 0–60', () => {
    expect(liveActivityFoldDelaySec(undefined)).toBe(0);
    expect(liveActivityFoldDelaySec(5.5)).toBe(0);
    expect(liveActivityFoldDelaySec(-1)).toBe(0);
    expect(liveActivityFoldDelaySec(0)).toBe(0);
    expect(liveActivityFoldDelaySec(99)).toBe(60);
    expect(liveActivityFoldDelaySec(2)).toBe(2);
  });

  it('毫秒按收窄后的秒数换算', () => {
    expect(liveActivityFoldDelayMs(undefined)).toBe(0);
    expect(liveActivityFoldDelayMs(2)).toBe(2_000);
  });
});
