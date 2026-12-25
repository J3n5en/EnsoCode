import { PermissionError } from '@shared/computer/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { placeWindow } from './windowMover';

const RECT = { x: 1470, y: 0, width: 880, height: 1536 };

afterEach(() => vi.restoreAllMocks());

describe('placeWindow', () => {
  it.each([
    [new PermissionError('ax', 'Accessibility is denied.'), 'accessibility'],
    [new Error('AX_TIMEOUT'), 'unresponsive'],
    [new Error('AX_WORKER_EXITED'), 'failed'],
  ])('turns %s into a reason and logs the cause', async (error, reason) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const placed = await placeWindow({ placeWindow: () => Promise.reject(error) }, '29990', RECT);
    expect(placed).toEqual({ ok: false, reason, detail: error.message });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(error.message));
  });

  it('stays quiet when the window arrived', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const placed = await placeWindow(
      { placeWindow: async (_id, bounds) => ({ ok: true, bounds }) },
      '29990',
      RECT
    );
    expect(placed).toEqual({ ok: true, bounds: RECT });
    expect(warn).not.toHaveBeenCalled();
  });
});
