import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseAppName,
  parseRemoteScreenFitWindowOptions,
  type SourceRect,
} from '@shared/computer/remoteScreen';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeFittedWindowRect,
  createFileLedgerStore,
  createMacosWindowBoundsOps,
  createWindowFitManager,
  isZoomableDevApp,
  MENU_BAR_TOP_MARGIN,
  type WindowFitLedger,
  type WindowFitTarget,
} from './remoteScreenWindowFit';

describe('shared boundary parsers for window fit & app catalog', () => {
  it('validates fit window options and clamps zoomSteps to 0..4', () => {
    expect(
      parseRemoteScreenFitWindowOptions({
        sourceId: 'window:101',
        aspectWidth: 9,
        aspectHeight: 19.5,
      })
    ).toEqual({
      sourceId: 'window:101',
      aspectWidth: 9,
      aspectHeight: 19.5,
      zoomSteps: 0,
    });

    expect(
      parseRemoteScreenFitWindowOptions({
        sourceId: ' window:101 ',
        aspectWidth: 390,
        aspectHeight: 844,
        zoomSteps: 12,
      })
    ).toEqual({
      sourceId: 'window:101',
      aspectWidth: 390,
      aspectHeight: 844,
      zoomSteps: 4,
    });

    expect(
      parseRemoteScreenFitWindowOptions({
        sourceId: 'window:101',
        aspectWidth: 9,
        aspectHeight: 16,
        zoomSteps: -3,
      })
    ).toEqual({
      sourceId: 'window:101',
      aspectWidth: 9,
      aspectHeight: 16,
      zoomSteps: 0,
    });

    expect(parseRemoteScreenFitWindowOptions(null)).toBeNull();
    expect(
      parseRemoteScreenFitWindowOptions({ sourceId: '', aspectWidth: 9, aspectHeight: 16 })
    ).toBeNull();
    expect(
      parseRemoteScreenFitWindowOptions({ sourceId: 'window:1', aspectWidth: 0, aspectHeight: 16 })
    ).toBeNull();
    expect(
      parseRemoteScreenFitWindowOptions({
        sourceId: 'window:1',
        aspectWidth: 9,
        aspectHeight: Number.NaN,
      })
    ).toBeNull();
    expect(
      parseRemoteScreenFitWindowOptions({
        sourceId: 'window:1',
        aspectWidth: 9,
        aspectHeight: 16,
        zoomSteps: Number.POSITIVE_INFINITY,
      })
    ).toBeNull();
  });

  it('validates app names and rejects empty, oversized, path traversal, and control chars', () => {
    expect(parseAppName('  Visual Studio Code  ')).toBe('Visual Studio Code');
    expect(parseAppName('iTerm2')).toBe('iTerm2');
    expect(parseAppName('Dr. Cleaner')).toBe('Dr. Cleaner');
    expect(parseAppName('')).toBeNull();
    expect(parseAppName('   ')).toBeNull();
    expect(parseAppName(42)).toBeNull();
    expect(parseAppName('a'.repeat(257))).toBeNull();
    expect(parseAppName('../Terminal')).toBeNull();
    expect(parseAppName('Applications/Safari')).toBeNull();
    expect(parseAppName('C:\\Windows\\calc')).toBeNull();
    expect(parseAppName('Safari\nquit')).toBeNull();
    expect(parseAppName('Safari\u0000')).toBeNull();
  });
});

