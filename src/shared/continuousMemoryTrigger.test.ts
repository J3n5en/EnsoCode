import { describe, expect, it } from 'vitest';
import {
  continuousMemoryThreshold,
  DEFAULT_CONTINUOUS_MEMORY_TRIGGER,
  normalizeContinuousMemoryTrigger,
  parseContinuousMemoryTrigger,
} from './continuousMemoryTrigger';
import { parseAgentCommand } from './types/agent';

describe('continuousMemoryTrigger', () => {
  it('默认按窗口 50%，固定阈值保留上游的 81000', () => {
    expect(DEFAULT_CONTINUOUS_MEMORY_TRIGGER).toEqual({
      mode: 'ratio',
      ratio: 0.5,
      tokens: 81_000,
    });
    expect(continuousMemoryThreshold(DEFAULT_CONTINUOUS_MEMORY_TRIGGER, 1_000_000)).toBe(500_000);
    expect(continuousMemoryThreshold(DEFAULT_CONTINUOUS_MEMORY_TRIGGER, 200_000)).toBe(100_000);
  });

  it('窗口未知或固定模式时用固定阈值', () => {
    expect(continuousMemoryThreshold(DEFAULT_CONTINUOUS_MEMORY_TRIGGER, undefined)).toBe(81_000);
    expect(continuousMemoryThreshold(DEFAULT_CONTINUOUS_MEMORY_TRIGGER, 0)).toBe(81_000);
    expect(
      continuousMemoryThreshold({ mode: 'calibrated', ratio: 0.5, tokens: 90_000 }, 1_000_000)
    ).toBe(90_000);
  });

  it('严格解析拒绝越界比例、非整数阈值和多余字段', () => {
    const ok = { mode: 'calibrated', ratio: 0.3, tokens: 50_000 };
    expect(parseContinuousMemoryTrigger(ok)).toEqual(ok);
    for (const bad of [
      { ...ok, ratio: 0 },
      { ...ok, ratio: 1 },
      { ...ok, ratio: Number.NaN },
      { ...ok, tokens: 1.5 },
      { ...ok, tokens: 0 },
      { ...ok, mode: 'auto' },
      { ...ok, extra: true },
      { mode: 'ratio', ratio: 0.5 },
      null,
      [],
    ]) {
      expect(parseContinuousMemoryTrigger(bad)).toBeNull();
    }
  });

  it('宽松读取逐项回落默认值', () => {
    expect(normalizeContinuousMemoryTrigger(undefined)).toEqual(DEFAULT_CONTINUOUS_MEMORY_TRIGGER);
    expect(normalizeContinuousMemoryTrigger({ mode: 'calibrated', ratio: 5 })).toEqual({
      mode: 'calibrated',
      ratio: 0.5,
      tokens: 81_000,
    });
  });

  it('worker 命令只收合法的触发点', () => {
    const trigger = { mode: 'ratio', ratio: 0.6, tokens: 81_000 };
    expect(parseAgentCommand({ type: 'set-continuous-memory-trigger', trigger })).toEqual({
      type: 'set-continuous-memory-trigger',
      trigger,
    });
    expect(
      parseAgentCommand({
        type: 'set-continuous-memory-trigger',
        trigger: { ...trigger, ratio: 2 },
      })
    ).toBeNull();
    expect(parseAgentCommand({ type: 'set-continuous-memory-trigger' })).toBeNull();
  });
});
