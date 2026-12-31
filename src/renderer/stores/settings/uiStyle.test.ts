import { DEFAULT_UI_STYLE } from '@shared/uiStyle';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mergeSettingsState } from './migrate';

const documentElement = {
  lang: 'en',
  dataset: {} as Record<string, string>,
  classList: { toggle: vi.fn() },
  style: { setProperty: vi.fn(), removeProperty: vi.fn() },
};

vi.stubGlobal('navigator', { language: 'en-US' });
vi.stubGlobal('document', { documentElement });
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

const { applyUiStyle, useSettingsStore } = await import('./index');

afterEach(() => {
  useSettingsStore.getState().setUiStyle(DEFAULT_UI_STYLE);
});

describe('uiStyle settings store & DOM synchronization', () => {
  it('首次水合默认启用液态玻璃并挂载样式标记', async () => {
    await useSettingsStore.persist.rehydrate();
    expect(useSettingsStore.getState().uiStyle).toBe('liquid-glass');
    expect(documentElement.dataset.uiStyle).toBe('liquid-glass');
  });

  it('sets and clears documentElement.dataset.uiStyle immediately on setUiStyle', () => {
    useSettingsStore.getState().setUiStyle('liquid-glass');
    expect(useSettingsStore.getState().uiStyle).toBe('liquid-glass');
    expect(documentElement.dataset.uiStyle).toBe('liquid-glass');

    useSettingsStore.getState().setUiStyle('enso-sumi');
    expect(useSettingsStore.getState().uiStyle).toBe('enso-sumi');
    expect(documentElement.dataset.uiStyle).toBe('enso-sumi');

    useSettingsStore.getState().setUiStyle('default');
    expect(useSettingsStore.getState().uiStyle).toBe('default');
    expect(documentElement.dataset.uiStyle).toBeUndefined();
  });

  it('sanitizes invalid persisted or runtime uiStyle values back to default', () => {
    applyUiStyle('liquid-glass');
    expect(documentElement.dataset.uiStyle).toBe('liquid-glass');

    useSettingsStore.getState().setUiStyle('not-a-style' as never);
    expect(useSettingsStore.getState().uiStyle).toBe('liquid-glass');
    expect(documentElement.dataset.uiStyle).toBe('liquid-glass');

    const current = {
      editMode: 'apply_patch' as const,
      accentColor: 'theme' as const,
      uiStyle: DEFAULT_UI_STYLE,
    };
    expect(mergeSettingsState({ uiStyle: 'liquid-glass' }, current).uiStyle).toBe('liquid-glass');
    expect(mergeSettingsState({ uiStyle: 'enso-sumi' }, current).uiStyle).toBe('enso-sumi');
    expect(mergeSettingsState({ uiStyle: 'default' }, current).uiStyle).toBe('default');
    expect(mergeSettingsState({ uiStyle: 'bogus' }, current).uiStyle).toBe('liquid-glass');
    expect(mergeSettingsState({}, current).uiStyle).toBe('liquid-glass');
  });
});
