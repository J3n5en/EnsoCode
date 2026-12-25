import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { RemoteScreenWindowFailure, SourceRect } from '@shared/computer/remoteScreen';
import type { ComputerWindowInfo } from '@shared/computer/types';
import type { WindowPlacementResult } from './windowPlacement';

export interface VirtualDisplayLedgerEntry {
  windowId: string;
  app: string;
  title: string;
  originalRect: SourceRect;
  movedAt: number;
}

export interface VirtualDisplayLedgerFile {
  version: 1;
  entries: VirtualDisplayLedgerEntry[];
}

export type MoveWindowToDisplayResult =
  | { ok: true }
  | { ok: false; error: string; reason?: RemoteScreenWindowFailure };

export interface EvacuateDisplayResult {
  restoredIds: string[];
  evacuatedUntrackedIds: string[];
  skippedClosedIds: string[];
  failedIds: string[];
}

export interface RecoverLedgerResult {
  recovered: boolean;
  restoredIds: string[];
  skippedClosedIds: string[];
  failedIds: string[];
}

export interface VirtualDisplayEvacuatorDeps {
  listWindows: () => Promise<readonly ComputerWindowInfo[]>;
  setWindowBounds: (windowId: string, rect: SourceRect) => Promise<WindowPlacementResult>;
  getPrimaryDisplayBounds: () => Promise<SourceRect>;
  listDisplayBounds: () => Promise<readonly SourceRect[]>;
  readLedger: () => Promise<VirtualDisplayLedgerEntry[] | null>;
  writeLedger: (entries: readonly VirtualDisplayLedgerEntry[]) => Promise<void>;
  deleteLedger: () => Promise<void>;
  now?: () => number;
}

export interface VirtualDisplayEvacuator {
  recordAndMoveWindow(windowId: string, targetRect: SourceRect): Promise<MoveWindowToDisplayResult>;
  /** Pass null when the virtual display bounds are unknown: only ledger windows are restored. */
  evacuateDisplay(virtualDisplayBounds: SourceRect | null): Promise<EvacuateDisplayResult>;
  recoverStaleLedger(): Promise<RecoverLedgerResult>;
}

export interface VirtualDisplayLedgerStore {
  readLedger: () => Promise<VirtualDisplayLedgerEntry[] | null>;
  writeLedger: (entries: readonly VirtualDisplayLedgerEntry[]) => Promise<void>;
  deleteLedger: () => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidRect(value: unknown): value is SourceRect {
  if (!isRecord(value)) return false;
  return (
    typeof value.x === 'number' &&
    Number.isFinite(value.x) &&
    typeof value.y === 'number' &&
    Number.isFinite(value.y) &&
    typeof value.width === 'number' &&
    Number.isFinite(value.width) &&
    value.width > 0 &&
    typeof value.height === 'number' &&
    Number.isFinite(value.height) &&
    value.height > 0
  );
}

function isLedgerEntry(value: unknown): value is VirtualDisplayLedgerEntry {
  if (!isRecord(value)) return false;
  return (
    typeof value.windowId === 'string' &&
    value.windowId.length > 0 &&
    typeof value.app === 'string' &&
    typeof value.title === 'string' &&
    typeof value.movedAt === 'number' &&
    Number.isFinite(value.movedAt) &&
    isValidRect(value.originalRect)
  );
}

export function parseVirtualDisplayLedgerJson(raw: string): VirtualDisplayLedgerEntry[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
    return null;
  }
  const entries: VirtualDisplayLedgerEntry[] = [];
  for (const item of parsed.entries) {
    if (!isLedgerEntry(item)) return null;
    entries.push({
      windowId: item.windowId,
      app: item.app,
      title: item.title,
      originalRect: {
        x: item.originalRect.x,
        y: item.originalRect.y,
        width: item.originalRect.width,
        height: item.originalRect.height,
      },
      movedAt: item.movedAt,
    });
  }
  return entries;
}

