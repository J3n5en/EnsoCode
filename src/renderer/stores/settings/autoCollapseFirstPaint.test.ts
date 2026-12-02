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
// localStorage 配额写满：读得到，写就抛
vi.stubGlobal('localStorage', {
  getItem: () => null,
  setItem: () => {
    throw new Error('QuotaExceededError');
  },
  removeItem: () => {},
});

const settings = await import('./index');

describe('localStorage 写不进去时的「自动折叠轮次」', () => {
  it('设置照常水合完成', async () => {
    await settings.useSettingsStore.persist.rehydrate();
    expect(settings.useSettingsStore.persist.hasHydrated()).toBe(true);
  });

  it('开关照常生效', () => {
    settings.useSettingsStore.getState().setAutoCollapseTurns(true);
    expect(settings.useSettingsStore.getState().autoCollapseTurns).toBe(true);
  });
});
