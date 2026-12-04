import { describe, expect, it } from 'vitest';
import { moveSecretaryId } from './secretaryOrder';

describe('moveSecretaryId', () => {
  const ids = ['default', 's-a', 's-b', 's-c'];

  it('往下拖：落到目标当前的位置', () => {
    expect(moveSecretaryId(ids, 'default', 's-b')).toEqual(['s-a', 's-b', 'default', 's-c']);
  });

  it('往上拖：落到目标当前的位置', () => {
    expect(moveSecretaryId(ids, 's-c', 's-a')).toEqual(['default', 's-c', 's-a', 's-b']);
  });

  it('任一 id 不在 → 原样', () => {
    expect(moveSecretaryId(ids, 's-x', 's-a')).toEqual(ids);
    expect(moveSecretaryId(ids, 's-a', 's-x')).toEqual(ids);
  });

  it('拖到自身 → 原样', () => {
    expect(moveSecretaryId(ids, 's-a', 's-a')).toEqual(ids);
  });

  it('不修改入参，返回新数组', () => {
    const input = [...ids];
    const result = moveSecretaryId(input, 'default', 's-c');
    expect(input).toEqual(ids);
    expect(result).not.toBe(input);
    expect(moveSecretaryId(input, 's-a', 's-a')).not.toBe(input);
  });
});
