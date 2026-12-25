import { describe, expect, it } from 'vitest';
import { pickReviewModel } from './pickReviewModel';

const providers = [
  { id: 'empty', models: [] },
  { id: 'cursor', models: [{ id: 'claude-opus-5-5' }] },
  { id: 'gateway', models: [{ id: 'max/claude-opus-5-5' }, { id: 'sub/claude-opus-5-6' }] },
];
const mostUsed = [{ model: 'claude-opus-5-5' }];
const usual = { providerId: 'gateway', modelId: 'sub/claude-opus-5-6' };

describe('pickReviewModel', () => {
  it('uses the everyday default, not another provider that has a same-named model', () => {
    expect(pickReviewModel(providers, [null, usual], mostUsed)).toEqual(usual);
  });

  it('lets a manual pick win, and ignores picks that no longer exist', () => {
    const picked = { providerId: 'cursor', modelId: 'claude-opus-5-5' };
    expect(pickReviewModel(providers, [picked, usual], mostUsed)).toEqual(picked);
    const gone = { providerId: 'gateway', modelId: 'removed' };
    expect(pickReviewModel(providers, [gone, usual], mostUsed)).toEqual(usual);
  });

  it('falls back to the most used, then to any model, then to nothing', () => {
    expect(pickReviewModel(providers, [null], mostUsed)?.providerId).toBe('cursor');
    expect(pickReviewModel(providers, [undefined])).toEqual({
      providerId: 'cursor',
      modelId: 'claude-opus-5-5',
    });
    expect(pickReviewModel([], [usual], mostUsed)).toBeNull();
  });
});
