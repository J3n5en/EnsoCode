import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createScreenMoveSender } from './screenMoveSender';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it('goes back to full speed after a dropped session left moves unanswered', async () => {
  const sent: number[] = [];
  const sender = createScreenMoveSender((point) => {
    sent.push(point.fx);
    return new Promise(() => {});
  });
  const drag = async (count: number) => {
    sent.length = 0;
    for (let i = 1; i <= count; i += 1) {
      sender.push({ fx: i, fy: 0 });
      await vi.advanceTimersByTimeAsync(16);
    }
    return sent.length;
  };
  expect(await drag(30)).toBeLessThan(20);
  sender.cancel();
  await vi.advanceTimersByTimeAsync(100);
  expect(await drag(8)).toBe(8);
});
