import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SUBAGENT_REQUEST_BUDGET,
  effectiveSubagentRequestBudget,
  normalizeSubagentRequestBudget,
  parseSubagentRequestBudget,
} from './subagentRequestBudget';

describe('subagentRequestBudget', () => {
  it('默认 200，与原先写死的软上限一致', () => {
    expect(DEFAULT_SUBAGENT_REQUEST_BUDGET).toBe(200);
    expect(normalizeSubagentRequestBudget(undefined)).toBe(200);
    expect(normalizeSubagentRequestBudget(null)).toBe(200);
  });

  it('只接受非负整数，0 是合法的关闭值', () => {
    expect(parseSubagentRequestBudget(0)).toBe(0);
    expect(parseSubagentRequestBudget(200)).toBe(200);
    expect(parseSubagentRequestBudget(600)).toBe(600);
    expect(parseSubagentRequestBudget(-1)).toBeNull();
    expect(parseSubagentRequestBudget(1.5)).toBeNull();
    expect(parseSubagentRequestBudget('200')).toBeNull();
    expect(parseSubagentRequestBudget(true)).toBeNull();
    expect(parseSubagentRequestBudget(Number.NaN)).toBeNull();
    expect(parseSubagentRequestBudget(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('设置里的脏值回落默认 200，不降级成关闭', () => {
    expect(normalizeSubagentRequestBudget(-5)).toBe(200);
    expect(normalizeSubagentRequestBudget('x')).toBe(200);
    expect(normalizeSubagentRequestBudget(0)).toBe(0);
    expect(normalizeSubagentRequestBudget(60)).toBe(60);
  });

  it('全局 0 关闭一切：类型覆盖也不能打开', () => {
    expect(effectiveSubagentRequestBudget(0, 600)).toBe(0);
  });

  it('类型声明了就用类型的值，没声明或不合法就用全局值', () => {
    expect(effectiveSubagentRequestBudget(200, 600)).toBe(600);
    expect(effectiveSubagentRequestBudget(200, undefined)).toBe(200);
    expect(effectiveSubagentRequestBudget(200, 0)).toBe(0);
    expect(effectiveSubagentRequestBudget(200, -3)).toBe(200);
    expect(effectiveSubagentRequestBudget(200, 1.5)).toBe(200);
    expect(effectiveSubagentRequestBudget(200, '600')).toBe(200);
  });
});
