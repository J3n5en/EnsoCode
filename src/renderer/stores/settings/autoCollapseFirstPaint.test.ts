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

  it('旧轮次折叠开关和时限照常生效，非法时限回落 24 小时', () => {
    const store = settings.useSettingsStore.getState();
    expect(store.autoCollapseOldTurns).toBe(false);
    expect(store.autoCollapseOldTurnsHours).toBe(24);

    store.setAutoCollapseOldTurns(true);
    store.setAutoCollapseOldTurnsHours(168);
    expect(settings.useSettingsStore.getState().autoCollapseOldTurns).toBe(true);
    expect(settings.useSettingsStore.getState().autoCollapseOldTurnsHours).toBe(168);

    store.setAutoCollapseOldTurnsHours(2);
    expect(settings.useSettingsStore.getState().autoCollapseOldTurnsHours).toBe(24);
  });

  it('纯净模式默认关闭，开关和保留轮次数照常生效，非法保留轮次回落 5', () => {
    const store = settings.useSettingsStore.getState();
    expect(store.pureModeEnabled).toBe(false);
    expect(store.pureModeKeepTurns).toBe(5);

    store.setPureModeEnabled(true);
    store.setPureModeKeepTurns(10);
    expect(settings.useSettingsStore.getState().pureModeEnabled).toBe(true);
    expect(settings.useSettingsStore.getState().pureModeKeepTurns).toBe(10);

    store.setPureModeKeepTurns(999);
    expect(settings.useSettingsStore.getState().pureModeKeepTurns).toBe(5);
  });

  it('轮次折叠覆盖保留时长默认 30 天，可配置 1/7/30/永不过期，非法值回落 30', () => {
    const store = settings.useSettingsStore.getState();
    expect(store.turnCollapseRetentionDays).toBe(30);

    store.setTurnCollapseRetentionDays(7);
    expect(settings.useSettingsStore.getState().turnCollapseRetentionDays).toBe(7);

    store.setTurnCollapseRetentionDays(0);
    expect(settings.useSettingsStore.getState().turnCollapseRetentionDays).toBe(0);

    store.setTurnCollapseRetentionDays(2);
    expect(settings.useSettingsStore.getState().turnCollapseRetentionDays).toBe(30);
  });
});
