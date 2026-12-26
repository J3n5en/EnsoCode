import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createScreenScrollSender, type ScrollDelta } from './screenScrollSender';

const at = (dy: number, dx = 0): ScrollDelta => ({ fx: 0.5, fy: 0.5, dx, dy });

describe('createScreenScrollSender', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the first distance right away instead of holding it for a timer', () => {
    const send = vi.fn(async () => undefined);
    const sender = createScreenScrollSender(send);

    sender.push(at(30));

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(at(30));
  });

  it('merges everything the finger moves within one frame into one send', async () => {
    const send = vi.fn<(delta: ScrollDelta) => Promise<void>>(async () => undefined);
    const sender = createScreenScrollSender(send);

    sender.push(at(10));
    sender.push(at(12));
    sender.push(at(8));
    expect(send).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(16);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toEqual(at(20));
  });

  it('sends what is still pending as soon as flush is called', () => {
    const send = vi.fn<(delta: ScrollDelta) => Promise<void>>(async () => undefined);
    const sender = createScreenScrollSender(send);

    sender.push(at(10));
    sender.push(at(14));
    sender.flush();

    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toEqual(at(14));
  });

  it('drops what was not sent yet when the gesture is cancelled', async () => {
    const send = vi.fn(async () => undefined);
    const sender = createScreenScrollSender(send);

    sender.push(at(10));
    sender.push(at(14));
    sender.cancel();
    await vi.advanceTimersByTimeAsync(100);

    expect(send).toHaveBeenCalledTimes(1);
  });

  it('waits longer between sends while the host has not answered', async () => {
    const send = vi.fn(() => new Promise<void>(() => undefined));
    const sender = createScreenScrollSender(send);

    sender.push(at(1));
    for (let i = 0; i < 3; i += 1) {
      await vi.advanceTimersByTimeAsync(16);
      sender.push(at(1));
    }
    await vi.advanceTimersByTimeAsync(16);
    expect(send).toHaveBeenCalledTimes(4);

    // 四条都没回音：下一段不再一帧就发
    sender.push(at(1));
    await vi.advanceTimersByTimeAsync(16);
    expect(send).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(29);
    expect(send).toHaveBeenCalledTimes(5);
  });

  it('goes back to a frame right after the host answers', async () => {
    const releases: Array<() => void> = [];
    const send = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releases.push(resolve);
        })
    );
    const sender = createScreenScrollSender(send);

    sender.push(at(1));
    for (let i = 0; i < 3; i += 1) {
      await vi.advanceTimersByTimeAsync(16);
      sender.push(at(1));
    }
    await vi.advanceTimersByTimeAsync(16);
    sender.push(at(1));
    await vi.advanceTimersByTimeAsync(16);
    expect(send).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(29);
    expect(send).toHaveBeenCalledTimes(5);

    for (const release of releases) release();
    await vi.advanceTimersByTimeAsync(0);
    sender.push(at(1));
    await vi.advanceTimersByTimeAsync(16);
    expect(send).toHaveBeenCalledTimes(6);
  });
});