describe('computeFittedWindowRect', () => {
  const mainDisplay: SourceRect = { x: 0, y: 0, width: 1920, height: 1080 };
  const originalRect: SourceRect = { x: 100, y: 100, width: 1200, height: 800 };

  it('fits a mobile portrait aspect ratio inside displayBounds respecting the macOS menu bar margin', () => {
    const fitted = computeFittedWindowRect({
      displayBounds: mainDisplay,
      originalRect,
      aspectWidth: 9,
      aspectHeight: 19.5,
    });

    const usableHeight = mainDisplay.height - MENU_BAR_TOP_MARGIN;
    expect(fitted.y).toBe(MENU_BAR_TOP_MARGIN);
    expect(fitted.height).toBe(usableHeight);
    expect(fitted.width).toBe(Math.round((usableHeight * 9) / 19.5));
    expect(fitted.x).toBe(Math.round((mainDisplay.width - fitted.width) / 2));
    expect(fitted.x).toBeGreaterThanOrEqual(mainDisplay.x);
    expect(fitted.x + fitted.width).toBeLessThanOrEqual(mainDisplay.x + mainDisplay.width);
    expect(fitted.y + fitted.height).toBeLessThanOrEqual(mainDisplay.y + mainDisplay.height);
  });

  it('centers ultrawide ratios vertically inside usable display area', () => {
    const fitted = computeFittedWindowRect({
      displayBounds: mainDisplay,
      originalRect,
      aspectWidth: 21,
      aspectHeight: 9,
    });

    expect(fitted.width).toBe(1920);
    expect(fitted.height).toBe(Math.round((1920 * 9) / 21));
    expect(fitted.x).toBe(0);
    expect(fitted.y).toBe(
      MENU_BAR_TOP_MARGIN + Math.round((1080 - MENU_BAR_TOP_MARGIN - fitted.height) / 2)
    );
  });

  it('clamps extreme ratios to minimum width and height without exceeding displayBounds', () => {
    const skinny = computeFittedWindowRect({
      displayBounds: mainDisplay,
      originalRect,
      aspectWidth: 1,
      aspectHeight: 20,
    });
    expect(skinny.width).toBe(360);
    expect(skinny.height).toBe(1080 - MENU_BAR_TOP_MARGIN);

    const flat = computeFittedWindowRect({
      displayBounds: mainDisplay,
      originalRect,
      aspectWidth: 20,
      aspectHeight: 1,
    });
    expect(flat.width).toBe(1920);
    expect(flat.height).toBe(320);

    // Secondary display with negative x origin
    const leftDisplay: SourceRect = { x: -1280, y: 0, width: 1280, height: 720 };
    const secondary = computeFittedWindowRect({
      displayBounds: leftDisplay,
      originalRect,
      aspectWidth: 9,
      aspectHeight: 16,
    });
    expect(secondary.x).toBeGreaterThanOrEqual(-1280);
    expect(secondary.x + secondary.width).toBeLessThanOrEqual(0);
    expect(secondary.y).toBe(MENU_BAR_TOP_MARGIN);
  });
});

describe('isZoomableDevApp', () => {
  it('matches known terminals and editors case-insensitively and rejects other apps', () => {
    for (const app of [
      'Terminal',
      'terminal.app',
      'iTerm2',
      'iTerm',
      'Ghostty',
      'WARP',
      'Alacritty',
      'WezTerm',
      'Code',
      'Visual Studio Code',
      'Cursor',
      'Zed',
    ]) {
      expect(isZoomableDevApp(app)).toBe(true);
    }

    for (const app of ['Safari', 'Finder', 'Slack', 'Preview', 'Notes', '']) {
      expect(isZoomableDevApp(app)).toBe(false);
    }
  });
});

