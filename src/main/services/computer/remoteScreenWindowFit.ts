import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  REMOTE_SCREEN_LIMITS,
  type RemoteScreenWindowFailure,
  type SourceRect,
} from '@shared/computer/remoteScreen';
import { sameWindowSize } from './windowPlacement';

export const DEFAULT_MIN_WINDOW_WIDTH = 360;
export const DEFAULT_MIN_WINDOW_HEIGHT = 320;

const ZOOMABLE_DEV_APPS: ReadonlySet<string> = new Set([
  'terminal',
  'iterm2',
  'iterm',
  'ghostty',
  'warp',
  'alacritty',
  'wezterm',
  'code',
  'visual studio code',
  'cursor',
  'zed',
]);

/** setWindowBounds 抛出它，失败原因才能一路带到手机上 */
export class WindowBoundsError extends Error {
  constructor(readonly reason: RemoteScreenWindowFailure) {
    super(`Could not move the window: ${reason}`);
  }
}

function failureOf(error: unknown): { error: string; reason?: RemoteScreenWindowFailure } {
  return {
    error: error instanceof Error ? error.message : String(error),
    ...(error instanceof WindowBoundsError ? { reason: error.reason } : {}),
  };
}

export interface ComputeFittedWindowRectInput {
  /** 屏幕上除去菜单栏和程序坞、窗口真正能占的部分 */
  workArea: SourceRect;
  originalRect: SourceRect;
  aspectWidth: number;
  aspectHeight: number;
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number;
  maxHeight?: number;
}

/**
 * Pure calculation for fitting a desktop window inside `workArea` to match a
 * target mobile/portrait aspect ratio while honoring size limits and centering.
 */
export function computeFittedWindowRect(input: ComputeFittedWindowRectInput): SourceRect {
  const area = cloneRect(input.workArea);
  const usableWidth = Math.max(1, Math.min(area.width, input.maxWidth ?? area.width));
  const usableHeight = Math.max(1, Math.min(area.height, input.maxHeight ?? area.height));

  const minWidth = Math.min(
    usableWidth,
    Math.max(1, Math.round(input.minWidth ?? DEFAULT_MIN_WINDOW_WIDTH))
  );
  const minHeight = Math.min(
    usableHeight,
    Math.max(1, Math.round(input.minHeight ?? DEFAULT_MIN_WINDOW_HEIGHT))
  );

  const validAspect =
    Number.isFinite(input.aspectWidth) &&
    Number.isFinite(input.aspectHeight) &&
    input.aspectWidth > 0 &&
    input.aspectHeight > 0;
  const fallbackRatio =
    input.originalRect.width > 0 && input.originalRect.height > 0
      ? input.originalRect.width / input.originalRect.height
      : 1;
  const ratio = validAspect ? input.aspectWidth / input.aspectHeight : fallbackRatio;

  let width: number;
  let height: number;
  if (usableWidth / usableHeight > ratio) {
    height = usableHeight;
    width = Math.round(height * ratio);
  } else {
    width = usableWidth;
    height = Math.round(width / ratio);
  }

  width = Math.min(usableWidth, Math.max(minWidth, width));
  height = Math.min(usableHeight, Math.max(minHeight, height));

  const x = area.x + Math.round((area.width - width) / 2);
  const y = area.y + Math.round((area.height - height) / 2);

  return { x, y, width, height };
}

/**
 * 系统或应用没给到要的尺寸时，把实际尺寸当成上下限再算一次，用另一边去凑比例。
 * 只改一次；算出来还是现在这个大小，说明已经最接近，返回 null 不再动窗口。
 */
function correctFittedRect(
  request: ComputeFittedWindowRectInput,
  asked: SourceRect,
  actual: SourceRect
): SourceRect | null {
  if (sameWindowSize(asked, actual)) return null;
  const next = computeFittedWindowRect({
    ...request,
    ...(actual.width > asked.width ? { minWidth: actual.width } : {}),
    ...(actual.width < asked.width ? { maxWidth: actual.width } : {}),
    ...(actual.height > asked.height ? { minHeight: actual.height } : {}),
    ...(actual.height < asked.height ? { maxHeight: actual.height } : {}),
  });
  return sameWindowSize(next, actual) ? null : { ...next, y: actual.y };
}

export function isZoomableDevApp(appName: string): boolean {
  const normalized = appName
    .trim()
    .replace(/\.app$/iu, '')
    .toLowerCase();
  return ZOOMABLE_DEV_APPS.has(normalized);
}

