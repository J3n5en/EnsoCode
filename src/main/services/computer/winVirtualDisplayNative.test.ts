import { computeVirtualDisplaySpec } from '@shared/computer/virtualDisplayPlan';
import { describe, expect, it, vi } from 'vitest';
import {
  createWinVirtualDisplayNative,
  encodeAddVirtualDisplayParams,
  isSudoVdaDriverInstalled,
  isSudoVdaProtocolCompatible,
  resolveWinVirtualDisplaySize,
  SUDOVDA_IOCTL_GET_PROTOCOL_VERSION,
  type WinVirtualDisplayBindings,
} from './winVirtualDisplayNative';

function createFakeKoffi(
  options: { ready?: boolean; probeThrows?: boolean } = {}
): typeof import('koffi') {
  const ready = options.ready ?? true;
  const funcName = (signature: string) => signature.match(/__stdcall\s+(\w+)\(/)?.[1] ?? '';
  const setupapi = {
    func(signature: string) {
      const name = funcName(signature);
      if (name === 'SetupDiGetClassDevsW') return () => 7n;
      if (name === 'SetupDiEnumDeviceInterfaces') {
        return (_devInfo: unknown, _iface: unknown, _guid: unknown, index: number) => index === 0;
      }
      if (name === 'SetupDiGetDeviceInterfaceDetailW') {
        return (
          _devInfo: unknown,
          _iface: unknown,
          detail: Buffer | null,
          _size: number,
          reqSize: number[]
        ) => {
          if (detail === null) {
            reqSize[0] = 64;
            return true;
          }
          detail.writeUInt32LE(8, 0);
          detail.write('\\\\?\\hid#sudovda', 4, 'utf16le');
          return true;
        };
      }
      if (name === 'SetupDiDestroyDeviceInfoList') return () => true;
      return () => false;
    },
  };
  const kernel32 = {
    func(signature: string) {
      const name = funcName(signature);
      if (name === 'CreateFileW') {
        return () => {
          if (options.probeThrows) throw new Error('probe failed');
          return ready ? 42n : -1n;
        };
      }
      if (name === 'DeviceIoControl') {
        return (
          _handle: bigint,
          ioctl: number,
          _inBuf: unknown,
          _inSize: number,
          outBuf: Buffer | null
        ) => {
          if (ioctl === SUDOVDA_IOCTL_GET_PROTOCOL_VERSION && outBuf) {
            outBuf[0] = 0;
            outBuf[1] = 2;
          }
          return true;
        };
      }
      if (name === 'CloseHandle') return () => true;
      return () => false;
    },
  };
  return {
    load: (path: string) => (path === 'setupapi.dll' ? setupapi : kernel32),
  } as unknown as typeof import('koffi');
}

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

  it('reports isDriverReady through the SudoVDA device probe', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(
        isSudoVdaDriverInstalled({
          platform: 'win32',
          loadKoffi: () => createFakeKoffi({ ready: true }),
        })
      ).toBe(true);
      expect(
        isSudoVdaDriverInstalled({
          platform: 'win32',
          loadKoffi: () => createFakeKoffi({ ready: false }),
        })
      ).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('reports probe unavailable with a clear warning when koffi fails to load', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = new Error('koffi unavailable');
    try {
      expect(
        isSudoVdaDriverInstalled({
          platform: 'win32',
          loadKoffi: () => {
            throw error;
          },
        })
      ).toBeNull();
      expect(warn).toHaveBeenCalledWith(
        '[remote-screen] failed to initialize SudoVDA native bindings',
        error
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('reports probe unavailable when the SudoVDA device probe throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(
        isSudoVdaDriverInstalled({
          platform: 'win32',
          loadKoffi: () => createFakeKoffi({ probeThrows: true }),
        })
      ).toBeNull();
      expect(warn).toHaveBeenCalledWith(
        '[remote-screen] SudoVDA driver installation check failed',
        expect.any(Error)
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('creates SudoVDA at active 1x logical mode instead of 2x macOS Retina maxPixelsWide/High', async () => {
    let online = [1001];
    const addedDims: Array<{ width: number; height: number }> = [];
    const bindings: WinVirtualDisplayBindings = {
      isDriverReady: () => true,
      addVirtualDisplay: (input) => {
        addedDims.push({ width: input.width, height: input.height });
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
    };
    const native = createWinVirtualDisplayNative(bindings, {
      sleep: async () => {},
      randomGuid: () => Buffer.alloc(16, 0xcd),
    });

    // Portrait phone spec has maxPixelsHigh = 3836 (for macOS 2x Retina); SudoVDA must receive 1x logical mode.
    const phoneSpec = computeVirtualDisplaySpec({
      viewportWidth: 393,
      viewportHeight: 852,
      dpr: 3,
      density: 'balanced',
    });
    expect(phoneSpec.maxPixelsHigh).toBeGreaterThan(3000);
    const createdPhone = await native.create(phoneSpec);
    expect(createdPhone).not.toBeNull();
    expect(addedDims[0]).toEqual({
      width: phoneSpec.logicalWidth,
      height: phoneSpec.logicalHeight,
    });
    expect(addedDims[0].height).toBeLessThanOrEqual(2160);
    await native.destroy(createdPhone!.handle);

    // Desktop spec has maxPixelsWide = 3840 (for macOS 2x Retina); SudoVDA must receive 1x logical mode.
    const desktopSpec = computeVirtualDisplaySpec({
      viewportWidth: 1440,
      viewportHeight: 900,
      dpr: 2,
      density: 'balanced',
    });
    expect(desktopSpec.maxPixelsWide).toBe(3840);
    expect(resolveWinVirtualDisplaySize(desktopSpec)).toEqual({
      width: desktopSpec.logicalWidth,
      height: desktopSpec.logicalHeight,
    });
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
