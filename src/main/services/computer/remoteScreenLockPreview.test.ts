import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getSources = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ desktopCapturer: { getSources } }));

import {
  createElectronLockPreview,
  type LockPreviewFrame,
  type LockPreviewHandlers,
} from './remoteScreenLockPreview';

function image(width = 1600, height = 900, bytes = [1, 2, 3, 4]) {
  return {
    isEmpty: () => width <= 0 || height <= 0 || bytes.length === 0,
    getSize: () => ({ width, height }),
    toJPEG: vi.fn((quality: number) => Buffer.from([...bytes, quality])),
  };
}

function source(displayId: string, thumbnail = image()) {
  return {
    id: `screen:${displayId}:0`,
    display_id: displayId,
    name: `Display ${displayId}`,
    thumbnail,
  };
}

const START = {
  sessionId: 's1',
  displayId: '2',
  maxWidth: 1280,
  maxHeight: 800,
  quality: 70,
};

function handlers() {
  const frames: LockPreviewFrame[] = [];
  const unavailable = vi.fn();
  const value: LockPreviewHandlers = {
    onFrame: (frame) => frames.push(frame),
    onUnavailable: unavailable,
  };
  return { value, frames, unavailable };
}

beforeEach(() => {
  vi.useFakeTimers();
  getSources.mockReset();
  getSources.mockResolvedValue([source('1'), source('2')]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('lock screen preview capture', () => {
  it('sends the chosen display as JPEG at 2-5 frames per second without touching disk or logs', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const preview = createElectronLockPreview();
    const h = handlers();
    preview.start(START, h.value);
    await vi.advanceTimersByTimeAsync(0);
    expect(getSources).toHaveBeenCalledWith({
      types: ['screen'],
      thumbnailSize: { width: 1280, height: 800 },
    });
    expect(h.frames).toHaveLength(1);
    expect(h.frames[0]).toMatchObject({
      seq: 1,
      width: 1600,
      height: 900,
      data: Buffer.from([1, 2, 3, 4, 70]).toString('base64'),
    });

    await vi.advanceTimersByTimeAsync(1_000);
    const perSecond = h.frames.length - 1;
    expect(perSecond).toBeGreaterThanOrEqual(2);
    expect(perSecond).toBeLessThanOrEqual(5);
    expect(h.frames.map((frame) => frame.seq)).toEqual(h.frames.map((_, index) => index + 1));
    expect(h.unavailable).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    preview.stop();
  });

  it('falls back to the first display when the requested display is gone', async () => {
    getSources.mockResolvedValue([source('1')]);
    const preview = createElectronLockPreview();
    const h = handlers();
    preview.start(START, h.value);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.frames).toHaveLength(1);
    preview.stop();
  });

  it('stops after stop, even if a capture was still in flight', async () => {
    let resolve: (sources: unknown[]) => void = () => {};
    getSources.mockImplementationOnce(
      () => new Promise((done) => (resolve = done as (sources: unknown[]) => void))
    );
    const preview = createElectronLockPreview();
    const h = handlers();
    preview.start(START, h.value);
    preview.stop();
    resolve([source('2')]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.frames).toEqual([]);
    expect(h.unavailable).not.toHaveBeenCalled();
  });

  it('stops and reports unavailable when a capture fails or returns an empty picture', async () => {
    getSources.mockRejectedValueOnce(new Error('capture failed'));
    const preview = createElectronLockPreview();
    const h = handlers();
    preview.start(START, h.value);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.unavailable).toHaveBeenCalledTimes(1);
    expect(h.frames).toEqual([]);
    expect(getSources).toHaveBeenCalledTimes(1);

    getSources.mockReset();
    getSources.mockResolvedValue([source('2', image(0, 0, []))]);
    const empty = handlers();
    preview.start(START, empty.value);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(empty.unavailable).toHaveBeenCalledTimes(1);
    expect(empty.frames).toEqual([]);
    expect(getSources).toHaveBeenCalledTimes(1);
  });
});
