import type { SourceRect } from '@shared/computer/remoteScreen';
import {
  computeVirtualDisplaySpec,
  type VirtualDisplayPlanInput,
  type VirtualDisplaySpec,
} from '@shared/computer/virtualDisplayPlan';
import type {
  MoveWindowToDisplayResult,
  RecoverLedgerResult,
  VirtualDisplayEvacuator,
} from './virtualDisplayEvacuation';
import type { VirtualDisplayNative } from './virtualDisplayNative';

export interface VirtualDisplayState {
  active: boolean;
  supported: boolean;
  displayId: number | null;
  sourceId: string | null;
  spec: VirtualDisplaySpec | null;
}

export type EnsureVirtualDisplayResult =
  | {
      ok: true;
      displayId: number;
      sourceId: `display:${number}`;
      width: number;
      height: number;
    }
  | { ok: false; error: string };

export interface VirtualDisplayManagerDeps {
  loadNative: () => Promise<VirtualDisplayNative | null>;
  evacuator: VirtualDisplayEvacuator;
  getDisplayBounds?: (displayId: number) => Promise<SourceRect | null>;
  assertWindowMovable?: (
    windowId: string
  ) => Promise<string | null | undefined> | string | null | undefined;
  teardownSettleMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface VirtualDisplayManager {
  isAvailable(): Promise<boolean>;
  getState(): VirtualDisplayState;
  ensureDisplay(input: VirtualDisplayPlanInput): Promise<EnsureVirtualDisplayResult>;
  moveWindowToVirtual(
    windowId: string,
    virtualBounds: SourceRect
  ): Promise<MoveWindowToDisplayResult>;
  teardown(): Promise<void>;
  recoverOnStartup(): Promise<RecoverLedgerResult>;
}

interface ActiveVirtualDisplay {
  displayId: number;
  sourceId: `display:${number}`;
  handle: unknown;
  spec: VirtualDisplaySpec;
  native: VirtualDisplayNative;
}

const DEFAULT_TEARDOWN_SETTLE_MS = 150;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function createVirtualDisplayManager(
  deps: VirtualDisplayManagerDeps
): VirtualDisplayManager {
  const teardownSettleMs = deps.teardownSettleMs ?? DEFAULT_TEARDOWN_SETTLE_MS;
  const sleep = deps.sleep ?? defaultSleep;

  let supported = false;
  let active: ActiveVirtualDisplay | null = null;
  let lifecycleTail: Promise<void> = Promise.resolve();

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lifecycleTail.then(fn, fn);
    lifecycleTail = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  const resolveNative = async (): Promise<VirtualDisplayNative | null> => {
    const native = await deps.loadNative();
    supported = Boolean(native?.isSupported());
    return supported ? native : null;
  };

  const resolveVirtualBounds = async (current: ActiveVirtualDisplay): Promise<SourceRect> => {
    if (deps.getDisplayBounds) {
      try {
        const bounds = await deps.getDisplayBounds(current.displayId);
        if (bounds && bounds.width > 0 && bounds.height > 0) return bounds;
      } catch {
        // Fall back to logical display bounds if live lookup fails during teardown.
      }
    }
    return {
      x: 0,
      y: 0,
      width: current.spec.logicalWidth,
      height: current.spec.logicalHeight,
    };
  };

  const teardownActive = async (): Promise<void> => {
    const current = active;
    if (!current) return;

    try {
      const bounds = await resolveVirtualBounds(current);
      try {
        await deps.evacuator.evacuateDisplay(bounds);
      } catch {
        // Best-effort evacuation: still destroy the display handle so teardown never leaks.
      }
      if (teardownSettleMs > 0) {
        await sleep(teardownSettleMs);
      }
      await current.native.destroy(current.handle);
    } finally {
      active = null;
    }
  };

  return {
    async isAvailable(): Promise<boolean> {
      return (await resolveNative()) !== null;
    },

    getState(): VirtualDisplayState {
      return {
        active: active !== null,
        supported,
        displayId: active?.displayId ?? null,
        sourceId: active?.sourceId ?? null,
        spec: active ? { ...active.spec, modes: [...active.spec.modes] } : null,
      };
    },

    ensureDisplay(input: VirtualDisplayPlanInput): Promise<EnsureVirtualDisplayResult> {
      return serialize(async () => {
        const native = await resolveNative();
        if (!native) {
          return { ok: false, error: 'Virtual display is not supported on this host' };
        }

        const nextSpec = computeVirtualDisplaySpec(input);

        if (active) {
          const stillOnline = active.native.isOnline(active.displayId);
          if (stillOnline) {
            const fitsExistingBounds =
              nextSpec.maxPixelsWide <= active.spec.maxPixelsWide &&
              nextSpec.maxPixelsHigh <= active.spec.maxPixelsHigh;

            if (
              fitsExistingBounds &&
              active.native.applyModes(active.handle, nextSpec.modes, nextSpec.hiDPI)
            ) {
              active = {
                ...active,
                spec: {
                  ...nextSpec,
                  maxPixelsWide: active.spec.maxPixelsWide,
                  maxPixelsHigh: active.spec.maxPixelsHigh,
                },
              };
              return {
                ok: true,
                displayId: active.displayId,
                sourceId: active.sourceId,
                width: active.spec.logicalWidth,
                height: active.spec.logicalHeight,
              };
            }
          }

          await teardownActive();
        }

        const created = await native.create(nextSpec);
        if (!created) {
          return { ok: false, error: 'Failed to create macOS virtual display' };
        }

        const sourceId: `display:${number}` = `display:${created.displayId}`;
        active = {
          displayId: created.displayId,
          sourceId,
          handle: created.handle,
          spec: nextSpec,
          native,
        };

        return {
          ok: true,
          displayId: created.displayId,
          sourceId,
          width: nextSpec.logicalWidth,
          height: nextSpec.logicalHeight,
        };
      });
    },

    async moveWindowToVirtual(
      windowId: string,
      virtualBounds: SourceRect
    ): Promise<MoveWindowToDisplayResult> {
      if (!active) {
        return { ok: false, error: 'No active virtual display' };
      }

      if (deps.assertWindowMovable) {
        try {
          const rejection = await deps.assertWindowMovable(windowId);
          if (rejection) {
            return { ok: false, error: rejection };
          }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      return deps.evacuator.recordAndMoveWindow(windowId, virtualBounds);
    },

    teardown(): Promise<void> {
      return serialize(() => teardownActive());
    },

    recoverOnStartup(): Promise<RecoverLedgerResult> {
      return deps.evacuator.recoverStaleLedger();
    },
  };
}
