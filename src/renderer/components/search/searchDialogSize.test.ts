import { describe, expect, it, vi } from 'vitest';
import {
  clampSearchDialogSize,
  normalizeSearchDialogSize,
  readStoredSearchDialogSize,
  resizeSearchDialogSize,
  resolveSearchDialogSize,
  SEARCH_DIALOG_DEFAULT_SIZE,
  SEARCH_DIALOG_MAX_HEIGHT,
  SEARCH_DIALOG_MAX_WIDTH,
  SEARCH_DIALOG_MIN_HEIGHT,
  SEARCH_DIALOG_MIN_WIDTH,
  SEARCH_DIALOG_SIZE_STORAGE_KEY,
  SEARCH_DIALOG_VIEWPORT_MARGIN,
  writeStoredSearchDialogSize,
} from './searchDialogSize';

function memoryStorage(initial: Record<string, string> = {}): Storage {
  const entries = new Map(Object.entries(initial));
  return {
    get length() {
      return entries.size;
    },
    clear: () => entries.clear(),
    getItem: (key) => entries.get(key) ?? null,
    key: (index) => [...entries.keys()][index] ?? null,
    removeItem: (key) => {
      entries.delete(key);
    },
    setItem: (key, value) => {
      entries.set(key, value);
    },
  };
}

describe('searchDialogSize defaults and normalization', () => {
  it('默认尺寸落在最小/最大范围内，并比旧尺寸更完整展示结果列表', () => {
    expect(SEARCH_DIALOG_DEFAULT_SIZE).toEqual({ width: 960, height: 672 });
    expect(SEARCH_DIALOG_DEFAULT_SIZE.width).toBeGreaterThan(896);
    expect(SEARCH_DIALOG_DEFAULT_SIZE.height).toBeGreaterThan(576);
    expect(SEARCH_DIALOG_DEFAULT_SIZE.width).toBeLessThanOrEqual(SEARCH_DIALOG_MAX_WIDTH);
    expect(SEARCH_DIALOG_DEFAULT_SIZE.height).toBeLessThanOrEqual(SEARCH_DIALOG_MAX_HEIGHT);
    expect(SEARCH_DIALOG_DEFAULT_SIZE.width).toBeGreaterThanOrEqual(SEARCH_DIALOG_MIN_WIDTH);
    expect(SEARCH_DIALOG_DEFAULT_SIZE.height).toBeGreaterThanOrEqual(SEARCH_DIALOG_MIN_HEIGHT);
  });

  it('归一化脏数据时回退默认或夹到硬边界', () => {
    expect(normalizeSearchDialogSize(null)).toEqual(SEARCH_DIALOG_DEFAULT_SIZE);
    expect(normalizeSearchDialogSize('bad')).toEqual(SEARCH_DIALOG_DEFAULT_SIZE);
    expect(normalizeSearchDialogSize({ width: Number.NaN })).toEqual(SEARCH_DIALOG_DEFAULT_SIZE);
    expect(normalizeSearchDialogSize({ width: 100, height: 99999 })).toEqual({
      width: SEARCH_DIALOG_MIN_WIDTH,
      height: SEARCH_DIALOG_MAX_HEIGHT,
    });
    expect(normalizeSearchDialogSize({ width: 730.6, height: 500.2 })).toEqual({
      width: 731,
      height: 500,
    });
    expect(clampSearchDialogSize({ width: 2000, height: 50 })).toEqual({
      width: SEARCH_DIALOG_MAX_WIDTH,
      height: SEARCH_DIALOG_MIN_HEIGHT,
    });
  });
});

describe('searchDialogSize viewport resolution', () => {
  it('大视口下保持默认尺寸', () => {
    expect(
      resolveSearchDialogSize(SEARCH_DIALOG_DEFAULT_SIZE, { width: 1440, height: 900 })
    ).toEqual(SEARCH_DIALOG_DEFAULT_SIZE);
  });

  it('超过视口时按左右/上下留白 clamp，且最大尺寸受视口约束', () => {
    const viewport = { width: 800, height: 600 };
    expect(resolveSearchDialogSize({ width: 1200, height: 700 }, viewport)).toEqual({
      width: viewport.width - SEARCH_DIALOG_VIEWPORT_MARGIN * 2,
      height: viewport.height - SEARCH_DIALOG_VIEWPORT_MARGIN * 2,
    });
  });

  it('小视口下视口上限优先于最小尺寸，不会溢出屏幕', () => {
    const viewport = { width: 420, height: 320 };
    expect(resolveSearchDialogSize(SEARCH_DIALOG_DEFAULT_SIZE, viewport)).toEqual({
      width: viewport.width - SEARCH_DIALOG_VIEWPORT_MARGIN * 2,
      height: viewport.height - SEARCH_DIALOG_VIEWPORT_MARGIN * 2,
    });
  });

  it('视口尺寸未知时按硬边界处理而不是缩成 0', () => {
    expect(resolveSearchDialogSize(SEARCH_DIALOG_DEFAULT_SIZE, { width: 0, height: 0 })).toEqual(
      SEARCH_DIALOG_DEFAULT_SIZE
    );
  });
});

