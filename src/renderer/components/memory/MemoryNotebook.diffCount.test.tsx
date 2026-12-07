import type { MemoryV2DiffRecord, MemoryV2Stats } from '@shared/memory/v2';
import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/ui/toast', () => ({ addToast: () => {} }));
// 删除确认框读 i18n，i18n 在模块顶层读设置 store（要 window.electronAPI），与本次按钮计数无关
vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
// settings/kit 在模块顶层读设置 store（要 window.electronAPI），这里只验证内容
vi.mock('@/components/settings/kit', () => ({
  SettingsSection: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
// 血缘标签要读会话 store（模块顶层绑 IPC），与本次按钮计数无关
vi.mock('./MemoryLineageChips', () => ({ MemoryLineageChips: () => null }));

const { MemoryNotebook } = await import('./MemoryNotebook');

function makeDiff(i: number): MemoryV2DiffRecord {
  return {
    id: `diff-${i}`,
    spaceId: 'global',
    trigger: 'dream',
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    revertedAt: null,
    summary: `第 ${i} 次整理`,
    operations: [],
  };
}

function makeStats(over: Partial<MemoryV2Stats> = {}): MemoryV2Stats {
  return {
    totalDocs: 0,
    totalSpaces: 0,
    diskBytes: 0,
    tombstoneCount: 0,
    diffCount: 0,
    lastDreamAt: null,
    pendingSessions: 0,
    hasV1Db: false,
    v1Migrated: false,
    ...over,
  };
}

let root: Root;
let container: HTMLElement;

/** 「整理记录」按钮上跟在这个文案后面的数字；没有数字时返回空串。 */
function tidyButtonCount(): string {
  const button = [...container.querySelectorAll('button')].find((el) =>
    el.textContent?.includes('整理记录')
  );
  return (button?.textContent ?? '').replace('整理记录', '').trim();
}

function stubMemoryV2(opts: { stats: MemoryV2Stats; diffs: MemoryV2DiffRecord[] }) {
  const changedListeners: Array<() => void> = [];
  const onChanged = vi.fn((listener: () => void) => {
    changedListeners.push(listener);
    return () => {};
  });
  const v2 = {
    spaces: vi.fn(async () => []),
    stats: vi.fn(async () => opts.stats),
    // 列表按页取：首屏 20 条，打开弹窗 25 条
    diffs: vi.fn(async (limit = 20) => opts.diffs.slice(0, limit)),
  };
  (window as unknown as Record<string, unknown>).electronAPI = { memory: { v2, onChanged } };
  return {
    v2,
    /** 模拟后台整理落库后主进程广播的 memory:changed */
    notifyChanged: async (next: { stats: MemoryV2Stats; diffs: MemoryV2DiffRecord[] }) => {
      opts.stats = next.stats;
      opts.diffs = next.diffs;
      await act(async () => {
        for (const listener of changedListeners) listener();
      });
    },
  };
}

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

async function mount() {
  await act(async () => {
    root.render(<MemoryNotebook />);
  });
}

describe('整理记录按钮上的数量', () => {
  it('显示全部记录总数，而不是本次已加载的条数', async () => {
    // 一共 37 条，首屏只加载 20 条
    stubMemoryV2({
      stats: makeStats({ diffCount: 37 }),
      diffs: Array.from({ length: 37 }, (_, i) => makeDiff(i)),
    });
    await mount();

    expect(tidyButtonCount()).toBe('37');
  });

  it('打开记录列表（多加载到 25 条）后数量不变', async () => {
    stubMemoryV2({
      stats: makeStats({ diffCount: 37 }),
      diffs: Array.from({ length: 37 }, (_, i) => makeDiff(i)),
    });
    await mount();

    const button = [...container.querySelectorAll('button')].find((el) =>
      el.textContent?.includes('整理记录')
    );
    await act(async () => {
      button?.click();
    });

    expect(tidyButtonCount()).toBe('37');
  });

  it('一条记录都没有时不显示数字', async () => {
    stubMemoryV2({ stats: makeStats({ diffCount: 0 }), diffs: [] });
    await mount();

    expect(tidyButtonCount()).toBe('');
  });

  it('新整理出一条记录后数字跟着变', async () => {
    const stub = stubMemoryV2({
      stats: makeStats({ diffCount: 4 }),
      diffs: Array.from({ length: 4 }, (_, i) => makeDiff(i)),
    });
    await mount();
    expect(tidyButtonCount()).toBe('4');

    await stub.notifyChanged({
      stats: makeStats({ diffCount: 5 }),
      diffs: Array.from({ length: 5 }, (_, i) => makeDiff(i)),
    });

    expect(tidyButtonCount()).toBe('5');
  });
});
