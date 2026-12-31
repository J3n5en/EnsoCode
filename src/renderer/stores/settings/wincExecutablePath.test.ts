import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeSettingsState } from './migrate';

const disk = vi.hoisted(() => ({ value: null as unknown }));
vi.stubGlobal('navigator', { language: 'en-US' });
vi.stubGlobal('document', {
  documentElement: {
    dataset: {},
    lang: 'en',
    classList: { toggle: vi.fn() },
    style: { setProperty: vi.fn(), removeProperty: vi.fn() },
  },
});
const writeKey = vi.fn(async (_key: string, value: unknown) => {
  disk.value = { 'enso-settings': value };
  return true;
});
vi.stubGlobal('window', {
  matchMedia: () => ({ matches: false, addEventListener: vi.fn() }),
  electronAPI: {
    settings: { read: vi.fn(async () => disk.value), writeKey, onChanged: vi.fn() },
    sourceAuthority: {
      read: vi.fn(async () => ({ projects: [], conversations: [] })),
      onChanged: vi.fn(() => vi.fn()),
    },
    instructions: { delete: vi.fn(async () => ({ ok: true })) },
  },
});

const settings = await import('./index');
await settings.useSettingsStore.persist.rehydrate();

beforeEach(() => {
  settings.useSettingsStore.setState({ wincExecutablePath: 'winc' });
  writeKey.mockClear();
});

describe('wincExecutablePath 设置', () => {
  it('默认为 winc，setter 拒绝非法路径并回落默认值', () => {
    const state = settings.useSettingsStore.getState();
    expect(state.wincExecutablePath).toBe('winc');
    expect(typeof state.setWincExecutablePath).toBe('function');
    state.setWincExecutablePath('/Applications/Winc.app/Contents/MacOS/winc');
    expect(settings.useSettingsStore.getState().wincExecutablePath).toBe(
      '/Applications/Winc.app/Contents/MacOS/winc'
    );
    state.setWincExecutablePath('winc --wait');
    expect(settings.useSettingsStore.getState().wincExecutablePath).toBe('winc');
  });

  it('持久化保存路径，重新水合与 merge 时归一化脏值', async () => {
    const portable = 'C:\\Program Files\\Winc\\winc.exe';
    settings.useSettingsStore.getState().setWincExecutablePath(portable);
    expect(writeKey).toHaveBeenLastCalledWith(
      'enso-settings',
      expect.objectContaining({
        state: expect.objectContaining({ wincExecutablePath: portable }),
      })
    );
    disk.value = {
      'enso-settings': { state: { wincExecutablePath: 'relative/winc' }, version: 20 },
    };
    await settings.useSettingsStore.persist.rehydrate();
    expect(settings.useSettingsStore.getState().wincExecutablePath).toBe('winc');
    const current = {
      editMode: 'apply_patch' as const,
      accentColor: 'violet' as const,
      wincExecutablePath: 'winc',
    };
    expect(
      mergeSettingsState({ wincExecutablePath: '/opt/winc/bin/winc' }, current).wincExecutablePath
    ).toBe('/opt/winc/bin/winc');
    expect(mergeSettingsState({ wincExecutablePath: 'winc -a' }, current).wincExecutablePath).toBe(
      'winc'
    );
  });
});
