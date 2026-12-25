import { describe, expect, it } from 'vitest';
import {
  computeCompactionThreshold,
  DEFAULT_BACKGROUND_COMPACTION,
  MAX_BACKGROUND_COMPACTION_RATIO,
  MAX_COMPACTION_OUTPUT_RESERVE,
  MIN_BACKGROUND_COMPACTION_RATIO,
  normalizeBackgroundCompaction,
  parseBackgroundCompaction,
} from './backgroundCompaction';
import { parseAgentCommand } from './types/agent';

describe('backgroundCompaction', () => {
  it('默认关闭，阈值的 65%，不用 Claude 原生压缩', () => {
    expect(DEFAULT_BACKGROUND_COMPACTION).toEqual({
      enabled: false,
      ratio: 0.65,
      claudeNative: false,
    });
    expect([MIN_BACKGROUND_COMPACTION_RATIO, MAX_BACKGROUND_COMPACTION_RATIO]).toEqual([0.5, 0.9]);
  });

  it('严格解析接受边界值，拒绝越界、非布尔和多余或缺失的字段', () => {
    expect(parseBackgroundCompaction({ enabled: true, ratio: 0.5 })).toEqual({
      enabled: true,
      ratio: 0.5,
      claudeNative: false,
    });
    expect(parseBackgroundCompaction({ ratio: 0.9, enabled: false, claudeNative: true })).toEqual({
      enabled: false,
      ratio: 0.9,
      claudeNative: true,
    });
    for (const bad of [
      { enabled: true, ratio: 0.49 },
      { enabled: true, ratio: 0.91 },
      { enabled: true, ratio: Number.NaN },
      { enabled: true, ratio: '0.7' },
      { enabled: 'true', ratio: 0.7 },
      { enabled: true },
      { enabled: true, ratio: 0.7, extra: 1 },
      { enabled: true, ratio: 0.7, claudeNative: 'true' },
      { enabled: true, ratio: 0.7, claudeNative: undefined },
      { enabled: true, ratio: 0.7, claudeNative: false, extra: 1 },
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
      claudeNative: false,
    });
    expect(normalizeBackgroundCompaction({ enabled: 1, ratio: 0.8, extra: true })).toEqual({
      enabled: false,
      ratio: 0.8,
      claudeNative: false,
    });
    expect(
      normalizeBackgroundCompaction({ enabled: true, ratio: 0.8, claudeNative: true })
    ).toEqual({ enabled: true, ratio: 0.8, claudeNative: true });
    expect(normalizeBackgroundCompaction({ claudeNative: 'yes' }).claudeNative).toBe(false);
  });

  it('set-background-compaction 命令只收合法设置', () => {
    const settings = { enabled: true, ratio: 0.7, claudeNative: true };
    expect(parseAgentCommand({ type: 'set-background-compaction', settings })).toEqual({
      type: 'set-background-compaction',
      settings,
    });
    expect(
      parseAgentCommand({
        type: 'set-background-compaction',
        settings: { enabled: true, ratio: 0.7 },
      })
    ).toEqual({
      type: 'set-background-compaction',
      settings: { enabled: true, ratio: 0.7, claudeNative: false },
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

  it('computeCompactionThreshold 按 min(window * ratio, window - min(reserve, 32k)) 计算', () => {
    expect(MAX_COMPACTION_OUTPUT_RESERVE).toBe(32_768);
    expect(computeCompactionThreshold(200_000, 0.85, 65_536)).toBe(167_232);
    expect(computeCompactionThreshold(1_000_000, 0.85, 32_768)).toBe(850_000);
    expect(computeCompactionThreshold(64_000, 0.85, 16_384)).toBe(47_616);
    expect(computeCompactionThreshold(0, 0.85)).toBe(0);
  });
});
