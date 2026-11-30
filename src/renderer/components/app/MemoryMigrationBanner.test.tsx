import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryMigrationBanner } from './MemoryMigrationBanner';

const openSettingsMock = vi.fn();

vi.mock('@/stores/appView', () => ({
  openSettings: (...args: unknown[]) => openSettingsMock(...args),
}));

vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (state: { disabledBuiltinTools: string[] }) => unknown) =>
    selector({ disabledBuiltinTools: [] }),
}));

vi.mock('@/lib/motion', () => ({
  heightVariants: {},
  heightVariantsReduced: {},
  usePrefersReducedMotion: () => true,
}));

describe('MemoryMigrationBanner', () => {
  let root: Root | null = null;
  let container: HTMLElement;
  let onChangedListener: (() => void) | null = null;
  const migrationStatus = vi.fn();

  beforeEach(() => {
    const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.document,
      HTMLElement: dom.HTMLElement,
      Node: dom.Node,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    migrationStatus.mockResolvedValue({
      hasV1Db: true,
      v1ActiveCount: 18,
      v1SpaceCount: 3,
      migrated: false,
      migratedAt: null,
      backupPath: null,
      legacyModelCount: 0,
      legacyModelBytes: 0,
    });
    onChangedListener = null;
    (dom.window as unknown as Record<string, unknown>).electronAPI = {
      memory: {
        onChanged: (cb: () => void) => {
          onChangedListener = cb;
          return () => {
            onChangedListener = null;
          };
        },
        v2: {
          migrationStatus,
        },
      },
    };
    container = dom.document.getElementById('root') as HTMLElement;
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    vi.clearAllMocks();
  });

  it('检测到未迁移的旧版记忆库时显示提醒条、支持一键跳设置迁移、关闭及迁移后自动消失', async () => {
    await act(async () => {
      root!.render(<MemoryMigrationBanner />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.textContent).toContain('检测到旧版记忆库（18 条记忆 · 3 个空间）');

    const goBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('前往迁移')
    );
    expect(goBtn).toBeTruthy();
    await act(async () => {
      goBtn!.click();
    });
    expect(openSettingsMock).toHaveBeenCalledWith({
      category: 'memory',
      rowId: 'memory.v1-migration',
    });

    // 模拟后台迁移进行中：收到 MEMORY_CHANGED 后横幅切换为实时进度条
    migrationStatus.mockResolvedValue({
      hasV1Db: true,
      v1ActiveCount: 18,
      v1SpaceCount: 3,
      migrated: false,
      migratedAt: null,
      backupPath: null,
      legacyModelCount: 0,
      legacyModelBytes: 0,
      progress: {
        phase: 'migrating',
        useLlm: true,
        completedSpaces: 1,
        totalSpaces: 3,
        processedRows: 9,
        totalRows: 18,
        writtenDocs: 4,
        startedAt: '2026-11-30T12:00:00.000Z',
      },
    });
    await act(async () => {
      onChangedListener?.();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('后台正在智能浓缩迁移旧版记忆：1/3 个空间');
    expect(container.textContent).toContain('50%');

    // 模拟迁移完成后收到 MEMORY_CHANGED 事件，横幅自动消失
    migrationStatus.mockResolvedValue({
      hasV1Db: true,
      v1ActiveCount: 18,
      v1SpaceCount: 3,
      migrated: true,
      migratedAt: '2026-11-30T12:00:00.000Z',
      backupPath: '/tmp/memory.v1.backup.db',
      legacyModelCount: 0,
      legacyModelBytes: 0,
      progress: null,
    });
    await act(async () => {
      onChangedListener?.();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('检测到旧版记忆库');
    expect(container.textContent).not.toContain('后台正在智能浓缩迁移');
  });
});