export function createFileVirtualDisplayLedger(
  location: string | (() => string)
): VirtualDisplayLedgerStore {
  // userData moves during startup, after this module is loaded, so callers may pass a getter.
  const resolvePath = typeof location === 'string' ? () => location : location;
  return {
    async readLedger(): Promise<VirtualDisplayLedgerEntry[] | null> {
      try {
        const raw = await readFile(resolvePath(), 'utf8');
        return parseVirtualDisplayLedgerJson(raw);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        return null;
      }
    },

    async writeLedger(entries: readonly VirtualDisplayLedgerEntry[]): Promise<void> {
      const filePath = resolvePath();
      const dir = path.dirname(filePath);
      await mkdir(dir, { recursive: true });
      const payload: VirtualDisplayLedgerFile = { version: 1, entries: [...entries] };
      const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        await writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
        await rename(tmpPath, filePath);
      } catch (err) {
        await rm(tmpPath, { force: true }).catch(() => {});
        throw err;
      }
    },

    async deleteLedger(): Promise<void> {
      await rm(resolvePath(), { force: true });
    },
  };
}

export function isWindowCenterInsideRect(
  win: Pick<SourceRect, 'x' | 'y' | 'width' | 'height'>,
  bounds: SourceRect
): boolean {
  if (bounds.width <= 0 || bounds.height <= 0) return false;
  const cx = win.x + win.width / 2;
  const cy = win.y + win.height / 2;
  return (
    cx >= bounds.x &&
    cx < bounds.x + bounds.width &&
    cy >= bounds.y &&
    cy < bounds.y + bounds.height
  );
}

export function clampRectToDisplay(rect: SourceRect, display: SourceRect): SourceRect {
  const maxWidth = Math.max(1, Math.round(display.width));
  const maxHeight = Math.max(1, Math.round(display.height));
  const width = Math.min(Math.max(1, Math.round(rect.width)), maxWidth);
  const height = Math.min(Math.max(1, Math.round(rect.height)), maxHeight);

  const minX = Math.round(display.x);
  const maxX = Math.round(display.x + display.width - width);
  const minY = Math.round(display.y);
  const maxY = Math.round(display.y + display.height - height);

  const x = Math.min(maxX, Math.max(minX, Math.round(rect.x)));
  const y = Math.min(maxY, Math.max(minY, Math.round(rect.y)));
  return { x, y, width, height };
}

export function fitRectCenteredInDisplay(
  rect: Pick<SourceRect, 'width' | 'height'>,
  display: SourceRect
): SourceRect {
  const maxWidth = Math.max(1, Math.round(display.width));
  const maxHeight = Math.max(1, Math.round(display.height));
  const width = Math.min(Math.max(1, Math.round(rect.width)), maxWidth);
  const height = Math.min(Math.max(1, Math.round(rect.height)), maxHeight);
  const x = Math.round(display.x + (display.width - width) / 2);
  const y = Math.round(display.y + (display.height - height) / 2);
  return { x, y, width, height };
}

