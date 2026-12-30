import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { macLockStateFromIoreg, watchScreenLock } from './screenLock';

vi.mock('electron', () => ({ powerMonitor: { on: vi.fn() } }));
const sessionLocked = vi.hoisted(() => vi.fn<() => boolean | null>());
vi.mock('./winLock/session', () => ({ winSessionLockedState: sessionLocked }));
vi.mock('./winSecureDesktop', () => ({ winDesktopLockedState: () => false }));
afterEach(() => {
  sessionLocked.mockReset();
  vi.useRealTimers();
});

function watch(
  platform: string,
  initial: Promise<boolean> = Promise.resolve(false),
  extra: Record<string, unknown> = {}
) {
  const monitor = new EventEmitter();
  const seen: boolean[] = [];
  const watcher = watchScreenLock((locked) => seen.push(locked), {
    platform,
    monitor,
    readMacLocked: () => initial,
    ...extra,
  });
  return { monitor, seen, watcher };
}

describe('watchScreenLock', () => {
  it.each(['darwin', 'win32'])('reports each change once on %s', async (platform) => {
    const { monitor, seen } = watch(platform);
    for (const event of ['lock-screen', 'lock-screen', 'unlock-screen']) monitor.emit(event);
    expect(seen).toEqual([true, false]);
  });

  it('knows a Mac that was already locked when the app started', async () => {
    const { seen } = watch('darwin', Promise.resolve(true));
    await Promise.resolve();
    expect(seen).toEqual([true]);
  });

  it('discovers a Windows lock before capture starts even without a lock event', () => {
    const { watcher, seen } = watch('win32', undefined, { shouldPoll: () => false });
    sessionLocked.mockReturnValueOnce(null).mockReturnValueOnce(false).mockReturnValueOnce(true);
    watcher.refreshBeforeStart();
    watcher.refreshBeforeStart();
    expect(seen).toEqual([]);
    watcher.refreshBeforeStart();
    expect(seen).toEqual([true]);
  });

  it('does not override a fresh lock event with a stale unlocked reading on connect', () => {
    const { monitor, watcher, seen } = watch('win32', undefined, { shouldPoll: () => false });
    sessionLocked.mockReturnValue(false);
    monitor.emit('lock-screen');
    watcher.refreshBeforeStart();
    expect(seen).toEqual([true]);
  });

  it('also reports a Mac found unlocked at startup', async () => {
    const { seen } = watch('darwin');
    await Promise.resolve();
    expect(seen).toEqual([false]);
  });

  it('trusts a live event over a slower startup reading', async () => {
    let finish: (locked: boolean) => void = () => {};
    const { monitor, seen } = watch('darwin', new Promise((resolve) => (finish = resolve)));
    monitor.emit('unlock-screen');
    finish(true);
    await Promise.resolve();
    expect(seen).not.toContain(true);
  });

  it('stays silent where the system does not report locking', async () => {
    const { monitor, seen } = watch('linux', Promise.resolve(true));
    monitor.emit('lock-screen');
    await Promise.resolve();
    expect(seen).toEqual([]);
  });

  it('reads the lock flag from ioreg output', () => {
    expect(macLockStateFromIoreg('  |   "IOConsoleLocked" = Yes\n')).toBe(true);
    expect(macLockStateFromIoreg('"IOConsoleUsers" = ({"CGSSessionScreenIsLocked"=Yes})')).toBe(
      true
    );
    expect(macLockStateFromIoreg('  |   "IOConsoleLocked" = No\n')).toBe(false);
    expect(macLockStateFromIoreg('')).toBe(false);
  });

  it('keeps the Windows lock cover on the accessible Default desktop until the session unlocks', async () => {
    vi.useFakeTimers();
    let active = false;
    sessionLocked.mockReturnValue(true);
    const { monitor, watcher, seen } = watch('win32', undefined, { shouldPoll: () => active });
    monitor.emit('lock-screen');
    await vi.advanceTimersByTimeAsync(60_000);
    active = true;
    watcher.syncPolling();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen).toEqual([true]);

    sessionLocked.mockReturnValue(null);
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(seen).toEqual([true]);

    sessionLocked.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(seen).toEqual([true, false]);
  });

  it('detects an unlock that the system event missed by probing while locked', async () => {
    vi.useFakeTimers();
    const probeLocked = vi.fn(async () => false);
    const { monitor, seen } = watch('win32', Promise.resolve(false), {
      probeLocked,
      pollMs: 1_000,
    });
    monitor.emit('lock-screen');
    expect(seen).toEqual([true]);
    expect(probeLocked).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(probeLocked).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probeLocked).toHaveBeenCalledTimes(1);
  });

  it('keeps probing while the probe cannot confirm the screen is unlocked', async () => {
    vi.useFakeTimers();
    const probeLocked = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const { monitor, seen } = watch('win32', Promise.resolve(false), {
      probeLocked,
      pollMs: 1_000,
    });
    monitor.emit('lock-screen');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(seen).toEqual([true]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(probeLocked).toHaveBeenCalledTimes(3);
    expect(seen).toEqual([true, false]);
  });

  it('probes right away after the system resumes from sleep', async () => {
    vi.useFakeTimers();
    const probeLocked = vi.fn(async () => false);
    const { monitor, seen } = watch('win32', Promise.resolve(false), {
      probeLocked,
      pollMs: 10_000,
    });
    monitor.emit('lock-screen');
    monitor.emit('resume');
    await Promise.resolve();
    await Promise.resolve();
    expect(probeLocked).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([true, false]);
  });

  it('skips periodic polling when shouldPoll is false and resumes once syncPolling sees it turn true', async () => {
    vi.useFakeTimers();
    let active = false;
    const probeLocked = vi.fn(async () => true);
    const { monitor, watcher } = watch('darwin', Promise.resolve(false), {
      probeLocked,
      shouldPoll: () => active,
      pollMs: 1_000,
    });
    monitor.emit('lock-screen');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(probeLocked).not.toHaveBeenCalled();

    // Resume still runs one probe to refresh lock state, without starting a loop while inactive
    monitor.emit('resume');
    await Promise.resolve();
    await Promise.resolve();
    expect(probeLocked).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probeLocked).toHaveBeenCalledTimes(1);

    // Turning active on + syncPolling arms periodic polling
    active = true;
    watcher.syncPolling();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(probeLocked).toHaveBeenCalledTimes(2);
  });
});
