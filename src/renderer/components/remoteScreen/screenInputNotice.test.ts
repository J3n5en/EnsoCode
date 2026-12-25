import { describe, expect, it, vi } from 'vitest';
import { createInputRejectionNotice } from './screenInputNotice';

describe('createInputRejectionNotice', () => {
  it('reports a rejected action, but not a rejected hover', () => {
    const notify = vi.fn();
    const report = createInputRejectionNotice(notify, () => 0);
    report({ kind: 'move', fx: 0, fy: 0 }, undefined);
    expect(notify).not.toHaveBeenCalled();
    report({ kind: 'tap', fx: 0, fy: 0 }, 'sensitive-target');
    expect(notify.mock.calls).toEqual([['sensitive-target']]);
  });

  it('collapses a burst of the same rejection, and shows it again later or when the reason changes', () => {
    let now = 1_000;
    const notify = vi.fn();
    const report = createInputRejectionNotice(notify, () => now);
    const scroll = { kind: 'scroll', fx: 0, fy: 0, dx: 0, dy: 1 } as const;
    for (let i = 0; i < 20; i++) report(scroll, undefined);
    expect(notify).toHaveBeenCalledTimes(1);
    report(scroll, 'sensitive-target');
    expect(notify).toHaveBeenCalledTimes(2);
    now += 3_000;
    report(scroll, 'sensitive-target');
    expect(notify).toHaveBeenCalledTimes(3);
  });
});
