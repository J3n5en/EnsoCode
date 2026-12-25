import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SourceRect } from '@shared/computer/remoteScreen';
import type { ComputerWindowInfo } from '@shared/computer/types';
import { describe, expect, it, vi } from 'vitest';
import {
  clampRectToDisplay,
  createFileVirtualDisplayLedger,
  createVirtualDisplayEvacuator,
  fitRectCenteredInDisplay,
  isWindowCenterInsideRect,
  parseVirtualDisplayLedgerJson,
  type VirtualDisplayLedgerEntry,
} from './virtualDisplayEvacuation';

const PRIMARY_BOUNDS: SourceRect = { x: 0, y: 0, width: 1440, height: 900 };
const VIRTUAL_BOUNDS: SourceRect = { x: 1440, y: 0, width: 430, height: 930 };

describe('geometry helpers', () => {
  it('checks whether window center lies inside virtual display bounds', () => {
    expect(
      isWindowCenterInsideRect({ x: 1450, y: 20, width: 400, height: 800 }, VIRTUAL_BOUNDS)
    ).toBe(true);
    expect(
      isWindowCenterInsideRect({ x: 100, y: 100, width: 800, height: 600 }, VIRTUAL_BOUNDS)
    ).toBe(false);
    // Straddling edge: center is still on primary display (1400 < 1440)
    expect(
      isWindowCenterInsideRect({ x: 1200, y: 100, width: 400, height: 600 }, VIRTUAL_BOUNDS)
    ).toBe(false);
    // Straddling edge: center is on virtual display (1450 >= 1440)
    expect(
      isWindowCenterInsideRect({ x: 1250, y: 100, width: 400, height: 600 }, VIRTUAL_BOUNDS)
    ).toBe(true);
  });

  it('clamps offscreen or oversized original rects inside primary display bounds', () => {
    expect(clampRectToDisplay({ x: 200, y: 100, width: 800, height: 600 }, PRIMARY_BOUNDS)).toEqual(
      { x: 200, y: 100, width: 800, height: 600 }
    );
    expect(
      clampRectToDisplay({ x: 1800, y: -50, width: 2000, height: 1200 }, PRIMARY_BOUNDS)
    ).toEqual({ x: 0, y: 0, width: 1440, height: 900 });
    expect(
      clampRectToDisplay({ x: 1200, y: 700, width: 500, height: 400 }, PRIMARY_BOUNDS)
    ).toEqual({ x: 940, y: 500, width: 500, height: 400 });
  });

  it('centers and fits untracked windows onto the primary display', () => {
    expect(fitRectCenteredInDisplay({ width: 400, height: 700 }, PRIMARY_BOUNDS)).toEqual({
      x: 520,
      y: 100,
      width: 400,
      height: 700,
    });
    expect(fitRectCenteredInDisplay({ width: 2000, height: 1200 }, PRIMARY_BOUNDS)).toEqual({
      x: 0,
      y: 0,
      width: 1440,
      height: 900,
    });
  });
});

