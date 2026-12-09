import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SIDEBAR_CUSTOMIZE,
  readSidebarCustomize,
  resetSidebarCustomizeCacheForTest,
  SIDEBAR_CUSTOMIZE_STORAGE_KEY,
  sanitizeSidebarCustomize,
  subscribeSidebarCustomize,
  updateSidebarCustomize,
} from './sidebarCustomizeStorage';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => map.clear(),
  };
}

describe('sidebarCustomizeStorage', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
    });
    resetSidebarCustomizeCacheForTest();
  });

  it('falls back to defaults for corrupt or unknown config values', () => {
    const sanitized = sanitizeSidebarCustomize({
      groupBy: 'invalid',
      sortBy: 'random',
      lastActivityDays: 99,
      inboxAutoResolveDays: -5,
      hiddenDecorations: ['worktree', '', 123, 'worktree'],
      inboxResolvedAt: { a: 1000, bad: -1, nan: Number.NaN },
      showSubtitle: 'yes',
    });

    expect(sanitized).toEqual({
      ...DEFAULT_SIDEBAR_CUSTOMIZE,
      hiddenDecorations: ['worktree'],
      inboxResolvedAt: { a: 1000 },
    });
  });

  it('keeps valid move-back-to-inbox timestamps and drops bad ones', () => {
    const sanitized = sanitizeSidebarCustomize({
      inboxReopenedAt: { a: 2000, bad: 0, text: 'x' },
    });
    expect(sanitized.inboxReopenedAt).toEqual({ a: 2000 });
    expect(sanitizeSidebarCustomize({}).inboxReopenedAt).toEqual({});
  });

  it('persists updates to localStorage and notifies subscribers', () => {
    let notified = 0;
    const unsubscribe = subscribeSidebarCustomize(() => {
      notified += 1;
    });

    updateSidebarCustomize((prev) => ({
      ...prev,
      groupBy: 'status',
      showSubtitle: true,
      autoPin: true,
    }));

    expect(notified).toBe(1);
    expect(readSidebarCustomize().groupBy).toBe('status');
    expect(readSidebarCustomize().showSubtitle).toBe(true);
    expect(readSidebarCustomize().autoPin).toBe(true);

    const raw = localStorage.getItem(SIDEBAR_CUSTOMIZE_STORAGE_KEY);
    expect(raw).not.toBeNull();
    resetSidebarCustomizeCacheForTest();
    expect(readSidebarCustomize().groupBy).toBe('status');

    unsubscribe();
  });
});
