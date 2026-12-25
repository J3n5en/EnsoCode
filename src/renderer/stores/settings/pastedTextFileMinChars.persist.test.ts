import { PASTED_TEXT_FILE_MIN_CHARS } from '@shared/pastedText';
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
      style: {
        setProperty: vi.fn(),
        removeProperty: vi.fn(),
      },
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

describe('长文本粘贴转 txt 附件门槛设置', () => {
  it('旧配置缺少字段时得到默认 50,000', async () => {
    const store = await loadStore();
    expect(store.getState().pastedTextFileMinChars).toBe(PASTED_TEXT_FILE_MIN_CHARS);
    expect(store.getState().pastedTextFileMinChars).toBe(50_000);
  });

  it('setter 写入后落盘，重载能恢复', async () => {
    const store = await loadStore();
    store.getState().setPastedTextFileMinChars(20_000);
    expect(store.getState().pastedTextFileMinChars).toBe(20_000);
    expect(persisted).toMatchObject({
      'enso-settings': { state: { pastedTextFileMinChars: 20_000 } },
    });
    const saved = persisted;
    store.setState({ pastedTextFileMinChars: 50_000 });
    persisted = saved;
    await store.persist.rehydrate();
    expect(store.getState().pastedTextFileMinChars).toBe(20_000);
  });

  it('setter 拒绝非法值并钳制越界值', async () => {
    const store = await loadStore();
    for (const bad of [0, -1, Number.NaN, 1.5]) {
      store.getState().setPastedTextFileMinChars(bad);
      expect(store.getState().pastedTextFileMinChars).toBe(50_000);
    }
    store.getState().setPastedTextFileMinChars(100);
    expect(store.getState().pastedTextFileMinChars).toBe(1_000);
    store.getState().setPastedTextFileMinChars(999_999);
    expect(store.getState().pastedTextFileMinChars).toBe(100_000);
  });

  it('持久化的负数回落默认 50,000', async () => {
    const store = await loadStore({ pastedTextFileMinChars: -5 });
    expect(store.getState().pastedTextFileMinChars).toBe(50_000);
  });

  it('持久化的超大值钳制到 100,000', async () => {
    const store = await loadStore({ pastedTextFileMinChars: 500_000 });
    expect(store.getState().pastedTextFileMinChars).toBe(100_000);
  });

  it('持久化的过小值钳制到 1,000', async () => {
    const store = await loadStore({ pastedTextFileMinChars: 10 });
    expect(store.getState().pastedTextFileMinChars).toBe(1_000);
  });
});