describe('createVirtualDisplayEvacuator', () => {
  it('persists the ledger BEFORE moving a window and preserves originalRect on subsequent moves', async () => {
    const events: string[] = [];
    const store: { entries: VirtualDisplayLedgerEntry[] | null } = { entries: null };
    const windows: ComputerWindowInfo[] = [
      { id: '101', app: 'Notes', title: 'Scratch', x: 120, y: 80, width: 700, height: 500 },
    ];

    const evacuator = createVirtualDisplayEvacuator({
      listWindows: async () => windows,
      setWindowBounds: async (id, rect) => {
        events.push(`move:${id}`);
        const win = windows.find((w) => w.id === id);
        if (win) Object.assign(win, rect);
        return { ok: true, bounds: rect };
      },
      getPrimaryDisplayBounds: async () => PRIMARY_BOUNDS,
      listDisplayBounds: async () => [PRIMARY_BOUNDS, VIRTUAL_BOUNDS],
      readLedger: async () => store.entries,
      writeLedger: async (entries) => {
        events.push('writeLedger');
        store.entries = [...entries];
      },
      deleteLedger: async () => {
        store.entries = null;
      },
      now: () => 1700000000000,
    });

    const first = await evacuator.recordAndMoveWindow('101', VIRTUAL_BOUNDS);
    expect(first).toEqual({ ok: true });
    expect(events).toEqual(['writeLedger', 'move:101']);
    expect(store.entries).toEqual([
      {
        windowId: '101',
        app: 'Notes',
        title: 'Scratch',
        originalRect: { x: 120, y: 80, width: 700, height: 500 },
        movedAt: 1700000000000,
      },
    ]);

    // Moving the same window again inside the virtual display must NOT overwrite its originalRect.
    const second = await evacuator.recordAndMoveWindow('101', {
      x: 1450,
      y: 20,
      width: 410,
      height: 880,
    });
    expect(second).toEqual({ ok: true });
    expect(events).toEqual(['writeLedger', 'move:101', 'move:101']);
    expect(store.entries?.[0].originalRect).toEqual({ x: 120, y: 80, width: 700, height: 500 });
  });

  it('says why a window could not be moved and keeps its way home on record', async () => {
    let entries: VirtualDisplayLedgerEntry[] | null = null;
    const evacuator = createVirtualDisplayEvacuator({
      listWindows: async () => [
        { id: '29990', app: 'Notes', title: 'Scratch', x: 29, y: 33, width: 916, height: 842 },
      ],
      setWindowBounds: async () => ({ ok: false, reason: 'fullscreen', detail: 'AXFullScreen' }),
      getPrimaryDisplayBounds: async () => PRIMARY_BOUNDS,
      listDisplayBounds: async () => [PRIMARY_BOUNDS, VIRTUAL_BOUNDS],
      readLedger: async () => entries,
      writeLedger: async (next) => {
        entries = [...next];
      },
      deleteLedger: async () => {
        entries = null;
      },
    });
    const moved = await evacuator.recordAndMoveWindow('29990', VIRTUAL_BOUNDS);
    expect(moved).toMatchObject({ ok: false, reason: 'fullscreen' });
    expect(JSON.stringify(moved)).not.toContain('29990');
    expect(entries).toMatchObject([
      { windowId: '29990', originalRect: { x: 29, y: 33, width: 916, height: 842 } },
    ]);
  });

  it('does not move window if writing the ledger fails', async () => {
    const setWindowBounds = vi.fn();
    const evacuator = createVirtualDisplayEvacuator({
      listWindows: async () => [
        { id: '101', app: 'Notes', title: 'Scratch', x: 120, y: 80, width: 700, height: 500 },
      ],
      setWindowBounds,
      getPrimaryDisplayBounds: async () => PRIMARY_BOUNDS,
      listDisplayBounds: async () => [PRIMARY_BOUNDS, VIRTUAL_BOUNDS],
      readLedger: async () => null,
      writeLedger: async () => {
        throw new Error('disk full');
      },
      deleteLedger: async () => {},
    });

    await expect(evacuator.recordAndMoveWindow('101', VIRTUAL_BOUNDS)).rejects.toThrow('disk full');
    expect(setWindowBounds).not.toHaveBeenCalled();
  });

  it('evacuates tracked windows to clamped originalRect, untracked windows centered on primary, skips closed windows, and deletes ledger', async () => {
    let ledger: VirtualDisplayLedgerEntry[] | null = [
      {
        windowId: '101',
        app: 'Notes',
        title: 'Scratch',
        originalRect: { x: 120, y: 80, width: 700, height: 500 },
        movedAt: 1,
      },
      {
        windowId: '102',
        app: 'Safari',
        title: 'Offscreen Original',
        originalRect: { x: 1600, y: 50, width: 600, height: 400 },
        movedAt: 2,
      },
      {
        windowId: '103',
        app: 'ClosedApp',
        title: 'Gone',
        originalRect: { x: 10, y: 10, width: 400, height: 300 },
        movedAt: 3,
      },
    ];

    const moved = new Map<string, SourceRect>();
    const windows: ComputerWindowInfo[] = [
      // Tracked windows currently on virtual display
      { id: '101', app: 'Notes', title: 'Scratch', x: 1440, y: 0, width: 430, height: 930 },
      { id: '102', app: 'Safari', title: 'Offscreen', x: 1440, y: 0, width: 430, height: 930 },
      // Untracked popup newly opened on the virtual display
      { id: '201', app: 'Safari', title: 'New Popup', x: 1460, y: 40, width: 380, height: 600 },
      // Unrelated window already on the primary display (must NOT be touched)
      { id: '301', app: 'Finder', title: 'Desktop', x: 200, y: 200, width: 600, height: 400 },
    ];

    const deleteLedger = vi.fn(async () => {
      ledger = null;
    });

    const evacuator = createVirtualDisplayEvacuator({
      listWindows: async () => windows,
      setWindowBounds: async (id, rect) => {
        moved.set(id, rect);
        return { ok: true, bounds: rect };
      },
      getPrimaryDisplayBounds: async () => PRIMARY_BOUNDS,
      listDisplayBounds: async () => [PRIMARY_BOUNDS, VIRTUAL_BOUNDS],
      readLedger: async () => ledger,
      writeLedger: async (entries) => {
        ledger = [...entries];
      },
      deleteLedger,
    });

    const result = await evacuator.evacuateDisplay(VIRTUAL_BOUNDS);
    expect(result).toEqual({
      restoredIds: ['101', '102'],
      evacuatedUntrackedIds: ['201'],
      skippedClosedIds: ['103'],
      failedIds: [],
    });
    expect(moved.get('101')).toEqual({ x: 120, y: 80, width: 700, height: 500 });
    expect(moved.get('102')).toEqual({ x: 840, y: 50, width: 600, height: 400 });
    expect(moved.get('201')).toEqual({ x: 530, y: 150, width: 380, height: 600 });
    expect(moved.has('301')).toBe(false);
    expect(deleteLedger).toHaveBeenCalledTimes(1);
    expect(ledger).toBeNull();
  });

  it('recovers stale ledger on startup after a crash and cleans up the ledger file', async () => {
    let ledger: VirtualDisplayLedgerEntry[] | null = [
      {
        windowId: '501',
        app: 'Terminal',
        title: 'zsh',
        originalRect: { x: 100, y: 100, width: 800, height: 600 },
        movedAt: 10,
      },
      {
        windowId: '502',
        app: 'Closed',
        title: 'Closed',
        originalRect: { x: 50, y: 50, width: 400, height: 300 },
        movedAt: 11,
      },
    ];
    const setWindowBounds = vi.fn(async (_id: string, rect: SourceRect) => ({
      ok: true as const,
      bounds: rect,
    }));

    const evacuator = createVirtualDisplayEvacuator({
      listWindows: async () => [
        { id: '501', app: 'Terminal', title: 'zsh', x: 1500, y: 0, width: 430, height: 930 },
      ],
      setWindowBounds,
      getPrimaryDisplayBounds: async () => PRIMARY_BOUNDS,
      listDisplayBounds: async () => [PRIMARY_BOUNDS, VIRTUAL_BOUNDS],
      readLedger: async () => ledger,
      writeLedger: async (entries) => {
        ledger = [...entries];
      },
      deleteLedger: async () => {
        ledger = null;
      },
    });

    const firstRecovery = await evacuator.recoverStaleLedger();
    expect(firstRecovery).toEqual({
      recovered: true,
      restoredIds: ['501'],
      skippedClosedIds: ['502'],
      failedIds: [],
    });
    expect(setWindowBounds).toHaveBeenCalledWith('501', {
      x: 100,
      y: 100,
      width: 800,
      height: 600,
    });
    expect(ledger).toBeNull();

    // Idempotent second run finds nothing to recover.
    const secondRecovery = await evacuator.recoverStaleLedger();
    expect(secondRecovery).toEqual({
      recovered: false,
      restoredIds: [],
      skippedClosedIds: [],
      failedIds: [],
    });
  });
});

