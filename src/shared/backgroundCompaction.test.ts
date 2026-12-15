import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BACKGROUND_COMPACTION,
  MAX_BACKGROUND_COMPACTION_RATIO,
  MIN_BACKGROUND_COMPACTION_RATIO,
  normalizeBackgroundCompaction,
  parseBackgroundCompaction,
} from './backgroundCompaction';
import { parseAgentCommand } from './types/agent';

describe('backgroundCompaction', () => {
  it('默认关闭，阈值的 65%', () => {
    expect(DEFAULT_BACKGROUND_COMPACTION).toEqual({ enabled: false, ratio: 0.65 });
    expect([MIN_BACKGROUND_COMPACTION_RATIO, MAX_BACKGROUND_COMPACTION_RATIO]).toEqual([0.5, 0.9]);
  });

  it('严格解析接受边界值，拒绝越界、非布尔和多余或缺失的字段', () => {
    expect(parseBackgroundCompaction({ enabled: true, ratio: 0.5 })).toEqual({
      enabled: true,
      ratio: 0.5,
    });
    expect(parseBackgroundCompaction({ ratio: 0.9, enabled: false })).toEqual({
      enabled: false,
      ratio: 0.9,
    });
    for (const bad of [
      { enabled: true, ratio: 0.49 },
      { enabled: true, ratio: 0.91 },
      { enabled: true, ratio: Number.NaN },
      { enabled: true, ratio: '0.7' },
      { enabled: 'true', ratio: 0.7 },
      { enabled: true },
      { enabled: true, ratio: 0.7, extra: 1 },
      [true, 0.7],
      null,
      undefined,
    ]) {
      expect(parseBackgroundCompaction(bad)).toBeNull();
    }
  });

  it('宽松读取逐项回落默认值', () => {
    expect(normalizeBackgroundCompaction(undefined)).toEqual(DEFAULT_BACKGROUND_COMPACTION);
    expect(normalizeBackgroundCompaction({ enabled: true, ratio: 2 })).toEqual({
      enabled: true,
      ratio: 0.65,
    });
    expect(normalizeBackgroundCompaction({ enabled: 1, ratio: 0.8, extra: true })).toEqual({
      enabled: false,
      ratio: 0.8,
    });
  });

  it('set-background-compaction 命令只收合法设置', () => {
    const settings = { enabled: true, ratio: 0.7 };
    expect(parseAgentCommand({ type: 'set-background-compaction', settings })).toEqual({
      type: 'set-background-compaction',
      settings,
    });
    expect(
      parseAgentCommand({
        type: 'set-background-compaction',
        settings: { enabled: true, ratio: 1 },
      })
    ).toBeNull();
    expect(parseAgentCommand({ type: 'set-background-compaction', settings, extra: 1 })).toBeNull();
    expect(parseAgentCommand({ type: 'set-background-compaction' })).toBeNull();
  });
});
