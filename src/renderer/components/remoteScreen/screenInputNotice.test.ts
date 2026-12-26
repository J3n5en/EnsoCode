import { describe, expect, it, vi } from 'vitest';
import { createInputRejectionNotice } from './screenInputNotice';

const scroll = { kind: 'scroll', fx: 0, fy: 0, dx: 0, dy: 1 } as const;

describe('createInputRejectionNotice', () => {
  it('reports a rejected action, but not a rejected hover', () => {
    const notify = vi.fn();
    const report = createInputRejectionNotice(notify, () => 0);
    report({ kind: 'move', fx: 0, fy: 0 }, undefined);
    expect(notify).not.toHaveBeenCalled();
    report({ kind: 'tap', fx: 0, fy: 0 }, 'sensitive-target');
    expect(notify.mock.calls).toEqual([['sensitive-target']]);
  });

  it('shows one notice while the same failure keeps happening, and again after a pause', () => {
    let now = 1_000;
    const notify = vi.fn();
    const report = createInputRejectionNotice(notify, () => now);
    for (let i = 0; i < 20; i++) {
      report(scroll, 'accessibility');
      now += 4_000;
    }
    expect(notify).toHaveBeenCalledTimes(1);
    now += 10_000;
    report(scroll, 'accessibility');
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('shows a new reason at once, without repeating when two reasons alternate', () => {
    const notify = vi.fn();
    const report = createInputRejectionNotice(notify, () => 0);
    for (let i = 0; i < 5; i++) {
      report(scroll, undefined);
      report(scroll, 'sensitive-target');
    }
    expect(notify.mock.calls).toEqual([[undefined], ['sensitive-target']]);
  });
});
