import { beforeEach, describe, expect, it } from 'vitest';
import { createScreenVideoRetry, type ScreenVideoRetry } from './screenVideoRetry';

describe('screen video retry', () => {
  let retry: ScreenVideoRetry;
  let now = 0;

  beforeEach(() => {
    retry = createScreenVideoRetry();
    now = 0;
  });

  /** 每秒看一次，到点就试，每次都失败；返回开始尝试的秒数 */
  function failFor(seconds: number, each?: (second: number) => void): number[] {
    const tries: number[] = [];
    for (let s = 0; s < seconds; s++) {
      now += 1_000;
      each?.(now / 1_000);
      if (!retry.due(now)) continue;
      tries.push(now / 1_000);
      retry.started(now);
      retry.ended(now);
    }
    return tries;
  }

  it('never asks before the first attempt or while one is running or playing', () => {
    expect(retry.due(1e9)).toBe(false);
    retry.started(0);
    expect(retry.due(1e9)).toBe(false);
    expect(retry.playing(1_000)).toBe(true);
    expect(retry.playing(1_100)).toBe(false);
    retry.trigger(2_000);
    expect(retry.due(1e9)).toBe(false);
  });

  it('backs off after each failure, then stops on its own', () => {
    retry.started(0);
    retry.ended(0);
    expect(failFor(3_600)).toEqual([2, 12, 42, 102, 222, 522]);
  });

  it('starts over when the network changes after it gave up', () => {
    retry.started(0);
    retry.ended(0);
    failFor(3_600);
    retry.trigger(now);
    expect(retry.due(now)).toBe(true);
  });

  it('does not wait for the running attempt to time out when the network changed under it', () => {
    retry.started(0);
    retry.trigger(1_000);
    expect(retry.due(2_000)).toBe(false);
    expect(retry.due(3_000)).toBe(true);
    retry.ended(3_000);
    expect(retry.due(3_000)).toBe(true);
    retry.started(3_000);
    expect(retry.due(10_000)).toBe(false);
  });

  it('holds a bounded pace on a network that keeps flapping', () => {
    retry.started(0);
    retry.ended(0);
    const tries = failFor(3_600, () => retry.trigger(now));
    for (const from of tries) {
      expect(tries.filter((at) => at >= from && at < from + 600).length).toBeLessThanOrEqual(12);
    }
    expect(tries[1] - tries[0]).toBeGreaterThanOrEqual(3);
  });

  it('keeps backing off when the video comes up and drops again at once', () => {
    const waits: number[] = [];
    for (let n = 0; n < 3; n++) {
      retry.started(now);
      retry.playing(now);
      retry.ended(now);
      const from = now;
      while (!retry.due(now)) now += 1_000;
      waits.push((now - from) / 1_000);
    }
    expect(waits).toEqual([2, 10, 30]);

    retry.started(now);
    retry.playing(now);
    now += 60_000;
    retry.ended(now);
    expect(retry.due(now + 2_000)).toBe(true);
  });

  it('forgets everything with the session', () => {
    retry.started(0);
    retry.ended(0);
    retry.reset();
    retry.trigger(0);
    retry.ended(0);
    expect(retry.due(1e9)).toBe(false);
  });
});
