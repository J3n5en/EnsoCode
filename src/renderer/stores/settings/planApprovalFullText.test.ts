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
vi.stubGlobal('localStorage', {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
});

const settings = await import('./index');

describe('计划待审批全文开关', () => {
  it('默认关闭，可热切换且只接受布尔值', () => {
    const store = settings.useSettingsStore.getState();
    expect(store.planApprovalFullText).toBe(false);
    store.setPlanApprovalFullText(true);
    expect(settings.useSettingsStore.getState().planApprovalFullText).toBe(true);
    settings.useSettingsStore.getState().setPlanApprovalFullText(false);
    expect(settings.useSettingsStore.getState().planApprovalFullText).toBe(false);
    settings.useSettingsStore.getState().setPlanApprovalFullText('yes' as unknown as boolean);
    expect(settings.useSettingsStore.getState().planApprovalFullText).toBe(false);
  });
});
