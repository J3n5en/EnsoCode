import { describe, expect, it, vi } from 'vitest';
import {
  APP_CATALOG_CACHE_TTL_MS,
  closeDesktopWindow,
  listInstalledApps,
} from './remoteScreenAppCatalog';

describe('listInstalledApps', () => {
  it('scans macOS app directories at depth 1, deduplicates, sorts, and caches for 30s', async () => {
    let clock = 10_000;
    const dirs: Record<string, string[]> = {
      '/Applications': ['Zed.app', 'Safari.app', 'README.txt', 'Visual Studio Code.app'],
      '/System/Applications': ['Safari.app', 'Notes.app', 'Utilities'],
      '/Users/tester/Applications': ['Ghostty.app', 'zed.app'],
    };
    const readdir = vi.fn(async (dir: string) => {
      if (!(dir in dirs)) throw new Error('ENOENT');
      return dirs[dir];
    });

    const first = await listInstalledApps({
      platform: 'darwin',
      homeDir: '/Users/tester',
      readdir,
      now: () => clock,
    });
    expect(first).toEqual([
      { name: 'Ghostty', path: '/Users/tester/Applications/Ghostty.app' },
      { name: 'Notes', path: '/System/Applications/Notes.app' },
      { name: 'Safari', path: '/Applications/Safari.app' },
      { name: 'Visual Studio Code', path: '/Applications/Visual Studio Code.app' },
      { name: 'Zed', path: '/Applications/Zed.app' },
    ]);
    expect(readdir).toHaveBeenCalledTimes(3);

    // Within 30s TTL: served from cache without touching filesystem
    clock += APP_CATALOG_CACHE_TTL_MS - 1;
    const cached = await listInstalledApps({
      platform: 'darwin',
      homeDir: '/Users/tester',
      readdir,
      now: () => clock,
    });
    expect(cached).toEqual(first);
    expect(readdir).toHaveBeenCalledTimes(3);

    // After TTL expires: re-scans directories
    clock += 1;
    dirs['/Applications'].push('Cursor.app');
    const refreshed = await listInstalledApps({
      platform: 'darwin',
      homeDir: '/Users/tester',
      readdir,
      now: () => clock,
    });
    expect(refreshed.map((a) => a.name)).toContain('Cursor');
    expect(readdir).toHaveBeenCalledTimes(6);
  });

  it('returns an empty array cleanly on non-darwin platforms', async () => {
    const readdir = vi.fn();
    expect(await listInstalledApps({ platform: 'win32', readdir })).toEqual([]);
    expect(await listInstalledApps({ platform: 'linux', readdir })).toEqual([]);
    expect(readdir).not.toHaveBeenCalled();
  });
});

describe('closeDesktopWindow', () => {
  it('closes a normal macOS window gracefully via osascript argv without interpolating untrusted strings', async () => {
    const execFile = vi.fn(async () => ({ stdout: '', stderr: '' }));
    const untrustedTitle = 'doc" & (do shell script "id") & ".txt';
    const res = await closeDesktopWindow('TextEdit', untrustedTitle, 'darwin', {
      execFile,
      targetPid: 777,
      targetRect: { x: 10, y: -20, width: 640, height: 480 },
    });
    expect(res).toEqual({ ok: true });
    expect(execFile).toHaveBeenCalledTimes(1);
    const [bin, args] = execFile.mock.calls[0] as unknown as [string, readonly string[]];
    expect(bin).toBe('/usr/bin/osascript');
    expect(args[0]).toBe('-e');
    expect(args[1]).not.toContain(untrustedTitle);
    expect(args[1]).toContain('AXCloseButton');
    expect(args.slice(2)).toEqual([
      '777',
      'TextEdit',
      untrustedTitle,
      '10',
      '-20',
      '640',
      '480',
    ]);
  });

  it('refuses EnsoCode itself by app name or pid', async () => {
    const execFile = vi.fn();
    const byName = await closeDesktopWindow('EnsoCode', 'Workspace', 'darwin', { execFile });
    expect(byName.ok).toBe(false);
    const byPid = await closeDesktopWindow('Electron', 'Workspace', 'darwin', {
      execFile,
      targetPid: 9999,
      selfPid: 9999,
    });
    expect(byPid.ok).toBe(false);
    expect(execFile).not.toHaveBeenCalled();
  });

  it('refuses security-protected sensitive targets', async () => {
    const execFile = vi.fn();
    for (const sensitive of [
      '1Password',
      'Keychain Access',
      'Passwords',
      'SecurityAgent',
      'Bitwarden',
    ]) {
      const res = await closeDesktopWindow(sensitive, 'Vault', 'darwin', { execFile });
      expect(res.ok).toBe(false);
    }
    expect(execFile).not.toHaveBeenCalled();
  });

  it('returns an error cleanly on non-darwin platforms', async () => {
    const execFile = vi.fn();
    const res = await closeDesktopWindow('Notepad', 'Untitled', 'win32', { execFile });
    expect(res.ok).toBe(false);
    expect(execFile).not.toHaveBeenCalled();
  });
});
