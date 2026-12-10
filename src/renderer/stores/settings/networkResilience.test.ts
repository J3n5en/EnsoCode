import { describe, expect, it, vi } from 'vitest';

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
      read: vi.fn(async () => null),
      writeKey: vi.fn(async () => true),
      onChanged: vi.fn(),
    },
    sourceAuthority: {
      read: vi.fn(async () => ({ projects: [], conversations: [] })),
      onChanged: vi.fn(() => vi.fn()),
    },
    instructions: { delete: vi.fn(async () => ({ ok: true })) },
  },
});

const settings = await import('./index');

describe('网络韧性设置', () => {
  it('默认关闭，只把布尔 true 记为打开', () => {
    expect(settings.useSettingsStore.getState().networkResilience).toBe(false);
    settings.useSettingsStore.getState().setNetworkResilience(true);
    expect(settings.useSettingsStore.getState().networkResilience).toBe(true);
    settings.useSettingsStore.getState().setNetworkResilience(false);
    expect(settings.useSettingsStore.getState().networkResilience).toBe(false);
  });
});
