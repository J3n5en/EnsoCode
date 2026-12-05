// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BROWSER_HOLE_ACTIVE_CLASS,
  resetBrowserHoleTransparencyForTest,
  syncBrowserHoleTransparency,
} from './browserHoleMask';

describe('browserHoleMask', () => {
  afterEach(() => {
    resetBrowserHoleTransparencyForTest();
    delete (window as { electronAPI?: unknown }).electronAPI;
  });

  it('toggles shell transparency class and deduplicates IPC calls', () => {
    const setWorkbenchTransparent = vi.fn();
    (window as { electronAPI?: unknown }).electronAPI = {
      window: { setWorkbenchTransparent },
    };

    syncBrowserHoleTransparency(true);
    expect(document.documentElement.classList.contains(BROWSER_HOLE_ACTIVE_CLASS)).toBe(true);
    expect(setWorkbenchTransparent).toHaveBeenCalledTimes(1);
    expect(setWorkbenchTransparent).toHaveBeenLastCalledWith(true);

    // 重复 true 不重复发 IPC
    syncBrowserHoleTransparency(true);
    expect(setWorkbenchTransparent).toHaveBeenCalledTimes(1);

    syncBrowserHoleTransparency(false);
    expect(document.documentElement.classList.contains(BROWSER_HOLE_ACTIVE_CLASS)).toBe(false);
    expect(setWorkbenchTransparent).toHaveBeenCalledTimes(2);
    expect(setWorkbenchTransparent).toHaveBeenLastCalledWith(false);
  });
});