export interface WindowFitTargetIdentity {
  windowId: string;
  app: string;
  title: string;
  pid?: number;
  /** 窗口此刻的位置，用来在同一 app 的多个窗口里认准它 */
  rect?: SourceRect;
}

export interface WindowFitTarget extends WindowFitTargetIdentity {
  rect: SourceRect;
}

export interface WindowFitOptions {
  aspectWidth: number;
  aspectHeight: number;
  zoomSteps?: number;
  minWidth?: number;
  minHeight?: number;
}

export interface WindowFitLedgerEntry extends WindowFitTargetIdentity {
  originalRect: SourceRect;
  fittedRect: SourceRect;
  zoomSteps: number;
  updatedAt: number;
}

export interface WindowFitLedger {
  version: 1;
  entries: Record<string, WindowFitLedgerEntry>;
}

export type WindowFitApplyResult =
  | {
      ok: true;
      windowId: string;
      rect: SourceRect;
      zoomSteps: number;
      restoredPrevious: boolean;
    }
  | {
      ok: false;
      error: string;
      reason?: RemoteScreenWindowFailure;
    };

export interface WindowFitRestoreSummary {
  restored: string[];
  failed: Array<{ windowId: string; error: string; reason?: RemoteScreenWindowFailure }>;
}

export interface WindowFitManagerDeps {
  platform?: NodeJS.Platform;
  getWindowBounds: (target: WindowFitTargetIdentity) => Promise<SourceRect | null>;
  /** 返回窗口实际落定的位置和大小，系统或应用可能没有照给的来 */
  setWindowBounds: (target: WindowFitTargetIdentity, rect: SourceRect) => Promise<SourceRect>;
  sendZoomChord: (target: WindowFitTargetIdentity, keys: string[]) => Promise<void>;
  readLedger: () => Promise<WindowFitLedger | null> | WindowFitLedger | null;
  writeLedger: (ledger: WindowFitLedger) => Promise<void> | void;
  deleteLedger: () => Promise<void> | void;
  now?: () => number;
}

export interface WindowFitManager {
  fitWindow(
    win: WindowFitTarget,
    workArea: SourceRect,
    opts: WindowFitOptions
  ): Promise<WindowFitApplyResult>;
  restoreWindow(windowId: string): Promise<{ restored: boolean; error?: string }>;
  restoreAll(): Promise<WindowFitRestoreSummary>;
  forgetWindow(windowId: string): Promise<void>;
  recoverFromLedger(
    openWindows?: readonly WindowFitTargetIdentity[]
  ): Promise<WindowFitRestoreSummary>;
  hasFittedWindows(): boolean;
  getFittedEntry(windowId: string): WindowFitLedgerEntry | undefined;
}

function clampZoomSteps(steps: number | undefined): number {
  if (steps === undefined || !Number.isFinite(steps)) return 0;
  return Math.round(
    Math.min(REMOTE_SCREEN_LIMITS.maxZoomSteps, Math.max(REMOTE_SCREEN_LIMITS.minZoomSteps, steps))
  );
}

function zoomModifierForPlatform(platform: NodeJS.Platform): 'cmd' | 'ctrl' {
  return platform === 'darwin' ? 'cmd' : 'ctrl';
}

function cloneRect(rect: SourceRect): SourceRect {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSourceRect(raw: unknown): SourceRect | null {
  if (!isRecord(raw)) return null;
  const { x, y, width, height } = raw;
  if (
    typeof x !== 'number' ||
    !Number.isFinite(x) ||
    typeof y !== 'number' ||
    !Number.isFinite(y) ||
    typeof width !== 'number' ||
    !Number.isFinite(width) ||
    width <= 0 ||
    typeof height !== 'number' ||
    !Number.isFinite(height) ||
    height <= 0
  ) {
    return null;
  }
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

function parseLedgerEntry(raw: unknown): WindowFitLedgerEntry | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.windowId !== 'string' || !raw.windowId.trim()) return null;
  if (typeof raw.app !== 'string' || !raw.app.trim()) return null;
  if (typeof raw.title !== 'string') return null;
  const originalRect = parseSourceRect(raw.originalRect);
  const fittedRect = parseSourceRect(raw.fittedRect);
  if (!originalRect || !fittedRect) return null;
  if (typeof raw.zoomSteps !== 'number' || !Number.isFinite(raw.zoomSteps)) return null;
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
  const pid =
    typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : undefined;
  return {
    windowId: raw.windowId,
    app: raw.app,
    title: raw.title,
    ...(pid !== undefined ? { pid } : {}),
    originalRect,
    fittedRect,
    zoomSteps: clampZoomSteps(raw.zoomSteps),
    updatedAt,
  };
}

