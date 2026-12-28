import type {
  VirtualDisplayModeSpec,
  VirtualDisplaySpec,
} from '@shared/computer/virtualDisplayPlan';

export interface VirtualDisplayHandle {
  displayId: number;
  serial: number;
  handle: unknown;
}

export interface VirtualDisplayNative {
  isSupported(): boolean;
  create(spec: VirtualDisplaySpec): Promise<VirtualDisplayHandle | null>;
  applyModes(handle: unknown, modes: readonly VirtualDisplayModeSpec[], hiDPI: boolean): boolean;
  destroy(handle: unknown): Promise<void>;
  isOnline(displayId: number): boolean;
  onlineDisplayIds(): number[];
}

export interface VirtualDisplayBindings {
  hasClasses(): boolean;
  createRawDisplay(
    spec: VirtualDisplaySpec,
    serial: number
  ): { handle: unknown; displayId: number } | null;
  applyRawModes(handle: unknown, modes: readonly VirtualDisplayModeSpec[], hiDPI: boolean): boolean;
  releaseRawDisplay(handle: unknown): void;
  onlineDisplayIds(): number[];
}

export interface VirtualDisplayNativeOptions {
  onlineTimeoutMs?: number;
  offlineTimeoutMs?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const DEFAULT_ONLINE_TIMEOUT_MS = 3000;
const DEFAULT_OFFLINE_TIMEOUT_MS = 2000;
const DEFAULT_POLL_INTERVAL_MS = 50;

const SRGB_RED_PRIMARY = { x: 0.64, y: 0.33 };
const SRGB_GREEN_PRIMARY = { x: 0.3, y: 0.6 };
const SRGB_BLUE_PRIMARY = { x: 0.15, y: 0.06 };
const SRGB_WHITE_POINT = { x: 0.3127, y: 0.329 };

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function createVirtualDisplayNative(
  bindings: VirtualDisplayBindings,
  options?: VirtualDisplayNativeOptions
): VirtualDisplayNative {
  const onlineTimeoutMs = options?.onlineTimeoutMs ?? DEFAULT_ONLINE_TIMEOUT_MS;
  const offlineTimeoutMs = options?.offlineTimeoutMs ?? DEFAULT_OFFLINE_TIMEOUT_MS;
  const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const sleep = options?.sleep ?? defaultSleep;
  const now = options?.now ?? Date.now;

  // Tracks live ObjC handles -> displayId so destroy() is idempotent and never double-releases.
  const activeHandles = new Map<unknown, number>();

  const onlineDisplayIds = (): number[] => bindings.onlineDisplayIds();
  const isOnline = (displayId: number): boolean =>
    displayId > 0 && onlineDisplayIds().includes(displayId);

  const waitForOnlineState = async (
    displayId: number,
    expectedOnline: boolean,
    timeoutMs: number
  ): Promise<boolean> => {
    const deadline = now() + Math.max(0, timeoutMs);
    while (true) {
      if (isOnline(displayId) === expectedOnline) return true;
      const remaining = deadline - now();
      if (remaining <= 0) return false;
      await sleep(Math.min(pollIntervalMs, remaining));
    }
  };

  return {
    isSupported: () => bindings.hasClasses(),
    onlineDisplayIds,
    isOnline,

    async create(spec: VirtualDisplaySpec): Promise<VirtualDisplayHandle | null> {
      if (!bindings.hasClasses() || spec.modes.length === 0) return null;

      for (const serial of spec.serialCandidates) {
        const created = bindings.createRawDisplay(spec, serial);
        if (!created?.handle || created.displayId <= 0) {
          if (created?.handle) bindings.releaseRawDisplay(created.handle);
          continue;
        }

        const applied = bindings.applyRawModes(created.handle, spec.modes, spec.hiDPI);
        if (!applied) {
          bindings.releaseRawDisplay(created.handle);
          continue;
        }

        const online = await waitForOnlineState(created.displayId, true, onlineTimeoutMs);
        if (online) {
          activeHandles.set(created.handle, created.displayId);
          return { displayId: created.displayId, serial, handle: created.handle };
        }

        bindings.releaseRawDisplay(created.handle);
      }

      return null;
    },

    applyModes(handle: unknown, modes: readonly VirtualDisplayModeSpec[], hiDPI: boolean): boolean {
      if (!handle || modes.length === 0) return false;
      return bindings.applyRawModes(handle, modes, hiDPI);
    },

    async destroy(handle: unknown): Promise<void> {
      if (!handle) return;
      const displayId = activeHandles.get(handle);
      if (displayId === undefined) return;
      activeHandles.delete(handle);

      bindings.releaseRawDisplay(handle);
      if (displayId > 0) {
        await waitForOnlineState(displayId, false, offlineTimeoutMs);
      }
    },
  };
}

interface KoffiApi {
  load(path: string): {
    func: (name: string, ret: string, args: unknown[]) => (...args: unknown[]) => unknown;
  };
  struct(fields: Record<string, string>): unknown;
}

let cached: Promise<VirtualDisplayNative | null> | undefined;

export function loadMacosVirtualDisplayNative(options?: {
  platform?: NodeJS.Platform;
  nativeOptions?: VirtualDisplayNativeOptions;
}): Promise<VirtualDisplayNative | null> {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'darwin') return Promise.resolve(null);
  if (options?.nativeOptions) {
    return loadKoffiNative(options.nativeOptions).catch(() => null);
  }
  cached ??= loadKoffiNative().catch(() => null);
  return cached;
}

