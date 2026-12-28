import { computeVirtualDisplaySpec } from '@shared/computer/virtualDisplayPlan';
import { describe, expect, it, vi } from 'vitest';
import {
  createWinVirtualDisplayNative,
  encodeAddVirtualDisplayParams,
  isSudoVdaProtocolCompatible,
  type WinVirtualDisplayBindings,
} from './winVirtualDisplayNative';

describe('winVirtualDisplayNative (SudoVDA)', () => {
  it('encodes VIRTUAL_DISPLAY_ADD_PARAMS into exact 56-byte struct layout', () => {
    const guid = Buffer.from([
      0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f,
      0x10,
    ]);
    const buf = encodeAddVirtualDisplayParams({
      width: 2614,
      height: 1640,
      refreshRateMhz: 60_000,
      monitorGuid: guid,
      deviceName: 'EnsoCode',
      serialNumber: 'enso-9001',
    });
    expect(buf.length).toBe(56);
    expect(buf.readUInt32LE(0)).toBe(2614);
    expect(buf.readUInt32LE(4)).toBe(1640);
    expect(buf.readUInt32LE(8)).toBe(60_000);
    expect(buf.subarray(12, 28).equals(guid)).toBe(true);
    expect(buf.subarray(28, 42).toString('ascii').replace(/\0+$/u, '')).toBe('EnsoCode');
    expect(buf.subarray(42, 56).toString('ascii').replace(/\0+$/u, '')).toBe('enso-9001');
  });

  it('checks SudoVDA protocol compatibility (>= 0.2)', () => {
    expect(isSudoVdaProtocolCompatible(0, 2)).toBe(true);
    expect(isSudoVdaProtocolCompatible(0, 3)).toBe(true);
    expect(isSudoVdaProtocolCompatible(0, 1)).toBe(false);
    expect(isSudoVdaProtocolCompatible(1, 0)).toBe(false);
  });

  it('creates, updates, pings watchdog, and tears down a Windows virtual display cleanly', async () => {
    let online = [1001];
    const addedGuids: Buffer[] = [];
    const removedGuids: Buffer[] = [];
    const appliedModes: Array<{ displayId: number; w: number; h: number }> = [];
    const pingDriver = vi.fn(() => true);
    const closeDevice = vi.fn();

    const bindings: WinVirtualDisplayBindings = {
      isDriverReady: () => true,
      addVirtualDisplay: (input) => {
        addedGuids.push(input.monitorGuid);
        // Simulate Windows reporting the newly attached display ID
        online = [1001, 2002];
        return true;
      },
      removeVirtualDisplay: (guid) => {
        removedGuids.push(guid);
        online = [1001];
        return true;
      },
      getWatchdogTimeoutSec: () => 15,
      pingDriver,
      onlineDisplayIds: () => [...online],
      applyDisplayMode: (displayId, w, h) => {
        appliedModes.push({ displayId, w, h });
        return true;
      },
      closeDevice,
    };

    const native = createWinVirtualDisplayNative(bindings, {
      sleep: async () => {},
      randomGuid: () => Buffer.alloc(16, 0xab),
    });

    expect(native.isSupported()).toBe(true);
    expect(closeDevice).toHaveBeenCalledTimes(1);
    const spec = computeVirtualDisplaySpec({ viewportWidth: 1280, viewportHeight: 800, dpr: 2 });
    const created = await native.create(spec);
    expect(created).not.toBeNull();
    expect(created?.displayId).toBe(2002);
    expect(addedGuids).toHaveLength(1);
    expect(pingDriver).toHaveBeenCalled();
    expect(native.isOnline(2002)).toBe(true);

    expect(
      native.applyModes(created!.handle, [{ width: 1920, height: 1200, refreshRate: 60 }], true)
    ).toBe(true);
    expect(appliedModes).toEqual([{ displayId: 2002, w: 1920, h: 1200 }]);

    await native.destroy(created!.handle);
    expect(removedGuids).toHaveLength(1);
    expect(removedGuids[0].equals(addedGuids[0])).toBe(true);
    expect(native.isOnline(2002)).toBe(false);
    expect(closeDevice).toHaveBeenCalledTimes(2);
  });

  it('cleans up via removeVirtualDisplay when the new display never comes online', async () => {
    const removeVirtualDisplay = vi.fn(() => true);
    const closeDevice = vi.fn();
    let clock = 0;
    const bindings: WinVirtualDisplayBindings = {
      isDriverReady: () => true,
      addVirtualDisplay: () => true,
      removeVirtualDisplay,
      getWatchdogTimeoutSec: () => 0,
      pingDriver: () => true,
      onlineDisplayIds: () => [1001],
      applyDisplayMode: () => true,
      closeDevice,
    };
    const native = createWinVirtualDisplayNative(bindings, {
      onlineTimeoutMs: 100,
      pollIntervalMs: 50,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    const spec = computeVirtualDisplaySpec({ viewportWidth: 1280, viewportHeight: 800, dpr: 2 });
    expect(await native.create(spec)).toBeNull();
    expect(removeVirtualDisplay).toHaveBeenCalledTimes(1);
    expect(closeDevice).toHaveBeenCalledTimes(1);
  });

  it('closes the probed device handle when idle so the driver can be uninstalled', () => {
    const closeDevice = vi.fn();
    const bindings: WinVirtualDisplayBindings = {
      isDriverReady: () => true,
      addVirtualDisplay: () => true,
      removeVirtualDisplay: () => true,
      getWatchdogTimeoutSec: () => 0,
      pingDriver: () => true,
      onlineDisplayIds: () => [1001],
      applyDisplayMode: () => true,
      closeDevice,
    };
    const native = createWinVirtualDisplayNative(bindings, { sleep: async () => {} });

    expect(native.isSupported()).toBe(true);
    expect(closeDevice).toHaveBeenCalledTimes(1);
  });

  it('closes the device handle when display creation fails and keeps it while a display is active', async () => {
    const closeDevice = vi.fn();
    let online = [1001];
    let allowAdd = false;
    const bindings: WinVirtualDisplayBindings = {
      isDriverReady: () => true,
      addVirtualDisplay: () => {
        if (!allowAdd) return false;
        online = [1001, 2002];
        return true;
      },
      removeVirtualDisplay: () => {
        online = [1001];
        return true;
      },
      getWatchdogTimeoutSec: () => 0,
      pingDriver: () => true,
      onlineDisplayIds: () => [...online],
      applyDisplayMode: () => true,
      closeDevice,
    };
    const native = createWinVirtualDisplayNative(bindings, {
      sleep: async () => {},
      randomGuid: () => Buffer.alloc(16, 0xab),
    });
    const spec = computeVirtualDisplaySpec({ viewportWidth: 1280, viewportHeight: 800, dpr: 2 });

    expect(await native.create(spec)).toBeNull();
    expect(closeDevice).toHaveBeenCalledTimes(1);

    allowAdd = true;
    const created = await native.create(spec);
    expect(created).not.toBeNull();
    // While a virtual display is active the device handle must stay open.
    expect(native.isSupported()).toBe(true);
    expect(closeDevice).toHaveBeenCalledTimes(1);

    await native.destroy(created!.handle);
    expect(closeDevice).toHaveBeenCalledTimes(2);
  });
});
