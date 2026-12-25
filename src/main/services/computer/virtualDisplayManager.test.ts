import type { SourceRect } from '@shared/computer/remoteScreen';
import { describe, expect, it, vi } from 'vitest';
import type { VirtualDisplayEvacuator } from './virtualDisplayEvacuation';
import { createVirtualDisplayManager } from './virtualDisplayManager';
import type { VirtualDisplayNative } from './virtualDisplayNative';

const LIVE_BOUNDS: SourceRect = { x: 1440, y: 0, width: 430, height: 930 };

function createFakeEvacuator(): VirtualDisplayEvacuator {
  return {
    recordAndMoveWindow: vi.fn(async () => ({ ok: true as const })),
    evacuateDisplay: vi.fn(async () => ({
      restoredIds: ['101'],
      evacuatedUntrackedIds: [],
      skippedClosedIds: [],
      failedIds: [],
    })),
    recoverStaleLedger: vi.fn(async () => ({
      recovered: true,
      restoredIds: ['501'],
      skippedClosedIds: [],
      failedIds: [],
    })),
  };
}

function createFakeNative(overrides?: Partial<VirtualDisplayNative>): VirtualDisplayNative {
  let nextId = 100;
  const online = new Set<number>([1]);
  const handleIds = new Map<unknown, number>();

  return {
    isSupported: vi.fn(() => true),
    create: vi.fn(async (spec) => {
      const displayId = nextId++;
      const handle = { displayId };
      online.add(displayId);
      handleIds.set(handle, displayId);
      return { displayId, serial: spec.serialCandidates[0], handle };
    }),
    applyModes: vi.fn(() => true),
    destroy: vi.fn(async (handle) => {
      const id = handleIds.get(handle);
      if (id !== undefined) online.delete(id);
    }),
    isOnline: vi.fn((id) => online.has(id)),
    onlineDisplayIds: vi.fn(() => [...online]),
    ...overrides,
  };
}

