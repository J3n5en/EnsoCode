import { describe, expect, it } from 'vitest';
import { directClearlyFaster, shouldPreferRelay } from './rttPrefer';

describe('shouldPreferRelay', () => {
  it('直连明显更慢时回退中继', () => {
    expect(shouldPreferRelay(120, 40)).toBe(true);
    expect(shouldPreferRelay(80, 20)).toBe(true);
  });

  it('差距在噪声范围内仍走直连', () => {
    expect(shouldPreferRelay(55, 50)).toBe(false);
    expect(shouldPreferRelay(70, 50)).toBe(false);
    expect(shouldPreferRelay(40, 40)).toBe(false);
    expect(shouldPreferRelay(20, 80)).toBe(false);
  });

  it('脏输入不回退', () => {
    expect(shouldPreferRelay(Number.NaN, 40)).toBe(false);
    expect(shouldPreferRelay(120, Number.POSITIVE_INFINITY)).toBe(false);
    expect(shouldPreferRelay(-1, 40)).toBe(false);
    expect(shouldPreferRelay(120, -5)).toBe(false);
  });
});

describe('directClearlyFaster', () => {
  it('直连远快于中继才免测速', () => {
    expect(directClearlyFaster(17, 120)).toBe(true);
    expect(directClearlyFaster(0, 40)).toBe(true);
  });

  it('差距不够大（绝对差或倍数任一不满足）仍要测速', () => {
    expect(directClearlyFaster(60, 100)).toBe(false);
    expect(directClearlyFaster(10, 45)).toBe(false);
    expect(directClearlyFaster(80, 80)).toBe(false);
  });

  it('缺样本或脏输入不免测速', () => {
    expect(directClearlyFaster(null, 120)).toBe(false);
    expect(directClearlyFaster(17, null)).toBe(false);
    expect(directClearlyFaster(Number.NaN, 120)).toBe(false);
    expect(directClearlyFaster(17, Number.POSITIVE_INFINITY)).toBe(false);
    expect(directClearlyFaster(-1, 120)).toBe(false);
  });
});
