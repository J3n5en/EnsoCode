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

describe('后台压缩设置', () => {
  it('默认关闭，补丁与已有值合并，非法字段回落默认', () => {
    expect(settings.useSettingsStore.getState().backgroundCompaction).toEqual({
      enabled: false,
      ratio: 0.65,
      claudeNative: false,
    });

    settings.useSettingsStore.getState().setBackgroundCompaction({ enabled: true });
    expect(settings.useSettingsStore.getState().backgroundCompaction).toEqual({
      enabled: true,
      ratio: 0.65,
      claudeNative: false,
    });

    settings.useSettingsStore.getState().setBackgroundCompaction({ ratio: 0.8 });
    expect(settings.useSettingsStore.getState().backgroundCompaction).toEqual({
      enabled: true,
      ratio: 0.8,
      claudeNative: false,
    });

    settings.useSettingsStore.getState().setBackgroundCompaction({
      enabled: 'yes' as unknown as boolean,
      ratio: 0.1,
    });
    expect(settings.useSettingsStore.getState().backgroundCompaction).toEqual({
      enabled: false,
      ratio: 0.65,
      claudeNative: false,
    });
  });
});