export function parseWindowFitLedger(raw: unknown): WindowFitLedger | null {
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.entries)) return null;
  const entries: Record<string, WindowFitLedgerEntry> = {};
  for (const [key, value] of Object.entries(raw.entries)) {
    const parsed = parseLedgerEntry(value);
    if (parsed) entries[key] = parsed;
  }
  return { version: 1, entries };
}

export function createFileLedgerStore(
  filePath: string
): Pick<WindowFitManagerDeps, 'readLedger' | 'writeLedger' | 'deleteLedger'> {
  return {
    readLedger(): WindowFitLedger | null {
      try {
        const raw: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
        return parseWindowFitLedger(raw);
      } catch {
        return null;
      }
    },
    writeLedger(ledger: WindowFitLedger): void {
      mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(ledger, null, 2), 'utf8');
      renameSync(tmp, filePath);
    },
    deleteLedger(): void {
      try {
        rmSync(filePath, { force: true });
      } catch {
        // Best-effort cleanup
      }
    },
  };
}

export function createWindowFitManager(deps: WindowFitManagerDeps): WindowFitManager {
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? Date.now;
  const entries = new Map<string, WindowFitLedgerEntry>();

  // 适配与恢复都要好几步，交错执行会把窗口留在适配后的样子，却已经删掉原位置
  let tail: Promise<unknown> = Promise.resolve();
  const serialize = <T>(run: () => Promise<T>): Promise<T> => {
    const result = tail.then(run);
    tail = result.catch(() => undefined);
    return result;
  };

  const persistEntries = async (): Promise<void> => {
    if (entries.size === 0) {
      await deps.deleteLedger();
      return;
    }
    const snapshot: Record<string, WindowFitLedgerEntry> = {};
    for (const [id, entry] of entries) {
      snapshot[id] = {
        ...entry,
        originalRect: cloneRect(entry.originalRect),
        fittedRect: cloneRect(entry.fittedRect),
      };
    }
    await deps.writeLedger({ version: 1, entries: snapshot });
  };

  const restoreEntry = async (entry: WindowFitLedgerEntry): Promise<void> => {
    const mod = zoomModifierForPlatform(platform);
    const errors: unknown[] = [];
    while (entry.zoomSteps > 0) {
      try {
        await deps.sendZoomChord(entry, [mod, '-']);
      } catch (error) {
        errors.push(error);
        break;
      }
      // 每还原一步就记账：中途退出或失败后再恢复，不会多缩小
      entry.zoomSteps -= 1;
      await persistEntries().catch(() => undefined);
    }
    try {
      await deps.setWindowBounds(entry, entry.originalRect);
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 0) return;
    throw (
      errors.find((error) => error instanceof WindowBoundsError) ??
      new Error(errors.map((error) => failureOf(error).error).join('; '))
    );
  };

  const isWindowGone = async (entry: WindowFitLedgerEntry): Promise<boolean> => {
    try {
      return (await deps.getWindowBounds(entry)) === null;
    } catch {
      return false;
    }
  };

  /** 恢复失败但窗口还在的条目留在账本里，下次恢复再试；窗口没了才丢掉 */
  const restoreEntries = async (ids: readonly string[]): Promise<WindowFitRestoreSummary> => {
    const restored: string[] = [];
    const failed: WindowFitRestoreSummary['failed'] = [];
    for (const id of ids) {
      const entry = entries.get(id);
      if (!entry) continue;
      try {
        await restoreEntry(entry);
        entries.delete(id);
        restored.push(id);
      } catch (error) {
        if (await isWindowGone(entry)) entries.delete(id);
        failed.push({ windowId: id, ...failureOf(error) });
      }
    }
    if (restored.length > 0 || failed.length > 0) await persistEntries();
    return { restored, failed };
  };

  const applyFit: WindowFitManager['fitWindow'] = async (win, workArea, opts) => {
    const others = await restoreEntries([...entries.keys()].filter((id) => id !== win.windowId));
    const restoredPrevious = others.restored.length > 0;

    const existing = entries.get(win.windowId);
    const originalRect = existing
      ? cloneRect(existing.originalRect)
      : cloneRect((await deps.getWindowBounds(win).catch(() => null)) ?? win.rect);

    const request: ComputeFittedWindowRectInput = {
      workArea,
      originalRect,
      aspectWidth: opts.aspectWidth,
      aspectHeight: opts.aspectHeight,
      minWidth: opts.minWidth,
      minHeight: opts.minHeight,
    };
    let fittedRect = computeFittedWindowRect(request);

    const desiredZoomSteps = isZoomableDevApp(win.app) ? clampZoomSteps(opts.zoomSteps) : 0;
    const previousZoomSteps = existing?.zoomSteps ?? 0;

    // Crash-safety ("先记录，后改动"): persist original geometry BEFORE mutating the window.
    const entry: WindowFitLedgerEntry = {
      windowId: win.windowId,
      app: win.app,
      title: win.title,
      ...(win.pid !== undefined ? { pid: win.pid } : {}),
      originalRect,
      fittedRect,
      zoomSteps: previousZoomSteps,
      updatedAt: now(),
    };
    entries.set(win.windowId, entry);
    await persistEntries();

    try {
      const asked = fittedRect;
      fittedRect = await deps.setWindowBounds(win, asked);
      const corrected = correctFittedRect(request, asked, fittedRect);
      if (corrected) fittedRect = await deps.setWindowBounds(win, corrected);
    } catch (error) {
      if (!existing) {
        // 位置和大小分两步设置，可能只成功了一半
        await deps.setWindowBounds(win, originalRect).catch(() => undefined);
        entries.delete(win.windowId);
        await persistEntries();
      }
      return { ok: false, ...failureOf(error) };
    }

    const mod = zoomModifierForPlatform(platform);
    let appliedZoom = previousZoomSteps;
    const delta = desiredZoomSteps - previousZoomSteps;
    if (delta > 0) {
      for (let i = 0; i < delta; i += 1) {
        entry.zoomSteps = appliedZoom + 1;
        entry.updatedAt = now();
        await persistEntries();
        try {
          await deps.sendZoomChord(win, [mod, '=']);
          appliedZoom += 1;
        } catch {
          entry.zoomSteps = appliedZoom;
          entry.updatedAt = now();
          await persistEntries();
          break;
        }
      }
    } else if (delta < 0) {
      for (let i = 0; i < Math.abs(delta); i += 1) {
        try {
          await deps.sendZoomChord(win, [mod, '-']);
          appliedZoom -= 1;
          entry.zoomSteps = appliedZoom;
          entry.updatedAt = now();
          await persistEntries();
        } catch {
          break;
        }
      }
    }

    entry.fittedRect = fittedRect;
    entry.zoomSteps = appliedZoom;
    entry.updatedAt = now();
    await persistEntries();

    return {
      ok: true,
      windowId: win.windowId,
      rect: fittedRect,
      zoomSteps: appliedZoom,
      restoredPrevious,
    };
  };

  return {
    fitWindow: (win, workArea, opts) => serialize(() => applyFit(win, workArea, opts)),

    restoreWindow: (windowId) =>
      serialize(async () => {
        const { restored, failed } = await restoreEntries([windowId]);
        const error = failed[0]?.error;
        return { restored: restored.length > 0, ...(error !== undefined ? { error } : {}) };
      }),

    restoreAll: () => serialize(() => restoreEntries([...entries.keys()])),

    forgetWindow: (windowId) =>
      serialize(async () => {
        if (entries.delete(windowId)) await persistEntries();
      }),

    recoverFromLedger: (openWindows) =>
      serialize(async () => {
        const raw = await deps.readLedger();
        const ledger = raw ? parseWindowFitLedger(raw) : null;
        if (!ledger) return { restored: [], failed: [] };

        const ids: string[] = [];
        for (const entry of Object.values(ledger.entries)) {
          // 窗口 id 会被系统回收再分给别的 app，必须连 app 一起核对
          const isOpen = openWindows
            ? openWindows.some(
                (w) =>
                  w.windowId === entry.windowId &&
                  w.app.toLowerCase() === entry.app.toLowerCase() &&
                  (w.pid === undefined || entry.pid === undefined || w.pid === entry.pid)
              )
            : !(await isWindowGone(entry));
          if (!isOpen || entries.has(entry.windowId)) continue;
          entries.set(entry.windowId, entry);
          ids.push(entry.windowId);
        }
        const summary = await restoreEntries(ids);
        await persistEntries();
        return summary;
      }),

    hasFittedWindows(): boolean {
      return entries.size > 0;
    },

    getFittedEntry(windowId: string): WindowFitLedgerEntry | undefined {
      const entry = entries.get(windowId);
      if (!entry) return undefined;
      return {
        ...entry,
        originalRect: cloneRect(entry.originalRect),
        fittedRect: cloneRect(entry.fittedRect),
      };
    },
  };
}
