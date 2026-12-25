import { computeVirtualDisplaySpec } from '@shared/computer/virtualDisplayPlan';
import { describe, expect, it, vi } from 'vitest';
import {
  createVirtualDisplayNative,
  loadMacosVirtualDisplayNative,
  type VirtualDisplayBindings,
} from './virtualDisplayNative';

function createFakeClock() {
  let current = 0;
  return {
    now: () => current,
    sleep: async (ms: number) => {
      current += ms;
    },
  };
}

describe('loadMacosVirtualDisplayNative', () => {
  it('returns null on non-darwin platforms without loading native frameworks', async () => {
    expect(await loadMacosVirtualDisplayNative({ platform: 'linux' })).toBeNull();
    expect(await loadMacosVirtualDisplayNative({ platform: 'win32' })).toBeNull();
  });
});

describe('createVirtualDisplayNative', () => {
  const spec = computeVirtualDisplaySpec({ viewportWidth: 390, viewportHeight: 844 });

  it('reports unsupported and refuses creation when CGVirtualDisplay classes are absent', async () => {
    const bindings: VirtualDisplayBindings = {
      hasClasses: () => false,
      createRawDisplay: vi.fn(),
      applyRawModes: vi.fn(),
      releaseRawDisplay: vi.fn(),
      onlineDisplayIds: () => [1],
    };

    const native = createVirtualDisplayNative(bindings);
    expect(native.isSupported()).toBe(false);
    expect(await native.create(spec)).toBeNull();
    expect(bindings.createRawDisplay).not.toHaveBeenCalled();
  });

  it('creates display, applies HiDPI modes, and waits until displayId appears online', async () => {
    const clock = createFakeClock();
    const handle = { id: 'vd-1' };
    let onlineChecks = 0;

    const bindings: VirtualDisplayBindings = {
      hasClasses: () => true,
      createRawDisplay: vi.fn(() => ({ handle, displayId: 42 })),
      applyRawModes: vi.fn(() => true),
      releaseRawDisplay: vi.fn(),
      onlineDisplayIds: () => {
        onlineChecks += 1;
        return onlineChecks >= 3 ? [1, 42] : [1];
      },
    };

    const native = createVirtualDisplayNative(bindings, {
      onlineTimeoutMs: 500,
      pollIntervalMs: 25,
      ...clock,
    });

    const created = await native.create(spec);
    expect(created).toEqual({ displayId: 42, serial: spec.serialCandidates[0], handle });
    expect(bindings.applyRawModes).toHaveBeenCalledWith(handle, spec.modes, true);
    expect(native.isOnline(42)).toBe(true);
    expect(native.onlineDisplayIds()).toEqual([1, 42]);
    expect(bindings.releaseRawDisplay).not.toHaveBeenCalled();
  });

  it('falls back across serial candidates on null creation, mode failure, or online timeout without leaking handles', async () => {
    const clock = createFakeClock();
    const released: unknown[] = [];
    const handles = new Map<number, { serial: number }>();
    let onlineIds = [1];

    const bindings: VirtualDisplayBindings = {
      hasClasses: () => true,
      createRawDisplay: vi.fn((_spec, serial) => {
        if (serial === 1001) return null;
        const h = { serial };
        handles.set(serial, h);
        return { handle: h, displayId: serial };
      }),
      applyRawModes: vi.fn((handle) => {
        const serial = (handle as { serial: number }).serial;
        if (serial === 1002) return false;
        if (serial === 1004) {
          onlineIds = [1, 1004];
        }
        return true;
      }),
      releaseRawDisplay: vi.fn((handle) => {
        released.push(handle);
      }),
      onlineDisplayIds: () => onlineIds,
    };

    const native = createVirtualDisplayNative(bindings, {
      onlineTimeoutMs: 100,
      pollIntervalMs: 50,
      ...clock,
    });

    const created = await native.create(spec);
    expect(created).toEqual({
      displayId: 1004,
      serial: 1004,
      handle: handles.get(1004),
    });
    // Handles from serial 1002 (applyModes failed) and 1003 (timed out) must both be released.
    expect(released).toEqual([handles.get(1002), handles.get(1003)]);
  });

  it('returns null when every serial candidate fails', async () => {
    const clock = createFakeClock();
    const bindings: VirtualDisplayBindings = {
      hasClasses: () => true,
      createRawDisplay: () => null,
      applyRawModes: () => false,
      releaseRawDisplay: vi.fn(),
      onlineDisplayIds: () => [1],
    };

    const native = createVirtualDisplayNative(bindings, {
      onlineTimeoutMs: 50,
      pollIntervalMs: 25,
      ...clock,
    });

    expect(await native.create(spec)).toBeNull();
  });

  it('releases display handle, waits for offline confirmation, and prevents double-release on repeated destroy', async () => {
    const clock = createFakeClock();
    const handle = { id: 'vd-destroy' };
    let online = true;
    let released = false;
    let offlinePolls = 0;

    const bindings: VirtualDisplayBindings = {
      hasClasses: () => true,
      createRawDisplay: () => ({ handle, displayId: 77 }),
      applyRawModes: () => true,
      releaseRawDisplay: vi.fn(() => {
        released = true;
      }),
      onlineDisplayIds: () => {
        if (!online) return [1];
        if (released) {
          offlinePolls += 1;
          if (offlinePolls >= 2) {
            online = false;
            return [1];
          }
        }
        return [1, 77];
      },
    };

    const native = createVirtualDisplayNative(bindings, {
      onlineTimeoutMs: 200,
      offlineTimeoutMs: 200,
      pollIntervalMs: 25,
      ...clock,
    });

    const created = await native.create(spec);
    expect(created?.displayId).toBe(77);

    await native.destroy(handle);
    expect(bindings.releaseRawDisplay).toHaveBeenCalledTimes(1);
    expect(native.isOnline(77)).toBe(false);

    // Calling destroy a second time must be a safe no-op (no double-release crash).
    await native.destroy(handle);
    expect(bindings.releaseRawDisplay).toHaveBeenCalledTimes(1);
  });

  it('rejects applyModes with empty modes or null handle', () => {
    const bindings: VirtualDisplayBindings = {
      hasClasses: () => true,
      createRawDisplay: () => null,
      applyRawModes: vi.fn(() => true),
      releaseRawDisplay: vi.fn(),
      onlineDisplayIds: () => [1],
    };

    const native = createVirtualDisplayNative(bindings);
    expect(native.applyModes(null, spec.modes, true)).toBe(false);
    expect(native.applyModes({ id: 'h' }, [], true)).toBe(false);
    expect(native.applyModes({ id: 'h' }, spec.modes, true)).toBe(true);
  });
});