async function applyWindowBounds(
  setWindowBounds: VirtualDisplayEvacuatorDeps['setWindowBounds'],
  windowId: string,
  rect: SourceRect
): Promise<MoveWindowToDisplayResult> {
  try {
    const result = await setWindowBounds(windowId, rect);
    if (result.ok) return { ok: true };
    return {
      ok: false,
      error: `Could not move the window: ${result.reason}`,
      reason: result.reason,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function createVirtualDisplayEvacuator(
  deps: VirtualDisplayEvacuatorDeps
): VirtualDisplayEvacuator {
  const now = deps.now ?? Date.now;

  const restoreEntries = async (
    entries: readonly VirtualDisplayLedgerEntry[],
    windows: readonly ComputerWindowInfo[],
    displays: readonly SourceRect[],
    primaryBounds: SourceRect
  ) => {
    const openById = new Map(windows.map((win) => [win.id, win]));
    const restoredIds: string[] = [];
    const skippedClosedIds: string[] = [];
    const failed: VirtualDisplayLedgerEntry[] = [];
    for (const entry of entries) {
      // Window numbers are reused after a reboot, so the owning app must match too.
      if (openById.get(entry.windowId)?.app !== entry.app) {
        skippedClosedIds.push(entry.windowId);
        continue;
      }
      const home =
        displays.find((display) => isWindowCenterInsideRect(entry.originalRect, display)) ??
        primaryBounds;
      const res = await applyWindowBounds(
        deps.setWindowBounds,
        entry.windowId,
        clampRectToDisplay(entry.originalRect, home)
      );
      if (res.ok) restoredIds.push(entry.windowId);
      else failed.push(entry);
    }
    // Windows that could not be moved stay on record for the next teardown or startup.
    if (failed.length > 0) await deps.writeLedger(failed);
    else await deps.deleteLedger();
    return { restoredIds, skippedClosedIds, failedIds: failed.map((entry) => entry.windowId) };
  };

  return {
    async recordAndMoveWindow(
      windowId: string,
      targetRect: SourceRect
    ): Promise<MoveWindowToDisplayResult> {
      const windows = await deps.listWindows();
      const target = windows.find((win) => win.id === windowId);
      if (!target) {
        return { ok: false, error: 'The window is no longer open', reason: 'closed' };
      }

      const existing = (await deps.readLedger()) ?? [];
      const alreadyTracked = existing.some((entry) => entry.windowId === windowId);
      if (!alreadyTracked) {
        const entry: VirtualDisplayLedgerEntry = {
          windowId: target.id,
          app: target.app,
          title: target.title,
          originalRect: {
            x: target.x,
            y: target.y,
            width: target.width,
            height: target.height,
          },
          movedAt: now(),
        };
        // Persist original bounds BEFORE moving so crashes never strand a window.
        await deps.writeLedger([...existing, entry]);
      }

      return applyWindowBounds(deps.setWindowBounds, windowId, targetRect);
    },

    async evacuateDisplay(virtualDisplayBounds: SourceRect | null): Promise<EvacuateDisplayResult> {
      const [entries, windows, primaryBounds, allDisplays] = await Promise.all([
        deps.readLedger(),
        deps.listWindows(),
        deps.getPrimaryDisplayBounds(),
        deps.listDisplayBounds(),
      ]);
      const displays = allDisplays.filter(
        (display) => display.x !== virtualDisplayBounds?.x || display.y !== virtualDisplayBounds?.y
      );
      const tracked = entries ?? [];
      const restored = await restoreEntries(tracked, windows, displays, primaryBounds);

      const trackedIds = new Set(tracked.map((entry) => entry.windowId));
      const evacuatedUntrackedIds: string[] = [];
      const failedIds = [...restored.failedIds];
      for (const win of windows) {
        if (trackedIds.has(win.id)) continue;
        if (!virtualDisplayBounds || !isWindowCenterInsideRect(win, virtualDisplayBounds)) continue;
        const targetRect = fitRectCenteredInDisplay(win, primaryBounds);
        const res = await applyWindowBounds(deps.setWindowBounds, win.id, targetRect);
        if (res.ok) evacuatedUntrackedIds.push(win.id);
        else failedIds.push(win.id);
      }

      return { ...restored, evacuatedUntrackedIds, failedIds };
    },

    async recoverStaleLedger(): Promise<RecoverLedgerResult> {
      const entries = await deps.readLedger();
      if (entries === null) {
        return { recovered: false, restoredIds: [], skippedClosedIds: [], failedIds: [] };
      }
      if (entries.length === 0) {
        await deps.deleteLedger();
        return { recovered: false, restoredIds: [], skippedClosedIds: [], failedIds: [] };
      }

      const [windows, primaryBounds, displays] = await Promise.all([
        deps.listWindows(),
        deps.getPrimaryDisplayBounds(),
        deps.listDisplayBounds(),
      ]);
      return {
        recovered: true,
        ...(await restoreEntries(entries, windows, displays, primaryBounds)),
      };
    },
  };
}