describe('createWindowFitManager', () => {
  const display: SourceRect = { x: 0, y: 0, width: 1920, height: 1080 };
  const terminalWin: WindowFitTarget = {
    windowId: '101',
    app: 'Ghostty',
    title: 'zsh',
    pid: 500,
    rect: { x: 120, y: 80, width: 1100, height: 700 },
  };
  const browserWin: WindowFitTarget = {
    windowId: '202',
    app: 'Safari',
    title: 'Docs',
    pid: 600,
    rect: { x: 40, y: 60, width: 1400, height: 900 },
  };

  it('persists ledger BEFORE mutating window bounds ("先记录，后改动"), zooms dev apps, and restores cleanly', async () => {
    const timeline: string[] = [];
    const store: { ledger: WindowFitLedger | null } = { ledger: null };
    const zoomChords: string[][] = [];
    const boundsSet: Array<{ windowId: string; rect: SourceRect }> = [];

    const manager = createWindowFitManager({
      platform: 'darwin',
      getWindowBounds: async () => terminalWin.rect,
      setWindowBounds: async (target, rect) => {
        timeline.push(`setBounds:${target.windowId}`);
        // Ledger must already contain originalRect before bounds are mutated
        expect(store.ledger?.entries[target.windowId]?.originalRect).toEqual(terminalWin.rect);
        boundsSet.push({ windowId: target.windowId, rect });
      },
      sendZoomChord: async (_target, keys) => {
        timeline.push(`zoom:${keys.join('+')}`);
        zoomChords.push(keys);
      },
      readLedger: () => store.ledger,
      writeLedger: (ledger) => {
        timeline.push('writeLedger');
        store.ledger = structuredClone(ledger);
      },
      deleteLedger: () => {
        timeline.push('deleteLedger');
        store.ledger = null;
      },
    });

    const fit = await manager.fitWindow(terminalWin, display, {
      aspectWidth: 9,
      aspectHeight: 19.5,
      zoomSteps: 2,
    });
    expect(fit.ok).toBe(true);
    if (!fit.ok) return;
    expect(fit.zoomSteps).toBe(2);
    expect(fit.restoredPrevious).toBe(false);
    expect(timeline.indexOf('writeLedger')).toBeLessThan(timeline.indexOf('setBounds:101'));
    expect(zoomChords).toEqual([
      ['cmd', '='],
      ['cmd', '='],
    ]);
    expect(store.ledger?.entries['101']?.originalRect).toEqual(terminalWin.rect);
    expect(store.ledger?.entries['101']?.zoomSteps).toBe(2);

    // Re-fitting the same window preserves originalRect and only applies zoom delta
    const refit = await manager.fitWindow(terminalWin, display, {
      aspectWidth: 9,
      aspectHeight: 16,
      zoomSteps: 1,
    });
    expect(refit.ok).toBe(true);
    if (!refit.ok) return;
    expect(refit.zoomSteps).toBe(1);
    expect(zoomChords.at(-1)).toEqual(['cmd', '-']);
    expect(store.ledger?.entries['101']?.originalRect).toEqual(terminalWin.rect);

    // Restore sends exact remaining reverse zoom chord and restores original geometry, then clears ledger
    const restored = await manager.restoreAll();
    expect(restored).toEqual({ restored: ['101'], failed: [] });
    expect(zoomChords.at(-1)).toEqual(['cmd', '-']);
    expect(boundsSet.at(-1)).toEqual({ windowId: '101', rect: terminalWin.rect });
    expect(store.ledger).toBeNull();
    expect(manager.hasFittedWindows()).toBe(false);

    // Idempotent second restore is a no-op
    const secondRestore = await manager.restoreAll();
    expect(secondRestore).toEqual({ restored: [], failed: [] });
  });

  it('does not send zoom chords for non-dev apps and uses ctrl on non-darwin platforms', async () => {
    const chords: string[][] = [];
    let ledger: WindowFitLedger | null = null;

    const manager = createWindowFitManager({
      platform: 'linux',
      getWindowBounds: async () => null,
      setWindowBounds: async () => undefined,
      sendZoomChord: async (_target, keys) => {
        chords.push(keys);
      },
      readLedger: () => ledger,
      writeLedger: (l) => {
        ledger = structuredClone(l);
      },
      deleteLedger: () => {
        ledger = null;
      },
    });

    const safariFit = await manager.fitWindow(browserWin, display, {
      aspectWidth: 9,
      aspectHeight: 16,
      zoomSteps: 3,
    });
    expect(safariFit).toMatchObject({ ok: true, zoomSteps: 0 });
    expect(chords).toEqual([]);

    // Fitting Ghostty automatically restores previous Safari window and uses ctrl+= on linux
    const ghosttyFit = await manager.fitWindow(terminalWin, display, {
      aspectWidth: 9,
      aspectHeight: 16,
      zoomSteps: 2,
    });
    expect(ghosttyFit).toMatchObject({ ok: true, zoomSteps: 2, restoredPrevious: true });
    expect(chords).toEqual([
      ['ctrl', '='],
      ['ctrl', '='],
    ]);

    await manager.restoreWindow('101');
    expect(chords.slice(-2)).toEqual([
      ['ctrl', '-'],
      ['ctrl', '-'],
    ]);
    expect(ledger).toBeNull();
  });

  it('recovers still-open windows from a leftover crash ledger and skips closed windows', async () => {
    const restoredBounds: Array<{ windowId: string; rect: SourceRect }> = [];
    const chords: Array<{ windowId: string; keys: string[] }> = [];
    let ledger: WindowFitLedger | null = {
      version: 1,
      entries: {
        '101': {
          windowId: '101',
          app: 'Ghostty',
          title: 'zsh',
          pid: 500,
          originalRect: terminalWin.rect,
          fittedRect: { x: 700, y: 28, width: 486, height: 1052 },
          zoomSteps: 2,
          updatedAt: 1000,
        },
        '999': {
          windowId: '999',
          app: 'Cursor',
          title: 'Closed Window',
          pid: 999,
          originalRect: { x: 0, y: 0, width: 1000, height: 700 },
          fittedRect: { x: 700, y: 28, width: 486, height: 1052 },
          zoomSteps: 1,
          updatedAt: 1000,
        },
      },
    };

    const manager = createWindowFitManager({
      platform: 'darwin',
      getWindowBounds: async () => null,
      setWindowBounds: async (target, rect) => {
        restoredBounds.push({ windowId: target.windowId, rect });
      },
      sendZoomChord: async (target, keys) => {
        chords.push({ windowId: target.windowId, keys });
      },
      readLedger: () => ledger,
      writeLedger: (l) => {
        ledger = structuredClone(l);
      },
      deleteLedger: () => {
        ledger = null;
      },
    });

    const summary = await manager.recoverFromLedger([
      { windowId: '101', app: 'Ghostty', title: 'zsh', pid: 500 },
    ]);
    expect(summary).toEqual({ restored: ['101'], failed: [] });
    expect(restoredBounds).toEqual([{ windowId: '101', rect: terminalWin.rect }]);
    expect(chords).toEqual([
      { windowId: '101', keys: ['cmd', '-'] },
      { windowId: '101', keys: ['cmd', '-'] },
    ]);
    expect(ledger).toBeNull();
  });

  function makeStore(initial: WindowFitLedger | null = null) {
    const store = { ledger: initial };
    return {
      store,
      deps: {
        platform: 'darwin' as const,
        readLedger: () => store.ledger,
        writeLedger: (ledger: WindowFitLedger) => {
          store.ledger = structuredClone(ledger);
        },
        deleteLedger: () => {
          store.ledger = null;
        },
      },
    };
  }

  const leftover: WindowFitLedger = {
    version: 1,
    entries: {
      '101': {
        windowId: '101',
        app: 'Ghostty',
        title: 'zsh',
        pid: 500,
        originalRect: terminalWin.rect,
        fittedRect: { x: 700, y: 28, width: 486, height: 1052 },
        zoomSteps: 2,
        updatedAt: 1000,
      },
    },
  };

  it('never touches another window when the fitted one was closed or its id now belongs to another app', async () => {
    for (const open of [
      { windowId: '303', app: 'Ghostty', title: 'other', pid: 500 },
      { windowId: '101', app: 'Slack', title: 'general', pid: 900 },
    ]) {
      const { store, deps } = makeStore(structuredClone(leftover));
      const setWindowBounds = vi.fn(async () => undefined);
      const sendZoomChord = vi.fn(async () => undefined);
      const manager = createWindowFitManager({
        ...deps,
        getWindowBounds: async () => null,
        setWindowBounds,
        sendZoomChord,
      });
      expect(await manager.recoverFromLedger([open])).toEqual({ restored: [], failed: [] });
      expect(setWindowBounds).not.toHaveBeenCalled();
      expect(sendZoomChord).not.toHaveBeenCalled();
      expect(store.ledger).toBeNull();
    }
  });

  it('restores a window whose fit was still running when the session ended', async () => {
    const { store, deps } = makeStore();
    let rect = terminalWin.rect;
    let zoom = 0;
    const manager = createWindowFitManager({
      ...deps,
      getWindowBounds: async () => rect,
      setWindowBounds: async (_target, next) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        rect = next;
      },
      sendZoomChord: async (_target, keys) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        zoom += keys[1] === '=' ? 1 : -1;
      },
    });
    const fitting = manager.fitWindow(terminalWin, display, {
      aspectWidth: 9,
      aspectHeight: 16,
      zoomSteps: 2,
    });
    const restoring = manager.restoreAll();
    await Promise.all([fitting, restoring]);
    expect(rect).toEqual(terminalWin.rect);
    expect(zoom).toBe(0);
    expect(manager.hasFittedWindows()).toBe(false);
    expect(store.ledger).toBeNull();
  });

  it('keeps the original geometry when a restore fails, and does not undo zoom twice on retry', async () => {
    const { store, deps } = makeStore();
    let rect = terminalWin.rect;
    let zoom = 0;
    let failAfter = Number.POSITIVE_INFINITY;
    const manager = createWindowFitManager({
      ...deps,
      getWindowBounds: async () => rect,
      setWindowBounds: async (_target, next) => {
        rect = next;
      },
      sendZoomChord: async (_target, keys) => {
        if (failAfter-- <= 0) throw new Error('not in front');
        zoom += keys[1] === '=' ? 1 : -1;
      },
    });
    await manager.fitWindow(terminalWin, display, {
      aspectWidth: 9,
      aspectHeight: 16,
      zoomSteps: 2,
    });
    expect(zoom).toBe(2);

    failAfter = 1;
    const first = await manager.restoreAll();
    expect(first.failed).toHaveLength(1);
    expect(zoom).toBe(1);
    expect(store.ledger?.entries['101']).toMatchObject({
      zoomSteps: 1,
      originalRect: terminalWin.rect,
    });

    failAfter = Number.POSITIVE_INFINITY;
    expect(await manager.restoreAll()).toEqual({ restored: ['101'], failed: [] });
    expect(zoom).toBe(0);
    expect(rect).toEqual(terminalWin.rect);
    expect(store.ledger).toBeNull();
  });

  it('forgets a window that no longer exists after its restore fails', async () => {
    const { store, deps } = makeStore();
    let open = true;
    const manager = createWindowFitManager({
      ...deps,
      getWindowBounds: async () => (open ? browserWin.rect : null),
      setWindowBounds: async () => {
        if (!open) throw new Error('No open window');
      },
      sendZoomChord: async () => undefined,
    });
    await manager.fitWindow(browserWin, display, { aspectWidth: 9, aspectHeight: 16 });
    open = false;
    expect((await manager.restoreAll()).failed).toHaveLength(1);
    expect(manager.hasFittedWindows()).toBe(false);
    expect(store.ledger).toBeNull();
  });

  it('does not delete a ledger that still waits for recovery when nothing is fitted', async () => {
    const { store, deps } = makeStore(structuredClone(leftover));
    const manager = createWindowFitManager({
      ...deps,
      getWindowBounds: async () => null,
      setWindowBounds: async () => undefined,
      sendZoomChord: async () => undefined,
    });
    await manager.restoreAll();
    expect(store.ledger).toEqual(leftover);
  });
});

