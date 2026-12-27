import type { RemoteScreenCursorShape } from '@shared/computer/remoteScreen';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCursorShapeWatcher } from './remoteScreenCursor';

describe('remoteScreenCursor watcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('emits initial cursor shape and only pushes again when the shape changes', () => {
    let current: RemoteScreenCursorShape = 'default';
    const seen: RemoteScreenCursorShape[] = [];
    const watcher = createCursorShapeWatcher(() => current, 100);

    watcher.start((shape) => seen.push(shape));
    expect(seen).toEqual(['default']);

    vi.advanceTimersByTime(300);
    expect(seen).toEqual(['default']);

    current = 'text';
    vi.advanceTimersByTime(100);
    expect(seen).toEqual(['default', 'text']);

    current = 'pointer';
    vi.advanceTimersByTime(100);
    expect(seen).toEqual(['default', 'text', 'pointer']);

    watcher.stop();
    current = 'ew-resize';
    vi.advanceTimersByTime(300);
    expect(seen).toEqual(['default', 'text', 'pointer']);
  });
});
