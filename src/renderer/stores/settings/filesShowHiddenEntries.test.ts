import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SETTINGS_VERSION } from './migrate';

let persisted: Record<string, unknown> | null = null;
const writeKey = vi.fn(async (name: string, value: unknown) => {
  persisted = { ...persisted, [name]: value };
  return true;
});

beforeEach(() => {
  vi.resetModules();
  persisted = null;
  writeKey.mockClear();
  vi.stubGlobal('navigator', { language: 'en-US' });
  vi.stubGlobal('document', {
    documentElement: {
      dataset: {},
      lang: 'en',
      classList: { toggle: vi.fn() },
      style: { setProperty: vi.fn(), removeProperty: vi.fn() },
    },
  });
  vi.stubGlobal('window', {
    matchMedia: () => ({ matches: false, addEventListener: vi.fn() }),
    electronAPI: {
      settings: {
        read: async () => persisted,
        writeKey,
        onChanged: vi.fn(),
      },
      sourceAuthority: {
        read: async () => ({ projects: [], conversations: [] }),
        onChanged: vi.fn(),
      },
    },
  });
});

async function loadStore(state: Record<string, unknown> = {}) {
  persisted = { 'enso-settings': { version: SETTINGS_VERSION, state } };
  const { useSettingsStore } = await import('./index');
  await vi.waitFor(() => expect(useSettingsStore.persist.hasHydrated()).toBe(true));
  return useSettingsStore;
}

describe('文件树隐藏条目开关', () => {
  it('缺字段时默认关闭，保持原有过滤行为', async () => {
    const store = await loadStore();
    expect(store.getState().filesShowHiddenEntries).toBe(false);
  });

  it('setter 写入后落盘，重新水合能读回开启状态', async () => {
    const store = await loadStore();
    store.getState().setFilesShowHiddenEntries(true);
    expect(store.getState().filesShowHiddenEntries).toBe(true);
    expect(persisted?.['enso-settings']).toMatchObject({
      state: { filesShowHiddenEntries: true },
    });

    await store.persist.rehydrate();
    expect(store.getState().filesShowHiddenEntries).toBe(true);
  });

  it('落盘里的坏值被兜底为关闭', async () => {
    for (const bad of ['yes', 1, null, {}, []]) {
      const store = await loadStore({ filesShowHiddenEntries: bad });
      expect(store.getState().filesShowHiddenEntries, String(bad)).toBe(false);
    }
  });
});