describe('createVirtualDisplayManager', () => {
  it('reports unavailable and fails ensureDisplay cleanly when native support is missing', async () => {
    const evacuator = createFakeEvacuator();
    const manager = createVirtualDisplayManager({
      loadNative: async () => null,
      evacuator,
      getDisplayBounds: async () => LIVE_BOUNDS,
    });

    expect(await manager.isAvailable()).toBe(false);
    expect(manager.getState()).toEqual({
      active: false,
      supported: false,
      displayId: null,
      sourceId: null,
      spec: null,
    });

    const ensured = await manager.ensureDisplay({ viewportWidth: 390, viewportHeight: 844 });
    expect(ensured.ok).toBe(false);
    expect(manager.getState().active).toBe(false);
  });

  it('creates a virtual display, reshapes in-place when bounds fit, and recreates when orientation expands maxPixels', async () => {
    const native = createFakeNative();
    const evacuator = createFakeEvacuator();
    const sleep = vi.fn(async () => {});

    const manager = createVirtualDisplayManager({
      loadNative: async () => native,
      evacuator,
      getDisplayBounds: async () => LIVE_BOUNDS,
      teardownSettleMs: 100,
      sleep,
    });

    expect(await manager.isAvailable()).toBe(true);

    // 1. Start with landscape desktop (maxPixelsWide = 3840, maxPixelsHigh = 2400)
    const first = await manager.ensureDisplay({ viewportWidth: 1600, viewportHeight: 1000 });
    expect(first).toEqual({
      ok: true,
      displayId: 100,
      sourceId: 'display:100',
      width: 1600,
      height: 1000,
    });
    expect(manager.getState().active).toBe(true);
    expect(manager.getState().sourceId).toBe('display:100');

    // 2. Reshape to a narrower landscape viewport that fits within 3840x2400 -> in-place applyModes!
    const reshaped = await manager.ensureDisplay({ viewportWidth: 844, viewportHeight: 390 });
    expect(reshaped).toEqual({
      ok: true,
      displayId: 100,
      sourceId: 'display:100',
      width: 844,
      height: 390,
    });
    expect(native.applyModes).toHaveBeenCalledTimes(1);
    expect(native.create).toHaveBeenCalledTimes(1);
    expect(native.destroy).not.toHaveBeenCalled();

    // 3. Flip to portrait phone (needs maxPixelsHigh > 2400) -> tears down old and creates new!
    const rotated = await manager.ensureDisplay({ viewportWidth: 390, viewportHeight: 844 });
    expect(rotated.ok).toBe(true);
    if (rotated.ok) {
      expect(rotated.displayId).toBe(101);
      expect(rotated.sourceId).toBe('display:101');
      expect(rotated.width).toBe(430);
    }
    expect(evacuator.evacuateDisplay).toHaveBeenCalledTimes(1);
    expect(native.destroy).toHaveBeenCalledTimes(1);
    expect(native.create).toHaveBeenCalledTimes(2);
  });

  it('guards moveWindowToVirtual against inactive state and EnsoCode/sensitive windows', async () => {
    const native = createFakeNative();
    const evacuator = createFakeEvacuator();

    const manager = createVirtualDisplayManager({
      loadNative: async () => native,
      evacuator,
      getDisplayBounds: async () => LIVE_BOUNDS,
      assertWindowMovable: (windowId) =>
        windowId === 'ensocode-main' ? 'Refusing to move EnsoCode or sensitive window' : null,
    });

    // Rejects when inactive
    expect(await manager.moveWindowToVirtual('101')).toEqual({
      ok: false,
      error: 'No active virtual display',
      reason: 'no-virtual-display',
    });
    expect(evacuator.recordAndMoveWindow).not.toHaveBeenCalled();

    await manager.ensureDisplay({ viewportWidth: 390, viewportHeight: 844 });

    // Rejects sensitive window
    expect(await manager.moveWindowToVirtual('ensocode-main')).toEqual({
      ok: false,
      error: 'Refusing to move EnsoCode or sensitive window',
      reason: 'protected',
    });
    expect(evacuator.recordAndMoveWindow).not.toHaveBeenCalled();

    // Allows regular window
    expect(await manager.moveWindowToVirtual('101')).toEqual({ ok: true });
    expect(evacuator.recordAndMoveWindow).toHaveBeenCalledWith('101', LIVE_BOUNDS);
  });

  it('tears down in strict order (evacuate -> settle -> destroy), is idempotent, and delegates recoverOnStartup', async () => {
    const order: string[] = [];
    const liveBounds: SourceRect = { x: 1440, y: 0, width: 430, height: 930 };

    const native = createFakeNative({
      destroy: vi.fn(async () => {
        order.push('destroy');
      }),
    });
    const evacuator = createFakeEvacuator();
    evacuator.evacuateDisplay = vi.fn(async (bounds) => {
      order.push(`evacuate:${bounds.x},${bounds.y},${bounds.width}x${bounds.height}`);
      return {
        restoredIds: ['101'],
        evacuatedUntrackedIds: [],
        skippedClosedIds: [],
        failedIds: [],
      };
    });

    const manager = createVirtualDisplayManager({
      loadNative: async () => native,
      evacuator,
      getDisplayBounds: async () => liveBounds,
      teardownSettleMs: 75,
      sleep: async (ms) => {
        order.push(`sleep:${ms}`);
      },
    });

    // Startup recovery delegates cleanly
    const recovered = await manager.recoverOnStartup();
    expect(recovered.recovered).toBe(true);
    expect(evacuator.recoverStaleLedger).toHaveBeenCalledTimes(1);

    // Teardown while inactive is a safe no-op
    await manager.teardown();
    expect(order).toEqual([]);

    await manager.ensureDisplay({ viewportWidth: 390, viewportHeight: 844 });

    // Concurrent and repeated teardowns only execute once in strict order
    await Promise.all([manager.teardown(), manager.teardown()]);
    await manager.teardown();

    expect(order).toEqual(['evacuate:1440,0,430x930', 'sleep:75', 'destroy']);
    expect(manager.getState()).toEqual({
      active: false,
      supported: true,
      displayId: null,
      sourceId: null,
      spec: null,
    });
  });

  it('still destroys the virtual display and resets state if evacuation throws during teardown', async () => {
    const native = createFakeNative();
    const evacuator = createFakeEvacuator();
    evacuator.evacuateDisplay = vi.fn(async () => {
      throw new Error('AX timeout');
    });

    const manager = createVirtualDisplayManager({
      loadNative: async () => native,
      evacuator,
      getDisplayBounds: async () => LIVE_BOUNDS,
      teardownSettleMs: 0,
    });

    await manager.ensureDisplay({ viewportWidth: 390, viewportHeight: 844 });
    await expect(manager.teardown()).resolves.toBeUndefined();
    expect(native.destroy).toHaveBeenCalledTimes(1);
    expect(manager.getState().active).toBe(false);
  });

  it('waits until the new display is listed before reporting it ready', async () => {
    let lookups = 0;
    const manager = createVirtualDisplayManager({
      loadNative: async () => createFakeNative(),
      evacuator: createFakeEvacuator(),
      getDisplayBounds: async () => (++lookups < 4 ? null : LIVE_BOUNDS),
      sleep: async () => {},
    });
    expect((await manager.ensureDisplay({ viewportWidth: 390, viewportHeight: 844 })).ok).toBe(
      true
    );
    expect(lookups).toBe(4);
  });

  it('destroys a display that never shows up instead of leaving it behind', async () => {
    const native = createFakeNative();
    const manager = createVirtualDisplayManager({
      loadNative: async () => native,
      evacuator: createFakeEvacuator(),
      getDisplayBounds: async () => null,
      sleep: async () => {},
    });
    expect((await manager.ensureDisplay({ viewportWidth: 390, viewportHeight: 844 })).ok).toBe(
      false
    );
    expect(native.destroy).toHaveBeenCalledTimes(1);
    expect(manager.getState().active).toBe(false);
  });

  it('does not sweep the primary display or move windows there when bounds are unknown', async () => {
    const evacuator = createFakeEvacuator();
    let bounds: SourceRect | null = LIVE_BOUNDS;
    const manager = createVirtualDisplayManager({
      loadNative: async () => createFakeNative(),
      evacuator,
      getDisplayBounds: async () => bounds,
      sleep: async () => {},
    });
    await manager.ensureDisplay({ viewportWidth: 390, viewportHeight: 844 });
    bounds = null;
    expect((await manager.moveWindowToVirtual('101')).ok).toBe(false);
    expect(evacuator.recordAndMoveWindow).not.toHaveBeenCalled();
    await manager.teardown();
    expect(evacuator.evacuateDisplay).toHaveBeenCalledWith(null);
  });

  it('runs recovery, moves, and teardown one at a time', async () => {
    const order: string[] = [];
    const slow = async (name: string) => {
      order.push(`${name}:start`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push(`${name}:end`);
    };
    const base = createFakeEvacuator();
    const evacuator: VirtualDisplayEvacuator = {
      recoverStaleLedger: async () => {
        await slow('recover');
        return base.recoverStaleLedger();
      },
      recordAndMoveWindow: async (id, rect) => {
        await slow(`move-${id}`);
        return base.recordAndMoveWindow(id, rect);
      },
      evacuateDisplay: async (bounds) => {
        await slow('evacuate');
        return base.evacuateDisplay(bounds);
      },
    };
    const manager = createVirtualDisplayManager({
      loadNative: async () => createFakeNative(),
      evacuator,
      getDisplayBounds: async () => LIVE_BOUNDS,
      teardownSettleMs: 0,
    });
    await manager.ensureDisplay({ viewportWidth: 390, viewportHeight: 844 });
    const late = Promise.all([
      manager.recoverOnStartup(),
      manager.moveWindowToVirtual('1'),
      manager.moveWindowToVirtual('2'),
      manager.teardown(),
      manager.moveWindowToVirtual('3'),
    ]);
    const results = await late;
    expect(order).toEqual(
      ['recover', 'move-1', 'move-2', 'evacuate'].flatMap((n) => [`${n}:start`, `${n}:end`])
    );
    expect(results[4]).toMatchObject({ ok: false, reason: 'no-virtual-display' });
  });

  it('stops offering the display as soon as teardown begins', async () => {
    const evacuator = createFakeEvacuator();
    let duringEvacuation: string | null = 'unset';
    const manager = createVirtualDisplayManager({
      loadNative: async () => createFakeNative(),
      evacuator,
      getDisplayBounds: async () => LIVE_BOUNDS,
      teardownSettleMs: 0,
    });
    vi.mocked(evacuator.evacuateDisplay).mockImplementation(async () => {
      duringEvacuation = manager.getState().sourceId;
      throw new Error('stop here');
    });
    await manager.ensureDisplay({ viewportWidth: 390, viewportHeight: 844 });
    await manager.teardown();
    expect(duringEvacuation).toBeNull();
  });
});