describe('evacuator safety', () => {
  const SECOND_BOUNDS: SourceRect = { x: -1920, y: 0, width: 1920, height: 1080 };
  const entry = (over: Partial<VirtualDisplayLedgerEntry> = {}): VirtualDisplayLedgerEntry => ({
    windowId: '101',
    app: 'Notes',
    title: 'Scratch',
    originalRect: { x: 120, y: 80, width: 700, height: 500 },
    movedAt: 1,
    ...over,
  });

  function setup(input: {
    ledger: VirtualDisplayLedgerEntry[] | null;
    windows: ComputerWindowInfo[];
    displays?: SourceRect[];
    failing?: string[];
  }) {
    const state = { ledger: input.ledger };
    const moved = new Map<string, SourceRect>();
    const evacuator = createVirtualDisplayEvacuator({
      listWindows: async () => input.windows,
      setWindowBounds: async (id, rect) => {
        if (input.failing?.includes(id)) return { ok: false, reason: 'refused', detail: 'test' };
        moved.set(id, rect);
        return { ok: true, bounds: rect };
      },
      getPrimaryDisplayBounds: async () => PRIMARY_BOUNDS,
      listDisplayBounds: async () => input.displays ?? [PRIMARY_BOUNDS, VIRTUAL_BOUNDS],
      readLedger: async () => state.ledger,
      writeLedger: async (entries) => {
        state.ledger = [...entries];
      },
      deleteLedger: async () => {
        state.ledger = null;
      },
    });
    return { evacuator, state, moved };
  }

  const onVirtual = (id: string, app: string): ComputerWindowInfo => ({
    id,
    app,
    title: '',
    x: 1440,
    y: 0,
    width: 430,
    height: 930,
  });

  it('returns a window to the second monitor it came from', async () => {
    const originalRect = { x: -1500, y: 100, width: 800, height: 600 };
    const displays = [PRIMARY_BOUNDS, SECOND_BOUNDS, VIRTUAL_BOUNDS];
    const evacuated = setup({
      ledger: [entry({ originalRect })],
      windows: [onVirtual('101', 'Notes')],
      displays,
    });
    await evacuated.evacuator.evacuateDisplay(VIRTUAL_BOUNDS);
    expect(evacuated.moved.get('101')).toEqual(originalRect);

    const recovered = setup({
      ledger: [entry({ originalRect })],
      windows: [onVirtual('101', 'Notes')],
      displays: [PRIMARY_BOUNDS, SECOND_BOUNDS],
    });
    await recovered.evacuator.recoverStaleLedger();
    expect(recovered.moved.get('101')).toEqual(originalRect);
  });

  it('never restores a window onto the virtual display that is going away', async () => {
    const { evacuator, moved } = setup({
      ledger: [entry({ originalRect: { x: 1450, y: 20, width: 400, height: 600 } })],
      windows: [onVirtual('101', 'Notes')],
    });
    await evacuator.evacuateDisplay(VIRTUAL_BOUNDS);
    expect(moved.get('101')).toEqual({ x: 1040, y: 20, width: 400, height: 600 });
  });

  it('keeps only the windows that failed to move in the ledger, so the next run retries them', async () => {
    const ledger = [entry(), entry({ windowId: '102', app: 'Safari' })];
    const windows = [onVirtual('101', 'Notes'), onVirtual('102', 'Safari')];
    const evacuated = setup({ ledger, windows, failing: ['102'] });
    expect((await evacuated.evacuator.evacuateDisplay(VIRTUAL_BOUNDS)).failedIds).toEqual(['102']);
    expect(evacuated.state.ledger).toEqual([ledger[1]]);

    const recovered = setup({ ledger, windows, failing: ['102'] });
    await recovered.evacuator.recoverStaleLedger();
    expect(recovered.state.ledger).toEqual([ledger[1]]);
  });

  it('leaves another app alone when a reboot reused the recorded window number', async () => {
    const { evacuator, moved, state } = setup({
      ledger: [entry()],
      windows: [onVirtual('101', 'Safari')],
    });
    expect((await evacuator.recoverStaleLedger()).skippedClosedIds).toEqual(['101']);
    expect(moved.size).toBe(0);
    expect(state.ledger).toBeNull();
  });

  it('only restores recorded windows when the virtual display bounds are unknown', async () => {
    const { evacuator, moved } = setup({
      ledger: [entry()],
      windows: [
        onVirtual('101', 'Notes'),
        { id: '301', app: 'Finder', title: '', x: 10, y: 40, width: 300, height: 400 },
      ],
    });
    await evacuator.evacuateDisplay(null);
    expect([...moved.keys()]).toEqual(['101']);
  });
});

