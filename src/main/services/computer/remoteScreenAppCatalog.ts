import { execFile as nodeExecFile } from 'node:child_process';
import { readdir as nodeReaddir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RemoteScreenAppEntry, RemoteScreenSimpleResult } from '@shared/computer/remoteScreen';
import { assertWindowOwnerAllowed } from './appAuthorization';

export const APP_CATALOG_CACHE_TTL_MS = 30_000;
const OSASCRIPT_TIMEOUT_MS = 4000;

export type ReaddirLike = (dir: string) => Promise<string[]>;

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout: number }
) => Promise<{ stdout: string; stderr: string }>;

export interface ListInstalledAppsDeps {
  platform?: NodeJS.Platform;
  homeDir?: string;
  readdir?: ReaddirLike;
  now?: () => number;
  cacheTtlMs?: number;
}

interface CacheBucket {
  expiresAt: number;
  apps: RemoteScreenAppEntry[];
}

const defaultCache = new Map<string, CacheBucket>();
const customReaddirCache = new WeakMap<ReaddirLike, Map<string, CacheBucket>>();

export function clearInstalledAppsCache(): void {
  defaultCache.clear();
}

export function isEnsoCodeAppName(appName: string): boolean {
  const normalized = appName
    .trim()
    .replace(/\.app$/iu, '')
    .toLowerCase();
  return normalized === 'ensocode' || normalized === 'enso code';
}

function getCacheStore(readdir: ReaddirLike | undefined): Map<string, CacheBucket> {
  if (!readdir) return defaultCache;
  let store = customReaddirCache.get(readdir);
  if (!store) {
    store = new Map<string, CacheBucket>();
    customReaddirCache.set(readdir, store);
  }
  return store;
}

async function defaultReaddir(dir: string): Promise<string[]> {
  return nodeReaddir(dir);
}

/**
 * Scan standard macOS application folders (depth 1) for `*.app` bundles.
 * Results are cached for 30s by default. Returns `[]` cleanly on non-darwin platforms.
 */
export async function listInstalledApps(
  deps?: ListInstalledAppsDeps
): Promise<RemoteScreenAppEntry[]> {
  const platform = deps?.platform ?? process.platform;
  if (platform !== 'darwin') return [];

  const homeDir = deps?.homeDir ?? os.homedir();
  const now = deps?.now ?? Date.now;
  const ttlMs = deps?.cacheTtlMs ?? APP_CATALOG_CACHE_TTL_MS;
  const cacheStore = getCacheStore(deps?.readdir);
  const cacheKey = `${platform}:${homeDir}`;
  const currentTime = now();

  const cached = cacheStore.get(cacheKey);
  if (cached && currentTime < cached.expiresAt) {
    return cached.apps.map((entry) => ({ ...entry }));
  }

  const readDir = deps?.readdir ?? defaultReaddir;
  const scanDirs = ['/Applications', '/System/Applications', path.join(homeDir, 'Applications')];

  const byKey = new Map<string, RemoteScreenAppEntry>();
  for (const dir of scanDirs) {
    let entries: string[];
    try {
      entries = await readDir(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.toLowerCase().endsWith('.app')) continue;
      const name = entry.slice(0, -4).trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (byKey.has(key)) continue;
      byKey.set(key, {
        name,
        path: path.join(dir, entry),
      });
    }
  }

  const apps = [...byKey.values()].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  );

  if (ttlMs > 0) {
    cacheStore.set(cacheKey, { expiresAt: currentTime + ttlMs, apps });
  }
  return apps.map((entry) => ({ ...entry }));
}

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

const MACOS_CLOSE_WINDOW_SCRIPT = `
on run argv
  set targetApp to item 1 of argv
  set targetTitle to item 2 of argv
  tell application "System Events"
    if not (exists application process targetApp) then
      error "Application process not found"
    end if
    tell application process targetApp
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
      click (first button of targetWin whose subrole is "AXCloseButton")
    end tell
  end tell
end run
`.trim();

export interface CloseDesktopWindowDeps {
  execFile?: ExecFileLike;
  targetPid?: number;
  selfPid?: number;
}

/**
 * Ask a desktop application's matching window to close gracefully (never force-kill).
 * Refuses EnsoCode itself and all security-protected sensitive targets.
 */
export async function closeDesktopWindow(
  appName: string,
  windowTitle: string,
  platform: string = process.platform,
  deps?: CloseDesktopWindowDeps
): Promise<RemoteScreenSimpleResult> {
  const trimmedApp = appName.trim();
  if (!trimmedApp) {
    return { ok: false, error: 'Application name is required.' };
  }
  const selfPid = deps?.selfPid ?? process.pid;
  if (
    (deps?.targetPid !== undefined && deps.targetPid === selfPid) ||
    isEnsoCodeAppName(trimmedApp)
  ) {
    return { ok: false, error: 'Refusing to close EnsoCode remotely.' };
  }
  try {
    assertWindowOwnerAllowed({ app: trimmedApp, title: windowTitle });
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Sensitive target blocked.',
    };
  }
  if (platform !== 'darwin') {
    return { ok: false, error: 'Closing desktop windows is only supported on macOS.' };
  }
  const runExecFile = deps?.execFile ?? defaultExecFile;
  try {
    await runExecFile(
      '/usr/bin/osascript',
      ['-e', MACOS_CLOSE_WINDOW_SCRIPT, trimmedApp, windowTitle],
      { timeout: OSASCRIPT_TIMEOUT_MS }
    );
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
