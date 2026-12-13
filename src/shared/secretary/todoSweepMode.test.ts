import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TODO_SWEEP_MODE,
  isTodoSweepMode,
  sweepActionFor,
  sweepModeForManual,
  todoSweepEnabled,
  todoSweepModeOf,
} from './todoSweepMode';

describe('todo sweep mode', () => {
  it('缺省是 auto，旧档案不加字段也不改行为', () => {
    expect(DEFAULT_TODO_SWEEP_MODE).toBe('auto');
    expect(todoSweepModeOf(null)).toBe('auto');
    expect(todoSweepModeOf(undefined)).toBe('auto');
    expect(todoSweepModeOf({})).toBe('auto');
    expect(todoSweepModeOf({ todoSweepMode: 'notify' })).toBe('notify');
  });

  it('off 不跑，auto 与 notify 都跑', () => {
    expect(todoSweepEnabled('off')).toBe(false);
    expect(todoSweepEnabled('auto')).toBe(true);
    expect(todoSweepEnabled('notify')).toBe(true);
  });

  it('只有三档名字算合法值', () => {
    expect(isTodoSweepMode('auto')).toBe(true);
    expect(isTodoSweepMode('notify')).toBe(true);
    expect(isTodoSweepMode('off')).toBe(true);
    expect(isTodoSweepMode('silent')).toBe(false);
    expect(isTodoSweepMode(undefined)).toBe(false);
  });

  it('auto 档只自动派发已触发 / 已到点，长期未动只提示', () => {
    expect(sweepActionFor('fired', 'auto')).toBe('dispatch');
    expect(sweepActionFor('overdue', 'auto')).toBe('dispatch');
    expect(sweepActionFor('idle', 'auto')).toBe('notify');
  });

  it('notify 档一律只提示，off 档没有动作', () => {
    for (const reason of ['fired', 'overdue', 'idle'] as const) {
      expect(sweepActionFor(reason, 'notify')).toBe('notify');
      expect(sweepActionFor(reason, 'off')).toBeNull();
    }
  });

  it('手动巡检在 off 档按 notify 跑，不偷偷派活', () => {
    expect(sweepModeForManual('off')).toBe('notify');
    expect(sweepModeForManual('auto')).toBe('auto');
    expect(sweepModeForManual('notify')).toBe('notify');
  });
});
