import { beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeReminderBarVisible, SETTINGS_VERSION } from './migrate';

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

describe('提醒条显示开关', () => {
  it('缺字段时默认开启，与加开关之前的行为一致', async () => {
    const store = await loadStore();
    expect(store.getState().reminderBarVisible).toBe(true);
  });

  it('setter 写入后落盘，重新水合能读回关闭状态', async () => {
    const store = await loadStore();
    store.getState().setReminderBarVisible(false);
    expect(store.getState().reminderBarVisible).toBe(false);
    expect(persisted?.['enso-settings']).toMatchObject({
      state: { reminderBarVisible: false },
    });

    await store.persist.rehydrate();
    expect(store.getState().reminderBarVisible).toBe(false);
  });

  it('落盘里的坏值被兜底为开启', async () => {
    for (const bad of ['no', 0, null, {}, []]) {
      const store = await loadStore({ reminderBarVisible: bad });
      expect(store.getState().reminderBarVisible, String(bad)).toBe(true);
    }
  });

  it('规范化只认布尔值', () => {
    expect(normalizeReminderBarVisible(false)).toBe(false);
    expect(normalizeReminderBarVisible(true)).toBe(true);
    expect([undefined, null, 'false', 0, 1, {}].map(normalizeReminderBarVisible)).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
  });
});