describe('searchDialogSize resize', () => {
  const viewport = { width: 1600, height: 1000 };
  const start = SEARCH_DIALOG_DEFAULT_SIZE;

  it('东/西边只改变宽度，北/南边只改变高度；居中布局下增量按两倍跟手', () => {
    expect(resizeSearchDialogSize(start, { dx: 40, dy: 0 }, 'e', viewport)).toEqual({
      width: start.width + 80,
      height: start.height,
    });
    expect(resizeSearchDialogSize(start, { dx: -40, dy: 0 }, 'w', viewport)).toEqual({
      width: start.width + 80,
      height: start.height,
    });
    expect(resizeSearchDialogSize(start, { dx: 0, dy: -25 }, 'n', viewport)).toEqual({
      width: start.width,
      height: start.height + 50,
    });
    expect(resizeSearchDialogSize(start, { dx: 0, dy: 25 }, 's', viewport)).toEqual({
      width: start.width,
      height: start.height + 50,
    });
  });

  it('角拖拽同时调整宽高', () => {
    expect(resizeSearchDialogSize(start, { dx: 10, dy: 20 }, 'se', viewport)).toEqual({
      width: start.width + 20,
      height: start.height + 40,
    });
    expect(resizeSearchDialogSize(start, { dx: -10, dy: -20 }, 'nw', viewport)).toEqual({
      width: start.width + 20,
      height: start.height + 40,
    });
  });

  it('拖拽结果受最小/最大及视口边界约束', () => {
    expect(resizeSearchDialogSize(start, { dx: -500, dy: -500 }, 'se', viewport)).toEqual({
      width: SEARCH_DIALOG_MIN_WIDTH,
      height: SEARCH_DIALOG_MIN_HEIGHT,
    });
    expect(resizeSearchDialogSize(start, { dx: 500, dy: 500 }, 'se', viewport)).toEqual({
      width: SEARCH_DIALOG_MAX_WIDTH,
      height: SEARCH_DIALOG_MAX_HEIGHT,
    });
    const small = { width: 700, height: 500 };
    expect(resizeSearchDialogSize(start, { dx: 500, dy: 500 }, 'se', small)).toEqual({
      width: small.width - SEARCH_DIALOG_VIEWPORT_MARGIN * 2,
      height: small.height - SEARCH_DIALOG_VIEWPORT_MARGIN * 2,
    });
  });
});

describe('searchDialogSize storage', () => {
  it('写入后读回保持尺寸，并四舍五入', () => {
    const storage = memoryStorage();
    writeStoredSearchDialogSize({ width: 812.6, height: 588.4 }, storage);
    expect(JSON.parse(storage.getItem(SEARCH_DIALOG_SIZE_STORAGE_KEY) ?? '')).toEqual({
      width: 813,
      height: 588,
    });
    expect(readStoredSearchDialogSize(storage)).toEqual({ width: 813, height: 588 });
  });

  it('缺失、损坏 JSON 或不可用 storage 回落默认尺寸', () => {
    expect(readStoredSearchDialogSize(memoryStorage())).toEqual(SEARCH_DIALOG_DEFAULT_SIZE);
    expect(
      readStoredSearchDialogSize(memoryStorage({ [SEARCH_DIALOG_SIZE_STORAGE_KEY]: '{not-json' }))
    ).toEqual(SEARCH_DIALOG_DEFAULT_SIZE);
    expect(readStoredSearchDialogSize(null)).toEqual(SEARCH_DIALOG_DEFAULT_SIZE);
  });

  it('storage 写入抛错时不抛出', () => {
    const storage = {
      ...memoryStorage(),
      setItem: vi.fn(() => {
        throw new Error('quota');
      }),
    } as Storage;
    expect(() => writeStoredSearchDialogSize({ width: 800, height: 600 }, storage)).not.toThrow();
  });
});
