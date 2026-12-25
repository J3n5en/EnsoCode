import { execFile as nodeExecFile } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REMOTE_SCREEN_LIMITS, type SourceRect } from '@shared/computer/remoteScreen';

export const MENU_BAR_TOP_MARGIN = 28;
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

export interface ComputeFittedWindowRectInput {
  displayBounds: SourceRect;
  originalRect: SourceRect;
  aspectWidth: number;
  aspectHeight: number;
  minWidth?: number;
  minHeight?: number;
}

/**
 * Pure calculation for fitting a desktop window inside `displayBounds`
 * (respecting the macOS menu bar margin at the top) to match a target
 * mobile/portrait aspect ratio while honoring minimum dimensions and centering.
 */
export function computeFittedWindowRect(input: ComputeFittedWindowRectInput): SourceRect {
  const displayWidth = Math.max(1, Math.round(input.displayBounds.width));
  const displayHeight = Math.max(1, Math.round(input.displayBounds.height));
  const topMargin = Math.min(MENU_BAR_TOP_MARGIN, Math.max(0, displayHeight - 1));
  const usableX = Math.round(input.displayBounds.x);
  const usableY = Math.round(input.displayBounds.y) + topMargin;
  const usableWidth = displayWidth;
  const usableHeight = Math.max(1, displayHeight - topMargin);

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

  const x = usableX + Math.round((usableWidth - width) / 2);
  const y = usableY + Math.round((usableHeight - height) / 2);

  return { x, y, width, height };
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
    };

export interface WindowFitRestoreSummary {
  restored: string[];
  failed: Array<{ windowId: string; error: string }>;
}

export interface WindowFitManagerDeps {
  platform?: NodeJS.Platform;
  getWindowBounds: (target: WindowFitTargetIdentity) => Promise<SourceRect | null>;
  setWindowBounds: (target: WindowFitTargetIdentity, rect: SourceRect) => Promise<void>;
  sendZoomChord: (target: WindowFitTargetIdentity, keys: string[]) => Promise<void>;
  readLedger: () => Promise<WindowFitLedger | null> | WindowFitLedger | null;
  writeLedger: (ledger: WindowFitLedger) => Promise<void> | void;
  deleteLedger: () => Promise<void> | void;
  now?: () => number;
}