describe('createFileVirtualDisplayLedger', () => {
  it('atomically writes, reads, validates, and deletes ledger files on disk', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vd-ledger-'));
    const ledgerPath = path.join(dir, 'nested', 'ledger.json');
    const store = createFileVirtualDisplayLedger(ledgerPath);

    try {
      expect(await store.readLedger()).toBeNull();

      const entries: VirtualDisplayLedgerEntry[] = [
        {
          windowId: '99',
          app: 'Notes',
          title: 'Draft',
          originalRect: { x: 50, y: 60, width: 640, height: 480 },
          movedAt: 12345,
        },
      ];
      await store.writeLedger(entries);
      expect(await store.readLedger()).toEqual(entries);

      await store.deleteLedger();
      expect(await store.readLedger()).toBeNull();
      // Deleting an already-absent file is idempotent.
      await expect(store.deleteLedger()).resolves.toBeUndefined();

      // Corrupted JSON degrades to null cleanly.
      await writeFile(ledgerPath, '{not valid json', 'utf8');
      expect(await store.readLedger()).toBeNull();
      expect(parseVirtualDisplayLedgerJson('{"version":2,"entries":[]}')).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('resolves the ledger location on use, after startup has set userData', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vd-ledger-'));
    let target = path.join(dir, 'before-setPath', 'ledger.json');
    const store = createFileVirtualDisplayLedger(() => target);
    target = path.join(dir, 'after-setPath', 'ledger.json');
    try {
      await store.writeLedger([]);
      expect(await readFile(target, 'utf8')).toContain('"version": 1');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
