import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { macLockStateFromIoreg, watchScreenLock } from './screenLock';

vi.mock('electron', () => ({ powerMonitor: { on: vi.fn() } }));

function watch(platform: string, initial: Promise<boolean> = Promise.resolve(false)) {
  const monitor = new EventEmitter();
  const seen: boolean[] = [];
  watchScreenLock((locked) => seen.push(locked), {
    platform,
    monitor: monitor as never,
    readMacLocked: () => initial,
  });
  return { monitor, seen };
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
});