export interface WindowFitManager {
  fitWindow(
    win: WindowFitTarget,
    displayBounds: SourceRect,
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

export function defaultWindowFitLedgerPath(): string {
  const uid = process.getuid?.();
  const suffix = uid !== undefined ? `-${uid}` : '';
  return path.join(os.tmpdir(), `ensocode-remote-screen-window-fit-ledger${suffix}.json`);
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
    const errors: string[] = [];
    for (let i = 0; i < entry.zoomSteps; i += 1) {
      try {
        await deps.sendZoomChord(entry, [mod, '-']);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        break;
      }
    }
    try {
      await deps.setWindowBounds(entry, entry.originalRect);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
    if (errors.length > 0) {
      throw new Error(errors.join('; '));
    }
  };

  const restoreWindowInternal = async (
    windowId: string
  ): Promise<{ restored: boolean; error?: string }> => {
    const entry = entries.get(windowId);
    if (!entry) return { restored: false };
    let errorMessage: string | undefined;
    try {
      await restoreEntry(entry);
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    } finally {
      entries.delete(windowId);
      await persistEntries();
    }
    return errorMessage ? { restored: false, error: errorMessage } : { restored: true };
  };

  return {
    async fitWindow(win, displayBounds, opts): Promise<WindowFitApplyResult> {
      let restoredPrevious = false;
      const otherIds = [...entries.keys()].filter((id) => id !== win.windowId);
      for (const otherId of otherIds) {
        const res = await restoreWindowInternal(otherId);
        if (res.restored) restoredPrevious = true;
      }

      const existing = entries.get(win.windowId);
      const originalRect = existing
        ? cloneRect(existing.originalRect)
        : cloneRect((await deps.getWindowBounds(win).catch(() => null)) ?? win.rect);

      const fittedRect = computeFittedWindowRect({
        displayBounds,
        originalRect,
        aspectWidth: opts.aspectWidth,
        aspectHeight: opts.aspectHeight,
        minWidth: opts.minWidth,
        minHeight: opts.minHeight,
      });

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
        await deps.setWindowBounds(win, fittedRect);
      } catch (error) {
        if (!existing) {
          entries.delete(win.windowId);
          await persistEntries();
        }
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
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
    },

    async restoreWindow(windowId: string): Promise<{ restored: boolean; error?: string }> {
      return restoreWindowInternal(windowId);
    },

    async restoreAll(): Promise<WindowFitRestoreSummary> {
      const ids = [...entries.keys()];
      const restored: string[] = [];
      const failed: Array<{ windowId: string; error: string }> = [];
      for (const id of ids) {
        const entry = entries.get(id);
        if (!entry) continue;
        try {
          await restoreEntry(entry);
          restored.push(id);
        } catch (error) {
          failed.push({
            windowId: id,
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          entries.delete(id);
        }
      }
      await deps.deleteLedger();
      return { restored, failed };
    },

    async forgetWindow(windowId: string): Promise<void> {
      if (!entries.delete(windowId)) return;
      await persistEntries();
    },

    async recoverFromLedger(
      openWindows?: readonly WindowFitTargetIdentity[]
    ): Promise<WindowFitRestoreSummary> {
      const raw = await deps.readLedger();
      const ledger = raw ? parseWindowFitLedger(raw) : null;
      if (!ledger) return { restored: [], failed: [] };

      const list = Object.values(ledger.entries);
      if (list.length === 0) {
        await deps.deleteLedger();
        return { restored: [], failed: [] };
      }

      const restored: string[] = [];
      const failed: Array<{ windowId: string; error: string }> = [];

      for (const entry of list) {
        let isOpen: boolean;
        if (openWindows !== undefined) {
          isOpen = openWindows.some(
            (w) =>
              w.windowId === entry.windowId ||
              (entry.pid !== undefined &&
                w.pid === entry.pid &&
                w.app.toLowerCase() === entry.app.toLowerCase())
          );
        } else {
          const current = await deps.getWindowBounds(entry).catch(() => null);
          isOpen = current !== null;
        }
        if (!isOpen) continue;

        try {
          await restoreEntry(entry);
          restored.push(entry.windowId);
        } catch (error) {
          failed.push({
            windowId: entry.windowId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      await deps.deleteLedger();
      return { restored, failed };
    },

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

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout: number }
) => Promise<{ stdout: string; stderr: string }>;

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: { timeout: number }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    nodeExecFile(
      file,
      [...args],
      { timeout: options.timeout, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
          return;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      }
    );
  });
}

const MACOS_GET_BOUNDS_SCRIPT = `
on run argv
  set targetPidStr to item 1 of argv
  set targetApp to item 2 of argv
  set targetTitle to item 3 of argv
  tell application "System Events"
    set proc to missing value
    if targetPidStr is not "" then
      try
        set pidNum to targetPidStr as integer
        set proc to first application process whose unix id is pidNum
      end try
    end if
    if proc is missing value and targetApp is not "" then
      if exists application process targetApp then
        set proc to application process targetApp
      end if
    end if
    if proc is missing value then
      error "Application process not found"
    end if
    tell proc
      if (count of windows) is 0 then
        error "No open window"
      end if
      set targetWin to missing value
      if targetTitle is not "" then
        repeat with w in windows
          try
            if (name of w) is targetTitle then
              set targetWin to w
              exit repeat
            end if
          end try
        end repeat
      end if
      if targetWin is missing value then
        set targetWin to window 1
      end if
      set pos to position of targetWin
      set sz to size of targetWin
      return ((item 1 of pos) as text) & "," & ((item 2 of pos) as text) & "," & ((item 1 of sz) as text) & "," & ((item 2 of sz) as text)
    end tell
  end tell
end run
`.trim();

const MACOS_SET_BOUNDS_SCRIPT = `
on run argv
  set targetPidStr to item 1 of argv
  set targetApp to item 2 of argv
  set targetTitle to item 3 of argv
  set targetX to (item 4 of argv) as integer
  set targetY to (item 5 of argv) as integer
  set targetW to (item 6 of argv) as integer
  set targetH to (item 7 of argv) as integer
  tell application "System Events"
    set proc to missing value
    if targetPidStr is not "" then
      try
        set pidNum to targetPidStr as integer
        set proc to first application process whose unix id is pidNum
      end try
    end if
    if proc is missing value and targetApp is not "" then
      if exists application process targetApp then
        set proc to application process targetApp
      end if
    end if
    if proc is missing value then
      error "Application process not found"
    end if
    tell proc
      if (count of windows) is 0 then
        error "No open window"
      end if
      set targetWin to missing value
      if targetTitle is not "" then
        repeat with w in windows
          try
            if (name of w) is targetTitle then
              set targetWin to w
              exit repeat
            end if
          end try
        end repeat
      end if
      if targetWin is missing value then
        set targetWin to window 1
      end if
      set position of targetWin to {targetX, targetY}
      set size of targetWin to {targetW, targetH}
    end tell
  end tell
end run
`.trim();

const OSASCRIPT_TIMEOUT_MS = 4000;

export function createMacosWindowBoundsOps(opts?: {
  platform?: NodeJS.Platform;
  execFile?: ExecFileLike;
}): Pick<WindowFitManagerDeps, 'getWindowBounds' | 'setWindowBounds'> {
  const platform = opts?.platform ?? process.platform;
  const runExecFile = opts?.execFile ?? defaultExecFile;

  return {
    async getWindowBounds(target: WindowFitTargetIdentity): Promise<SourceRect | null> {
      if (platform !== 'darwin') return null;
      const pidArg =
        typeof target.pid === 'number' && Number.isInteger(target.pid) && target.pid > 0
          ? String(target.pid)
          : '';
      try {
        const { stdout } = await runExecFile(
          '/usr/bin/osascript',
          ['-e', MACOS_GET_BOUNDS_SCRIPT, pidArg, target.app, target.title],
          { timeout: OSASCRIPT_TIMEOUT_MS }
        );
        const parts = stdout
          .trim()
          .split(',')
          .map((part) => Number(part.trim()));
        if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
        const [x, y, width, height] = parts;
        if (width <= 0 || height <= 0) return null;
        return {
          x: Math.round(x),
          y: Math.round(y),
          width: Math.round(width),
          height: Math.round(height),
        };
      } catch {
        return null;
      }
    },

    async setWindowBounds(target: WindowFitTargetIdentity, rect: SourceRect): Promise<void> {
      if (platform !== 'darwin') return;
      const pidArg =
        typeof target.pid === 'number' && Number.isInteger(target.pid) && target.pid > 0
          ? String(target.pid)
          : '';
      await runExecFile(
        '/usr/bin/osascript',
        [
          '-e',
          MACOS_SET_BOUNDS_SCRIPT,
          pidArg,
          target.app,
          target.title,
          String(Math.round(rect.x)),
          String(Math.round(rect.y)),
          String(Math.max(1, Math.round(rect.width))),
          String(Math.max(1, Math.round(rect.height))),
        ],
        { timeout: OSASCRIPT_TIMEOUT_MS }
      );
    },
  };
}