describe('createFileLedgerStore', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes atomically, reads back valid ledger, ignores corrupt JSON, and deletes cleanly', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'window-fit-ledger-test-'));
    tempDirs.push(dir);
    const ledgerPath = path.join(dir, 'ledger.json');
    const store = createFileLedgerStore(ledgerPath);

    expect(store.readLedger()).toBeNull();

    const sample: WindowFitLedger = {
      version: 1,
      entries: {
        '101': {
          windowId: '101',
          app: 'Code',
          title: 'index.ts',
          pid: 123,
          originalRect: { x: 10, y: 20, width: 1000, height: 700 },
          fittedRect: { x: 700, y: 28, width: 486, height: 1052 },
          zoomSteps: 1,
          updatedAt: 5000,
        },
      },
    };
    store.writeLedger(sample);
    expect(existsSync(ledgerPath)).toBe(true);
    expect(JSON.parse(readFileSync(ledgerPath, 'utf8'))).toEqual(sample);
    expect(store.readLedger()).toEqual(sample);

    writeFileSync(ledgerPath, '{corrupt json', 'utf8');
    expect(store.readLedger()).toBeNull();

    store.deleteLedger();
    expect(existsSync(ledgerPath)).toBe(false);
  });
});

describe('createMacosWindowBoundsOps', () => {
  it('passes untrusted app and title exclusively via osascript argv without script interpolation', async () => {
    const execFile = vi.fn(async () => ({ stdout: '120, 80, 1100, 700\n', stderr: '' }));
    const ops = createMacosWindowBoundsOps({ platform: 'darwin', execFile });

    const maliciousTitle = 'foo" & (do shell script "rm -rf /") & "bar';
    const bounds = await ops.getWindowBounds({
      windowId: '101',
      app: 'Ghostty',
      title: maliciousTitle,
      pid: 4242,
    });
    expect(bounds).toEqual({ x: 120, y: 80, width: 1100, height: 700 });
    expect(execFile).toHaveBeenCalledTimes(1);
    const [bin, args] = execFile.mock.calls[0] as unknown as [string, readonly string[]];
    expect(bin).toBe('/usr/bin/osascript');
    expect(args[0]).toBe('-e');
    // The AppleScript body must never contain the untrusted title!
    expect(args[1]).not.toContain(maliciousTitle);
    expect(args.slice(2)).toEqual(['4242', 'Ghostty', maliciousTitle]);

    await ops.setWindowBounds(
      { windowId: '101', app: 'Ghostty', title: maliciousTitle, pid: 4242 },
      { x: 717, y: 28, width: 486, height: 1052 }
    );
    const [, setArgs] = execFile.mock.calls[1] as unknown as [string, readonly string[]];
    expect(setArgs[1]).not.toContain(maliciousTitle);
    expect(setArgs.slice(2)).toEqual([
      '4242',
      'Ghostty',
      maliciousTitle,
      '717',
      '28',
      '486',
      '1052',
    ]);
  });

  it('is a safe no-op on non-darwin platforms', async () => {
    const execFile = vi.fn();
    const ops = createMacosWindowBoundsOps({ platform: 'win32', execFile });
    expect(
      await ops.getWindowBounds({ windowId: '1', app: 'Code', title: 'Test', pid: 10 })
    ).toBeNull();
    await expect(
      ops.setWindowBounds(
        { windowId: '1', app: 'Code', title: 'Test', pid: 10 },
        { x: 0, y: 0, width: 400, height: 800 }
      )
    ).resolves.toBeUndefined();
    expect(execFile).not.toHaveBeenCalled();
  });
});
