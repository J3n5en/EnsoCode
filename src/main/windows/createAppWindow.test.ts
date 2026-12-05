import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp',
    isPackaged: false,
    getAppPath: () => '/tmp',
    getName: () => 'EnsoCode',
  },
  BrowserWindow: { getAllWindows: () => [] },
  Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
  nativeTheme: { shouldUseDarkColors: false },
  screen: {
    getAllDisplays: () => [],
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
    on: () => {},
    removeListener: () => {},
  },
  WebContentsView: class {},
}));

import { outerWindowWebPreferences } from './createAppWindow';

describe('outerWindowWebPreferences', () => {
  it('omits preload and enables sandbox for pinned workbench outer shell', () => {
    const prefs = outerWindowWebPreferences(true);
    expect(prefs.preload).toBeUndefined();
    expect(prefs.sandbox).toBe(true);
    expect(prefs.contextIsolation).toBe(true);
    expect(prefs.nodeIntegration).toBe(false);
  });

  it('attaches preload for regular non-pinned windows', () => {
    const prefs = outerWindowWebPreferences(false);
    expect(typeof prefs.preload).toBe('string');
    expect(prefs.preload).toContain('preload/index.mjs');
    expect(prefs.contextIsolation).toBe(true);
    expect(prefs.nodeIntegration).toBe(false);
  });
});