async function loadKoffiNative(
  nativeOptions?: VirtualDisplayNativeOptions
): Promise<VirtualDisplayNative | null> {
  const koffi = (await import('koffi')).default as unknown as KoffiApi;
  const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
  koffi.load('/System/Library/Frameworks/Foundation.framework/Foundation');
  const objc = koffi.load('/usr/lib/libobjc.A.dylib');
  const libSystem = koffi.load('/usr/lib/libSystem.B.dylib');

  const objcGetClass = objc.func('objc_getClass', 'void *', ['str']);
  const selRegisterName = objc.func('sel_registerName', 'void *', ['str']);
  const classRespondsToSelector = objc.func('class_respondsToSelector', 'bool', [
    'void *',
    'void *',
  ]);
  const dispatchGetGlobalQueue = libSystem.func('dispatch_get_global_queue', 'void *', [
    'long',
    'ulong',
  ]);
  const cgGetOnlineDisplayList = cg.func('CGGetOnlineDisplayList', 'int32', [
    'uint32',
    'void *',
    'void *',
  ]);

  const clsDescriptor = objcGetClass('CGVirtualDisplayDescriptor');
  const clsMode = objcGetClass('CGVirtualDisplayMode');
  const clsSettings = objcGetClass('CGVirtualDisplaySettings');
  const clsDisplay = objcGetClass('CGVirtualDisplay');
  const clsNSString = objcGetClass('NSString');
  const clsNSMutableArray = objcGetClass('NSMutableArray');

  if (
    !clsDescriptor ||
    !clsMode ||
    !clsSettings ||
    !clsDisplay ||
    !clsNSString ||
    !clsNSMutableArray
  ) {
    return null;
  }

  // Anonymous structs avoid koffi global type-name collisions with macosNative.ts.
  const CGSize = koffi.struct({ width: 'double', height: 'double' });
  const CGPoint = koffi.struct({ x: 'double', y: 'double' });

  // Separate objc_msgSend aliases ensure exact arm64/x64 ABI marshaling per selector signature.
  const msgId = objc.func('objc_msgSend', 'void *', ['void *', 'void *']);
  const msgIdObj = objc.func('objc_msgSend', 'void *', ['void *', 'void *', 'void *']);
  const msgIdStr = objc.func('objc_msgSend', 'void *', ['void *', 'void *', 'str']);
  const msgIdMode = objc.func('objc_msgSend', 'void *', [
    'void *',
    'void *',
    'uint32',
    'uint32',
    'double',
  ]);
  const msgVoid = objc.func('objc_msgSend', 'void', ['void *', 'void *']);
  const msgVoidObj = objc.func('objc_msgSend', 'void', ['void *', 'void *', 'void *']);
  const msgVoidU32 = objc.func('objc_msgSend', 'void', ['void *', 'void *', 'uint32']);
  const msgVoidSize = objc.func('objc_msgSend', 'void', ['void *', 'void *', CGSize]);
  const msgVoidPoint = objc.func('objc_msgSend', 'void', ['void *', 'void *', CGPoint]);
  const msgBoolObj = objc.func('objc_msgSend', 'bool', ['void *', 'void *', 'void *']);
  const msgU32 = objc.func('objc_msgSend', 'uint32', ['void *', 'void *']);

  const selAlloc = selRegisterName('alloc');
  const selInit = selRegisterName('init');
  const selRelease = selRegisterName('release');
  const selInitWithUTF8String = selRegisterName('initWithUTF8String:');
  const selAddObject = selRegisterName('addObject:');
  const selSetVendorID = selRegisterName('setVendorID:');
  const selSetProductID = selRegisterName('setProductID:');
  const selSetSerialNum = selRegisterName('setSerialNum:');
  const selSetSerialNumber = selRegisterName('setSerialNumber:');
  const selSetName = selRegisterName('setName:');
  const selSetMaxPixelsWide = selRegisterName('setMaxPixelsWide:');
  const selSetMaxPixelsHigh = selRegisterName('setMaxPixelsHigh:');
  const selSetSizeInMillimeters = selRegisterName('setSizeInMillimeters:');
  const selSetRedPrimary = selRegisterName('setRedPrimary:');
  const selSetGreenPrimary = selRegisterName('setGreenPrimary:');
  const selSetBluePrimary = selRegisterName('setBluePrimary:');
  const selSetWhitePoint = selRegisterName('setWhitePoint:');
  const selSetQueue = selRegisterName('setQueue:');
  const selInitWithDescriptor = selRegisterName('initWithDescriptor:');
  const selDisplayID = selRegisterName('displayID');
  const selInitWithMode = selRegisterName('initWithWidth:height:refreshRate:');
  const selSetHiDPI = selRegisterName('setHiDPI:');
  const selSetModes = selRegisterName('setModes:');
  const selApplySettings = selRegisterName('applySettings:');

  const hasSetSerialNumber = Boolean(classRespondsToSelector(clsDescriptor, selSetSerialNumber));
  const release = (obj: unknown): void => {
    if (obj) msgVoid(obj, selRelease);
  };

  const bindings: VirtualDisplayBindings = {
    hasClasses: () => true,

    createRawDisplay(spec: VirtualDisplaySpec, serial: number) {
      const descriptor = msgId(msgId(clsDescriptor, selAlloc), selInit);
      if (!descriptor) return null;

      let nsName: unknown = null;
      try {
        nsName = msgIdStr(msgId(clsNSString, selAlloc), selInitWithUTF8String, spec.name);
        msgVoidU32(descriptor, selSetVendorID, spec.vendorID >>> 0);
        msgVoidU32(descriptor, selSetProductID, spec.productID >>> 0);
        msgVoidU32(descriptor, selSetSerialNum, serial >>> 0);
        if (hasSetSerialNumber) {
          msgVoidU32(descriptor, selSetSerialNumber, serial >>> 0);
        }
        if (nsName) {
          msgVoidObj(descriptor, selSetName, nsName);
        }
        msgVoidU32(descriptor, selSetMaxPixelsWide, spec.maxPixelsWide >>> 0);
        msgVoidU32(descriptor, selSetMaxPixelsHigh, spec.maxPixelsHigh >>> 0);
        msgVoidSize(descriptor, selSetSizeInMillimeters, {
          width: spec.sizeInMillimeters.width,
          height: spec.sizeInMillimeters.height,
        });
        msgVoidPoint(descriptor, selSetRedPrimary, SRGB_RED_PRIMARY);
        msgVoidPoint(descriptor, selSetGreenPrimary, SRGB_GREEN_PRIMARY);
        msgVoidPoint(descriptor, selSetBluePrimary, SRGB_BLUE_PRIMARY);
        msgVoidPoint(descriptor, selSetWhitePoint, SRGB_WHITE_POINT);

        const queue = dispatchGetGlobalQueue(0, 0);
        if (queue) {
          msgVoidObj(descriptor, selSetQueue, queue);
        }

        const display = msgIdObj(msgId(clsDisplay, selAlloc), selInitWithDescriptor, descriptor);
        if (!display) return null;

        const displayId = Number(msgU32(display, selDisplayID));
        if (!Number.isFinite(displayId) || displayId <= 0) {
          release(display);
          return null;
        }
        return { handle: display, displayId };
      } finally {
        release(nsName);
        release(descriptor);
      }
    },

    applyRawModes(
      handle: unknown,
      modes: readonly VirtualDisplayModeSpec[],
      hiDPI: boolean
    ): boolean {
      const modeArray = msgId(msgId(clsNSMutableArray, selAlloc), selInit);
      if (!modeArray) return false;
      const settings = msgId(msgId(clsSettings, selAlloc), selInit);
      if (!settings) {
        release(modeArray);
        return false;
      }

      try {
        // macOS CGVirtualDisplay 会从多模式列表中自动挑最大分辨率，忽略目标基线；
        // 仅向 CoreGraphics 下发首选模式 modes[0]（与 Windows 端一致），确保所选清晰度精确生效。
        const primary = modes[0];
        if (!primary) return false;
        const cgMode = msgIdMode(
          msgId(clsMode, selAlloc),
          selInitWithMode,
          primary.width >>> 0,
          primary.height >>> 0,
          primary.refreshRate
        );
        if (!cgMode) return false;
        try {
          msgVoidObj(modeArray, selAddObject, cgMode);
        } finally {
          release(cgMode);
        }
        msgVoidU32(settings, selSetHiDPI, hiDPI ? 1 : 0);
        msgVoidObj(settings, selSetModes, modeArray);
        return Boolean(msgBoolObj(handle, selApplySettings, settings));
      } finally {
        release(settings);
        release(modeArray);
      }
    },

    releaseRawDisplay(handle: unknown): void {
      release(handle);
    },

    onlineDisplayIds(): number[] {
      const countBuf = Buffer.alloc(4);
      if (Number(cgGetOnlineDisplayList(0, null, countBuf)) !== 0) return [];
      const count = countBuf.readUInt32LE(0);
      if (count === 0) return [];

      const idsBuf = Buffer.alloc(count * 4);
      const actualBuf = Buffer.alloc(4);
      if (Number(cgGetOnlineDisplayList(count, idsBuf, actualBuf)) !== 0) return [];
      const actualCount = Math.min(count, actualBuf.readUInt32LE(0));
      const ids: number[] = [];
      for (let i = 0; i < actualCount; i++) {
        ids.push(idsBuf.readUInt32LE(i * 4));
      }
      return ids;
    },
  };

  return createVirtualDisplayNative(bindings, nativeOptions);
}
